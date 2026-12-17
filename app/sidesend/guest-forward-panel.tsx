"use client";

import { useRef, useState, type ChangeEvent } from "react";
import { guestName } from "@/lib/sidesend-rtc.mjs";
import type { LanForward } from "./guest-lan-forward";
import s from "./guest.module.css";
import f from "./guest-forward-panel.module.css";

const limit = 64 * 1024 * 1024;
type Transfer = LanForward["view"]["transfers"][number];

function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function nameForDisplay(value: string) {
  return value.slice(0, 180).replace(/[\u0000-\u001f\u007f/\\\u202a-\u202e\u2066-\u2069]/g, "_").trim() || "接收文件";
}

const statusText: Record<Transfer["status"], string> = {
  offered: "等待接收确认",
  waiting: "等待对方接收",
  sending: "正在经房主转发",
  receiving: "正在接收并校验",
  received: "校验通过，可以保存",
  delivered: "对方已收到",
  declined: "未接收",
  failed: "未完成",
};

function isActive(transfer: Transfer) {
  return ["offered", "waiting", "sending", "receiving"].includes(transfer.status);
}

function SendViaHost({ controller, peerKey, busy }: {
  controller: LanForward; peerKey: string; busy: boolean;
}) {
  const [ready, setReady] = useState(false);
  const [starting, setStarting] = useState(false);
  const [hint, setHint] = useState("");
  const optedIn = useRef<LanForward | null>(null);
  const inFlight = useRef(false);

  async function choose(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const files = input.files;
    const file = files?.length === 1 ? files[0] : undefined;
    input.value = "";
    if (optedIn.current !== controller || inFlight.current || busy || !files) return;
    if (!file || file.webkitRelativePath || file.size > limit) {
      setHint("请只选一个不超过 64 MiB 的文件，不支持文件夹。");
      return;
    }
    optedIn.current = null;
    inFlight.current = true;
    setReady(false);
    setStarting(true);
    setHint("");
    try { await controller.offer(peerKey, file); }
    catch { setHint("无法发出中转请求，请确认房主电脑仍在线。"); }
    finally { inFlight.current = false; setStarting(false); }
  }

  return <>
    <div className={s.actions}>
      {!ready && <button type="button" data-testid="forward-opt-in" className={s.primary}
        disabled={busy || starting} onClick={() => {
          optedIn.current = controller;
          setHint("");
          setReady(true);
        }}>使用房主中转</button>}
      {ready && <label className={`${s.button} ${f.picker}`}>选择一个文件
        <input data-testid="forward-files" aria-label="选择要经房主电脑中转的文件"
          className={f.fileInput} type="file" disabled={busy || starting}
          onChange={event => void choose(event)} />
      </label>}
      {ready && <button type="button" onClick={() => {
        optedIn.current = null;
        setReady(false);
        setHint("");
      }}>返回</button>}
    </div>
    {starting && <p role="status">正在发出中转请求…</p>}
    {hint && <p role="status" className={s.notice}>{hint}</p>}
  </>;
}

function TransferRow({ controller, transfer }: { controller: LanForward; transfer: Transfer }) {
  const [acting, setActing] = useState(false);
  const [hint, setHint] = useState("");
  const active = useRef(false);
  const { direction, id, peer, bytes, progress, status, name, url } = transfer;
  const incoming = direction === "incoming";
  const needsAnswer = incoming && status === "offered";
  const label = incoming && status === "waiting" ? "正在准备接收"
    : !incoming && status === "declined" ? "对方未接收" : statusText[status];
  const verified = incoming && status === "received" && typeof url === "string" && url.startsWith("blob:");
  const displayName = (incoming ? verified : true) && name ? nameForDisplay(name) : undefined;
  const percentage = Math.min(100, Math.max(0, Math.round((Number.isFinite(progress) && bytes > 0) ? progress / bytes * 100 : 0)));

  async function act(run: () => unknown) {
    if (active.current) return;
    active.current = true;
    setActing(true);
    setHint("");
    try { await run(); }
    catch { setHint("操作未完成，请确认房主电脑仍在线。"); }
    finally { active.current = false; setActing(false); }
  }

  return <li className={`${s.row} ${f.transfer}`} data-testid={incoming ? "forward-offer" : "forward-transfer"}
    data-status={status} data-direction={direction}>
    <div className={f.description}>
      <p>{incoming ? `${guestName(peer)} 发来` : `发送给 ${guestName(peer)}`}一个文件 · {size(bytes)}</p>
      {displayName && <strong dir="auto">{displayName}</strong>}
      <p role="status">{label}</p>
      {(status === "sending" || status === "receiving") && <progress
        aria-label={statusText[status]} max={100} value={percentage} />}
      {hint && <p className={s.notice} role="status">{hint}</p>}
    </div>
    {needsAnswer && <div className={s.actions}>
      <button type="button" data-testid="forward-reject" disabled={acting}
        onClick={() => void act(() => controller.answer(id, false))}>拒绝</button>
      <button type="button" className={s.primary} data-testid="forward-accept" disabled={acting}
        onClick={() => void act(() => controller.answer(id, true))}>接受中转文件</button>
    </div>}
    {isActive(transfer) && !needsAnswer && <button type="button" data-testid="forward-cancel"
      disabled={acting} onClick={() => void act(() => controller.cancel(id))}>取消中转</button>}
    {verified && <a data-testid="forward-save" href={url} download={displayName || "接收文件"} className={s.button}>保存文件</a>}
  </li>;
}

export default function GuestForwardPanel({ controller }: { controller: LanForward }) {
  const { peers, transfers, notice } = controller.view;
  if (!peers.length && !transfers.length && !notice) return null;

  return <section className={f.panel} aria-label="局域网房主中转">
    <h2>仅局域网 · 经房主电脑中转</h2>
    <p>直连失败时可手动选择中转。文件加密后由房主脚本仅在内存转发，不上传云端，房主脚本不写文件。收件设备的浏览器会暂存文件，校验通过后可以另存。</p>
    <p>仅与可信的房主和设备使用。先当面核对设备代号；代号不代表身份已验证。传输期间保持房主电脑与双方网页开启。接收方同意后才发送文件。</p>
    {notice && <p role="status" className={s.notice}>{notice}</p>}
    {peers.map(peer => <section className={f.peer} data-testid="forward-peer" key={peer.key}
      aria-label={`${guestName(peer.id)} 的房主中转`}>
      <div className={s.line}>
        <h3>{guestName(peer.id)}</h3>
        <SendViaHost controller={controller} peerKey={peer.key}
          busy={transfers.some(transfer => transfer.peer === peer.id && isActive(transfer))} />
      </div>
    </section>)}
    {transfers.length > 0 && <ul className={f.transfers} aria-label="中转文件">
      {transfers.map(transfer => <TransferRow key={transfer.id} controller={controller} transfer={transfer} />)}
    </ul>}
  </section>;
}

export { GuestForwardPanel };
