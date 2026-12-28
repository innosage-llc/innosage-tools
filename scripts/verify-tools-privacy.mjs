import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright';
import jsQR from 'jsqr';
import pngjs from 'pngjs';
import { checkLanShare } from './lan-share.e2e.mjs';
import { toolDocuments } from './tools-export.mjs';

const fixture = 'InnoSage sample 4291';
const canary = encodeURIComponent(fixture);
const stagingHost = 'https://tools-staging.innosage.co';
const analytics = /static\.cloudflareinsights\.com|\/cdn-cgi\/zaraz|\/cdn-cgi\/rum|google-analytics\.com|googletagmanager\.com/i;
const mime = new Map([
  ['.mjs', 'application/javascript'], ['.html', 'text/html'], ['.js', 'application/javascript'], ['.css', 'text/css'], ['.txt', 'text/plain'],
  ['.json', 'application/json'], ['.woff2', 'font/woff2'], ['.png', 'image/png'], ['.svg', 'image/svg+xml'],
]);

async function localExport() {
  const directory = resolve('out');
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://tools.localhost');
      if (/^\/(?:tools\/)?qrcode\/.+/.test(url.pathname)) {
        response.writeHead(302, { Location: '/tools/qrcode' }).end();
        return;
      }
      const path = decodeURIComponent(url.pathname).replace(/^\/tools(?:\/|$)/, '').replace(/^\/|\/$/g, '');
      const file = resolve(directory, path ? (extname(path) ? path : `${path}.html`) : 'index.html');
      if (!file.startsWith(directory + sep)) {
        response.writeHead(404).end();
        return;
      }
      const bytes = await readFile(file);
      response.writeHead(200, { 'content-type': mime.get(extname(file)) ?? 'application/octet-stream' }).end(bytes);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, origin: `http://tools.localhost:${server.address().port}` };
}

function allowedRequest(request, origin) {
  const url = new URL(request.url());
  if (url.protocol === 'data:' || url.protocol === 'blob:' || url.protocol === 'about:') return true;
  if (url.origin !== origin || !['GET', 'HEAD'].includes(request.method())) return false;
  if ([url.href, ...Object.values(request.headers())].some(value => value.includes(canary) || value.includes(fixture))) return false;
  // Pages can normalize Next's HEAD probe for /tools to the static root.
  if (request.method() === 'HEAD' && url.pathname === '/' && !url.search) return true;
  const asset = /^\/tools\/(?:_next\/static\/[\w./-]+|video-scissors\/ffmpeg\/[\w.-]+|photo-restore-engine\/(?:runtime\/[\w.-]+|[\w.-]+)|release(?:-assets)?\.json|(?:icon\d|apple-icon)\.png)$/;
  if (asset.test(url.pathname)) return [...url.searchParams.keys()].every(key => /^(?:icon[12]|apple-icon)(?:\.[a-z0-9]+\.png)?$/.test(key));
  const path = url.pathname.replace(/\/$/, '');
  const base = toolDocuments.map(document => document === 'index' ? '/tools' : `/tools/${document}`);
  if (base.includes(path)) return [...url.searchParams.keys()].every(key => key === '_rsc');
  return /^\/(?:tools(?:\/[a-z0-9-]+)?\/)?__next\.[\w.-]+\.txt$/.test(url.pathname) &&
    [...url.searchParams.keys()].every(key => key === '_rsc');
}

async function download(page, name) {
  const [saved] = await Promise.all([
    page.waitForEvent('download'), page.getByRole('button', { name, exact: true }).click(),
  ]);
  return readFile(await saved.path());
}

