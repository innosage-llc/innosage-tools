/* Exported-browser integration with real local host and no usable RTC.
 * Only the OS picker is substituted: a trusted click selects a real Chromium OPFS
 * FileSystemFileHandle with native transactional writes. No system dialog/real LAN claim.
 * HTTP is confined to loopback; no DNS, hosted requests or LNA claims. */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import http from 'node:http';
import { extname, join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createRoom, HOST } from '../extensions/sidesend-lan-host/room.mjs';

const origin = 'https://staging.innosage-tools.pages.dev';
const pageUrl = origin + '/tools/sidesend';
const local = 'http://sidesend.local:48862';
const routes = new Set(['/v1/hello', '/v1/session', '/v1/forward']);
const timeout = 12_000;
const chunk = 512 * 1024;
const largeSize = 128 * 1024 * 1024 + 1;
const tinySize = chunk + 4097;
const smoke = process.argv[2] === '--smoke';
assert.ok(process.argv.length === 2 || (smoke && process.argv.length === 3), 'Usage: node scripts/sidesend-forward-ui.mjs [--smoke]');
const mime = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
  '.woff2': 'font/woff2', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico':'image/x-icon',
};
function installHostOnlyFixture() {
  const query = navigator.permissions.query.bind(navigator.permissions);
  navigator.permissions.query = descriptor => descriptor.name === 'local-network'
    ? Promise.resolve(Object.assign(new EventTarget(), { state: 'granted' })) : query(descriptor);
  Object.defineProperty(window, 'RTCPeerConnection', { value: undefined });
}

// Test-only picker adapter. OPFS is the physical backing for the native
// FileSystemWritableFileStream, not a product fallback. Use the same method
// receivers as native handles/streams, including abort/close transactionality.
function installTestDisk() {
  const state = window.__disk = {
    mode: 'cancel', path: '', pending: false, continuePicker: null, continueWrite: null, continueClose: null,
    trusted: false, gestures: [], suggestions: [], opens: 0, aborted: 0, committed: 0, writes: 0,
    bytes: 0, maxWrite: 0, blobUrls: 0,
  };
  document.addEventListener('click', event => {
    state.trusted = Boolean(event.isTrusted && event.target.closest?.('[data-testid=forward-accept]'));
  }, true);
  const objectUrl = URL.createObjectURL.bind(URL);
  URL.createObjectURL = value => { state.blobUrls++; return objectUrl(value); };
  window.showSaveFilePicker = async ({suggestedName} = {}) => {
    state.suggestions.push(suggestedName);
    state.gestures.push(state.trusted && navigator.userActivation.isActive);
    if (!state.gestures.at(-1)) throw new DOMException('Trusted acceptance required', 'SecurityError');
    state.trusted = false;
    const { mode } = state;
    // An untouched picker accepts the actual suggestion, not a test-provided name.
    const path = state.path ?? suggestedName;
    state.pending = true;
    await new Promise(done => { state.continuePicker = done; });
    state.pending = false;
    state.continuePicker = null;
    if (mode === 'cancel') throw new DOMException('Picker canceled', 'AbortError');
    const dir = await navigator.storage.getDirectory();
    const dest = await dir.getFileHandle(path, {create:true});
    const create = dest.createWritable.bind(dest);
    dest.createWritable = async options => {
      const writer = await create(options);
      state.opens++;
      const write = writer.write.bind(writer), abort = writer.abort.bind(writer), close = writer.close.bind(writer);
      let holdFirstWrite = mode === 'save';
      const writesBefore = state.writes;
      writer.write = async value => {
        const bytes = value?.byteLength ?? value?.size;
        if (!Number.isSafeInteger(bytes)) throw Error('Expected binary disk block');
        state.bytes += bytes;
        state.maxWrite = Math.max(bytes, state.maxWrite);
        state.writes++;
        const unblocking = holdFirstWrite;
        if (holdFirstWrite) {
          holdFirstWrite = false;
          await new Promise(done => { state.continueWrite = done; });
        }
        if (!unblocking && mode === 'save' && state.writes - writesBefore <= 5) {
          // Leave render opportunities to observe positive recent throughput.
          await new Promise(done => setTimeout(done,200));
        }
        return write(value);
      };
      writer.close = async () => {
        if (mode === 'fail-close') throw new DOMException('Synthetic disk commit failure', 'QuotaExceededError');
        if (mode === 'hold-close') {
          await new Promise(done => { state.continueClose = done; });
          state.continueClose = null;
        }
        await close();
        state.committed++;
        if (mode === 'lose-ack') await window.__dropFinishReply();
      };
      writer.abort = async reason => { await abort(reason); state.aborted++; };
      await window.__destinationReady();
      return writer;
    };
    return dest;
  };
}

// Count file-slice reads in the actual sending page, not verification reads.
function installSourceReadProbe() {
  const rawSlice = Blob.prototype.slice, rawRead = Blob.prototype.arrayBuffer;
  const owned = new WeakSet();
  window.__reads = { bytes: 0, count: 0, max: 0 };
  const source = value => value instanceof File && value.name.startsWith('private-fixture-');
  Blob.prototype.slice = function (...args) {
    const result = rawSlice.apply(this, args);
    if (source(this) || owned.has(this)) owned.add(result);
    return result;
  };
  Blob.prototype.arrayBuffer = function () {
    if (source(this) || owned.has(this)) {
      window.__reads.bytes += this.size;
      window.__reads.count++;
      window.__reads.max = Math.max(window.__reads.max, this.size);
    }
    return rawRead.call(this);
  };
}

