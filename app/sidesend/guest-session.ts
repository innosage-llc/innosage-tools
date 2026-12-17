import type { LanForward } from "./guest-lan-forward";
import type { LanInvitation } from "./guest-join-link";
import { direct, guestName, packet, roomLease, signaling, validId, type Link } from "@/lib/sidesend-rtc.mjs";

export type DiscoveryStage = "connecting" | "waiting" | "checking";

export type GuestState = {
  phase: "finding" | "found" | "pending" | "joined" | "reconnecting" | "closed";
  self: string;
  room: string;
  peers: { id: string; name: string; channel: RTCDataChannel; live: () => boolean }[];
  notice: string;
  forward?: LanForward;
  hostShare?: { address: string; requestInvite: () => Promise<LanInvitation> };
  discovery?: DiscoveryStage;
  family?: "IPv4" | "IPv6";
};

const explanations: Record<number, string> = {
  4001: "房主已离开，房间已关闭。",
  4002: "匹配服务已连接，但没收到房主的邀请（D2）。请让房主查看「本房间的匹配诊断」，确认设备使用相同网络。",
  4003: "连接超时，请保持页面打开，重新查找。",
  4004: "房间或本次测试窗口已到期，请房主重新开房。",
  4005: "房主未允许加入，或直连未能建立（D4）。",
};

export function connectGuest(publish: (state: GuestState) => void) {
  const socket = new WebSocket(signaling + "guest");
  let self = "";
  let host: Link | undefined;
  let control: RTCDataChannel | undefined;
  const others = new Map<string, { link: Link; key: string; waiting: boolean }>();
  const unreachable = "未连上匹配服务（D1）。请确认使用测试页、设备可以上网，且测试窗口尚未结束。";
  const lost = "接到邀请，但没建立局域网直连（D4）。请检查本地网络权限和 Wi-Fi 隔离，不会改用云端传输。";
  const routeDenied = "浏览器已连接，但未能证明是局域网直连（D5）。为保护文件，本次已停止。";
  const noCandidate = "接到邀请，但浏览器没有提供可用的本地连接（D3）。请用桌面或安卓 Chrome 确认本地网络权限。";
  let state: GuestState = { phase: "finding", discovery: "connecting", self: "", room: "", peers: [], notice: "" };

  function update(change: Partial<GuestState>) {
    if (state.phase !== "closed") publish(state = { ...state, ...change });
  }
  function ping() {
    if (socket.readyState === WebSocket.OPEN) socket.send('{"t":"ping"}');
  }
  const lease = roomLease(() => end("连接或房间已到期。请重新查找。"));
  const clock = setInterval(ping, 25_000);
  let expiry = setTimeout(() => end(self ? explanations[4002] : unreachable), 70_000);

  function end(notice: string) {
    if (state.phase === "closed") return;
    lease.dispose();
    clearInterval(clock);
    clearTimeout(expiry);
    host?.close();
    for (const { link } of others.values()) link.close();
    others.clear();
    socket.close();
    update({ phase: "closed", notice, peers: [], self: "", room: "" });
  }

  function send(payload: object) {
    if (!lease.live() || control?.readyState !== "open") return end(lost);
    try { control.send(JSON.stringify(payload)); } catch { end(lost); }
  }

  function remove(id: string, lostPeer: boolean) {
    const entry = others.get(id);
    if (!entry) return;
    entry.link.close();
    others.delete(id);
    update({ peers: state.peers.filter(p => p.id !== id),
      notice: lostPeer ? guestName(id) + " 无法保持直连，请对方退出后重试。未使用云端中转。" : "" });
  }

  function receive(data: unknown) {
    if (!lease.live()) return;
    const msg = packet(data);
    if (!msg) return end(lost);
    if (msg.t === "room" && state.phase === "finding" && validId(msg.room)) {
      clearTimeout(expiry);
      expiry = setTimeout(() => end("加入超时，请重新查找。"), 120_000);
      return update({ phase: "found", discovery: undefined, room: "房间 " + msg.room.slice(0, 6).toUpperCase() });
    }
    if (msg.t === "approved" && state.phase === "pending") {
      clearTimeout(expiry);
      return update({ phase: "joined" });
    }
    const { t, id, key, sdp, caller } = msg;
    if (state.phase !== "joined" || !validId(id) || id === self) return end(lost);
    if (t === "left") return remove(id, false);
    if (!validId(key)) return end(lost);
    if (t === "pair" && typeof caller === "boolean" && !others.has(id) && others.size < 7) {
      const link = direct(key, caller, channel => {
        if (!lease.live() || others.get(id)?.key !== key) return channel.close();
        update({ notice: "", peers: [...state.peers, { id, name: guestName(id), channel, live: lease.live }] });
      }, () => remove(id, true));
      others.set(id, { link, key, waiting: true });
      if (caller) void link.signal().then(offer => {
        if (others.has(id)) send({ t: "offer", id, key, sdp: offer });
      }).catch(() => remove(id, true));
      return;
    }
    const other = others.get(id);
    if (!other || !other.waiting || other.key !== key || typeof sdp !== "string" ||
        (t !== "offer" && t !== "answer")) return;
    other.waiting = false;
    void other.link.signal(sdp).then(answer => {
      if (answer && others.has(id)) send({ t: "answer", id, key, sdp: answer });
    }).catch(() => remove(id, true));
  }

  publish(state);
  socket.onopen = ping;
  socket.onclose = ({ code }) => end(!self ? unreachable : code === 4005 && state.phase === "finding"
    ? (host ? lost : "匹配中断，未收到完整的直连邀请（D3）。请房主查看本房间的匹配诊断。")
    : explanations[code] ?? (host ? lost : explanations[4002]));
  socket.onmessage = ({ data }) => {
    const msg = packet(data);
    if (!lease.live()) return;
    if (msg?.t === "pong") return lease.pong();
    if (!self && msg?.t === "ready" && validId(msg.id)) {
      self = msg.id;
      const family = msg.family === "IPv4" || msg.family === "IPv6" ? msg.family : undefined;
      return update({ self: guestName(self), discovery: "waiting", family });
    }
    if (!self || host || msg?.t !== "offer" || typeof msg.sdp !== "string") return end(lost);
    if (!lease.bind(msg.until)) return;
    update({ discovery: "checking" });
    try {
      host = direct(self, false, channel => {
        control = channel;
        channel.onmessage = event => receive(event.data);
      }, reason => end(reason === "route" ? routeDenied : lost));
    } catch { return end(noCandidate); }
    void host.signal(msg.sdp).then(sdp => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: "answer", sdp }));
    }).catch(() => end(noCandidate));
  };

  return {
    close: () => end("已退出。"),
    join() {
      if (state.phase !== "found") return;
      update({ phase: "pending" });
      send({ t: "apply" });
    },
  };
}
