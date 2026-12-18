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
const mode = 'host-disk-v5';
const stamp = seq => { const iv = Buffer.alloc(12); iv.writeUInt32BE(seq, 8); return iv; };
const point = () => { const ecdh = createECDH('prime256v1'); ecdh.generateKeys(); return ecdh; };

async function fixture(action, config = {}) {
  const room = createRoom({ hostOnly: true, inviteAddress: address, short: true,
    sameSubnet: ip => ['127.0.0.1','127.0.0.2'].includes(ip), ...config });
  room.server.listen(0, '127.0.0.1');
  await once(room.server, 'listening');
  function request(path, body, { origin = stage, host = HOST, localAddress = '127.0.0.1', signal, writeBody } = {}) {
    return new Promise((resolve,reject) => {
      const req = http.request({ hostname: '127.0.0.1', localAddress, port: room.server.address().port,
        path, signal, method: body ? 'POST' : 'GET', headers: { Host: host, Origin: origin,
          ...(body ? {'Content-Type':'application/json'} : {}) } }, res => {
        const parts = [];
        res.on('data', p => parts.push(p));
        res.on('end', () => {
          const data = Buffer.concat(parts).toString();
          resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null });
        });
      });
      req.on('error', reject);
      const payload = body && JSON.stringify(body);
      if (writeBody) writeBody(req,payload);
      else req.end(payload);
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
  await fixture(async (request,room) => {
    const {a,b,key}=await paired(request);
    const offer = a.wire({t:'fwd-offer',key,bytes:1,keyShare:point().getPublicKey().toString('base64url')});
    const {id}=a.decode(await a.exchange(offer));
    assert.equal((await a.exchange(offer)).status,409);
    const data = Buffer.alloc(17).toString('base64url');
    const push = secret => request('/v1/forward', {id,op:'push',n:0,data,mac:createHmac('sha256',secret)
      .update(['sidesend/fwd/v1',id,'push','0',data].join('\n')).digest('base64url')});
    assert.equal((await push(Buffer.alloc(32))).status,403);
    assert.equal((await b.poll()).id,id);
    const keyShare = await exchangeName(a,b,id);
    const accept=b.wire({t:'fwd-answer',id,accept:true,keyShare});
    assert.equal(b.decode(await b.exchange(accept)).t,'fwd-receive');
    const {secret}=await a.poll();
    assert.equal((await b.exchange(accept)).status,409);
    const credential = Buffer.from(secret,'base64url');
    const queued = observe(room);
    const held = push(credential);
    await queued;
    assert.deepEqual(await b.send({t:'fwd-reset'}),{t:'fwd-reset-done'});
    assert.equal((await held).status,403);
    assert.equal((await push(credential)).status,403);
    assert.deepEqual(await a.poll(),{t:'fwd-result',id,ok:false});
    assert.deepEqual(await b.poll(),{t:'pong'});
    assert.equal((await a.send({t:'fwd-offer',key,bytes:1,keyShare:point().getPublicKey().toString('base64url')})).t,'fwd-offered');
  });
});

const partSize = 512 * 1024;
const share = () => point().getPublicKey().toString('base64url');

async function exchangeName(a,b,id) {
  const keyShare = share();
  const data = Buffer.alloc(17).toString('base64url');
  assert.deepEqual(await b.send({t:'fwd-name-key',id,keyShare}),{t:'pong'});
  assert.deepEqual(await a.poll(),{t:'fwd-name-key',id,keyShare});
  assert.deepEqual(await a.send({t:'fwd-name',id,data}),{t:'pong'});
  assert.deepEqual(await b.poll(),{t:'fwd-name',id,data});
  return keyShare;
}


