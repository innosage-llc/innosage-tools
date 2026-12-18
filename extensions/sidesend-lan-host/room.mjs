import { createCipheriv, createDecipheriv, createECDH, createHmac, ECDH, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { isIPv4 } from 'node:net';

export const HOST = 'sidesend.local:48862';
export const PORT = 48862;
const staging = Object.freeze({
  origin: 'https://staging.innosage-tools.pages.dev',
  origins: Object.freeze(['https://staging.innosage-tools.pages.dev', 'https://tools-staging.innosage.co']),
});
const production = Object.freeze({
  origin: 'https://innosage-tools.pages.dev',
  origins: Object.freeze(['https://innosage-tools.pages.dev']),
});

export function siteConfig(site) {
  if (site === 'staging') return staging;
  if (site === 'production') return production;
  throw new Error('invalid SideSend site');
}
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const limit = 12_000;
const forwardLimit = 136_000;
const legacyMaxFile = 64 * 1024 * 1024;
const partSize = 98_304;
const cap = 8;
const inviteLife = 8 * 60_000;
const pollRetryWindow = 12_000;
const hostRoute = 'host-disk-v3';
const idleLimit = 25_000;
const diskCloseLimit = 120_000;
const privateV4 = ip => isIPv4(ip) && /^(10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip);
const is = (o, ...keys) => o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k));

function decode(text, min, max) {
  if (typeof text !== 'string' || text.length > Math.ceil(max * 4 / 3) || !/^[\w-]+$/.test(text)) throw Error('encoding');
  const b = Buffer.from(text, 'base64url');
  if (b.length < min || b.length > max || b.toString('base64url') !== text) throw Error('length');
  return b;
}

function nonce(seq) {
  const b = Buffer.alloc(12);
  b.writeUInt32BE(seq, 8);
  return b;
}

function readRequest(req, max = limit) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let n = 0;
    const timer = setTimeout(() => {req.destroy();reject(Error('timeout'));}, 3000);
    req.on('data', part => {
      n += part.length;
      if (n > max) { req.destroy(); reject(Error('size')); }
      else parts.push(part);
    });
    req.on('close', () => {clearTimeout(timer); reject(Error('socket'));});
    req.on('error', reject);
    req.on('end', () => {
      clearTimeout(timer);
      try {resolve(JSON.parse(Buffer.concat(parts).toString('utf8')));}catch {reject(Error('json'));}
    });
  });
}

