"use client";

import { FileUp, Laptop, Link2, Radio, Send } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { LanPeer, roomIdentity, type Transfer, type View } from "./peer";

const button = "inline-flex min-h-11 items-center justify-center gap-2 rounded-xl px-4 py-2 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-teal-700 disabled:opacity-50";
const primary = `${button} bg-[#12655e] text-white hover:bg-[#0d554d]`;
const secondary = `${button} bg-[#edf4f0] text-[#15463e] hover:bg-[#e2eeea]`;
const textInput = "min-h-11 w-full rounded-xl border border-[#cbdad5] bg-white px-3 py-2 text-[#142825] focus:outline-2 focus:outline-offset-2 focus:outline-teal-700";

function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone|iPad/.test(ua)) return /iPad/.test(ua) ? "iPad" : "iPhone";
  if (/Android/.test(ua)) return "Android";
  if (/Windows/.test(ua)) return "Windows";
  if (/Macintosh/.test(ua)) return "Mac";
  return "浏览器";
}

const phases = {
  offered: "等待接收确认", sending: "正在发送", receiving: "正在接收", received: "文件已接收",
  declined: "已拒收", cancelled: "已取消", failed: "传输失败，未确认送达",
};

function FileRow({ file, mine, peer }: { file: Transfer; mine?: boolean; peer: LanPeer | null }) {
  const live = file.phase === "receiving" || file.phase === "sending";
  return (
    <section className="border-t border-[#dce6e1] py-4" aria-label={mine ? "发送文件" : "接收文件"}>
      <p className="break-all text-sm font-semibold">{file.name}</p>
      <p className="mt-1 text-sm text-[#49605a]" role="status">
        {file.size < 1024 ? `${file.size} B` : `${(file.size / 1024).toFixed(1)} KiB`} · {file.phase === "received" && !mine ? "已校验 · 可以保存" : phases[file.phase]}
      </p>
      {live && <progress className="mt-2 h-2 w-full accent-[#12655e]" aria-label="文件传输进度" max={file.size || 1} value={file.bytes} />}
      <div className="mt-2 flex flex-wrap gap-2 empty:hidden">
        {file.phase === "offered" && !mine && <>
          <button type="button" className={primary} onClick={() => peer?.acceptFile(true)}>接收文件</button>
          <button type="button" className={secondary} onClick={() => peer?.acceptFile(false)}>拒收</button>
        </>}
        {(live || (mine && file.phase === "offered")) && <button type="button" className={secondary} onClick={() => peer?.cancelFile(mine ? "outgoing" : "incoming")}>取消传输</button>}
        {file.url && <a className={primary} href={file.url} download={file.name}>保存文件</a>}
      </div>
    </section>
  );
}

