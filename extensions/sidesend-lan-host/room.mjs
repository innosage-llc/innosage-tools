import { createCipheriv, createDecipheriv, createECDH, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { isIPv4 } from 'node:net';

export const HOST = 'sidesend.local:48862';
export const PORT = 48862;
const ORIGINS = new Set(['https://staging.innosage-tools.pages.dev', 'https://tools-staging.innosage.co']);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const limit = 12_000;
const cap = 8;
const inviteLife = 8 * 60_000;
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

function readRequest(req) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let n = 0;
    const timer = setTimeout(() => {req.destroy();reject(Error('timeout'));}, 3000);
    req.on('data', part => {
      n += part.length;
      if (n > limit) { req.destroy(); reject(Error('size')); }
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

export function createRoom({ sameSubnet, validateSdp, refused = () => {}, life = 1_800_000, inviteAddress } = {}) {
  if (inviteAddress !== undefined && !privateV4(inviteAddress)) throw Error('invalid invite address');
  const inviteHost = inviteAddress ? inviteAddress + ':' + PORT : null;
  const room = createECDH('prime256v1');
  const publicKey = room.generateKeys();
  const start = performance.now();
  const until = Date.now() + life;
  let closed = false;
  const alive = () => (!closed && Date.now() < until && performance.now() < start + life);
  const key = publicKey.toString('base64url');
  let invite;
  const validInvite = () => invite && Date.now() < invite.until && performance.now() < invite.deadline;

  // This capability is handed to the local foreground launcher only. It is
  // never sent by hello or recorded in diagnostics.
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
    return is(msg, 't', 'invite') && msg.t === 'apply' && typeof msg.invite === 'string' &&
      /^[A-Za-z0-9_-]{32}$/.test(msg.invite) && validInvite() &&
      timingSafeEqual(Buffer.from(msg.invite, 'base64url'), invite.token);
  }

  const members = new Map();
  const pairs = new Map();
  const used = new Set(); // Keep retired public keys until the room closes.
  const ready = p => p?.state === 'approved';

  function push(p, message) {
    if (!p || p.events.length >= 24) return false;
    p.events.push(message);
    return true;
  }

  function drop(p, state = 'ended') {
    const was = ready(p);
    p.state = state;
    p.events.length = 0;
    for (const [key, e] of pairs) if (e.caller === p.id || e.callee === p.id) pairs.delete(key);
    if (was) for (const other of members.values()) {
      if (!ready(other)) continue;
      other.events = other.events.filter(event => event.id !== p.id);
      const at = other.events[0]?.t === 'approved' ? 1 : 0;
      if (other.events.length < 24) other.events.splice(at, 0, { t: 'left', id: p.id });
      else drop(other); // Never hide revocation on a full queue.
    }
  }
  const sweep = () => {
    for (const [key, p] of members) {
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
    if (!ready(p) || !is(msg, 't', 'id', 'key', 'sdp') || !uuid.test(msg.id) || !uuid.test(msg.key) || (!validateSdp || !validateSdp(msg.sdp))) throw Error('signal');
    const pair = pairs.get(msg.key);
    const target = [...members.values()].find(other => other.id === msg.id);
    if (!pair || !ready(target)) throw Error('pair');
    if (msg.t === 'offer' && !pair.offered && p.id === pair.caller && target.id === pair.callee) {
      pair.offered = true;
    } else if (msg.t === 'answer' && pair.offered && p.id === pair.callee && target.id === pair.caller) {
      pairs.delete(msg.key);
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
      pairs.set(key, { caller: p.id, callee: other.id, offered: false });
      push(p, { t: 'pair', caller: true, id: other.id, key });
      push(other, { t: 'pair', caller: false, id: p.id, key });
    }
  }

  let budget = 0;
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
    if ((!numeric && req.headers.host !== HOST) || !ORIGINS.has(req.headers.origin) || !sameSubnet?.(req.socket.remoteAddress)) return reply(403);
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
    res.setHeader('Vary', 'Origin');
    if (!alive()) return reply(410);
    if (!['/v1/hello','/v1/session'].includes(req.url)) return reply(404);
    const verb = req.url === '/v1/hello' ? 'GET' : 'POST';
    if (performance.now() - windowStart > 10_000) { budget = 0; windowStart = performance.now(); }
    if (++budget > 160) return reply(429);
    if (req.method === 'OPTIONS') {
      const headers = req.headers['access-control-request-headers'];
      if (req.headers['access-control-request-method'] !== verb ||
          (headers && headers.toLowerCase() !== 'content-type')) return reply(403);
      res.setHeader('Access-Control-Allow-Methods', verb);
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      return reply(200);
    }
    if (req.method !== verb) return reply(405);
    if (verb === 'GET') return reply(200, { v: 1, key, admission: 'auto' });
    if (req.headers['content-type'] !== 'application/json' ||
        (req.headers['content-length'] && Number(req.headers['content-length']) > limit)) return reply(415);
    try {
      const wire = await readRequest(req);
      if (!alive()) return reply(410);
      if (!is(wire,'key','seq','data') || !Number.isInteger(wire.seq) || wire.seq < 0 || wire.seq > 8191) return reply(400);
      const remote = decode(wire.key, 65, 65);
      if (remote[0] !== 4 || remote.equals(publicKey)) return reply(400);
      const ciphertext = decode(wire.data, 18, 9600);
      sweep();
      let member = members.get(wire.key);
      if (!member && (wire.seq !== 0 || members.size >= cap || used.size >= 256 || used.has(wire.key))) return reply(409);
      if (member && (wire.seq !== member.next || member.numeric !== numeric)) return reply(409);
      if (!member) {
        const shared = room.computeSecret(remote);
        const salt = Buffer.concat([publicKey, remote]);
        const reqKey = hkdfSync('sha256', shared, salt, 'sidesend/v1/request', 32);
        const resKey = hkdfSync('sha256', shared, salt, 'sidesend/v1/response', 32);
        let id;
        do { id = randomUUID(); } while ([...members.values()].some(p => p.id.slice(0,6) === id.slice(0,6)));
        member = { id, reqKey, resKey, numeric, events: [], next: 0, last: performance.now(), state: 'new' };
      }
      const iv = nonce(wire.seq);
      const decipher = createDecipheriv('aes-256-gcm', member.reqKey, iv);
      decipher.setAuthTag(ciphertext.subarray(-16));
      const msg = JSON.parse(Buffer.concat([decipher.update(ciphertext.subarray(0,-16)), decipher.final()]).toString('utf8'));
      let response;
      if (member.state === 'new') {
        if (!canApply(msg, numeric)) return reply(403);
        members.set(wire.key, member);
        used.add(wire.key);
        admit(member);
        response = { t: 'ready', id: member.id, until };
      } else response = handle(member, msg);
      member.next++;
      if (ready(member)) member.last = performance.now();
      const cipher = createCipheriv('aes-256-gcm', member.resKey, iv);
      const data = Buffer.concat([cipher.update(JSON.stringify(response)), cipher.final(), cipher.getAuthTag()]);
      reply(200,{ seq: wire.seq, data: data.toString('base64url') });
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
      pairs.clear();
      members.clear();
      used.clear();
      server.close();
      server.closeAllConnections();
    },
  };
}
