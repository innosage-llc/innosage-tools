/* Exported-browser integration; only fixture RTC is forced to fail.
 * Production room, encrypted protocols, OPFS and download run unchanged.
 * HTTP is confined to loopback; no DNS, hosted requests or LNA/ICE claims. */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { extname, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createRoom, HOST } from '../extensions/sidesend-lan-host/room.mjs';
import { validSdp } from '../lib/sidesend-sdp.mjs';

const origin = 'https://staging.innosage-tools.pages.dev';
const pageUrl = origin + '/tools/sidesend';
const local = 'http://sidesend.local:48862';
const routes = new Set(['/v1/hello', '/v1/session', '/v1/forward']);
const timeout = 12_000;
const chunk = 96 * 1024;
const hash = data => createHash('sha256').update(data).digest('hex');
const mime = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
  '.woff2': 'font/woff2', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico':'image/x-icon',
};
const offerSdp = [
  'v=0','o=- 123456 2 IN IP4 127.0.0.1','s=-','t=0 0','a=group:BUNDLE 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel','c=IN IP4 0.0.0.0',
  'a=candidate:1 1 udp 2113937151 192.168.1.2 51523 typ host',
  'a=ice-ufrag:ABCD','a=ice-pwd:abcdefghijklmnopqrstuvwx',
  'a=fingerprint:sha-256 '+'AB:'.repeat(31)+'AA','a=setup:actpass','a=mid:0','a=sctp-port:5000','',
].join('\r\n');

function installFailingRtc(sdp) {
  const evidence = window.__fixtureRtc = { offers: 0, answers: 0, remote: 0, failed: 0 };
  const query = navigator.permissions.query.bind(navigator.permissions);
  navigator.permissions.query = descriptor => descriptor.name === 'local-network'
    ? Promise.resolve(Object.assign(new EventTarget(), { state: 'granted' })) : query(descriptor);
  window.RTCPeerConnection = class extends EventTarget {
    iceGatheringState = 'complete';
    connectionState = 'new';
    constructor(options) {
      super();
      if (options.iceServers.length !== 0) throw new Error('Fixture must not configure ICE servers');
    }
    createDataChannel(label) { return { label, ordered: true, close() {} }; }
    async createOffer() { evidence.offers++; return { type: 'offer', sdp }; }
    async createAnswer() { evidence.answers++; return { type: 'answer', sdp: sdp.replace('actpass', 'active') }; }
    async setLocalDescription(description) {
      this.localDescription = description;
      if (description.type === 'answer') this.failAfter(3100);
    }
    async setRemoteDescription(description) {
      evidence.remote++;
      if (description.type === 'answer') this.failAfter(100);
    }
    failAfter(delay) {
      this.timer = setTimeout(() => {
        if (this.connectionState === 'closed') return;
        this.connectionState = 'failed';
        evidence.failed++;
        this.onconnectionstatechange();
      }, delay);
    }
    close() { this.connectionState = 'closed'; clearTimeout(this.timer); }
  };
}

function loopback(port, path, method, incoming, body) {
  return new Promise((done, fail) => {
    const headers = { Host: HOST, Origin: incoming.origin };
    for (const key of ['content-type', 'access-control-request-method', 'access-control-request-headers']) {
      if (incoming[key]) headers[key] = incoming[key];
    }
    if (body) headers['content-length'] = body.length;
    const request = http.request({ hostname: '127.0.0.1', port, path, method, headers, agent: false }, response => {
      const pieces = [];
      response.on('error', fail);
      response.on('data', data => pieces.push(data));
      response.on('end', () => done({ response, bytes: Buffer.concat(pieces) }));
    });
    request.on('error', fail);
    request.setTimeout(4000, () => request.destroy(new Error('Loopback deadline')));
    request.end(body ?? undefined);
  });
}

assert.equal(validSdp(offerSdp), true, 'Use valid synthetic RTC signaling');
const fixtureName = 'private-fixture-' + randomBytes(8).toString('hex') + '.bin';
const data = randomBytes(chunk + 4097);
const marker = 'synthetic-unencrypted-marker-' + randomBytes(8).toString('hex');
data.write(marker, 99);
const prohibited = [marker, fixtureName, hash(data)].map(value => Buffer.from(value));
const traffic = { binary: [], requests: 0, forbidden: 0, failure: [] };
let accepted = false;

function inspectWire(body) {
  if (!body) return;
  assert.ok(!prohibited.some(pattern => body.includes(pattern)), 'Unencrypted fixture material appeared on the host wire');
}

const room = createRoom({
  forward: true, validateSdp: validSdp, sameSubnet: ip => ip === '127.0.0.1', life: 60_000,
});
let browser;
const watchdog = setTimeout(() => {
  process.stderr.write('SideSend loopback fixture exceeded 55 seconds\n');
  room.close();
  process.exit(1);
}, 55_000).unref();

