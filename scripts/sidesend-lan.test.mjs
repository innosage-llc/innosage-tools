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

async function fixture(f, options = {}) {
  const room = createRoom({ validateSdp: validSdp, sameSubnet: x => x === '127.0.0.1', ...options });
  room.server.listen(0, '127.0.0.1');
  await once(room.server,'listening');
  function request(path, opts = {}) {
    const { body, headers = {}, method = body ? 'POST' : 'GET', origin = ORIGIN, agent } = opts;
    return new Promise((resolve,reject) => {
      const r = http.request({ hostname:'127.0.0.1', port:room.server.address().port, method,path,agent,
        headers: { Host: HOST, ...(origin ? { Origin: origin } : {}), ...(body ? {'Content-Type':'application/json'} : {}), ...headers } }, res => {
        const chunks=[];
        res.on('data',b=>chunks.push(b));
        res.on('end',()=>{const text=Buffer.concat(chunks).toString('utf8');resolve({code:res.statusCode,body:text&&JSON.parse(text),headers:res.headers});});
      });
      r.on('error',reject);
      r.end(body && JSON.stringify(body));
    });
  }
  try { await f(room,request); } finally { room.close(); }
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
  async function envelope(msg, seq = 0) {
    const iv=Buffer.alloc(12);iv.writeUInt32BE(seq,8);
    const data=Buffer.from(await crypto.subtle.encrypt({name:'AES-GCM',iv},send,Buffer.from(JSON.stringify(msg)))).toString('base64url');
    return {key:pub.toString('base64url'),seq,data};
  }
  return {
    envelope,
    async message(msg, expected = 200) {
      const seq=next++;
      const wire=await envelope(msg,seq);
      const reply=await request('/v1/session',{body:wire});
      assert.equal(reply.code,expected);
      if (expected!==200) return null;
      assert.deepEqual(Object.keys(reply.body).sort(), ['data','seq']);
      assert.equal(reply.body.seq,seq);
      const iv=Buffer.alloc(12);iv.writeUInt32BE(seq,8);
      const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv},recv,Buffer.from(reply.body.data,'base64url'));
      return {envelope:wire,value:JSON.parse(Buffer.from(plain).toString('utf8'))};
    },
  };
}

const helloKey = async request => Buffer.from((await request('/v1/hello')).body.key,'base64url');

