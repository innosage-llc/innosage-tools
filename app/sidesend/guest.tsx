"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  ArrowDownLeft, ArrowRight, ArrowUpRight, Download, FileUp, Laptop,
  LockKeyhole, Radio, Smartphone, Wifi,
} from "lucide-react";
import { SIDE_SEND_COMPANY_ORIGIN, SIDE_SEND_PRODUCTION_ORIGIN, sideSendSite } from "@/lib/sidesend-sites.mjs";
import { PeerChat, fileLimit, type ChatView, type Transfer } from "../lan-share/chat";
import { useScreenAwake } from "../lan-share/screen-awake";
import { connectGuest, type GuestState } from "./guest-session";
import { findLanHost, findLanHostFromLink, LanInvitationError, localNetworkPermission } from "./guest-lan-session";
import { openLanLinkTransport, readLanJoin, type LanJoin } from "./guest-join-link";
import GuestSharePanel from "./guest-share-panel";
import ForwardPanel from "./guest-forward-panel";
import s from "./guest.module.css";

type Peer = GuestState["peers"][number];
const limit = Math.min(fileLimit, 64 * 1024 * 1024);
const inFlight = (file?: Transfer) => file && ["offered", "sending", "receiving"].includes(file.phase);

function size(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return +(bytes / 1024).toFixed(1) + " KiB";
  return +(bytes / (1024 * 1024)).toFixed(1) + " MiB";
}

