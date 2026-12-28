import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const pages = 'innosage-tools.pages.dev';
const policy = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval' 'sha256-test'; connect-src 'self' https://api.github.com";
const html = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${policy}"></head><body><script>app()</script></body></html>`;
const noncePattern = /'nonce-([a-f0-9]{32})'/;

test('only add a fresh bot detection nonce to canonical Tools HTML with a hash policy', async t => {
  const script = await readFile(new URL('../proxy-worker.js', import.meta.url), 'utf8');
  const requests = [];
  const setupPolicy = "default-src 'none'; script-src 'self'; connect-src 'self' https://modelscope.cn/models/amd/realesrgan-x4plus/resolve/2addd562faa69c3b152882f5337ae6c5e2f0fb75/RealESRGAN_x4plus.pth https://cdn-lfs-cn-1.modelscope.cn https://huggingface.co/amd/realesrgan-x4plus/resolve/bda69abcaf525425b371622349e975245ae090c2/RealESRGAN_x4plus.pth https://*.cdn.hf.co; worker-src 'none'; base-uri 'none'";
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script,
    compatibilityDate: '2026-02-03',
    outboundService: request => {
      const url = new URL(request.url);
      requests.push(url);
      if (url.hostname !== pages) return new Response('company site');
      if (url.pathname === '/source/') return new Response(null, { status: 308, headers: { Location: '/source' } });
      if (url.pathname === '/model-setup/photo-restore.mjs') return new Response('model setup module', {headers:{'Content-Type':'text/javascript; charset=utf-8','Content-Security-Policy':setupPolicy,'Referrer-Policy':'no-referrer'}});
      if (url.pathname === '/release.json') return Response.json({ version: '0.1.19' });
      return new Response(html, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': policy,
          'Cache-Control': 'public, max-age=0',
          ETag: '"fixture"',
        },
      });
    },
  }));
  t.after(() => worker.dispose());
  const get = path => worker.dispatchFetch('https://innosage.co' + path);
  const nonces = [];
  for (const path of ['/tools/source', '/tools/source', '/tools']) {
    const response = await get(path);
    const directives = response.headers.get('Content-Security-Policy');
    const nonce = directives.match(noncePattern)?.[1];
    assert.ok(nonce);
    assert.equal(directives.replace(noncePattern, '').replace('script-src  ', 'script-src '), policy);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(response.headers.get('ETag'), null);
    const body = await response.text();
    assert.match(body, new RegExp(`content="[^"]*'nonce-${nonce}'`));
    assert.match(body, /<script>app\(\)<\/script>/);
    nonces.push(nonce);
  }
  assert.equal(new Set(nonces).size, nonces.length);
  const modelSetup = await get('/tools/model-setup/photo-restore.mjs');
  assert.equal(modelSetup.headers.get('Content-Security-Policy'), setupPolicy);
  assert.match(modelSetup.headers.get('Content-Type'), /^text\/javascript/);
  assert.equal(await modelSetup.text(), 'model setup module');
  const asset = await get('/tools/release.json');
  assert.deepEqual(await asset.json(), { version: '0.1.19' });
  assert.equal(asset.headers.get('Content-Security-Policy'), null);
  const redirect = await worker.dispatchFetch('https://innosage.co/tools/source/', { redirect: 'manual' });
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get('Location'), '/source');
  assert.equal(await (await get('/')).text(), 'company site');
  // The existing prefix router hands /toolsmith to Pages, without touching its
  // response. It is outside the Tools privacy scope.
  const sibling = await get('/toolsmith');
  assert.doesNotMatch(sibling.headers.get('Content-Security-Policy') ?? '', noncePattern);
  assert.notEqual(sibling.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(requests[0].hostname, pages);
  assert.equal(requests[0].pathname, '/source');
});
