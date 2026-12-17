import assert from 'node:assert/strict';
import { webcrypto as crypto } from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { createRoom, HOST } from '../extensions/sidesend-lan-host/room.mjs';
import { validSdp } from '../lib/sidesend-sdp.mjs';

const ORIGIN = 'https://staging.innosage-tools.pages.dev';
const smallSDP = [
  'v=0','o=- 123456 2 IN IP4 127.0.0.1','s=-','t=0 0','a=group:BUNDLE 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel','c=IN IP4 0.0.0.0',
  'a=candidate:1 1 udp 2113937151 192.168.1.2 51523 typ host',
  'a=ice-ufrag:ABCD','a=ice-pwd:abcdefghijklmnopqrstuvwx',
  'a=fingerprint:sha-256 ' + 'AB:'.repeat(31)+'AA','a=setup:actpass','a=mid:0','a=sctp-port:5000','',
].join('\r\n');

async function fixture(f) {
  const notes = [];
  const room = createRoom({ validateSdp: validSdp, sameSubnet: x => x === '127.0.0.1', note: x => notes.push(x) });
  room.server.listen(0, '127.0.0.1');
  await once(room.server,'listening');
  function request(path, opts = {}) {
    const { body, headers = {}, method = body ? 'POST' : 'GET' } = opts;
    return new Promise((resolve,reject) => {
      const r = http.request({ hostname:'127.0.0.1', port:room.server.address().port, method,path,
        headers: { Host: HOST, Origin: ORIGIN, ...(body ? {'Content-Type':'application/json'} : {}), ...headers } }, res => {
        const chunks=[];
        res.on('data',b=>chunks.push(b));
        res.on('end',()=>{const text=Buffer.concat(chunks).toString('utf8');resolve({code:res.statusCode,body:text&&JSON.parse(text),headers:res.headers});});
      });
      r.on('error',reject);
      r.end(body && JSON.stringify(body));
    });
  }
  try { await f(room,request,notes); } finally { room.close(); }
}

async function makeClient(request, rawHost) {
  const hostKey = await crypto.subtle.importKey('raw',rawHost,{name:'ECDH',namedCurve:'P-256'},false,[]);
  const client = await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},false,['deriveBits']);
  const pub = Buffer.from(await crypto.subtle.exportKey('raw',client.publicKey));
  const bits = await crypto.subtle.deriveBits({name:'ECDH',public:hostKey},client.privateKey,256);
  const key = await crypto.subtle.importKey('raw',bits,'HKDF',false,['deriveKey']);
  const salt = Buffer.concat([rawHost,pub]);
  const derive = (which,usage) => crypto.subtle.deriveKey({name:'HKDF', hash:'SHA-256', salt,info:Buffer.from('sidesend/v1/'+which)},key,{name:'AES-GCM',length:256},false,[usage]);
  const [send,recv]=await Promise.all([derive('request','encrypt'),derive('response','decrypt')]);
  let next=0;
  return {
    async message(msg, expected = 200) {
      const seq=next++;
      const iv=Buffer.alloc(12);iv.writeUInt32BE(seq,8);
      const data=Buffer.from(await crypto.subtle.encrypt({name:'AES-GCM',iv},send,Buffer.from(JSON.stringify(msg)))).toString('base64url');
      const envelope={key:pub.toString('base64url'),seq,data};
      const reply=await request('/v1/session',{body:envelope});
      assert.equal(reply.code,expected);
      if (expected!==200) return null;
      assert.deepEqual(Object.keys(reply.body).sort(), ['data','seq']);
      assert.equal(reply.body.seq,seq);
      const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv},recv,Buffer.from(reply.body.data,'base64url'));
      return {envelope,value:JSON.parse(Buffer.from(plain).toString('utf8'))};
    },
  };
}

test('local metadata is pinned to one Host, exact origin and two safe paths; returns only a public key', async()=>{
  await fixture(async(_room,request,notes)=>{
    assert.equal((await request('/v1/hello',{headers:{Host:'127.0.0.1:48862'}})).code,403);
    assert.equal((await request('/v1/hello',{headers:{Origin:'https://f00dead0.innosage-tools.pages.dev'}})).code,403);
    assert.equal((await request('/v1/hello',{headers:{Origin:'https://innosage.co'}})).code,403);
    assert.equal((await request('/v1/hello?host=192.168.0.1')).code,404);
    assert.equal((await request('/v1/hello',{method:'POST',body:{}})).code,405);
    assert.equal((await request('/v1/session',{method:'OPTIONS',headers:{'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'content-type'}})).code,200);
    const hello=await request('/v1/hello');
    assert.equal(hello.code,200);assert.equal(hello.headers['access-control-allow-origin'],ORIGIN);
    assert.deepEqual(Object.keys(hello.body).sort(),['key','v']);
    assert.equal(Buffer.from(hello.body.key,'base64url').length,65);
    assert.equal(notes.length,0);
    assert.equal((await request('/v1/session',{body:{t:'apply'}})).code,400);
  });
});

test('independent WebCrypto guests: explicit approval, single-route signals, crypto replay and cross-peer rejection',async()=>{
  await fixture(async(room,request,notes)=>{
    const hello=(await request('/v1/hello')).body;
    const pub=Buffer.from(hello.key,'base64url');
    const [a,b,noise]=await Promise.all([makeClient(request,pub),makeClient(request,pub),makeClient(request,pub)]);
    const {envelope:old,value:aa}=await a.message({t:'apply'});
    const {value:bb}=await b.message({t:'apply'});
    const {value:cc}=await noise.message({t:'apply'});
    assert.deepEqual(notes,['设备 '+aa.id.slice(0,6).toUpperCase(),'设备 '+bb.id.slice(0,6).toUpperCase(),'设备 '+cc.id.slice(0,6).toUpperCase()]);
    assert.equal((await request('/v1/session',{body:old})).code,409);
    assert.deepEqual((await a.message({t:'poll'})).value,{t:'wait'});
    assert.deepEqual((await b.message({t:'poll'})).value,{t:'wait'});
    await noise.message({t:'offer',id:aa.id,key:bb.id,sdp:smallSDP},400);
    assert.ok(room.decision('allow', aa.id.slice(0,6).toUpperCase()));
    assert.deepEqual((await a.message({t:'poll'})).value,{t:'approved'});
    assert.ok(room.decision('allow', bb.id.slice(0,6).toUpperCase()));
    assert.deepEqual((await b.message({t:'poll'})).value,{t:'approved'});
    const {value:p}=await b.message({t:'poll'});
    const {value:q}=await a.message({t:'poll'});
    assert.deepEqual(p,{t:'pair',caller:true,id:aa.id,key:p.key});
    assert.deepEqual(q,{t:'pair',caller:false,id:bb.id,key:p.key});
    await b.message({t:'offer',id:aa.id,key:p.key,sdp:smallSDP});
    assert.deepEqual((await a.message({t:'poll'})).value,{t:'offer',id:bb.id,key:p.key,sdp:smallSDP});
    const answer=smallSDP.replace('actpass','active');
    await a.message({t:'answer',id:bb.id,key:p.key,sdp:answer});
    assert.deepEqual((await b.message({t:'poll'})).value,{t:'answer',id:aa.id,key:p.key,sdp:answer});
    await b.message({t:'file',id:aa.id,key:p.key,sdp:'not allowed'},400);
    assert.equal((await request('/v1/session',{body:{...old,seq:99}})).code,409);
    assert.ok(room.decision('remove', bb.id.slice(0,6).toUpperCase()));
    assert.deepEqual((await a.message({t:'poll'})).value,{t:'left',id:bb.id});
  });
});
