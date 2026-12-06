import { decode, encode, LanPeer, stageSignal, type Signal, type View } from "./peer";

type Member = { id: string; key: string; sameEgress?: boolean };
export type NearbyDevice = { id: string; view: View };
type RosterUpdate = { devices: NearbyDevice[]; status: string; diagnostic: string };
type PeerState = { peer: LanPeer; key: Promise<CryptoKey>; queue: Promise<void> };
type DiscoveryMessage = (Member & { kind: "join" }) | { kind: "ready"; id: string; peers: Member[] } |
  { kind: "signal"; id: string; data: string } | { kind: "leave"; id: string };

const waiting = "正在发现附近设备。请让对方也点击「开始发现」。";
const noPeers = "还没收到其他设备的发现请求。请让另一台设备也点击「开始发现」。";
const notReachable = "发现候选设备，但无法直连。请检查局域网权限，或改用允许设备互访的 Wi-Fi。";
const checking = "已收到设备的发现请求，正在检查局域网直连…";
const available = "请选择要配对的设备。";
const deviceId = /^[a-f0-9-]{36}$/;
const encodedPublicKey = /^B[A-Za-z0-9+/]{86}=$/;

async function sharedKey(privateKey: CryptoKey, publicKey: string, pair: string) {
  const publicBytes = Uint8Array.from(atob(publicKey), byte => byte.charCodeAt(0));
  const remote = await crypto.subtle.importKey("raw", publicBytes, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: remote }, privateKey, 256);
  const input = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const encoder = new TextEncoder();
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: encoder.encode("tablesend-r5"), info: encoder.encode(pair) },
    input, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export class LanDiscovery {
  private socket?: WebSocket;
  private self = "";
  private peers = new Map<string, PeerState>();
  private views = new Map<string, View>();
  private status = waiting;
  private hint?: ReturnType<typeof setTimeout>;
  private closed = false;
  private channelFailed = false;

  constructor(private readonly name: string, private readonly publish: (update: RosterUpdate) => void) {}

  async start() {
    const keys = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    const bytes = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));
    if (this.closed) return;
    const url = new URL(location.href);
    if (/^#[a-f0-9]{64}$/.test(url.hash)) {
      url.hash = "";
      history.replaceState(null, "", url);
    }
    const endpoint = process.env.NEXT_PUBLIC_LAN_SHARE_SIGNAL ?? stageSignal;
    const socket = new WebSocket(`${endpoint}/nearby/v5`);
    this.socket = socket;
    this.emit();
    socket.onopen = () => socket.send(JSON.stringify({ kind: "register", key: btoa(String.fromCharCode(...bytes)) }));
    socket.onmessage = event => {
      if (this.closed || typeof event.data !== "string") return;
      let message: DiscoveryMessage;
      try { message = JSON.parse(event.data); } catch { return; }
      if (!message || !deviceId.test(message.id)) return;
      if (message.kind === "ready" && !this.self && Array.isArray(message.peers)) {
        this.self = message.id;
        this.scheduleHint();
        for (const member of message.peers) this.add(member, keys.privateKey, true);
      } else if (message.kind === "join") {
        this.add(message, keys.privateKey, false);
      } else if (message.kind === "signal") {
        this.queue(message.id, message.data);
      } else if (message.kind === "leave") {
        this.remove(message.id);
      }
    };
    socket.onclose = () => {
      if (this.closed) return;
      clearTimeout(this.hint);
      this.channelFailed = true;
      this.status = this.self ? "发现连接已断开。你可以继续使用已连接的设备，或重新发现。" : "暂时无法开始发现，请检查网络后重试。";
      this.emit();
    };
  }

  get(id: string) {
    return this.peers.get(id)?.peer;
  }

  close() {
    this.closed = true;
    clearTimeout(this.hint);
    this.socket?.close();
    for (const id of this.peers.keys()) this.remove(id);
  }

  private emit() {
    if (this.closed) return;
    const devices = Array.from(this.views, ([id, view]) => ({ id, view })).filter(item => item.view.peer);
    const status = devices.length && !this.channelFailed ? available : this.status;
    // This report stays in the page. It contains counts and states only.
    const diagnostic = status === notReachable ? JSON.stringify({
      version: 5,
      peers: Array.from(this.peers.values(), member => member.peer.diagnostic()),
    }) : "";
    this.publish({ devices, status, diagnostic });
  }

  private scheduleHint() {
    clearTimeout(this.hint);
    this.hint = setTimeout(() => {
      this.status = this.peers.size ? notReachable : noPeers;
      this.emit();
    }, 24_000);
  }

  private add(member: Member, privateKey: CryptoKey, initiator: boolean) {
    if (!deviceId.test(member?.id) || member.id === this.self || !encodedPublicKey.test(member.key) || this.peers.has(member.id)) return;
    const canonicalPair = [this.self, member.id].sort().join("/");
    const key = sharedKey(privateKey, member.key, canonicalPair);
    // A peer may leave before sending a signal. Observe key import failure even then.
    void key.catch(() => this.remove(member.id));
    const peer = new LanPeer(this.name, view => { this.views.set(member.id, view); this.emit(); }, member.sameEgress !== true);
    this.peers.set(member.id, { peer, key, queue: Promise.resolve() });
    this.status = checking;
    this.scheduleHint();
    this.emit();
    if (initiator) this.queue(member.id);
  }

  private queue(id: string, data?: string) {
    const member = this.peers.get(id);
    if (!member) return;
    member.queue = member.queue.then(async () => {
      const key = await member.key;
      if (this.peers.get(id) !== member || this.closed) return;
      await member.peer.negotiate(data ? await decode(data, key) : undefined, async (signal: Signal) => {
        const encrypted = await encode(signal, key);
        if (!this.closed && this.peers.get(id) === member && this.socket?.readyState === WebSocket.OPEN) {
          this.socket.send(JSON.stringify({ kind: "signal", to: id, data: encrypted }));
        }
      });
    }).catch(error => member.peer.fail(error));
  }

  private remove(id: string) {
    this.peers.get(id)?.peer.close();
    this.peers.delete(id);
    this.views.delete(id);
    if (!this.peers.size && !this.channelFailed && !this.closed) this.status = noPeers;
    this.emit();
  }
}
