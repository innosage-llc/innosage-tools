import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { authorize, deadline, expiry, networkKey, reviewCutoff } from "./protocol.mjs";

const HOST = "chrome-extension://ndkhhlnhjffloipdggeflbemeeibamem";
const GUEST = "https://staging.innosage-tools.pages.dev";
const PREVIEW = "https://deadbeef.innosage-tools.pages.dev";
const BASE = "https://discovery.test/v1/";
const OFFER = [
  "v=0", "o=- 1234567 2 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=group:BUNDLE 0",
  "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "c=IN IP4 0.0.0.0",
  "a=candidate:1284891048 1 udp 2113937151 bf8ad4ff-969b-4d61-8729-d6f5cbf49c8b.local 51523 typ host generation 0 network-cost 999",
  "a=ice-ufrag:ABCD", "a=ice-pwd:abcdefghijklmnopqrstuvwx",
  "a=fingerprint:sha-256 " + "AB:".repeat(31) + "AA",
  "a=setup:actpass", "a=mid:0", "a=sctp-port:5000", "a=max-message-size:262144", "",
].join("\r\n");
const ANSWER = OFFER.replace("actpass", "active");
const config = JSON.parse(readFileSync(new URL("./wrangler.jsonc", import.meta.url), "utf8"));

function runtime(shortTimeouts = false, start = String(Date.now() - 1000)) {
  const modulesRoot = fileURLToPath(new URL("../../", import.meta.url));
  const modules = [config.main, "protocol.mjs", "../../lib/sidesend-sdp.mjs"].map(file => {
    const path = fileURLToPath(new URL(file, import.meta.url));
    let contents = readFileSync(path, "utf8");
    if (shortTimeouts && file === "protocol.mjs") {
      // Exercise actual workerd alarms, with durations changed only in this test isolate.
      contents = contents.replaceAll("30 * 60_000", "1300")
        .replaceAll("60_000", "300").replaceAll("100_000", "650");
    }
    return { type: "ESModule", path, contents };
  });
  const [{ name, class_name: className }] = config.durable_objects.bindings;
  return new Miniflare(convertV4MiniflareOptions({
    bindings: { REVIEW_START: start }, modules, modulesRoot, compatibilityDate: config.compatibility_date, cf: false,
    durableObjects: { [name]: { className, useSQLite: true } },
  }));
}

test("review window closes existing rooms and refuses new upgrades after one day", async () => {
  const start = 1_797_000_000_000;
  assert.equal(reviewCutoff(undefined, start), 0);
  assert.equal(reviewCutoff(String(start), start - 1), 0);
  assert.equal(reviewCutoff(String(start), start), start + 86_400_000);
  assert.equal(reviewCutoff(String(start), start + 86_400_000), 0);
  const last = start + 86_400_000 - 100;
  const peer = { session: "room", start: last, last, reviewUntil: last + 100 };
  assert.equal(deadline(peer), last + 100);
  assert.equal(expiry(peer, last + 100)[0], 4004);
  const expired = runtime(false, String(Date.now() - 86_401_000));
  try { assert.equal((await request("host", "203.0.113.13", HOST, expired)).status, 410); }
  finally { await expired.dispose(); }
});

const mf = runtime();
after(() => mf.dispose());

function request(role, ip, origin = role === "host" ? HOST : GUEST, instance = mf) {
  return instance.dispatchFetch(BASE + role, {
    headers: { Origin: origin, Upgrade: "websocket", "CF-Connecting-IP": ip },
  });
}

async function connect(role, ip, origin, instance) {
  const res = await request(role, ip, origin, instance);
  assert.equal(res.status, 101);
  const ws = res.webSocket;
  const queue = [];
  let notify;
  function push(value) {
    queue.push(value);
    notify?.();
  }
  async function next() {
    if (!queue.length) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Missing event for " + role)), 3500);
        notify = () => { clearTimeout(timer); notify = null; resolve(); };
      });
    }
    return queue.shift();
  }
  ws.addEventListener("message", event => push(JSON.parse(event.data)));
  ws.addEventListener("close", event => push({ close: event.code }));
  ws.accept();
  const ready = await next();
  const family = ip.includes(":") ? "IPv6" : "IPv4";
  if (role === "guest") {
    assert.match(ready.id, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
    assert.deepEqual(ready, { t: "ready", id: ready.id, family });
  } else {
    assert.ok(ready.until > Date.now() && ready.until <= Date.now() + 1_800_000);
    assert.deepEqual(ready, { t: "ready", until: ready.until, family });
  }
  // Start the heartbeat right away so workerd can finish the close handshake.
  ws.send(JSON.stringify({ t: "ping" }));
  const pending = [];
  let reply = await next();
  while (role === "host" && reply.t === "guest") {
    pending.push(reply);
    reply = await next();
  }
  assert.deepEqual(reply, { t: "pong" });
  queue.unshift(...pending);
  return {
    ws, id: ready.id, next, until: ready.until,
    send: msg => ws.send(JSON.stringify(msg)),
    expect: async msg => assert.deepEqual(await next(), msg),
    close: () => ws.close(1000),
  };
}

