import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createECDH, hkdfSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createRoom, HOST, PORT } from '../extensions/sidesend-lan-host/room.mjs';

const ip = '192.168.1.20';
const other = '192.168.1.21';
const origin = 'https://staging.innosage-tools.pages.dev';
const alternate = 'https://tools-staging.innosage.co';
const numeric = ip + ':' + PORT;
const destination = origin + '/tools/sidesend#sidesend=2.' + ip;

function fixture(t, options = {}) {
  const room = createRoom({
    inviteAddress: ip, short: true, forward: true,
    sameSubnet: address => [ip, other].includes(address),
    ...options,
  });
  t.after(() => room.close());
  // Inject the socket source as observed by Node without configuring an actual
  // interface. Exercise the real headers, parser, rate limits and router.
  function request(url, { method = 'GET', host = numeric, source = null, address = other, headers = {}, body } = {}) {
    return new Promise(resolve => {
      const req = Object.assign(new EventEmitter(), {
        method, url, headers: { host, ...(source === null ? {} : { origin: source }), ...headers },
        socket: { remoteAddress: address },
      });
      const out = {};
      const res = {
        setHeader(k, v) { out[k.toLowerCase()] = v; },
        writeHead(status, fields = {}) {
          this.status = status;
          this.headersSent = true;
          for (const [k, v] of Object.entries(fields)) this.setHeader(k, v);
          return this;
        },
        end(value) {
          resolve({ status: this.status, headers: out, body: value === undefined ? '' : JSON.parse(value) });
        },
      };
      room.server.emit('request', req, res);
      if (body !== undefined) {
        req.emit('data', Buffer.from(JSON.stringify(body)));
        req.emit('end');
      }
    });
  }
  return { room, request };
}

function client(room, request, opts = {}) {
  const key = createECDH('prime256v1');
  const raw = key.generateKeys();
  const secret = key.computeSecret(room.publicKey);
  const salt = Buffer.concat([room.publicKey, raw]);
  const reqKey = hkdfSync('sha256', secret, salt, 'sidesend/v1/request', 32);
  const resKey = hkdfSync('sha256', secret, salt, 'sidesend/v1/response', 32);
  let seq = 0;
  return async function send(message, status = 200) {
    const iv = Buffer.alloc(12);
    iv.writeUInt32BE(seq, 8);
    const enc = createCipheriv('aes-256-gcm', reqKey, iv);
    const ciphertext = Buffer.concat([enc.update(JSON.stringify(message)), enc.final(), enc.getAuthTag()]);
    const wire = { key: raw.toString('base64url'), seq, data: ciphertext.toString('base64url') };
    const x = await request('/v1/session', {
      source: origin, ...opts, method: 'POST', headers: { 'content-type': 'application/json' }, body: wire,
    });
    assert.equal(x.status, status, JSON.stringify(message));
    if (status !== 200) return;
    assert.equal(x.body.seq, seq++);
    const plain = Buffer.from(x.body.data, 'base64url');
    const dec = createDecipheriv('aes-256-gcm', resKey, iv);
    dec.setAuthTag(plain.subarray(-16));
    return JSON.parse(Buffer.concat([dec.update(plain.subarray(0,-16)), dec.final()]).toString('utf8'));
  };
}

test('short route is a bodyless, no-cache, no-CORS redirect to the fixed private locator', async t => {
  const { room, request } = fixture(t);
  const res = await request('/sidesend');
  assert.equal(res.status, 303);
  assert.deepEqual(res.headers, {
    'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
    location: destination,
  });
  assert.equal(res.body, '');
  assert.doesNotMatch(res.headers.location, new RegExp(room.invitation().token));
  assert.equal((await request('/sidesend', { source: 'https://other.example' })).headers.location, destination);
  assert.equal((await request('/sidesend', { host: HOST })).status, 403);
  assert.equal((await request('/sidesend', { host: '192.168.1.99:' + PORT })).status, 403);
  assert.equal((await request('/sidesend', { address: '192.168.2.20' })).status, 403);
  for (const method of ['HEAD','POST','OPTIONS']) assert.equal((await request('/sidesend',{ method })).status, 405);
  for (const path of ['/sidesend?next=https://other.example', '/sidesend/', '//sidesend', '/v1/hello']) {
    assert.equal((await request(path)).status, 403);
  }
  assert.equal((await request('/sidesend', { headers: { 'content-length': '1' } })).status, 400);
  assert.equal((await request('/sidesend', { headers: { 'transfer-encoding': 'chunked' } })).status, 400);
});

