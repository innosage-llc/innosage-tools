"use client";

import { useEffect, useRef, useState } from "react";
import { sideSendHome } from "@/lib/sidesend-sites.mjs";
import { readLanInvitation, type LanInvitation } from "./guest-join-link";
import s from "./guest.module.css";
import share from "./guest-share-panel.module.css";

type Props = {
  address: string;
  requestInvite: () => Promise<LanInvitation>;
};

const inviteWindow = 8 * 60_000;
const unavailable = "无法生成二维码。请确认这里是开房电脑、房主脚本仍在运行，再试一次。";
type QR = { png: string; until: number };

function privateAddress(value: string) {
  if (!/^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/.test(value)) return false;
  const [a, b, c, d] = value.split(".").map(Number);
  return b <= 255 && c <= 255 && d > 0 && d < 255 &&
    (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
}

async function inviteURL(value: LanInvitation, address: string, canonical: string) {
  if (!value || value.ip !== address || typeof value.key !== "string" || typeof value.token !== "string" ||
      !Number.isSafeInteger(value.until) || value.until - Date.now() > inviteWindow + 1000) throw new Error(unavailable);
  const fragment = "#sidesend=1." + [value.ip, value.key, value.token, value.until].join("~");
  const parsed = readLanInvitation(fragment);
  if (!parsed || parsed.ip !== address) throw new Error(unavailable);
  const raw = atob(parsed.key.replace(/-/g, "+").replace(/_/g, "/") + "=");
  const canonicalKey = btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const point = Uint8Array.from(raw, c => c.charCodeAt(0));
  if (raw.length !== 65 || point[0] !== 4 || canonicalKey !== parsed.key) throw new Error(unavailable);
  await crypto.subtle.importKey("raw", point, { name: "ECDH", namedCurve: "P-256" }, false, []);
  return { url: canonical + fragment, until: parsed.until };
}

function PrivateShare({ address, requestInvite }: Props) {
  const generation = useRef(0);
  const text = useRef<HTMLInputElement>(null);
  const running = useRef(false);
  const [qr, setQR] = useState<QR | null>(null);
  const [busy, setBusy] = useState(false);
  const [info, setInfo] = useState("");
  const [copyInfo, setCopyInfo] = useState("");
  const short = address + ":48862/sidesend";
  const visible = qr !== null && qr.until > Date.now() ? qr : null;

  useEffect(() => () => { generation.current++; }, []);
  useEffect(() => {
    if (!qr) return;
    const end = qr.until;
    let timer = 0;
    function expire() {
      window.clearTimeout(timer);
      const remaining = end - Date.now();
      if (remaining > 0) timer = window.setTimeout(expire, remaining);
      else {
        setQR(null);
        setInfo("二维码已过期，可重新生成。");
      }
    }
    // Recheck on resume as background tabs can suspend timers.
    timer = window.setTimeout(expire, Math.max(0, end - Date.now()));
    document.addEventListener("visibilitychange", expire);
    window.addEventListener("pageshow", expire);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", expire);
      window.removeEventListener("pageshow", expire);
    };
  }, [qr]);

  async function copy() {
    try {
      await navigator.clipboard.writeText("http://" + short);
      setCopyInfo("已复制本地地址。");
    } catch {
      text.current?.focus();
      text.current?.select();
      setCopyInfo("无法自动复制。地址已选中，可手动复制；若浏览器没补全，请加 http://。");
    }
  }

  async function showQR() {
    if (running.current) return;
    running.current = true;
    const version = ++generation.current;
    setQR(null);
    setBusy(true);
    setInfo("");
    try {
      const canonical = sideSendHome(location.origin);
      if (!canonical) throw new Error(unavailable);
      const invite = await inviteURL(await requestInvite(), address, canonical);
      if (version !== generation.current) return;
      if (invite.until <= Date.now()) {
        setInfo("二维码已过期，可重新生成。");
        return;
      }
      const { toDataURL } = await import("qrcode");
      const png = await toDataURL(invite.url, { width: 320, margin: 4, errorCorrectionLevel: "M" });
      if (version !== generation.current) return;
      if (invite.until <= Date.now()) {
        setInfo("二维码已过期，可重新生成。");
        return;
      }
      if (!png.startsWith("data:image/png;base64,")) throw new Error(unavailable);
      setQR({ png, until: invite.until });
    } catch {
      if (version === generation.current) setInfo(unavailable);
    } finally {
      running.current = false;
      if (version === generation.current) setBusy(false);
    }
  }

  return <section className={share.panel} aria-label="房主分享备选方式" data-testid="host-share">
    <h2>分享给同一 Wi-Fi 的设备</h2>
    <p>优先在另一台设备打开桌边传，点击「加入本地房间」。找不到时，再用下方地址。仅分享给你认识的人。</p>
    <label className={share.address}>
      <span>备用地址（手动打开）</span>
      <input ref={text} data-testid="host-share-address" value={short} readOnly dir="ltr"
        onFocus={event => event.currentTarget.select()} />
    </label>
    <div className={s.actions}>
      <button type="button" data-testid="host-share-copy" onClick={() => void copy()}>复制地址</button>
      <button type="button" data-testid="host-share-show-qr" onClick={() => void showQR()} disabled={busy}>
        {busy ? "正在生成…" : visible ? "刷新手机二维码" : "显示手机二维码"}
      </button>
      {visible && <button type="button" data-testid="host-share-hide-qr" onClick={() => {
        setQR(null);
        setInfo("");
      }}>隐藏二维码</button>}
    </div>
    {copyInfo && <p role="status">{copyInfo}</p>}
    {info && <p role="status" data-testid="host-share-status">{info}</p>}
    {visible && <div className={share.qr} data-testid="host-share-qr">
      {/* An ephemeral, in-memory QR. It must not go through an image optimizer or fetch. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={visible.png} alt="在同一个可信 Wi-Fi 上，用手机扫码打开桌边传的房间邀请"
        width={240} height={240} />
      <p>仅供你认识的人扫码，请勿公开或转发。有效至 <time dateTime={new Date(visible.until).toISOString()}>
        {new Date(visible.until).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
      </time>。</p>
    </div>}
  </section>;
}

export default function GuestSharePanel(props: Props) {
  return privateAddress(props.address) ? <PrivateShare key={props.address} {...props} /> : null;
}

export { GuestSharePanel };
