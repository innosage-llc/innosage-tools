import { sideSendSite } from "@/lib/sidesend-sites.mjs";

export type LanInvitation = { ip: string; key: string; token: string; until: number };
export type LanLocator = { ip: string; kind: "short" };
export type LanJoin = LanInvitation | LanLocator;
export type LanLinkTransport = (path: "hello" | "session" | "forward", body: string | undefined, signal: AbortSignal, max: number) => Promise<Record<string, unknown>>;
export class LanLinkRequestError extends Error {
  constructor(readonly kind: "network" | "protocol" | "status", readonly status?: number) {
    super("local-transport-" + kind);
  }
}
const bridge = "/tools/sidesend-link/";
const bridgeScript = bridge + "bridge-sw.js?v=host-disk-4";
const framePattern = /^\/tools\/sidesend-link\/[a-f0-9]{32}\.html$/;
const fail = "这个邀请链接无法建立本地连接。请确认房间与链接未过期、双方在同一个可信 Wi‑Fi，并回应本站的浏览器本地网络权限提示。不会改用云端。";

export function privateV4(ip: string) {
  if (!/^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/.test(ip)) return false;
  const [a,b,c,d] = ip.split(".").map(Number);
  return c <= 255 && b <= 255 && d > 0 && d < 255 &&
    (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
}

export function readLanInvitation(hash: string): LanInvitation | null {
  if (hash.length > 230) return null;
  const parts = /^#sidesend=1\.([0-9.]{7,15})~([A-Za-z0-9_-]{87})~([A-Za-z0-9_-]{32})~([0-9]{13})$/.exec(hash);
  if (!parts) return null;
  const [,ip,key,token,deadline] = parts;
  const now = Date.now();
  const until = Number(deadline);
  if (!privateV4(ip) || !key.startsWith("B") || until <= now || until - now > 10 * 60_000 + 30_000) return null;
  return { ip, key, token, until };
}

export function readLanJoin(hash: string): LanJoin | null {
  // v2 is only an explicitly opened locator. It never controls transport
  // scheme, port, path, origin, or authenticates the hostname/room.
  const exact = /^#sidesend=2\.([0-9.]{7,15})$/.exec(hash);
  if (exact && privateV4(exact[1])) return { ip: exact[1], kind: "short" };
  return readLanInvitation(hash);
}

function deadline<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve,reject)=>{
    if (signal.aborted) return reject(new Error(fail));
    const abort = () => reject(new Error(fail));
    signal.addEventListener("abort",abort,{once:true});
    void promise.then(resolve,reject).finally(()=>signal.removeEventListener("abort",abort));
  });
}

async function activeWorker(registration: ServiceWorkerRegistration, signal: AbortSignal) {
  const scriptURL = new URL(bridgeScript, location.origin).href;
  const current = () => registration.active?.state === "activated" && registration.active.scriptURL === scriptURL ? registration.active : null;
  const ready = current();
  if (ready) return ready;
  const action = new Promise<ServiceWorker>((resolve,reject)=>{
    let timer: ReturnType<typeof setTimeout>;
    const stop = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort",stop);
      reject(new Error(fail));
    };
    const next = () => {
      if (signal.aborted) return stop();
      const ready = current();
      if (ready) {
        signal.removeEventListener("abort",stop);
        return resolve(ready);
      }
      timer = setTimeout(next,50);
    };
    signal.addEventListener("abort",stop,{once:true});
    next();
  });
  return await action;
}

