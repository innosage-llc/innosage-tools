"use client";

import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { guestName } from "@/lib/sidesend-rtc.mjs";
import { canChooseDestination } from "../lan-share/destination";
import type { LanForward } from "./guest-lan-forward";
import { activeBasename, suggestedBasename } from "./transfer-name";
import { TRANSFER_STALL_MS } from "./transfer-rate";
import s from "./guest.module.css";
import f from "./guest-forward-panel.module.css";

type Transfer = LanForward["view"]["transfers"][number];

function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

function nameForDisplay(value: string) {
  return value.replace(/[\u0000-\u001f\u007f/\\\u202a-\u202e\u2066-\u2069]/g, "_") || "接收文件";
}

const statusText: Record<Transfer["status"], string> = {
  preparing: "正在读取文件名",
  offered: "等待接收确认",
  choosing: "正在选择保存位置",
  waiting: "等待对方接收",
  sending: "正在发送",
  receiving: "正在接收并校验",
  committing: "正在完成保存，请勿关闭网页",
  received: "已校验并保存到所选位置",
  "saved-unconfirmed": "文件已保存到所选位置，但未能确认房主收到保存回执。无需再次保存。",
  delivered: "对方已保存",
  "delivery-unknown": "未收到保存回执，对方可能已经保存。重新发送前请先与对方确认。",
  declined: "未接收",
  failed: "未完成",
};

