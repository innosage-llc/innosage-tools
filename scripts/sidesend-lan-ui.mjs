/* Static export fixture (default) or exact staging URL. All LAN requests
 * are intercepted; this suite never probes a real device or changes permissions.
 * Simulated browser permission and mocked CORS results do not prove mobile LNA. */
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createECDH, createHash, hkdfSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { chromium } from 'playwright';
import jsQR from 'jsqr';
import pngjs from 'pngjs';
import { SIDE_SEND_PRODUCTION_ORIGIN, SIDE_SEND_COMPANY_ORIGIN, SIDE_SEND_STAGING_ORIGIN,
  SIDE_SEND_PAGE, sideSendSite, sideSendHome } from '../lib/sidesend-sites.mjs';

const origin = SIDE_SEND_STAGING_ORIGIN;
const url = origin + SIDE_SEND_PAGE;
const website = process.argv[2];
if (website && website !== url) throw Error('Use only canonical SideSend staging');
const simulated = !website;
const base = 'http://sidesend.local:48862/v1/';
const mime = {'.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript','.woff2':'font/woff2','.png':'image/png','.zip':'application/zip'};
const hash = b => createHash('sha256').update(b).digest('hex');
const id = 'c8bc921f-4172-4bc5-84d7-aa69193ff075';
const fixtureAddress = '192.168.41.21';
const prodFixtureToken = 'C'.repeat(32);
let prodFixtureInvite = null;
const browser = await chromium.launch();

