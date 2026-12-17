import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { discardDestination, openDestination, openTemporaryDestination, type Destination } from "./destination";

export const fileLimit = 64 * 1024 * 1024;
const chunkSize = 16 * 1024;
const bufferedLimit = 512 * 1024;
const bufferedLow = 128 * 1024;
const progressInterval = 300;
const writeSize = 256 * 1024;
const receiveWindow = 2 * writeSize;
const idBytes = 36;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hash = /^[a-f0-9]{64}$/;
function cleanName(name: string) {
  const filename = Array.from(name.slice(0, 180), char =>
    char === "/" || char === "\\" || char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? "_" : char);
  return filename.join("").trim() || "download";
}

type Message = { id: string; text: string; mine: boolean; delivered: boolean };
export type ChatEntry = Message | { id: string; mine: boolean; file: Transfer };
type FilePhase = "offered" | "sending" | "receiving" | "received" | "declined" | "cancelled" | "failed";
export type Transfer = {
  id: string; name: string; size: number; phase: FilePhase; bytes: number; url?: string; preview?: string;
  rate?: number; sampledAt?: number; choosing?: boolean;
};
type Incoming = {
  view: Transfer;
  digest: string;
  checksum: ReturnType<typeof sha256.create>;
  queue: Promise<void>;
  block: Uint8Array<ArrayBuffer>;
  used: number;
  arrived: number;
  sampledBytes: number;
  destination?: Destination;
  checking?: boolean;
};
type Outgoing = {
  file: File;
  digest: string;
  abort: AbortController;
  confirmed: number;
  resume?: () => void;
};
export type ChatView = {
  messages: ChatEntry[];
  incoming?: Transfer;
  outgoing?: Transfer;
  preparing?: boolean;
  paused?: boolean;
  note: string;
};

// Use only passive media formats and a fixed MIME type for blob URLs.
const previewTypes: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  webp: "image/webp", gif: "image/gif", avif: "image/avif",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime",
  mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg", aac: "audio/aac",
};

export function mediaType(name: string): string | undefined {
  const extension = name.includes(".") ? name.split(".").at(-1)?.toLowerCase() : undefined;
  return extension && Object.hasOwn(previewTypes, extension) ? previewTypes[extension] : undefined;
}

async function digest(file: File, signal: AbortSignal) {
  const checksum = sha256.create();
  const reader = file.stream().getReader();
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) return bytesToHex(checksum.digest());
      checksum.update(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function discardIncoming(file?: Incoming) {
  if (file?.destination) void discardDestination(file.destination);
}

function withProgress(transfer: Transfer, bytes: number, previousBytes: number, now: number): Transfer {
  const elapsed = now - (transfer.sampledAt ?? now);
  const rate = elapsed > 0 ? (bytes - previousBytes) * 1000 / elapsed : 0;
  return { ...transfer, bytes, rate, sampledAt: now };
}

function waitForBuffer(channel: RTCDataChannel, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const done = () => {
      channel.removeEventListener("bufferedamountlow", done);
      channel.removeEventListener("close", done);
      signal.removeEventListener("abort", done);
      resolve();
    };
    channel.addEventListener("bufferedamountlow", done);
    channel.addEventListener("close", done);
    signal.addEventListener("abort", done);
    if (signal.aborted || channel.readyState !== "open" || channel.bufferedAmount <= bufferedLow) done();
  });
}

export class PeerChat {
  private view: ChatView = { messages: [], note: "" };
  private incoming?: Incoming;
  private outgoing?: Outgoing;
  private closed = false;
  private pausedUntil?: Promise<void>;
  private resume?: () => void;
  private readonly previews = new Set<string>();
  private readonly savedTemporary = new Set<Destination>();

  private preview(file: File, type: string) {
    const url = URL.createObjectURL(file.slice(0, file.size, type));
    this.previews.add(url);
    return url;
  }

