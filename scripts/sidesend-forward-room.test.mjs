import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createECDH, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { createRoom, HOST } from '../extensions/sidesend-lan-host/room.mjs';
import { validSdp } from '../lib/sidesend-sdp.mjs';

const origin = 'https://staging.innosage-tools.pages.dev';
const block = 98_304;
const fakeSdp = [
  'v=0','o=- 123456 2 IN IP4 127.0.0.1','s=-','t=0 0','a=group:BUNDLE 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel','c=IN IP4 0.0.0.0',
  'a=candidate:1 1 udp 2113937151 192.168.1.2 51523 typ host',
  'a=ice-ufrag:ABCD','a=ice-pwd:abcdefghijklmnopqrstuvwx',
  'a=fingerprint:sha-256 '+'AB:'.repeat(31)+'AA','a=setup:actpass','a=mid:0','a=sctp-port:5000','',
].join('\r\n');
const encode = bytes => bytes.toString('base64url');
const point = () => {
  const key = createECDH('prime256v1');
  return [key,encode(key.generateKeys())];
};
const iv = n => { const b = Buffer.alloc(12); b.writeUInt32BE(n,8); return b; };
const seal = (key,n,data,aad) => {
  const c=createCipheriv('aes-256-gcm',key,iv(n));
  if (aad) c.setAAD(aad);
  return Buffer.concat([c.update(data),c.final(),c.getAuthTag()]);
};
const unseal = (key,n,data,aad) => {
  const c=createDecipheriv('aes-256-gcm',key,iv(n));
  if (aad) c.setAAD(aad);
  c.setAuthTag(data.subarray(-16));
  return Buffer.concat([c.update(data.subarray(0,-16)),c.final()]);
};

async function fixture(f,options={}) {
  const room=createRoom({forward:true,inviteAddress:'192.168.1.20',sameSubnet:ip=>ip==='127.0.0.1',validateSdp:validSdp,...options});
  room.server.listen(0,'127.0.0.1');
  await once(room.server,'listening');
  const request = (path,body,{host=HOST,source=origin,method=body?'POST':'GET',headers={}}={}) =>
    new Promise((resolve,reject)=>{
      const req=http.request({hostname:'127.0.0.1',port:room.server.address().port,path,method,
        headers:{Host:host,Origin:source,...(body?{'Content-Type':'application/json'}:{}),...headers}},res=>{
        const parts=[];
        res.on('data',part=>parts.push(part));
        res.on('end',()=>{
          const json=Buffer.concat(parts).toString();
          resolve({status:res.statusCode,body:json?JSON.parse(json):null,headers:res.headers});
        });
      });
      req.on('error',reject);
      req.end(body&&JSON.stringify(body));
    });
  try { await f(request,room); } finally { room.close(); }
}

async function connect(request) {
  const hello=await request('/v1/hello');
  assert.equal(hello.body.forward,'lan-only-v1');
  const remote=Buffer.from(hello.body.key,'base64url');
  const [privateKey,key]=point();
  const raw=Buffer.from(key,'base64url');
  const shared=privateKey.computeSecret(remote);
  const salt=Buffer.concat([remote,raw]);
  const reqKey=hkdfSync('sha256',shared,salt,'sidesend/v1/request',32);
  const resKey=hkdfSync('sha256',shared,salt,'sidesend/v1/response',32);
  let seq=0;
  async function send(msg,status=200) {
    const s=seq;
    const data=encode(seal(reqKey,s,Buffer.from(JSON.stringify(msg))));
    const res=await request('/v1/session',{key,seq:s,data});
    assert.equal(res.status,status,msg.t);
    // Bad client actions must not consume a sequence on the server. Test gaps
    // using fresh fixtures, not alternative plaintexts under the same IV.
    if (status!==200) return null;
    seq++;
    return JSON.parse(unseal(resKey,s,Buffer.from(res.body.data,'base64url')).toString());
  }
  const {id}=await send({t:'apply'});
  assert.deepEqual(await send({t:'poll'}),{t:'approved'});
  return {id,send,poll:()=>send({t:'poll'})};
}

async function paired(request,runRtc=true) {
  const a=await connect(request);
  const b=await connect(request);
  const {key}=await b.poll();
  assert.deepEqual(await a.poll(),{t:'pair',caller:false,id:b.id,key});
  if (runRtc) {
    await b.send({t:'offer',id:a.id,key,sdp:fakeSdp});
    assert.deepEqual(await a.poll(),{t:'offer',id:b.id,key,sdp:fakeSdp});
    const answer=fakeSdp.replace('actpass','active');
    await a.send({t:'answer',id:b.id,key,sdp:answer});
    assert.deepEqual(await b.poll(),{t:'answer',id:a.id,key,sdp:answer});
  }
  return {a,b,key};
}

async function enable({a,b,key}) {
  assert.deepEqual(await a.send({t:'fwd-enable',id:b.id,key}),{t:'pong'});
  assert.deepEqual(await b.poll(),{t:'pong'});
  assert.deepEqual(await b.send({t:'fwd-enable',id:a.id,key}),{t:'pong'});
  assert.deepEqual(await a.poll(),{t:'fwd-ready',id:b.id,key});
  assert.deepEqual(await b.poll(),{t:'fwd-ready',id:a.id,key});
}

