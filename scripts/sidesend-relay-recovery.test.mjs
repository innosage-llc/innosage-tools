import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createECDH, createHmac, hkdfSync } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { createRoom, HOST } from '../extensions/sidesend-lan-host/room.mjs';

const stage = 'https://staging.innosage-tools.pages.dev';
const alias = 'https://tools-staging.innosage.co';
const address = '192.168.1.20';
const hostPort = address + ':48862';
const mode = 'host-disk-v3';
const stamp = seq => { const iv = Buffer.alloc(12); iv.writeUInt32BE(seq, 8); return iv; };
const point = () => { const ecdh = createECDH('prime256v1'); ecdh.generateKeys(); return ecdh; };

async function fixture(action, config = {}) {
  const room = createRoom({ hostOnly: true, inviteAddress: address, short: true,
    sameSubnet: ip => ['127.0.0.1','127.0.0.2'].includes(ip), ...config });
  room.server.listen(0, '127.0.0.1');
  await once(room.server, 'listening');
  function request(path, body, { origin = stage, host = HOST, localAddress = '127.0.0.1' } = {}) {
    return new Promise((resolve,reject) => {
      const req = http.request({ hostname: '127.0.0.1', localAddress, port: room.server.address().port,
        path, method: body ? 'POST' : 'GET', headers: { Host: host, Origin: origin,
          ...(body ? {'Content-Type':'application/json'} : {}) } }, res => {
        const parts = [];
        res.on('data', p => parts.push(p));
        res.on('end', () => {
          const data = Buffer.concat(parts).toString();
          resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null });
        });
      });
      req.on('error', reject);
      req.end(body && JSON.stringify(body));
    });
  }
  try { await action(request, room); } finally { room.close(); }
}

async function guest(request, config) {
  const hello = await request('/v1/hello',null,config);
  assert.equal(hello.body.forward, mode);
  const server = Buffer.from(hello.body.key,'base64url');
  const ecdh = point();
  const client = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(server);
  const salt = Buffer.concat([server,client]);
  const derive = usage => hkdfSync('sha256', shared, salt, 'sidesend/v1/' + usage, 32);
  const reqKey = derive('request'), resKey = derive('response');
  let seq = 0;
  const wire = msg => {
    const n = seq++;
    const cipher = createCipheriv('aes-256-gcm', reqKey, stamp(n));
    const data = Buffer.concat([cipher.update(JSON.stringify(msg)),cipher.final(),cipher.getAuthTag()]).toString('base64url');
    return { key: client.toString('base64url'), seq: n, data };
  };
  const exchange = (body, over = config) => request('/v1/session',body,over);
  const decode = ({status,body}) => {
    assert.equal(status,200);
    const bytes = Buffer.from(body.data,'base64url');
    const decipher = createDecipheriv('aes-256-gcm',resKey,stamp(body.seq));
    decipher.setAuthTag(bytes.subarray(-16));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(0,-16)),decipher.final()]).toString());
  };
  const send = async msg => decode(await exchange(wire(msg)));
  const poll = () => send({t:'poll'});
  const first = await send(config?.host === hostPort ? {t:'apply',locator:1} : {t:'apply'});
  assert.equal(first.route,mode);
  assert.deepEqual(await poll(),{t:'approved'});
  return { id:first.id, wire, exchange, decode, send, poll };
}

async function paired(request) {
  const a = await guest(request);
  const b = await guest(request);
  const lost = a.wire({t:'poll'});
  const response = await a.exchange(lost);
  const { key } = a.decode(response);
  assert.deepEqual(a.decode(response),{t:'fwd-ready',id:b.id,key});
  assert.deepEqual(await b.poll(),{t:'fwd-ready',id:a.id,key});
  return {a,b,key,lost,response};
}

test('host-only peers are paired immediately; an exact last poll can be recovered without consuming again', async () => {
  await fixture(async request => {
    const {a,b,lost,response} = await paired(request);
    const replay = await a.exchange(lost);
    assert.deepEqual(replay,response);
    assert.deepEqual(await a.poll(),{t:'pong'});
    assert.equal((await a.exchange(lost)).status,409);
    assert.equal((await b.exchange(b.wire({t:'offer',id:a.id,key:'00000000-0000-4000-8000-000000000000',sdp:'unused'}))).status,400);
  });
});

