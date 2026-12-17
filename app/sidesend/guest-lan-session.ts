import { direct, guestName, packet, roomLease, validId, type Link } from "@/lib/sidesend-rtc.mjs";
import type { GuestState } from "./guest-session";
import type { LanInvitation, LanLinkTransport } from "./guest-join-link";

const base = "http://sidesend.local:48862/v1/";
const origins = new Set(["https://staging.innosage-tools.pages.dev", "https://tools-staging.innosage.co"]);
const badNetwork = "未收到可验证的本地房主回应（D1）。请确认房主脚本仍在运行，设备连的是同一个可信 Wi-Fi。若浏览器弹出本站的本地网络权限提示，请先回应再重试。不会改用云端匹配。";
const permittedNetwork = "本站已获浏览器本地网络权限，但未收到可验证的房主回应（D1）。请确认房主电脑与访客连的是同一个可信 Wi-Fi，且房间已打开。访客 Wi-Fi、设备隔离或 VPN 可能挡住发现。不会改用云端匹配。";
const deniedNetwork = "浏览器拒绝了本站的本地网络访问（D1）。只有信任此网络和本站时，才在本站的站点权限中允许后重试。不会改用云端匹配。";
const pendingNetwork = "等待本地房主回应超时（D1）。如果浏览器还在问是否允许本站访问本地网络，请先回应，再重新查找。不会改用云端匹配。";

export async function localNetworkPermission(): Promise<PermissionStatus | null> {
  try {
    // Feature-test Chrome's granular permission. Do not query the combined
    // legacy alias: some Chrome releases cannot safely handle that descriptor.
    return await navigator.permissions.query({ name: "local-network" as PermissionName });
  } catch { return null; }
}
const protocolError = "本地会话无法验证或已中断（D2）。请确认房主脚本来自当前测试页，再重新加入。";
const endNotice = "本地房间已关闭或不可加入。请与房主确认后重试。";
const expired = "房间或连接已到期，请房主确认房间仍开放，再重新查找。";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
type Session = { join: () => void; close: () => void };
type LinkConnection = { invitation: LanInvitation; request: LanLinkTransport; close: () => void };
type LinkAdmission = Omit<LinkConnection, "invitation"> & { token: string; until: number };
export class LanInvitationError extends Error {}
const invalidInvitation = "邀请无效或已过期，未加入房间（L1）。请让房主发新链接。";
const keyChanged = "本地房间与邀请不匹配，已停止（L2）。请确认房主电脑并获取新链接。";
const linkUnavailable = "未能联系邀请中的本地房间（L3）。请检查房主是否仍开房、是否在同一可信 Wi-Fi，以及本站的本地网络权限。没有改用云端。";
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
    redirect: "error", referrerPolicy: "no-referrer", signal,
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

class IncompatibleHost extends Error {}

export async function findLanHost(signal: AbortSignal, permission: PermissionStatus | null): Promise<(publish: (state: GuestState) => void) => Session> {
  if (permission?.state === "denied") throw new Error(deniedNetwork);
  const waitingForPermission = permission?.state !== "granted";
  // This one opt-in fetch may be paused by a native permission prompt.
  // Start it from the click and retain both an upper bound and Cancel.
  const deadline = AbortSignal.timeout(waitingForPermission ? 45_000 : 12_000);
  try {
    check(typeof RTCPeerConnection === "function" && crypto.subtle);
    const hello = await readJSON("hello", { method: "GET" }, AbortSignal.any([signal, deadline]), 512);
    if (hello.v !== 1 || hello.admission !== "auto" || Object.keys(hello).length !== 3) throw new IncompatibleHost();
    const raw = point(hello.key);
    const host = await crypto.subtle.importKey("raw", raw, { name: "ECDH", namedCurve: "P-256" }, false, []);
    let used = false;
    return publish => {
      check(!used && !signal.aborted);
      if (permission?.state === "denied") throw new Error(deniedNetwork);
      used = true;
      // This binds admission to the key from this click's discovery response.
      // It proves key consistency, not the identity of a device or person.
      return connectLan(host, raw, publish);
    };
  } catch (error) {
    if (error instanceof IncompatibleHost) {
      throw new Error("本地房主版本不符（D1）。请关闭旧版房间，下载并打开当前测试页的房主脚本后重试。");
    }
    // The permission may have changed while the browser was handling the fetch.
    const latestPermission = () => permission?.state;
    if (latestPermission() === "denied") throw new Error(deniedNetwork);
    if (latestPermission() === "granted") throw new Error(permittedNetwork);
    throw new Error(deadline.aborted ? pendingNetwork : badNetwork);
  }
}

