// node scripts/sidesend.e2e.mjs <full SideSend URL>
// SIDESEND_LOCAL=1 redirects only discovery to the local Worker adapter.
// SIDESEND_TEST_ICE=1 is an optional headless, synthetic-device diagnostic.
// SIDESEND_DIAG=unreachable|no-match|rejected-route exercises local fixtures only.
// Never request microphone/camera access and never print SDP, IPs or messages.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chromium } from "playwright";
import WebSocket from "ws";

const hostOrigin = "chrome-extension://ndkhhlnhjffloipdggeflbemeeibamem";
const discovery = "wss://innosage-sidesend-staging.innosage-draft.workers.dev/v1/";
const local = process.env.SIDESEND_LOCAL === "1";
const diagnostic = process.env.SIDESEND_TEST_ICE === "1";
const scenario = process.env.SIDESEND_DIAG ?? "";
if (scenario && (!local || !["unreachable", "no-match", "rejected-route"].includes(scenario))) {
  throw new Error("Diagnostics must run against a local fixture");
}
const packaged = JSON.parse(await readFile("extensions/sidesend-host/manifest.json", "utf8")).version;
const zip = "sidesend-host-" + packaged + ".zip";
const mode = (local ? "local" : "staging") + (diagnostic ? "-synthetic" : "-default");
const browser = { channel: "chromium", headless: true, args: diagnostic
  ? ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] : [] };
const bridges = new Set();
const evidence = { binaryOnSignaling: 0, namesOnSignaling: 0, uploads: 0, pageErrors: 0, bridgeErrors: 0 };
const frames = { types: {}, totalBytes: 0, largestBytes: 0 };
const pages = [];
let step = "validate URL";
let guests;
let hostContext;
let scratch;
const hash = buffer => createHash("sha256").update(buffer).digest("hex");
const control = (page, id) => page.getByTestId(id);
const phase = (page, name) => page.locator('[data-testid="sidesend"][data-phase="' + name + '"]').waitFor();
const row = (page, name, status) => page.locator('[data-testid="transfer"][data-status="' + status + '"]').filter({ hasText: name });
const counters = page => page.evaluate(() => window.__ss.counts);
const proof = (value, label) => { if (!value) throw new Error("check:" + label); };

async function shot(page, label) {
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
  proof(fits, "horizontal-overflow-" + label);
  if (process.env.SIDESEND_SCREENSHOTS !== "1") return;
  await mkdir(".private/sidesend-e2e", { recursive: true });
  await page.screenshot({ fullPage: true, path: ".private/sidesend-e2e/" + mode + "-" + label + ".png" });
}

function signal(payload) {
  if (typeof payload !== "string") evidence.binaryOnSignaling++;
  else {
    if (payload.includes("ss-e2e-")) evidence.namesOnSignaling++;
    const kind = JSON.parse(payload).t;
    proof(["ready", "guest", "ping", "pong", "offer", "answer", "kick", "left"].includes(kind), "frame-type");
    frames.types[kind] = (frames.types[kind] ?? 0) + 1;
    frames.totalBytes += Buffer.byteLength(payload);
    frames.largestBytes = Math.max(frames.largestBytes, Buffer.byteLength(payload));
  }
}