function syntheticRoom(kind, calls, scopeOrigin = origin) {
  const host = createECDH('prime256v1');
  const hostRaw = host.generateKeys();
  let seq = 0;
  let clientKey;
  return async route => {
    const request = route.request();
    const isHello = request.url() === base + 'hello';
    if (request.method() === 'OPTIONS') return route.fulfill({status: 204, headers: {
      'Access-Control-Allow-Origin': scopeOrigin, 'Access-Control-Allow-Methods': isHello ? 'GET' : 'POST',
      'Access-Control-Allow-Headers': 'Content-Type',
    } });
    assert.equal(request.method(), isHello ? 'GET' : 'POST');
    calls.push(request.method());
    if (isHello && kind === 'missing') return route.abort();
    if (isHello && kind === 'cancelled') await pause(1000);
    if (isHello && kind === 'delayed') await pause(12_500);
    const respond = body => route.fulfill({ json: body, headers: {'Access-Control-Allow-Origin': scopeOrigin} });
    if (isHello) {
      const reply = { v: 1, key: hostRaw.toString('base64url') };
      reply.admission = 'auto';
      reply.forward = kind === 'old' ? 'host-only-v2' : 'host-disk-v3';
      return respond(reply);
    }
    const envelope = request.postDataJSON();
    assert.deepEqual(Object.keys(envelope).sort(), ['data','key','seq']);
    assert.equal(envelope.seq, seq++);
    clientKey ??= envelope.key;
    assert.equal(envelope.key, clientKey);
    const guest = Buffer.from(clientKey, 'base64url');
    const salt = Buffer.concat([hostRaw, guest]);
    const shared = host.computeSecret(guest);
    const keys = ['request','response'].map(direction => hkdfSync('sha256', shared, salt, 'sidesend/v1/' + direction, 32));
    const nonce = Buffer.alloc(12);
    nonce.writeUInt32BE(envelope.seq, 8);
    const ciphertext = Buffer.from(envelope.data, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', keys[0], nonce);
    decipher.setAuthTag(ciphertext.subarray(-16));
    const actual = JSON.parse(Buffer.concat([decipher.update(ciphertext.subarray(0,-16)), decipher.final()]));
    const expected = envelope.seq === 0 ? 'apply'
      : kind === 'production' && actual.t === 'host-share' ? 'host-share'
      : actual.t === 'leave' ? 'leave' : 'poll';
    assert.deepEqual(actual, { t: expected });
    let reply = expected === 'apply' ? {t:'ready', id, until: Date.now() + 60_000, route: kind === 'wrong-mode' ? 'host-only-v2' : 'host-disk-v3',
      ...(kind === 'production' ? {shortAddress:fixtureAddress} : {})}
      : expected === 'leave' ? {t:'end'} : envelope.seq === 1 ? {t:'approved'} : {t:'pong'};
    if(expected === 'host-share') {
      const key=hostRaw.toString('base64url'),until=Date.now()+60_000;
      prodFixtureInvite = sideSendHome(scopeOrigin)+'#sidesend=1.'+[fixtureAddress,key,prodFixtureToken,until].join('~');
      reply = {t:'host-share',ip:fixtureAddress,key,token:prodFixtureToken,until};
    }
    const key = kind === 'rotated' ? Buffer.alloc(32, 1) : keys[1];
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    return respond({ seq: envelope.seq,
      data: Buffer.concat([cipher.update(JSON.stringify(reply)), cipher.final(), cipher.getAuthTag()]).toString('base64url') });
  };
}

async function setup({ ua, width, permission, kind, scopeOrigin = origin }) {
  const context = await browser.newContext({ userAgent: ua, acceptDownloads: true, viewport: { width, height: 900 } });
  const calls = [];
  const failures = [];
  let leaks = 0;
  await context.addInitScript(state => {
    const permissionStatus = new EventTarget();
    permissionStatus.state = state;
    window.__permissionQueries = [];
    window.__localFetchOptions = [];
    const query = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = descriptor => {
      window.__permissionQueries.push(descriptor.name);
      if (descriptor.name === 'local-network') {
        return state === 'unknown' ? Promise.reject(new TypeError('Unavailable in the fixture')) : Promise.resolve(permissionStatus);
      }
      return query(descriptor);
    };
    const nativeFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (typeof input === 'string' && input.startsWith('http://sidesend.local:48862/')) {
        const { method, cache, credentials, redirect, targetAddressSpace } = init ?? {};
        window.__localFetchOptions.push({ method, cache, credentials, redirect, targetAddressSpace });
      }
      return nativeFetch(input, init);
    };
  }, permission);
  const room = syntheticRoom(kind, calls, scopeOrigin);
  await context.route('**/*', async route => {
    const dest = new URL(route.request().url());
    if (dest.href === base + 'hello' || dest.href === base + 'session') {
      try { await room(route); } catch (error) {
        // A late response to an already-aborted fetch is harmless.
        if (kind !== 'cancelled') failures.push(error);
        await route.abort().catch(() => {});
      }
      return;
    }
    if (dest.origin !== scopeOrigin || !dest.pathname.startsWith('/tools/') || !['GET','HEAD'].includes(route.request().method())) {
      leaks++;
      return route.abort();
    }
    if (!simulated) return route.continue();
    let file = dest.pathname.slice(7);
    if (file === 'sidesend') file += '.html';
    if (!/^[\w./-]+$/.test(file) || file.split('/').includes('..')) return route.abort();
    const path = resolve('out',file);
    try { return route.fulfill({ contentType: mime[extname(path)] ?? 'application/octet-stream', body: await readFile(path) }); }
    catch { return route.abort(); }
  });
  const page = await context.newPage();
  page.on('websocket', () => leaks++);
  await page.goto(scopeOrigin + SIDE_SEND_PAGE);
  await page.getByTestId('sidesend').waitFor();
  await page.waitForFunction(() => window.__permissionQueries.includes('local-network'));
  return { context, page, calls, clean: async () => {
    assert.equal(leaks, 0);
    assert.equal(failures.length, 0, 'LAN fixture request or protocol assertion failed');
    const { queries, options } = await page.evaluate(() => ({
      queries: window.__permissionQueries, options: window.__localFetchOptions,
    }));
    assert.deepEqual([...new Set(queries)], ['local-network']);
    for (const { method, ...optionsUsed } of options) {
      assert.ok(['GET','POST'].includes(method));
      assert.deepEqual(optionsUsed, { cache:'no-store', credentials:'omit', redirect:'error', targetAddressSpace:'local' });
    }
    await context.close();
  } };
}

