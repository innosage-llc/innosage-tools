import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { validId } from "@/lib/sidesend-rtc.mjs";
import { discardDestination, openTemporaryDestination, type Destination } from "../lan-share/destination";

type Message = Record<string, unknown>;
type Direction = "incoming" | "outgoing";
type TransferStatus = "offered" | "waiting" | "sending" | "receiving" | "received" | "delivered" | "declined" | "failed";
export type LanForwardTransfer = {
  id: string; peer: string; direction: Direction; bytes: number; progress: number; status: TransferStatus; name?: string; url?: string;
};
export type LanForwardView = {
  peers: { id: string; key: string }[];
  transfers: LanForwardTransfer[];
  notice: string;
};

type Job = {
  view: LanForwardTransfer;
  pair: string;
  abort: AbortController;
  file?: File;
  privateKey?: CryptoKey;
  offerShare?: string;
  destination?: Destination;
  lastFrame?: boolean;
  allPulled?: boolean;
};
type Command = (message: Message) => Promise<Message>;
type ByteRequest = (message: Message, signal: AbortSignal) => Promise<Message>;

const chunkBytes = 96 * 1024;
const maxFile = 64 * 1024 * 1024;
const maxReceiveSpace = 2 * maxFile;
const maxJobs = 24;
const maxActive = 4;
const maxMetadata = 1024;
const blockPause = 250;
const minimumRequestInterval = 110;
const blockDeadline = 30_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const finished = (status: TransferStatus) => ["received", "delivered", "declined", "failed"].includes(status);
const failure = "局域网转发未完成。未验证的文件不会提供下载。";

function check(value: unknown): asserts value {
  if (!value) throw new Error("invalid-forward");
}

function byteCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maxFile;
}

function encode(bytes: Uint8Array) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decode(value: unknown, min: number, max = min) {
  check(typeof value === "string" && value.length <= Math.ceil(max * 4 / 3) && /^[A-Za-z0-9_-]+$/.test(value));
  const raw = Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), byte => byte.charCodeAt(0));
  check(raw.length >= min && raw.length <= max && encode(raw) === value);
  return raw;
}

function point(share: unknown) {
  const raw = decode(share, 65);
  check(raw[0] === 4);
  return raw;
}

function safeName(value: string) {
  let name = (value.split(/[\\/]/).pop() ?? "").normalize("NFC")
    .replace(/[<>:"|?*\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "_")
    .replace(/^[. ]+|[. ]+$/g, "") || "download";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = "_" + name;
  if (name.length > 165) return name.slice(0, 165).replace(/[\uD800-\uDBFF]$/, "") + ".download";
  if (/\.(exe|bat|cmd|com|ps1|scr|msi|lnk|url|desktop|sh|command|app|dmg|pkg|js|vbs|hta|html?|svg|xhtml|webloc|reg|jar|apk)$/i.test(name)) name += ".download";
  return name;
}

async function newPair() {
  const keys = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  return { privateKey: keys.privateKey, share: encode(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey))) };
}

async function payloadKey(view: LanForwardTransfer, own: CryptoKey, peer: unknown, use: "encrypt" | "decrypt") {
  const external = await crypto.subtle.importKey("raw", point(peer), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: external }, own, 256));
  try {
    const material = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey({
      name: "HKDF", hash: "SHA-256", salt: encoder.encode("sidesend/fwd/v1:" + view.id),
      info: encoder.encode("payload:" + view.bytes),
    }, material, { name: "AES-GCM", length: 256 }, false, [use]);
  } finally { secret.fill(0); }
}

function frameCipher(view: LanForwardTransfer, sequence: number): AesGcmParams {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(8, sequence, false);
  const additionalData = encoder.encode(["sidesend/fwd/v1", view.id, view.bytes, sequence].join("\n"));
  return { name: "AES-GCM", iv, additionalData, tagLength: 128 };
}