async function instrument(context, role) {
  context.setDefaultTimeout(25_000);
  if (local) {
    await context.routeWebSocket(discovery + "*", route => {
      if (route.url() !== discovery + role) return route.close({ code: 4000 });
      if (scenario === "unreachable" && role === "guest") return route.close({ code: 4000 });
      const origin = role === "host" ? hostOrigin : "https://staging.innosage-tools.pages.dev";
      const upstream = new WebSocket("ws://127.0.0.1:8799/v1/" + role, { origin, handshakeTimeout: 5000 });
      bridges.add(upstream);
      const waiting = [];
      route.onMessage(data => {
        signal(data);
        if (upstream.readyState === WebSocket.OPEN) upstream.send(data);
        else if (upstream.readyState === WebSocket.CONNECTING) waiting.push(data);
      });
      upstream.on("open", () => { for (const data of waiting) upstream.send(data); });
      upstream.on("message", (data, binary) => {
        const payload = binary ? data : data.toString();
        signal(payload);
        route.send(payload);
      });
      route.onClose(() => upstream.close());
      upstream.on("error", () => { evidence.bridgeErrors++; });
      upstream.on("close", code => {
        bridges.delete(upstream);
        void route.close({ code: code >= 3000 && code < 5000 ? code : 1000 }).catch(() => {});
      });
    });
  }
  await context.addInitScript(({ isGuest, rejected }) => {
    const counts = { offers: 0, binary: 0, bytes: 0, checksums: 0, unapproved: 0, iceServers: 0, hostFileFrames: 0 };
    const connections = [];
    window.__ss = { counts, connections };
    const Native = window.RTCPeerConnection;
    const watch = channel => {
      if (!isGuest) channel.addEventListener("message", event => {
        if (typeof event.data !== "string" || event.data.includes("ss-e2e-")) counts.hostFileFrames++;
      });
    };
    window.RTCPeerConnection = class extends Native {
      constructor(...args) {
        super(...args);
        connections.push(this);
        counts.iceServers += this.getConfiguration().iceServers.length;
        this.addEventListener("datachannel", event => watch(event.channel));
      }
      async getStats(...args) {
        const stats = await super.getStats(...args);
        if (isGuest && rejected) return new Map([...stats].map(([key, value]) => [key,
          value.type === "local-candidate" ? { ...value, networkType: "vpn" } : value]));
        return stats;
      }
      createDataChannel(...args) {
        const channel = super.createDataChannel(...args);
        watch(channel);
        return channel;
      }
    };
    const nativeSend = RTCDataChannel.prototype.send;
    const approved = new WeakMap();
    RTCDataChannel.prototype.send = function (data) {
      if (!approved.has(this)) {
        const grants = new Set();
        approved.set(this, grants);
        this.addEventListener("message", event => {
          if (typeof event.data !== "string") return;
          let answer;
          try { answer = JSON.parse(event.data); } catch { return; }
          if (answer?.type === "file-answer" && answer.accepted === true) grants.add(answer.id);
          if (answer?.type === "cancel") grants.delete(answer.id);
        }, true);
      }
      if (typeof data === "string") {
        let frame;
        try { frame = JSON.parse(data); } catch { /* Non-file control. */ }
        if (frame?.type === "offer") {
          counts.offers++;
          if (Object.keys(frame).sort().join(",") !== "id,size,type") counts.unapproved++;
        }
        if (frame?.type === "file-end") {
          if (!approved.get(this).has(frame.id) || !frame.name || !/^[a-f0-9]{64}$/.test(frame.digest)) counts.unapproved++;
          counts.checksums++;
          approved.get(this).delete(frame.id);
        }
        if (!isGuest && data.includes("ss-e2e-")) counts.hostFileFrames++;
      } else {
        counts.binary++;
        counts.bytes += data.byteLength - 36;
        const bytes = ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
        const id = new TextDecoder().decode(bytes.subarray(0, 36));
        if (!approved.get(this).has(id)) counts.unapproved++;
      }
      return nativeSend.call(this, data);
    };
  }, { isGuest: role === "guest", rejected: scenario === "rejected-route" });
}

async function openPage(context, url) {
  const page = await context.newPage();
  pages.push(page);
  page.on("pageerror", () => { evidence.pageErrors++; });
  page.on("dialog", dialog => dialog.type() === "confirm" ? dialog.accept() : dialog.dismiss());
  page.on("request", request => {
    if (!["GET", "HEAD"].includes(request.method()) || request.url().includes("ss-e2e-")) evidence.uploads++;
  });
  if (!local) page.on("websocket", ws => {
    ws.on("framesent", ({ payload }) => signal(payload));
    ws.on("framereceived", ({ payload }) => signal(payload));
  });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  return page;
}

