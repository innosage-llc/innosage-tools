"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  ArrowRight, Download, Laptop, LockKeyhole, Radio, Smartphone, Wifi,
} from "lucide-react";
import { SIDE_SEND_COMPANY_ORIGIN, SIDE_SEND_PRODUCTION_ORIGIN, sideSendSite } from "@/lib/sidesend-sites.mjs";
import { useScreenAwake } from "../lan-share/screen-awake";
import type { GuestState } from "./guest-session";
import { findLanHost, findLanHostFromLink, LanInvitationError, localNetworkPermission } from "./guest-lan-session";
import { openLanLinkTransport, readLanJoin, type LanJoin } from "./guest-join-link";
import GuestSharePanel from "./guest-share-panel";
import ForwardPanel from "./guest-forward-panel";
import s from "./guest.module.css";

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

function Install({ site }: { site: Site }) {
  const platform = useSyncExternalStore(subscribePlatform, clientPlatform, serverPlatform);
  const suffix = site === "production" ? "-prod-0.3.8" : "-0.3.8";
  const windowsScript = "sidesend-host" + suffix + ".cmd";
  const downloads = [
    { os: "mac", name: "macOS ZIP", href: "/tools/sidesend-lan-mac" + suffix + ".zip" },
    { os: "windows", name: "Windows 脚本", href: "/tools/" + windowsScript },
  ];
  if (platform === "windows") downloads.reverse();
  return (
    <section className={s.install}>
      <h2><Laptop size={22} aria-hidden />{platform === "mobile" ? "开房需要一台电脑" : "在电脑上开房间"}</h2>
      {platform === "mobile" ? <p>手机无需安装，只负责加入。请在同一 Wi-Fi 下，用 Mac 或 Windows 电脑打开本页下载房主脚本。手机能否加入取决于浏览器和网络；不支持选择保存位置的浏览器只能发送，不能接收。iPhone 真机尚未验证。</p> : <>
        <p>房主脚本 · v0.3.8 · 无需安装扩展，不需要 npm install</p>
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
    </section>
  );
}

function Help() {
  return (
    <details className={s.help}>
      <summary>找不到房间或设备？</summary>
      <p>确认房主脚本仍在运行，所有设备连的是同一个可信网络。访客 Wi-Fi、VPN 或网络隔离可能阻止发现。请先用桌面 Chrome 试用；如浏览器提示本地网络访问，确认是本站再允许。没有权限提示也不代表已经连接。自动发现找不到时，可以请房主发一条新的邀请链接。</p>
      <p>已加入但看不到对方？请确认对方也加入了同一个房间，并保持双方网页和房主脚本打开。连接短暂中断时，网页会尝试重连，已经保存的文件不受影响。房间关闭或过期后，需要房主重新开房。大文件能否传完取决于网络速度、剩余磁盘空间和房间剩余时间；中断后不会自动续传。</p>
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
  const [mode, setMode] = useState<"lan" | "invite">("lan");
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const probe = useRef<AbortController | null>(null);
  const lanPermission = useRef<PermissionStatus | null>(null);
  const [lanAccess, setLanAccess] = useState<PermissionState | "unknown">("unknown");
  const session = useRef<ReturnType<Awaited<ReturnType<typeof findLanHost>>> | null>(null);
  const generation = useRef(0);
  const retained = useRef<GuestState["forward"]>(undefined);
  const phase = state?.phase ?? "idle";
  const reconnecting = phase === "reconnecting";
  const inRoom = phase === "joined" || reconnecting;
  const forwardView = state?.forward?.view;
  const deviceCount = forwardView?.peers.length ?? 0;
  const relayProtect = forwardView?.transfers.some(transfer =>
    ["offered", "choosing", "waiting", "sending", "receiving", "committing"].includes(transfer.status)) ?? false;
  const committing = forwardView?.transfers.some(transfer => transfer.status === "committing") ?? false;
  const available = phase === "idle" || phase === "closed";
  const awake = useScreenAwake(inRoom && (deviceCount > 0 || relayProtect));

  const shutdown = useCallback(() => {
    generation.current++;
    probe.current?.abort();
    probe.current = null;
    session.current?.close();
    session.current = null;
    retained.current?.dispose();
    retained.current = undefined;
  }, []);

  useEffect(() => {
    const hide = () => {
      shutdown();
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
    if (!relayProtect) return;
    const guard = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [relayProtect]);

  function leave() {
    if (committing) return false;
    if (relayProtect && !window.confirm("离开将中止尚未完成的传输。已保存的文件不受影响。确定离开？")) return false;
    shutdown();
    setState(null);
    setPreview(null);
    return true;
  }

  function publisher(epoch: number) {
    return (next: GuestState) => {
      if (generation.current !== epoch) return;
      if (next.phase === "closed") {
        probe.current = null;
        session.current = null;
        retained.current = next.forward;
      }
      setState(next);
    };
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
            <p>只在你认识房主、且设备连着同一个可信 Wi-Fi 时加入。文件仅经房主电脑在局域网内转发，接收仍须逐个确认。</p>
            {short
              ? <p>短地址 <code>{short.ip}:48862/sidesend</code> 不验证房主身份。它只打开此页；点击加入后才建立房间连接。</p>
              : <p>打开此页不会连接房间。请勿转发此链接。</p>}
          </> : <p role="status" className={s.notice}>{preview.error}</p>}
          <div className={s.actions}>
            {"invitation" in preview && <button data-testid="invite-join" className={s.primary} disabled={committing} onClick={() => void joinInvitation(preview.invitation)}>
              {short ? "加入本地房间" : "加入邀请的房间"}<ArrowRight size={17} aria-hidden />
            </button>}
            <button data-testid="invite-dismiss" onClick={() => { setPreview(null); if (state?.phase !== "closed") setState(null); }}>返回自动发现</button>
          </div>
        </section>
      ) : inRoom ? (
        <>
          <div className={s.line}>
            <h2><Wifi aria-hidden size={20} /><span data-testid="room">{state?.room}</span></h2>
            <button data-testid="leave" disabled={committing} onClick={leave}>退出房间</button>
          </div>
          <p>本机：<strong data-testid="self">{state?.self}</strong>{!reconnecting && (" · 附近设备 " + deviceCount + " 台")}</p>
          {reconnecting && <p className={s.notice} data-testid="sidesend-reconnecting" role="status">
            本地连接已中断，正在重连（最多 12 秒）。暂不能发送或接收新文件，已经保存的文件不受影响。
          </p>}
          <p className={s.muted}>{awake ? "已保持亮屏。" : "请保持亮屏。"}传输时请勿关闭或刷新网页，也不要切到后台。</p>
          {!reconnecting && state?.hostShare && <GuestSharePanel {...state.hostShare} />}
          {!reconnecting && deviceCount === 0 && <div className={s.empty}>
            <Radio size={22} aria-hidden />
            <div>
              <h3>等待另一台设备</h3>
              <p>让对方也打开此页并加入房间。房主电脑同样可从浏览器加入并收发文件。</p>
            </div>
          </div>}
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
              : phase === "pending" ? "正在加入本地房间…"
              : phase === "found" ? "找到一个房间"
              : phase === "closed" ? "连接已结束" : "和身边的人互传文件"}
          </h2>
          {available ? <>
            <p>一台电脑开房，同一 Wi-Fi 上的设备点击加入。一次选择一个文件。接收方先选保存位置，校验通过后文件直接存到那里。</p>
            <div className={s.privacy}>
              <LockKeyhole size={16} aria-hidden />
              <p>点击后只联系本地房间并加密交换连接信息。只在信任房主、收件人和当前 Wi-Fi 时使用，先和对方核对设备代号。文件经房主电脑在局域网内转发，不上传云端；每个文件仍需接收方确认。</p>
            </div>
          </> : <>
            {state?.room && <strong data-testid="room" className={s.room}>{state.room}</strong>}
            {phase === "finding" && <p data-testid="discovery-stage" data-stage={state?.discovery}>
              {lanAccess === "granted"
                ? "已获本站的本地网络权限，正在联系房主…"
                : "正在查找。如果浏览器询问本站能否访问本地网络，请先在提示中选择。"}
            </p>}
            {phase === "pending" && <p>正在加密交换连接信息，不需要房主操作。</p>}
            {state?.self && <p>本机：<strong data-testid="self">{state.self}</strong></p>}
          </>}
          <div className={s.actions}>
            {available && <button data-testid="discover" className={s.primary} disabled={committing} onClick={discoverLan}>
              {phase === "closed" && mode !== "invite" ? "重新加入本地房间" : "加入本地房间"}<ArrowRight size={17} aria-hidden />
            </button>}
            {!available && <button data-testid="leave" onClick={leave}>{phase === "finding" ? "停止查找" : "取消"}</button>}
          </div>
        </section>
      )}
      {state?.notice && <p className={s.notice} data-testid="sidesend-notice" role="status">{state.notice}</p>}
      {available && !preview && <Install site={site} />}
      {state?.forward && (inRoom || phase === "closed") &&
        <ForwardPanel controller={state.forward} paused={reconnecting} archived={phase === "closed"} />}
      <Help />
    </div>
  );
}