async function makeGuest(role, width) {
  const context = await browser.newContext({
    acceptDownloads: true, serviceWorkers: 'block', viewport: {width, height: 840},
  });
  await context.addInitScript(installFailingRtc, offerSdp);
  const page = await context.newPage();
  page.setDefaultTimeout(timeout);
  page.on('websocket', () => traffic.forbidden++);
  page.on('pageerror', error => traffic.failure.push('Page error: ' + error.name));
  await context.route('**/*', async route => {
    const request = route.request();
    const { href, origin: actual, pathname } = new URL(request.url());
    try {
      if (actual === local && routes.has(pathname) && href === local + pathname) {
        const method = request.method();
        assert.ok(['GET', 'OPTIONS', 'POST'].includes(method));
        const headers = await request.allHeaders();
        assert.equal(headers.origin, origin, 'Exact app origin');
        assert.equal(headers.cookie, undefined, 'No cookies on local requests');
        const body = request.postDataBuffer();
        inspectWire(body);
        let frame;
        if (method === 'POST' && pathname === '/v1/forward') {
          frame = JSON.parse(body.toString());
          traffic.binary.push({ role, op: frame.op, n: frame.n, bytes: frame.data.length,
            accepted, outcome: null });
          assert.equal(accepted, true, 'No forward requests before receiver clicks accept');
          assert.equal(frame.op, role === 'sender' ? 'push' : 'pull');
          assert.ok(Number.isSafeInteger(frame.n) && frame.n >= 0);
        }
        traffic.requests++;
        const sample = frame ? traffic.binary.at(-1) : null;
        const { response, bytes } = await loopback(room.server.address().port, pathname, method, headers, body);
        assert.equal(response.statusCode, 200, 'Real local host accepted fixture request');
        inspectWire(bytes);
        if (sample) sample.outcome = JSON.parse(bytes.toString()).t;
        const relevant = ['access-control-allow-origin', 'access-control-allow-methods', 'access-control-allow-headers',
          'cache-control', 'content-type', 'vary'];
        const trusted = Object.fromEntries(relevant.filter(k => typeof response.headers[k] === 'string').map(k => [k, response.headers[k]]));
        return await route.fulfill({ status: response.statusCode, headers: trusted, body: bytes });
      }
      if (actual === origin && pathname.startsWith('/tools/') && ['GET', 'HEAD'].includes(request.method())) {
        let file = pathname.slice('/tools/'.length);
        if (file === 'sidesend') file += '.html';
        assert.ok(/^[\w./-]+$/.test(file) && !file.split('/').includes('..'), 'Only local export files');
        const path = resolve('out', file);
        return await route.fulfill({ contentType: mime[extname(path)] ?? 'application/octet-stream', body: await readFile(path) });
      }
      if (request.url() === origin + '/favicon.ico') return await route.fulfill({status: 204});
      traffic.forbidden++;
    } catch (error) {
      traffic.failure.push(error instanceof assert.AssertionError ? error.message.split('\n')[0] : error.code ?? error.name);
    }
    await route.abort().catch(() => {});
  });
  await page.goto(pageUrl, { waitUntil: 'load', timeout });
  await page.getByTestId('discover').waitFor();
  assert.equal(await page.evaluate(() => isSecureContext), true);
  return page;
}

async function confirmLeave(guest, action) {
  const [notice] = await Promise.all([
    guest.waitForEvent('dialog', {timeout: 2500}).then(async dialog => {
      const notice = { type: dialog.type(), text: dialog.message() };
      await dialog[action]();
      return notice;
    }),
    guest.getByTestId('leave').click(),
  ]);
  assert.equal(notice.type, 'confirm');
  assert.match(notice.text, /离开将中止传输并清除临时文件/);
}