export function createRoom({ sameSubnet, validateSdp, refused = () => {}, life = 1_800_000, inviteAddress, forward = false, hostOnly = false, short = false, site = 'staging' } = {}) {
  const { origin, origins } = siteConfig(site);
  const entry = origin + '/tools/sidesend';
  hostOnly = hostOnly === true;
  forward = hostOnly || forward === true;
  if (inviteAddress !== undefined && !privateV4(inviteAddress)) throw Error('invalid invite address');
  const inviteHost = inviteAddress ? inviteAddress + ':' + PORT : null;
  // Match the hosted link transport: canonical private dotted IPv4 with a
  // non-broadcast host octet. Keep the existing numeric invitation unchanged.
  short = short === true && inviteHost !== null && !/\.(?:0|255)$/.test(inviteAddress);
  const room = createECDH('prime256v1');
  const publicKey = room.generateKeys();
  const start = performance.now();
  const until = Date.now() + life;
  let closed = false;
  const alive = () => (!closed && Date.now() < until && performance.now() < start + life);
  const key = publicKey.toString('base64url');
  let invite;
  const validInvite = () => invite && Date.now() < invite.until && performance.now() < invite.deadline;

  // Only the foreground launcher and an explicitly requesting, already joined
  // browser on the host machine receive this capability. The latter response is
  // encrypted. It is never sent by hello or by the short address.
  function invitation() {
    if (!inviteHost || !alive()) return null;
    if (!validInvite()) {
      invite?.token.fill(0);
      const now = performance.now();
      const remaining = Math.min(inviteLife, start + life - now, until - Date.now());
      if (remaining < 1) return null;
      invite = {
        token: randomBytes(24),
        until: Math.min(until, Date.now() + Math.floor(remaining)),
        deadline: now + remaining,
      };
    }
    return { ip: inviteAddress, key, token: invite.token.toString('base64url'), until: invite.until };
  }

  function canApply(msg, numeric) {
    if (!numeric) return is(msg, 't') && msg.t === 'apply';
    if (short && is(msg, 't', 'locator') && msg.t === 'apply' && msg.locator === 1) return true;
    return is(msg, 't', 'invite') && msg.t === 'apply' && typeof msg.invite === 'string' &&
      /^[A-Za-z0-9_-]{32}$/.test(msg.invite) && validInvite() &&
      timingSafeEqual(Buffer.from(msg.invite, 'base64url'), invite.token);
  }

  const members = new Map();
  const pairs = new Map();
  const transfers = new Map();
  const used = new Set(); // Keep retired public keys until the room closes.
  const ready = p => p?.state === 'approved';

  function push(p, message) {
    if (!p || p.events.length >= 24) return false;
    p.events.push(message);
    return true;
  }

  function otherPeer(p, pair) {
    if (!pair || (p.id !== pair.caller && p.id !== pair.callee)) return null;
    const id = p.id === pair.caller ? pair.callee : pair.caller;
    return [...members.values()].find(m => m.id === id && ready(m));
  }

  function publicShare(text) {
    const point = decode(text, 65, 65);
    if (point[0] !== 4 || !ECDH.convertKey(point, 'prime256v1').equals(point)) throw Error('point');
    return text;
  }

  function clearTransfer(x) {
    transfers.delete(x.id);
    if (x.pair.transfer === x.id) x.pair.transfer = null;
    for (const peer of [x.sender, x.recipient]) {
      peer.events = peer.events.filter(e => e.id !== x.id);
      if (peer.pollRetry?.transfer === x.id) peer.pollRetry = undefined;
    }
    x.senderSecret?.fill(0);
    x.recipientSecret?.fill(0);
    x.frame?.fill(0);
    x.frame = null;
  }

  function finishTransfer(x, targets, ok = false) {
    clearTransfer(x);
    for (const peer of targets) {
      if (ready(peer) && !push(peer, { t: 'fwd-result', id: x.id, ok })) drop(peer);
    }
  }

  function controlForward(p, msg) {
    const busy = { t: 'fwd-busy' };
    const pong = { t: 'pong' };
    if (hostOnly && msg.t === 'fwd-reset' && is(msg, 't')) {
      for (const x of transfers.values()) {
        if (!ready(p)) break;
        if (x.sender === p || x.recipient === p) finishTransfer(x, [x.sender === p ? x.recipient : x.sender]);
      }
      return { t: ready(p) ? 'fwd-reset-done' : 'end' };
    }
    if (!hostOnly && msg.t === 'fwd-enable' && is(msg, 't', 'key', 'id')) {
      const pair = pairs.get(msg.key);
      const peer = otherPeer(p, pair);
      if (!peer || peer.id !== msg.id) throw Error('pair');
      if (pair.forwardReady) return pong;
      pair.enabled.add(p.id);
      if (pair.enabled.size !== 2) return pong;
      if (p.events.length >= 24 || peer.events.length >= 24) return busy;
      pair.forwardReady = true;
      push(p, { t: 'fwd-ready', id: peer.id, key: msg.key });
      push(peer, { t: 'fwd-ready', id: p.id, key: msg.key });
      return pong;
    }
    if (msg.t === 'fwd-offer' && is(msg, 't', 'key', 'bytes', 'keyShare')) {
      const pair = pairs.get(msg.key);
      const peer = otherPeer(p, pair);
      if (!peer || !pair.forwardReady || !Number.isSafeInteger(msg.bytes) || msg.bytes < 0 || (!hostOnly && msg.bytes > legacyMaxFile)) throw Error('offer');
      const keyShare = publicShare(msg.keyShare);
      if (pair.transfer || transfers.size >= 4 || peer.events.length >= 24) return busy;
      const id = randomUUID();
      pair.transfer = id;
      transfers.set(id, {
        id, pair, sender: p, recipient: peer, bytes: msg.bytes,
        count: Math.ceil(msg.bytes / partSize) + (hostOnly ? 2 : 1), next: 0, frame: null,
        expires: performance.now() + 60_000,
      });
      push(peer, { t: 'fwd-offer', id, peer: p.id, bytes: msg.bytes, keyShare });
      return { t: 'fwd-offered', id };
    }
    if (typeof msg.id !== 'string' || !uuid.test(msg.id)) throw Error('id');
    const cancel = msg.t === 'fwd-cancel' && is(msg, 't', 'id');
    const answer = msg.t === 'fwd-answer' && is(msg, 't', 'id', 'accept', 'keyShare') &&
      typeof msg.accept === 'boolean' && (msg.accept ? typeof msg.keyShare === 'string' : msg.keyShare === '');
    const finish = msg.t === 'fwd-finish' && is(msg, 't', 'id', 'ok') && typeof msg.ok === 'boolean';
    if (!cancel && !answer && !finish) throw Error('forward control');
    const x = transfers.get(msg.id);
    if (cancel) {
      if (!x) return pong;
      if (x.sender !== p && x.recipient !== p) throw Error('cancel');
      finishTransfer(x, [p === x.sender ? x.recipient : x.sender]);
      return pong;
    }
    // In-flight room commands may arrive after a simultaneous cancel or expiry.
    // Do not tear down a good signaling session for an already closed transfer.
    if (!x) return finish ? { t: 'fwd-gone', id: msg.id } : pong;
    if (answer) {
      if (x.recipient !== p || x.senderSecret) throw Error('answer');
      if (!msg.accept) {
        finishTransfer(x, [x.sender]);
        return pong;
      }
      const keyShare = publicShare(msg.keyShare);
      if (x.sender.events.length >= 24) {
        finishTransfer(x, [x.sender]);
        return pong;
      }
      x.senderSecret = randomBytes(32);
      x.recipientSecret = randomBytes(32);
      // Progress (not polling) renews the data lease. Disk streaming has
      // no independent whole-file deadline before the room itself expires.
      x.expires = hostOnly ? start + life : performance.now() + 600_000;
      x.activity = performance.now();
      x.window = x.activity;
      x.requests = 0;
      push(x.sender, { t: 'fwd-send', id: x.id, secret: x.senderSecret.toString('base64url'), keyShare });
      return { t: 'fwd-receive', id: x.id, secret: x.recipientSecret.toString('base64url') };
    }
    if (x.recipient !== p || !x.recipientSecret || x.next !== x.count) throw Error('finish');
    finishTransfer(x, [x.sender], msg.ok);
    return { t: 'fwd-finished', id: msg.id };
  }

  function rawForward(wire, req, numeric, reply) {
    if (!is(wire, 'id', 'op', 'n', 'data', 'mac') || typeof wire.id !== 'string' || !uuid.test(wire.id) ||
        !['push', 'pull'].includes(wire.op) || !Number.isSafeInteger(wire.n) || wire.n < 0 ||
        typeof wire.data !== 'string' || (wire.op === 'pull' && wire.data !== '') ||
        wire.data.length > Math.ceil((partSize + 16) * 4 / 3) || !/^[A-Za-z0-9_-]*$/.test(wire.data)) return reply(400);
    const x = transfers.get(wire.id);
    const pushing = wire.op === 'push';
    const peer = pushing ? x?.sender : x?.recipient;
    const secret = pushing ? x?.senderSecret : x?.recipientSecret;
    if (!secret || !ready(peer) || peer.numeric !== numeric || peer.address !== req.socket.remoteAddress ||
        peer.origin !== req.headers.origin) return reply(403);
    const expected = createHmac('sha256', secret)
      .update(['sidesend/fwd/v1', wire.id, wire.op, String(wire.n), wire.data].join('\n'))
      .digest();
    let mac;
    try { mac = decode(wire.mac, 32, 32); } catch { return reply(403); }
    if (!timingSafeEqual(expected, mac)) return reply(403);
    const now = performance.now();
    if (now - x.window >= 10_000) { x.requests = 0; x.window = now; }
    if (++x.requests > 256) return reply(429);
    if (wire.n >= x.count) return reply(409);
    if (pushing) {
      if (wire.n !== x.next + (x.frame ? 1 : 0)) return reply(409);
      // v3: bounded encrypted header, exact declared file bytes, then a
      // mandatory encrypted 32-byte digest (including for zero-byte files).
      const trailer = hostOnly && wire.n === x.count - 1;
      const length = trailer ? 48 : Math.min(partSize, x.bytes - (wire.n - 1) * partSize) + 16;
      if (hostOnly && x.frame) {
        // No second decoded ciphertext buffer while waiting for a pull.
        // Content and canonical encoding are checked on actual admission.
        if (wire.data.length !== Math.ceil(length * 4 / 3)) return reply(400);
        return reply(200, { t: 'wait' });
      }
      const frame = wire.n === 0 ? decode(wire.data, 17, 1040) : decode(wire.data, length, length);
      if (x.frame) {
        frame.fill(0);
        return reply(200, { t: 'wait' });
      }
      x.frame = frame;
      x.activity = now;
      return reply(200, { t: 'stored' });
    }
    if (wire.n !== x.next) return reply(409);
    if (!x.frame) return reply(200, { t: 'wait' });
    const data = x.frame.toString('base64url');
    x.frame.fill(0);
    x.frame = null;
    x.next++;
    x.activity = now;
    return reply(200, { t: 'chunk', data });
  }

  function drop(p, state = 'ended') {
    const was = ready(p);
    p.state = state;
    p.events.length = 0;
    p.pollRetry = undefined;
    for (const [key, e] of pairs) {
      if (e.caller !== p.id && e.callee !== p.id) continue;
      pairs.delete(key);
      const x = transfers.get(e.transfer);
      if (x) finishTransfer(x, [x.sender === p ? x.recipient : x.sender]);
    }
    if (was) for (const other of members.values()) {
      if (!ready(other)) continue;
      other.events = other.events.filter(event => event.id !== p.id);
      if (other.pollRetry?.peer === p.id) other.pollRetry = undefined;
      const at = other.events[0]?.t === 'approved' ? 1 : 0;
      if (other.events.length < 24) other.events.splice(at, 0, { t: 'left', id: p.id });
      else drop(other); // Never hide revocation on a full queue.
    }
  }
  const sweep = () => {
    const now = performance.now();
    for (const x of transfers.values()) {
      // After the trailer has been consumed, the receiver must flush the
      // verified bytes to disk before acknowledging delivery. A bounded grace
      // period doesn't extend membership, room expiry, or the data lease.
      const idle = hostOnly && x.next === x.count ? diskCloseLimit : idleLimit;
      if (!alive() || now >= x.expires || (x.activity !== undefined && now - x.activity >= idle)) {
        finishTransfer(x, [x.sender, x.recipient]);
      }
    }
    for (const [key, p] of members) {
      if (p.pollRetry && now >= p.pollRetry.until) p.pollRetry = undefined;
      if (!alive() || performance.now() - p.last >= 22_000) {
        drop(p);
        members.delete(key);
      }
    }
  };

  function handle(p, msg) {
    if (p.state === 'ended') return { t: 'end' };
    if (is(msg, 't') && msg.t === 'poll') return p.events.shift() ?? { t: 'pong' };
    if (is(msg, 't') && msg.t === 'leave') { drop(p); return { t: 'end' }; }
    if (is(msg, 't') && msg.t === 'host-share') {
      const invite = short && ready(p) && p.address === inviteAddress && invitation();
      return invite ? { t: 'host-share', ...invite } : { t: 'host-share-denied' };
    }
    if (forward && ready(p) && typeof msg?.t === 'string' && msg.t.startsWith('fwd-')) return controlForward(p, msg);
    if (hostOnly || !ready(p) || !is(msg, 't', 'id', 'key', 'sdp') || !uuid.test(msg.id) || !uuid.test(msg.key) || (!validateSdp || !validateSdp(msg.sdp))) throw Error('signal');
    const pair = pairs.get(msg.key);
    const target = [...members.values()].find(other => other.id === msg.id);
    if (!pair || !ready(target)) throw Error('pair');
    if (msg.t === 'offer' && !pair.offered && p.id === pair.caller && target.id === pair.callee) {
      pair.offered = true;
    } else if (msg.t === 'answer' && pair.offered && !pair.answered && p.id === pair.callee && target.id === pair.caller) {
      if (forward) pair.answered = true;
      else pairs.delete(msg.key);
    } else throw Error('step');
    if (!push(target, { t: msg.t, id: p.id, key: msg.key, sdp: msg.sdp })) throw Error('queue');
    return { t: 'pong' };
  }

  function admit(p) {
    // Only called after an eligible request proves possession of its ephemeral
    // session key and explicitly applies. This is room membership, not consent
    // to a file transfer.
    p.state = 'approved';
    push(p, { t: 'approved' });
    for (const other of members.values()) {
      if (p === other || !ready(other)) continue;
      if (p.events.length >= 24 || other.events.length >= 24) continue;
      const key = randomUUID();
      pairs.set(key, { caller: p.id, callee: other.id, offered: false, enabled: new Set(), forwardReady: hostOnly });
      if (hostOnly) {
        push(p, { t: 'fwd-ready', id: other.id, key });
        push(other, { t: 'fwd-ready', id: p.id, key });
      } else {
        push(p, { t: 'pair', caller: true, id: other.id, key });
        push(other, { t: 'pair', caller: false, id: p.id, key });
      }
    }
  }

  let budget = 0, forwardBudget = 0;
  let shortBudget = 0, shortWindow = performance.now();
  let windowStart = performance.now();
  const server = createServer({ maxHeaderSize: 4096, requestTimeout: 5000, headersTimeout: 3500 }, async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, body ? { 'Content-Type': 'application/json' } : {});
      res.end(body && JSON.stringify(body));
    };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const numeric = inviteHost !== null && req.headers.host === inviteHost;
    if (short && req.url === '/sidesend') {
      // The LAN entry point returns only a locator, never a bearer, key,
      // room state, mutable redirect, CORS grant, or application response.
      if (!numeric || !sameSubnet?.(req.socket.remoteAddress)) return reply(403);
      if (req.method !== 'GET') return reply(405);
      if (req.headers['transfer-encoding'] || (req.headers['content-length'] !== undefined &&
          req.headers['content-length'] !== '0')) return reply(400);
      if (!alive()) return reply(410);
      const now = performance.now();
      if (now - shortWindow >= 10_000) { shortWindow = now; shortBudget = 0; }
      if (++shortBudget > 32) return reply(429);
      res.writeHead(303, { Location: entry + '#sidesend=2.' + inviteAddress });
      res.end();
      return;
    }
    if ((!numeric && req.headers.host !== HOST) || !origins.includes(req.headers.origin) || !sameSubnet?.(req.socket.remoteAddress)) return reply(403);
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
    res.setHeader('Vary', 'Origin');
    if (!alive()) return reply(410);
    const forwarding = forward && req.url === '/v1/forward';
    if (!forwarding && !['/v1/hello','/v1/session'].includes(req.url)) return reply(404);
    const verb = req.url === '/v1/hello' ? 'GET' : 'POST';
    if (performance.now() - windowStart > 10_000) { budget = 0; forwardBudget = 0; windowStart = performance.now(); }
    if (forwarding ? ++forwardBudget > 1100 : ++budget > 160) return reply(429);
    if (req.method === 'OPTIONS') {
      const headers = req.headers['access-control-request-headers'];
      if (req.headers['access-control-request-method'] !== verb ||
          (headers && headers.toLowerCase() !== 'content-type')) return reply(403);
      res.setHeader('Access-Control-Allow-Methods', verb);
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      return reply(200);
    }
    if (req.method !== verb) return reply(405);
    if (verb === 'GET') return reply(200, { v: 1, key, admission: 'auto', ...(forward ? {forward: hostOnly ? hostRoute : 'lan-only-v1'} : {}) });
    const max = forwarding ? forwardLimit : limit;
    if (req.headers['content-type'] !== 'application/json' ||
        (req.headers['content-length'] && Number(req.headers['content-length']) > max)) return reply(415);
    try {
      const wire = await readRequest(req, max);
      if (!alive()) return reply(410);
      if (forwarding) {
        sweep();
        return rawForward(wire, req, numeric, reply);
      }
      if (!is(wire,'key','seq','data') || !Number.isInteger(wire.seq) || wire.seq < 0 || wire.seq > 8191) return reply(400);
      const remote = decode(wire.key, 65, 65);
      if (remote[0] !== 4 || remote.equals(publicKey)) return reply(400);
      const ciphertext = decode(wire.data, 18, 9600);
      sweep();
      let member = members.get(wire.key);
      if (!member && (wire.seq !== 0 || members.size >= cap || used.size >= 256 || used.has(wire.key))) return reply(409);
      if (member && (member.numeric !== numeric || (forward && (member.address !== req.socket.remoteAddress || member.origin !== req.headers.origin)))) return reply(409);
      if (member && wire.seq !== member.next) {
        const saved = member.pollRetry;
        // Exact replay of the last already-authenticated read-only poll only.
        // No new decryption/encryption, event consumption or lease refresh.
        if (hostOnly && ready(member) && saved?.seq === wire.seq && wire.seq === member.next - 1 &&
            performance.now() < saved.until && ciphertext.length === saved.request.length && timingSafeEqual(ciphertext, saved.request)) {
          return reply(200, saved.response);
        }
        return reply(409);
      }
      if (!member) {
        const shared = room.computeSecret(remote);
        const salt = Buffer.concat([publicKey, remote]);
        const reqKey = hkdfSync('sha256', shared, salt, 'sidesend/v1/request', 32);
        const resKey = hkdfSync('sha256', shared, salt, 'sidesend/v1/response', 32);
        let id;
        do { id = randomUUID(); } while ([...members.values()].some(p => p.id.slice(0,6) === id.slice(0,6)));
        member = { id, reqKey, resKey, numeric, address: req.socket.remoteAddress, origin: req.headers.origin, events: [], next: 0, last: performance.now(), state: 'new' };
      }
      const iv = nonce(wire.seq);
      const decipher = createDecipheriv('aes-256-gcm', member.reqKey, iv);
      decipher.setAuthTag(ciphertext.subarray(-16));
      const msg = JSON.parse(Buffer.concat([decipher.update(ciphertext.subarray(0,-16)), decipher.final()]).toString('utf8'));
      member.pollRetry = undefined;
      let response;
      if (member.state === 'new') {
        if (!canApply(msg, numeric)) return reply(403);
        members.set(wire.key, member);
        used.add(wire.key);
        admit(member);
        response = { t: 'ready', id: member.id, until, ...(hostOnly ? { route: hostRoute } : {}),
          ...(short && member.address === inviteAddress ? { shortAddress: inviteAddress } : {}) };
      } else response = handle(member, msg);
      member.next++;
      if (ready(member)) member.last = performance.now();
      const cipher = createCipheriv('aes-256-gcm', member.resKey, iv);
      const data = Buffer.concat([cipher.update(JSON.stringify(response)), cipher.final(), cipher.getAuthTag()]);
      const encrypted = { seq: wire.seq, data: data.toString('base64url') };
      if (hostOnly && ready(member) && msg.t === 'poll' && is(msg, 't')) {
        member.pollRetry = { seq: wire.seq, request: ciphertext, response: encrypted, until: performance.now() + pollRetryWindow,
          peer: response.t === 'fwd-ready' ? response.id : undefined,
          transfer: response.t === 'fwd-offer' || response.t === 'fwd-send' ? response.id : undefined };
      }
      reply(200, encrypted);
      // Keep the used session key until room shutdown to prevent seq 0 replay.
    } catch {
      refused();
      if (!res.destroyed && !res.headersSent) reply(400);
    }
  });
  server.maxConnections = 24;
  server.keepAliveTimeout = 3000;
  server.maxRequestsPerSocket = 16;
  server.on('clientError', (_error, socket) => socket.destroy());
  return {
    publicKey, server, sweep, invitation,
    close() {
      closed = true;
      for (const x of transfers.values()) clearTransfer(x);
      pairs.clear();
      members.clear();
      used.clear();
      server.close();
      server.closeAllConnections();
    },
  };
}
