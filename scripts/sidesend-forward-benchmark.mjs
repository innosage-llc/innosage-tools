/* Single-Mac, two independent headless Chromium processes and real HTTP.
 * No routes mock the network. The mapped origin serves a local static export;
 * the only API stand-in is a trusted-click picker selecting a native OPFS file.
 * This measures a loopback comparison, not Wi-Fi or system dialogue behavior. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createCipheriv, createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

const { values: args } = parseArgs({ options: {
  'app': {type:'string'}, 'host': {type:'string'}, 'fixture': {type:'string'},
  'generate': {type:'boolean'}, 'bytes': {type:'string'}, 'label': {type:'string'},
  'timeout': {type:'string'}, 'ephemeral-port': {type:'boolean'}, 'persistent': {type:'boolean'},
} });
assert.ok(args.fixture);
const fixture = resolve(args.fixture);
if (args.generate) {
  const size = Number(args.bytes ?? (128 * 1024 ** 2 + 1));
  assert.ok(Number.isSafeInteger(size) && size > 0);
  const key = createHash('sha256').update('SideSend synthetic benchmark v1').digest();
  const cipher = createCipheriv('chacha20', key, Buffer.alloc(16));
  const zero = Buffer.alloc(1024 ** 2);
  const file = await open(fixture, 'wx');
  try {
    for (let i = 0; i < size; i += zero.length) await file.writeFile(cipher.update(zero.subarray(0, Math.min(size - i, zero.length))));
  } finally { await file.close(); }
}
const reference = createHash('sha256');
for await (const bytes of createReadStream(fixture)) reference.update(bytes);
const digest = reference.digest('hex');
const size = (await stat(fixture)).size;
if (args.generate) {
  console.log(JSON.stringify({ fixture, size, digest }));
  process.exit(0);
}
assert.ok(args.app && args.host && args.label, 'Supply --app <export dir> --host <room.mjs> --fixture <synthetic file> --label <name>');
const deadline = Number(args.timeout ?? 1_200_000);
assert.ok(Number.isSafeInteger(deadline) && deadline > 1000 && deadline <= 1_750_000);
const ownOrigin = 'https://tools-staging.innosage.co';
const assets = resolve(args.app);
const hostPath = resolve(args.host);
const { createRoom, PORT } = await import(pathToFileURL(hostPath));
const fingerprint = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const identity = { entrySha256: await fingerprint(join(assets,'sidesend.html')), hostSha256:await fingerprint(hostPath) };
const temp = await mkdtemp(join(tmpdir(),'sidesend-benchmark-'));
const metrics = {
  posts:0, options:0, stored:0, chunks:0, waits:0, errors:0,
  maxRequest:0, maxResponse:0, maxCipher:0, maxStoredAwaitingPull:0, preacceptPosts:0,
};
const pushes = new Set();
let running = false, lastChunk = -1;
const measurement = { nodePeakKiB:0, senderPeakKiB:0, receiverPeakKiB:0, samples:0 };
const originsSeen = new Set(), pageErrors = [], failures = [];
const browsers = [];
let site, proxy, room, sampler;
const contentType = {'.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript','.woff2':'font/woff2','.svg':'image/svg+xml','.ico':'image/x-icon'};

function picker(fileName) {
  const original = URL.createObjectURL;
  const stats = window.__bench = { writes:0, maxWrite:0, n:0, trusted:false, committed:false, blobUrls:0 };
  URL.createObjectURL = function (...args) { stats.blobUrls++; return original.apply(this, args); };
  window.showSaveFilePicker = async () => {
    stats.trusted = navigator.userActivation.isActive;
    if (!stats.trusted) throw new DOMException('Trusted acceptance required','SecurityError');
    const handle = await (await navigator.storage.getDirectory()).getFileHandle(fileName,{create:true});
    const real = handle.createWritable.bind(handle);
    handle.createWritable = async options => {
      const writer = await real(options);
      const write = writer.write.bind(writer), close = writer.close.bind(writer);
      writer.write = async bytes => {
        assertBinary(bytes);
        stats.writes++; stats.n += bytes.byteLength; stats.maxWrite = Math.max(stats.maxWrite,bytes.byteLength);
        return write(bytes);
      };
      writer.close = async () => {
        await close();
        stats.committed = true;
      };
      return writer;
    };
    return handle;
  };
  function assertBinary(data) { if (!(data instanceof Uint8Array)) throw Error('Expected a bounded byte block'); }
}

function observeRealHost(host) {
  host.server.prependListener('request', (req,res) => {
    if (req.url !== '/v1/forward') return;
    if (!running) { if (req.method === 'POST') metrics.preacceptPosts++; return; }
    assert.equal(req.socket.localAddress, '127.0.0.1');
    assert.equal(req.socket.remoteAddress, '127.0.0.1');
    originsSeen.add(req.headers.origin);
    if (req.method === 'OPTIONS') { metrics.options++; return; }
    const total = Number(req.headers['content-length']);
    metrics.posts++;
    metrics.maxRequest = Math.max(metrics.maxRequest,total);
    // Method and coordinates, not a copy of ciphertext. Stable op/n are early
    // in JSON for the two measured versions. At most 160 copied bytes/request.
    let prefix = '';
    req.on('data', part => { if (prefix.length < 160) prefix += part.toString('utf8',0,160-prefix.length); });
    const end = res.end;
    res.end = function (body, ...rest) {
      const text = typeof body === 'string' ? body : body?.toString();
      metrics.maxResponse = Math.max(metrics.maxResponse, text?.length ?? 0);
      if (res.statusCode !== 200) { metrics.errors++; return end.call(this,body,...rest); }
      const parsed = text ? JSON.parse(text) : null;
      if (parsed?.t === 'wait') metrics.waits++;
      else if (parsed?.t === 'stored') {
        metrics.stored++;
        const n = /^\{"id":"[^"]+","op":"push","n":(\d+),/.exec(prefix)?.[1];
        if (n !== undefined && Number(n) > lastChunk) pushes.add(n);
      } else if (parsed?.t === 'chunk') {
        metrics.chunks++;
        const n = /^\{"id":"[^"]+","op":"pull","n":(\d+),/.exec(prefix)?.[1];
        if (n !== undefined) { pushes.delete(n); lastChunk = Math.max(lastChunk,Number(n)); }
        metrics.maxCipher = Math.max(metrics.maxCipher, Math.floor(parsed.data.length * 3 / 4));
      }
      metrics.maxStoredAwaitingPull = Math.max(metrics.maxStoredAwaitingPull, pushes.size);
      return end.call(this,body,...rest);
    };
  });
}

function sampleMemory(pids) {
  const table = execFileSync('ps',['-A','-o','pid=,ppid=,rss='],{encoding:'utf8'}).trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
  const usage = (root, withChildren) => {
    const found = new Set([root]);
    if (withChildren) for (let updated = true; updated;) {
      updated = false;
      for (const [pid,ppid] of table) if (!found.has(pid) && found.has(ppid)) { found.add(pid); updated = true; }
    }
    return table.reduce((sum,[pid,,rss]) => sum + (found.has(pid) ? rss : 0),0);
  };
  const sample = [usage(process.pid,false),usage(pids[0],true),usage(pids[1],true)];
  measurement.samples++;
  for (const [i, key] of ['nodePeakKiB','senderPeakKiB','receiverPeakKiB'].entries()) measurement[key] = Math.max(measurement[key],sample[i]);
  return sample;
}

async function guest(flags, receiver) {
  let context, pid, profile;
  const options = {serviceWorkers:'block'};
  if (args.persistent) {
    profile = join(temp,receiver ? 'receiver' : 'sender');
    context = await chromium.launchPersistentContext(profile,{headless:true,args:flags,...options});
    browsers.push(context);
    const processes = execFileSync('ps',['-A','-o','pid=,args='],{encoding:'utf8'}).split('\n');
    const root = processes.find(line => line.includes('--user-data-dir=' + profile) && !line.includes('--type='));
    pid = Number(/^\s*(\d+) /.exec(root ?? '')?.[1]);
    assert.ok(Number.isSafeInteger(pid), 'Identify only the newly created persistent browser process');
  } else {
    const server = await chromium.launchServer({headless:true,args:flags});
    browsers.push(server);
    const browser = await chromium.connect(server.wsEndpoint(), {isLocal:true});
    context = await browser.newContext(options);
    pid = server.process().pid;
  }
  await context.grantPermissions(['local-network-access'],{origin:ownOrigin});
  // The actual node listener is intentionally loopback. Chromium treats the
  // app's targetAddressSpace=local as a mismatch for IPv4 loopback. Leave the
  // ordinary fetch and CORS on real sockets while targeting loopback here.
  await context.addInitScript(() => {
    const nativeFetch = window.fetch;
    window.fetch = (url, options) => nativeFetch(url,
      typeof url === 'string' && url.startsWith('http://sidesend.local:48862/v1/')
        ? {...options, targetAddressSpace:'loopback'} : options);
  });
  if (receiver) await context.addInitScript(picker,'synthetic-output.bin');
  const page = context.pages()[0] ?? await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on('pageerror', error => pageErrors.push(error.name + ': ' + error.message));
  page.on('console', event => { if (event.type() === 'error' && event.text().includes('sidesend.local')) failures.push(event.text()); });
  page.on('requestfailed', req => { if (req.url().includes('/v1/')) failures.push([req.url(), req.failure()?.errorText]); });
  await page.goto(ownOrigin + '/tools/sidesend');
  assert.ok(await page.evaluate(() => isSecureContext));
  await page.getByTestId('discover').click();
  try { await page.locator('[data-testid=sidesend][data-phase=joined]').waitFor(); }
  catch (error) { console.error('Join state', await page.getByTestId('sidesend').innerText()); throw error; }
  return {page,pid,profile};
}

try {
  const keyPath = join(temp,'key.pem'), certPath = join(temp,'cert.pem');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=tools-staging.innosage.co',
    '-keyout',keyPath,'-out',certPath],{stdio:'ignore'});
  const cert = await readFile(certPath);
  const pin = createHash('sha256').update(new X509Certificate(cert).publicKey.export({type:'spki',format:'der'})).digest('base64');
  site = https.createServer({key:await readFile(keyPath),cert}, async (req,res) => {
    const path = new URL(req.url,ownOrigin).pathname;
    const name = path === '/tools/sidesend' ? 'sidesend.html' : path.slice('/tools/'.length);
    const filename = resolve(assets,name);
    if (!path.startsWith('/tools/') || !filename.startsWith(assets+sep)) { res.writeHead(404).end(); return; }
    try { res.writeHead(200,{'Content-Type':contentType[extname(filename)] ?? 'application/octet-stream'}).end(await readFile(filename)); }
    catch { res.writeHead(404).end(); }
  });
  site.listen(0,'127.0.0.1');
  await once(site,'listening');
  // Mac reserves port 443. A local CONNECT bridge serves exactly the static
  // origin, preserving its URL/TLS. LAN protocol traffic bypasses this bridge.
  proxy = http.createServer((_, res) => res.writeHead(403).end());
  proxy.on('connect',(request,socket,head) => {
    if (request.url !== new URL(ownOrigin).hostname + ':443') { socket.destroy(); return; }
    const target = net.connect(site.address().port,'127.0.0.1');
    target.on('error',() => socket.destroy());
    socket.on('error',() => target.destroy());
    target.on('connect',() => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); target.write(head);
      target.pipe(socket); socket.pipe(target);
    });
  });
  proxy.listen(0,'127.0.0.1');
  await once(proxy,'listening');
  room = createRoom({forward:true,hostOnly:true,sameSubnet:ip => ip === '127.0.0.1'});
  observeRealHost(room);
  room.server.prependListener('request',(q,r) => {r.on('finish',() => {if(r.statusCode !== 200) failures.push([q.method,q.url,r.statusCode,q.headers.host,q.headers.origin]);});});
  room.server.listen(args['ephemeral-port'] ? 0 : PORT,'127.0.0.1');
  await once(room.server,'listening');
  const relaySocket = '127.0.0.1' + (args['ephemeral-port'] ? ':' + room.server.address().port : '');
  const flags = ['--proxy-server=http://127.0.0.1:' + proxy.address().port,
    '--proxy-bypass-list=sidesend.local','--disable-quic','--ignore-certificate-errors-spki-list=' + pin,
    '--host-resolver-rules=MAP sidesend.local ' + relaySocket + ', EXCLUDE 127.0.0.1, MAP * ~NOTFOUND'];
  const s = await guest(flags,false), r = await guest(flags,true);
  const pids = [s.pid,r.pid];
  const fwd = s.page.getByTestId('forward-files');
  await fwd.setInputFiles(fixture);
  const accept = r.page.getByTestId('forward-accept');
  await accept.waitFor();
  assert.equal(metrics.preacceptPosts,0);
  const idleKiB = sampleMemory(pids);
  sampler = setInterval(() => sampleMemory(pids),1000).unref();
  running = true;
  const start = performance.now();
  await accept.click();
  const incoming = r.page.locator('[data-testid=forward-offer][data-status=received]');
  await incoming.waitFor({timeout:deadline});
  const committedMs = Math.round(performance.now() - start);
  await s.page.locator('[data-testid=forward-transfer][data-status=delivered]').waitFor();
  const receiptMs = Math.round(performance.now() - start);
  clearInterval(sampler); running = false;
  const write = await r.page.evaluate(() => window.__bench);
  assert.ok(write.trusted && write.committed && write.blobUrls === 0 && write.n === size && metrics.errors === 0);
  // Get independent SHA-256 after recording timing/memory. For the 1 GiB
  // persistent run verify the actual profile's synthetic disk backing file.
  const verifyStart = performance.now();
  const sha = createHash('sha256');
  if (r.profile) {
    assert.equal(await r.page.evaluate(async () => {
      const handle = await (await navigator.storage.getDirectory()).getFileHandle('synthetic-output.bin');
      return (await handle.getFile()).size;
    }), size);
    const fs = join(r.profile,'Default','File System');
    const paths = (await readdir(fs,{recursive:true,withFileTypes:true})).filter(file => file.isFile());
    const matching = [];
    for (const file of paths) {
      const path = join(file.parentPath,file.name);
      if ((await stat(path)).size === size) matching.push(path);
    }
    assert.equal(matching.length,1,'A single exact-size OPFS file is backed by the temporary profile on disk');
    for await (const bytes of createReadStream(matching[0])) sha.update(bytes);
  } else {
    // Each 1 MiB verification block is independently released.
    for (let i = 0; i < size; i += 1024 ** 2) {
      const bytes = await r.page.evaluate(async offset => {
        const handle = await (await navigator.storage.getDirectory()).getFileHandle('synthetic-output.bin');
        const file = await handle.getFile();
        const bytes = new Uint8Array(await file.slice(offset,offset+1024**2).arrayBuffer());
        return {size:file.size,b64:bytes.toBase64()};
      },i);
      assert.equal(bytes.size,size);
      sha.update(Buffer.from(bytes.b64,'base64'));
    }
  }
  const verifyMs = Math.round(performance.now() - verifyStart);
  assert.equal(sha.digest('hex'),digest);
  assert.deepEqual(pageErrors,[]);
  // Chromium may report canceled body reads at completion (the production
  // reader always calls cancel in finally). Real non-2xx, missing/duplicate
  // frames or non-cancel request failures still fail the measurement.
  assert.ok(failures.every(failure => Array.isArray(failure) &&
    failure[0] === 'http://sidesend.local:48862/v1/forward' && failure[1] === 'net::ERR_ABORTED'), JSON.stringify(failures));
  assert.equal(metrics.stored,write.writes + 2);
  assert.equal(metrics.chunks,metrics.stored);
  assert.deepEqual([...originsSeen],[ownOrigin]);
  console.log(JSON.stringify({
    label:args.label,identity,size,digest,committedMs,receiptMs,MiBPerSec:size / (1024 ** 2) / (receiptMs / 1000),
    metrics,write,diskBackingVerified:!!r.profile,verifyMs,completedRequestAbortEvents:failures.length,origins:[...originsSeen],idleKiB,peakRssKiB:measurement,
  }));
} catch (error) {
  console.error('Benchmark failures',JSON.stringify({metrics,pageErrors,failures,origins:[...originsSeen]}));
  throw error;
} finally {
  clearInterval(sampler);
  await Promise.all(browsers.map(server => server.close()));
  room?.close();
  proxy?.close();
  site?.close();
  await rm(temp,{recursive:true,force:true});
}