async function checkTool(browser, origin, document) {
  const context = await browser.newContext();
  const unexpected = [];
  context.on('request', request => {
    if (!allowedRequest(request, origin)) {
      const url = new URL(request.url());
      unexpected.push(`${request.method()} ${url.origin}${url.pathname}`);
    }
  });
  const page = await context.newPage();
  if (document === 'sidesend') page.on('websocket', () => unexpected.push('unsolicited discovery'));
  page.setDefaultTimeout(20000);
  try {
    const path = document === 'index' ? '/tools/' : `/tools/${document}`;
    const response = await page.goto(origin + path, { waitUntil: 'load', timeout: 30000 });
    assert.equal(response.status(), 200, path);
    const html = await response.text();
    assert.match(html, /http-equiv="Content-Security-Policy"/i, `${document} has an exported policy`);
    assert.doesNotMatch(html, analytics, `Analytics markup in ${path}`);

    if (document === 'lan-share') {
      await page.getByRole('button', { name: '开始配对', exact: true }).waitFor();
      await page.getByText(/Google.*STUN/).waitFor();
      assert.equal(await page.getByRole('img', { name: '配对二维码' }).count(), 0);
    }
    if (document === 'qrcode' || document === 'url-to-qrcode') {
      const isUrl = document === 'url-to-qrcode';
      const value = isUrl ? 'https://example.invalid/sample-4291' : fixture;
      await context.setOffline(true);
      await page.getByRole('textbox', { name: isUrl ? 'Link to share' : 'Text to share' }).fill(value);
      const { data, width, height } = pngjs.PNG.sync.read(await download(page, 'Download PNG'));
      assert.equal(jsQR(new Uint8ClampedArray(data), width, height)?.data, value);
      await context.setOffline(false);
    }
    if (document === 'image-joiner') {
      const image = new pngjs.PNG({ width: 24, height: 32 });
      image.data.fill(255);
      await context.setOffline(true);
      const inputs = page.locator('input[type=file]');
      await inputs.nth(1).waitFor({ state: 'attached' });
      for (const input of (await inputs.all()).reverse()) {
        await input.setInputFiles({ name: fixture + '.png', mimeType: 'image/png', buffer: pngjs.PNG.sync.write(image) });
      }
      await page.getByRole('img', { name: 'Viewport Content' }).nth(1).waitFor();
      await page.locator('button:enabled').filter({ hasText: 'Download Joined Image' }).waitFor();
      const jpeg = await download(page, 'Download Joined Image');
      assert.deepEqual([...jpeg.subarray(0, 3)], [255, 216, 255]);
      await context.setOffline(false);
    }
    if (document === 'markdown-to-pdf') {
      await context.setOffline(true);
      await page.locator('textarea').fill(`# ${fixture}\n\n![Sample](https://example.invalid/sample.png)`);
      await page.getByRole('heading', { name: fixture }).waitFor();
      await page.getByText('[Linked image omitted: Sample]', { exact: true }).waitFor();
      assert.equal(await page.getByRole('img', { name: 'Sample' }).count(), 0);
      await context.setOffline(false);
    }
    if (document === 'svg-to-image') {
      await context.setOffline(true);
      await page.locator('input[type=file]').setInputFiles({ name: `${fixture}.svg`, mimeType: 'image/svg+xml',
        buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24"><rect width="32" height="24" fill="blue"/></svg>') });
      await page.getByRole('img', { name: 'Selected SVG' }).waitFor();
      const png = pngjs.PNG.sync.read(await download(page, 'Download PNG'));
      assert.equal(png.width, 32);
      assert.equal(png.height, 24);
      await context.setOffline(false);
    }
    if (document === 'meeting-fixer') {
      await page.locator('input[type=file]').setInputFiles(resolve('public/video-scissors/demo.mp4'));
      await page.getByRole('button', { name: 'Start Recording', exact: true }).click();
      const stop = page.getByRole('button', { name: 'Stop Recording', exact: true });
      await stop.waitFor();
      await new Promise(resolve => setTimeout(resolve, 1100));
      await stop.click();
      await page.getByRole('button', { name: 'Stitch Recordings' }).click();
      await page.getByText('Successfully stitched recordings!').waitFor({ timeout: 45000 });
    }
    if (document === 'video-to-gif') {
      await page.locator('input[type=file]').setInputFiles(resolve('public/video-scissors/demo.mp4'));
      await page.getByRole('button', { name: 'Convert to GIF' }).click();
      const link = page.getByRole('link', { name: 'Download GIF' });
      await link.waitFor({ timeout: 45000 });
      assert.match(await link.getAttribute('href'), /^blob:/);
    }
    if (document === 'source' && origin.startsWith('https:')) {
      const manifest = await (await context.request.get(`${origin}/tools/release.json`)).json();
      await page.getByText(`Version ${manifest.version}`, { exact: true }).waitFor();
      const source = page.getByRole('link', { name: 'View exact release source on GitHub' });
      assert.equal(await source.getAttribute('href'), `https://github.com/innosage-llc/innosage-tools/commit/${manifest.sourceRevision}`);
      await page.getByRole('link', { name: 'Download the asset manifest' }).waitFor();
    }
    assert.equal(await page.evaluate(value => [localStorage, sessionStorage].some(store =>
      Object.entries(store).some(([key, content]) => key.includes(value) || content.includes(value))), fixture), false);
    await page.goto('about:blank');
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.deepEqual(unexpected, [], `${document} made an unexpected network request`);
    console.log(`PASS ${path}`);
  } finally {
    await context.close();
  }
}

const suppliedOrigin = process.argv[2];
if (suppliedOrigin && suppliedOrigin !== stagingHost && !/^https:\/\/[a-z0-9-]+\.innosage-tools\.pages\.dev$/.test(suppliedOrigin)) {
  throw new Error('Use the Tools staging hostname or an immutable Tools Pages preview origin.');
}
const local = suppliedOrigin ? null : await localExport();
const origin = suppliedOrigin ?? local.origin;
try {
  if (local && (process.env.CI || process.env.LAN_SHARE_E2E)) {
    await checkLanShare(origin.replace('tools.localhost', '127.0.0.1'), process.env.LAN_SHARE_E2E === 'stun');
  }
  const channel = process.env.TOOLS_TEST_CHROME_CHANNEL;
  const browser = await chromium.launch({
    ...(channel ? { channel } : {}),
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  try {
    for (let i = 0; i < toolDocuments.length; i += 3) {
      const results = await Promise.allSettled(toolDocuments.slice(i, i + 3).map(document => checkTool(browser, origin, document)));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    }
    const page = await browser.newPage();
    const legacy = await page.goto(`${origin}/tools/qrcode/ordinary-sample`);
    assert.equal(legacy.status(), 200);
    assert.equal(await page.getByRole('textbox', { name: 'Text to share' }).inputValue(), '');
    assert.match(new URL(page.url()).pathname, /^\/(?:tools\/)?qrcode\/?$/);
    await page.close();
    console.log('PASS retired QR paths open a blank tool');
    if (origin === stagingHost) {
      const context = await browser.newContext();
      const requests = [];
      context.on('request', request => {
        if (analytics.test(request.url())) requests.push(new URL(request.url()).pathname);
      });
      try {
        const stage = await context.newPage();
        for (const path of ['/', '/tools', '/source', '/source/', '/tools/source/']) {
          const response = await stage.goto(origin + path);
          assert.equal(response.status(), 200, path);
          assert.doesNotMatch(await response.text(), analytics, `Analytics markup in ${path}`);
          assert.match(response.headers()['x-robots-tag'] ?? '', /\bnoindex\b/i, path);
        }
        await stage.getByRole('link', { name: 'DevTools', exact: true }).click();
        await stage.getByRole('link', { name: 'Source & release', exact: true }).click();
        await stage.getByRole('heading', { name: 'Source & release' }).waitFor();
        await stage.goto('about:blank');
        await new Promise(resolve => setTimeout(resolve, 250));
        assert.deepEqual(requests, [], 'Found analytics on a staging alias or after navigation');
        console.log('PASS staging aliases and navigation omit analytics and are noindex');
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
} finally {
  local?.server.close();
}