  constructor(
    private readonly channel: RTCDataChannel,
    private readonly publish: (view: ChatView) => void,
    private readonly onDisconnect: () => void,
    // Optional SideSend profile. Existing QR peers still exchange the digest in the offer.
    private readonly room?: { live: () => boolean; safeName: (name: string) => string },
  ) {
    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = bufferedLow;
    channel.onmessage = ({ data }) => {
      if (this.closed || (this.room && !this.room.live())) return;
      if (data instanceof ArrayBuffer) this.binary(data);
      else if (typeof data === "string" && data.length <= 32_768) {
        try { this.control(JSON.parse(data)); } catch { /* Ignore invalid peer messages. */ }
      }
    };
  }

  setPaused(paused: boolean) {
    if (this.closed || paused === !!this.pausedUntil) return;
    if (paused) this.pausedUntil = new Promise(resolve => { this.resume = resolve; });
    else this.resumeSending();
    this.update({ paused });
  }

  private resumeSending() {
    this.pausedUntil = undefined;
    this.resume?.();
    this.resume = undefined;
  }

  release(notify: boolean) {
    if (notify) this.send({ type: "disconnect" });
    this.closed = true;
    this.resumeSending();
    this.channel.onmessage = null;
    const interrupted = [this.view.incoming, this.view.outgoing].some(file =>
      file && ["offered", "receiving", "sending"].includes(file.phase));
    if (this.incoming?.view.phase !== "received") discardIncoming(this.incoming);
    for (const url of this.previews) URL.revokeObjectURL(url);
    this.previews.clear();
    for (const destination of this.savedTemporary) void discardDestination(destination);
    this.savedTemporary.clear();
    this.incoming = undefined;
    this.stopOutgoing();
    this.view = { messages: [], note: "" };
    return interrupted;
  }

  private update(patch: Partial<ChatView>) {
    if (this.closed) return;
    const file = patch.incoming ?? patch.outgoing;
    if (file) {
      const mine = !!patch.outgoing;
      const entry = { id: file.id, mine, file };
      const messages = this.view.messages;
      patch.messages = messages.some(item => "file" in item && item.id === file.id && item.mine === mine)
        ? messages.map(item => "file" in item && item.id === file.id && item.mine === mine ? entry : item)
        : [...messages, entry];
    }
    this.view = { ...this.view, ...patch };
    this.publish(this.view);
  }

  private send(data: object) {
    if (this.closed || this.channel.readyState !== "open" || (this.room && !this.room.live())) return false;
    try { this.channel.send(JSON.stringify(data)); return true; } catch { return false; }
  }

  text(value: string) {
    if (this.pausedUntil || !value.trim() || value.length > 4000) return false;
    const messageId = crypto.randomUUID();
    if (!this.send({ type: "text", id: messageId, text: value })) return false;
    this.update({ messages: [...this.view.messages, { id: messageId, text: value, mine: true, delivered: false }] });
    return true;
  }

  async offer(file: File) {
    if (this.closed || this.pausedUntil || this.outgoing) return;
    if (file.size > fileLimit) { this.update({ note: "此版本每份文件最多 64 MiB。" }); return; }
    const pending: Outgoing = { file, digest: "", abort: new AbortController(), confirmed: 0 };
    this.outgoing = pending;
    this.update({ preparing: true, note: "" });
    try {
      pending.digest = await digest(file, pending.abort.signal);
      while (this.pausedUntil && this.outgoing === pending) await this.pausedUntil;
      if (this.outgoing !== pending) return;
      const transfer = { id: crypto.randomUUID(), name: cleanName(file.name), size: file.size };
      const offer = this.room ? { id: transfer.id, size: transfer.size } : { ...transfer, digest: pending.digest };
      if (!this.send({ type: "offer", ...offer })) throw new Error("disconnected");
      this.update({ outgoing: { ...transfer, phase: "offered", bytes: 0 }, preparing: false, note: "" });
    } catch {
      if (this.outgoing === pending) this.outgoing = undefined;
      this.update({ preparing: false, note: "无法准备文件，请重新选择。" });
    }
  }