export default function LanShare() {
  const [name, setName] = useState("");
  const [link, setLink] = useState("");
  const [view, setView] = useState<View>();
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState("");
  const peer = useRef<LanPeer | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const working = useRef(false);
  useEffect(() => {
    const stop = () => peer.current?.close();
    window.addEventListener("pagehide", stop);
    return () => { window.removeEventListener("pagehide", stop); stop(); };
  }, []);

  async function start() {
    if (working.current) return;
    working.current = true;
    setNotice("");
    try {
      const room = await roomIdentity();
      peer.current?.close();
      const next = new LanPeer(name.trim() || deviceName(), setView);
      next.start(room.room, room.key);
      peer.current = next;
      setLink(room.href);
    } catch {
      setNotice("此浏览器无法开始发现。请在安全连接中使用较新的浏览器。");
    } finally {
      working.current = false;
    }
  }

  async function copy(text: string, label: string) {
    try { await navigator.clipboard.writeText(text); setNotice(label); }
    catch { setNotice("复制失败，请选中文字后手动复制。"); }
  }

  return (
    <div lang="zh-CN" className="mx-auto my-8 max-w-5xl rounded-[28px] border border-[#dce6e1] bg-[#f8fbf9] px-5 py-7 text-[#142825] sm:my-12 sm:px-9 sm:py-10">
      <header className="border-b border-[#dce6e1] pb-6">
        <div className="mb-3 flex size-11 items-center justify-center rounded-2xl bg-[#deeee7] text-[#155a50]"><Radio aria-hidden="true" size={21} strokeWidth={1.6} /></div>
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">同桌传</h1>
        <p className="mt-2 text-sm text-[#49605a]">同一个房间，互发文字和文件。</p>
      </header>
      <div className="grid lg:grid-cols-[minmax(230px,1fr)_minmax(0,1.65fr)]">
        <section className="min-w-0 border-b border-[#dce6e1] py-6 lg:border-r lg:border-b-0 lg:pr-6" aria-labelledby="nearby-heading">
          <h2 id="nearby-heading" className="text-lg font-semibold">附近设备</h2>
          {!link ? <form className="mt-4 space-y-3" onSubmit={event => { event.preventDefault(); void start(); }}>
            <label className="block text-sm text-[#49605a]">设备名称 <span className="text-xs">（选填）</span>
              <input className={`${textInput} mt-1.5`} placeholder="例如 小林的手机" maxLength={48} value={name} onChange={event => setName(event.target.value)} />
            </label>
            <button type="submit" className={primary}>开始发现</button>
          </form> : <div className="mt-4 space-y-3">
            <p className="text-sm leading-6 text-[#49605a]" role="status">{view?.discovery}</p>
            {view?.peer && <div className="flex min-h-14 items-center gap-3 border-y border-[#dce6e1] py-2">
              <Laptop aria-hidden="true" size={18} className="shrink-0 text-[#12655e]" />
              <span className="min-w-0 flex-1 break-words font-medium">{view.peer}</span>
              {view.chat === "idle" && <button type="button" className={primary} onClick={() => peer.current?.invite()}>发起对话</button>}
            </div>}
            <button type="button" className={secondary} onClick={() => void copy(link, "房间链接已复制。") }><Link2 size={16} aria-hidden="true" />复制房间链接</button>
            {(!view?.peer || view.chat === "idle") && <button type="button" className={button} onClick={() => void start()}>重新发现</button>}
            <button type="button" className={button} onClick={() => { peer.current?.close(); peer.current = null; setLink(""); setView(undefined); setDraft(""); setNotice(""); }}>退出发现</button>
          </div>}
        </section>
        <section className="min-w-0 py-6 lg:pl-7" aria-labelledby="chat-heading">
          <h2 id="chat-heading" className="text-lg font-semibold">临时对话</h2>
          {(!view || view.chat === "idle") && <p className="mt-3 text-sm leading-6 text-[#49605a]">两人打开同一个房间链接并开始发现。请保持页面打开。</p>}
          {view?.chat === "waiting" && <p className="mt-4 text-sm" role="status">正在等待对方同意…</p>}
          {view?.chat === "invited" && <div className="mt-4">
            <p className="mb-3 text-sm">{view.peer} 想和你互传文字或文件。</p>
            <div className="flex gap-2"><button type="button" className={primary} onClick={() => peer.current?.answer(true)}>同意对话</button>
              <button type="button" className={secondary} onClick={() => peer.current?.answer(false)}>拒绝对话</button></div>
          </div>}
          {view?.chat === "open" && <>
            <ul aria-label="消息" className="mt-3 max-h-72 overflow-y-auto py-2">
              {view.messages.map(message => <li className={`mb-2 flex ${message.mine ? "justify-end" : "justify-start"}`} key={message.id}>
                <div className={`max-w-[90%] min-w-0 rounded-2xl px-3 py-2 ${message.mine ? "bg-[#dcefe6]" : "bg-white"}`}>
                  <p className="text-sm whitespace-pre-wrap wrap-anywhere">{message.text}</p>
                  <div className="mt-0.5 flex items-center gap-2 text-xs text-[#49605a]">
                    {message.mine && <span>{message.delivered ? "已送达" : "待确认"}</span>}
                    <button type="button" className="min-h-11 px-1 font-medium text-[#155a50]" onClick={() => void copy(message.text, "消息已复制。")}>复制</button>
                  </div>
                </div>
              </li>)}
            </ul>
            {view.incoming && <FileRow file={view.incoming} peer={peer.current} />}
            {view.outgoing && <FileRow file={view.outgoing} peer={peer.current} mine />}
            <form className="mt-2 flex flex-wrap items-end gap-2 border-t border-[#dce6e1] pt-4" onSubmit={event => { event.preventDefault(); if (peer.current?.text(draft)) setDraft(""); }}>
              <label className="min-w-40 flex-1 text-sm text-[#49605a]">消息
                <textarea className={`${textInput} mt-1.5 block resize-y`} rows={2} placeholder="写一条消息" value={draft} maxLength={4000} onChange={event => setDraft(event.target.value)} />
              </label>
              <button type="button" className={secondary} onClick={() => file.current?.click()} disabled={view.outgoing?.phase === "offered" || view.outgoing?.phase === "sending"}><FileUp aria-hidden="true" size={16} />选择文件</button>
              <button type="submit" className={primary} disabled={!draft.trim()}><Send aria-hidden="true" size={16} />发送</button>
              <input type="file" aria-label="要发送的文件" ref={file} hidden onChange={event => { const picked = event.target.files?.[0]; if (picked) void peer.current?.offer(picked); event.target.value = ""; }} />
            </form>
          </>}
          {(notice || view?.note) && <p className="mt-3 text-sm text-[#49605a]" role="status">{notice || view?.note}</p>}
        </section>
      </div>
      <footer className="border-t border-[#dce6e1] pt-4 text-xs leading-5 text-[#49605a]">进房需要联网。房间协助连接，消息与文件在支持的局域网中由设备直传。每份文件最多 64 MiB。</footer>
    </div>
  );
}
