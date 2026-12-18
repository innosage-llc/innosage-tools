import { guestName, packet, roomLease, validId } from "@/lib/sidesend-rtc.mjs";
import { LanForward } from "./guest-lan-forward";
import type { GuestState } from "./guest-session";
import { LanLinkRequestError, privateV4, readLanInvitation, type LanInvitation, type LanJoin, type LanLinkTransport } from "./guest-join-link";

import { sideSendSite } from "@/lib/sidesend-sites.mjs";

const base = "http://sidesend.local:48862/v1/";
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
type LinkConnection = { invitation: LanJoin; request: LanLinkTransport; close: () => void };
type LinkAdmission = Omit<LinkConnection, "invitation"> & ({ token: string; until: number } | { locator: 1 });
export class LanInvitationError extends Error {}
const invalidInvitation = "邀请无效或已过期，未加入房间（L1）。请让房主发新链接。";
const keyChanged = "本地房间与邀请不匹配，已停止（L2）。请确认房主电脑并获取新链接。";
const linkUnavailable = "未能联系邀请中的本地房间（L3）。请检查房主是否仍开房、是否在同一可信 Wi-Fi，以及本站的本地网络权限。没有改用云端。";
const shortUnavailable = "无法加入短地址指定的房间。请确认房主已运行当前版本、双方在同一可信 Wi-Fi，或请房主给你发邀请链接。没有改用云端。";
type Message = Record<string, unknown>;
const route = "host-disk-v5";
const recoveryLimit = 12_000;
const reconnectFailure = "未能恢复原本地房间（D2）。已停止未完成的文件，请确认房主仍在线，再重新加入。";
const resumed = "已恢复原本地房间。中断的文件不会自动重发。";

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

