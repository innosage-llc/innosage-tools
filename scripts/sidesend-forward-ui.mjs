/* Exported-browser integration with real local host and no usable RTC.
 * Encrypted protocols, receiver consent, same-room recovery and download run unchanged.
 * HTTP is confined to loopback; no DNS, hosted requests or LNA claims. */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { extname, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createRoom, HOST } from '../extensions/sidesend-lan-host/room.mjs';

const origin = 'https://staging.innosage-tools.pages.dev';
const pageUrl = origin + '/tools/sidesend';
const local = 'http://sidesend.local:48862';
const routes = new Set(['/v1/hello', '/v1/session', '/v1/forward']);
const timeout = 12_000;
const chunk = 96 * 1024;
const hash = data => createHash('sha256').update(data).digest('hex');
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

const fixtureName = 'private-fixture-' + randomBytes(8).toString('hex') + '.bin';
const data = randomBytes(chunk + 4097);
const marker = 'synthetic-unencrypted-marker-' + randomBytes(8).toString('hex');
data.write(marker, 99);
const prohibited = [marker, fixtureName, hash(data)].map(value => Buffer.from(value));
const traffic = { binary: [], requests: 0, forbidden: 0, failure: [] };
let accepted = false;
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
  forward: true, hostOnly: true, sameSubnet: ip => ip === '127.0.0.1', life: 60_000,
});
let browser;
let port;
let intentionalClose = false;
const watchdog = setTimeout(() => {
  process.stderr.write('SideSend loopback fixture exceeded 55 seconds\n');
  room.close();
  process.exit(1);
}, 55_000).unref();