test('poll is tied to address, origin, locator and exact last encrypted envelope', async t => {
  await fixture(async request => {
    const {a,lost,response}=await paired(request);
    assert.equal((await a.exchange(lost,{origin:alias})).status,409);
    assert.equal((await a.exchange(lost,{host:hostPort})).status,409);
    try {
      assert.equal((await a.exchange(lost,{localAddress:'127.0.0.2'})).status,409);
    } catch (error) {
      if (process.platform !== 'darwin' || error.code !== 'EADDRNOTAVAIL') throw error;
      t.diagnostic('Darwin CI has no second loopback address; cross-origin, host, epoch and ciphertext gates still exercised');
    }
    const data = Buffer.from(lost.data,'base64url');
    data[0] ^= 1;
    assert.equal((await a.exchange({...lost,data:data.toString('base64url')})).status,409);
    assert.deepEqual(await a.exchange(lost),response);
    await fixture(async otherRoom => {
      assert.equal((await otherRoom('/v1/session',lost)).status,409);
    });
  });
});

test('poll cache expires, never refreshes member lease, and cannot return revoked peer eligibility', async t => {
  let clock = Math.trunc(performance.now());
  t.mock.method(performance,'now',() => clock);
  await fixture(async request => {
    const {a,b,lost,response} = await paired(request);
    clock += 11_000;
    assert.deepEqual(await a.exchange(lost),response);
    clock += 2_000;
    assert.equal((await a.exchange(lost)).status,409);
    clock += 9_000;
    assert.equal((await a.exchange(a.wire({t:'poll'}))).status,409);
    assert.equal((await b.exchange(b.wire({t:'poll'}))).status,409);
  });
  await fixture(async request => {
    const {a,lost}=await paired(request);
    clock += 2000;
    assert.equal((await a.exchange(lost)).status,410);
  }, {life:1000});
  await fixture(async request => {
    const {a,b,lost}=await paired(request);
    assert.deepEqual(await b.send({t:'leave'}),{t:'end'});
    assert.equal((await a.exchange(lost)).status,409);
    assert.deepEqual(await a.poll(),{t:'left',id:b.id});
  });
});

test('reconnect reset aborts ciphertext in flight and never replays a file mutation', async () => {
  await fixture(async request => {
    const {a,b,key}=await paired(request);
    const offer = a.wire({t:'fwd-offer',key,bytes:1,keyShare:point().getPublicKey().toString('base64url')});
    const {id}=a.decode(await a.exchange(offer));
    assert.equal((await a.exchange(offer)).status,409);
    const data = Buffer.alloc(17).toString('base64url');
    const push = secret => request('/v1/forward', {id,op:'push',n:0,data,mac:createHmac('sha256',secret)
      .update(['sidesend/fwd/v1',id,'push','0',data].join('\n')).digest('base64url')});
    assert.equal((await push(Buffer.alloc(32))).status,403);
    assert.equal((await b.poll()).id,id);
    const accept=b.wire({t:'fwd-answer',id,accept:true,keyShare:point().getPublicKey().toString('base64url')});
    assert.equal(b.decode(await b.exchange(accept)).t,'fwd-receive');
    const {secret}=await a.poll();
    assert.equal((await b.exchange(accept)).status,409);
    const credential = Buffer.from(secret,'base64url');
    assert.deepEqual((await push(credential)).body,{t:'stored'});
    assert.deepEqual(await b.send({t:'fwd-reset'}),{t:'fwd-reset-done'});
    assert.equal((await push(credential)).status,403);
    assert.deepEqual(await a.poll(),{t:'fwd-result',id,ok:false});
    assert.deepEqual(await b.poll(),{t:'pong'});
    assert.equal((await a.send({t:'fwd-offer',key,bytes:1,keyShare:point().getPublicKey().toString('base64url')})).t,'fwd-offered');
  });
});

const partSize = 98_304;
const share = () => point().getPublicKey().toString('base64url');

function rawFrame(request, id, op, secret, n, body = Buffer.alloc(0)) {
  const data = body.toString('base64url');
  const mac = createHmac('sha256', Buffer.from(secret, 'base64url'))
    .update(['sidesend/fwd/v1', id, op, String(n), data].join('\n')).digest('base64url');
  return request('/v1/forward', { id, op, n, data, mac });
}

