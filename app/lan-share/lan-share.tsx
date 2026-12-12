"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Image from "next/image";
import { Plus } from "lucide-react";
import { PeerChat, mediaType, type ChatView, type Transfer } from "./chat";
import { applyAnswer, iceServers, invitationLifetime, invitationQr, localSdp, readInvitation, selectedRoute } from "./pairing";
import { canChooseDestination } from "./destination";
import { readQrImage, Scanner } from "./scanner";
import { useScreenAwake } from "./screen-awake";

type Phase = "idle" | "offer" | "answer" | "connecting" | "chat";
type Session = {
  pc: RTCPeerConnection;
  signal: AbortController;
  id: string;
  expires: number;
  role: "offer" | "answer";
  timer?: ReturnType<typeof setTimeout>;
  recoveryTimer?: ReturnType<typeof setTimeout>;
  chat?: PeerChat;
};
const emptyChat: ChatView = { messages: [], note: "" };
const base = "inline-flex min-h-11 items-center justify-center gap-2 rounded-xl px-4 py-2 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-orange-700 disabled:opacity-50";
const primary = `${base} bg-orange-700 text-white hover:bg-orange-800`;
const secondary = `${base} border border-zinc-300 bg-white text-zinc-900 hover:bg-zinc-50`;
const filePhases = {
  offered: "等待接收确认", sending: "正在发送", receiving: "正在接收", received: "文件已接收",
  declined: "已拒收", cancelled: "已取消", failed: "传输失败，未确认送达",
};
const recoveryGraceMs = 60_000;
const reconnectNotice = "连接已断开，请重新配对。";
const connectionError = "无法建立直连。请检查网络后重新配对。";

function byteUnits(bytes: number) {
  if (bytes >= 1024 * 1024) return { scale: 1024 * 1024, unit: "MiB" };
  if (bytes >= 1024) return { scale: 1024, unit: "KiB" };
  return { scale: 1, unit: "B" };
}

function amount(bytes: number, scale: number) {
  return (bytes / scale).toLocaleString(undefined, { maximumFractionDigits: scale === 1 ? 0 : 1 });
}

function TransferProgress({ file }: { file: Transfer }) {
  const [now, setNow] = useState(0);
  useEffect(() => {
    const clock = setInterval(() => setNow(performance.now()), 500);
    return () => clearInterval(clock);
  }, []);
  const { scale, unit } = byteUnits(file.size);
  const totals = `${amount(file.bytes, scale)} / ${amount(file.size, scale)} ${unit}`;
  const rate = now - (file.sampledAt ?? now) < 2000 ? file.rate ?? 0 : 0;
  const speed = byteUnits(rate);
  return (
    <>
      <p className="mt-1 text-sm tabular-nums text-zinc-600">
        {totals} · {amount(rate, speed.scale)} {speed.unit}/s
      </p>
      <progress className="mt-2 w-full accent-orange-500" aria-label="文件传输进度" aria-valuetext={totals}
        max={file.size || 1} value={file.bytes} />
    </>
  );
}