test("staging-only SQLite namespace; no Worker log collection or preview URLs", () => {
  assert.equal(config.name, "innosage-sidesend-staging");
  assert.equal(config.workers_dev, true);
  assert.equal(config.preview_urls, false);
  assert.equal(config.observability.enabled, false);
  assert.deepEqual(config.migrations[0].new_sqlite_classes, ["DiscoveryRoom"]);
});

test("IPv4 exact, IPv6 normalized /64, no cross-zone, malformed or fallback identity", () => {
  assert.equal(networkKey("203.0.113.1"), "v4:203.0.113.1");
  assert.equal(networkKey("2001:0DB8:1::1"), networkKey("2001:db8:1:0:0:1:2:3"));
  assert.notEqual(networkKey("2001:db8:1::1"), networkKey("2001:db8:1:1::1"));
  for (const ip of [null, "", "1.2.3", "1.2.3.004", "1.2.3.256", "1.2.3.4, 1.2.3.5",
    "::ffff:c000:0201", "::", "::1", "2001:db8:1", "2001::1::2", "2001:::1",
    "2001:db8::1%eth0", "2001:1:2:3:4:5:6::8", "2a06:98c0:3600::103"]) {
    assert.equal(networkKey(ip), null, ip);
  }
  const headers = { Origin: GUEST, Upgrade: "websocket", "X-Forwarded-For": "203.0.113.1" };
  assert.equal(authorize(new Request(BASE + "guest", { headers })), 403);
  headers["CF-Connecting-IP"] = "203.0.113.1";
  assert.equal(authorize(new Request(BASE + "guest", { headers })), "v4:203.0.113.1");
  assert.equal(authorize(new Request(BASE + "guest", { headers, method: "POST" })), 405);
  assert.equal(authorize(new Request("http://discovery.test/v1/guest", { headers })), 403);
  headers.Origin = "https://tools-staging.innosage.co";
  assert.equal(authorize(new Request(BASE + "guest", { headers })), "v4:203.0.113.1");
  headers["CF-Worker"] = "example.org";
  assert.equal(authorize(new Request(BASE + "guest", { headers })), 403);
});

test("reject non-upgrades, route changes, bad egress and non-staging browser origins", async () => {
  assert.equal((await mf.dispatchFetch(BASE + "guest")).status, 426);
  assert.equal((await request("guest?room=foo", "203.0.113.2")).status, 404);
  assert.equal((await request("host/", "203.0.113.2")).status, 404);
  for (const [role, origin] of [["host", GUEST], ["host", HOST + "x"], ["guest", HOST],
    ["guest", PREVIEW], ["guest", "null"], ["guest", GUEST + ".invalid"], ["guest", "https://innosage-tools.pages.dev"],
    ["guest", "https://staging2.innosage-tools.pages.dev"], ["guest", "http://staging.innosage-tools.pages.dev"]]) {
    assert.equal((await request(role, "203.0.113.2", origin)).status, 403);
  }
  assert.equal((await request("guest", "invalid")).status, 403);
});

test("guest first + host first; only the intended peer receives each signal; kick, left, host exit", async () => {
  const ip = "2001:db8::42";
  const a = await connect("guest", "2001:0DB8:0:0:abcd::10", "https://tools-staging.innosage.co");
  const host = await connect("host", ip);
  await host.expect({ t: "guest", id: a.id });
  const b = await connect("guest", ip);
  assert.notEqual(a.id, b.id);
  await host.expect({ t: "guest", id: b.id });
  host.send({ t: "offer", id: b.id, sdp: OFFER });
  await b.expect({ t: "offer", sdp: OFFER, until: host.until });
  b.send({ t: "answer", sdp: ANSWER });
  await host.expect({ t: "answer", id: b.id, sdp: ANSWER });
  a.send({ t: "ping" });
  await a.expect({ t: "pong" });
  host.send({ t: "kick", id: a.id });
  await a.expect({ close: 4005 });
  await host.expect({ t: "left", id: a.id });
  host.send({ t: "offer", id: a.id, sdp: OFFER });
  host.send({ t: "ping" });
  await host.expect({ t: "pong" });
  host.close();
  await b.expect({ close: 4001 });
});