async function stream(request, pair, bytes) {
  const {a,b,key} = pair;
  const keyShare = share();
  const {id} = await a.send({t:'fwd-offer', key, bytes, keyShare});
  assert.deepEqual(await b.poll(), {t:'fwd-offer',id,peer:a.id,bytes,keyShare});
  const emptyKey = Buffer.alloc(32).toString('base64url');
  assert.equal((await rawFrame(request,id,'push',emptyKey,0,Buffer.alloc(17))).status,403);
  assert.equal((await rawFrame(request,id,'pull',emptyKey,0)).status,403);
  const rec = await b.send({t:'fwd-answer',id,accept:true,keyShare:share()});
  const sent = await a.poll();
  assert.equal(rec.t, 'fwd-receive');
  assert.equal(sent.t, 'fwd-send');
  return {id, push:(n, data) => rawFrame(request,id,'push',sent.secret,n,data),
    pull:n => rawFrame(request,id,'pull',rec.secret,n)};
}

test('hello and authenticated ready identify the disk protocol on both supported locators', async () => {
  await fixture(async request => {
    for (const host of [HOST,hostPort]) await guest(request,{host});
  });
});

test('large disk offers are size declarations, not memory reservations; invalid sizes fail', async () => {
  await fixture(async request => {
    const pair = await paired(request);
    for (const bytes of [64 * 1024**2 + 1, 2**32 + 91, Number.MAX_SAFE_INTEGER]) {
      const {id,push,pull} = await stream(request, pair, bytes);
      assert.deepEqual((await push(0,Buffer.alloc(17))).body,{t:'stored'});
      assert.equal((await pull(0)).body.t,'chunk');
      assert.deepEqual((await push(1,Buffer.alloc(partSize + 16))).body,{t:'stored'});
      assert.deepEqual(await pair.b.send({t:'fwd-cancel',id}),{t:'pong'});
      assert.deepEqual(await pair.a.poll(),{t:'fwd-result',id,ok:false});
      assert.equal((await pull(1)).status,403);
    }
  });
  for (const bytes of [-1, 0.5, 2**53]) await fixture(async request => {
    const {a,key} = await paired(request);
    assert.equal((await a.exchange(a.wire({t:'fwd-offer', key, bytes, keyShare:share()}))).status,400);
  });
});

test('one ciphertext slot, ordered exact-size data and mandatory digest trailer; receipt follows finish', async () => {
  await fixture(async request => {
    const pair = await paired(request);
    for (const size of [0, partSize, partSize + 7]) {
      const {id,push,pull} = await stream(request, pair, size);
      const frames = [Buffer.alloc(17), ...(size ? [Buffer.alloc(partSize+16,1)] : []),
        ...(size > partSize ? [Buffer.alloc(7+16,2)] : []), Buffer.alloc(48,3)];
      assert.equal((await push(0,Buffer.alloc(1041))).status,400);
      assert.equal((await push(0,Buffer.alloc(16))).status,400);
      for (const [n,frame] of frames.entries()) {
        assert.deepEqual((await pull(n)).body,{t:'wait'});
        if (n > 0) assert.equal((await push(n,frame.subarray(1))).status,400);
        assert.deepEqual((await push(n,frame)).body,{t:'stored'});
        assert.equal((await push(n,frame)).status,409);
        assert.equal((await pull(n+1)).status,409);
        if (n+1 < frames.length) assert.deepEqual((await push(n+1,frames[n+1])).body,{t:'wait'});
        assert.deepEqual((await pull(n)).body,{t:'chunk',data:frame.toString('base64url')});
        assert.equal((await pull(n)).status,409);
      }
      assert.equal((await push(frames.length,Buffer.alloc(48))).status,409);
      assert.deepEqual(await pair.a.poll(),{t:'pong'});
      assert.deepEqual(await pair.b.send({t:'fwd-finish',id,ok:true}),{t:'fwd-finished',id});
      assert.deepEqual(await pair.a.poll(),{t:'fwd-result',id,ok:true});
      assert.equal((await pull(0)).status,403);
    }
  });
  await fixture(async request => {
    const pair = await paired(request);
    const {id,push,pull} = await stream(request,pair,0);
    await push(0,Buffer.alloc(17));
    await pull(0);
    await push(1,Buffer.alloc(48));
    // Queuing is not consumption; receipt must not reach the sender yet.
    assert.equal((await pair.b.exchange(pair.b.wire({t:'fwd-finish',id,ok:true}))).status,400);
    assert.deepEqual(await pair.a.poll(),{t:'pong'});
  });
});