async function install(guest, origin) {
  const [archive] = await Promise.all([
    guest.waitForEvent("download"), control(guest, "host-download").click(),
  ]);
  proof(archive.url() === origin + "/tools/" + zip, "unexpected-archive-url");
  const path = await archive.path();
  const reviewed = hash(await readFile("public/" + zip));
  proof(hash(await readFile(path)) === reviewed, "archive-digest-mismatch");
  const names = execFileSync("unzip", ["-Z1", path], { encoding: "utf8" }).trim().split("\n");
  proof(names.every(name => /^[\w./-]+$/.test(name) && !name.startsWith("/") && !name.split("/").includes("..")), "unsafe-archive-path");
  const manifests = names.filter(name => /(^|\/)manifest\.json$/.test(name));
  assert.equal(manifests.length, 1);
  const root = join(scratch, "extension");
  execFileSync("unzip", ["-q", path, "-d", root]);
  const extension = join(root, dirname(manifests[0]));
  const manifest = JSON.parse(await readFile(join(extension, "manifest.json"), "utf8"));
  proof(manifest.version === packaged && manifest.manifest_version === 3, "wrong-manifest");
  console.log("ZIP v" + packaged + " SHA256", hash(await readFile(path)));
  hostContext = await chromium.launchPersistentContext(join(scratch, "profile"), {
    ...browser, args: [...browser.args, "--disable-extensions-except=" + extension, "--load-extension=" + extension],
  });
  await instrument(hostContext, "host");
  return openPage(hostContext, hostOrigin + "/host.html");
}


async function legacyDiscover(guest) {
  const fallback = control(guest, 'extension-fallback');
  if (await fallback.getAttribute('open') === null) await fallback.locator('summary').click();
  await control(guest, 'discover-extension').click();
}

async function admission(host, guest, allow) {
  step = "nearby discovery";
  await legacyDiscover(guest);
  await phase(guest, "found");
  const name = await control(guest, "self").innerText();
  proof(/^设备 [0-9A-F]{6}$/.test(name), "missing-guest-alias");
  step = allow ? "allow visitor" : "deny visitor";
  await control(guest, "join").click();
  await phase(guest, "pending");
  proof(await control(guest, "peer").count() === 0, "early-access");
  const button = control(host, allow ? "allow" : "deny");
  await button.waitFor();
  proof((await host.locator("body").innerText()).includes(name), "wrong-host-request");
  await button.click();
  await phase(guest, allow ? "joined" : "closed");
  if (!allow) proof(await control(guest, "files").count() === 0, "denied-file-access");
  return name;
}

async function accept(sender, receiver, fixture, ordinal) {
  step = "accept transfer " + ordinal;
  const { name, bytes, fill } = fixture;
  const incoming = row(receiver, "1 个文件", "offered");
  await incoming.waitFor();
  assert.equal(await receiver.getByText(name, { exact: true }).count(), 0);
  assert.equal((await counters(sender)).offers, ordinal);
  assert.equal((await counters(sender)).unapproved, 0);
  await control(incoming, "accept").click();
  const complete = row(receiver, name, "received");
  await Promise.all([row(sender, name, "received").waitFor(), complete.waitFor()]);
  step = "verify download " + ordinal;
  const [download] = await Promise.all([
    receiver.waitForEvent("download"), control(complete, "download").click(),
  ]);
  assert.equal(download.suggestedFilename(), name);
  const content = await readFile(await download.path());
  assert.equal(content.length, bytes);
  const digest = hash(content);
  assert.equal(digest, hash(Buffer.alloc(bytes, fill)));
  console.log("PASS", name, content.length, "bytes, SHA256", digest);
}