  async acceptFile(accepted: boolean) {
    const incoming = this.incoming;
    if (this.pausedUntil || !incoming || incoming.view.phase !== "offered") return;
    if (!accepted) {
      this.send({ type: "file-answer", id: incoming.view.id, accepted: false });
      this.inPhase("declined");
      return;
    }
    if (incoming.view.choosing) return;
    incoming.view = { ...incoming.view, choosing: true };
    this.update({ incoming: incoming.view, note: "" });
    try {
      const destination = this.room ? await openTemporaryDestination() : await openDestination(incoming.view.name);
      if (this.incoming !== incoming || incoming.view.phase !== "offered") {
        void discardDestination(destination);
        return;
      }
      incoming.destination = destination;
      while (this.pausedUntil && this.incoming === incoming && incoming.view.phase === "offered") await this.pausedUntil;
      if (this.incoming !== incoming || incoming.view.phase !== "offered") return;
      if (!this.send({ type: "file-answer", id: incoming.view.id, accepted: true, window: receiveWindow })) {
        this.inPhase("failed");
        return;
      }
      this.inPhase("receiving");
    } catch (error) {
      if (this.incoming !== incoming || incoming.view.phase !== "offered") return;
      incoming.view = { ...incoming.view, choosing: false };
      this.update({ incoming: incoming.view, note: error instanceof DOMException && error.name === "AbortError"
        ? "已取消选择保存位置。" : "无法打开保存位置。请重试或换用支持文件写入的浏览器。" });
    }
  }

  cancelFile(direction: "incoming" | "outgoing") {
    if (this.pausedUntil) return;
    const transfer = this.view[direction];
    if (!transfer || !["offered", "sending", "receiving"].includes(transfer.phase)) return;
    this.send({ type: "cancel", id: transfer.id });
    if (direction === "incoming") this.inPhase("cancelled");
    else this.outPhase("cancelled");
  }

  private inPhase(phase: FilePhase) {
    const file = this.incoming;
    if (!file) return;
    file.view = { ...file.view, phase, choosing: false,
      sampledAt: phase === "receiving" ? performance.now() : file.view.sampledAt };
    if (phase !== "receiving" && phase !== "received") discardIncoming(file);
    this.update({ incoming: file.view });
  }

  private stopOutgoing() {
    const pending = this.outgoing;
    this.outgoing = undefined;
    pending?.abort.abort();
    pending?.resume?.();
  }

  private outPhase(phase: FilePhase) {
    const transfer = this.view.outgoing;
    const type = phase === "received" && transfer ? mediaType(transfer.name) : undefined;
    const preview = type && this.outgoing ? this.preview(this.outgoing.file, type) : undefined;
    if (phase !== "sending") this.stopOutgoing();
    if (transfer) this.update({
      outgoing: { ...transfer, phase, preview,
        bytes: phase === "received" ? transfer.size : transfer.bytes,
        sampledAt: phase === "sending" ? performance.now() : transfer.sampledAt },
    });
  }