test('host-only encrypted name handshake gates acceptance and enforces issuer, order and bounds', async () => {
  for (const [phase, issuer, command] of [
    ['offer', 'recipient', (id,keyShare) => ({t:'fwd-answer',id,accept:true,keyShare})],
    ['offer', 'sender', (id,keyShare) => ({t:'fwd-name-key',id,keyShare})],
    ['offer', 'sender', id => ({t:'fwd-name',id,data:Buffer.alloc(17).toString('base64url')})],
    ['key', 'recipient', id => ({t:'fwd-name',id,data:Buffer.alloc(17).toString('base64url')})],
    ['key', 'sender', id => ({t:'fwd-name',id,data:Buffer.alloc(1041).toString('base64url')})],
    ['key', 'sender', id => ({t:'fwd-name',id,data:Buffer.alloc(16).toString('base64url')})],
    ['key', 'recipient', (id,keyShare) => ({t:'fwd-name-key',id,keyShare})],
    ['name', 'sender', id => ({t:'fwd-name',id,data:Buffer.alloc(17).toString('base64url')})],
    ['name', 'recipient', id => ({t:'fwd-answer',id,accept:true,keyShare:share()})],
  ]) await fixture(async request => {
    const {a,b,key} = await paired(request);
    const {id} = await a.send({t:'fwd-offer',key,bytes:1,keyShare:share()});
    assert.equal((await b.poll()).id,id);
    const keyShare = share();
    if (phase !== 'offer') {
      assert.deepEqual(await b.send({t:'fwd-name-key',id,keyShare}),{t:'pong'});
      assert.deepEqual(await a.poll(),{t:'fwd-name-key',id,keyShare});
    }
    if (phase === 'name') {
      const data = Buffer.alloc(1040).toString('base64url');
      assert.deepEqual(await a.send({t:'fwd-name',id,data}),{t:'pong'});
      assert.deepEqual(await b.poll(),{t:'fwd-name',id,data});
    }
    const peer = issuer === 'sender' ? a : b;
    assert.equal((await peer.exchange(peer.wire(command(id,keyShare)))).status,400);
  });
});

test('host-only denial and cancellation discard name handshake poll replays', async () => {
  for (const cancel of [false,true]) await fixture(async request => {
    const {a,b,key} = await paired(request);
    const {id} = await a.send({t:'fwd-offer',key,bytes:1,keyShare:share()});
    assert.equal((await b.poll()).id,id);
    const keyShare = share();
    await b.send({t:'fwd-name-key',id,keyShare});
    const keyPoll = a.wire({t:'poll'});
    assert.deepEqual(a.decode(await a.exchange(keyPoll)),{t:'fwd-name-key',id,keyShare});
    if (!cancel) {
      assert.deepEqual(await b.send({t:'fwd-answer',id,accept:false,keyShare:''}),{t:'pong'});
      assert.equal((await a.exchange(keyPoll)).status,409);
      assert.deepEqual(await a.poll(),{t:'fwd-result',id,ok:false});
      return;
    }
    const data = Buffer.alloc(17).toString('base64url');
    await a.send({t:'fwd-name',id,data});
    const namePoll = b.wire({t:'poll'});
    const response = await b.exchange(namePoll);
    assert.deepEqual(b.decode(response),{t:'fwd-name',id,data});
    assert.deepEqual(await b.exchange(namePoll),response);
    assert.deepEqual(await a.send({t:'fwd-cancel',id}),{t:'pong'});
    assert.equal((await b.exchange(namePoll)).status,409);
    assert.deepEqual(await b.poll(),{t:'fwd-result',id,ok:false});
  });
});

function rawFrame(request, id, op, secret, n, body = Buffer.alloc(0), opts) {
  const data = typeof body === 'string' ? body : body.toString('base64url');
  const mac = createHmac('sha256', Buffer.from(secret, 'base64url'))
    .update(['sidesend/fwd/v1', id, op, String(n), data].join('\n')).digest('base64url');
  return request('/v1/forward', { id, op, n, data, mac }, opts);
}

