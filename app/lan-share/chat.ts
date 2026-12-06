export const fileLimit = 64 * 1024 * 1024;
const chunkSize = 16 * 1024;
const bufferedLimit = 256 * 1024;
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
type FilePhase = "offered" | "sending" | "receiving" | "received" | "declined" | "cancelled" | "failed";
export type Transfer = { id: string; name: string; size: number; phase: FilePhase; bytes: number; url?: string };
type Incoming = { view: Transfer; digest: string; chunks: ArrayBuffer[]; checking?: boolean };
export type ChatView = {
  messages: Message[];
  incoming?: Transfer;
  outgoing?: Transfer;
  preparing?: boolean;
  note: string;
};

async function digest(blob: Blob) {
  const bytes = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

export class PeerChat {
  private view: ChatView = { messages: [], note: "" };
  private incoming?: Incoming;
  private outgoing?: { file: File; digest: string };
  private closed = false;

  constructor(
    private readonly channel: RTCDataChannel,
    private readonly publish: (view: ChatView) => void,
    private readonly onDisconnect: () => void,
  ) {
    channel.binaryType = "arraybuffer";
    channel.onmessage = ({ data }) => {
      if (this.closed) return;
      if (data instanceof ArrayBuffer) this.binary(data);
      else if (typeof data === "string" && data.length <= 32_768) {
        try { this.control(JSON.parse(data)); } catch { /* Ignore invalid peer messages. */ }
      }
    };
  }

  release(notify: boolean) {
    if (notify) this.send({ type: "disconnect" });
    this.closed = true;
    this.channel.onmessage = null;
    const interrupted = [this.view.incoming, this.view.outgoing].some(file =>
      file && ["offered", "receiving", "sending"].includes(file.phase));
    if (this.incoming?.view.url) URL.revokeObjectURL(this.incoming.view.url);
    this.incoming = undefined;
    this.outgoing = undefined;
    this.view = { messages: [], note: "" };
    return interrupted;
  }

  private update(patch: Partial<ChatView>) {
    if (this.closed) return;
    this.view = { ...this.view, ...patch };
    this.publish(this.view);
  }

  private send(data: object) {
    if (this.closed || this.channel.readyState !== "open") return false;
    try { this.channel.send(JSON.stringify(data)); return true; } catch { return false; }
  }

  text(value: string) {
    if (!value.trim() || value.length > 4000) return false;
    const messageId = crypto.randomUUID();
    if (!this.send({ type: "text", id: messageId, text: value })) return false;
    this.update({ messages: [...this.view.messages, { id: messageId, text: value, mine: true, delivered: false }] });
    return true;
  }

  async offer(file: File) {
    if (this.closed || this.outgoing) return;
    if (file.size > fileLimit) { this.update({ note: "此版本每份文件最多 64 MiB。" }); return; }
    const pending = { file, digest: "" };
    this.outgoing = pending;
    this.update({ preparing: true, note: "" });
    try {
      pending.digest = await digest(file);
      if (this.outgoing !== pending) return;
      const transfer = { id: crypto.randomUUID(), name: cleanName(file.name), size: file.size };
      if (!this.send({ type: "offer", ...transfer, digest: pending.digest })) throw new Error("disconnected");
      this.update({ outgoing: { ...transfer, phase: "offered", bytes: 0 }, preparing: false, note: "" });
    } catch {
      if (this.outgoing === pending) this.outgoing = undefined;
      this.update({ preparing: false, note: "无法准备文件，请重新选择。" });
    }
  }

  acceptFile(accepted: boolean) {
    const incoming = this.incoming;
    if (!incoming || incoming.view.phase !== "offered") return;
    if (this.send({ type: "file-answer", id: incoming.view.id, accepted })) this.inPhase(accepted ? "receiving" : "declined");
  }

  cancelFile(direction: "incoming" | "outgoing") {
    const transfer = this.view[direction];
    if (!transfer || !["offered", "sending", "receiving"].includes(transfer.phase)) return;
    this.send({ type: "cancel", id: transfer.id });
    if (direction === "incoming") this.inPhase("cancelled");
    else this.outPhase("cancelled");
  }

  private inPhase(phase: FilePhase) {
    if (!this.incoming) return;
    this.incoming.view = { ...this.incoming.view, phase };
    if (phase !== "receiving") this.incoming.chunks = [];
    this.update({ incoming: this.incoming.view });
  }

  private outPhase(phase: FilePhase) {
    if (phase !== "sending") this.outgoing = undefined;
    if (this.view.outgoing) this.update({ outgoing: { ...this.view.outgoing, phase } });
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
      if (!this.view.messages.some(message => message.id === messageId)) {
        this.update({ messages: [...this.view.messages, { id: messageId, text: data.text, mine: false, delivered: true }] });
      }
      this.send({ type: "receipt", id: messageId });
    } else if (data.type === "receipt") {
      this.update({ messages: this.view.messages.map(message => message.id === messageId && message.mine ? { ...message, delivered: true } : message) });
    } else if (data.type === "offer" && typeof data.name === "string" && typeof data.size === "number" &&
      Number.isSafeInteger(data.size) && data.size >= 0 && data.size <= fileLimit && typeof data.digest === "string" && hash.test(data.digest)) {
      if (this.incoming && ["offered", "receiving"].includes(this.incoming.view.phase)) {
        this.send({ type: "file-answer", id: messageId, accepted: false });
        return;
      }
      if (this.incoming?.view.url) URL.revokeObjectURL(this.incoming.view.url);
      this.incoming = { digest: data.digest, chunks: [], view: { id: messageId, name: cleanName(data.name), size: data.size, bytes: 0, phase: "offered" } };
      this.update({ incoming: this.incoming.view });
    } else if (data.type === "file-answer" && transfer?.id === messageId && transfer.phase === "offered" && this.outgoing) {
      if (data.accepted === true) void this.pump(transfer, this.outgoing);
      else this.outPhase("declined");
    } else if (data.type === "file-end" && this.incoming?.view.id === messageId) {
      void this.finish(this.incoming);
    } else if (data.type === "file-receipt" && transfer?.id === messageId && transfer.phase === "sending") {
      this.outPhase(data.ok === true ? "received" : "failed");
    } else if (data.type === "cancel") {
      if (transfer?.id === messageId && ["offered", "sending"].includes(transfer.phase)) this.outPhase("cancelled");
      if (this.incoming?.view.id === messageId && ["offered", "receiving"].includes(this.incoming.view.phase)) this.inPhase("cancelled");
    }
  }

  private binary(chunk: ArrayBuffer) {
    const file = this.incoming;
    if (!file || file.view.phase !== "receiving") return;
    if (chunk.byteLength <= idBytes || decoder.decode(new Uint8Array(chunk, 0, idBytes)) !== file.view.id) return;
    const payload = chunk.slice(idBytes);
    const bytes = file.view.bytes + payload.byteLength;
    if (payload.byteLength !== Math.min(chunkSize, file.view.size - file.view.bytes)) {
      this.inPhase("failed");
      this.send({ type: "file-receipt", id: file.view.id, ok: false });
      return;
    }
    file.chunks.push(payload);
    file.view = { ...file.view, bytes };
    if (bytes === file.view.size || bytes % bufferedLimit === 0) this.update({ incoming: file.view });
  }

  private async finish(file: Incoming) {
    if (file.view.phase !== "receiving" || file.checking) return;
    file.checking = true;
    const blob = new Blob(file.chunks);
    const ok = blob.size === file.view.size && await digest(blob).catch(() => "") === file.digest;
    if (this.incoming !== file || file.view.phase !== "receiving") return;
    file.view = { ...file.view, url: ok ? URL.createObjectURL(blob) : undefined };
    this.inPhase(ok ? "received" : "failed");
    this.send({ type: "file-receipt", id: file.view.id, ok });
  }

  private async pump(transfer: Transfer, pending: NonNullable<PeerChat["outgoing"]>) {
    const channel = this.channel;
    this.outPhase("sending");
    try {
      for (let offset = 0; offset < pending.file.size; offset += chunkSize) {
        while (channel.bufferedAmount > bufferedLimit && this.outgoing === pending && channel.readyState === "open") {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        const chunk = await pending.file.slice(offset, offset + chunkSize).arrayBuffer();
        if (this.outgoing !== pending || channel.readyState !== "open") return;
        const frame = new Uint8Array(idBytes + chunk.byteLength);
        frame.set(encoder.encode(transfer.id));
        frame.set(new Uint8Array(chunk), idBytes);
        channel.send(frame);
        const bytes = offset + chunk.byteLength;
        if (bytes === pending.file.size || bytes % bufferedLimit === 0) this.update({ outgoing: { ...transfer, phase: "sending", bytes } });
      }
      if (this.outgoing === pending && !this.send({ type: "file-end", id: transfer.id })) throw new Error("disconnected");
    } catch {
      if (this.outgoing === pending) {
        this.send({ type: "cancel", id: transfer.id });
        this.outPhase("failed");
      }
    }
  }
}