function macKey(secret: unknown) {
  return crypto.subtle.importKey("raw", decode(secret, 32), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

async function pause(signal: AbortSignal, millis: number) {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, millis);
    function stop() { clearTimeout(timer); signal.removeEventListener("abort", stop); reject(new Error("stopped")); }
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
}

function remaining(view: LanForwardTransfer, sequence: number) {
  return Math.min(chunkBytes, view.bytes - (sequence - 1) * chunkBytes);
}

export class LanForward {
  private readonly peers = new Map<string, string>();
  private readonly jobs = new Map<string, Job>();
  private readonly opening = new Set<string>();
  private notice = "";
  private disposed = false;

  constructor(
    private readonly command: Command,
    private readonly byteRequest: ByteRequest,
    private readonly live: () => boolean,
    private readonly publish: () => void,
  ) {}

  private generation = 0;

  // Preserve completed saves. Abort unverified local jobs immediately and
  // invalidate any async file-selection work started before the interruption.
  interrupt() {
    this.generation++;
    for (const job of this.jobs.values()) this.stop(job, "failed");
  }

  get view(): LanForwardView {
    return {
      peers: [...this.peers].map(([id, key]) => ({ id, key })),
      transfers: [...this.jobs.values()].map(job => ({ ...job.view })),
      notice: this.notice,
    };
  }

  private assertJob(job: Job) {
    check(this.live() && !this.disposed && this.jobs.get(job.view.id) === job && !job.abort.signal.aborted && !finished(job.view.status));
  }

  private update(job: Job, patch: Partial<LanForwardTransfer>) {
    job.view = { ...job.view, ...patch };
    this.publish();
  }

  private cleanup(job: Job, download = false) {
    job.abort.abort();
    job.file = undefined;
    job.privateKey = undefined;
    job.offerShare = undefined;
    if (!download) {
      if (job.view.url) URL.revokeObjectURL(job.view.url);
      const destination = job.destination;
      job.destination = undefined;
      if (destination) void discardDestination(destination);
    }
  }

  private stop(job: Job, status: "failed" | "declined", notify = false) {
    if (finished(job.view.status)) return;
    this.cleanup(job);
    this.update(job, { status });
    if (notify && !this.disposed && this.live()) void this.command({ t: "fwd-cancel", id: job.view.id }).catch(() => {});
  }

  private complain(notice: string) {
    if (this.disposed) return;
    this.notice = notice;
    this.publish();
  }

  private makeRoom() {
    if (this.jobs.size < maxJobs) return true;
    for (const [id, job] of this.jobs) {
      if (finished(job.view.status) && !job.view.url) {
        this.jobs.delete(id);
        return true;
      }
    }
    return false;
  }

  private activeCount() {
    return [...this.jobs.values()].filter(job => !finished(job.view.status)).length + this.opening.size;
  }

  ready(id: string, key: string) {
    if (this.disposed || !this.live() || !validId(id) || !validId(key) ||
        [...this.peers].some(([peer, pair]) => peer !== id && pair === key)) return;
    const previous = this.peers.get(id);
    if (previous === key) return;
    if (previous) this.drop(id);
    if (this.peers.size >= 7) return;
    this.peers.set(id, key);
    this.publish();
  }

  drop(id: string) {
    if (!this.peers.delete(id)) return;
    for (const job of this.jobs.values()) if (job.view.peer === id) this.stop(job, "failed");
    this.publish();
  }

  dispose(keepVerified = false) {
    if (this.disposed && keepVerified) return;
    this.disposed = true;
    for (const [id, job] of this.jobs) {
      const keep = keepVerified && job.view.status === "received" && Boolean(job.view.url);
      this.cleanup(job, keep);
      if (!keep) this.jobs.delete(id);
    }
    this.peers.clear();
    this.opening.clear();
    this.notice = "";
    this.publish();
  }

  async offer(key: string, file: File) {
    if (this.disposed || !this.live()) return;
    const peer = [...this.peers].find(([, pair]) => pair === key)?.[0];
    if (!peer || file.webkitRelativePath || !byteCount(file.size)) return this.complain("无法发起请求。每份文件最多 64 MiB。");
    if (this.opening.has(key) || [...this.jobs.values()].some(job => job.pair === key && !finished(job.view.status)) ||
        this.activeCount() >= maxActive || !this.makeRoom()) {
      return this.complain("转发队列已满，请等现有传输完成。");
    }
    this.opening.add(key);
    const generation = this.generation;
    this.notice = "";
    let offered: string | undefined;
    try {
      const name = safeName(file.name);
      const material = await newPair();
      check(generation === this.generation && !this.disposed && this.live() && this.peers.get(peer) === key);
      const response = await this.command({ t: "fwd-offer", key, bytes: file.size, keyShare: material.share });
      if (response.t === "fwd-busy") return this.complain("房主中转队列已满，请稍后重试。");
      check(response.t === "fwd-offered" && validId(response.id));
      offered = response.id;
      check(generation === this.generation && !this.disposed && this.live() && this.peers.get(peer) === key && !this.jobs.has(offered) && this.makeRoom());
      this.jobs.set(offered, { abort: new AbortController(), pair: key, file, privateKey: material.privateKey,
        view: { id: offered, peer, direction: "outgoing", bytes: file.size, progress: 0, status: "waiting", name },
      });
      this.publish();
    } catch {
      if (generation === this.generation && offered && !this.disposed && this.live() && !this.jobs.has(offered)) {
        void this.command({ t: "fwd-cancel", id: offered }).catch(() => {});
      }
      this.complain(failure);
    } finally { this.opening.delete(key); }
  }

  event(message: Message) {
    if (this.disposed || !this.live()) return;
    const { t, id } = message;
    if (!validId(id)) return;
    if (t === "fwd-ready" && validId(message.key)) return this.ready(id, message.key);
    if (t === "fwd-offer") {
      const { peer, bytes, keyShare } = message;
      if (this.jobs.has(id) || !validId(peer)) return;
      const key = this.peers.get(peer);
      if (!key || !byteCount(bytes) || typeof keyShare !== "string" || this.activeCount() >= maxActive || !this.makeRoom()) {
        void this.command({ t: "fwd-answer", id, accept: false, keyShare: "" }).catch(() => {});
        return;
      }
      try { point(keyShare); } catch {
        void this.command({ t: "fwd-answer", id, accept: false, keyShare: "" }).catch(() => {});
        return;
      }
      this.jobs.set(id, { abort: new AbortController(), pair: key, offerShare: keyShare,
        view: { id, peer, direction: "incoming", bytes, progress: 0, status: "offered" },
      });
      this.publish();
      return;
    }
    const job = this.jobs.get(id);
    if (!job || finished(job.view.status)) return;
    if (t === "fwd-send" && job.view.direction === "outgoing" && job.view.status === "waiting") {
      this.update(job, { status: "sending" });
      void this.send(job, message.secret, message.keyShare);
    } else if (t === "fwd-result") {
      if (message.ok === true && job.view.direction === "outgoing" && job.view.status === "sending" && job.lastFrame) {
        this.cleanup(job);
        this.update(job, { status: "delivered", progress: job.view.bytes });
      } else if (message.ok === false) {
        this.stop(job, job.view.status === "waiting" && job.view.direction === "outgoing" ? "declined" : "failed");
      } else this.stop(job, "failed", true);
    }
  }

  async answer(id: string, accept: boolean) {
    const job = this.jobs.get(id);
    if (this.disposed || !this.live() || !job || job.view.direction !== "incoming" || job.view.status !== "offered") return;
    if (!accept) {
      this.stop(job, "declined");
      try { await this.command({ t: "fwd-answer", id, accept: false, keyShare: "" }); } catch { this.complain(failure); }
      return;
    }
    const allocated = [...this.jobs.values()].reduce((sum, other) => sum + (other.view.direction === "incoming" &&
      (other.view.status === "receiving" || other.view.status === "waiting" || other.view.status === "received") ? other.view.bytes : 0), 0);
    if (allocated + job.view.bytes > maxReceiveSpace) {
      this.complain("浏览器临时空间已满。请先保存已有文件并退出房间。");
      return;
    }
    this.update(job, { status: "waiting" });
    let admitted = false;
    try {
      const material = await newPair();
      const key = await payloadKey(job.view, material.privateKey, job.offerShare, "decrypt");
      this.assertJob(job);
      const destination = await openTemporaryDestination();
      if (job.abort.signal.aborted || this.disposed || !this.live()) {
        void discardDestination(destination);
        throw new Error("stopped");
      }
      job.destination = destination;
      const response = await this.command({ t: "fwd-answer", id, accept: true, keyShare: material.share });
      this.assertJob(job);
      check(response.t === "fwd-receive" && response.id === id);
      admitted = true;
      this.update(job, { status: "receiving" });
      await this.receive(job, key, response.secret, destination);
    } catch {
      if (finished(job.view.status) || this.disposed) return;
      const canFinish = admitted && job.allPulled;
      this.stop(job, "failed", !canFinish);
      if (canFinish && this.live()) void this.command({ t: "fwd-finish", id, ok: false }).catch(() => {});
      this.complain(failure);
    }
  }

  cancel(id: string) {
    const job = this.jobs.get(id);
    if (!job) return;
    if (job.view.status === "received") {
      this.cleanup(job);
      this.jobs.delete(id);
      this.publish();
    } else if (!this.disposed) this.stop(job, "failed", true);
  }

  private async frame(job: Job, secret: CryptoKey, op: "push" | "pull", n: number, data = "") {
    const matched = [job.view.id, op, n, data].join("\n");
    const mac = encode(new Uint8Array(await crypto.subtle.sign("HMAC", secret, encoder.encode("sidesend/fwd/v1\n" + matched))));
    const frame = { id: job.view.id, op, n, data, mac };
    const started = performance.now();
    // The helper's traffic budget counts both directions. Pace even the
    // success path so two fast local guests cannot exhaust it on a big file.
    await pause(job.abort.signal, minimumRequestInterval);
    while (performance.now() - started < blockDeadline) {
      this.assertJob(job);
      const reply = await this.byteRequest(frame, job.abort.signal);
      this.assertJob(job);
      if (reply.t !== "wait") {
        check(reply.t === (op === "push" ? "stored" : "chunk"));
        return reply;
      }
      await pause(job.abort.signal, blockPause);
    }
    throw new Error("frame-timeout");
  }

  private async send(job: Job, secret: unknown, peerKey: unknown) {
    try {
      const file = job.file;
      const own = job.privateKey;
      check(file && own);
      const [key, mac] = await Promise.all([payloadKey(job.view, own, peerKey, "encrypt"), macKey(secret)]);
      const checksum = sha256.create();
      const frames = Math.ceil(job.view.bytes / chunkBytes);
      // Nothing, including the file's name or hash, has crossed the network yet.
      // A new sender key and the receiver's accepted key are both required here.
      for (let n = 1; n <= frames; n++) {
        this.assertJob(job);
        const start = (n - 1) * chunkBytes;
        const block = new Uint8Array(await file.slice(start, start + remaining(job.view, n)).arrayBuffer());
        checksum.update(block);
      }
      const metadata = encoder.encode(JSON.stringify({ name: job.view.name, digest: bytesToHex(checksum.digest()), bytes: job.view.bytes }));
      check(metadata.length <= maxMetadata);
      for (let n = 0; n <= frames; n++) {
        this.assertJob(job);
        const start = (n - 1) * chunkBytes;
        const block = n === 0 ? metadata : new Uint8Array(await file.slice(start, start + remaining(job.view, n)).arrayBuffer());
        const data = await crypto.subtle.encrypt(frameCipher(job.view, n), key, block);
        if (n === frames) job.lastFrame = true;
        await this.frame(job, mac, "push", n, encode(new Uint8Array(data)));
        if (n > 0) this.update(job, { progress: start + block.length });
      }
      job.file = undefined;
      job.privateKey = undefined;
    } catch {
      if (!finished(job.view.status) && !this.disposed) {
        this.stop(job, "failed", true);
        this.complain(failure);
      }
    }
  }

  private async receive(job: Job, key: CryptoKey, secret: unknown, destination: Destination) {
    const mac = await macKey(secret);
    const meta = await this.frame(job, mac, "pull", 0);
    if (job.view.bytes === 0) job.allPulled = true;
    const header = await crypto.subtle.decrypt(frameCipher(job.view, 0), key, decode(meta.data, 17, maxMetadata + 16));
    const metadata = JSON.parse(decoder.decode(header));
    check(metadata && typeof metadata === "object" && Object.keys(metadata).length === 3 &&
      typeof metadata.name === "string" && typeof metadata.digest === "string" && /^[a-f0-9]{64}$/.test(metadata.digest) && metadata.bytes === job.view.bytes);
    const name = safeName(metadata.name);
    const checksum = sha256.create();
    const frames = Math.ceil(job.view.bytes / chunkBytes);
    let progress = 0;
    for (let n = 1; n <= frames; n++) {
      const reply = await this.frame(job, mac, "pull", n);
      if (n === frames) job.allPulled = true;
      const length = remaining(job.view, n);
      const block = new Uint8Array(await crypto.subtle.decrypt(frameCipher(job.view, n), key, decode(reply.data, length + 16)));
      check(block.length === length);
      this.assertJob(job);
      await destination.writer.write(block);
      this.assertJob(job);
      checksum.update(block);
      progress += block.length;
      this.update(job, { progress });
    }
    this.assertJob(job);
    check(progress === job.view.bytes && bytesToHex(checksum.digest()) === metadata.digest);
    await destination.writer.close();
    const file = await destination.handle.getFile();
    this.assertJob(job);
    check(file.size === progress);
    const receipt = await this.command({ t: "fwd-finish", id: job.view.id, ok: true });
    this.assertJob(job);
    check(receipt.t === "fwd-finished" && receipt.id === job.view.id);
    const url = URL.createObjectURL(file.slice(0, file.size, "application/octet-stream"));
    this.cleanup(job, true);
    this.update(job, { status: "received", name, url });
  }
}