async function stream(request, pair, bytes) {
  const {a,b,key} = pair;
  const keyShare = share();
  const {id} = await a.send({t:'fwd-offer', key, bytes, keyShare});
  assert.deepEqual(await b.poll(), {t:'fwd-offer',id,peer:a.id,bytes,keyShare});
  const emptyKey = Buffer.alloc(32).toString('base64url');
  assert.equal((await rawFrame(request,id,'push',emptyKey,0,Buffer.alloc(17))).status,403);
  assert.equal((await rawFrame(request,id,'pull',emptyKey,0)).status,403);
  const recipientShare = await exchangeName(a,b,id);
  const rec = await b.send({t:'fwd-answer',id,accept:true,keyShare:recipientShare});
  const sent = await a.poll();
  assert.equal(rec.t, 'fwd-receive');
  assert.equal(sent.t, 'fwd-send');
  const push = (n, data, opts) => rawFrame(request,id,'push',sent.secret,n,data,opts);
  const pull = (n, opts) => rawFrame(request,id,'pull',rec.secret,n,'',opts);
  async function exchange(n,frame,written=Math.min(bytes,Math.max(0,n-1)*partSize)) {
    const [stored, chunk] = await Promise.all([push(n,frame),pull(n)]);
    const proof = createHmac('sha256',Buffer.from(sent.secret,'base64url'))
      .update(['sidesend/fwd/v4/written',id,String(n),String(written)].join('\n')).digest('base64url');
    assert.deepEqual(stored.body,{t:'stored',written,proof});
    assert.deepEqual(chunk.body,{t:'chunk',data:frame.toString('base64url')});
  }
  return {id,push,pull,exchange};
}

