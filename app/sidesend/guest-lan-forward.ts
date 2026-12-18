import { validBasename, suggestedBasename } from "./transfer-name";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { validId } from "@/lib/sidesend-rtc.mjs";
import { TransferRate } from "./transfer-rate";
import { canChooseDestination } from "../lan-share/destination";

type Message = Record<string, unknown>;
type Direction = "incoming" | "outgoing";
type TransferStatus = "preparing" | "offered" | "choosing" | "committing" | "delivery-unknown" | "saved-unconfirmed" | "waiting" | "sending" | "receiving" | "received" | "delivered" | "declined" | "failed";
export type LanForwardTransfer = {
  speedBps?: number; lastProgressAt?: number;
  id: string; peer: string; direction: Direction; bytes: number; progress: number; status: TransferStatus; name?: string; sourceName?: string;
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
  offerShare?: string;        // the sender's one-transfer public key
  recipientShare?: string;    // chosen exactly once for this offer
  sealedHeader?: string;      // identical authenticated frame 0 in both phases
  headerStarted?: boolean;
  writer?: FileSystemWritableFileStream;
  receiptLost?: boolean;
  lastFrame?: boolean;
  rate?: TransferRate;
  lastPaint?: number;
};
type Command = (message: Message) => Promise<Message>;
type ByteRequest = (message: Message, signal: AbortSignal) => Promise<Message>;

const chunkBytes = 512 * 1024;
const maxJobs = 24;
const maxActive = 4;
const maxMetadata = 1024;

const blockDeadline = 30_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const finished = (status: TransferStatus) => ["received", "saved-unconfirmed", "delivery-unknown", "delivered", "declined", "failed"].includes(status);
const failure = "传输未完成，未提交新内容。请重新发送并选择保存位置。";

function check(value: unknown): asserts value {
  if (!value) throw new Error("invalid-forward");
}

function byteCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function encode(bytes: Uint8Array) {
  const modern = bytes as Uint8Array & { toBase64?(options: {alphabet: string; omitPadding: boolean}): string };
  if (modern.toBase64) return modern.toBase64({ alphabet: "base64url", omitPadding: true });
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decode(value: unknown, min: number, max = min) {
  check(typeof value === "string" && value.length <= Math.ceil(max * 4 / 3) && /^[A-Za-z0-9_-]+$/.test(value));
  const modern = Uint8Array as typeof Uint8Array & {
    fromBase64?(value: string, opts: { alphabet: string }): Uint8Array<ArrayBuffer>;
  };
  const raw = modern.fromBase64 ? modern.fromBase64(value, { alphabet: "base64url" }) : Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), byte => byte.charCodeAt(0));
  check(raw.length >= min && raw.length <= max && encode(raw) === value);
  return raw;
}

function point(share: unknown) {
  const raw = decode(share, 65);
  check(raw[0] === 4);
  return raw;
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
    // Separate per-transfer keys into epochs so long streams never wrap a GCM
    // nonce or put an unbounded number of blocks under the same AES key.
    const salt = encoder.encode("sidesend/disk/v4:" + view.id);
    let epoch = -1;
    let cached: CryptoKey | undefined;
    return async (n: number) => {
      const next = Math.floor(n / 65_536);
      if (next !== epoch || !cached) {
        cached = await crypto.subtle.deriveKey({
          name: "HKDF", hash: "SHA-256", salt, info: encoder.encode("payload:" + view.bytes + ":" + next),
        }, material, { name: "AES-GCM", length: 256 }, false, [use]);
        epoch = next;
      }
      return cached;
    };
  } finally { secret.fill(0); }
}

function frameCipher(view: LanForwardTransfer, sequence: number): AesGcmParams {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setBigUint64(4, BigInt(sequence), false);
  const additionalData = encoder.encode(["sidesend/disk/v4", view.id, view.bytes, sequence].join("\n"));
  return { name: "AES-GCM", iv, additionalData, tagLength: 128 };
}

