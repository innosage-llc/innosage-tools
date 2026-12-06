export const stageSignal = "wss://innosage-tools-lan-share-staging.innosage-draft.workers.dev";
export const fileLimit = 64 * 1024 * 1024;
const chunkSize = 16 * 1024;
const bufferedLimit = 256 * 1024;
const encoder = new TextEncoder();

type Message = { id: string; text: string; mine: boolean; delivered: boolean };
type FilePhase = "offered" | "sending" | "receiving" | "received" | "declined" | "cancelled" | "failed";
export type Transfer = { id: string; name: string; size: number; phase: FilePhase; bytes: number; url?: string };
type Incoming = { view: Transfer; digest: string; chunks: ArrayBuffer[] };
export type View = {
  peer: string; discovery: string; chat: "idle" | "invited" | "waiting" | "open";
  messages: Message[]; incoming?: Transfer; outgoing?: Transfer; note: string;
};
type DescriptionSignal = { type: "offer" | "answer"; sdp: string };
export type Signal = DescriptionSignal | { type: "candidate"; ice: RTCIceCandidateInit };
const directTimeout = 22_000;


export const blank: View = { peer: "", discovery: "正在发现同一局域网里的设备…", chat: "idle", messages: [], note: "" };
const id = /^[a-f0-9-]{36}$/;
const hash = /^[a-f0-9]{64}$/;
const cleanName = (name: string) => name.replace(/[\x00-\x1f\x7f/\\]/g, "_").trim().slice(0, 180) || "download";

function hex(value: ArrayBuffer | Uint8Array) {
  return Array.from(value instanceof Uint8Array ? value : new Uint8Array(value), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function isLanCandidate(line: string) {
  const fields = line.trim().split(/\s+/);
  if (!line.startsWith("a=candidate:") || fields[7] !== "host") return false;
  const address = fields[4]?.toLowerCase() ?? "";
  if (/^[a-z0-9-]+\.local$/.test(address)) return true;
  if (/^[a-f0-9:]+$/.test(address) && /^(?:f[cd][\da-f]{2}:|fe[89ab][\da-f]:)/.test(address)) return true;
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address) || address.split(".").some(n => Number(n) > 255)) return false;
  // Allow loopback in the isolated browser fixture only, never in staging builds.
  if (process.env.NODE_ENV === "development" && process.env.NEXT_PUBLIC_LAN_SHARE_SIGNAL === "ws://127.0.0.1:8879" && address.startsWith("127.")) return true;
  return /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.)/.test(address);
}

export function signalCandidate(ice: RTCIceCandidateInit, mdnsOnly: boolean): RTCIceCandidateInit | null {
  if (typeof ice.candidate !== "string" || ice.candidate.length > 1024 || !isLanCandidate(`a=${ice.candidate}`)) return null;
  if (!mdnsOnly) return ice;
  const fields = ice.candidate.trim().split(/\s+/);
  if (fields[2]?.toLowerCase() !== "udp" || !/^[a-z0-9-]+\.local$/i.test(fields[4])) return null;
  return { ...ice, candidate: fields.slice(0, 8).join(" ") };
}

export function initialSdp(sdp: string) {
  return sdp.split(/\r?\n/).flatMap(line => {
    if (/^a=(?:candidate:|remote-candidates:|end-of-candidates$)/.test(line)) return [];
    if (line.startsWith("o=")) return [line.replace(/ IN IP[46] \S+$/, " IN IP4 0.0.0.0")];
    if (line.startsWith("c=")) return ["c=IN IP4 0.0.0.0"];
    return [line];
  }).join("\r\n");
}

export async function encode(signal: Signal, key: CryptoKey) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(JSON.stringify(signal))));
  return btoa(String.fromCharCode(...iv, ...ciphertext));
}