test('progress past ten minutes, followed by bounded disk flush grace with live peers', async t => {
  let now = 1000;
  t.mock.method(performance,'now',() => now);
  await fixture(async request => {
    const pair = await paired(request);
    const blocks = 31;
    const {id,push,pull} = await stream(request,pair,blocks*partSize);
    const tick = async () => {
      now += 20_000;
      await pair.a.poll();
      await pair.b.poll();
    };
    // Progress every 20s; never extend the independent 22s membership lease via a file request.
    const data = Buffer.alloc(partSize+16);
    for (let n = 0; n <= blocks+1; n++) {
      await tick();
      assert.equal((await push(n,n === 0 ? Buffer.alloc(17) : n === blocks+1 ? Buffer.alloc(48) : data)).body.t,'stored');
      assert.equal((await pull(n)).body.t,'chunk');
    }
    await tick();
    await tick();
    assert.deepEqual(await pair.b.send({t:'fwd-finish',id,ok:true}),{t:'fwd-finished',id});
    assert.deepEqual(await pair.a.poll(),{t:'fwd-result',id,ok:true});
  });
  await fixture(async request => {
    const pair = await paired(request);
    const {id,push,pull} = await stream(request,pair,0);
    await push(0,Buffer.alloc(17));
    await pull(0);
    await push(1,Buffer.alloc(48));
    await pull(1);
    for (let n = 1; n <= 6; n++) {
      now += 20_000;
      const expected = n === 6 ? {t:'fwd-result',id,ok:false} : {t:'pong'};
      assert.deepEqual(await pair.a.poll(),expected);
      assert.deepEqual(await pair.b.poll(),expected);
    }
    assert.deepEqual(await pair.b.send({t:'fwd-finish',id,ok:true}),{t:'fwd-gone',id});
  });
});

test('disk forward request budget and ordinary data inactivity lease stay in force', async t => {
  let now = 0;
  t.mock.method(performance,'now',() => now);
  await fixture(async request => {
    const pair = await paired(request);
    const {id,push,pull} = await stream(request,pair,partSize);
    for (let n = 0; n < 256; n++) assert.deepEqual((await pull(0)).body,{t:'wait'});
    assert.equal((await pull(0)).status,429);
    now += 10_000;
    assert.deepEqual((await push(0,Buffer.alloc(17))).body,{t:'stored'});
    now += 10_000;
    await pair.a.poll();
    await pair.b.poll();
    // Waiting on an occupied slot isn't progress and cannot keep the frame alive.
    assert.deepEqual((await push(1,Buffer.alloc(partSize+16))).body,{t:'wait'});
    now += 15_000;
    assert.equal((await pull(0)).status,403);
    assert.deepEqual(await pair.a.poll(),{t:'fwd-result',id,ok:false});
  });
});

test('even during disk flush grace the room lifetime wins', async t => {
  let now = 0;
  t.mock.method(performance,'now',() => now);
  await fixture(async request => {
    const pair = await paired(request);
    const {id,push,pull} = await stream(request,pair,0);
    for (const [n,frame] of [Buffer.alloc(17),Buffer.alloc(48)].entries()) {
      await push(n,frame);
      await pull(n);
    }
    now += 5000;
    assert.equal((await pair.b.exchange(pair.b.wire({t:'fwd-finish',id,ok:true}))).status,410);
    assert.equal((await pull(1)).status,410);
  },{life:5000});
});

test('room expiry is absolute for an accepted transfer making progress, on both site scopes', async t => {
  let mono = 0;
  let wall = 1_700_000_000_000;
  t.mock.method(performance,'now',() => mono);
  t.mock.method(Date,'now',() => wall);
  for (const [site, clock] of [['staging','monotonic'],['production','wall']]) {
    await fixture(async (transport, room) => {
      const request = (path,body,opts) => transport(path,body,{
        origin: site === 'production' ? 'https://innosage-tools.pages.dev' : stage, ...opts,
      });
      const pair = await paired(request);
      const lifetime = 5000;
      const {push,pull} = await stream(request,pair,partSize);
      assert.deepEqual((await push(0,Buffer.alloc(17))).body,{t:'stored'});
      assert.equal((await pull(0)).body.t,'chunk');

      const tick = delta => {
        if (clock === 'monotonic') mono += delta;
        else wall += delta;
      };
      tick(lifetime-1);
      assert.deepEqual((await push(1,Buffer.alloc(partSize+16))).body,{t:'stored'});
      assert.ok(room.invitation());
      tick(1);

      assert.equal((await pull(1)).status,410);
      assert.equal((await request('/v1/hello')).status,410);
      assert.equal((await pair.a.exchange(pair.a.wire({t:'poll'}))).status,410);
      assert.equal(room.invitation(),null);
    },{site,life:5000});
  }
});
