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
  sending: "正在发送",
  receiving: "正在接收并校验",
  received: "校验通过，可以保存",
  delivered: "对方已收到",
  declined: "未接收",
  failed: "未完成",
};

function isActive(transfer: Transfer) {
  return ["offered", "waiting", "sending", "receiving"].includes(transfer.status);
}

function SendFile({ controller, peerKey, busy, paused }: {
  controller: LanForward; peerKey: string; busy: boolean; paused: boolean;
}) {
  const [starting, setStarting] = useState(false);
  const [hint, setHint] = useState("");
  const inFlight = useRef(false);
  const disabled = paused || busy || starting;

  async function choose(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const files = input.files;
    const file = files?.length === 1 ? files[0] : undefined;
    input.value = "";
    if (disabled || inFlight.current || !files) return;
    if (!file || file.webkitRelativePath || file.size > limit) {
      setHint("请只选一个不超过 64 MiB 的文件，不支持文件夹。");
      return;
    }
    inFlight.current = true;
    setStarting(true);
    setHint("");
    try { await controller.offer(peerKey, file); }
    catch { setHint("无法发出发送请求，请确认房主电脑仍在线。"); }
    finally { inFlight.current = false; setStarting(false); }
  }

  return <>
    <div className={s.actions}>
      <label className={`${s.button} ${f.picker}`} aria-disabled={disabled}>选择文件
        <input data-testid="forward-files" aria-label="选择文件并发出发送请求"
          className={f.fileInput} type="file" disabled={disabled}
          onChange={event => void choose(event)} />
      </label>
    </div>
    {starting && <p role="status">正在发出发送请求…</p>}
    {hint && <p role="status" className={s.notice}>{hint}</p>}
  </>;
}

function TransferRow({ controller, transfer, paused, archived }: {
  controller: LanForward; transfer: Transfer; paused: boolean; archived: boolean;
}) {
  const [acting, setActing] = useState(false);
  const [hint, setHint] = useState("");
  const active = useRef(false);
  const { direction, id, peer, bytes, progress, status, name, url } = transfer;
  const incoming = direction === "incoming";
  const needsAnswer = incoming && status === "offered";
  const label = paused && isActive(transfer) ? "连接恢复前暂停"
    : incoming && status === "waiting" ? "正在准备接收"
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
        onClick={() => void act(() => paused ? controller.cancel(id) : controller.answer(id, false))}>{paused ? "取消接收" : "拒绝"}</button>
      <button type="button" className={s.primary} data-testid="forward-accept" disabled={acting || paused}
        onClick={() => { if (!paused) void act(() => controller.answer(id, true)); }}>接收文件</button>
    </div>}
    {isActive(transfer) && !needsAnswer && <button type="button" data-testid="forward-cancel"
      disabled={acting} onClick={() => void act(() => controller.cancel(id))}>取消传输</button>}
    {verified && <div className={s.actions}>
      <a data-testid="forward-save" href={url} download={displayName || "接收文件"} className={s.button}>保存文件</a>
      {archived && <button type="button" data-testid="forward-dismiss" onClick={() => controller.cancel(id)}>清除临时副本</button>}
    </div>}
  </li>;
}

export default function GuestForwardPanel({ controller, paused = false, archived = false }: {
  controller: LanForward; paused?: boolean; archived?: boolean;
}) {
  const { peers, transfers, notice } = controller.view;
  if (!peers.length && !transfers.length && !notice) return null;

  return <section className={f.panel} aria-label={archived ? "已校验的本地文件" : "向局域网设备发送文件"}>
    <h2>{archived ? "已接收的文件" : "向附近设备发送文件"}</h2>
    {archived ? <p>房间已结束。以下文件已完成校验，仍可保存在此设备。离开或刷新此页会清除临时副本。</p> : <>
      <p>选中文件后会向对应设备发出请求。对方同意后，文件才会加密并经房主电脑内存转发，不上传云端，房主脚本不写文件。接收方校验通过后可以保存。</p>
      <p>只在信任房主、对方和当前 Wi-Fi 时使用。先当面核对设备代号，它不代表身份已验证。传输时保持房主电脑与双方网页开启。</p>
    </>}
    {notice && <p role="status" className={s.notice}>{notice}</p>}
    {!archived && peers.map(peer => <section className={f.peer} data-testid="forward-peer" key={peer.key}
      aria-label={`${guestName(peer.id)} 的发送操作`}>
      <div className={s.line}>
        <h3>{guestName(peer.id)}</h3>
        <SendFile controller={controller} peerKey={peer.key} paused={paused}
          busy={transfers.some(transfer => transfer.peer === peer.id && isActive(transfer))} />
      </div>
    </section>)}
    {transfers.length > 0 && <ul className={f.transfers} aria-label="文件传输">
      {transfers.map(transfer => <TransferRow key={transfer.id} controller={controller} transfer={transfer} paused={paused} archived={archived} />)}
    </ul>}
  </section>;
}

export { GuestForwardPanel };
