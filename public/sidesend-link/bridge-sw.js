/* SideSend's opt-in link bridge. Scope is /tools/sidesend-link/ only.
 * No storage, cloud signaling, plaintext file bytes, proxy or arbitrary route. */
// This no-import script mirrors lib/sidesend-sites.mjs. Each response is still
// bound to the exact origin and /tools/sidesend page of its initiating client.
const allowedSites = new Set(['https://staging.innosage-tools.pages.dev', 'https://tools-staging.innosage.co', 'https://innosage-tools.pages.dev']);
const approvedPaths = new Set(['/tools/sidesend', '/tools/sidesend/']);
const framePrefix = '/tools/sidesend-link/';
const waiting = new Map();
const alpha = /^[a-f0-9]{32}$/;
function isPrivateV4(ip) {
  if (typeof ip !== 'string' || !/^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/.test(ip)) return false;
  const [a,b,c,d] = ip.split('.').map(Number);
  return c <= 255 && b <= 255 && d > 0 && d < 255 &&
    (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
}
function sender(source) {
  try {
    if (!source || source.type !== 'window') return false;
    const url = new URL(source.url);
    return url.origin === self.location.origin && allowedSites.has(url.origin) &&
      approvedPaths.has(url.pathname) && !url.search;
  } catch { return false; }
}
function token() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
}
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('message', event => {
  const reply = event.ports[0];
  const msg = event.data;
  if (!reply || !sender(event.source) || event.origin !== self.location.origin ||
      !msg || typeof msg !== 'object' || Object.keys(msg).length !== 2 ||
      msg.t !== 'sidesend-link/open-v1' || !isPrivateV4(msg.ip)) return;
  const now = Date.now();
  for (const [id, item] of waiting) if (item.until <= now) waiting.delete(id);
  if (waiting.size >= 8 || [...waiting.values()].some(item => item.clientId === event.source.id)) return reply.postMessage({t:'busy'});
  const id = token();
  waiting.set(id, { ip: msg.ip, clientId: event.source.id, until: now + 10_000 });
  setTimeout(() => waiting.delete(id), 10_000);
  reply.postMessage({t:'sidesend-link/frame-v1', path: framePrefix + id + '.html'});
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(framePrefix) || !url.pathname.endsWith('.html')) return;
  // Intercept all frame routes in our scope, even on expiration or worker restart.
  // No numeric address, room token or SDP is ever in requests to the static site.
  const id = url.pathname.slice(framePrefix.length, -5);
  const item = alpha.test(id) && waiting.get(id);
  if (!item || url.search || event.request.method !== 'GET' || event.request.mode !== 'navigate' ||
      event.request.destination !== 'iframe' || (event.clientId && event.clientId !== item.clientId) ||
      item.until <= Date.now()) {
    event.respondWith(new Response(null,{status:404,headers:{'Cache-Control':'no-store'}}));
    return;
  }
  waiting.delete(id);
  event.respondWith(frame(item.ip));
});
async function frame(ip) {
  const origin = 'http://' + ip + ':48862';
  const script = '(' + runFrame.toString() + ')(' + JSON.stringify(origin + '/v1/') + ');';
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(script)));
  const hash = btoa(String.fromCharCode(...digest));
  return new Response('<!doctype html><meta charset="utf-8"><title>SideSend local link</title><script>' + script + '</script>', {
    headers: {
      'Content-Type':'text/html; charset=utf-8', 'Cache-Control':'no-store', 'Referrer-Policy':'no-referrer',
      'X-Content-Type-Options':'nosniff',
      'Content-Security-Policy':"default-src 'none'; script-src 'sha256-" + hash + "'; connect-src " + origin +
        "/v1/; frame-ancestors 'self'; form-action 'none'; base-uri 'none'; object-src 'none'",
    },
  });
}
function runFrame(base) {
  if (window === parent) return;
  let port;
  const active = new Map();
  // A private MessagePort is bound to the trusted same-origin SideSend parent.
  // It never accepts a URL, headers, dynamic method or arbitrary response size.
  window.addEventListener('message', event => {
    if (port || event.source !== parent || event.origin !== location.origin ||
        !['/tools/sidesend','/tools/sidesend/'].includes(parent.location.pathname) ||
        event.data !== 'sidesend-link/bind-v1' || event.ports.length !== 1) return;
    port = event.ports[0];
    port.onmessage = e => void dispatch(e.data);
    port.postMessage({t:'ready'});
  });
  async function dispatch(msg) {
    if (!msg || !Number.isSafeInteger(msg.id)) return;
    if (msg.t === 'cancel') {
      active.get(msg.id)?.stop.abort();
      active.delete(msg.id);
      return;
    }
    const hello = msg.path === 'hello';
    const forward = msg.path === 'forward';
    // 512 KiB plaintext plus its GCM tag, Base64URL and the fixed JSON fields.
    const bound = forward ? 710_000 : 12_000;
    if (msg.t !== 'request' || active.has(msg.id) ||
        (!hello && msg.path !== 'session' && !forward) ||
        (hello ? msg.body !== undefined : typeof msg.body !== 'string' || msg.body.length > bound)) return;
    const usedLanes = [...active.values()].filter(entry => entry.forward === forward).length;
    if (usedLanes >= (forward ? 4 : 1)) { port.postMessage({id:msg.id,t:'error'}); return; }
    const stop = new AbortController();
    active.set(msg.id, { stop, forward });
    try {
      const url = base + msg.path;
      let reply;
      try {
        reply = await fetch(url, {
          method: hello ? 'GET' : 'POST', mode:'cors', cache:'no-store', credentials:'omit', redirect:'error', referrerPolicy:'no-referrer',
          ...(hello ? {} : {headers:{'Content-Type':'application/json'}, body:msg.body}),
          targetAddressSpace:'local', signal:AbortSignal.any([stop.signal,AbortSignal.timeout(hello ? 45_000 : forward ? 20_000 : 5000)]),
        });
      } catch {
        if (!stop.signal.aborted) port.postMessage({id:msg.id,t:'network'});
        return;
      }
      if (reply.redirected || reply.url !== url || !reply.body) throw Error('local endpoint');
      if (!reply.ok) {
        if (reply.status >= 400 && reply.status <= 599) port.postMessage({id:msg.id,t:'status',status:reply.status});
        else throw Error('local status');
        return;
      }
      const reader = reply.body.getReader();
      const responseLimit = hello ? 512 : bound;
      const decoder = new TextDecoder('utf-8',{fatal:true});
      let body = '';
      let used = 0;
      try {
        for (;;) {
          let part;
          try { part = await reader.read(); }
          catch {
            if (!stop.signal.aborted) port.postMessage({id:msg.id,t:'network'});
            return;
          }
          const { value, done } = part;
          if (done) break;
          if (value.byteLength > responseLimit - used) throw Error('response too large');
          used += value.byteLength;
          body += decoder.decode(value,{stream:true});
        }
      } finally { void reader.cancel().catch(()=>{}); }
      body += decoder.decode();
      port.postMessage({id:msg.id,t:'response',body});
    } catch { port.postMessage({id:msg.id,t:'error'}); }
    finally { active.delete(msg.id); }
  }
}
