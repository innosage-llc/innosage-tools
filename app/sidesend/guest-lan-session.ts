import { direct, guestName, packet, roomLease, validId, type Link } from "@/lib/sidesend-rtc.mjs";
import type { GuestState } from "./guest-session";

const base = "http://sidesend.local:48862/v1/";
const origins = new Set(["https://staging.innosage-tools.pages.dev", "https://tools-staging.innosage.co"]);
const badNetwork = "无法访问本地房主（D1）。请确认房主脚本仍在运行、设备连接同一可信 Wi-Fi，并在浏览器允许本站访问本地网络。不会自动切换到云端匹配。";
const protocolError = "本地会话无法验证或已中断（D2）。请重新查找并再次核对终端指纹。";
const endNotice = "房主未允许加入，或房间已关闭。请与房主确认后重试。";
const expired = "房间或连接已到期，请房主确认房间仍开放，再重新查找。";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
type Session = { join: () => void; close: () => void };
type Message = Record<string, unknown>;
type PeerLink = { link: Link; key: string; waiting: boolean; caller: boolean };

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("invalid-lan-session");
}

function encode(bytes: Uint8Array) {
  return btoa(Array.from(bytes, b => String.fromCharCode(b)).join("")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decode(raw: unknown, max: number) {
  check(typeof raw === "string" && raw.length <= Math.ceil(max * 4 / 3) && /^[\w-]+$/.test(raw));
  const bytes = Uint8Array.from(atob(raw.replace(/-/g, "+").replace(/_/g, "/")), s => s.charCodeAt(0));
  check(bytes.length <= max && encode(bytes) === raw);
  return bytes;
}

function point(raw: unknown) {
  const bytes = decode(raw, 65);
  check(bytes.length === 65 && bytes[0] === 4);
  return bytes;
}

function iv(seq: number) {
  const bytes = new Uint8Array(12);
  new DataView(bytes.buffer).setUint32(8, seq);
  return bytes;
}

async function readJSON(path: "hello" | "session", request: RequestInit, signal: AbortSignal, max: number): Promise<Message> {
  check(origins.has(location.origin) && isSecureContext);
  const options: RequestInit & { targetAddressSpace: "local" } = {
    ...request, targetAddressSpace: "local", mode: "cors", cache: "no-store", credentials: "omit",
    redirect: "error", referrerPolicy: "no-referrer", signal: AbortSignal.any([signal, AbortSignal.timeout(path === "hello" ? 12_000 : 5000)]),
  };
  const response = await fetch(base + path, options);
  check(response.ok && response.body && !response.redirected && response.url === base + path);
  const reader = response.body.getReader();
  const content = new Uint8Array(max);
  let used = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      check(used + value.length <= max);
      content.set(value, used);
      used += value.length;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  const body = JSON.parse(decoder.decode(content.subarray(0, used)));
  check(body && typeof body === "object" && !Array.isArray(body));
  return body;
}

export async function findLanHost(signal: AbortSignal): Promise<{ fingerprint: string; connect: (publish: (state: GuestState) => void) => Session }> {
  try {
    check(typeof RTCPeerConnection === "function" && crypto.subtle);
    const hello = await readJSON("hello", { method: "GET" }, signal, 512);
    check(hello.v === 1 && Object.keys(hello).length === 2);
    const raw = point(hello.key);
    const host = await crypto.subtle.importKey("raw", raw, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", raw));
    const fingerprint = Array.from(digest.subarray(0, 8), n => n.toString(16).padStart(2, "0")).join("")
      .match(/.{4}/g)!.join(" ").toUpperCase();
    let used = false;
    const checkedAt = performance.now();
    return { fingerprint, connect(publish) {
      check(!used && !signal.aborted && performance.now() - checkedAt < 120_000);
      used = true;
      return connectLan(host, raw, fingerprint, publish);
    } };
  } catch {
    throw new Error(badNetwork);
  }
}

async function encrypted(host: CryptoKey, hostRaw: Uint8Array, signal: AbortSignal) {
  const client = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", client.publicKey));
  const key = encode(raw);
  const salt = new Uint8Array(hostRaw.length + raw.length);
  salt.set(hostRaw);
  salt.set(raw, hostRaw.length);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: host }, client.privateKey, 256));
  const shared = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  bits.fill(0);
  const derive = (direction: "request" | "response", usage: KeyUsage) => crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: encoder.encode("sidesend/v1/" + direction) }, shared,
    { name: "AES-GCM", length: 256 }, false, [usage],
  );
  const [req, res] = await Promise.all([derive("request", "encrypt"), derive("response", "decrypt")]);
  let next = 0;
  let busy = false;
  let valid = true;
  return async (message: Message, leaving = false) => {
    check(!busy && valid && !signal.aborted && next <= 8191);
    busy = true;
    const seq = next++;
    try {
      const plaintext = encoder.encode(JSON.stringify(message));
      check(plaintext.length <= 8192);
      const nonce = iv(seq);
      const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, req, plaintext);
      const reply = await readJSON("session", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key, seq, data: encode(new Uint8Array(data)) }), keepalive: leaving,
      }, signal, 12_000);
      check(reply.seq === seq && Object.keys(reply).length === 2);
      const ciphertext = decode(reply.data, 8208);
      check(ciphertext.length > 16);
      const decoded = await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, res, ciphertext);
      const payload = packet(decoder.decode(decoded));
      check(payload);
      return payload;
    } catch (error) {
      valid = false;
      throw error;
    } finally { busy = false; }
  };
}