  private control(input: unknown) {
    if (!input || typeof input !== "object") return;
    const data = input as Record<string, unknown>;
    if (data.type === "disconnect") {
      this.onDisconnect();
      return;
    }
    const messageId = data.id;
    if (this.closed || typeof messageId !== "string" || !id.test(messageId)) return;
    const transfer = this.view.outgoing;
    if (data.type === "text" && typeof data.text === "string" && data.text.length <= 4000) {
      if (!this.view.messages.some(message => !("file" in message) && message.id === messageId && !message.mine)) {
        this.update({ messages: [...this.view.messages, { id: messageId, text: data.text, mine: false, delivered: true }] });
      }
      this.send({ type: "receipt", id: messageId });
    } else if (data.type === "receipt") {
      this.update({ messages: this.view.messages.map(message => !("file" in message) && message.id === messageId && message.mine ? { ...message, delivered: true } : message) });
    } else if (data.type === "offer" && typeof data.size === "number" &&
      Number.isSafeInteger(data.size) && data.size >= 0 && data.size <= fileLimit &&
      (this.room ? data.digest === undefined && data.name === undefined :
        typeof data.name === "string" && typeof data.digest === "string" && hash.test(data.digest))) {
      if (this.incoming && ["offered", "receiving"].includes(this.incoming.view.phase)) {
        this.send({ type: "file-answer", id: messageId, accepted: false });
        return;
      }
      if (this.incoming?.view.phase !== "received") discardIncoming(this.incoming);
      this.incoming = { digest: typeof data.digest === "string" ? data.digest : "", checksum: sha256.create(), queue: Promise.resolve(),
        block: new Uint8Array(writeSize), used: 0, arrived: 0, sampledBytes: 0,
        view: { id: messageId, name: typeof data.name === "string" ? cleanName(data.name) : "1 个文件", size: data.size, bytes: 0, phase: "offered" } };
      this.update({ incoming: this.incoming.view });
    } else if (data.type === "file-answer" && transfer?.id === messageId && transfer.phase === "offered" && this.outgoing) {
      if (data.accepted === true) {
        const window = typeof data.window === "number" && Number.isSafeInteger(data.window) && data.window >= chunkSize ? data.window : Infinity;
        void this.pump(transfer, this.outgoing, window);
      }
      else this.outPhase("declined");
    } else if (data.type === "file-end" && this.incoming?.view.id === messageId) {
      if (this.room) {
        if (this.incoming.view.phase !== "receiving" || this.incoming.checking) return;
        if (typeof data.digest !== "string" || !hash.test(data.digest) || typeof data.name !== "string" ||
            data.name.length > 180) return this.failIncoming(this.incoming);
        this.incoming.digest = data.digest;
        this.incoming.view = { ...this.incoming.view, name: this.room.safeName(data.name) };
      }
      void this.finish(this.incoming);
    } else if (data.type === "file-progress" && transfer?.id === messageId && transfer.phase === "sending" &&
      this.outgoing && typeof data.bytes === "number" && Number.isSafeInteger(data.bytes) &&
      data.bytes > this.outgoing.confirmed && data.bytes <= transfer.size) {
      const pending = this.outgoing;
      pending.confirmed = data.bytes;
      const now = performance.now();
      if (data.bytes === transfer.size || now - (transfer.sampledAt ?? now) >= progressInterval) {
        this.update({ outgoing: withProgress(transfer, data.bytes, transfer.bytes, now) });
      }
      pending.resume?.();
    } else if (data.type === "file-receipt" && transfer?.id === messageId && transfer.phase === "sending") {
      this.outPhase(data.ok === true ? "received" : "failed");
    } else if (data.type === "cancel") {
      if (transfer?.id === messageId && ["offered", "sending"].includes(transfer.phase)) this.outPhase("cancelled");
      if (this.incoming?.view.id === messageId && ["offered", "receiving"].includes(this.incoming.view.phase)) this.inPhase("cancelled");
    }
  }

  private failIncoming(file: Incoming) {
    if (this.incoming !== file || file.view.phase !== "receiving") return;
    this.inPhase("failed");
    this.send({ type: "cancel", id: file.view.id });
  }

  private binary(chunk: ArrayBuffer) {
    const file = this.incoming;
    if (!file || file.view.phase !== "receiving" || file.checking) return;
    if (chunk.byteLength <= idBytes || decoder.decode(new Uint8Array(chunk, 0, idBytes)) !== file.view.id) return;
    const payload = new Uint8Array(chunk, idBytes);
    if (payload.byteLength !== Math.min(chunkSize, file.view.size - file.arrived) ||
      file.arrived + payload.byteLength - file.view.bytes > receiveWindow) {
      this.failIncoming(file);
      return;
    }
    file.block.set(payload, file.used);
    file.used += payload.byteLength;
    file.arrived += payload.byteLength;
    if (file.used === writeSize || file.arrived === file.view.size) this.flush(file);
  }

