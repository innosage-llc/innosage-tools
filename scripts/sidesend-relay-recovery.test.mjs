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
const mode = 'host-only-v2';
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
  let clock = performance.now();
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