try {
  room.server.listen(0, '127.0.0.1');
  await once(room.server, 'listening');
  browser = await chromium.launch({ timeout });
  const [sender, receiver] = await Promise.all([makeGuest('sender', 1100),makeGuest('receiver', 390)]);
  assert.equal(traffic.requests, 0, 'No local HTTP before the user chooses to join');
  assert.equal(await sender.getByTestId('forward-opt-in').count(), 0);
  await sender.getByTestId('discover').click();
  await sender.locator('[data-testid=sidesend][data-phase=joined]').waitFor();
  assert.equal(await sender.getByTestId('forward-opt-in').count(), 0, 'No fallback with only one participant');
  await receiver.getByTestId('discover').click();
  for (const guest of [sender, receiver]) {
    await guest.getByTestId('sidesend-notice').filter({hasText:'D4'}).waitFor();
    await guest.getByTestId('forward-peer').waitFor();
    assert.equal(await guest.getByTestId('forward-peer').count(), 1);
    assert.equal(await guest.getByTestId('peer').count(), 0);
    assert.equal(await guest.getByTestId('forward-files').count(), 0);
  }
  const rtc = await Promise.all([sender,receiver].map(p => p.evaluate(() => window.__fixtureRtc)));
  assert.deepEqual(rtc, [{ offers:0, answers:1, remote:1, failed:1 }, { offers:1, answers:0, remote:1, failed:1 }]);
  assert.deepEqual(traffic.binary, [], 'D4 is not permission to send');

  async function offer() {
    await sender.getByTestId('forward-opt-in').click();
    await sender.getByTestId('forward-files').waitFor({state:'attached'});
    assert.equal(await receiver.getByTestId('forward-offer').filter({ has: receiver.getByTestId('forward-accept') }).count(), 0);
    assert.deepEqual(traffic.binary, [], 'Opt-in is not a payload request');
    await sender.getByTestId('forward-files').setInputFiles({ name: fixtureName, mimeType:'application/octet-stream', buffer: data });
    const pending = receiver.locator('[data-testid=forward-offer][data-status=offered]');
    await pending.waitFor();
    assert.match(await pending.innerText(), /设备 [A-Z0-9]{6} 发来一个文件 · 100\.0 KiB/);
    assert.ok(!(await receiver.locator('body').innerText()).includes(fixtureName));
    assert.equal(await receiver.getByTestId('forward-save').count(), 0);
    assert.deepEqual(traffic.binary, [], 'Offer alone cannot send bytes');
    return pending;
  }

  const rejected = await offer();
  await confirmLeave(receiver, 'dismiss');
  await rejected.waitFor();
  assert.equal(await receiver.getByTestId('sidesend').getAttribute('data-phase'), 'joined');
  assert.deepEqual(traffic.binary, [], 'Dismissing the leave warning preserves the offer without sending bytes');
  await rejected.getByTestId('forward-reject').click();
  await sender.locator('[data-testid=forward-transfer][data-status=declined]').waitFor();
  assert.deepEqual(traffic.binary, [], 'Rejected offer cannot send any payload');
  assert.equal(await receiver.getByTestId('forward-save').count(), 0);

  const incoming = await offer();
  const accept = incoming.getByTestId('forward-accept');
  await accept.waitFor({state:'visible'});
  // Bridge permits byte requests only after the actual trusted UI click
  // dispatches in Chromium; marking acceptance from the test is not a room grant.
  await receiver.exposeBinding('__forwardAccepted', ({ frame }) => {
    assert.equal(frame, receiver.mainFrame());
    accepted = true;
  });
  await accept.evaluate(button => button.addEventListener('click', event => {
    if (event.isTrusted) void window.__forwardAccepted();
  }, { once:true, capture:true }));
  await accept.click();

  const save = receiver.getByTestId('forward-save');
  await save.waitFor({timeout: 18_000});
  const received = receiver.locator('[data-testid=forward-offer][data-status=received]');
  assert.equal(await received.getByText(fixtureName,{exact:true}).count(), 1);
  assert.match(await save.getAttribute('href'), /^blob:https:\/\/staging\.innosage-tools\.pages\.dev\//);
  const [download] = await Promise.all([receiver.waitForEvent('download', {timeout}),save.click()]);
  assert.equal(download.suggestedFilename(), fixtureName);
  assert.equal(hash(await readFile(await download.path())), hash(data), 'Verified download of all synthetic bytes');
  await sender.locator('[data-testid=forward-transfer][data-status=delivered]').waitFor();
  const pushes = traffic.binary.filter(f => f.op==='push' && f.outcome==='stored');
  const pulls = traffic.binary.filter(f => f.op==='pull' && f.outcome==='chunk');
  assert.deepEqual(pushes.map(f => f.n), [0,1,2], 'Encrypted metadata and two payload chunks');
  assert.deepEqual(pulls.map(f => f.n), [0,1,2]);
  assert.ok(pushes.every(f => f.bytes > 0));
  assert.ok(pulls.every(f => f.bytes === 0));
  assert.equal(traffic.forbidden, 0, 'No HTTP/WebSocket outside static export or exact LAN endpoints');
  assert.deepEqual(traffic.failure, [], 'Loopback HTTP and Chromium feedback without errors');
  await confirmLeave(receiver, 'accept');
  await receiver.locator('[data-testid=sidesend][data-phase=idle]').waitFor();
  assert.equal(await receiver.getByTestId('forward-save').count(), 0);
  await sender.getByTestId('leave').click();
  console.log('PASS SideSend exported Chromium + real loopback host: forced D4 on two guests, explicit opt-in, no rejected/pre-accept payload,', data.length, 'verified bytes (SHA-256 match), no external route');
} catch (error) {
  if (traffic.failure.length) console.error('Fixture checks:', traffic.failure);
  throw error;
} finally {
  try { await browser?.close(); }
  finally { room.close(); clearTimeout(watchdog); }
}