function loopback(port, path, method, incoming, body) {
  return new Promise((done, fail) => {
    const headers = { Host: HOST, Origin: incoming.origin };
    for (const key of ['content-type', 'access-control-request-method', 'access-control-request-headers']) {
      if (incoming[key]) headers[key] = incoming[key];
    }
    if (body) headers['content-length'] = body.length;
    const request = http.request({ hostname: '127.0.0.1', port, path, method, headers, agent: false }, response => {
      const pieces = [];
      response.on('error', fail);
      response.on('data', data => pieces.push(data));
      response.on('end', () => done({ response, bytes: Buffer.concat(pieces) }));
    });
    request.on('error', fail);
    request.setTimeout(4000, () => request.destroy(new Error('Loopback deadline')));
    request.end(body ?? undefined);
  });
}

// Use a real input path: Playwright buffers have a 50 MiB payload ceiling.
const temp = await mkdtemp(join(tmpdir(), 'sidesend-synthetic-'));
const marker = 'synthetic-unencrypted-marker-' + randomBytes(8).toString('hex');
const prohibited = [Buffer.from(marker), Buffer.from(Buffer.from(marker).toString('base64url'))];
async function makeFile(size, name = 'private-fixture-' + randomBytes(8).toString('hex') + '.bin') {
  const path = join(temp, name);
  const file = await open(path, 'wx');
  const sha = createHash('sha256');
  try {
    for (let start = 0; start < size; start += chunk) {
      const block = randomBytes(Math.min(chunk, size - start));
      if (!start) block.write(marker, 0);
      sha.update(block);
      await file.writeFile(block);
    }
  } finally { await file.close(); }
  const digest = sha.digest('hex');
  for (const value of [name, digest]) {
    const raw = Buffer.from(value);
    prohibited.push(raw, Buffer.from(raw.toString('base64url')));
  }
  return { name, size, path, digest };
}
const traffic = { binary: [], requests: 0, forbidden: 0, failure: [], downloads: 0 };
let writableReady = false;
let tamperProgress = false, tamperedId = null;
let dropFinishPage, droppedFinish = 0;
let heldSender, notifyHeld, releaseHeld, cancelPage, cancelSeen = false;
const cancelCipherBytes = 16 + Buffer.byteLength(JSON.stringify({t:'fwd-cancel',id:'0'.repeat(36)}));
const deliveredCipherBytes = 16 + Buffer.byteLength(JSON.stringify({t:'fwd-result',id:'0'.repeat(36),ok:true}));
const finishCipherBytes = 16 + Buffer.byteLength(JSON.stringify({t:'fwd-finish',id:'0'.repeat(36),ok:true}));
let lostRequest = null;
let armDrop = false;
let retriedBody = null;
let dropBeforeHost = false;
let unblockRetry;
let waitToResume;
function armRecovery(beforeHost = false) {
  lostRequest = null;
  retriedBody = null;
  dropBeforeHost = beforeHost;
  waitToResume = new Promise(resolve => { unblockRetry = resolve; });
  armDrop = true;
}


function inspectWire(body) {
  if (!body) return;
  assert.ok(!prohibited.some(pattern => body.includes(pattern)), 'Unencrypted fixture material appeared on the host wire');
}

const room = createRoom({
  forward: true, hostOnly: true, sameSubnet: ip => ip === '127.0.0.1', life: 420_000,
});
let browser;
let port;
let intentionalClose = false;
const watchdog = setTimeout(() => {
  process.stderr.write('SideSend loopback fixture exceeded 7 minutes\n');
  room.close();
  process.exit(1);
}, 420_000).unref();