function MediaPreview({ src, type, name }: { src: string; type: string; name: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  const fail = () => setFailed(true);
  if (type.startsWith("image/")) {
    return <Image src={src} alt={name} unoptimized width={320} height={180} onError={fail}
      className="mb-2 h-auto max-h-56 w-full rounded-lg object-contain" />;
  }
  return type.startsWith("video/")
    ? <video src={src} controls playsInline preload="metadata" onError={fail} aria-label={name}
        className="mb-2 max-h-56 w-full rounded-lg bg-zinc-900" />
    : <audio src={src} controls preload="metadata" onError={fail} aria-label={name}
        className="mb-2 max-w-full" />;
}

function FileTransfer({ file, mine, chat, paused }: { file: Transfer; mine?: boolean; chat?: PeerChat; paused?: boolean }) {
  const type = mediaType(file.name);
  const kind = type?.startsWith("image/") ? "图片" : type?.startsWith("video/") ? "视频" : type ? "音频" : "文件";
  const active = file.phase === "sending" || file.phase === "receiving";
  const size = byteUnits(file.size);
  const canPick = canChooseDestination();
  const phase = file.phase === "received"
    ? mine ? "已送达" : file.url ? "文件已接收" : "文件已接收并保存"
    : filePhases[file.phase];
  return (
    <section className={`min-w-0 max-w-full rounded-2xl px-3.5 py-3 ${mine ? "bg-orange-50" : "bg-zinc-100"}`}
      aria-label={mine ? "发送文件" : "收到文件"}>
      {file.preview && type && <MediaPreview src={file.preview} name={file.name} type={type} />}
      <p className="break-all font-medium">{file.name}</p>
      <p className="mt-1 text-sm text-zinc-600" role="status">
        {!active && `${kind} · ${amount(file.size, size.scale)} ${size.unit} · `}
        {phase}
      </p>
      {active && <TransferProgress file={file} />}
      {file.phase === "offered" && !mine && !canPick &&
        <p className="mt-1 text-sm text-zinc-600">文件先写入浏览器临时空间，接收完成后可保存。</p>}
      <div className="mt-2 flex flex-wrap gap-2 empty:hidden">
        {file.phase === "offered" && !mine && <>
          <button className={primary} disabled={file.choosing || paused} onClick={() => void chat?.acceptFile(true)}>
            {file.choosing ? "正在打开保存位置…" : canPick ? "选择位置并接收" : "接收文件"}
          </button>
          <button className={secondary} disabled={paused} onClick={() => void chat?.acceptFile(false)}>拒收</button>
        </>}
        {(active || (mine && file.phase === "offered")) && (
          <button className={secondary} disabled={paused} onClick={() => chat?.cancelFile(mine ? "outgoing" : "incoming")}>取消传输</button>
        )}
        {file.url && <a className={primary} href={file.url} download={file.name}>保存文件</a>}
      </div>
    </section>
  );
}

function closeSession(session: Session | null, notify = false) {
  if (!session) return false;
  session.signal.abort();
  clearTimeout(session.timer);
  clearTimeout(session.recoveryTimer);
  const interrupted = session.chat?.release(notify) ?? false;
  if (notify && session.chat) {
    // Give the ordered channel a moment to deliver the disconnect before closing the transport.
    setTimeout(() => session.pc.close(), 700);
  } else session.pc.close();
  return interrupted;
}

export default function LanShare() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [qr, setQr] = useState<Awaited<ReturnType<typeof invitationQr>> | null>(null);
  const [scanning, setScanning] = useState(false);
  const [notice, setNotice] = useState("");
  const [view, setView] = useState(emptyChat);
  const [draft, setDraft] = useState("");
  const [route, setRoute] = useState("");
  const awake = useScreenAwake(phase === "chat");
  const session = useRef<Session | null>(null);
  const scanVersion = useRef(0);

  const finish = useCallback((message: string, notify = false) => {
    const previous = session.current;
    session.current = null;
    const interrupted = closeSession(previous, notify);
    scanVersion.current++;
    setPhase("idle");
    setQr(null);
    setScanning(false);
    setView(emptyChat);
    setDraft("");
    setRoute("");
    setNotice(interrupted ? `${message} 文件传输已中断。` : message);
  }, []);

  const start = useCallback(async (invitation?: Awaited<ReturnType<typeof readInvitation>>) => {
    const previous = session.current;
    session.current = null;
    closeSession(previous);
    setQr(null);
    setNotice("");
    setPhase(invitation ? "answer" : "offer");

    let next: Session | undefined;
    try {
      const pc = new RTCPeerConnection({ iceServers });
      const role = invitation ? "answer" : "offer";
      const current: Session = {
        pc, role, signal: new AbortController(),
        id: invitation?.id ?? crypto.randomUUID(),
        expires: invitation?.expires ?? Date.now() + invitationLifetime,
      };
      next = current;
      session.current = next;
      const onChannel = (channel: RTCDataChannel) => {
        if (channel.label !== "tablesend-qr-v1" || session.current !== current || current.chat) {
          channel.close();
          return;
        }
        const connect = () => {
          if (session.current !== current || current.chat) return;
          clearTimeout(current.timer);
          scanVersion.current++;
          setScanning(false);
          setQr(null);
          setNotice("");
          current.chat = new PeerChat(channel, setView, () => finish("对方已断开连接。"));
          setPhase("chat");
          const updateRoute = () => {
            void selectedRoute(pc).then(path => { if (session.current === current) setRoute(path); }).catch(() => {});
          };
          pc.sctp?.transport.iceTransport.addEventListener("selectedcandidatepairchange", updateRoute, { signal: current.signal.signal });
          updateRoute();
        };
        channel.onopen = connect;
        channel.onclose = () => { if (session.current === current) finish(reconnectNotice); };
        if (channel.readyState === "open") connect();
      };
      const checkConnection = () => {
        if (session.current !== current) return;
        const state = pc.connectionState;
        if (state === "failed" || state === "closed" || (state === "disconnected" && !current.chat)) {
          finish(current.chat ? reconnectNotice : connectionError);
        } else if (state === "connected") {
          clearTimeout(current.recoveryTimer);
          current.recoveryTimer = undefined;
          current.chat?.setPaused(false);
        } else if (state === "disconnected" && current.chat && current.recoveryTimer === undefined) {
          current.chat.setPaused(true);
          current.recoveryTimer = setTimeout(() => {
            if (session.current !== current) return;
            if (pc.connectionState === "connected") checkConnection();
            else finish(reconnectNotice);
          }, recoveryGraceMs);
        }
      };
      pc.onconnectionstatechange = checkConnection;
      const onVisible = () => { if (document.visibilityState === "visible") checkConnection(); };
      document.addEventListener("visibilitychange", onVisible, { signal: current.signal.signal });
      window.addEventListener("pageshow", onVisible, { signal: current.signal.signal });
      current.timer = setTimeout(() => finish("配对码已过期，请重新生成。"), Math.max(0, current.expires - Date.now()));
      if (invitation) {
        pc.ondatachannel = ({ channel }) => onChannel(channel);
        await pc.setRemoteDescription({ type: "offer", sdp: invitation.sdp });
      } else onChannel(pc.createDataChannel("tablesend-qr-v1"));
      const sdp = await localSdp(pc, role, current.signal.signal);
      const code = await invitationQr({ type: role, id: current.id, expires: current.expires, sdp });
      if (session.current === current && !current.chat) setQr(code);
    } catch (error) {
      if (session.current === (next ?? null)) {
        finish(error instanceof Error && error.message.startsWith("配对") ? error.message : connectionError);
      }
    }
  }, [finish]);

  useEffect(() => {
    const onPageHide = (event: PageTransitionEvent) => { if (!event.persisted) finish(reconnectNotice); };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      const previous = session.current;
      session.current = null;
      closeSession(previous);
    };
  }, [finish]);

  const scanCode = useCallback(async (code: string) => {
    const attempt = ++scanVersion.current;
    setScanning(false);
    setNotice("");
    const current = session.current;
    if (!current || current.chat || current.role === "answer" || current.pc.signalingState !== "have-local-offer") return;
    try {
      const remote = await readInvitation(code);
      if (attempt !== scanVersion.current || session.current !== current || current.chat) return;
      if (remote.type === "offer") {
        if (remote.id === current.id) throw new Error("请扫描对方的二维码。");
        await start(remote);
      } else {
        if (current.role !== "offer" || remote.id !== current.id || remote.expires !== current.expires ||
            current.pc.signalingState !== "have-local-offer") throw new Error("回应码与本次配对不匹配。");
        setQr(null);
        setPhase("connecting");
        clearTimeout(current.timer);
        current.timer = setTimeout(() => finish(connectionError), 22_000);
        try { await applyAnswer(current.pc, remote.sdp, current.signal.signal); }
        catch { if (session.current === current) finish(connectionError); }
      }
    } catch (error) {
      if (attempt === scanVersion.current && session.current === current) {
        setNotice(error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) ? error.message : "无法读取配对码。");
      }
    }
  }, [finish, start]);

  const chat = session.current?.chat;
  const timeline = useRef<HTMLUListElement>(null);
  const followLatest = useRef(true);
  const entryCount = view.messages.length;
  useEffect(() => {
    if (phase !== "chat") followLatest.current = true;
    const list = timeline.current;
    if (list && followLatest.current) list.scrollTop = list.scrollHeight;
  }, [phase, entryCount]);
  return (
    <section className={`mx-auto w-full text-zinc-900 ${phase === "chat" ? "flex h-[calc(100dvh-8rem)] min-h-80 max-w-2xl flex-col" : "max-w-xl py-4 text-center sm:py-12"}`}>
      <header className={`flex items-center gap-3 ${phase === "chat" ? "justify-between" : "justify-center"}`}>
        <h1 className="text-3xl font-semibold tracking-tight">扫码互传</h1>
        {phase === "chat" && <button className={secondary} onClick={() => finish("已断开连接。", true)}>断开连接</button>}
      </header>
      {notice && <p className="mt-4 text-sm text-zinc-700" role="status">{notice}</p>}
      {phase === "chat" ? (
        <>
          <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-zinc-200 pb-3 text-sm text-zinc-600">
            <p role="status">{view.paused ? "等待连接恢复…" : "已连接"}</p>
            {route && <span>· {route}</span>}
            <span>· {awake ? "屏幕常亮" : "请保持网页在前台"}</span>
          </div>
          <ul ref={timeline} aria-label="聊天记录" className="min-h-0 flex-1 space-y-3 overflow-y-auto py-4"
            onScroll={event => {
              const list = event.currentTarget;
              followLatest.current = list.scrollHeight - list.clientHeight - list.scrollTop < 56;
            }}>
            {view.messages.map(entry => (
              <li key={`${entry.mine}-${"file" in entry ? "file" : "text"}-${entry.id}`}
                className={`flex ${entry.mine ? "justify-end" : "justify-start"}`}>
                {"file" in entry ? (
                  <div className="max-w-[90%]"><FileTransfer file={entry.file} mine={entry.mine} chat={chat} paused={view.paused} /></div>
                ) : (
                  <div className="max-w-[90%]">
                    <p className={`whitespace-pre-wrap break-words rounded-2xl px-3.5 py-2.5 text-sm ${entry.mine ? "bg-orange-50" : "bg-zinc-100"}`}>{entry.text}</p>
                    {entry.mine && entry.delivered && <p className="mt-1 text-right text-xs text-zinc-600">已送达</p>}
                  </div>
                )}
              </li>
            ))}
          </ul>
          {view.note && <p role="status" className="py-1 text-sm text-zinc-700">{view.note}</p>}
          <form className="flex shrink-0 items-end gap-2 border-t border-zinc-200 bg-white pt-3" onSubmit={event => {
            event.preventDefault();
            if (chat?.text(draft)) {
              followLatest.current = true;
              setDraft("");
            }
          }}>
            <label className={`${secondary} relative size-11 cursor-pointer px-0 focus-within:outline-2 focus-within:outline-orange-700 has-disabled:opacity-50`}
              title="添加媒体或文件">
              <Plus aria-hidden="true" size={18} />
              <input aria-label="选择文件" className="absolute inset-0 size-full cursor-pointer opacity-0" type="file"
                disabled={view.paused || view.preparing || view.outgoing?.phase === "offered" || view.outgoing?.phase === "sending"}
                onChange={event => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (file && chat) {
                    followLatest.current = true;
                    void chat.offer(file);
                  }
                }} />
            </label>
            <textarea aria-label="消息" placeholder="输入消息" rows={1} value={draft} maxLength={4000}
              className="min-h-11 min-w-0 flex-1 resize-none rounded-xl border border-zinc-300 px-3 py-2.5 text-base focus:border-orange-500 focus:ring-4 focus:ring-orange-100 focus:outline-none"
              onChange={event => setDraft(event.target.value)} />
            <button type="submit" className={primary} disabled={view.paused || !draft.trim()}>发送</button>
          </form>
        </>
      ) : (
        <div className="mt-4">
          <p className="mb-6 text-sm text-zinc-600">两次扫码，开始直聊。点击「开始配对」后，浏览器会向 Google 的 STUN 服务查询公网地址。请只和信任的设备交换配对码。消息和文件通过设备直连发送。</p>
          {scanning ? <Scanner onCode={scanCode} /> : (
            qr && <div className="mx-auto w-fit max-w-full rounded-3xl border border-zinc-200 bg-zinc-50 p-4"><Image unoptimized src={qr.url} width={qr.size} height={qr.size}
              alt={phase === "answer" ? "回应二维码" : "配对二维码"}
              className="mx-auto h-auto max-w-full [image-rendering:pixelated]" /></div>
          )}
          {phase !== "idle" && !scanning && <p role="status" className="mt-3 text-sm text-zinc-600">
            {phase === "connecting" ? "正在建立直连…" : !qr ? "正在生成二维码…" :
              phase === "answer" ? "请让对方扫描这个回应码。" : "让对方扫描这个码，或扫描对方的二维码。"}
          </p>}
          <div className="mt-5 flex flex-wrap justify-center gap-2">
            {phase === "idle" && <button className={primary} onClick={() => void start()}>开始配对</button>}
            {phase === "offer" && !scanning && <button className={primary} disabled={!qr} onClick={() => setScanning(true)}>扫码连接</button>}
            {scanning && <button className={secondary} onClick={() => setScanning(false)}>关闭相机</button>}
            {qr && !scanning && <a className={secondary} href={qr.url} download="扫码互传配对码.png">保存二维码</a>}
            {phase === "offer" && <label className={`${secondary} cursor-pointer focus-within:outline-2 focus-within:outline-orange-700`}>
              导入二维码图片
              <input aria-label="导入二维码图片" className="sr-only" type="file" accept="image/*" disabled={!qr} onChange={async event => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (!file) return;
                const current = session.current;
                const attempt = ++scanVersion.current;
                const code = file.size <= 10 * 1024 * 1024 ? await readQrImage(file).catch(() => null) : null;
                if (attempt !== scanVersion.current || session.current !== current) return;
                if (code) void scanCode(code);
                else setNotice("图片中未找到可用的二维码。");
              }} />
            </label>}
            {(phase === "answer" || phase === "connecting") && (
              <button className={secondary} onClick={() => finish("已取消配对。")}>取消配对</button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