export async function findLanHostFromLink(
  signal: AbortSignal,
  permission: PermissionStatus | null,
  link: LinkConnection,
): Promise<(publish: (state: GuestState) => void) => Session> {
  const permissionState = () => permission?.state;
  if (permissionState() === "denied") throw new LanInvitationError(deniedNetwork);
  const deadline = link.invitation.until - Date.now();
  if (deadline <= 0 || signal.aborted) throw new LanInvitationError(invalidInvitation);
  const timeout = Math.min(deadline, permission?.state === "granted" ? 12_000 : 45_000);
  const guard = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  let hello: Message;
  try {
    check(origins.has(location.origin) && isSecureContext && typeof RTCPeerConnection === "function" && crypto.subtle);
    hello = await link.request("hello", undefined, guard, 512);
  } catch {
    if (Date.now() >= link.invitation.until) throw new LanInvitationError(invalidInvitation);
    if (permissionState() === "denied") throw new LanInvitationError(deniedNetwork);
    throw new LanInvitationError(linkUnavailable);
  }
  if (guard.aborted || Date.now() >= link.invitation.until) throw new LanInvitationError(invalidInvitation);
  if (hello.v !== 1 || hello.admission !== "auto" || Object.keys(hello).length !== 3 || hello.key !== link.invitation.key) {
    throw new LanInvitationError(keyChanged);
  }
  let raw: Uint8Array<ArrayBuffer>;
  let host: CryptoKey;
  try {
    raw = point(hello.key);
    host = await crypto.subtle.importKey("raw", raw, { name: "ECDH", namedCurve: "P-256" }, false, []);
  } catch {
    throw new LanInvitationError(keyChanged);
  }
  let used = false;
  return publish => {
    if (used || signal.aborted || Date.now() >= link.invitation.until) throw new LanInvitationError(invalidInvitation);
    if (permissionState() === "denied") throw new LanInvitationError(deniedNetwork);
    used = true;
    return connectLan(host, raw, publish, { request: link.request, close: link.close, token: link.invitation.token, until: link.invitation.until });
  };
}

async function encrypted(host: CryptoKey, hostRaw: Uint8Array, signal: AbortSignal, linkRequest?: LanLinkTransport) {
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
      const body = JSON.stringify({ key, seq, data: encode(new Uint8Array(data)) });
      const guard = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
      const reply = linkRequest
        ? await linkRequest("session", body, guard, 12_000)
        : await readJSON("session", {
          method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: leaving,
        }, guard, 12_000);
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

function connectLan(host: CryptoKey, raw: Uint8Array, publish: (state: GuestState) => void, admission?: LinkAdmission): Session {
  const stop = new AbortController();
  const peers = new Map<string, PeerLink>();
  const queue: Message[] = [];
  const lease = roomLease(() => end(expired));
  const room = "本地房间";
  let state: GuestState = { phase: "pending", self: "", room, peers: [], notice: "" };
  let self = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let exchange: Awaited<ReturnType<typeof encrypted>> | undefined;
  const linkRequest = admission?.request;
  const closeLink = admission?.close;
  const inviteUntil = admission?.until;
  let inviteToken = admission?.token;
  admission = undefined;
  let inviteTimer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let ended = false;
  const update = (change: Partial<GuestState>) => publish(state = { ...state, ...change });

  function end(notice: string, leave = false) {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    clearTimeout(inviteTimer);
    lease.dispose();
    inviteToken = undefined;
    if (!closeLink && leave && exchange && self && !busy) {
      void exchange({ t: "leave" }, true).catch(() => {}).finally(() => stop.abort());
    } else stop.abort();
    closeLink?.();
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
      exchange = await encrypted(host, raw, stop.signal, linkRequest);
      if (ended || !lease.live()) return;
      if (inviteUntil !== undefined && Date.now() >= inviteUntil) return end(invalidInvitation);
      const reply = await exchange(inviteToken ? { t: "apply", invite: inviteToken } : { t: "apply" });
      inviteToken = undefined;
      if (ended) return;
      if (inviteUntil !== undefined && Date.now() >= inviteUntil) return end(invalidInvitation);
      if (reply.t === "end") return end(endNotice);
      check(reply.t === "ready" && validId(reply.id) && Number.isSafeInteger(reply.until));
      if (!lease.bind(reply.until)) return;
      clearTimeout(inviteTimer);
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
  // The invitation deadline limits enrollment, not the authenticated room lease.
  if (inviteUntil !== undefined) inviteTimer = setTimeout(() => end(invalidInvitation), Math.max(0, inviteUntil - Date.now()));
  void start();
  return { join() { /* Admission already starts from the opt-in click. */ }, close: () => end("已退出。", true) };
}