export async function decode(data: string, key: CryptoKey): Promise<Signal> {
  const bytes = Uint8Array.from(atob(data), char => char.charCodeAt(0));
  const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, key, bytes.slice(12));
  const signal = JSON.parse(new TextDecoder().decode(clear)) as Signal;
  if (signal?.type === "candidate" && typeof signal.ice?.candidate === "string") return signal;
  if ((signal?.type === "offer" || signal?.type === "answer") && typeof signal.sdp === "string") return signal;
  throw new Error("连接信令无效。");
}

export class LanPeer {
  private pc?: RTCPeerConnection;
  private channel?: RTCDataChannel;
  private view: View = { ...blank, messages: [] };
  private incoming?: Incoming;
  private outgoing?: { file: File; digest: string };
  private disposed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private pendingRemote: RTCIceCandidateInit[] = [];
  private diagnostics = { gathered: 0, sent: 0, received: 0, accepted: 0, phase: "pending" };


  constructor(private readonly name: string, private readonly publish: (view: View) => void, private readonly mdnsOnly: boolean) {}

  private update(patch: Partial<View>) {
    this.view = { ...this.view, ...patch };
    if (!this.disposed) this.publish(this.view);
  }

  async negotiate(signal: Signal | undefined, emit: (signal: Signal) => Promise<void>) {
    if (this.disposed) return;
    if (!signal) {
      const pc = this.openPeer();
      this.attach(pc.createDataChannel("tablesend-r5"));
      await this.describe(pc, "offer", emit);
    } else if (signal.type === "offer" && !this.pc) {
      const pc = this.openPeer();
      await pc.setRemoteDescription({ ...signal, sdp: initialSdp(signal.sdp) });
      await this.flushRemote(pc);
      await this.describe(pc, "answer", emit);
    } else if (signal.type === "answer" && this.pc?.signalingState === "have-local-offer") {
      await this.pc.setRemoteDescription({ ...signal, sdp: initialSdp(signal.sdp) });
      await this.flushRemote(this.pc);
    } else if (signal.type === "candidate") {
      this.diagnostics.received++;
      const ice = signalCandidate(signal.ice, this.mdnsOnly);
      if (!ice) return;
      if (this.pc?.remoteDescription) await this.acceptCandidate(this.pc, ice);
      else if (this.pendingRemote.length < 32) this.pendingRemote.push(ice);
    }
  }

  diagnostic() {
    return { policy: this.mdnsOnly ? "mdns" : "lan-host", ...this.diagnostics };
  }

  private async acceptCandidate(pc: RTCPeerConnection, ice: RTCIceCandidateInit) {
    try {
      await pc.addIceCandidate(ice);
      if (pc === this.pc) this.diagnostics.accepted++;
    } catch {
      // A candidate can become stale as the peer closes. Continue checking other routes.
    }
  }

  private async flushRemote(pc: RTCPeerConnection) {
    const pending = this.pendingRemote;
    this.pendingRemote = [];
    for (const ice of pending) await this.acceptCandidate(pc, ice);
  }

  fail(error: unknown) {
    this.diagnostics.phase = "signaling-error";
    this.disconnectPeer();
    this.update({ discovery: error instanceof Error ? error.message : "局域网连接失败。" });
  }

  private openPeer() {
    this.disconnectPeer();
    this.update({ discovery: "正在检查局域网直连…" });
    const pc = new RTCPeerConnection({ iceServers: [] });
    this.pc = pc;
    pc.ondatachannel = event => this.attach(event.channel);
    this.diagnostics.phase = "negotiating";
    pc.onconnectionstatechange = () => {
      if (pc !== this.pc) return;
      this.diagnostics.phase = pc.connectionState;
      if (pc.connectionState === "failed") this.directFailed();
    };
    this.timer = setTimeout(() => this.directFailed(), directTimeout);
    return pc;
  }

  private directFailed() {
    this.diagnostics.phase = this.pc?.connectionState === "failed" ? "failed" : "timeout";
    this.disconnectPeer();
    this.update({ discovery: "无法直连。请确认两台设备在同一 Wi-Fi，且 Wi-Fi 允许设备互访，再重新发现。" });
  }