try {
  for (const [os,ua,other] of [
    ['mac','Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36','windows'],
    ['windows','Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36','mac'],
    ['iphone','Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15 Version/27.2 Mobile/15E148 Safari/604.1',null],
    ['android','Mozilla/5.0 (Linux; Android 17; Android) AppleWebKit/537.36 Chrome/159.0.0.0 Mobile Safari/537.36',null],
  ]) {
    const { page:p, calls, clean } = await setup({ ua, width: other ? 1180 : 390, permission: 'unknown', kind: 'missing' });
    if (other) {
      const item = p.getByTestId('lan-host-'+os);
      await item.getByText('此设备', {exact:false}).waitFor();
      assert.match(await item.innerText(), /此设备/);
      assert.doesNotMatch(await p.getByTestId('lan-host-'+other).innerText(), /此设备/);
      const script = os === 'mac' ? 'sidesend-lan-mac-0.3.7.zip' : 'sidesend-host-0.3.7.cmd';
      assert.equal(await item.getAttribute('href'), '/tools/'+script);
      if (simulated) assert.equal(hash(await readFile('out/'+script)), hash(await readFile('public/'+script)));
      else {
        const [download] = await Promise.all([p.waitForEvent('download'),item.click()]);
        assert.equal(download.url(), origin+'/tools/'+script);
        assert.equal(hash(await readFile(await download.path())), hash(await readFile('public/'+script)));
      }
      assert.ok(await p.getByText('Node.js 22', {exact:false}).count());
      assert.equal(await p.getByText(os === 'mac' ? 'start-mac.command' : script, {exact: true}).count(), 1);
    } else {
      await p.getByText('手机无需安装，只负责加入。',{exact:false}).waitFor();
      assert.equal(await p.getByTestId('lan-host-mac').count(),0);
      assert.equal(await p.getByTestId('lan-host-windows').count(),0);
    }
    assert.equal(calls.length,0);
    await p.getByTestId('discover').click();
    await p.getByTestId('sidesend-notice').filter({hasText:'D1'}).waitFor({timeout:10000});
    assert.deepEqual(calls,['GET']);
    assert.equal(await p.getByTestId('join').count(),0);
    assert.equal(await p.getByTestId('peer').count(),0);
    await clean();
    console.log('PASS',os,'browser presentation and missing host');
  }

  for (const [kind, permission] of [
    ['denied','denied'], ['cancelled','prompt'], ['old','granted'], ['rotated','granted'], ['wrong-mode','granted'], ['delayed','prompt'],
  ]) {
    const { page, calls, clean } = await setup({ width: 390, permission, kind });
    assert.deepEqual(calls, [], 'No discovery before user opt-in');
    const before = Date.now();
    const firstNetwork = kind === 'cancelled'
      ? page.waitForRequest(request => request.url() === base + 'hello', {timeout: 3000}) : null;
    await page.getByTestId('discover').click();
    if (kind === 'cancelled') {
      await firstNetwork;
      await page.getByTestId('leave').click();
      await pause(1200);
      assert.equal(await page.getByTestId('sidesend').getAttribute('data-phase'),'idle');
      assert.deepEqual(calls,['GET']);
    } else if (kind === 'delayed') {
      await page.locator('[data-testid=sidesend][data-phase=joined]').waitFor({ timeout: 25_000 });
      assert.ok(Date.now() - before >= 12_000);
      assert.deepEqual(calls.slice(0,3),['GET','POST','POST']);
      assert.equal(await page.getByTestId('self').innerText(),'设备 C8BC92');
      await page.getByTestId('leave').click();
      assert.equal(await page.getByTestId('sidesend').getAttribute('data-phase'),'idle');
    } else {
      await page.getByTestId('sidesend-notice').filter({hasText: ['rotated','wrong-mode'].includes(kind) ? 'D2' : 'D1'}).waitFor();
      assert.deepEqual(calls, kind === 'denied' ? [] : kind === 'old' ? ['GET'] : ['GET','POST']);
    }
    assert.equal(await page.getByTestId('lan-fingerprint').count(),0);
    assert.equal(await page.getByTestId('join').count(),0);
    assert.equal(await page.getByTestId('peer').count(),0);
    await clean();
    console.log('PASS',kind,'LAN admission/permission fixture');
  }
  for (const [name,address,until] of [
    ['dismisses valid invitation without contacting the LAN','192.168.41.21',Date.now()+60_000],
    ['rejects public host in link','8.8.8.8',Date.now()+60_000],
    ['rejects expired link','192.168.41.21',Date.now()-60_000],
  ]) {
    const {page,calls,clean} = await setup({width:390,permission:'granted',kind:'missing'});
    const pub = createECDH('prime256v1').generateKeys().toString('base64url');
    const fragment='#sidesend=1.'+[address,pub,'C'.repeat(32),until].join('~');
    await page.evaluate(hash=>{location.hash=hash;},fragment);
    await page.getByTestId('invite-preview').waitFor();
    assert.equal(new URL(page.url()).hash,'');
    assert.equal(await page.getByTestId('invite-join').count(),name.startsWith('dismisses')?1:0);
    assert.equal(await page.locator('iframe').count(),0);
    assert.deepEqual(calls,[]);
    await page.getByTestId('invite-dismiss').click();
    await page.getByTestId('discover').waitFor();
    assert.deepEqual(calls,[]);
    await clean();
    console.log('PASS',name);
  }

  for (const [locator, accepted] of [
    ['192.168.41.21', true], ['172.16.3.4', true], ['10.10.4.21', true],
    ['8.8.8.8', false], ['127.0.0.1', false], ['169.254.1.4', false],
    ['192.168.41.21:8080', false], ['192.168.41.21/path', false], ['192.168.41.21@evil.test', false],
    ['192.168.41.021', false], ['192.168.41.21?x=1', false], ['192.168.41.21%23danger', false],
  ]) {
    const {page,calls,clean} = await setup({width:1180,permission:'granted',kind:'missing'});
    await page.evaluate(hash=>{location.hash=hash;},'#sidesend=2.'+locator);
    await page.getByTestId('invite-preview').waitFor();
    assert.equal(new URL(page.url()).hash,'');
    assert.equal(await page.getByTestId('invite-join').count(),accepted?1:0);
    assert.equal(await page.locator('iframe').count(),0);
    assert.deepEqual(calls,[],'No requests are allowed on locator preview');
    if (accepted) assert.match(await page.getByTestId('invite-preview').innerText(),/不验证房主身份/);
    await page.getByTestId('invite-dismiss').click();
    await page.getByTestId('discover').waitFor();
    assert.deepEqual(calls,[]);
    await clean();
  }
  console.log('PASS short address is optional, fixed RFC1918 and inert before opt-in');
  if (simulated) {
    const productionHome = SIDE_SEND_PRODUCTION_ORIGIN + SIDE_SEND_PAGE;
    assert.equal(sideSendHome(SIDE_SEND_PRODUCTION_ORIGIN), productionHome);
    for (const rejected of [SIDE_SEND_COMPANY_ORIGIN,'https://www.innosage.co','https://x.innosage-tools.pages.dev',
      'https://innosage-tools.pages.dev.invalid','http://innosage-tools.pages.dev']) {
      assert.equal(sideSendSite(rejected),null);
      assert.equal(sideSendHome(rejected),null);
    }
    for (const surface of [SIDE_SEND_COMPANY_ORIGIN, 'https://fixture-preview.innosage-tools.pages.dev']) {
      const context=await browser.newContext({serviceWorkers:'allow'});
      const bad=[];
      await context.addInitScript(() => {
        const call = navigator.permissions.query.bind(navigator.permissions);
        window.__lanAttempts = 0;
        navigator.permissions.query = request => {
          if(request.name==='local-network')window.__lanAttempts++;
          return call(request);
        };
      });
      try {
        await context.route('**/*',async route=>{
          const u = new URL(route.request().url());
          if(u.origin!==surface || !u.pathname.startsWith('/tools/')) {
            bad.push(u.origin);
            return route.abort();
          }
          const rel=u.pathname===SIDE_SEND_PAGE?'sidesend.html':u.pathname.slice(7);
          if(!/^[\w./-]+$/.test(rel)||rel.split('/').includes('..'))return route.abort();
          try {return route.fulfill({contentType:mime[extname(rel)]||'application/octet-stream',body:await readFile(resolve('out',rel))});}
          catch {return route.abort();}
        });
        const page=await context.newPage();
        const knownFragment='#sidesend=2.192.168.41.21';
        await page.goto(surface+SIDE_SEND_PAGE+knownFragment);
        const handoff=page.getByTestId('sidesend-production-entry');
        await handoff.waitFor();
        assert.equal(await handoff.getAttribute('href'),productionHome);
        assert.equal(await page.getByTestId('discover').count(),0);
        assert.equal(await page.getByTestId('invite-join').count(),0);
        assert.equal(await page.evaluate(()=>window.__lanAttempts),0);
        assert.equal(await page.evaluate(async()=>(await navigator.serviceWorker.getRegistrations()).length),0);
        assert.equal(new URL(page.url()).origin,surface,'No ambient origin redirect');
        assert.deepEqual(bad,[]);
      } finally { await context.close(); }
    }
    const {page,calls,clean}=await setup({
      ua:'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36',
      width:1180,permission:'granted',kind:'production',scopeOrigin:SIDE_SEND_PRODUCTION_ORIGIN,
    });
    const mac=page.getByTestId('lan-host-mac');
    await mac.getByText('此设备',{exact:false}).waitFor();
    assert.equal(await mac.getAttribute('href'),'/tools/sidesend-lan-mac-prod-0.3.7.zip');
    assert.equal(await page.getByTestId('lan-host-windows').getAttribute('href'),'/tools/sidesend-host-prod-0.3.7.cmd');
    assert.equal(await page.getByTestId('extension-fallback').count(),0);
    assert.deepEqual(calls,[]);
    await page.getByTestId('discover').click();
    await page.locator('[data-testid=sidesend][data-phase=joined]').waitFor();
    assert.deepEqual(calls.slice(0,3),['GET','POST','POST']);
    assert.equal(await page.getByTestId('host-share-address').inputValue(),fixtureAddress+':48862/sidesend');
    assert.equal(await page.getByTestId('host-share-qr').count(),0);
    assert.equal(prodFixtureInvite,null,'No bearer requested before explicit show-QR action');
    await page.getByTestId('host-share-show-qr').click();
    const qr=page.getByTestId('host-share-qr').locator('img');
    await qr.waitFor();
    const img=await qr.getAttribute('src');
    assert.match(img,/^data:image\/png;base64,/);
    const raster=pngjs.PNG.sync.read(Buffer.from(img.split(',')[1],'base64'));
    const read=jsQR(new Uint8ClampedArray(raster.data),raster.width,raster.height);
    assert.equal(read?.data,prodFixtureInvite);
    assert.ok(read?.data.startsWith(productionHome+'#sidesend=1.'));
    assert.equal(await page.getByText(prodFixtureToken,{exact:false}).count(),0);
    await page.getByTestId('leave').click();
    await clean();
    console.log('PASS simulated dedicated production origin: pinned downloads, explicit local join, local production QR; corporate/preview are no-LAN fixed handoffs');
  }
} finally { await browser.close(); }