test('short route requires supported host and active room, with an isolated request budget', async t => {
  const { request } = fixture(t);
  for (let i=0;i<32;i++) assert.equal((await request('/sidesend')).status,303);
  assert.equal((await request('/sidesend')).status,429);
  assert.equal((await request('/v1/hello',{ source:origin })).status,200);
  const expired = fixture(t,{ life:0 });
  assert.equal((await expired.request('/sidesend')).status,410);
  const legacy = fixture(t,{ short:false });
  assert.equal((await legacy.request('/sidesend')).status,403);
  const unsupported = fixture(t,{ inviteAddress:'192.168.1.255' });
  assert.equal((await unsupported.request('/sidesend',{ host:'192.168.1.255:' + PORT })).status,403);
});

test('short admission stays on the exact encrypted numeric path and never alters pinned or mDNS admission', async t => {
  const { room, request } = fixture(t);
  const locator = { t:'apply', locator:1 };
  await client(room,request,{host:HOST})(locator,403);
  await client(room,request,{source:'null'})(locator,403);
  await client(room,request,{source:'https://other.example'})(locator,403);
  await client(room,request,{address:'192.168.2.20'})(locator,403);
  await client(room,request)({t:'apply'},403);
  await client(room,request)({t:'apply',locator:1,invite:room.invitation().token},403);
  await client(room,request)({t:'apply',invite:'a'.repeat(32)},403);
  assert.equal((await client(room,request,{source:alternate})(locator)).t,'ready');
  assert.equal((await client(room,request)({t:'apply',invite:room.invitation().token})).t,'ready');
  assert.equal((await client(room,request,{host:HOST})({t:'apply'})).t,'ready');
  assert.deepEqual((await request('/v1/hello',{ source:origin })).body, {
    v:1, key:room.publicKey.toString('base64url'), admission:'auto', forward:'lan-only-v1',
  });
  const legacy = fixture(t,{short:false});
  await client(legacy.room,legacy.request)(locator,403);
  assert.equal((await client(legacy.room,legacy.request)({t:'apply',invite:legacy.room.invitation().token})).t,'ready');
});

test('only joined host-machine socket receives short address and can request original mobile invite', async t => {
  const { room, request } = fixture(t);
  const owner = client(room,request,{host:HOST,address:ip});
  const guest = client(room,request,{host:HOST,address:other});
  const ready = await owner({t:'apply'});
  assert.equal(ready.shortAddress,ip);
  const invite = await owner({t:'host-share'});
  assert.deepEqual(invite,{t:'host-share',...room.invitation()});
  assert.equal((await guest({t:'apply'})).shortAddress,undefined);
  assert.deepEqual(await guest({t:'host-share'}),{t:'host-share-denied'});
  assert.deepEqual(await owner({t:'leave'}),{t:'end'});
  assert.deepEqual(await owner({t:'host-share'}),{t:'end'});
});

test('staging and production origins are strictly separate, including pinned and short joins', async t => {
  const production = 'https://innosage-tools.pages.dev';
  assert.throws(() => createRoom({site:'https://other.example'}), /invalid SideSend site/);
  assert.throws(() => createRoom({site:'constructor'}), /invalid SideSend site/);
  assert.throws(() => createRoom({site:null}), /invalid SideSend site/);

  const stage = fixture(t);
  const prod = fixture(t,{site:'production'});
  const expected = {
    stage: [stage, origin, [production], destination],
    prod: [prod, production, [origin,alternate,'https://tools.innosage.co'],
      production + '/tools/sidesend#sidesend=2.' + ip],
  };
  for (const [fixtureSite, ownOrigin, foreign, redirect] of Object.values(expected)) {
    const { room, request } = fixtureSite;
    const short = await request('/sidesend');
    assert.equal(short.headers.location,redirect);
    assert.equal(short.headers['access-control-allow-origin'],undefined);
    assert.equal(short.body,'');
    assert.equal((await request('/v1/hello',{source:ownOrigin})).headers['access-control-allow-origin'],ownOrigin);
    const preflight = source => request('/v1/session',{
      source,method:'OPTIONS',headers:{'access-control-request-method':'POST','access-control-request-headers':'content-type'},
    });
    assert.equal((await preflight(ownOrigin)).headers['access-control-allow-origin'],ownOrigin);
    const invite = room.invitation();
    for (const source of foreign) {
      for (const host of [HOST,numeric]) {
        const forbidden = await request('/v1/hello',{source,host});
        assert.equal(forbidden.status,403);
        assert.equal(forbidden.headers['access-control-allow-origin'],undefined);
      }
      assert.equal((await preflight(source)).status,403);
      await client(room,request,{ source })({t:'apply',invite:invite.token},403);
      await client(room,request,{ source })({t:'apply',locator:1},403);
    }
    assert.equal((await client(room,request,{source:ownOrigin})({t:'apply',invite:invite.token})).t,'ready');
    assert.equal((await client(room,request,{source:ownOrigin})({t:'apply',locator:1})).t,'ready');
  }
});