async function readJSON(path: "hello" | "session" | "forward", request: RequestInit, signal: AbortSignal, max: number): Promise<Message> {
  check(sideSendSite(location.origin) && isSecureContext);
  const options: RequestInit & { targetAddressSpace: "local" } = {
    ...request, targetAddressSpace: "local", mode: "cors", cache: "no-store", credentials: "omit",
    redirect: "error", referrerPolicy: "no-referrer", signal,
  };
  let response: Response;
  try { response = await fetch(base + path, options); }
  catch { throw new LanLinkRequestError("network"); }
  check(response.body && !response.redirected && response.url === base + path);
  if (!response.ok) {
    void response.body.cancel().catch(() => {});
    throw new LanLinkRequestError("status", response.status);
  }
  const reader = response.body.getReader();
  const advertised = Number(response.headers.get("content-length"));
  const chunks: Uint8Array[] = [];
  let used = 0;
  try {
    check(!Number.isFinite(advertised) || advertised <= max);
    for (;;) {
      let part: ReadableStreamReadResult<Uint8Array>;
      try { part = await reader.read(); }
      catch { throw new LanLinkRequestError("network"); }
      const { value, done } = part;
      if (done) break;
      check(used + value.length <= max);
      if (value.length) chunks.push(value);
      used += value.length;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  const content = chunks.length === 1 ? chunks[0] : new Uint8Array(used);
  if (chunks.length > 1) {
    let offset = 0;
    for (const chunk of chunks) { content.set(chunk, offset); offset += chunk.length; }
  }
  const body = JSON.parse(decoder.decode(content));
  check(body && typeof body === "object" && !Array.isArray(body));
  return body;
}

class IncompatibleHost extends Error {}
function helloValid(hello: Message) {
  const keys = Object.keys(hello).sort().join(",");
  return keys === "admission,forward,key,v" && hello.v === 1 &&
    hello.admission === "auto" && hello.forward === route;
}


export async function findLanHost(signal: AbortSignal, permission: PermissionStatus | null): Promise<(publish: (state: GuestState) => void) => Session> {
  if (permission?.state === "denied") throw new Error(deniedNetwork);
  const waitingForPermission = permission?.state !== "granted";
  // This one opt-in fetch may be paused by a native permission prompt.
  // Start it from the click and retain both an upper bound and Cancel.
  const deadline = AbortSignal.timeout(waitingForPermission ? 45_000 : 12_000);
  try {
    check(crypto.subtle);
    const hello = await readJSON("hello", { method: "GET" }, AbortSignal.any([signal, deadline]), 512);
    if (!helloValid(hello)) throw new IncompatibleHost();
    const raw = point(hello.key);
    const host = await crypto.subtle.importKey("raw", raw, { name: "ECDH", namedCurve: "P-256" }, false, []);
    let used = false;
    return publish => {
      check(!used && !signal.aborted);
      if (permission?.state === "denied") throw new Error(deniedNetwork);
      used = true;
      // This binds admission to the key from this click's discovery response.
      // It proves key consistency, not the identity of a device or person.
      return connectLan(host, raw, publish, permission);
    };
  } catch (error) {
    if (error instanceof IncompatibleHost) {
      throw new Error("本地房主版本不符（D1）。请关闭旧版房间，下载此页的新版房主脚本后重试。");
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
  const invite = 'until' in link.invitation ? link.invitation : null;
  const expiredInvite = () => !!invite && Date.now() >= invite.until;
  const unverified = invite ? keyChanged : shortUnavailable;
  const unavailable = invite ? linkUnavailable : shortUnavailable;
  const deadline = invite ? invite.until - Date.now() : 45_000;
  if (deadline <= 0 || signal.aborted) throw new LanInvitationError(invalidInvitation);
  const timeout = Math.min(deadline, permission?.state === "granted" ? 12_000 : 45_000);
  const guard = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  let hello: Message;
  try {
    check(sideSendSite(location.origin) && isSecureContext && crypto.subtle);
    hello = await link.request("hello", undefined, guard, 512);
  } catch {
    if (expiredInvite()) throw new LanInvitationError(invalidInvitation);
    if (permissionState() === "denied") throw new LanInvitationError(deniedNetwork);
    throw new LanInvitationError(unavailable);
  }
  if (expiredInvite()) throw new LanInvitationError(invalidInvitation);
  if (guard.aborted) throw new LanInvitationError(unavailable);
  if (invite && hello.key !== invite.key) throw new LanInvitationError(unverified);
  if (!helloValid(hello)) throw new LanInvitationError("本地房主版本不符（D1）。请让房主下载并打开此页的新版脚本。");
  let raw: Uint8Array<ArrayBuffer>;
  let host: CryptoKey;
  try {
    raw = point(hello.key);
    host = await crypto.subtle.importKey("raw", raw, { name: "ECDH", namedCurve: "P-256" }, false, []);
  } catch {
    throw new LanInvitationError(unverified);
  }
  let used = false;
  return publish => {
    if (expiredInvite()) throw new LanInvitationError(invalidInvitation);
    if (used || signal.aborted) throw new LanInvitationError(unavailable);
    if (permissionState() === "denied") throw new LanInvitationError(deniedNetwork);
    used = true;
    return connectLan(host, raw, publish, permission, {
      request: link.request, close: link.close, ...(invite ? { token: invite.token, until: invite.until } : { locator: 1 }),
    });
  };
}

type RetryPoll = {
  permitted: () => boolean;
  start: (remaining: () => number) => void;
};

function remainingRecovery() {
  const wall = Date.now(), mono = performance.now();
  return () => Math.floor(Math.min(recoveryLimit - (Date.now() - wall), recoveryLimit - (performance.now() - mono)));
}

function pause(signal: AbortSignal, wait: number) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, wait);
    function stop() { clearTimeout(timer); signal.removeEventListener("abort", stop); reject(signal.reason); }
    signal.addEventListener("abort", stop, { once: true });
  });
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
  return async (message: Message, options: { leaving?: boolean; retry?: RetryPoll; deadline?: () => number } = {}) => {
    check(!busy && valid && !signal.aborted && next <= 8191);
    const { leaving, retry, deadline } = options;
    check(!retry || (Object.keys(message).length === 1 && message.t === "poll" && !leaving));
    busy = true;
    const seq = next++;
    try {
      const plaintext = encoder.encode(JSON.stringify(message));
      check(plaintext.length <= 8192);
      const nonce = iv(seq);
      const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, req, plaintext);
      // Encrypt this sequence exactly once. Recovery repeats this identical
      // read-only poll envelope or stops; no nonce reuse with a new message.
      const body = JSON.stringify({ key, seq, data: encode(new Uint8Array(data)) });
      const freshDeadline = remainingRecovery();
      const remaining = () => Math.min(freshDeadline(), deadline?.() ?? recoveryLimit);
      const recoverable = (error: unknown) => error instanceof LanLinkRequestError && error.kind === "network" &&
        !signal.aborted && retry?.permitted() && remaining() > 0;
      const request = (millis: number) => {
        check(millis >= 1 && !signal.aborted);
        const guard = AbortSignal.any([signal, AbortSignal.timeout(millis)]);
        return linkRequest
          ? linkRequest("session", body, guard, 12_000)
          : readJSON("session", {
            method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: leaving,
          }, guard, 12_000);
      };
      let reply;
      try { reply = await request(Math.min(5000, deadline?.() ?? 5000)); }
      catch (error) {
        if (!retry || !recoverable(error)) throw error;
        retry.start(remaining);
        let last = error;
        for (const retryDelay of [300, 850, 1_650, 2_700]) {
          if (remaining() <= retryDelay || !retry.permitted()) break;
          await pause(signal, retryDelay);
          if (remaining() < 1 || !retry.permitted()) break;
          try {
            reply = await request(Math.min(2300, remaining()));
            check(remaining() > 0);
            break;
          } catch (retryError) {
            if (!recoverable(retryError)) throw retryError;
            last = retryError;
          }
        }
        if (!reply) throw last;
      }
      check(!signal.aborted && (!deadline || deadline() > 0));
      check(reply.seq === seq && Object.keys(reply).length === 2);
      const ciphertext = decode(reply.data, 8208);
      check(ciphertext.length > 16);
      const decoded = await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, res, ciphertext);
      const payload = packet(decoder.decode(decoded));
      check(payload && !signal.aborted);
      return payload;
    } catch (error) {
      valid = false;
      throw error;
    } finally { busy = false; }
  };
}