async function run() {
  const url = new URL(process.argv[2]);
  const permitted = local
    ? /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/
    : /^https:\/\/(?:staging\.innosage-tools\.pages\.dev|tools-staging\.innosage\.co)$/;
  proof(permitted.test(url.origin) && !url.username && !url.password && /^\/tools\/sidesend(?:\/|\.html)?$/.test(url.pathname), "test-target");
  console.log("SideSend", mode);
  scratch = await mkdtemp(join(tmpdir(), "sidesend-e2e-"));
  step = "open two isolated guests";
  guests = await chromium.launch(browser);
  async function guest(width, height) {
    const context = await guests.newContext({ viewport: { width, height }, acceptDownloads: true });
    await instrument(context, "guest");
    const page = await openPage(context, url.href);
    await phase(page, "idle");
    assert.equal(await page.evaluate(() => window.__ss.connections.length), 0);
    return page;
  }
  const a = await guest(1280, 900);
  const b = await guest(390, 844);
  for (const p of [a,b]) await control(p, "extension-fallback").locator("summary").click();
  await shot(a, "desktop-start");
  await shot(b, "mobile-start");
  step = "download, unpack and open MV3 host";
  const host = await install(a, url.origin);
  step = "create room";
  await control(host, "create").click();
  await control(host, "close").waitFor();
  if (scenario) {
    step = "diagnose " + scenario;
    await legacyDiscover(a);
    if (scenario === "no-match") {
      await a.locator('[data-stage="waiting"]').waitFor();
      assert.match(await control(a, "discovery-family").innerText(), /IPv6/);
      a.setDefaultTimeout(70_000);
    }
    await phase(a, "closed");
    const code = scenario === "unreachable" ? "D1" : scenario === "no-match" ? "D2" : "D5";
    assert.match(await control(a, "sidesend-notice").innerText(), new RegExp("\\b" + code + "\\b"));
    assert.equal(await control(a, "room").count(), 0);
    assert.equal(await control(a, "join").count(), 0);
    assert.equal(await control(a, "peer").count(), 0);
    await host.locator("summary").click();
    assert.match(await control(host, "host-diagnostic").innerText(), /IPv4/);
    await host.waitForFunction(failed => Number(document.querySelector('[data-testid="host-diagnostic"]').dataset.failed) === failed,
      scenario === "rejected-route" ? 1 : 0);
    assert.equal(await control(host, "host-diagnostic").getAttribute("data-matched"), scenario === "rejected-route" ? "1" : "0");
    await shot(a, scenario);
    await shot(host, scenario + "-host");
    await control(host, "close").click();
    for (const value of Object.values(evidence)) assert.equal(value, 0);
    console.log("PASS diagnostic", code, "room identity, membership and file data withheld");
    return;
  }
  await admission(host, a, false);
  console.log("PASS denied admission and no file controls");
  const first = await admission(host, a, true);
  assert.equal(await control(a, "peer").count(), 0, "Host is not a target");
  const second = await admission(host, b, true);
  step = "mutual direct visibility";
  await Promise.all([control(a, "peer").waitFor(), control(b, "peer").waitFor()]);
  proof((await control(a, "peer").innerText()).includes(second) &&
    (await control(b, "peer").innerText()).includes(first), "peer-name-mismatch");
  proof(await control(a, "room").innerText() === await control(b, "room").innerText(), "room-mismatch");
  for (const page of [a, b]) {
    const direct = await page.evaluate(async () => {
      const live = window.__ss.connections.filter(pc => pc.connectionState === "connected");
      if (live.length !== 2) return false;
      for (const pc of live) {
        const stats = await pc.getStats();
        const transport = [...stats.values()].find(s => s.type === "transport" && s.selectedCandidatePairId);
        const pair = stats.get(transport?.selectedCandidatePairId);
        if (pair?.state !== "succeeded") return false;
        for (const id of [pair.localCandidateId, pair.remoteCandidateId]) {
          const candidate = stats.get(id);
          if (candidate?.candidateType !== "host" || candidate.protocol !== "udp") return false;
        }
      }
      return true;
    });
    proof(direct, "not-direct-udp");
  }
  console.log("PASS guests see each other, two direct host/UDP routes per guest");

  step = "multi-file drag";
  const fixtures = [
    { name: "ss-e2e-reject.bin", bytes: 1234, fill: 7 },
    { name: "ss-e2e-first.bin", bytes: 768 * 1024 + 29, fill: 21 },
    { name: "ss-e2e-second.bin", bytes: 64 * 1024 + 3, fill: 89 },
  ];
  await control(a, "dropzone").evaluate((zone, data) => {
    const transfer = new DataTransfer();
    for (const file of data) transfer.items.add(new File([new Uint8Array(file.bytes).fill(file.fill)], file.name));
    for (const type of ["dragover", "drop"]) {
      zone.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }));
    }
  }, fixtures);
  step = "reject without bytes";
  const reject = row(b, "1 个文件", "offered");
  await reject.waitFor();
  await shot(a, "queued");
  await shot(b, "mobile-offer");
  assert.equal((await counters(a)).offers, 1);
  assert.equal((await counters(a)).binary, 0);
  await control(reject, "reject").click();
  await row(a, fixtures[0].name, "declined").waitFor();
  await row(b, "1 个文件", "offered").waitFor();
  assert.equal(await b.getByText(fixtures[0].name, { exact: true }).count(), 0);
  assert.equal((await counters(a)).binary, 0);
  assert.equal(await control(b, "download").count(), 0);
  console.log("PASS rejected transfer: no download, no binary data");
  await accept(a, b, fixtures[1], 2);
  await accept(a, b, fixtures[2], 3);

  step = "reverse file chooser";
  const reverse = { name: "ss-e2e-reverse.bin", bytes: 32771, fill: 193 };
  const [chooser] = await Promise.all([b.waitForEvent("filechooser"), control(b, "dropzone").click()]);
  proof(chooser.isMultiple(), "single-file-chooser");
  await chooser.setFiles({ name: reverse.name, mimeType: "application/octet-stream", buffer: Buffer.alloc(reverse.bytes, reverse.fill) });
  await accept(b, a, reverse, 1);
  await shot(b, "mobile-received");
  step = "64 MiB cap";
  await control(b, "files").evaluate(input => {
    const files = new DataTransfer();
    files.items.add(new File([new Uint8Array(64 * 1024 * 1024 + 1)], "ss-e2e-too-large.bin"));
    input.files = files.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await b.getByRole("alert").filter({ hasText: "64 MiB" }).waitFor();
  assert.equal((await counters(b)).offers, 1);
  for (const page of [a, b, host]) {
    const stats = await counters(page);
    assert.equal(stats.unapproved, 0);
    assert.equal(stats.iceServers, 0);
    assert.equal(stats.hostFileFrames, 0);
    if (page === host) assert.equal(stats.binary + stats.offers, 0);
    else proof(stats.binary > 0, "missing-binary-evidence");
  }
  for (const [page, expectedBytes, expectedHashes] of [[a, 852000, 2], [b, 32771, 1]]) {
    const stats = await counters(page);
    assert.equal(stats.bytes, expectedBytes);
    assert.equal(stats.checksums, expectedHashes);
    const routes = await page.evaluate(async () => {
      const live = window.__ss.connections.filter(pc => pc.connectionState === "connected");
      return Promise.all(live.map(async pc => {
        const stats = await pc.getStats();
        const transport = [...stats.values()].find(s => s.type === "transport" && s.selectedCandidatePairId);
        const pair = stats.get(transport?.selectedCandidatePairId);
        const local = stats.get(pair.localCandidateId);
        const remote = stats.get(pair.remoteCandidateId);
        const dc = [...stats.values()].find(s => s.type === "data-channel");
        return [local.candidateType, remote.candidateType, local.protocol, dc?.bytesSent, dc?.bytesReceived];
      }));
    });
    console.log("direct data bytes", stats.bytes, "route: local, remote, protocol, sent, received", routes);
  }
  step = "close room";
  await control(host, "close").click();
  for (const page of [a, b]) {
    await phase(page, "closed");
    assert.equal(await control(page, "files").count(), 0);
    assert.equal(await control(page, "download").count(), 0);
    await page.waitForFunction(() => window.__ss.connections.every(pc => pc.connectionState === "closed"));
  }
  step = "missed heartbeat / throttle";
  await control(host, "create").click();
  await control(host, "close").waitFor();
  await admission(host, a, true);
  await a.evaluate(() => {
    const now = Date.now;
    Date.now = () => now() + 80_000;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await phase(a, "closed");
  await control(host, "close").click();
  console.log("PASS heartbeat expiry on foreground; signaling", frames);
  for (const value of Object.values(evidence)) assert.equal(value, 0);
  console.log("PASS direct consent, size cap, no observed signaling file leaks or HTTP uploads, host closure", mode);
}

try {
  await run();
} catch (error) {
  // Deliberately withhold full browser errors, WebSocket frames and ICE stats.
  const kind = error.message?.match(/^check:[\w-]+$/)?.[0] ?? error.name;
  console.error("FAIL", mode, step, kind, evidence);
  for (const page of pages) {
    const summary = await page.evaluate(() => ({
      phase: document.querySelector("[data-phase]")?.dataset.phase ?? "host",
      links: window.__ss?.connections.map(pc => [pc.iceGatheringState, pc.iceConnectionState, pc.connectionState]),
      counts: window.__ss?.counts,
    })).catch(() => null);
    console.error(summary);
  }
  process.exitCode = 1;
} finally {
  await hostContext?.close().catch(() => {});
  await guests?.close().catch(() => {});
  for (const socket of bridges) socket.terminate();
  if (scratch) await rm(scratch, { recursive: true, force: true });
}