function connectLan(host: CryptoKey, raw: Uint8Array, fingerprint: string, publish: (state: GuestState) => void): Session {
  const stop = new AbortController();
  const peers = new Map<string, PeerLink>();
  const queue: Message[] = [];
  const lease = roomLease(() => end(expired));
  const room = "本地房间 · " + fingerprint.slice(-4);
  let state: GuestState = { phase: "pending", self: "", room, peers: [], notice: "" };
  let self = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let exchange: Awaited<ReturnType<typeof encrypted>> | undefined;
  let busy = false;
  let ended = false;
  const update = (change: Partial<GuestState>) => publish(state = { ...state, ...change });

  function end(notice: string, leave = false) {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    lease.dispose();
    if (leave && exchange && self && !busy) {
      void exchange({ t: "leave" }, true).catch(() => {}).finally(() => stop.abort());
    } else stop.abort();
    for (const { link } of peers.values()) link.close();
    peers.clear();
    queue.length = 0;
    update({ phase: "closed", peers: [], self: "", room: "", notice });
  }

  function remove(id: string, failed = false) {
    const peer = peers.get(id);
    if (!peer || ended) return;
    peers.delete(id);
    peer.link.close();
    update({ peers: state.peers.filter(p => p.id !== id), notice: failed
      ? guestName(id) + " 未能保持局域网直连（D4）。请让对方检查网络权限后重试。" : "" });
  }

  function schedule(delay = 800) {
    clearTimeout(timer);
    if (!ended && !busy) timer = setTimeout(() => void pump(), delay);
  }

  function signal(message: Message) {
    if (ended || !lease.live()) return;
    if (queue.length >= 16) return end(protocolError);
    queue.push(message);
    schedule(0);
  }

  function dispatch(payload: Message) {
    const { t, id, caller, key, sdp } = payload;
    if (t === "end") return end(endNotice);
    if (t === "wait" || t === "pong") return;
    if (t === "approved") {
      check(state.phase === "pending");
      return update({ phase: "joined" });
    }
    check(state.phase === "joined" && validId(id) && id !== self);
    if (t === "left") return remove(id);
    check(validId(key));
    if (t === "pair") {
      check(typeof caller === "boolean" && !peers.has(id) && peers.size < 7);
      try {
        const link = direct(key, caller, channel => {
          if (ended || !lease.live() || peers.get(id)?.key !== key) return channel.close();
          update({ peers: [...state.peers, { id, name: guestName(id), channel, live: lease.live }], notice: "" });
        }, () => remove(id, true));
        peers.set(id, { link, key, waiting: true, caller });
        if (caller) void link.signal().then(offer => {
          if (peers.get(id)?.key === key) signal({ t: "offer", id, key, sdp: offer });
        }).catch(() => remove(id, true));
      } catch {
        update({ notice: guestName(id) + " 未提供有效的本地连接（D3）。" });
      }
      return;
    }
    check((t === "offer" || t === "answer") && typeof sdp === "string");
    const peer = peers.get(id);
    if (!peer) return; // A timed-out peer may already be gone.
    check(peer.key === key && peer.waiting && (t === "answer") === peer.caller);
    peer.waiting = false;
    void peer.link.signal(sdp).then(answer => {
      if (answer && peers.get(id) === peer) signal({ t: "answer", id, key, sdp: answer });
    }).catch(() => remove(id, true));
  }

  async function pump() {
    if (ended || !lease.live() || !exchange || busy) return;
    busy = true;
    try {
      const reply = await exchange(queue.shift() ?? { t: "poll" });
      if (ended || !lease.live()) return;
      lease.pong();
      dispatch(reply);
    } catch {
      end(protocolError);
    } finally {
      busy = false;
      schedule(queue.length ? 0 : 800);
    }
  }

  async function start() {
    busy = true;
    try {
      exchange = await encrypted(host, raw, stop.signal);
      if (ended || !lease.live()) return;
      const reply = await exchange({ t: "apply" });
      if (ended) return;
      if (reply.t === "end") return end(endNotice);
      check(reply.t === "ready" && validId(reply.id) && Number.isSafeInteger(reply.until));
      if (!lease.bind(reply.until)) return;
      lease.pong();
      self = reply.id;
      update({ self: guestName(self) });
    } catch {
      end(protocolError);
    } finally {
      busy = false;
      schedule(0);
    }
  }

  publish(state);
  void start();
  return { join() { /* Fingerprint confirmation starts admission. */ }, close: () => end("已退出。", true) };
}