async function makeGuest(role, width) {
  const context = await browser.newContext({
    acceptDownloads: true, serviceWorkers: 'block', viewport: {width, height: 840},
  });
  await context.addInitScript(installHostOnlyFixture);
  const page = await context.newPage();
  page.setDefaultTimeout(timeout);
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
        let frame;
        if (method === 'POST' && pathname === '/v1/forward') {
          frame = JSON.parse(body.toString());
          traffic.binary.push({ role, op: frame.op, n: frame.n, bytes: frame.data.length,
            accepted, outcome: null });
          assert.equal(accepted, true, 'No forward requests before receiver clicks accept');
          assert.equal(frame.op, role === 'sender' ? 'push' : 'pull');
          assert.ok(Number.isSafeInteger(frame.n) && frame.n >= 0);
        }
        traffic.requests++;
        const sample = frame ? traffic.binary.at(-1) : null;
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
        assert.equal(response.statusCode, 200, 'Real local host accepted fixture request');
        inspectWire(bytes);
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
        if (sample) sample.outcome = JSON.parse(bytes.toString()).t;
        const relevant = ['access-control-allow-origin', 'access-control-allow-methods', 'access-control-allow-headers',
          'cache-control', 'content-type', 'vary'];
        const trusted = Object.fromEntries(relevant.filter(k => typeof response.headers[k] === 'string').map(k => [k, response.headers[k]]));
        return await route.fulfill({ status: response.statusCode, headers: trusted, body: bytes });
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
  assert.match(notice.text, /离开将中止传输并清除临时文件/);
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

  async function offer() {
    await sender.getByTestId('forward-files').waitFor({state:'attached'});
    assert.equal(await receiver.getByTestId('forward-offer').filter({ has: receiver.getByTestId('forward-accept') }).count(), 0);
    assert.deepEqual(traffic.binary, [], 'Showing a file picker is not a payload request');
    await sender.getByTestId('forward-files').setInputFiles({ name: fixtureName, mimeType:'application/octet-stream', buffer: data });
    const pending = receiver.locator('[data-testid=forward-offer][data-status=offered]');
    await pending.waitFor();
    assert.match(await pending.innerText(), /设备 [A-Z0-9]{6} 发来一个文件 · 100\.0 KiB/);
    assert.ok(!(await receiver.locator('body').innerText()).includes(fixtureName));
    assert.equal(await receiver.getByTestId('forward-save').count(), 0);
    assert.deepEqual(traffic.binary, [], 'Offer alone cannot send bytes');
    return pending;
  }

  const rejected = await offer();
  await confirmLeave(receiver, 'dismiss');
  await rejected.waitFor();
  assert.equal(await receiver.getByTestId('sidesend').getAttribute('data-phase'), 'joined');
  assert.deepEqual(traffic.binary, [], 'Dismissing the leave warning preserves the offer without sending bytes');
  await rejected.getByTestId('forward-reject').click();
  await sender.locator('[data-testid=forward-transfer][data-status=declined]').waitFor();
  assert.deepEqual(traffic.binary, [], 'Rejected offer cannot send any payload');
  assert.equal(await receiver.getByTestId('forward-save').count(), 0);

  const interrupted = await offer();
  const original = await receiver.getByTestId('self').innerText();
  armRecovery();
  await receiver.locator('[data-testid=sidesend][data-phase=reconnecting]').waitFor({timeout:7500});
  const recoveringAt = performance.now();
  try {
    const picker = receiver.getByTestId('forward-files');
    if (await picker.count()) assert.ok(await picker.isDisabled());
    assert.equal(await interrupted.getByTestId('forward-accept').count(), 0);
    assert.deepEqual(traffic.binary, [], 'An interrupted pending offer sends zero payload');
    assert.equal(await receiver.getByTestId('forward-save').count(), 0);
  } finally { unblockRetry(); }
  await receiver.locator('[data-testid=sidesend][data-phase=joined]').waitFor({timeout:12000});
  assert.ok(performance.now() - recoveringAt < 12000);
  assert.ok(retriedBody, 'The real room accepted the byte-identical retry');
  assert.equal(await receiver.getByTestId('self').innerText(), original, 'Same admitted member reconnected');
  await receiver.locator('[data-testid=forward-offer][data-status=failed]').waitFor();
  await sender.waitForFunction(() =>
    document.querySelectorAll('[data-testid=forward-transfer][data-status=declined],[data-testid=forward-transfer][data-status=failed]').length === 2);
  assert.deepEqual(traffic.binary, [], 'Recovery does not automatically resend');
  const incoming = await offer();
  const accept = incoming.getByTestId('forward-accept');
  await accept.waitFor({state:'visible'});
  // Bridge permits byte requests only after the actual trusted UI click
  // dispatches in Chromium; marking acceptance from the test is not a room grant.
  await receiver.exposeBinding('__forwardAccepted', ({ frame }) => {
    assert.equal(frame, receiver.mainFrame());
    accepted = true;
  });
  await accept.evaluate(button => button.addEventListener('click', event => {
    if (event.isTrusted) void window.__forwardAccepted();
  }, { once:true, capture:true }));
  await accept.click();

  const save = receiver.getByTestId('forward-save');
  await save.waitFor({timeout: 18_000});
  const received = receiver.locator('[data-testid=forward-offer][data-status=received]');
  assert.equal(await received.getByText(fixtureName,{exact:true}).count(), 1);
  assert.match(await save.getAttribute('href'), /^blob:https:\/\/staging\.innosage-tools\.pages\.dev\//);
  const [download] = await Promise.all([receiver.waitForEvent('download', {timeout}),save.click()]);
  assert.equal(download.suggestedFilename(), fixtureName);
  assert.equal(hash(await readFile(await download.path())), hash(data), 'Verified download of all synthetic bytes');
  await sender.locator('[data-testid=forward-transfer][data-status=delivered]').waitFor();
  const pushes = traffic.binary.filter(f => f.op==='push' && f.outcome==='stored');
  const pulls = traffic.binary.filter(f => f.op==='pull' && f.outcome==='chunk');
  assert.deepEqual(pushes.map(f => f.n), [0,1,2], 'Encrypted metadata and two payload chunks');
  assert.deepEqual(pulls.map(f => f.n), [0,1,2]);
  assert.ok(pushes.every(f => f.bytes > 0));
  assert.ok(pulls.every(f => f.bytes === 0));
  assert.equal(traffic.forbidden, 0, 'No HTTP/WebSocket outside static export or exact LAN endpoints');
  assert.deepEqual(traffic.failure, [], 'Loopback HTTP and Chromium feedback without errors');

  // Lose a second authenticated room poll before the host sees it. Reconnection
  // must not duplicate data or throw away a previously verified download.
  const frameCount = traffic.binary.length;
  armRecovery(true);
  await receiver.locator('[data-testid=sidesend][data-phase=reconnecting]').waitFor({timeout:7500});
  try {
    assert.equal(await receiver.getByTestId('forward-save').count(), 1);
    assert.match(await save.getAttribute('href'), /^blob:https:/);
  } finally { unblockRetry(); }
  await receiver.locator('[data-testid=sidesend][data-phase=joined]').waitFor({timeout:12000});
  assert.ok(retriedBody);
  assert.equal(await receiver.getByTestId('self').innerText(), original);
  const [retained] = await Promise.all([receiver.waitForEvent('download',{timeout}),save.click()]);
  assert.equal(hash(await readFile(await retained.path())), hash(data));
  assert.equal(traffic.binary.length, frameCount, 'Reconnecting and saving locally do not resend file frames');
  assert.deepEqual(traffic.failure, []);
  // Terminate the actual loopback helper. Allow bounded refused polls while
  // the UI recovers, but Save must then work entirely in the browser.
  intentionalClose = true;
  room.close();
  await receiver.locator('[data-testid=sidesend][data-phase=closed]').waitFor({timeout:14000});
  assert.equal(await receiver.getByTestId('forward-peer').count(), 0);
  assert.equal(await receiver.getByTestId('forward-files').count(), 0);
  assert.equal(await receiver.getByTestId('forward-accept').count(), 0);
  await sender.locator('[data-testid=sidesend][data-phase=closed]').waitFor({timeout:14000});
  const requestsAfterClose = traffic.requests;
  const [afterClose] = await Promise.all([receiver.waitForEvent('download',{timeout}),save.click()]);
  assert.equal(afterClose.suggestedFilename(), fixtureName);
  assert.equal(hash(await readFile(await afterClose.path())), hash(data));
  await receiver.getByTestId('forward-dismiss').click();
  await save.waitFor({state:'detached'});
  assert.equal(traffic.requests, requestsAfterClose, 'Saving and dismissing after permanent room loss must not contact the host');
  assert.equal(traffic.binary.length, frameCount, 'No host forwarding after permanent room loss');
  assert.deepEqual(traffic.failure, []);
  console.log('PASS SideSend exported Chromium + real loopback host: host-only with no RTC, exact same-room poll retry, verified Save after host closed, no interrupted/rejected/pre-accept payload,', data.length, 'verified bytes (SHA-256 match), no external route');
} catch (error) {
  if (traffic.failure.length) console.error('Fixture checks:', traffic.failure);
  throw error;
} finally {
  try { await browser?.close(); }
  finally { room.close(); clearTimeout(watchdog); }
}