// Wait until the test request body is consumed by the real server. Waiting
// until the immediate phase lets the handler register any long-poll first.
function observe(room) {
  return new Promise(resolve => {
    room.server.once('request', (req,res) => {
      req.once('end', () => setImmediate(resolve,{res}));
    });
  });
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
      const {id,pull,exchange} = await stream(request, pair, bytes);
      await exchange(0,Buffer.alloc(17));
      await exchange(1,Buffer.alloc(partSize + 16));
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

test('ordered rendezvous, exact canonical frames and trailer; receipt follows explicit finish', async () => {
  await fixture(async request => {
    const pair = await paired(request);
    for (const size of [0, partSize, partSize + 7]) {
      const {id,push,pull,exchange} = await stream(request, pair, size);
      const frames = [Buffer.alloc(17), ...(size ? [Buffer.alloc(partSize+16,1)] : []),
        ...(size > partSize ? [Buffer.alloc(7+16,2)] : []), Buffer.alloc(48,3)];
      assert.equal((await push(0,Buffer.alloc(1041))).status,400);
      assert.equal((await push(0,Buffer.alloc(16))).status,400);
      assert.equal((await push(0,Buffer.alloc(17).toString('base64url').slice(0,-1)+'B')).status,400);
      for (const [n,frame] of frames.entries()) {
        assert.equal((await pull(n+1)).status,409);
        if (n > 0) assert.equal((await push(n,frame.subarray(1))).status,400);
        await exchange(n,frame);
        assert.equal((await push(n,frame)).status,409);
        assert.equal((await pull(n)).status,409);
      }
      assert.equal((await push(frames.length,Buffer.alloc(48))).status,409);
      assert.deepEqual(await pair.a.poll(),{t:'pong'});
      assert.deepEqual(await pair.b.send({t:'fwd-finish',id,ok:true}),{t:'fwd-finished',id});
      assert.deepEqual(await pair.a.poll(),{t:'fwd-result',id,ok:true});
      assert.equal((await pull(0)).status,403);
    }
  });
  await fixture(async (request,room) => {
    const pair = await paired(request);
    const {id,push,exchange} = await stream(request,pair,0);
    await exchange(0,Buffer.alloc(17));
    const queued = observe(room);
    const held = push(1,Buffer.alloc(48));
    await queued;
    // Waiting for a partner is not consumption (or a save receipt).
    assert.equal((await pair.b.exchange(pair.b.wire({t:'fwd-finish',id,ok:true}))).status,400);
    assert.deepEqual(await pair.a.poll(),{t:'pong'});
    assert.deepEqual((await held).body,{t:'wait'});
  });
});

test('slow write backpressures sender; timed-out or aborted calls never consume a frame', async () => {
  await fixture(async (request,room) => {
    const pair = await paired(request);
    const {id,push,pull,exchange} = await stream(request,pair,partSize+7);
    await exchange(0,Buffer.alloc(17));
    await exchange(1,Buffer.alloc(partSize+16));
    // Receiver has frame 1 but is still writing. Sender must not get a
    // successful ACK until pull(2) arrives, including after a long-poll wait.
    const queued = observe(room);
    const held = push(2,Buffer.alloc(23));
    await queued;
    assert.equal((await push(2,Buffer.alloc(23))).status,409);
    assert.equal((await push(3,Buffer.alloc(48))).status,409);
    assert.deepEqual((await held).body,{t:'wait'});

    for (const role of ['pull','push']) {
      const seen = observe(room);
      const abort = new AbortController();
      const opts = {signal:abort.signal};
      const pending = role === 'pull' ? pull(2,opts) : push(2,Buffer.alloc(23),opts);
      const {res} = await seen;
      const gone = once(res,'close');
      const rejected = assert.rejects(pending,{code:'ABORT_ERR'});
      abort.abort();
      await rejected;
      await gone;
    }
    await exchange(2,Buffer.alloc(23));
    await exchange(3,Buffer.alloc(48));
    assert.deepEqual(await pair.b.send({t:'fwd-finish',id,ok:true}),{t:'fwd-finished',id});
  });
});

test('progress past ten minutes, followed by bounded disk flush grace with live peers', async t => {
  let now = 1000;
  t.mock.method(performance,'now',() => now);
  await fixture(async request => {
    const pair = await paired(request);
    const blocks = 31;
    const {id,exchange} = await stream(request,pair,blocks*partSize);
    const tick = async () => {
      now += 20_000;
      await pair.a.poll();
      await pair.b.poll();
    };
    // Progress every 20s; never extend the independent 22s membership lease via a file request.
    const data = Buffer.alloc(partSize+16);
    for (let n = 0; n <= blocks+1; n++) {
      await tick();
      await exchange(n,n === 0 ? Buffer.alloc(17) : n === blocks+1 ? Buffer.alloc(48) : data);
    }
    await tick();
    await tick();
    assert.deepEqual(await pair.b.send({t:'fwd-finish',id,ok:true}),{t:'fwd-finished',id});
    assert.deepEqual(await pair.a.poll(),{t:'fwd-result',id,ok:true});
  });
  await fixture(async request => {
    const pair = await paired(request);
    const {id,exchange} = await stream(request,pair,0);
    await exchange(0,Buffer.alloc(17));
    await exchange(1,Buffer.alloc(48));
    for (let n = 1; n <= 6; n++) {
      now += 20_000;
      const expected = n === 6 ? {t:'fwd-result',id,ok:false} : {t:'pong'};
      assert.deepEqual(await pair.a.poll(),expected);
      assert.deepEqual(await pair.b.poll(),expected);
    }
    assert.deepEqual(await pair.b.send({t:'fwd-finish',id,ok:true}),{t:'fwd-gone',id});
  });
});

test('disk inactivity clears pending requests and does not renew the data lease', async t => {
  let now = 0;
  t.mock.method(performance,'now',() => now);
  await fixture(async (request,room) => {
    const pair = await paired(request);
    const {id,push,exchange} = await stream(request,pair,partSize);
    await exchange(0,Buffer.alloc(17));
    now += 20_000;
    await pair.a.poll();
    await pair.b.poll();
    const queued = observe(room);
    const held = push(1,Buffer.alloc(partSize+16));
    await queued;
    now += 5000;
    assert.deepEqual(await pair.a.poll(),{t:'fwd-result',id,ok:false});
    assert.equal((await held).status,403);
  });
});

test('unauthenticated disk requests are source-throttled before admitting another body', async () => {
  await fixture(async request => {
    const wrong = Buffer.alloc(32).toString('base64url');
    const id = '00000000-0000-4000-8000-000000000000';
    for (let i=0; i<64; i++) assert.equal((await rawFrame(request,id,'pull',wrong,0)).status,403);
    assert.equal((await rawFrame(request,id,'pull',wrong,0)).status,429);
    assert.equal((await request('/v1/hello')).status,200);
  });
});

test('authenticated bulk streaming crosses old transfer and global budgets in one window', async t => {
  t.mock.method(performance,'now',()=>0);
  await fixture(async request => {
    const pair = await paired(request);
    const blocks = 550;
    const {id,exchange} = await stream(request,pair,blocks*partSize);
    const frame = Buffer.alloc(partSize+16,1).toString('base64url');
    await exchange(0,Buffer.alloc(17));
    for (let n=1; n<=blocks; n++) await exchange(n,frame);
    await exchange(blocks+1,Buffer.alloc(48));
    assert.deepEqual(await pair.b.send({t:'fwd-finish',id,ok:true}),{t:'fwd-finished',id});
    assert.deepEqual(await pair.a.poll(),{t:'fwd-result',id,ok:true});
  });
});

test('even during disk flush grace the room lifetime wins', async t => {
  let now = 0;
  t.mock.method(performance,'now',() => now);
  await fixture(async request => {
    const pair = await paired(request);
    const {id,pull,exchange} = await stream(request,pair,0);
    for (const [n,frame] of [Buffer.alloc(17),Buffer.alloc(48)].entries()) await exchange(n,frame);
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
      const {pull,exchange} = await stream(request,pair,partSize);
      await exchange(0,Buffer.alloc(17));

      const tick = delta => {
        if (clock === 'monotonic') mono += delta;
        else wall += delta;
      };
      tick(lifetime-1);
      await exchange(1,Buffer.alloc(partSize+16));
      assert.ok(room.invitation());
      tick(1);

      assert.equal((await pull(1)).status,410);
      assert.equal((await request('/v1/hello')).status,410);
      assert.equal((await pair.a.exchange(pair.a.wire({t:'poll'}))).status,410);
      assert.equal(room.invitation(),null);
    },{site,life:5000});
  }
});