// Sanitize at both ends, including before assigning a download name.
function safeName(name: string) {
  let base = (name.split(/[\\/]/).pop() ?? "").normalize("NFC")
    .replace(/[<>:"|?*\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "_")
    .replace(/^[. ]+|[. ]+$/g, "") || "download";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(base)) base = "_" + base;
  if (base.length > 165) base = Array.from(base.slice(0, 165)).join("") + ".download";
  if (/\.(exe|bat|cmd|com|ps1|scr|msi|lnk|url|desktop|sh|command|app|dmg|pkg|js|vbs|hta|html?|svg|xhtml|webloc|reg|jar|apk)$/i.test(base)) {
    base += ".download";
  }
  return base;
}

// LAN Share supports text. SideSend accepts only the file protocol and applies
// its own bidirectional size ceiling even if the shared engine raises its limit.
function restrictChannel(channel: RTCDataChannel) {
  const read = channel.onmessage;
  const seen = new Set<string>();
  channel.onmessage = event => {
    if (event.data instanceof ArrayBuffer) return read?.call(channel, event);
    if (typeof event.data !== "string" || event.data.length > 32_768) return;
    let data;
    try { data = JSON.parse(event.data); } catch { return; }
    if (data?.type === "offer") {
      if (typeof data.id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(data.id) ||
          seen.has(data.id)) return;
      if (!Number.isSafeInteger(data.size) || data.size < 0 || data.size > limit ||
          Object.keys(data).length !== 3) {
        if (channel.readyState === "open") channel.send(JSON.stringify({ type: "file-answer", id: data.id, accepted: false }));
        return;
      }
      seen.add(data.id);
      const clean = { type: "offer", id: data.id, size: data.size };
      read?.call(channel, new MessageEvent("message", { data: JSON.stringify(clean) }));
    } else if (["file-answer", "file-end", "file-progress", "file-receipt", "cancel", "disconnect"].includes(data?.type)) {
      read?.call(channel, event);
    }
  };
}

class PeerQueue {
  private chat: PeerChat;
  private view: ChatView = { messages: [], note: "" };
  private waiting: File[] = [];
  private preparing = "";
  private warning = "";
  private offline = false;

  constructor(readonly peer: Peer, private changed: () => void) {
    this.chat = new PeerChat(peer.channel, view => {
      this.view = view;
      if (!view.preparing) this.preparing = "";
      this.changed();
      if (!view.preparing && !inFlight(view.outgoing) && this.waiting.length) queueMicrotask(this.advance);
    }, () => {
      this.disconnect();
      peer.channel.close();
    }, { live: peer.live, safeName });
    restrictChannel(peer.channel);
    peer.channel.addEventListener("close", this.disconnect, { once: true });
  }

  snapshot() {
    const { id, name } = this.peer;
    return { id, name, view: this.view, offline: this.offline, waiting: this.waiting,
      warning: this.warning, preparing: this.preparing, actions: this };
  }

  private advance = () => {
    if (this.offline || this.peer.channel.readyState !== "open" || this.view.preparing ||
        inFlight(this.view.outgoing) || !this.waiting.length) return;
    const [file, ...rest] = this.waiting;
    this.waiting = rest;
    this.preparing = safeName(file.name);
    void this.chat.offer(this.preparing === file.name ? file : new File([file], this.preparing));
  };

  add(files: FileList | null) {
    if (!files?.length || this.offline) return;
    const valid = Array.from(files).filter(file => file.size <= limit);
    const skipped = files.length - valid.length;
    this.warning = skipped ? "已跳过 " + skipped + " 个超过 64 MiB 的文件，其余文件按顺序发送。" : "";
    this.waiting = [...this.waiting, ...valid];
    this.advance();
    this.changed();
  }

  clearWaiting() {
    this.waiting = [];
    this.changed();
  }

  answer(file: Transfer, accept: boolean) {
    // Bind each decision to exactly the offer that was displayed.
    if (!this.offline && this.view.incoming === file && file.phase === "offered" &&
        !file.choosing && file.size <= limit) void this.chat.acceptFile(accept);
  }

  cancel(file: Transfer, mine: boolean) {
    const direction = mine ? "outgoing" : "incoming";
    if (!this.offline && this.view[direction]?.id === file.id) this.chat.cancelFile(direction);
  }

  disconnect = () => {
    if (this.offline) return;
    this.offline = true;
    this.waiting = [];
    this.preparing = "";
    this.peer.channel.onmessage = null;
    this.chat.cancelFile("incoming");
    this.chat.cancelFile("outgoing");
    // Keep verified temporary downloads usable if the sender leaves first.
    if (!this.view.messages.some(item => "file" in item && item.file.url)) this.chat.release(false);
    this.changed();
  };

  release() {
    this.offline = true;
    this.waiting = [];
    this.peer.channel.removeEventListener("close", this.disconnect);
    this.chat.release(false);
  }
}

type Panel = ReturnType<PeerQueue["snapshot"]>;

function TransferRow({ file, mine, actions }: { file: Transfer; mine: boolean; actions: PeerQueue }) {
  const decision = file.phase === "offered" && !mine;
  const status = {
    offered: mine ? "等待对方接收" : "等待你确认",
    sending: "发送中", receiving: "接收中",
    received: mine ? "已送达，提醒对方保存" : file.url ? "已接收，请保存" : "已保存",
    declined: mine ? "对方已拒绝" : "已拒绝",
    cancelled: "已取消", failed: "传输失败，请重新发送",
  }[file.phase];
  const active = file.phase === "sending" || file.phase === "receiving";
  const Icon = mine ? ArrowUpRight : ArrowDownLeft;
  return (
    <li className={s.row} data-testid="transfer" data-direction={mine ? "outgoing" : "incoming"} data-status={file.phase}>
      <div className={s.item}>
        <Icon aria-hidden size={18} />
        <div>
          <span className={s.filename}>{file.name}</span>
          <p>{mine ? "发送" : "接收"} · {size(file.size)} · <span role="status">{status}</span></p>
          {active && <progress aria-label={status} value={file.bytes} max={file.size || 1} />}
          {decision && <p>将暂存在浏览器中。请趁房间开放立即保存。</p>}
        </div>
      </div>
      {decision ? (
        <div className={s.actions}>
          <button data-testid="reject" disabled={file.choosing} onClick={() => actions.answer(file, false)}>拒绝</button>
          <button className={s.primary} data-testid="accept" disabled={file.choosing} onClick={() => actions.answer(file, true)}>
            {file.choosing ? "准备接收中…" : "接收"}
          </button>
        </div>
      ) : inFlight(file) ? (
        <button data-testid="cancel" onClick={() => actions.cancel(file, mine)}>取消</button>
      ) : !mine && file.phase === "received" && file.url?.startsWith("blob:") ? (
        <a className={s.button} data-testid="download" href={file.url} download={safeName(file.name)}>保存文件</a>
      ) : null}
    </li>
  );
}

function Device({ panel }: { panel: Panel }) {
  const { id, name, actions, view, offline, waiting, warning, preparing } = panel;
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  return (
    <section data-testid={offline ? "disconnected" : "peer"} data-peer={id} className={s.device} aria-label={name}>
      <div className={s.line}>
        <h3>{name}</h3>
        <span className={offline ? s.muted : s.online}>{offline ? "已离开" : "已直连"}</span>
      </div>
      {!offline && <>
        <input type="file" hidden multiple data-testid="files" ref={input} aria-label={"发给 " + name}
          onChange={event => { actions.add(event.currentTarget.files); event.currentTarget.value = ""; }} />
        <button className={s.drop} data-testid="dropzone" data-dragging={dragging} aria-label={"选择文件发给 " + name}
          onClick={() => input.current?.click()}
          onDragOver={event => { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={event => { event.preventDefault(); setDragging(false); actions.add(event.dataTransfer.files); }}>
          <FileUp size={22} aria-hidden />{dragging ? "松开发送给 " + name : "选择文件或拖到这里"}
        </button>
        <p>对方先看到文件数量和大小，点「接收」后才传文件、文件名和校验码。</p>
        {warning && <p role="alert" className={s.warning}>{warning}</p>}
        {view.note && <p role="alert" className={s.warning}>{view.note}</p>}
        {preparing && <p role="status">准备发送：{preparing}</p>}
        {!!waiting.length && <div className={s.line}>
          <p role="status">排队中 {waiting.length} 个 · 下一份：{safeName(waiting[0].name)}</p>
          <button onClick={() => actions.clearWaiting()}>清空排队</button>
        </div>}
      </>}
      <ul>
        {view.messages.slice().reverse().map(entry => "file" in entry &&
          <TransferRow key={String(entry.mine) + entry.id} mine={entry.mine} file={entry.file} actions={actions} />)}
      </ul>
    </section>
  );
}


const subscribePlatform = () => () => {};
type Platform = "mac" | "windows" | "mobile" | "other";
function clientPlatform(): Platform {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|Android|Mobile/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) return "mobile";
  if (/Macintosh|Mac OS X/i.test(ua)) return "mac";
  if (/Windows/i.test(ua)) return "windows";
  return "other";
}
const serverPlatform = (): Platform => "other";
const clientOrigin = () => location.origin;
const serverOrigin = () => "";
const official = SIDE_SEND_PRODUCTION_ORIGIN + "/tools/sidesend";
type Site = "staging" | "production";

function Install({ site, discoverExtension }: { site: Site; discoverExtension: () => void }) {
  const platform = useSyncExternalStore(subscribePlatform, clientPlatform, serverPlatform);
  const suffix = site === "production" ? "-prod-0.3.5" : "-0.3.5";
  const windowsScript = "sidesend-host" + suffix + ".cmd";
  const downloads = [
    { os: "mac", name: "macOS ZIP", href: "/tools/sidesend-lan-mac" + suffix + ".zip" },
    { os: "windows", name: "Windows 脚本", href: "/tools/" + windowsScript },
  ];
  if (platform === "windows") downloads.reverse();
  return (
    <section className={s.install}>
      <h2><Laptop size={22} aria-hidden />{platform === "mobile" ? "开房需要一台电脑" : "在电脑上开房间"}</h2>
      {platform === "mobile" ? <p>手机无需安装，只负责加入。请在同一 Wi-Fi 下，用 Mac 或 Windows 电脑打开本页下载房主脚本。手机能否加入取决于浏览器和网络；iPhone 真机尚未验证。</p> : <>
        <p>房主脚本 · v0.3.5 · 无需安装扩展，不需要 npm install</p>
        <div className={s.actions}>
          {downloads.map(item =>
            <a key={item.os} data-testid={"lan-host-" + item.os} className={s.button} download href={item.href}>
              <Download size={16} aria-hidden />{item.name}{platform === item.os ? " · 此设备" : ""}
            </a>)}
        </div>
        <ol>
          <li>需要 Node.js 22 或以上版本。未安装时，先从 <a className={s.textLink} href="https://nodejs.org/download" target="_blank" rel="noreferrer">Node.js 官网</a>手动安装。</li>
          {platform !== "windows" && <li>Mac：解压 ZIP，双击 <code>start-mac.command</code>。如需从终端启动，进入解压文件夹后运行 <code>sh start-mac.command</code>，或查看包里的 README。</li>}
          {platform !== "mac" && <li>Windows：无需解压，尝试双击下载的 <code>{windowsScript}</code>。Windows 实机尚未验证。</li>}
          <li>看到「房间已开」后保持窗口打开，不用输入设备代号或批准加入。若系统明确阻止运行，请不要绕过保护。</li>
          <li>同一可信 Wi-Fi 下的设备打开本页，点「加入本地房间」。房主电脑也能收发：保持脚本运行，并在同一台电脑的浏览器里加入。</li>
        </ol>
        <p>同一局域网内的其他设备也可以加入。不要在公共 Wi-Fi 开房，也不要向身份未确认的设备发送敏感文件。最多 8 位访客，房间最长开放 30 分钟。</p>
      </>}
      {site === "staging" && <details className={s.help} data-testid="extension-fallback">
        <summary>旧版诊断：Chrome 扩展与测试匹配服务</summary>
        <p>只供旧版连通性诊断，原测试时段结束后可能不可用，不是本地房间的替代入口。此方式用网络出口 IP 临时匹配（IPv6 用 /64 网段），文件仍仅在设备间直传，不会自动启用。</p>
        {platform !== "mobile" && <>
          <a data-testid="host-download" className={s.button} download href="/tools/sidesend-host-0.1.1.zip">
            <Download size={16} aria-hidden />下载 Chrome 扩展 · v0.1.1
          </a>
          <ol>
            <li>解压 ZIP。在 Chrome 地址栏输入 <code>chrome://extensions</code>，打开「开发者模式」。</li>
            <li>点「加载已解压的扩展程序」，选择解压后的文件夹。在 SideSend 扩展中点「创建房间」。</li>
            <li>保持房主标签页打开。核对访客名后点「允许」。</li>
          </ol>
        </>}
        <button data-testid="discover-extension" onClick={discoverExtension}>查找扩展房间</button>
      </details>}
    </section>
  );
}

function Help() {
  return (
    <details className={s.help}>
      <summary>找不到房间或设备？</summary>
      <p>确认房主脚本仍在运行，所有设备连的是同一个可信网络。访客 Wi-Fi、VPN 或网络隔离可能阻止发现。请先用桌面 Chrome 试用；如浏览器提示本地网络访问，确认是本站再允许。没有权限提示也不代表已经连接。自动发现找不到时，可以请房主发一条新的邀请链接。</p>
      <p>已加入但看不到对方？请确认对方也打开网页并加入了本地房间。无法直连时可手动选择经本地房主中转，不会发送到云端。请保存已接收的文件，退出后重新查找；房间过期需要房主重新创建。</p>
    </details>
  );
}

const closed: GuestState = { phase: "closed", self: "", peers: [], room: "", notice: "" };
const unusableInvite = "邀请无效或已过期，请向房主获取新链接。";
type InvitePreview = { invitation: LanJoin } | { error: string };

export default function Guest() {
  const origin = useSyncExternalStore(subscribePlatform, clientOrigin, serverOrigin);
  const site = sideSendSite(origin);
  if (site) return <LanGuest key={site} site={site} />;

  const company = origin === SIDE_SEND_COMPANY_ORIGIN;
  const resolving = origin === "";
  // The export is shared by multiple origins. Mount no session, local-network
  // permission, fragment parsing, or download UI until this exact origin is known.
  return (
    <div lang="zh-CN" className={s.page} data-testid="sidesend-entry-shell"
      data-phase={resolving ? "loading" : company ? "handoff" : "unavailable"} aria-busy={resolving}>
      <div className={s.heading}><h1>桌边传 <span>SideSend</span></h1></div>
      <section className={s.nearby}>
        <h2>{resolving ? "正在确认桌边传入口…" : company ? "在桌边传专用页面使用" : "这个地址不支持桌边传"}</h2>
        {!resolving && <>
          <p>{company ? "此页只是入口，不会访问你的局域网或开始传输。" : "仅在专用页面下载房主脚本或加入房间。"}</p>
          <a className={s.button} data-testid="sidesend-production-entry" href={official}
            referrerPolicy="no-referrer" rel="noreferrer">
            打开桌边传 <ArrowRight size={17} aria-hidden />
          </a>
        </>}
      </section>
    </div>
  );
}

function LanGuest({ site }: { site: Site }) {
  const [state, setState] = useState<GuestState | null>(null);
  const [mode, setMode] = useState<"lan" | "invite" | "extension">("lan");
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const probe = useRef<AbortController | null>(null);
  const lanPermission = useRef<PermissionStatus | null>(null);
  const [lanAccess, setLanAccess] = useState<PermissionState | "unknown">("unknown");
  const [panels, setPanels] = useState<Panel[]>([]);
  const session = useRef<ReturnType<typeof connectGuest> | null>(null);
  const queues = useRef(new Map<string, PeerQueue>());
  const generation = useRef(0);
  const phase = state?.phase ?? "idle";
  const joined = phase === "joined";
  const forwardView = state?.forward?.view;
  const canForwardTo = forwardView?.peers.length ?? 0;
  const relayProtect = forwardView?.transfers.some(transfer =>
    ["offered", "waiting", "sending", "receiving"].includes(transfer.status) ||
    (transfer.status === "received" && transfer.url?.startsWith("blob:"))) ?? false;
  const available = phase === "idle" || phase === "closed";
  const active = panels.filter(panel => !panel.offline);
  const awake = useScreenAwake(joined && (active.length > 0 || canForwardTo > 0 || relayProtect));
  const protect = relayProtect || panels.some(({ view, offline, waiting }) =>
    (!offline && (view.preparing || waiting.length || inFlight(view.incoming) || inFlight(view.outgoing))) ||
    view.messages.some(entry => "file" in entry && entry.file.url));

  const shutdown = useCallback(() => {
    generation.current++;
    probe.current?.abort();
    probe.current = null;
    for (const queue of queues.current.values()) queue.release();
    queues.current.clear();
    session.current?.close();
    session.current = null;
  }, []);

  useEffect(() => {
    const hide = () => {
      shutdown();
      setPanels([]);
      setState(null);
      setPreview(null);
    };
    // A miss outside a drop target must not navigate away or send to anyone.
    const preventOpen = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
    };
    window.addEventListener("pagehide", hide);
    window.addEventListener("dragover", preventOpen);
    window.addEventListener("drop", preventOpen);
    return () => {
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("dragover", preventOpen);
      window.removeEventListener("drop", preventOpen);
      shutdown();
    };
  }, [shutdown]);

  useEffect(() => {
    let active = true;
    function readLink() {
      const { hash, pathname, search } = window.location;
      if (!active || !hash.startsWith("#sidesend=")) return;
      // Capture only in memory. Never put the bearer token into router state,
      // storage, diagnostics, or an outbound request to the staging site.
      try {
        window.history.replaceState(null, "", pathname + search);
      } catch {
        if (!session.current && !probe.current) setPreview({ error: "无法清除地址栏中的邀请，未连接房间。" });
        return;
      }
      if (session.current || probe.current) return;
      let invitation: LanJoin | null;
      try { invitation = readLanJoin(hash); } catch { invitation = null; }
      setPreview(invitation && (!('until' in invitation) || invitation.until > Date.now()) ? { invitation } : { error: unusableInvite });
    }
    // The deferred read also works under React's development effect replay.
    queueMicrotask(readLink);
    window.addEventListener("hashchange", readLink);
    return () => {
      active = false;
      window.removeEventListener("hashchange", readLink);
    };
  }, []);

  useEffect(() => {
    if (!preview || !("invitation" in preview) || !('until' in preview.invitation)) return;
    const until = preview.invitation.until;
    const expire = () => {
      if (Date.now() < until) return;
      setPreview(current => current === preview ? { error: unusableInvite } : current);
    };
    const timer = setTimeout(() => setPreview(current => current === preview ? { error: unusableInvite } : current),
      Math.max(0, until - Date.now()));
    document.addEventListener("visibilitychange", expire);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", expire);
    };
  }, [preview]);

  useEffect(() => {
    const stop = new AbortController();
    void localNetworkPermission().then(status => {
      if (!status || stop.signal.aborted) return;
      const refresh = () => setLanAccess(status.state);
      lanPermission.current = status;
      status.addEventListener("change", refresh, { signal: stop.signal });
      refresh();
    });
    return () => {
      stop.abort();
      lanPermission.current = null;
    };
  }, []);

  useEffect(() => {
    if (!protect) return;
    const guard = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [protect]);

  function leave() {
    if (protect && !window.confirm("离开将中止传输并清除临时文件。请先确认文件已保存。确定离开？")) return false;
    shutdown();
    setPanels([]);
    setState(null);
    setPreview(null);
    return true;
  }

  function publisher(epoch: number) {
    const current = queues.current;
    const refresh = () => {
      if (generation.current === epoch) setPanels(Array.from(current.values(), queue => queue.snapshot()));
    };
    return (next: GuestState) => {
      if (generation.current !== epoch) return;
      if (next.phase === "closed") {
        probe.current = null;
        session.current = null;
        for (const queue of current.values()) queue.release();
        current.clear();
      }
      const peers = next.phase === "joined" ? next.peers : [];
      for (const [id, queue] of current) {
        if (!peers.some(peer => peer.id === id && peer.channel === queue.peer.channel)) queue.disconnect();
      }
      for (const peer of peers) {
        if (peer.channel.readyState !== "open") continue;
        const previous = current.get(peer.id);
        if (previous?.peer.channel === peer.channel) continue;
        previous?.release();
        current.set(peer.id, new PeerQueue(peer, refresh));
      }
      refresh();
      setState(next);
    };
  }

  function discoverExtension() {
    if (site !== "staging" || !leave()) return;
    setMode("extension");
    try {
      session.current = connectGuest(publisher(generation.current));
    } catch {
      shutdown();
      setState({ ...closed, notice: "无法开始查找。请在支持 WebRTC 的浏览器中打开本页。" });
    }
  }

  async function discoverLan() {
    // With a still-unparsed invite do not substitute DNS discovery for consent.
    if (location.hash.startsWith("#sidesend=") || !leave()) return;
    setMode("lan");
    setState({ ...closed, phase: "finding" });
    const request = new AbortController();
    probe.current = request;
    const epoch = generation.current;
    try {
      const connect = await findLanHost(request.signal, lanPermission.current);
      if (epoch !== generation.current || request.signal.aborted) return;
      session.current = connect(publisher(epoch));
      probe.current = null;
    } catch (error) {
      if (epoch !== generation.current) return;
      probe.current = null;
      setState({ ...closed, notice: error instanceof Error ? error.message : "无法访问本地房主（D1）。" });
    }
  }


  async function joinInvitation(invitation: LanJoin) {
    const expired = () => 'until' in invitation && invitation.until <= Date.now();
    if (expired()) {
      setPreview({ error: unusableInvite });
      return;
    }
    if (!leave()) return;
    setMode("invite");
    setState({ ...closed, phase: "finding" });
    const request = new AbortController();
    probe.current = request;
    const epoch = generation.current;
    let transport: Awaited<ReturnType<typeof openLanLinkTransport>> | undefined;
    try {
      const permission = lanPermission.current;
      if (permission?.state === "denied") {
        setState({ ...closed, notice: "本站的本地网络访问已被浏览器拒绝。只有信任此网络和本站时才调整站点权限。" });
        probe.current = null;
        return;
      }
      transport = await openLanLinkTransport(invitation, request.signal);
      if (epoch !== generation.current || request.signal.aborted) return;
      const connect = await findLanHostFromLink(request.signal, permission, { ...transport, invitation });
      if (epoch !== generation.current || request.signal.aborted) return;
      session.current = connect(publisher(epoch));
      probe.current = null;
      transport = undefined; // The active session owns frame cleanup now.
    } catch (error) {
      if (epoch !== generation.current) return;
      probe.current = null;
      setState({ ...closed, notice: error instanceof LanInvitationError ? error.message : expired()
        ? unusableInvite
        : "此浏览器未能打开邀请的本地连接（L3）。请确认房主仍开房，且使用支持本地网络访问的浏览器。没有改用云端。" });
    } finally {
      transport?.close();
    }
  }

  const short = preview && "invitation" in preview && "kind" in preview.invitation ? preview.invitation : null;

  return (
    <div lang="zh-CN" data-testid="sidesend" data-phase={phase} className={s.page}>
      <div className={s.heading}>
        <h1>桌边传 <span>SideSend</span></h1>
        {site === "staging" && <span className={s.stage}>测试版</span>}
      </div>

      {preview && available ? (
        <section data-testid="invite-preview" className={s.nearby}>
          <h2 aria-live="polite">{short ? "通过局域网短地址加入" : "通过邀请链接加入"}</h2>
          {"invitation" in preview ? <>
            <p>只在你认识房主、且设备连着同一个可信 Wi-Fi 时加入。文件默认直传，接收仍须逐个确认。</p>
            {short
              ? <p>短地址 <code>{short.ip}:48862/sidesend</code> 不验证房主身份。点击加入前不会连接这个地址。</p>
              : <p>打开此页不会连接房间。请勿转发此链接。</p>}
          </> : <p role="status" className={s.notice}>{preview.error}</p>}
          <div className={s.actions}>
            {"invitation" in preview && <button data-testid="invite-join" className={s.primary} onClick={() => void joinInvitation(preview.invitation)}>
              {short ? "加入本地房间" : "加入邀请的房间"}<ArrowRight size={17} aria-hidden />
            </button>}
            <button data-testid="invite-dismiss" onClick={() => { setPreview(null); setState(null); }}>返回自动发现</button>
          </div>
        </section>
      ) : joined ? (
        <>
          <div className={s.line}>
            <h2><Wifi aria-hidden size={20} /><span data-testid="room">{state?.room}</span></h2>
            <button data-testid="leave" onClick={leave}>退出房间</button>
          </div>
          <p>本机：<strong data-testid="self">{state?.self}</strong> · 已直连 {active.length} 台设备{canForwardTo > 0 && " · 可选房主中转 " + canForwardTo + " 台"}</p>
          <p className={s.muted}>{awake ? "已保持亮屏。" : "请保持亮屏。"}传输时不要切到后台。请及时保存文件，房间关闭或离开后将无法下载。</p>
          {state?.hostShare && <GuestSharePanel {...state.hostShare} />}
          {active.length ? (
            <p className={s.guide}>先当面确认对方屏幕上的设备代号。代号是临时标识，不代表身份已验证。可多选，每个最多 64 MiB，对方逐个确认。</p>
          ) : (
            !canForwardTo && <div className={s.empty}>
              <Radio size={22} aria-hidden />
              <div>
                <h3>等待另一台设备</h3>
                <p>{mode !== "extension" ? "让对方也打开此页并加入房间。房主电脑也要用浏览器加入；默认直传，只有主动选择时才经房主转发。" : "让对方也打开此页，通过旧版诊断入口加入房间。"}</p>
              </div>
            </div>
          )}
        </>
      ) : (
        <section className={s.nearby}>
          <div className={s.art} aria-hidden>
            <Laptop size={48} strokeWidth={1.45} />
            <span /><span /><span />
            <Smartphone size={38} strokeWidth={1.6} />
          </div>
          <h2 aria-live="polite">
            {phase === "finding" ? mode === "invite" ? "正在联系邀请中的房间…" : "正在查找附近的房间…"
              : phase === "pending" ? mode !== "extension" ? "正在加入本地房间…" : "等房主允许你加入"
              : phase === "found" ? "找到一个房间"
              : phase === "closed" ? "连接已结束" : "和身边的人互传文件"}
          </h2>
          {available ? <>
            <p>一台电脑开房，同一 Wi-Fi 上的设备点击加入。每个文件最多 64 MiB。</p>
            <div className={s.privacy}>
              <LockKeyhole size={16} aria-hidden />
              <p>点击后只联系本地房间并加密交换连接信息。房间和设备身份未经验证，只在可信 Wi-Fi 使用，且仅发送给你认识的人。文件默认设备间直传。若失败，可选择仅在本地经信任的房主中转。每次接收仍要确认。</p>
            </div>
          </> : <>
            {state?.room && <strong data-testid="room" className={s.room}>{state.room}</strong>}
            {phase === "finding" && <p data-testid="discovery-stage" data-stage={state?.discovery}>
              {mode !== "extension" ? lanAccess === "granted"
                ? "已获本站的本地网络权限，正在联系房主…"
                : "正在查找。如果浏览器询问本站能否访问本地网络，请先在提示中选择。"
                : state?.discovery === "checking" ? "已收到邀请，正在验证局域网直连…"
                : state?.discovery === "waiting" ? "匹配服务已连接，正在等待同网络出口的房主…"
                : "正在连接匹配服务…"}
            </p>}
            {phase === "found" && mode === "extension" && <p>先和房主核对房间名，再申请加入。</p>}
            {phase === "pending" && <p>{mode !== "extension" ? "正在加密交换连接信息，不需要房主操作。" : "请房主核对本机名称，再允许加入。"}</p>}
            {state?.self && <p>本机：<strong data-testid="self">{state.self}</strong></p>}
          </>}
          <div className={s.actions}>
            {available && <button data-testid="discover" className={s.primary} onClick={discoverLan}>
              {phase === "closed" && mode !== "invite" ? "重新加入本地房间" : "加入本地房间"}<ArrowRight size={17} aria-hidden />
            </button>}
            {phase === "found" && mode === "extension" && <button data-testid="join" className={s.primary} onClick={() => session.current?.join()}>申请加入</button>}
            {!available && <button data-testid="leave" onClick={leave}>{phase === "finding" ? "停止查找" : "取消"}</button>}
          </div>
        </section>
      )}
      {state?.notice && <p className={s.notice} data-testid="sidesend-notice" role="status">{state.notice}</p>}
      {state?.family && (phase === "finding" || phase === "closed") && <p className={s.muted} data-testid="discovery-family">匹配连接：{state.family}（不显示 IP）</p>}
      {panels.map(panel => <Device key={panel.id} panel={panel} />)}
      {available && !preview && <Install site={site} discoverExtension={discoverExtension} />}
      {joined && state?.forward && <ForwardPanel controller={state.forward} />}
      <Help />
    </div>
  );
}