  private async describe(pc: RTCPeerConnection, type: DescriptionSignal["type"], emit: (signal: Signal) => Promise<void>) {
    let buffer: Signal[] | undefined = [];
    let queue = Promise.resolve();
    const enqueue = (signal: Signal) => {
      queue = queue.then(async () => {
        if (pc !== this.pc) return;
        await emit(signal);
        this.diagnostics.sent++;
      }).catch(error => { if (pc === this.pc) this.fail(error); });
    };
    pc.onicecandidate = event => {
      if (pc !== this.pc || !event.candidate?.candidate) return;
      this.diagnostics.gathered++;
      const ice = signalCandidate(event.candidate.toJSON(), this.mdnsOnly);
      if (!ice) return;
      const signal: Signal = { type: "candidate", ice };
      if (buffer) buffer.push(signal);
      else enqueue(signal);
    };
    await pc.setLocalDescription(type === "offer" ? await pc.createOffer() : await pc.createAnswer());
    if (pc !== this.pc || !pc.localDescription) return;
    // Send the description even with no initial candidates. Later candidates and
    // incoming ICE checks can establish a direct route from either device.
    await emit({ type, sdp: initialSdp(pc.localDescription.sdp) });
    const pending = buffer;
    buffer = undefined;
    for (const signal of pending) enqueue(signal);
  }

  private attach(channel: RTCDataChannel) {
    this.channel = channel;
    channel.binaryType = "arraybuffer";
    channel.onopen = () => {
      this.send({ type: "hello", name: this.name });
    };
    channel.onclose = () => {
      if (this.channel === channel) {
        this.disconnectPeer();
        this.update({ discovery: "直连已断开。请与对方重新开始发现。" });
      }
    };
    channel.onmessage = event => {
      if (event.data instanceof ArrayBuffer) this.binary(event.data);
      else if (typeof event.data === "string" && event.data.length <= 16500) {
        try { this.control(JSON.parse(event.data)); } catch { /* Ignore invalid peer messages. */ }
      }
    };
  }

  private disconnectPeer() {
    clearTimeout(this.timer);
    const channel = this.channel;
    const pc = this.pc;
    this.channel = undefined;
    this.pc = undefined;
    channel?.close();
    pc?.close();
    if (this.incoming?.view.url) URL.revokeObjectURL(this.incoming.view.url);
    const inflight = [this.view.incoming, this.view.outgoing].some(x => x && ["offered", "receiving", "sending"].includes(x.phase));
    this.incoming = undefined;
    this.outgoing = undefined;
    this.update({ peer: "", chat: "idle", messages: [], incoming: undefined, outgoing: undefined,
      note: inflight ? "传输已中断，送达未确认。" : "" });
  }

  close() {
    this.disposed = true;
    this.disconnectPeer();
  }

  private send(value: object): boolean {
    if (this.channel?.readyState !== "open") return false;
    try { this.channel.send(JSON.stringify(value)); return true; } catch { return false; }
  }

  invite() {
    if (this.view.chat === "idle" && this.view.peer && this.send({ type: "invite" })) this.update({ chat: "waiting", note: "" });
  }

  answer(accepted: boolean) {
    if (this.view.chat !== "invited") return;
    if (this.send({ type: "answer", accepted })) this.update({ chat: accepted ? "open" : "idle", note: "" });
  }

  leaveChat() {
    if (this.view.chat !== "idle") this.send({ type: "leave-chat" });
    this.resetChat();
  }

  private resetChat() {
    if (this.incoming?.view.url) URL.revokeObjectURL(this.incoming.view.url);
    this.incoming = undefined;
    this.outgoing = undefined;
    this.update({ chat: "idle", messages: [], incoming: undefined, outgoing: undefined, note: "" });
  }