test('peer leave discards held calls and reports no transfer success', async () => {
  for (const role of ['push','pull']) {
    await fixture(async (request,room) => {
      const pair = await paired(request);
      const {id,push,pull} = await stream(request,pair,0);
      const queued = observe(room);
      const held = role === 'push' ? push(0,Buffer.alloc(17)) : pull(0);
      await queued;
      const [departing,remaining] = role === 'push' ? [pair.b,pair.a] : [pair.a,pair.b];
      assert.deepEqual(await departing.send({t:'leave'}),{t:'end'});
      assert.equal((await held).status,403);
      assert.deepEqual(await remaining.poll(),{t:'left',id:departing.id});
      assert.deepEqual(await remaining.poll(),{t:'fwd-result',id,ok:false});
    });
  }
});

test('closing room terminates a held call without releasing data', async () => {
  await fixture(async (request,room) => {
    const pair = await paired(request);
    const {push} = await stream(request,pair,0);
    const queued = observe(room);
    const result = push(0,Buffer.alloc(17)).catch(err=>err);
    await queued;
    room.close();
    const outcome = await result;
    if (outcome instanceof Error) assert.equal(outcome.code,'ECONNRESET');
    else assert.equal(outcome.status,410);
  });
});

test('four disk streams progress independently and reject a fifth live transfer', async () => {
  await fixture(async request => {
    const guests = [], pairs = [];
    for (let i=0; i<4; i++) {
      const newPeer = await guest(request);
      for (let n=0; n<guests.length; n++) {
        const {id,key} = await newPeer.poll();
        const other = guests.find(p=>p.id===id);
        assert.ok(other);
        assert.deepEqual(await other.poll(),{t:'fwd-ready',key,id:newPeer.id});
        pairs.push({a:newPeer,b:other,key});
      }
      guests.push(newPeer);
    }
    const active = [];
    const bytes = 3 * partSize + 7;
    for (const pair of pairs.slice(0,4)) active.push({pair,...await stream(request,pair,bytes)});
    assert.deepEqual(await pairs[4].a.send({t:'fwd-offer',key:pairs[4].key,bytes,keyShare:share()}),{t:'fwd-busy'});
    const frames = [Buffer.alloc(17),Buffer.alloc(partSize+16,1),Buffer.alloc(partSize+16,2),
      Buffer.alloc(partSize+16,3),Buffer.alloc(7+16),Buffer.alloc(48)];
    await Promise.all(active.map(async transfer => {
      for (const [n,frame] of frames.entries()) await transfer.exchange(n,frame);
    }));
    for (const {pair,id} of active) {
      assert.deepEqual(await pair.b.send({t:'fwd-finish',id,ok:true}),{t:'fwd-finished',id});
      assert.deepEqual(await pair.a.poll(),{t:'fwd-result',id,ok:true});
    }
  });
});