export async function openLanLinkTransport(invitation: LanJoin, outer: AbortSignal) {
  if (!isSecureContext || !sideSendSite(location.origin) || !("serviceWorker" in navigator) || !privateV4(invitation.ip) ||
      !["/tools/sidesend","/tools/sidesend/"].includes(location.pathname) || location.search || ('until' in invitation && invitation.until <= Date.now())) throw new Error(fail);
  const handshake = AbortSignal.any([outer,AbortSignal.timeout(9_000)]);
  const worker = await activeWorker(await deadline(navigator.serviceWorker.register(bridgeScript,{scope:bridge,updateViaCache:"none"}),handshake),handshake);
  const ask = new MessageChannel();
  let path: string;
  try {
    path = await deadline(new Promise<string>((resolve,reject)=>{
      ask.port1.onmessage = e => {
        if (e.data?.t === "sidesend-link/frame-v1" && typeof e.data.path === "string" && framePattern.test(e.data.path)) resolve(e.data.path);
        else reject(new Error(fail));
      };
      worker.postMessage({t:"sidesend-link/open-v1",ip:invitation.ip},[ask.port2]);
    }),handshake);
  } finally { ask.port1.close(); }
  const iframe = document.createElement("iframe");
  iframe.hidden = true;
  iframe.title = "SideSend local link";
  iframe.referrerPolicy = "no-referrer";
  const channel = new MessageChannel();
  let closed = false;
  let seq = 0;
  type Waiting = { receive: (value: unknown) => void; abort: () => void; forward: boolean };
  const pending = new Map<number, Waiting>();
  function close() {
    if (closed) return;
    closed = true;
    for (const item of pending.values()) item.abort();
    channel.port1.close();
    iframe.remove();
    outer.removeEventListener("abort",close);
  }
  try {
    await deadline(new Promise<void>((resolve,reject)=>{
      channel.port1.onmessage = e => {
        const msg = e.data;
        if (Number.isSafeInteger(msg?.id)) pending.get(msg.id)?.receive(msg);
        else if (msg?.t === "ready") resolve();
      };
      iframe.addEventListener("load",()=>{
        try { iframe.contentWindow?.postMessage("sidesend-link/bind-v1",location.origin,[channel.port2]); }
        catch { reject(new Error(fail)); }
      },{once:true});
      iframe.src = path;
      document.body.append(iframe);
    }),handshake);
    if (outer.aborted) throw new Error(fail);
    outer.addEventListener("abort",close,{once:true});
  } catch(e) { close(); throw e; }
  const request: LanLinkTransport = async (kind, body, signal, max) => new Promise((resolve,reject)=>{
    const forward = kind === "forward";
    const limit = forward ? 710_000 : 12_000;
    if (closed || signal.aborted || max > limit || max < 1 || (body && body.length > limit) ||
        [...pending.values()].filter(item => item.forward === forward).length >= (forward ? 4 : 1)) return reject(new Error(fail));
    const id = ++seq;
    function done() {
      signal.removeEventListener("abort",abort);
      pending.delete(id);
    }
    function abort() {
      try { channel.port1.postMessage({t:"cancel",id}); } catch {}
      done();
      reject(new LanLinkRequestError(closed ? "protocol" : "network"));
    }
    function receive(value: unknown) {
      if (!value || typeof value !== "object" || !("id" in value) || value.id !== id) return;
      done();
      try {
        if ("t" in value && value.t === "network") throw new LanLinkRequestError("network");
        if ("t" in value && value.t === "status" && "status" in value && typeof value.status === "number" &&
            Number.isInteger(value.status) && value.status >= 400 && value.status <= 599) {
          throw new LanLinkRequestError("status", value.status);
        }
        if (!("t" in value) || value.t !== "response" || !("body" in value) || typeof value.body !== "string" ||
            new TextEncoder().encode(value.body).length > max) throw new Error(fail);
        const result = JSON.parse(value.body);
        if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error(fail);
        resolve(result);
      } catch (error) { reject(error instanceof LanLinkRequestError ? error : new LanLinkRequestError("protocol")); }
    }
    pending.set(id,{receive,abort,forward});
    signal.addEventListener("abort",abort,{once:true});
    try { channel.port1.postMessage({t:"request",id,path:kind,body}); }
    catch { done(); reject(new Error(fail)); }
  });
  return {request,close};
}