async function makeGuest(role, width) {
  const context = await browser.newContext({
    acceptDownloads: true, serviceWorkers: 'block', viewport: {width, height: 840},
  });
  await context.addInitScript(installHostOnlyFixture);
  await context.addInitScript(role === 'sender' ? installSourceReadProbe : installTestDisk);
  if (role === 'receiver') await context.exposeBinding('__destinationReady', ({frame, page}) => {
    assert.equal(frame, page.mainFrame());
    writableReady = true;
  });
  if (role === 'receiver') await context.exposeBinding('__dropFinishReply', ({page}) => { dropFinishPage = page; });
  const page = await context.newPage();
  page.setDefaultTimeout(timeout);
  page.on('download', () => traffic.downloads++);
  page.on('websocket', () => traffic.forbidden++);
  page.on('pageerror', error => traffic.failure.push('Page error: ' + error.name));
  await context.route('**/*', async route => {
    const request = route.request();
    const { href, origin: actual, pathname } = new URL(request.url());
    try {
      if (actual === local && routes.has(pathname) && href === local + pathname) {
        const method = request.method();
        assert.ok(['GET', 'OPTIONS', 'POST'].includes(method));
        const headers = await request.allHeaders();
        assert.equal(headers.origin, origin, 'Exact app origin');
        assert.equal(headers.cookie, undefined, 'No cookies on local requests');
        const body = request.postDataBuffer();
        inspectWire(body);
        let frame, sample;
        if (method === 'POST' && pathname === '/v1/forward') {
          frame = JSON.parse(body.toString());
          const packed = Buffer.from(frame.data, 'base64url');
          inspectWire(packed);
          sample = { op: frame.op, n: frame.n, bytes: packed.length, outcome: null };
          traffic.binary.push(sample);
          assert.ok(writableReady, 'No payload traffic until a clicked picker returns an opened writable');
          assert.ok(sample.bytes <= chunk + 16, 'Wire payload bounded by one encrypted chunk');
          assert.equal(frame.op, role === 'sender' ? 'push' : 'pull');
          assert.ok(Number.isSafeInteger(frame.n) && frame.n >= 0);
        }
        traffic.requests++;
        const recoverPoll = role === 'receiver' && method === 'POST' && pathname === '/v1/session';
        if (recoverPoll && armDrop && !lostRequest && dropBeforeHost) {
          lostRequest = { body, bytes: null };
          return await route.abort('connectionreset');
        }
        let replied;
        try { replied = await loopback(port, pathname, method, headers, body); }
        catch (error) {
          if (intentionalClose && ['ECONNREFUSED','ECONNRESET'].includes(error?.code)) {
            return await route.abort('connectionreset');
          }
          throw error;
        }
        const { response, bytes } = replied;
        if (response.statusCode === 403 && sample && tamperedId === frame.id && sample.op === 'pull' && sample.n === 1) {
          // The real host revokes this pending pull when sender rejects the
          // tampered proof and cancels. Do not hide any other failed byte request.
          return await route.fulfill({status:403,headers:{'access-control-allow-origin':origin}});
        }
        assert.equal(response.statusCode, 200, 'Real local host accepted fixture request');
        inspectWire(bytes);
        if (page === cancelPage && method === 'POST' && pathname === '/v1/session' &&
            Buffer.from(JSON.parse(body).data, 'base64url').length === cancelCipherBytes) cancelSeen = true;
        if (page === heldSender && notifyHeld && method === 'POST' && pathname === '/v1/session' &&
            Buffer.from(JSON.parse(bytes).data, 'base64url').length === deliveredCipherBytes) {
          const held = new Promise(done => { releaseHeld = done; });
          notifyHeld(); notifyHeld = undefined;
          await held;
        }
        // Enabled by this destination's real successful close. Poll packets
        // are shorter; the sender's delivered status below independently proves
        // the host processed fwd-finish. Drop only its reply, not the command.
        if (recoverPoll && dropFinishPage === page && Buffer.from(JSON.parse(body).data, 'base64url').length === finishCipherBytes) {
          droppedFinish++;
          dropFinishPage = null;
          return await route.abort('connectionreset');
        }
        // Drop one control read's answer only after the real host consumed the poll.
        // With no client mutation in flight, the next POST must retry identical bytes.
        if (recoverPoll) {
          if (armDrop && !lostRequest) {
            lostRequest = { body, bytes };
            return await route.abort('connectionreset');
          }
          if (lostRequest && !retriedBody) {
            assert.deepEqual(body, lostRequest.body, 'Recovery reuses the exact encrypted poll, not a new admission or mutation');
            if (lostRequest.bytes) assert.deepEqual(bytes, lostRequest.bytes, 'Host returns the same encrypted answer to the repeated poll');
            retriedBody = body;
            await waitToResume;
          }
        }
        let browserBytes = bytes;
        if (sample) {
          const reply = JSON.parse(bytes.toString());
          sample.outcome = reply.t;
          if (sample.outcome === 'stored') {
            assert.equal(typeof reply.proof, 'string');
            assert.match(reply.proof, /^[A-Za-z0-9_-]{43}$/);
            if (tamperProgress && frame.op === 'push' && frame.n === 0) {
              tamperedId = frame.id;
              tamperProgress = false;
              // A same-length, well-formed but invalid authenticator. The
              // declared bytes remain exact, so the HMAC check is decisive.
              reply.proof = (reply.proof.startsWith('A') ? 'B' : 'A') + reply.proof.slice(1);
              browserBytes = Buffer.from(JSON.stringify(reply));
            }
          }
          if (sample.outcome === 'chunk') {
            const packed = Buffer.from(reply.data, 'base64url');
            assert.ok(packed.length <= chunk + 16, 'Bounded host response');
            inspectWire(packed);
          }
        }
        const relevant = ['access-control-allow-origin', 'access-control-allow-methods', 'access-control-allow-headers',
          'cache-control', 'content-type', 'vary'];
        const trusted = Object.fromEntries(relevant.filter(k => typeof response.headers[k] === 'string').map(k => [k, response.headers[k]]));
        return await route.fulfill({ status: response.statusCode, headers: trusted, body: browserBytes });
      }
      if (actual === origin && pathname.startsWith('/tools/') && ['GET', 'HEAD'].includes(request.method())) {
        let file = pathname.slice('/tools/'.length);
        if (file === 'sidesend') file += '.html';
        assert.ok(/^[\w./-]+$/.test(file) && !file.split('/').includes('..'), 'Only local export files');
        const path = resolve('out', file);
        return await route.fulfill({ contentType: mime[extname(path)] ?? 'application/octet-stream', body: await readFile(path) });
      }
      if (request.url() === origin + '/favicon.ico') return await route.fulfill({status: 204});
      traffic.forbidden++;
    } catch (error) {
      traffic.failure.push(error instanceof assert.AssertionError ? error.message.split('\n')[0] : error.code ?? error.name);
    }
    await route.abort().catch(() => {});
  });
  await page.goto(pageUrl, { waitUntil: 'load', timeout });
  await page.getByTestId('discover').waitFor();
  assert.equal(await page.evaluate(() => isSecureContext), true);
  return page;
}