// Drive partial HTTP bodies across timeout boundaries without wall-clock sleeps.
function stagedBody(room) {
  const incoming = once(room.server,'request');
  let outgoing, payload, offset = 0;
  return {
    opts: { writeBody(req,body) {
      outgoing = req;
      payload = body;
      req.flushHeaders();
    } },
    async write(length) {
      const [req] = await incoming;
      const progress = once(req,'data');
      outgoing.write(payload.slice(offset,offset+length));
      offset += length;
      await progress;
    },
    async ready() { await incoming; },
    end() { outgoing.end(payload.slice(offset)); },
  };
}

test('v4 accepts a large authenticated body with steady progress past five seconds', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  await fixture(async (request,room) => {
    assert.equal(room.server.headersTimeout,3500);
    assert.ok(room.server.requestTimeout >= 18_500);
    const pair = await paired(request);
    const {push,pull,exchange} = await stream(request,pair,partSize);
    await exchange(0,Buffer.alloc(17));
    const body = stagedBody(room);
    const pending = push(1,Buffer.alloc(partSize+16),body.opts);
    for (let i=0; i<3; i++) {
      await body.write(1024);
      t.mock.timers.tick(2500);
    }
    const receiving = pull(1);
    body.end();
    const [stored,chunk] = await Promise.all([pending,receiving]);
    assert.equal(stored.body.t,'stored');
    assert.equal(chunk.body.t,'chunk');
    assert.equal(Buffer.from(chunk.body.data,'base64url').length,partSize+16);
  });
});

test('v4 aborts stalled reads at three seconds even if the total window remains', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  await fixture(async (request,room) => {
    const pair = await paired(request);
    const {push,exchange} = await stream(request,pair,partSize);
    await exchange(0,Buffer.alloc(17));
    const body = stagedBody(room);
    const pending = assert.rejects(push(1,Buffer.alloc(partSize+16),body.opts),{code:'ECONNRESET'});
    await body.write(1024);
    t.mock.timers.tick(2999);
    await body.write(1024);
    t.mock.timers.tick(3000);
    await pending;
    // No complete authenticated request reached the rendezvous.
    await exchange(1,Buffer.alloc(partSize+16));
  });
});

test('v4 caps progressing reads at fifteen seconds; controls and legacy remain at three', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  await fixture(async (request,room) => {
    const pair = await paired(request);
    const {push,exchange} = await stream(request,pair,partSize);
    await exchange(0,Buffer.alloc(17));
    const body = stagedBody(room);
    const pending = assert.rejects(push(1,Buffer.alloc(partSize+16),body.opts),{code:'ECONNRESET'});
    for (let i=0; i<6; i++) {
      await body.write(1024);
      t.mock.timers.tick(2500);
    }
    await pending;
    await exchange(1,Buffer.alloc(partSize+16));
  });

  for (const [path,hostOnly] of [['/v1/session',true],['/v1/forward',false]]) {
    await fixture(async (request,room) => {
      const body = stagedBody(room);
      const pending = assert.rejects(request(path,{note:'body-shape-irrelevant'},body.opts),{code:'ECONNRESET'});
      await body.write(2);
      t.mock.timers.tick(2900);
      await body.write(2);
      t.mock.timers.tick(100);
      await pending;
    },{hostOnly,forward:true});
  }
});