test("distinct egress, same-group caps, released slots and no stale guest reassignment", async () => {
  const ip = "203.0.113.4";
  const host = await connect("host", ip);
  const isolated = await connect("guest", "203.0.113.5");
  assert.equal((await request("host", ip)).status, 409);
  const guests = [];
  for (let i = 0; i < 8; i++) {
    const guest = await connect("guest", ip);
    guests.push(guest);
    await host.expect({ t: "guest", id: guest.id });
  }
  assert.equal((await request("guest", ip)).status, 429);
  const leaving = guests.pop();
  leaving.close();
  await host.expect({ t: "left", id: leaving.id });
  const last = await connect("guest", ip);
  await host.expect({ t: "guest", id: last.id });
  host.close();
  for (const g of [...guests, last]) await g.expect({ close: 4001 });
  const replacement = await connect("host", ip);
  replacement.send({ t: "ping" });
  await replacement.expect({ t: "pong" });
  replacement.close();
  isolated.send({ t: "ping" });
  await isolated.expect({ t: "pong" });
  isolated.close();
});

test("reject binary, invalid or oversized frames and guest-originated routing without forwarding", async () => {
  const ip = "203.0.113.6";
  const host = await connect("host", ip);
  for (const [raw, code] of [[new Uint8Array([1]), 1003], ["x".repeat(16_385), 1009],
    ["例".repeat(6000), 1009], ["{", 1008], ["null", 1008], ["[]", 1008],
    ['{"t":"ping","name":"x"}', 1008], [JSON.stringify({ t: "answer", sdp: ANSWER }), 1008],
    [JSON.stringify({ t: "kick", id: crypto.randomUUID() }), 1008],
    [JSON.stringify({ t: "offer", id: crypto.randomUUID(), sdp: OFFER }), 1008]]) {
    const guest = await connect("guest", ip);
    await host.expect({ t: "guest", id: guest.id });
    guest.ws.send(raw);
    await guest.expect({ close: code });
    await host.expect({ t: "left", id: guest.id });
  }
  host.close();
});

test("offer and answer are single-use; reject unsolicited side channels and invalid SDP", async () => {
  for (const [i, attack] of ["extra", "relay", "duplicate", "bad answer", "replay answer", "forged id"].entries()) {
    const ip = "198.51.100." + (i + 1);
    const h = await connect("host", ip);
    const g = await connect("guest", ip);
    const { id } = g;
    await h.expect({ t: "guest", id });
    const offer = { t: "offer", id, sdp: OFFER };
    if (attack === "extra") h.send({ ...offer, filename: "file" });
    else if (attack === "relay") h.send({ ...offer, sdp: OFFER.replace("typ host", "typ relay") });
    else {
      h.send(offer);
      await g.expect({ t: "offer", sdp: OFFER, until: h.until });
      if (attack === "duplicate") h.send(offer);
      else {
        if (attack === "replay answer") {
          g.send({ t: "answer", sdp: ANSWER });
          await h.expect({ t: "answer", id, sdp: ANSWER });
        }
        if (attack === "forged id") g.send({ t: "answer", sdp: ANSWER, id });
        else g.send({ t: "answer", sdp: attack === "bad answer" ? "hello" : ANSWER });
        await g.expect({ close: 1008 });
        await h.expect({ t: "left", id });
        h.close();
        continue;
      }
    }
    await h.expect({ close: 1008 });
    await g.expect({ close: 4001 });
  }
});

test("per-socket message burst and per-room connection burst are limited", async () => {
  const ip = "203.0.113.7";
  const guest = await connect("guest", ip);
  // Five messages total including the initial ping.
  for (let i = 0; i < 4; i++) {
    guest.send({ t: "ping" });
    await guest.expect({ t: "pong" });
  }
  guest.send({ t: "ping" });
  await guest.expect({ close: 4008 });
  const host = await connect("host", ip);
  for (let i = 0; i < 18; i++) assert.equal((await request("host", ip)).status, 409);
  assert.equal((await request("host", ip)).status, 429);
  host.close();
});

test("idle, wait and hard deadlines meet exact millisecond boundaries even after heartbeats", () => {
  const waiting = { last: 50_000, start: 0, session: null };
  assert.equal(deadline(waiting), 60_000);
  assert.equal(expiry(waiting, 59_999), null);
  assert.equal(expiry(waiting, 60_000)[0], 4002);
  const active = { ...waiting, session: "host" };
  assert.equal(expiry(active, 149_999), null);
  assert.equal(expiry(active, 150_000)[0], 4003);
  active.last = 1_799_999;
  assert.equal(expiry(active, 1_799_999), null);
  assert.equal(expiry(active, 1_800_000)[0], 4004);
});

test("workerd alarms close waiting, idle and heartbeating peers at their respective limits", async t => {
  const short = runtime(true);
  t.after(() => short.dispose());
  const waiting = await connect("guest", "203.0.113.8", GUEST, short);
  const idle = await connect("host", "203.0.113.9", HOST, short);
  const live = await connect("host", "203.0.113.10", HOST, short);
  const interval = setInterval(() => {
    if (live.ws.readyState === 1) live.send({ t: "ping" });
  }, 200);
  t.after(() => clearInterval(interval));
  await waiting.expect({ close: 4002 });
  await idle.expect({ close: 4003 });
  let event;
  do { event = await live.next(); } while (event.t === "pong");
  assert.deepEqual(event, { close: 4004 });
});