function macKey(secret: unknown) {
  return crypto.subtle.importKey("raw", decode(secret, 32), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

function remaining(view: LanForwardTransfer, sequence: number) {
  return Math.min(chunkBytes, view.bytes - (sequence - 1) * chunkBytes);
}

export class LanForward {
  private readonly peers = new Map<string, string>();
  private readonly jobs = new Map<string, Job>();
  private readonly opening = new Set<string>();
  private readonly targets = new Map<string, FileSystemFileHandle>();
  private targetCheck = Promise.resolve();
  private notice = "";
  private disposed = false;

  constructor(
    private readonly command: Command,
    private readonly byteRequest: ByteRequest,
    private readonly live: () => boolean,
    private readonly publish: () => void,
  ) {}

  private generation = 0;

  // Serialise identity checks, not writes. A browser that ignores exclusive
  // mode still cannot open another writer on the same path in this session.
  private async reserveTarget(job: Job, handle: FileSystemFileHandle) {
    const previous = this.targetCheck;
    let unlock!: () => void;
    this.targetCheck = new Promise<void>(done => { unlock = done; });
    await previous;
    try {
      this.assertJob(job);
      for (const existing of this.targets.values()) {
        if (existing === handle || await handle.isSameEntry(existing)) throw new DOMException("Destination busy", "NoModificationAllowedError");
      }
      this.assertJob(job);
      this.targets.set(job.view.id, handle);
    } finally { unlock(); }
  }

  // Preserve completed saves. Abort unverified local jobs immediately and
  // invalidate any async file-selection work started before the interruption.
  interrupt() {
    this.generation++;
    for (const job of this.jobs.values()) this.stop(job, "failed");
  }

  get view(): LanForwardView {
    return {
      peers: [...this.peers].map(([id, key]) => ({ id, key })),
      transfers: [...this.jobs.values()].filter(job => job.view.status !== "preparing").map(job => ({
        ...job.view,
        ...(job.rate && (job.view.status === "receiving" || job.view.status === "sending")
          ? job.rate.snapshot(performance.now()) : {}),
      })),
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

  // Updates come from completed disk writes, or from their authenticated pull
  // acknowledgement, never from bytes prepared, encrypted or queued. Throttle
  // paints (not the transfer) while retaining the latest measured progress.
  private progress(job: Job, bytes: number) {
    if (bytes <= job.view.progress) return;
    const now = performance.now();
    job.rate?.note(bytes, now);
    job.view = { ...job.view, progress: bytes };
    if (now - (job.lastPaint ?? -Infinity) >= 100 || bytes === job.view.bytes) {
      job.lastPaint = now;
      this.publish();
    }
  }

  private cleanup(job: Job) {
    job.abort.abort();
    job.file = undefined;
    job.privateKey = undefined;
    job.offerShare = undefined;
    job.sealedHeader = undefined;
    job.recipientShare = undefined;
    const writer = job.writer;
    job.writer = undefined;
    if (writer) void writer.abort().catch(() => {});
  }

  private stop(job: Job, status: "failed" | "declined", notify = false) {
    if (finished(job.view.status)) return;
    if (job.view.status === "committing") {
      // Once close() starts, it is the OS transaction owner. Its resolved
      // status (not a simultaneous network interruption) decides local success.
      job.receiptLost = true;
      return;
    }
    this.cleanup(job);
    this.update(job, { status: job.view.direction === "outgoing" && job.lastFrame ? "delivery-unknown" : status });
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
      if (finished(job.view.status)) {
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
      if (job.view.status === "committing") job.receiptLost = true;
      else if (job.view.direction === "outgoing" && job.lastFrame && !finished(job.view.status)) this.stop(job, "failed");
      else this.cleanup(job);
      const keep = keepVerified && ["received", "committing", "delivery-unknown", "saved-unconfirmed"].includes(job.view.status);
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
    if (!peer || file.webkitRelativePath || !byteCount(file.size)) return this.complain("无法发起请求。请选择一个普通文件。");
    if (this.opening.has(key) || [...this.jobs.values()].some(job => job.pair === key && !finished(job.view.status)) ||
        this.activeCount() >= maxActive || !this.makeRoom()) {
      return this.complain("转发队列已满，请等现有传输完成。");
    }
    this.opening.add(key);
    const generation = this.generation;
    this.notice = "";
    let offered: string | undefined;
    try {
      const name = file.name;
      if (!validBasename(name) || encoder.encode(JSON.stringify({ name, bytes: file.size })).length > maxMetadata) {
        return this.complain("无法安全使用这个文件名。请先在发送设备上重命名，再重新选择。");
      }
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
      const job: Job = { abort: new AbortController(), pair: key, offerShare: keyShare,
        view: { id, peer, direction: "incoming", bytes, progress: 0, status: "preparing" } };
      this.jobs.set(id, job);
      void this.prepareHeader(job);
      return;
    }
    const job = this.jobs.get(id);
    if (!job) return;
    // A real host-authenticated positive receipt can arrive after local cancel
    // or reconnection. Reconcile the existing row without re-sending any data.
    if (t === "fwd-result" && message.ok === true && Object.keys(message).length === 3 &&
        job.view.direction === "outgoing" && job.view.status === "delivery-unknown" && job.lastFrame) {
      return this.update(job, { status: "delivered", progress: job.view.bytes });
    }
    if (finished(job.view.status)) return;
    if (t === "fwd-name-key" && job.view.direction === "outgoing" && job.view.status === "waiting" && !job.headerStarted) {
      job.headerStarted = true;
      void this.sealHeader(job, message.keyShare);
      return;
    }
    if (t === "fwd-name" && job.view.direction === "incoming" && job.view.status === "preparing" && !job.headerStarted) {
      job.headerStarted = true;
      void this.openHeader(job, message.data);
      return;
    }
    if (t === "fwd-send" && job.view.direction === "outgoing" && job.view.status === "waiting") {
      job.rate = new TransferRate(performance.now());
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

  private async prepareHeader(job: Job) {
    try {
      const keys = await newPair();
      this.assertJob(job);
      job.privateKey = keys.privateKey;
      job.recipientShare = keys.share;
      const reply = await this.command({ t: "fwd-name-key", id: job.view.id, keyShare: keys.share });
      check(reply.t === "pong");
    } catch { this.stop(job, "failed", true); }
  }

  private async sealHeader(job: Job, peer: unknown) {
    try {
      check(job.privateKey && typeof peer === "string" && validBasename(job.view.name));
      const key = await payloadKey(job.view, job.privateKey, peer, "encrypt");
      const bytes = encoder.encode(JSON.stringify({ name: job.view.name, bytes: job.view.bytes }));
      check(bytes.length <= maxMetadata);
      // Seal frame zero once. The data stream replays these exact ciphertext
      // bytes; it never encrypts a second plaintext with the same nonce/key.
      const header = encode(new Uint8Array(await crypto.subtle.encrypt(frameCipher(job.view, 0), await key(0), bytes)));
      this.assertJob(job);
      job.sealedHeader = header;
      job.recipientShare = peer;
      const reply = await this.command({ t: "fwd-name", id: job.view.id, data: header });
      check(reply.t === "pong");
    } catch { this.stop(job, "failed", true); }
  }

  private async openHeader(job: Job, data: unknown) {
    try {
      check(job.privateKey && typeof data === "string");
      const key = await payloadKey(job.view, job.privateKey, job.offerShare, "decrypt");
      const raw = await crypto.subtle.decrypt(frameCipher(job.view, 0), await key(0), decode(data, 17, maxMetadata + 16));
      const meta = JSON.parse(decoder.decode(raw));
      check(meta && Object.keys(meta).length === 2 && validBasename(meta.name) && meta.bytes === job.view.bytes);
      this.assertJob(job);
      job.sealedHeader = data;
      this.update(job, { status: "offered", sourceName: meta.name });
    } catch { this.stop(job, "failed", true); }
  }

  async answer(id: string, accept: boolean) {
    const job = this.jobs.get(id);
    if (this.disposed || !this.live() || !job || job.view.direction !== "incoming" || job.view.status !== "offered") return;
    if (!accept) {
      this.stop(job, "declined");
      try { await this.command({ t: "fwd-answer", id, accept: false, keyShare: "" }); } catch { this.complain(failure); }
      return;
    }
    if (!canChooseDestination()) {
      this.complain("此浏览器无法选择保存位置。请换用支持直接写入文件的浏览器接收。");
      return;
    }
    this.update(job, { status: "choosing" });
    let sentAnswer = false;
    try {
      // Must be the first awaited operation from the receiver's trusted click.
      // Pre-authenticated metadata is ready before the offer button is shown.
      // Don't await a network call here: the picker needs this user activation.
      check(validBasename(job.view.sourceName));
      const handle = await window.showSaveFilePicker({ suggestedName: suggestedBasename(job.view.sourceName) });
      this.assertJob(job);
      await this.reserveTarget(job, handle);
      this.assertJob(job);
      const options = { keepExistingData: false, mode: "exclusive" as const };
      const writer = await handle.createWritable(options);
      if (job.abort.signal.aborted || this.disposed || !this.live()) {
        await writer.abort().catch(() => {});
        return;
      }
      job.writer = writer;
      this.update(job, { status: "waiting" });
      check(job.privateKey && job.recipientShare && job.sealedHeader);
      const key = await payloadKey(job.view, job.privateKey, job.offerShare, "decrypt");
      this.assertJob(job);
      sentAnswer = true;
      const response = await this.command({ t: "fwd-answer", id, accept: true, keyShare: job.recipientShare });
      this.assertJob(job);
      check(response.t === "fwd-receive" && response.id === id);
      job.rate = new TransferRate(performance.now());
      this.update(job, { status: "receiving" });
      await this.receive(job, key, response.secret, writer, handle.name);
    } catch (error) {
      if (finished(job.view.status) || this.disposed) return;
      const skipped = !sentAnswer && error instanceof DOMException && error.name === "AbortError";
      this.stop(job, skipped ? "declined" : "failed", sentAnswer);
      if (!sentAnswer && this.live()) {
        await this.command({ t: "fwd-answer", id, accept: false, keyShare: "" }).catch(() => {});
      }
      if (!skipped) this.complain(error instanceof DOMException && error.name === "NoModificationAllowedError"
        ? "这个保存位置正在使用中。请让对方重新发送，然后选择其他文件。" : failure);
    } finally { this.targets.delete(id); }
  }

  cancel(id: string) {
    const job = this.jobs.get(id);
    if (!job) return;
    if (finished(job.view.status)) {
      this.jobs.delete(id);
      this.publish();
    } else if (!this.disposed && job.view.status !== "committing") this.stop(job, "failed", true);
  }

  private async frame(job: Job, secret: CryptoKey, op: "push" | "pull", n: number, data = "") {
    const matched = [job.view.id, op, n, data].join("\n");
    const mac = encode(new Uint8Array(await crypto.subtle.sign("HMAC", secret, encoder.encode("sidesend/fwd/v1\n" + matched))));
    const frame = { id: job.view.id, op, n, data, mac };
    const started = performance.now();
    // v4 pairs authenticated requests on the LAN helper. A successful frame
    // has no fixed sleep. Only an explicit no-consumption wait can be retried.
    while (performance.now() - started < blockDeadline) {
      this.assertJob(job);
      const reply = await this.byteRequest(frame, job.abort.signal);
      this.assertJob(job);
      if (reply.t !== "wait") {
        check(reply.t === (op === "push" ? "stored" : "chunk"));
        return reply;
      }
      check(Object.keys(reply).length === 1);
    }
    throw new Error("frame-timeout");
  }

  private async send(job: Job, secret: unknown, peerKey: unknown) {
    try {
      const file = job.file;
      const own = job.privateKey;
      check(file && own && job.sealedHeader && typeof peerKey === "string" && peerKey === job.recipientShare);
      const [key, mac] = await Promise.all([payloadKey(job.view, own, peerKey, "encrypt"), macKey(secret)]);
      const checksum = sha256.create();
      const frames = Math.ceil(job.view.bytes / chunkBytes);
      // One source pass. The authenticated SHA trailer follows all data so
      // large senders never need to pre-hash, reread, or buffer the file.
      const header = job.sealedHeader;
      for (let n = 0; n <= frames + 1; n++) {
        this.assertJob(job);
        const start = (n - 1) * chunkBytes;
        let wireData = header;
        if (n > 0) {
          let block: Uint8Array<ArrayBuffer>;
          if (n > frames) block = Uint8Array.from(checksum.digest());
          else {
            const length = remaining(job.view, n);
            block = new Uint8Array(await file.slice(start, start + length).arrayBuffer());
            check(block.length === length);
            checksum.update(block);
          }
          wireData = encode(new Uint8Array(await crypto.subtle.encrypt(frameCipher(job.view, n), await key(n), block)));
        }
        if (n === frames + 1) job.lastFrame = true;
        const ack = await this.frame(job, mac, "push", n, wireData);
        const written = Math.min(job.view.bytes, Math.max(0, n - 1) * chunkBytes);
        // The trusted room host attests it received the recipient's authenticated
        // pull for n, sent only after writing frames through n−1. Bind the ACK
        // to this transfer and sequence; it is not a final save receipt.
        check(Object.keys(ack).length === 3 && ack.written === written);
        const claim = encoder.encode(["sidesend/fwd/v4/written", job.view.id, n, written].join("\n"));
        check(await crypto.subtle.verify("HMAC", mac, decode(ack.proof, 32), claim));
        this.assertJob(job);
        this.progress(job, written);
      }
      job.file = undefined;
      job.privateKey = undefined;
    } catch {
      if (!finished(job.view.status) && !this.disposed) {
        this.stop(job, "failed", true);
        if (!job.lastFrame) this.complain(failure);
      }
    }
  }

  private async receive(job: Job, key: Awaited<ReturnType<typeof payloadKey>>, secret: unknown, writer: FileSystemWritableFileStream, chosenName: string) {
    const mac = await macKey(secret);
    const meta = await this.frame(job, mac, "pull", 0);
    // Must match the identical encrypted header already authenticated for this
    // offer and suggested in the picker, before writing even one file byte.
    check(typeof meta.data === "string" && meta.data === job.sealedHeader);
    const checksum = sha256.create();
    const frames = Math.ceil(job.view.bytes / chunkBytes);
    let progress = 0;
    for (let n = 1; n <= frames; n++) {
      const reply = await this.frame(job, mac, "pull", n);
      const length = remaining(job.view, n);
      const block = new Uint8Array(await crypto.subtle.decrypt(frameCipher(job.view, n), await key(n), decode(reply.data, length + 16)));
      check(block.length === length);
      this.assertJob(job);
      // Await disk backpressure before pulling the next encrypted chunk.
      await writer.write(block);
      this.assertJob(job);
      checksum.update(block);
      progress += block.length;
      this.progress(job, progress);
    }
    const end = await this.frame(job, mac, "pull", frames + 1);
    const digest = new Uint8Array(await crypto.subtle.decrypt(frameCipher(job.view, frames + 1), await key(frames + 1), decode(end.data, 48)));
    check(progress === job.view.bytes && bytesToHex(checksum.digest()) === bytesToHex(digest));
    this.assertJob(job);
    this.update(job, { status: "committing" });
    try {
      await writer.close();
    } catch {
      // Never delete the selected path: it might be a pre-existing user file.
      // Abort the uncommitted writable; a picker-created empty entry can remain.
      this.cleanup(job);
      this.update(job, { status: "failed" });
      if (!this.disposed && this.live()) await this.command({ t: "fwd-finish", id: job.view.id, ok: false }).catch(() => {});
      this.complain("无法完成写入。请检查目标位置的权限与剩余空间，再重新发送。");
      return;
    }
    job.writer = undefined;
    let confirmed = false;
    if (!job.receiptLost && !this.disposed && this.live()) {
      try {
        const ack = await this.command({ t: "fwd-finish", id: job.view.id, ok: true });
        confirmed = ack.t === "fwd-finished" && ack.id === job.view.id;
      } catch { /* A lost ACK must not undo or conceal a verified local save. */ }
    }
    this.cleanup(job);
    this.update(job, { status: confirmed ? "received" : "saved-unconfirmed", name: chosenName });
  }
}