function frame(id,op,n,data,secret) {
  const mac = createHmac('sha256',Buffer.from(secret,'base64url'))
    .update(['sidesend/fwd/v1',id,op,String(n),data].join('\n')).digest('base64url');
  return {id,op,n,data,mac};
}

test('fallback capability is opt-in; forward exact route remains LAN-only',async()=>{
  await fixture(async request=>{
    assert.equal((await request('/v1/hello')).body.forward,undefined);
    assert.equal((await request('/v1/forward',{})).status,404);
  },{forward:false});
  await fixture(async request=>{
    assert.equal((await request('/v1/forward')).status,405);
    assert.equal((await request('/v1/forward?ignored',{})).status,404);
    assert.equal((await request('/v1/forward',{}, {source:'https://innosage.co'})).status,403);
    assert.equal((await request('/v1/forward',{}, {host:'127.0.0.1:48862'})).status,403);
    const options=await request('/v1/forward',null,{method:'OPTIONS',headers:{'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'content-type'}});
    assert.equal(options.status,200);
    assert.equal(options.headers['access-control-allow-origin'],origin);
    assert.equal((await request('/v1/forward',{data:'x'.repeat(136_001)})).status,415);
  });
});

test('consent after RTC pairing, opaque encrypted exact chunks, authenticated bidirectional sequencing and result',async()=>{
  await fixture(async request=>{
    const {a,b,key}=await paired(request);
    await enable({a,b,key});
    const bytes=block+7;
    const [alice,pubA]=point();
    const [bob,pubB]=point();
    const {id}=await a.send({t:'fwd-offer',key,bytes,keyShare:pubA});
    assert.deepEqual(await b.poll(),{t:'fwd-offer',id,peer:a.id,bytes,keyShare:pubA});
    assert.deepEqual(await a.poll(),{t:'pong'});
    const wrong=encode(Buffer.alloc(32));
    assert.equal((await request('/v1/forward',frame(id,'push',0,encode(Buffer.alloc(20)),wrong))).status,403);
    assert.equal((await request('/v1/forward',frame(id,'pull',0,'',wrong))).status,403);
    const rec=await b.send({t:'fwd-answer',id,accept:true,keyShare:pubB});
    const sent=await a.poll();
    assert.deepEqual(Object.keys(rec).sort(),['id','secret','t']);
    assert.deepEqual(Object.keys(sent).sort(),['id','keyShare','secret','t']);
    assert.equal(rec.t,'fwd-receive');
    assert.equal(sent.t,'fwd-send');
    assert.ok(rec.secret!==sent.secret);
    assert.equal(sent.keyShare,pubB);
    const k = (self,remote) => hkdfSync('sha256',self.computeSecret(Buffer.from(remote,'base64url')),
      Buffer.from('sidesend/fwd/v1:'+id),Buffer.from('payload:'+bytes),32);
    const aKey=k(alice,pubB);
    const bKey=k(bob,pubA);
    const aad = n => Buffer.from('sidesend/fwd/v1\n'+id+'\n'+bytes+'\n'+n);
    const raw=(op,n,data='',secret=op==='push'?sent.secret:rec.secret,opts) =>
      request('/v1/forward',frame(id,op,n,data,secret),opts);
    const plain=[Buffer.from('synthetic metadata'),randomBytes(block),randomBytes(7)];
    const encoded=plain.map((part,n)=>encode(seal(aKey,n,part,aad(n))));
    assert.equal((await raw('push',0,encoded[0],rec.secret)).status,403);
    assert.equal((await raw('push',0,encoded[0],sent.secret,{host:'192.168.1.20:48862'})).status,403);
    assert.equal((await raw('push',0,encoded[0],sent.secret,{source:'https://tools-staging.innosage.co'})).status,403);
    assert.equal((await raw('push',0,encode(Buffer.alloc(1041)))).status,400);
    assert.deepEqual((await raw('pull',0)).body,{t:'wait'});
    for (const [n,data] of encoded.entries()) {
      assert.deepEqual((await raw('push',n,data)).body,{t:'stored'});
      assert.equal((await raw('push',n,data)).status,409);
      if (n+1<encoded.length) assert.deepEqual((await raw('push',n+1,encoded[n+1])).body,{t:'wait'});
      const out=(await raw('pull',n)).body;
      assert.deepEqual(out,{t:'chunk',data});
      assert.deepEqual(unseal(bKey,n,Buffer.from(out.data,'base64url'),aad(n)),plain[n]);
      assert.equal((await raw('pull',n)).status,409);
    }
    assert.deepEqual(await b.send({t:'fwd-finish',id,ok:true}),{t:'fwd-finished',id});
    assert.deepEqual(await b.send({t:'fwd-finish',id,ok:true}),{t:'fwd-gone',id});
    assert.deepEqual(await a.poll(),{t:'fwd-result',id,ok:true});
    assert.equal((await raw('pull',0)).status,403);
  });
});

test('reject and cancel clear pending state; one transfer cap and expired offer cannot release a capability',async t=>{
  const start=Math.trunc(performance.now());
  let shift=0;
  t.mock.method(performance,'now',()=>start+shift);
  await fixture(async request=>{
    const pair=await paired(request,false);
    const {a,b,key}=pair;
    await enable(pair);
    const [,keyShare]=point();
    const offer=async()=>a.send({t:'fwd-offer',key,bytes:0,keyShare});
    const first=await offer();
    assert.deepEqual(await offer(),{t:'fwd-busy'});
    await b.poll();
    assert.deepEqual(await b.send({t:'fwd-answer',id:first.id,accept:false,keyShare:''}),{t:'pong'});
    assert.deepEqual(await a.poll(),{t:'fwd-result',id:first.id,ok:false});
    const cancelled=await offer();
    await b.send({t:'fwd-cancel',id:cancelled.id});
    assert.deepEqual(await a.poll(),{t:'fwd-result',id:cancelled.id,ok:false});
    const stale=await offer();
    await b.poll();
    for (const tick of [20_000,40_000,60_000]) {
      shift=tick;
      const result=await a.poll();
      const other=await b.poll();
      if (tick===60_000) {
        assert.deepEqual(result,{t:'fwd-result',id:stale.id,ok:false});
        assert.deepEqual(other,{t:'fwd-result',id:stale.id,ok:false});
      }
    }
    assert.deepEqual(await b.send({t:'fwd-answer',id:stale.id,accept:true,keyShare}),{t:'pong'});
    assert.equal((await request('/v1/forward',frame(stale.id,'pull',0,'',encode(Buffer.alloc(32))))).status,403);
    assert.equal((await request('/v1/forward',frame(randomUUID(),'pull',0,'',encode(Buffer.alloc(32))))).status,403);
  });
});

test('hard cap four pending transfers across distinct pair relations, freed by cancellation',async()=>{
  await fixture(async request=>{
    const peers=[];
    const pairs=[];
    for(let i=0;i<4;i++){
      const later=await connect(request);
      for(let n=0;n<peers.length;n++) {
        const {key,id}=await later.poll();
        const match=peers.find(p=>p.id===id);
        assert.ok(match);
        assert.deepEqual(await match.poll(),{t:'pair',caller:false,id:later.id,key});
        pairs.push({a:match,b:later,key});
      }
      peers.push(later);
    }
    const [,keyShare]=point();
    for (const pair of pairs) await enable(pair);
    const offer=({a,key})=>a.send({t:'fwd-offer',key,bytes:0,keyShare});
    const starts=[];
    for(const pair of pairs.slice(0,4)) starts.push(await offer(pair));
    assert.ok(starts.every(m=>m.t==='fwd-offered'));
    assert.deepEqual(await offer(pairs[4]),{t:'fwd-busy'});
    await pairs[0].a.send({t:'fwd-cancel',id:starts[0].id});
    assert.equal((await offer(pairs[4])).t,'fwd-offered');
  });
});

test('global membership leave and transfer idle timeout reclaim raw capabilities and queued bytes',async t=>{
  const base=Math.trunc(performance.now());
  let advance=0;
  t.mock.method(performance,'now',()=>base+advance);
  await fixture(async request=>{
    const pair=await paired(request,false);
    const {a,b,key}=pair;
    await enable(pair);
    const [,keyShare]=point();
    async function authorized() {
      const {id}=await a.send({t:'fwd-offer',key,bytes:0,keyShare});
      assert.equal((await b.poll()).id,id);
      const {secret:recv}=await b.send({t:'fwd-answer',id,accept:true,keyShare});
      const {secret:send}=await a.poll();
      assert.deepEqual((await request('/v1/forward',frame(id,'push',0,encode(Buffer.alloc(17)),send))).body,{t:'stored'});
      return {id,recv};
    }
    const stale=await authorized();
    advance=20_000;
    await a.poll();
    await b.poll();
    advance=25_000;
    assert.equal((await request('/v1/forward',frame(stale.id,'pull',0,'',stale.recv))).status,403);
    assert.deepEqual(await a.poll(),{t:'fwd-result',id:stale.id,ok:false});
    assert.deepEqual(await b.poll(),{t:'fwd-result',id:stale.id,ok:false});
    const left=await authorized();
    assert.deepEqual(await a.send({t:'leave'}),{t:'end'});
    assert.deepEqual(await b.poll(),{t:'left',id:a.id});
    assert.deepEqual(await b.poll(),{t:'fwd-result',id:left.id,ok:false});
    assert.equal((await request('/v1/forward',frame(left.id,'pull',0,'',left.recv))).status,403);
  });
});

test('legacy fallback keeps its original file limit',async()=>{
  await fixture(async request=>{
    const pair=await paired(request,false);
    await enable(pair);
    await pair.a.send({t:'fwd-offer',key:pair.key,bytes:64*1024**2+1,keyShare:point()[1]},400);
    assert.deepEqual(await pair.b.poll(),{t:'pong'});
  });
});