function connectLan(host: CryptoKey, raw: Uint8Array, publish: (state: GuestState) => void, permission: PermissionStatus | null, admission?: LinkAdmission): Session {
  const stop = new AbortController();
  type Job = { message: Message; resolve: (message: Message) => void; reject: (reason: Error) => void };
  const queue: Job[] = [];
  // Local HTTP, not the OS internet reachability hint, is authoritative about
  // the LAN. The shared absolute and monotonic room cutoffs still apply.
  const lease = roomLease(() => end(expired), { watchOffline: false });
  let state: GuestState = { phase: "pending", self: "", room: "本地房间", peers: [], notice: "" };
  let self = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let exchange: Awaited<ReturnType<typeof encrypted>> | undefined;
  const linkRequest = admission?.request;
  const closeLink = admission?.close;
  const pinned = admission && 'until' in admission ? admission : undefined;
  const short = admission && 'locator' in admission;
  const inviteUntil = pinned?.until;
  let inviteToken = pinned?.token;
  admission = undefined;
  let inviteTimer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let ended = false;
  let leaving = false;
  let recoveryRemaining: (() => number) | undefined;
  const update = (change: Partial<GuestState>) => publish(state = { ...state, ...change });

  function announceNetworkChange() { schedule(0); }
  window.addEventListener("online", announceNetworkChange, { signal: stop.signal });
  window.addEventListener("offline", announceNetworkChange, { signal: stop.signal });
  permission?.addEventListener("change", () => {
    if (permission.state === "denied") end(deniedNetwork);
  }, { signal: stop.signal });

  const forwardingLive = () => !ended && !recoveryRemaining && state.phase === "joined" && lease.live();
  const command = (message: Message) => new Promise<Message>((resolve, reject) => {
    if (!forwardingLive() || queue.length >= 16) return reject(new Error(protocolError));
    queue.push({ message, resolve, reject });
    schedule(0);
  });

  const forward = new LanForward(
    command,
    async (payload, signal) => {
      const guard = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(20_000)]);
      const body = JSON.stringify(payload);
      check(forwardingLive() && body.length <= 710_000);
      try {
        return linkRequest
          ? await linkRequest("forward", body, guard, 710_000)
          : await readJSON("forward", { method: "POST", headers: { "Content-Type": "application/json" }, body }, guard, 710_000);
      } catch (error) {
        if (!signal.aborted && !recoveryRemaining && allowedRecovery() &&
          error instanceof LanLinkRequestError && error.kind === "network") {
          // We can't know if the peer consumed the frame. Never repeat it.
          beginRecovery(remainingRecovery());
          schedule(0);
        }
        throw error;
      }
    },
    forwardingLive,
    () => {
      if (!ended) update({});
      else if (state.phase === "closed" && state.forward === forward) {
        update({ forward: forward.view.transfers.length ? forward : undefined });
      }
    },
  );
  state.forward = forward;

  function finishTransport() { stop.abort(); closeLink?.(); exchange = undefined; }
  function finishLeave() {
    if (!leaving) return;
    leaving = false;
    if (exchange && self) void exchange({ t: "leave" }, { leaving: true }).catch(() => {}).finally(finishTransport);
    else finishTransport();
  }

  function end(notice: string, leave = false) {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    clearTimeout(inviteTimer);
    lease.dispose();
    inviteToken = undefined;
    forward.dispose(!leave);
    for (const job of queue.splice(0)) job.reject(new Error(protocolError));
    if (leave && !recoveryRemaining && exchange && self) {
      leaving = true;
      if (!busy) finishLeave();
    } else finishTransport();
    update({ phase: "closed", peers: [], self: "", room: "", notice,
      forward: forward.view.transfers.length ? forward : undefined, hostShare: undefined });
  }

  function schedule(delay = 800) {
    clearTimeout(timer);
    if (!ended && !busy) timer = setTimeout(() => void pump(), delay);
  }

  function dispatch(payload: Message) {
    const { t, id, key } = payload;
    if (t === "end") return end(endNotice);
    if (t === "wait" || t === "pong") return;
    if (t === "approved") {
      check(state.phase === "pending");
      return update({ phase: "joined" });
    }
    check(state.phase === "joined");
    if (t === "fwd-ready") {
      check(Object.keys(payload).length === 3 && validId(id) && id !== self && validId(key));
      return forward.ready(id, key);
    }
    if (t === "left") {
      check(Object.keys(payload).length === 2 && validId(id) && id !== self);
      return forward.drop(id);
    }
    check(t === "fwd-offer" || t === "fwd-name-key" || t === "fwd-name" || t === "fwd-send" || t === "fwd-result");
    return forward.event(payload);
  }

  function allowedRecovery() {
    return !ended && !!self && lease.live() && permission?.state !== "denied" &&
      (state.phase === "joined" || state.phase === "reconnecting");
  }

  function beginRecovery(remaining: () => number) {
    if (recoveryRemaining) return;
    check(allowedRecovery() && remaining() > 0);
    recoveryRemaining = remaining; // Block all queued commands, data and UI now.
    for (const job of queue.splice(0)) job.reject(new Error(protocolError));
    forward.interrupt();
    update({ phase: "reconnecting", notice: "" });
  }

  function failure(error: unknown) {
    if (permission?.state === "denied") return deniedNetwork;
    if (error instanceof LanLinkRequestError && error.kind === "status" && error.status === 410) return endNotice;
    return recoveryRemaining ? reconnectFailure : protocolError;
  }

  async function pump() {
    if (ended || !lease.live() || !exchange || busy) return;
    busy = true;
    const job = queue.shift();
    try {
      const recovering = !job && allowedRecovery() ? { permitted: allowedRecovery, start: beginRecovery } : undefined;
      const reply = await exchange(job?.message ?? { t: "poll" }, { retry: recovering, deadline: recoveryRemaining });
      if (ended || !lease.live()) { job?.reject(new Error(protocolError)); return; }
      if (reply.t === "end") {
        job?.reject(new Error(endNotice));
        end(endNotice);
      } else if (recoveryRemaining) {
        // Only original room/key/sequence passed. Clear server-side partial
        // transfers before reopening file controls; never retry this mutation.
        check(recoveryRemaining() > 0 && allowedRecovery());
        job?.reject(new Error(protocolError));
        if (!job) {
          check(["wait", "pong", "fwd-ready", "left", "fwd-offer", "fwd-name-key", "fwd-name", "fwd-send", "fwd-result"].includes(String(reply.t)));
          if (reply.t === "fwd-ready") check(validId(reply.id) && validId(reply.key) && reply.id !== self &&
            Object.keys(reply).length === 3);
          if (reply.t === "left") check(validId(reply.id) && reply.id !== self && Object.keys(reply).length === 2);
        }
        const result = await exchange({ t: "fwd-reset" }, { deadline: recoveryRemaining });
        if (ended || !lease.live()) return;
        if (result.t === "end") return end(endNotice);
        check(result.t === "fwd-reset-done" && Object.keys(result).length === 1 &&
          recoveryRemaining() > 0 && allowedRecovery());
        recoveryRemaining = undefined;
        lease.pong(); // An actual new authenticated command, not a cached poll.
        update({ phase: "joined", notice: resumed });
        if (!job && (reply.t === "fwd-ready" || reply.t === "left" ||
          (reply.t === "fwd-result" && reply.ok === true && validId(reply.id) && Object.keys(reply).length === 3))) dispatch(reply);
      } else {
        lease.pong();
        if (job) job.resolve(reply);
        else dispatch(reply);
      }
    } catch (error) {
      job?.reject(error instanceof Error ? error : new Error(protocolError));
      end(failure(error));
    } finally {
      busy = false;
      if (leaving) finishLeave();
      else schedule(queue.length ? 0 : 800);
    }
  }

  async function start() {
    busy = true;
    try {
      exchange = await encrypted(host, raw, stop.signal, linkRequest);
      if (ended || !lease.live()) return;
      if (inviteUntil !== undefined && Date.now() >= inviteUntil) return end(invalidInvitation);
      const reply = await exchange(inviteToken ? { t: "apply", invite: inviteToken } : short ? { t: "apply", locator: 1 } : { t: "apply" });
      inviteToken = undefined;
      if (ended) return;
      if (inviteUntil !== undefined && Date.now() >= inviteUntil) return end(invalidInvitation);
      if (reply.t === "end") return end(endNotice);
      check(reply.t === "ready" && reply.route === route && validId(reply.id) && Number.isSafeInteger(reply.until));
      if (!lease.bind(reply.until)) return;
      clearTimeout(inviteTimer);
      lease.pong();
      self = reply.id;
      const address = reply.shortAddress;
      if (address !== undefined) check(typeof address === "string" && privateV4(address));
      const requestInvite = async (): Promise<LanInvitation> => {
        check(typeof address === "string" && forwardingLive());
        const shared = await command({ t: "host-share" });
        check(forwardingLive() && shared.t === "host-share" && shared.ip === address &&
          Object.keys(shared).length === 5 && typeof shared.key === "string" && shared.key.length === 87 &&
          typeof shared.token === "string" && shared.token.length === 32 && Number.isSafeInteger(shared.until));
        const invite = readLanInvitation("#sidesend=1." + [address, shared.key, shared.token, shared.until].join("~"));
        check(invite);
        return invite;
      };
      update({ self: guestName(self), hostShare: typeof address === "string" ? { address, requestInvite } : undefined });
    } catch {
      end(short ? shortUnavailable : protocolError);
    } finally {
      busy = false;
      if (leaving) finishLeave();
      else schedule(0);
    }
  }

  publish(state);
  // The invitation deadline limits enrollment, not the authenticated room lease.
  if (inviteUntil !== undefined) inviteTimer = setTimeout(() => end(invalidInvitation), Math.max(0, inviteUntil - Date.now()));
  void start();
  return { join() { /* Admission already starts from the opt-in click. */ }, close: () => end("已退出。", true) };
}