  private flush(file: Incoming) {
    const destination = file.destination;
    if (!destination) return;
    const block = file.block.subarray(0, file.used);
    file.block = new Uint8Array(writeSize);
    file.used = 0;
    file.queue = file.queue.then(async () => {
      if (this.incoming !== file || file.view.phase !== "receiving") return;
      await destination.writer.write(block);
      if (this.incoming !== file || file.view.phase !== "receiving") return;
      file.checksum.update(block);
      const bytes = file.view.bytes + block.byteLength;
      const now = performance.now();
      if (bytes === file.view.size || now - (file.view.sampledAt ?? now) >= progressInterval) {
        file.view = withProgress(file.view, bytes, file.sampledBytes, now);
        file.sampledBytes = bytes;
        this.update({ incoming: file.view });
      } else file.view = { ...file.view, bytes };
      this.send({ type: "file-progress", id: file.view.id, bytes });
    }).catch(() => this.failIncoming(file));
  }

  private async finish(file: Incoming) {
    const destination = file.destination;
    if (!destination || file.view.phase !== "receiving" || file.checking) return;
    file.checking = true;
    try {
      await file.queue;
      if (this.incoming !== file || file.view.phase !== "receiving") return;
      if (this.room && !this.room.live()) return;
      if (file.view.bytes !== file.view.size || bytesToHex(file.checksum.digest()) !== file.digest) {
        this.failIncoming(file);
        return;
      }
      await destination.writer.close();
      const type = mediaType(file.view.name);
      const saved = destination.temporary
        ? await destination.handle.getFile()
        : type ? await destination.handle.getFile().catch(() => undefined) : undefined;
      if (this.incoming !== file || file.view.phase !== "receiving") return;
      const preview = saved && type ? this.preview(saved, type) : undefined;
      let url = destination.temporary && saved ? preview : undefined;
      if (destination.temporary && saved) {
        if (!url) {
          url = URL.createObjectURL(saved);
          this.previews.add(url);
        }
        this.savedTemporary.add(destination);
      }
      file.view = { ...file.view, url, preview };
      this.inPhase("received");
      this.send({ type: "file-receipt", id: file.view.id, ok: true });
    } catch {
      this.failIncoming(file);
    }
  }

  private async pump(transfer: Transfer, pending: Outgoing, window: number) {
    const channel = this.channel;
    this.outPhase("sending");
    try {
      const header = encoder.encode(transfer.id);
      for (let offset = 0; offset < pending.file.size; offset += chunkSize) {
        const end = Math.min(offset + chunkSize, transfer.size);
        while (end > pending.confirmed + window && this.outgoing === pending && channel.readyState === "open") {
          await new Promise<void>(resolve => { pending.resume = resolve; });
          pending.resume = undefined;
        }
        if (channel.bufferedAmount > bufferedLimit) await waitForBuffer(channel, pending.abort.signal);
        if (this.outgoing !== pending || channel.readyState !== "open") return;
        const chunk = await pending.file.slice(offset, end).arrayBuffer();
        while (this.pausedUntil && this.outgoing === pending) await this.pausedUntil;
        if (this.outgoing !== pending || channel.readyState !== "open") return;
        const frame = new Uint8Array(idBytes + chunk.byteLength);
        frame.set(header);
        frame.set(new Uint8Array(chunk), idBytes);
        if (this.room && !this.room.live()) return;
        channel.send(frame);
      }
      while (this.pausedUntil && this.outgoing === pending) await this.pausedUntil;
      const metadata = this.room ? { name: transfer.name, digest: pending.digest } : {};
      if (this.outgoing === pending && !this.send({ type: "file-end", id: transfer.id, ...metadata })) throw new Error("disconnected");
    } catch {
      if (this.outgoing === pending) {
        this.send({ type: "cancel", id: transfer.id });
        this.outPhase("failed");
      }
    }
  }
}