function isActive(transfer: Transfer) {
  return ["offered", "choosing", "waiting", "sending", "receiving", "committing"].includes(transfer.status);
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
    if (!file || file.webkitRelativePath) {
      setHint("请一次只选一个文件，不支持文件夹。");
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

function TransferMeter({ transfer }: { transfer: Transfer }) {
  const { direction, status, bytes, progress, speedBps, lastProgressAt } = transfer;
  const [stalledAt, setStalledAt] = useState<number>();
  const accounted = Math.min(bytes, Math.max(0, progress));
  const complete = accounted === bytes;
  const stalled = lastProgressAt !== undefined && stalledAt === lastProgressAt;
  const liveSpeed = speedBps !== undefined && Number.isFinite(speedBps) && speedBps > 0 ? speedBps : undefined;
  const rateState = complete ? "finalizing" : stalled ? "stalled" : liveSpeed ? "live" : "measuring";
  const percentage = bytes === 0 ? 100 : Math.min(complete ? 100 : 99, Math.round(accounted / bytes * 100));

  useEffect(() => {
    if (lastProgressAt === undefined || complete) return;
    // An idle display still expires even if the control channel has no events.
    // This changes only this row; it never polls the host.
    const timer = window.setTimeout(() => setStalledAt(lastProgressAt),
      Math.max(0, Math.ceil(lastProgressAt + TRANSFER_STALL_MS - performance.now())));
    return () => window.clearTimeout(timer);
  }, [complete, lastProgressAt]);

  const incoming = direction === "incoming";
  return <>
    <progress aria-label={statusText[status]} max={100} value={percentage} />
    <p className={f.progressDetails}>
      <span data-testid="forward-progress" title={incoming ? "已写入，仍须校验后才能保存" : "对方浏览器已写入的数据，仍须校验后才能保存"}>
        {incoming ? "已写入" : "已发送"} {size(accounted)} / {size(bytes)} · {percentage}%
      </span>
      <span data-testid="forward-speed" data-rate-state={rateState}>
        {complete ? incoming ? "等待校验与保存" : "等待对方保存"
          : stalled ? incoming ? "等待数据或写入" : "等待对方接收或写入"
          : liveSpeed ? `约 ${liveSpeed < 1 ? "<1 B" : size(Math.round(liveSpeed))}/s` : "测速中…"}
      </span>
    </p>
  </>;
}

function TransferRow({ controller, transfer, paused, canReceive }: {
  controller: LanForward; transfer: Transfer; paused: boolean; canReceive: boolean;
}) {
  const [hint, setHint] = useState("");
  const { direction, id, peer, bytes, status, name, sourceName } = transfer;
  const incoming = direction === "incoming";
  const needsAnswer = incoming && status === "offered";
  const label = paused && isActive(transfer) && status !== "committing" ? "连接恢复前暂停"
    : incoming && status === "waiting" ? "正在准备接收"
    : !incoming && status === "declined" ? "对方未接收" : statusText[status];
  const saved = status === "received" || status === "saved-unconfirmed";
  const displayName = (!incoming || saved) && name ? nameForDisplay(name) : undefined;
  const originalName = incoming && sourceName
    ? nameForDisplay(sourceName) : undefined;

  function answer(accept: boolean) {
    setHint("");
    // Call in the click stack so the native save picker retains user activation.
    // The controller sets "choosing" synchronously; cancel remains independent.
    void controller.answer(id, accept).catch(() => setHint("操作未完成，请检查连接和保存位置。"));
  }

  return <li className={`${s.row} ${f.transfer}`} data-testid={incoming ? "forward-offer" : "forward-transfer"}
    data-status={status} data-direction={direction}>
    <div className={f.description}>
      <p>{incoming ? `${guestName(peer)} 发来` : `发送给 ${guestName(peer)}`}一个文件 · {size(bytes)}</p>
      {displayName && (incoming
        ? <p>保存为：<strong dir="auto">{displayName}</strong></p>
        : <strong dir="auto">{displayName}</strong>)}
      {originalName && originalName !== displayName && <p>来源文件名：<strong dir="auto">{originalName}</strong></p>}
      <p role="status">{label}</p>
      {!paused && (status === "sending" || status === "receiving") && <TransferMeter transfer={transfer} />}
      {hint && <p className={s.notice} role="status">{hint}</p>}
    </div>
    {needsAnswer && <>
      <p>{canReceive
        ? "保存窗口默认使用来源文件名，你也可以改名。选好位置才开始接收；取消不会传输文件内容。"
        : "此浏览器不能直接保存到所选位置，无法接收文件。请用桌面 Chrome 或 Edge 打开本页，加入同一房间后请对方重新发送。"}
      </p>
      {sourceName && suggestedBasename(sourceName) !== sourceName &&
        <p>{activeBasename(sourceName) ? "这个扩展名可能运行代码，默认建议加上 .download；请核实来源后再决定保存名称。" : "这个文件名不能在当前系统原样保存。请在保存窗口确认或修改建议名称。"}</p>}
      <div className={s.actions}>
        <button type="button" data-testid="forward-reject"
          onClick={() => paused ? controller.cancel(id) : answer(false)}>{paused ? "取消接收" : "拒绝"}</button>
        {canReceive && <button type="button" className={s.primary} data-testid="forward-accept" disabled={paused}
          onClick={() => { if (!paused) answer(true); }}>接收并选择保存位置</button>}
      </div>
    </>}
    {isActive(transfer) && !needsAnswer && status !== "committing" &&
      <button type="button" data-testid="forward-cancel" onClick={() => controller.cancel(id)}>取消传输</button>}
  </li>;
}

export default function GuestForwardPanel({ controller, paused = false, archived = false }: {
  controller: LanForward; paused?: boolean; archived?: boolean;
}) {
  const { peers, transfers, notice } = controller.view;
  const canReceive = canChooseDestination();
  if (!peers.length && !transfers.length && !notice) return null;

  return <section className={f.panel} aria-label={archived ? "本次传输记录" : "向局域网设备发送文件"}>
    <h2>{archived ? "本次传输记录" : "向附近设备发送文件"}</h2>
    {archived ? <p>房间已结束。已保存的文件仍在所选位置。</p> : <>
      <p>选中文件后会向对应设备发出请求。对方选好保存位置后，文件才会分块加密，经房主电脑内存转发。房主脚本不写入磁盘，文件不上传云端。接收方校验通过后自动完成保存。</p>
      <p>只在信任房主、对方和当前 Wi-Fi 时使用。先当面核对设备代号，它不代表身份已验证。传输时保持房主电脑与双方网页开启。</p>
      <p>房间从开启起最多 30 分钟。传大文件前请确认剩余时间和磁盘空间；时间不够可先请房主重新开房。中断不续传。</p>
      {!canReceive && !transfers.some(t => t.direction === "incoming" && t.status === "offered") &&
        <p className={s.notice}>此浏览器只能发送，不能选择保存位置。接收文件请用支持此功能的桌面 Chrome 或 Edge。</p>}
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
      {transfers.map(transfer => <TransferRow key={transfer.id} controller={controller} transfer={transfer} paused={paused} canReceive={canReceive} />)}
    </ul>}
  </section>;
}

export { GuestForwardPanel };
