// Loopback-only test adapter for SIDESEND_LOCAL=1. No external signaling.
// Run after npm run build. It serves only out/ and simulates the Cloudflare
// ingress IP; the actual extension and guest still negotiate real WebRTC.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve, extname } from 'node:path';
import { WebSocketServer } from 'ws';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const config = JSON.parse(readFileSync('workers/sidesend/wrangler.jsonc'));
const mf = new Miniflare(convertV4MiniflareOptions({
  modulesRoot: resolve('.'),
  modules: ['workers/sidesend/worker.mjs', 'workers/sidesend/protocol.mjs', 'lib/sidesend-sdp.mjs']
    .map(file => ({ path: resolve(file), type: 'ESModule' })),
  compatibilityDate: config.compatibility_date,
  cf: false,
  bindings: { REVIEW_START: String(Date.now() - 1000) },
  durableObjects: { ROOMS: { className: 'DiscoveryRoom', useSQLite: true } },
}));
await mf.ready;
const mime = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
  '.zip': 'application/zip', '.woff2': 'font/woff2', '.png': 'image/png', '.txt': 'text/plain',
};
const server = http.createServer((request, response) => {
  const url = (request.url || '').split('?')[0];
  if (request.headers.host !== '127.0.0.1:8798' || !/^\/tools\/[\w./-]+$/.test(url) || url.includes('..')) {
    response.writeHead(403).end(); return;
  }
  const file = resolve('out' + url.slice(6) + (url === '/tools/sidesend' ? '.html' : ''));
  try {
    const bytes = readFileSync(file);
    response.writeHead(200, { 'Content-Type': mime[extname(file)] || 'application/octet-stream' }).end(bytes);
  } catch { response.writeHead(404).end(); }
});
server.listen(8798, '127.0.0.1');
const ws = new WebSocketServer({ host: '127.0.0.1', port: 8799, maxPayload: 8192 });
ws.on('connection', async (client, request) => {
  if (request.headers.host !== '127.0.0.1:8799' || !/^\/v1\/(host|guest)$/.test(request.url)) return client.close(4000);
  client.pause();
  client.on('error', () => client.terminate());
  const res = await mf.dispatchFetch('https://discovery.test' + request.url, { headers: {
    Upgrade: 'websocket', Origin: request.headers.origin, 'CF-Connecting-IP': process.env.SIDESEND_LOCAL_SPLIT === '1' && request.url.endsWith('/guest')
      ? '2001:db8::1' : '192.0.2.1',
  } });
  const remote = res.webSocket;
  if (!remote) return client.close(4000);
  remote.addEventListener('message', event => client.send(event.data));
  remote.addEventListener('close', event => client.close(event.code >= 4000 ? event.code : 1000));
  remote.addEventListener('error', () => client.close(4000));
  remote.accept();
  client.on('message', (data, binary) => remote.send(binary ? data : data.toString()));
  client.on('close', () => remote.close(1000));
  client.resume();
});
console.log('SideSend loopback test ready: http://127.0.0.1:8798/tools/sidesend');