  text(value: string) {
    if (this.view.chat !== "open" || !value.trim() || value.length > 4000) return false;
    const messageId = crypto.randomUUID();
    if (!this.send({ type: "text", id: messageId, text: value })) return false;
    this.update({ messages: [...this.view.messages, { id: messageId, text: value, mine: true, delivered: false }] });
    return true;
  }

  async offer(file: File) {
    if (this.view.chat !== "open" || this.outgoing) return;
    if (file.size > fileLimit) { this.update({ note: "此版本每份文件最多 64 MiB。" }); return; }
    const pending = { file, digest: "" };
    this.outgoing = pending;
    try {
      pending.digest = hex(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
      if (this.outgoing !== pending) return;
      const transfer = { id: crypto.randomUUID(), name: cleanName(file.name), size: file.size };
      if (!this.send({ type: "offer", ...transfer, digest: pending.digest })) throw new Error("disconnected");
      this.update({ outgoing: { ...transfer, phase: "offered", bytes: 0 }, note: "" });
    } catch {
      if (this.outgoing === pending) this.outgoing = undefined;
      this.update({ note: "无法准备文件，请重新选择。" });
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
    if (data.type === "hello" && typeof data.name === "string" && !this.view.peer) {
      clearTimeout(this.timer);
      this.update({ peer: data.name.slice(0, 48).trim() || "附近设备", discovery: "已找到附近设备" });
      return;
    }
    if (!this.view.peer) return;
    if (data.type === "leave-chat") { this.resetChat(); return; }
    if (data.type === "invite" && this.view.chat === "idle") this.update({ chat: "invited", note: "" });
    else if (data.type === "invite" && this.view.chat === "waiting") {
      this.send({ type: "answer", accepted: true });
      this.update({ chat: "open" });
    } else if (data.type === "answer" && this.view.chat === "waiting" && typeof data.accepted === "boolean") {
      this.update({ chat: data.accepted ? "open" : "idle", note: data.accepted ? "" : "对方拒绝了对话请求。" });
    }
    const messageId = data.id;
    if (this.view.chat !== "open" || typeof messageId !== "string" || !id.test(messageId)) return;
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
    const bytes = file.view.bytes + chunk.byteLength;
    if (chunk.byteLength > chunkSize || bytes > file.view.size) {
      this.inPhase("failed");
      this.send({ type: "file-receipt", id: file.view.id, ok: false });
      return;
    }
    file.chunks.push(chunk);
    file.view = { ...file.view, bytes };
    if (bytes === file.view.size || bytes % bufferedLimit === 0) this.update({ incoming: file.view });
  }

  private async finish(file: Incoming) {
    if (file.view.phase !== "receiving") return;
    const blob = new Blob(file.chunks);
    const ok = blob.size === file.view.size && hex(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())) === file.digest;
    if (this.incoming !== file || file.view.phase !== "receiving") return;
    file.view = { ...file.view, url: ok ? URL.createObjectURL(blob) : undefined };
    this.inPhase(ok ? "received" : "failed");
    this.send({ type: "file-receipt", id: file.view.id, ok });
  }

  private async pump(transfer: Transfer, pending: NonNullable<LanPeer["outgoing"]>) {
    const channel = this.channel;
    if (!channel) return;
    this.outPhase("sending");
    try {
      for (let offset = 0; offset < pending.file.size; offset += chunkSize) {
        while (channel.bufferedAmount > bufferedLimit && this.outgoing === pending && channel.readyState === "open") {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        const chunk = await pending.file.slice(offset, offset + chunkSize).arrayBuffer();
        if (this.outgoing !== pending || channel.readyState !== "open") return;
        channel.send(chunk);
        const bytes = offset + chunk.byteLength;
        if (bytes === pending.file.size || bytes % bufferedLimit === 0) this.update({ outgoing: { ...transfer, phase: "sending", bytes } });
      }
      if (this.outgoing === pending && !this.send({ type: "file-end", id: transfer.id })) throw new Error("disconnected");
    } catch {
      if (this.outgoing === pending) this.outPhase("failed");
    }
  }
}