test('only one Host, exact staging origins, two HTTP paths and v1 auto-admission capability', async()=>{
  await fixture(async(_room,request)=>{
    const host = {Host:'127.0.0.1:48862'};
    assert.equal((await request('/v1/hello',{headers:host})).code,403);
    assert.equal((await request('/v1/hello',{headers:{Host:'sidesend.example.org'}})).code,403);
    assert.equal((await request('/v1/hello',{headers:{Origin:'https://f00dead0.innosage-tools.pages.dev'}})).code,403);
    assert.equal((await request('/v1/hello',{headers:{Origin:'https://innosage.co'}})).code,403);
    assert.equal((await request('/v1/hello',{headers:{Origin:'null'}})).code,403);
    assert.equal((await request('/v1/hello?host=192.168.0.1')).code,404);
    assert.equal((await request('/v1/hello',{method:'POST',body:{}})).code,405);
    assert.equal((await request('/v1/relay',{body:{}})).code,404);
    assert.equal((await request('/v1/files',{body:{}})).code,404);
    assert.equal((await request('/v1/session',{method:'OPTIONS',headers:{'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'content-type'}})).code,200);
    assert.equal((await request('/v1/session',{method:'OPTIONS',headers:{'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'authorization'}})).code,403);
    const hello=await request('/v1/hello');
    assert.equal(hello.code,200);
    assert.equal(hello.headers['access-control-allow-origin'],ORIGIN);
    assert.deepEqual(Object.keys(hello.body).sort(),['admission','key','v']);
    assert.equal(hello.body.v,1);
    assert.equal(hello.body.admission,'auto');
    assert.equal(Buffer.from(hello.body.key,'base64url').length,65);
    assert.equal((await request('/v1/session',{body:{t:'apply'}})).code,400);
  });
  await fixture(async(_room,request)=>{
    const headers = {'X-Forwarded-For':'192.168.1.2','X-Real-IP':'192.168.1.2'};
    assert.equal((await request('/v1/hello',{headers})).code,403);
    assert.equal((await request('/v1/session',{headers,body:{t:'apply'}})).code,403);
  }, {sameSubnet:()=>false});
});

test('authenticated apply is required before auto-admission; hello, bad proof, or first poll cannot enroll',async()=>{
  await fixture(async(room,request)=>{
    assert.equal(room.decision,undefined);
    const pub=await helloKey(request);
    const [observer,guest,unauthenticated,tooSoon]=await Promise.all(Array.from({length:4},()=>makeClient(request,pub)));
    const {value:ob}=await observer.message({t:'apply'});
    assert.deepEqual((await observer.message({t:'poll'})).value,{t:'approved'});
    assert.deepEqual((await observer.message({t:'poll'})).value,{t:'pong'});
    assert.deepEqual(await helloKey(request),pub);
    const wire=await unauthenticated.envelope({t:'apply'});
    const corrupt=Buffer.from(wire.data,'base64url');
    corrupt[0]^=0xff;
    assert.equal((await request('/v1/session',{body:{...wire,data:corrupt.toString('base64url')}})).code,400);
    assert.equal((await request('/v1/session',{body:wire,headers:{Origin:'https://innosage.co'}})).code,403);
    await tooSoon.message({t:'poll'},403);
    assert.deepEqual((await observer.message({t:'poll'})).value,{t:'pong'});
    const {value:g}=await guest.message({t:'apply'});
    assert.deepEqual(Object.keys(g).sort(),['id','t','until']);
    assert.equal(g.t,'ready');
    assert.match(g.id,/^[a-z0-9-]{36}$/);
    assert.equal(typeof g.until,'number');
    // Poll the encrypted route as the page does: approval is already queued,
    // before any SDP/pair event. No action at the host is involved.
    assert.deepEqual((await guest.message({t:'poll'})).value,{t:'approved'});
    const {value:a}=await guest.message({t:'poll'});
    const {value:b}=await observer.message({t:'poll'});
    assert.deepEqual(a,{t:'pair',caller:true,id:ob.id,key:a.key});
    assert.deepEqual(b,{t:'pair',caller:false,id:g.id,key:a.key});
  });
});

test('independent WebCrypto guests: single-route signals, replay and cross-peer rejection, explicit leave',async()=>{
  await fixture(async(_room,request)=>{
    const pub=await helloKey(request);
    const [a,b,noise]=await Promise.all([makeClient(request,pub),makeClient(request,pub),makeClient(request,pub)]);
    const {envelope:old,value:aa}=await a.message({t:'apply'});
    assert.deepEqual((await a.message({t:'poll'})).value,{t:'approved'});
    const {value:bb}=await b.message({t:'apply'});
    assert.deepEqual((await b.message({t:'poll'})).value,{t:'approved'});
    assert.equal((await request('/v1/session',{body:old})).code,409);
    const {value:p}=await b.message({t:'poll'});
    const {value:q}=await a.message({t:'poll'});
    assert.deepEqual(p,{t:'pair',caller:true,id:aa.id,key:p.key});
    assert.deepEqual(q,{t:'pair',caller:false,id:bb.id,key:p.key});
    const {value:cc}=await noise.message({t:'apply'});
    assert.deepEqual((await noise.message({t:'poll'})).value,{t:'approved'});
    const {value:withC}=await a.message({t:'poll'});
    assert.equal(withC.id,cc.id);
    assert.equal((await b.message({t:'poll'})).value.id,cc.id);
    // Noise holds a real session but cannot issue an otherwise valid offer
    // with the still-live key for a pair it does not belong to.
    await noise.message({t:'offer',id:aa.id,key:p.key,sdp:smallSDP},400);
    assert.deepEqual((await a.message({t:'poll'})).value,{t:'pong'});
    await b.message({t:'offer',id:aa.id,key:p.key,sdp:smallSDP});
    assert.deepEqual((await a.message({t:'poll'})).value,{t:'offer',id:bb.id,key:p.key,sdp:smallSDP});
    const answer=smallSDP.replace('actpass','active');
    await a.message({t:'answer',id:bb.id,key:p.key,sdp:answer});
    assert.deepEqual((await b.message({t:'poll'})).value,{t:'answer',id:aa.id,key:p.key,sdp:answer});
    assert.equal((await request('/v1/session',{body:{...old,seq:99}})).code,409);
    assert.deepEqual((await b.message({t:'leave'})).value,{t:'end'});
    assert.deepEqual((await a.message({t:'poll'})).value,{t:'left',id:bb.id});
    await a.message({t:'file',id:cc.id,key:withC.key,sdp:smallSDP},400);
  });
});

test('bounded room capacity, guest expiry and replay tombstones survive slot reuse',async t=>{
  const now=performance.now();
  let shift=0;
  t.mock.method(performance,'now',()=>now+shift);
  await fixture(async(room,request)=>{
    const pub=await helloKey(request);
    const first=await makeClient(request,pub);
    const {envelope:retired,value:leader}=await first.message({t:'apply'});
    const guests=await Promise.all(Array.from({length:7},()=>makeClient(request,pub)));
    for (const g of guests) {
      await g.message({t:'apply'});
      assert.deepEqual((await g.message({t:'poll'})).value,{t:'approved'});
    }
    const excess=await makeClient(request,pub);
    await excess.message({t:'apply'},409);
    shift=21_999;
    assert.deepEqual((await first.message({t:'poll'})).value,{t:'approved'});
    shift=22_000;
    room.sweep();
    assert.equal((await request('/v1/session',{body:retired})).code,409);
    const replacement=await makeClient(request,pub);
    const {value:g}=await replacement.message({t:'apply'});
    assert.notEqual(g.id,leader.id);
    assert.deepEqual((await replacement.message({t:'poll'})).value,{t:'approved'});
    assert.deepEqual((await replacement.message({t:'poll'})).value.t,'pair');
  });
});

test('absolute deadline expires v1 routes even after authenticated activity',async t=>{
  const now=performance.now();
  let shift=0;
  t.mock.method(performance,'now',()=>now+shift);
  await fixture(async(_room,request)=>{
    const pub=await helloKey(request);
    const guest=await makeClient(request,pub);
    await guest.message({t:'apply'});
    shift=999;
    assert.deepEqual((await guest.message({t:'poll'})).value,{t:'approved'});
    shift=1000;
    assert.equal((await request('/v1/hello')).code,410);
    await guest.message({t:'poll'},410);
  },{life:1000});
});

const INVITE_IP = '192.168.50.123';
const toNumeric = request => (path, opts = {}) => request(path, {
  ...opts, headers: { Host: INVITE_IP + ':48862', ...opts.headers },
});
const wrongInvite = value => (value[0] === 'A' ? 'B' : 'A') + value.slice(1);

test('numeric mode requires an explicit private address and exact approved Host, Origin and subnet', async()=>{
  for (const inviteAddress of ['127.0.0.1','8.8.8.8','192.168.050.123','192.168.50.123:48862','[::1]','0.0.0.0']) {
    assert.throws(()=>createRoom({inviteAddress}),/invalid invite address/);
  }
  await fixture(async(room,request)=>{
    assert.equal(room.invitation(),null);
    assert.equal((await toNumeric(request)('/v1/hello')).code,403);
    assert.equal((await request('/v1/hello')).code,200);
  });
  await fixture(async(room,request)=>{
    const numeric = toNumeric(request);
    const result = await numeric('/v1/hello');
    assert.equal(result.code,200);
    assert.equal(result.headers['access-control-allow-origin'],ORIGIN);
    assert.equal(result.headers['cache-control'],'no-store');
    assert.deepEqual(result.body,(await request('/v1/hello')).body);
    assert.deepEqual(Object.keys(result.body).sort(),['admission','key','v']);
    const current=room.invitation();
    assert.deepEqual(Object.keys(current).sort(),['ip','key','token','until']);
    assert.equal(current.ip,INVITE_IP);
    assert.equal(current.key,result.body.key);
    assert.ok(/^[A-Za-z0-9_-]{32}$/.test(current.token),'expected canonical 24-byte token');
    assert.ok(current.until>Date.now() && current.until<=Date.now()+480_000);
    assert.equal((await numeric('/v1/hello',{origin:null})).code,403);
    assert.equal((await numeric('/v1/hello',{origin:'https://innosage.co'})).code,403);
    assert.equal((await numeric('/v1/hello?invite=plaintext')).code,404);
    assert.equal((await request('/v1/hello',{headers:{Host:INVITE_IP}})).code,403);
    assert.equal((await request('/v1/hello',{headers:{Host:INVITE_IP+':48863'}})).code,403);
    assert.equal((await request('/v1/hello',{headers:{Host:'192.168.50.124:48862'}})).code,403);
    const preflight=await numeric('/v1/session',{method:'OPTIONS',headers:{'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'content-type'}});
    assert.equal(preflight.code,200);
  },{inviteAddress:INVITE_IP});
  await fixture(async(room,request)=>{
    const current=room.invitation();
    const numeric=toNumeric(request);
    const client=await makeClient(numeric,Buffer.from(current.key,'base64url'));
    assert.equal((await numeric('/v1/hello',{headers:{'X-Forwarded-For':INVITE_IP}})).code,403);
    await client.message({t:'apply',invite:current.token},403);
  },{inviteAddress:INVITE_IP,sameSubnet:()=>false});
});

test('numeric join requires a proven token under encryption and sessions cannot migrate Host modes', async()=>{
  await fixture(async(room,request)=>{
    const numeric=toNumeric(request);
    const pub=await helloKey(numeric);
    const preInvite=await makeClient(numeric,pub);
    await preInvite.message({t:'apply'},403);
    const active=room.invitation();
    const invalid=await makeClient(numeric,pub);
    await invalid.message({t:'apply',invite:wrongInvite(active.token)},403);
    const plaintext=await makeClient(numeric,pub);
    assert.equal((await numeric('/v1/session',{
      body:{...await plaintext.envelope({t:'apply'}),invite:active.token},
    })).code,400);
    const invalidNamed=await makeClient(request,pub);
    await invalidNamed.message({t:'apply',invite:active.token},403);

    const named=await makeClient(request,pub);
    const alternate=await makeClient(numeric,pub);
    const {value:a}=await named.message({t:'apply'});
    const {value:b}=await alternate.message({t:'apply',invite:active.token});
    assert.equal(a.t,'ready');
    assert.equal(b.t,'ready');
    assert.deepEqual(Object.keys(b).sort(),['id','t','until']);
    assert.equal((await numeric('/v1/session',{body:await named.envelope({t:'poll'},1)})).code,409);
    assert.equal((await request('/v1/session',{body:await alternate.envelope({t:'poll'},1)})).code,409);
    assert.deepEqual((await named.message({t:'poll'})).value,{t:'approved'});
    assert.deepEqual((await alternate.message({t:'poll'})).value,{t:'approved'});
    assert.equal((await named.message({t:'poll'})).value.id,b.id);
    assert.equal((await alternate.message({t:'poll'})).value.id,a.id);
  },{inviteAddress:INVITE_IP});
});

test('invitation expires before room lease, rotates, and never extends an existing session', async t=>{
  const steady=performance.now();
  const wall=Date.now();
  let shift=0;
  t.mock.method(performance,'now',()=>steady+shift);
  t.mock.method(Date,'now',()=>wall+shift);
  await fixture(async(room,request)=>{
    const numeric=toNumeric(request);
    const first=room.invitation();
    assert.equal(first.until,wall+480_000);
    const pub=await helloKey(numeric);
    shift=479_999;
    assert.ok(room.invitation().token===first.token,'link remains valid for its full lifetime');
    const joined=await makeClient(numeric,pub);
    const {value:admitted}=await joined.message({t:'apply',invite:first.token});
    assert.equal(admitted.until,wall+1_800_000);
    assert.deepEqual((await joined.message({t:'poll'})).value,{t:'approved'});
    shift=480_000;
    const expired=await makeClient(numeric,pub);
    await expired.message({t:'apply',invite:first.token},403);
    assert.deepEqual((await joined.message({t:'poll'})).value,{t:'pong'});
    const rotated=room.invitation();
    assert.ok(rotated.token!==first.token,'rotation issues a new token');
    assert.equal(rotated.key,first.key);
    assert.equal(rotated.until,wall+960_000);
    const stale=await makeClient(numeric,pub);
    await stale.message({t:'apply',invite:first.token},403);
    const newMember=await makeClient(numeric,pub);
    const {value:next}=await newMember.message({t:'apply',invite:rotated.token});
    assert.equal(next.until,admitted.until);
    shift=1_500_000;
    assert.equal(room.invitation().until,admitted.until);
    shift=1_800_000;
    assert.equal(room.invitation(),null);
    assert.equal((await numeric('/v1/hello')).code,410);
  },{inviteAddress:INVITE_IP});
});
