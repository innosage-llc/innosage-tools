// Local fixture (default) or exact stable staging URL (argument), no LAN
// daemon required. Browser captures one deliberate discovery attempt only,
// and cancels it to model an unavailable local host without probing other names.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { chromium } from 'playwright';

const origin = 'https://staging.innosage-tools.pages.dev';
const url = origin + '/tools/sidesend';
const website = process.argv[2];
if (website && website !== url) throw Error('Use only canonical SideSend staging');
const simulated = !website;
const expectedURL = 'http://sidesend.local:48862/v1/hello';
const mime = {'.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript','.woff2':'font/woff2','.png':'image/png','.zip':'application/zip'};
const hash = b => createHash('sha256').update(b).digest('hex');
const browser = await chromium.launch({ channel: 'chromium' });
try {
  for (const [os,ua,other] of [
    ['mac','Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36','windows'],
    ['windows','Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36','mac'],
    ['iphone','Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15 Version/27.2 Mobile/15E148 Safari/604.1',null],
    ['android','Mozilla/5.0 (Linux; Android 17; Android) AppleWebKit/537.36 Chrome/159.0.0.0 Mobile Safari/537.36',null],
  ]) {
    const context = await browser.newContext({ userAgent: ua, acceptDownloads: true, viewport: { width: other ? 1180 : 390, height: 900 } });
    const localCalls = [];
    let leaks = 0;
    await context.route('**/*', async route=>{
      const dest = new URL(route.request().url());
      if (dest.href === expectedURL) {
        localCalls.push(route.request().method());
        return route.abort();
      }
      if (dest.origin !== origin || !dest.pathname.startsWith('/tools/') || !['GET','HEAD'].includes(route.request().method())) {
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
    const p = await context.newPage();
    p.on('websocket', () => leaks++);
    await p.goto(url);
    const page = p.getByTestId('sidesend');
    await page.waitFor();
    await p.waitForFunction(() => document.querySelector('h1')?.textContent?.includes('桌边传'));
    if (other) {
      const item = p.getByTestId('lan-host-'+os);
      await item.getByText('推荐', {exact:false}).waitFor();
      assert.match(await item.innerText(), /推荐/);
      assert.doesNotMatch(await p.getByTestId('lan-host-'+other).innerText(), /推荐/);
      const zip = 'sidesend-lan-'+os+'-0.2.0.zip';
      assert.equal(await item.getAttribute('href'), '/tools/'+zip);
      if (simulated) assert.equal(hash(await readFile('out/'+zip)), hash(await readFile('public/'+zip)));
      else {
        const [download] = await Promise.all([p.waitForEvent('download'),item.click()]);
        assert.equal(download.url(), origin+'/tools/'+zip);
        assert.equal(hash(await readFile(await download.path())), hash(await readFile('public/'+zip)));
      }
      assert.ok(await p.getByText('Node.js 22', {exact:false}).count());
    } else {
      await p.getByText('手机无需安装，只负责加入。',{exact:false}).waitFor();
      assert.equal(await p.getByTestId('lan-host-mac').count(),0);
      assert.equal(await p.getByTestId('lan-host-windows').count(),0);
    }
    assert.equal(localCalls.length,0);
    await p.getByTestId('discover').click();
    await p.getByTestId('sidesend-notice').filter({hasText:'D1'}).waitFor({timeout:10000});
    assert.deepEqual(localCalls,['GET']);
    assert.equal(await p.getByTestId('lan-fingerprint').count(),0);
    assert.equal(await p.getByTestId('join').count(),0);
    assert.equal(await p.getByTestId('peer').count(),0);
    assert.equal(leaks,0);
    console.log('PASS',os,'browser presentation and missing host');
    await context.close();
  }
} finally { await browser.close(); }