async function confirmLeave(guest, action) {
  const [notice] = await Promise.all([
    guest.waitForEvent('dialog', {timeout: 2500}).then(async dialog => {
      const notice = { type: dialog.type(), text: dialog.message() };
      await dialog[action]();
      return notice;
    }),
    guest.getByTestId('leave').click(),
  ]);
  assert.equal(notice.type, 'confirm');
  assert.match(notice.text, /中止|中断|取消/);
}

try {
  room.server.listen(0, '127.0.0.1');
  await once(room.server, 'listening');
  port = room.server.address().port;
  browser = await chromium.launch({ timeout });
  const [sender, receiver] = await Promise.all([makeGuest('sender', 1100),makeGuest('receiver', 390)]);
  assert.equal(traffic.requests, 0, 'No local HTTP before the user chooses to join');
  assert.equal(await sender.getByTestId('forward-opt-in').count(), 0);
  await sender.getByTestId('discover').click();
  await sender.locator('[data-testid=sidesend][data-phase=joined]').waitFor();
  assert.equal(await sender.getByTestId('forward-files').count(), 0, 'A single member cannot send a file alone');
  await receiver.getByTestId('discover').click();
  for (const guest of [sender, receiver]) {
    await guest.getByTestId('forward-peer').waitFor({ timeout: 4000 });
    assert.equal(await guest.getByTestId('forward-peer').count(), 1);
    assert.equal(await guest.getByTestId('peer').count(), 0);
    assert.equal(await guest.getByTestId('forward-opt-in').count(), 0);
    assert.equal(await guest.getByTestId('forward-files').count(), 1);
    assert.equal(await guest.evaluate(() => typeof RTCPeerConnection), 'undefined');
  }
  assert.deepEqual(traffic.binary, [], 'Room membership is not permission to send');

  const tiny = await makeFile(tinySize);
  const large = await makeFile(smoke ? chunk * 5 + 1 : largeSize, 'private-fixture-旅行 记录.V2.TaR.Gz');
  const expectedSuggestions = new WeakMap();
  async function offer(file = tiny, source = sender, target = receiver, expectedName = file.name) {
    const readsBefore = await source.evaluate(() => window.__reads);
    writableReady = false;
    const framesBefore = traffic.binary.length;
    const targetName = await target.getByTestId('self').innerText();
    const peer = source.getByTestId('forward-peer').filter({has:source.getByRole('heading',{name:targetName,exact:true})});
    await peer.getByTestId('forward-files').waitFor({state:'attached'});
    assert.equal(await target.getByTestId('forward-accept').count(), 0);
    await peer.getByTestId('forward-files').setInputFiles(file.path);
    const pending = target.locator('[data-testid=forward-offer][data-status=offered]');
    await pending.waitFor();
    assert.match(await pending.innerText(), /设备 [A-Z0-9]{6} 发来一个文件/);
    assert.ok((await pending.innerText()).includes(file.name), 'Recipient sees the original filename before Accept');
    expectedSuggestions.set(pending, {name:expectedName, source, readsBefore});
    assert.deepEqual(await source.evaluate(() => window.__reads), readsBefore, 'Offering a name does not read content');
    assert.equal(await target.getByTestId('forward-save').count(), 0);
    assert.equal(traffic.binary.length, framesBefore, 'Offer alone cannot send bytes');
    return pending;
  }

  async function pick(pending, mode, name = null, {target = receiver, hold = false} = {}) {
    const count = traffic.binary.length;
    await target.evaluate(([mode,path]) => { Object.assign(window.__disk, {mode,path}); }, [mode,name]);
    await pending.getByTestId('forward-accept').click();
    await target.waitForFunction(() => window.__disk.pending);
    const expected = expectedSuggestions.get(pending);
    assert.equal(await target.evaluate(() => window.__disk.suggestions.at(-1)), expected.name, 'Exact destination suggestion');
    assert.deepEqual(await expected.source.evaluate(() => window.__reads), expected.readsBefore, 'No content read while destination picker is pending');
    await target.locator('[data-testid=forward-offer][data-status=choosing]').waitFor();
    assert.equal(writableReady, false);
    assert.equal(traffic.binary.length, count, 'Picker opened but no file chosen: zero payload requests');
    if (!hold) await target.evaluate(() => window.__disk.continuePicker());
  }
  const disk = () => receiver.evaluate(() => {
    const {opens,aborted,committed,writes,bytes,maxWrite,gestures,blobUrls} = window.__disk;
    return {opens,aborted,committed,writes,bytes,maxWrite,gestures,blobUrls};
  });
  async function assertDisk(file, name, target = receiver) {
    // Independent test-only readback, AFTER the application committed/closed.
    const actual = await target.evaluate(async name => {
      const dir = await navigator.storage.getDirectory();
      const data = await (await dir.getFileHandle(name)).getFile();
      const sha = new Uint8Array(await crypto.subtle.digest('SHA-256', await data.arrayBuffer()));
      return { name: data.name, size: data.size, digest: Array.from(sha, n => n.toString(16).padStart(2,'0')).join('') };
    }, name);
    assert.deepEqual(actual, {name,size:file.size,digest:file.digest}, 'Committed disk bytes match the independent source SHA-256');
  }
  const inStatus = status => receiver.locator('[data-testid=forward-offer][data-status=' + status + ']');
  const outStatus = status => sender.locator('[data-testid=forward-transfer][data-status=' + status + ']');
  const rejected = await offer();
  await confirmLeave(receiver, 'dismiss');
  await rejected.waitFor();
  assert.equal(await receiver.getByTestId('sidesend').getAttribute('data-phase'), 'joined');
  assert.deepEqual(traffic.binary, [], 'Dismissing leave sends no payload');
  await rejected.getByTestId('forward-reject').click();
  await outStatus('declined').waitFor();
  assert.deepEqual(traffic.binary, [], 'Decline sends no payload');
  assert.deepEqual((await disk()).gestures, [], 'Reject never invokes the picker');

  await pick(await offer(), 'cancel', '');
  await outStatus('declined').nth(1).waitFor();
  assert.deepEqual(traffic.binary, [], 'Canceled picker sends zero bytes');
  assert.equal((await disk()).opens, 0);

  const interrupted = await offer();
  const original = await receiver.getByTestId('self').innerText();
  armRecovery();
  await receiver.locator('[data-testid=sidesend][data-phase=reconnecting]').waitFor({timeout:7500});
  const recoveringAt = performance.now();
  try {
    const picker = receiver.getByTestId('forward-files');
    if (await picker.count()) assert.ok(await picker.isDisabled());
    assert.equal(await interrupted.getByTestId('forward-accept').count(), 0);
    assert.deepEqual(traffic.binary, [], 'Interrupted pending offer sends zero payload');
  } finally { unblockRetry(); }
  await receiver.locator('[data-testid=sidesend][data-phase=joined]').waitFor({timeout:12000});
  assert.ok(performance.now() - recoveringAt < 12000);
  assert.ok(retriedBody, 'Real room accepted identical retry');
  assert.equal(await receiver.getByTestId('self').innerText(), original, 'Same admitted member reconnected');
  await inStatus('failed').waitFor();
  await sender.waitForFunction(() =>
    document.querySelectorAll('[data-testid=forward-transfer][data-status=declined],[data-testid=forward-transfer][data-status=failed]').length === 3);
  assert.deepEqual(traffic.binary, [], 'No automatic resend');

  // A failed OS close must not falsely ACK or erase a preexisting file.
  const existing = 'existing-destination.bin';
  const originalBytes = 'Preexisting synthetic destination.';
  await receiver.evaluate(async ([name, value]) => {
    const handle = await (await navigator.storage.getDirectory()).getFileHandle(name,{create:true});
    const w = await handle.createWritable(); await w.write(value); await w.close();
  }, [existing, originalBytes]);
  await pick(await offer(), 'fail-close', existing);
  await inStatus('failed').nth(1).waitFor();
  await sender.getByTestId('forward-transfer').last().and(outStatus('failed').or(outStatus('delivery-unknown'))).waitFor();
  await receiver.waitForFunction(() => window.__disk.aborted === 1);
  await assertDisk({size:Buffer.byteLength(originalBytes), digest:createHash('sha256').update(originalBytes).digest('hex')}, existing);
  assert.equal((await disk()).committed, 0);
  assert.equal(await outStatus('delivered').count(), 0);

  tamperProgress = true;
  const tamperAt = traffic.binary.length;
  await pick(await offer(), 'tampered-ack', existing);
  await sender.getByTestId('forward-transfer').last().and(outStatus('failed')).waitFor();
  await receiver.getByTestId('forward-offer').last().and(inStatus('failed')).waitFor();
  assert.ok(tamperedId, 'Tampered real stored proof at the browser boundary');
  assert.equal(traffic.binary.slice(tamperAt).some(f => f.op === 'push' && f.n > 0), false, 'No file-content push after an invalid write proof');
  assert.equal((await disk()).committed, 0);
  await assertDisk({size:Buffer.byteLength(originalBytes), digest:createHash('sha256').update(originalBytes).digest('hex')}, existing);

  const dest = large.name;
  const before = await disk(), reads = await sender.evaluate(() => window.__reads);
  const frameStart = traffic.binary.length;
  const started = performance.now();
  await pick(await offer(large), 'save');
  await receiver.waitForFunction(() => !!window.__disk.continueWrite);
  // No recipient pull beyond the write that is still pending. Consequently
  // the host and sender can hold only the one unmatched sender request n=2.
  const untilBlocked = performance.now() + 5500;
  while (!traffic.binary.slice(frameStart).some(f => f.op === 'push' && f.n === 2 && f.outcome === 'wait')) {
    assert.ok(performance.now() < untilBlocked, 'Expected a bounded wait from an unmatched sender push');
    await new Promise(done => setTimeout(done,30));
  }
  const rate = (page,state) => page.locator('[data-testid=forward-speed][data-rate-state=' + state + ']');
  await Promise.all([rate(sender,'stalled').waitFor(),rate(receiver,'stalled').waitFor()]);
  assert.match(await sender.getByTestId('forward-progress').innerText(), /已发送 0 B/);
  assert.match(await receiver.getByTestId('forward-progress').innerText(), /已写入 0 B/);
  const stalled = traffic.binary.slice(frameStart);
  assert.equal(stalled.some(f => f.op === 'pull' && f.n > 1), false);
  assert.equal(stalled.some(f => f.op === 'push' && f.n > 2),false);
  const unpaired = stalled.filter(f => f.n === 2 && f.op === 'push');
  assert.ok(unpaired.every(f => f.outcome === 'wait' || f.outcome === null), 'No acceptance before pull');
  const stalledRead = (await sender.evaluate(() => window.__reads.bytes)) - reads.bytes;
  assert.ok(stalledRead <= chunk * 2, 'At most first disk write plus one pending sender frame read');
  const readLead = stalledRead - chunk;
  assert.equal((await disk()).writes - before.writes, 1, 'Only one disk write outstanding');
  await receiver.evaluate(() => window.__disk.continueWrite());
  await Promise.all([rate(sender,'live').waitFor(),rate(receiver,'live').waitFor()]);
  for (const guest of [sender,receiver]) assert.match(await rate(guest,'live').innerText(), /\/s$/);
  if (process.env.SIDESEND_SPEED_SCREENSHOTS) {
    const target = resolve(process.env.SIDESEND_SPEED_SCREENSHOTS);
    console.log('Visible transfer rates:',
      await rate(sender,'live').innerText(), await rate(receiver,'live').innerText());
    await Promise.all([
      outStatus('sending').screenshot({path:join(target,'sender-rate.png')}),
      inStatus('receiving').screenshot({path:join(target,'receiver-rate.png')}),
    ]);
  }
  await inStatus('received').waitFor({timeout:360_000});
  await outStatus('delivered').waitFor();
  const elapsed = Math.round(performance.now() - started);
  assert.ok(await inStatus('received').getByText(dest,{exact:true}).count() >= 1);
  assert.ok((await inStatus('received').innerText()).includes(large.name), 'Show authenticated source name after receiving');
  await assertDisk(large, dest);
  const after = await disk(), afterReads = await sender.evaluate(() => window.__reads);
  const total = Math.ceil(large.size / chunk);
  const expected = Array.from({length:total + 2}, (_,i) => i);
  const frames = traffic.binary.slice(frameStart);
  const pushes = frames.filter(f => f.op === 'push' && f.outcome === 'stored');
  const pulls = frames.filter(f => f.op === 'pull' && f.outcome === 'chunk');
  assert.deepEqual(pushes.map(f => f.n), expected, 'Exactly one header, each chunk once, then SHA-256 trailer');
  assert.deepEqual(pulls.map(f => f.n), expected);
  assert.equal(pushes.at(-1).bytes, 32 + 16, 'Authenticated digest trailer');
  assert.equal(pushes[1].bytes, chunk + 16);
  assert.ok(pushes.every(f => f.bytes > 0 && f.bytes <= chunk + 16));
  assert.ok(pulls.every(f => f.bytes === 0));
  assert.equal(after.bytes - before.bytes, large.size);
  assert.equal(after.writes - before.writes, total);
  assert.equal(after.committed - before.committed, 1);
  assert.equal(after.maxWrite, chunk);
  assert.equal(afterReads.count - reads.count, total, 'One source read per chunk');
  assert.equal(afterReads.bytes - reads.bytes, large.size, 'No pre-hash/second read of file');
  assert.equal(afterReads.max, chunk);
  assert.equal(after.blobUrls, 0, 'No Blob URL materialization');
  assert.equal(traffic.downloads, 0);

  // Lose a subsequent poll before delivery to the host: no double send and
  // the committed file is independent of room lifetime.
  const frameCount = traffic.binary.length;
  armRecovery(true);
  await receiver.locator('[data-testid=sidesend][data-phase=reconnecting]').waitFor({timeout:7500});
  try {
    await inStatus('received').waitFor();
    assert.equal(await receiver.getByTestId('forward-save').count(), 0);
  } finally { unblockRetry(); }
  await receiver.locator('[data-testid=sidesend][data-phase=joined]').waitFor({timeout:12000});
  assert.ok(retriedBody);
  assert.equal(await receiver.getByTestId('self').innerText(), original);
  assert.equal(traffic.binary.length, frameCount, 'Reconnection does not resend disk bytes');

  // No direct-disk picker: the same exported UI must not silently substitute
  // an origin-private temp or Blob download. Sending remains available.
  await receiver.evaluate(() => {
    window.__restoredPicker = window.showSaveFilePicker;
    window.showSaveFilePicker = undefined;
  });
  const unsupported = await offer();
  assert.equal(await unsupported.getByTestId('forward-accept').count(), 0);
  assert.match(await unsupported.innerText(), /无法接收/);
  assert.equal(await receiver.getByTestId('forward-files').count(), 1);
  const declines = await outStatus('declined').count();
  await unsupported.getByTestId('forward-reject').click();
  await outStatus('declined').nth(declines).waitFor();
  assert.equal(traffic.binary.length, frameCount);
  await receiver.evaluate(() => { window.showSaveFilePicker = window.__restoredPicker; });

  // A stale, successful picker result cannot revive an offer canceled by its
  // sender while the OS dialog was open. No writable is opened afterward.
  const staleOpens = (await disk()).opens;
  await pick(await offer(), 'discard-late', 'obsolete-choice.bin', {hold:true});
  await sender.getByTestId('forward-transfer').last().getByTestId('forward-cancel').click();
  await receiver.getByTestId('forward-offer').last().and(inStatus('failed')).waitFor();
  await receiver.evaluate(() => window.__disk.continuePicker());
  await receiver.waitForFunction(() => !window.__disk.pending);
  assert.equal((await disk()).opens, staleOpens);
  assert.equal(traffic.binary.length, frameCount);

  // Two distinct senders, same opaque destination (real OPFS handles compare
  // with isSameEntry). Keep the first OS transaction in close() while an
  // independent peer attempts a second writer for the exact same entry.
  const other = await makeGuest('sender', 1000);
  await other.getByTestId('discover').click();
  await other.getByTestId('self').waitFor();
  const collision = 'same-selected-file.bin';
  const first = await makeFile(tinySize + 1);
  const second = await makeFile(tinySize + 2);
  await pick(await offer(first), 'hold-close', collision);
  await receiver.waitForFunction(() => !!window.__disk.continueClose);
  assert.equal(await receiver.getByTestId('leave').isDisabled(), true, 'Leave disabled during uncancelable OS close');
  const collisionOpens = (await disk()).opens, collisionFrames = traffic.binary.length;
  await pick(await offer(second, other), 'duplicate', collision);
  await other.locator('[data-testid=forward-transfer][data-status=declined]').waitFor();
  await receiver.getByTestId('forward-offer').last().and(inStatus('failed')).waitFor();
  assert.equal((await disk()).opens, collisionOpens, 'No second writable for two aliases of the same entry');
  assert.equal(traffic.binary.length, collisionFrames, 'Conflicting destination declined without payload traffic');
  // All frames were consumed. Remote cancel can no longer promise an undo;
  // the receiver's already verified native transaction may still commit.
  cancelPage = sender;
  await sender.getByTestId('forward-transfer').last().getByTestId('forward-cancel').click();
  await sender.getByTestId('forward-transfer').last().and(outStatus('delivery-unknown')).waitFor();
  const cancelDeadline = performance.now() + timeout;
  while (!cancelSeen) {
    assert.ok(performance.now() < cancelDeadline, 'Host did not receive post-trailer sender cancel');
    await new Promise(done => setTimeout(done, 25));
  }
  cancelPage = null;
  await receiver.evaluate(() => window.__disk.continueClose());
  try { await inStatus('saved-unconfirmed').filter({hasText:collision}).waitFor(); }
  catch (error) {
    console.error('Held-close outcomes:', await receiver.getByTestId('forward-offer').evaluateAll(rows => rows.map(row => [row.dataset.status, row.textContent])), await disk());
    throw error;
  }
  await assertDisk(first, collision);
  assert.equal(traffic.binary.length, collisionFrames);
  await other.getByTestId('leave').click();

  // Exercise an actual lost finish response. The helper consumes the authentic
  // mutation and the sender really gets delivered, but this receiver never
  // sees the encrypted response. A fresh page isolates its terminated session.
  const noAck = await makeGuest('receiver', 850);
  await noAck.getByTestId('discover').click();
  await noAck.getByTestId('self').waitFor();
  const ackPath = 'saved-without-finish-reply.bin';
  const ackFile = await makeFile(tinySize + 3);
  const receiptReady = new Promise(done => { notifyHeld = done; });
  const ackOffer = await offer(ackFile, sender, noAck);
  heldSender = sender;
  await pick(ackOffer, 'lose-ack', ackPath, {target:noAck});
  let holdWatchdog;
  try {
    await Promise.race([receiptReady, new Promise((_, reject) => {
      holdWatchdog = setTimeout(() => reject(Error('Actual sender receipt not intercepted')), timeout);
    })]);
    // Host already processed the real success, but application has not. A
    // simultaneous user cancel must settle unknown, then reconcile the queued
    // positive result on the same row without retransmitting a single frame.
    await sender.getByTestId('forward-transfer').last().getByTestId('forward-cancel').click();
    await sender.getByTestId('forward-transfer').last().and(outStatus('delivery-unknown')).waitFor();
  } finally { clearTimeout(holdWatchdog); heldSender = null; releaseHeld?.(); }
  const framesAfterReceipt = traffic.binary.length;
  await noAck.locator('[data-testid=forward-offer][data-status=saved-unconfirmed]').waitFor();
  await sender.getByTestId('forward-transfer').last().and(outStatus('delivered')).waitFor();
  assert.equal(droppedFinish, 1);
  assert.equal(traffic.binary.length, framesAfterReceipt, 'Receipt reconciliation sends no more file frames');
  await assertDisk(ackFile, ackPath, noAck);
  assert.equal(await noAck.evaluate(async originalName => {
    const dir = await navigator.storage.getDirectory();
    for await (const key of dir.keys()) if (key === originalName) return true;
    return false;
  }, ackFile.name), false, 'Intentional rename does not also write the suggested filename');
  assert.equal(await noAck.getByTestId('forward-save').count(), 0);

  // An unsafe name is not normalized into a new, apparently valid name.
  const unsafeName = 'private-fixture-\u202Einvalid.bin';
  prohibited.push(Buffer.from(unsafeName), Buffer.from(Buffer.from(unsafeName).toString('base64url')));
  const receiverName = await receiver.getByTestId('self').innerText();
  const unsafeInput = sender.getByTestId('forward-peer').filter({
    has: sender.getByRole('heading', {name:receiverName, exact:true}),
  }).getByTestId('forward-files');
  const unsafeFrames = traffic.binary.length;
  const unsafeReads = await sender.evaluate(() => window.__reads);
  const unsafeTransfers = await sender.getByTestId('forward-transfer').count();
  await unsafeInput.setInputFiles({name:unsafeName, mimeType:'application/octet-stream', buffer:Buffer.from(marker)});
  await sender.getByText(/无法安全使用这个文件名/).waitFor();
  assert.equal(await sender.getByTestId('forward-transfer').count(), unsafeTransfers);
  assert.equal(await receiver.getByTestId('forward-accept').count(), 0);
  assert.deepEqual(await sender.evaluate(() => window.__reads), unsafeReads);
  assert.equal(traffic.binary.length, unsafeFrames);

  const protectedFile = await makeFile(tinySize, 'private-fixture-保护脚本.Sh');
  const protectedOffer = await offer(protectedFile, sender, receiver, protectedFile.name + '.download');
  assert.match(await protectedOffer.innerText(), /扩展名可能运行代码.*\.download/);
  const protectedFrames = traffic.binary.length;
  await pick(protectedOffer, 'cancel');
  await sender.getByTestId('forward-transfer').last().and(outStatus('declined')).waitFor();
  assert.equal(traffic.binary.length, protectedFrames, 'Canceling protected picker sends zero bytes');

  // Cut the actual host once all authenticated frames arrived, but before the
  // native destination completes close: save locally, never mark ACK delivered.
  const last = 'saved-after-room-close.bin';
  await pick(await offer(), 'hold-close', last);
  await receiver.waitForFunction(() => !!window.__disk.continueClose);
  assert.equal(await outStatus('delivered').count(), 2, 'No sender receipt before final disk commit');
  assert.equal(await sender.getByTestId('forward-transfer').last().getAttribute('data-status'), 'sending');
  const framesAtClose = traffic.binary.length;
  intentionalClose = true;
  room.close();
  await receiver.locator('[data-testid=sidesend][data-phase=closed]').waitFor({timeout:16000});
  await sender.locator('[data-testid=sidesend][data-phase=closed]').waitFor({timeout:16000});
  const requestsAfterClose = traffic.requests;
  await receiver.evaluate(() => window.__disk.continueClose());
  await inStatus('saved-unconfirmed').filter({hasText:last}).waitFor();
  assert.equal(await inStatus('saved-unconfirmed').getByText(last, {exact:true}).count(), 1);
  assert.equal(await receiver.getByTestId('forward-peer').count(), 0);
  assert.equal(await receiver.getByTestId('forward-files').count(), 0);
  assert.equal(await receiver.getByTestId('forward-accept').count(), 0);
  assert.equal(await receiver.getByTestId('forward-save').count(), 0);
  assert.equal(await sender.getByTestId('forward-transfer').last().getAttribute('data-status'), 'delivery-unknown', 'No positive receipt if host disappeared before commit');
  await assertDisk(tiny, last);
  await assertDisk(large, dest);
  assert.equal(traffic.requests, requestsAfterClose, 'Reading committed files never contacts the closed room');
  assert.equal(traffic.binary.length, framesAtClose, 'No forwarding after permanent room loss');
  assert.deepEqual((await disk()).gestures, Array(9).fill(true));
  assert.equal(traffic.downloads, 0);
  assert.equal(traffic.forbidden, 0, 'No HTTP/WebSocket outside static export or exact loopback endpoints');
  assert.deepEqual(traffic.failure, []);
  console.log('PASS SideSend exported Chromium + real loopback host: picker simulated under trusted click, native OPFS writable; reject/cancel no payload, failed commit retains existing disk contents, no resend; lost ACK preserves verified disk save;',
    smoke ? 'SMOKE (not >64 MiB);' : 'large-file regression;', 'saved basename', dest, 'renamed basename', ackPath, large.size, 'bytes SHA-256', large.digest, 'in', total, 'single-pass chunks;', elapsed, 'ms offer-to-receipt; max write', after.maxWrite,
    'bytes; stalled unmatched ciphertext at most one request /', unpaired[0].bytes, 'cipher bytes; sender read lead beyond first pending disk write', readLead, 'bytes');
} catch (error) {
  if (traffic.failure.length) console.error('Fixture checks:', traffic.failure);
  throw error;
} finally {
  try { await browser?.close(); }
  finally { room.close(); clearTimeout(watchdog); await rm(temp, {recursive:true, force:true}); }
}
