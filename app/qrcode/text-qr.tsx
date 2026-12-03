"use client";

import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ChevronDown, Download, Link2, LockKeyhole, QrCode, X } from "lucide-react";
import { makeQr, readQrPath } from "./qr-model";

function subscribeToPath(onChange: () => void) {
  window.addEventListener("popstate", onChange);
  window.addEventListener("text-qr-clear", onChange);
  return () => {
    window.removeEventListener("popstate", onChange);
    window.removeEventListener("text-qr-clear", onChange);
  };
}

const browserPath = () => window.location.pathname;
const serverPath = () => "";

export function TextQr() {
  const path = useSyncExternalStore(subscribeToPath, browserPath, serverPath);
  const prefill = readQrPath(path);
  const [edit, setEdit] = useState<{ path: string; value: string } | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [downloadError, setDownloadError] = useState("");
  const isEdited = edit?.path === path;
  const text = isEdited ? edit.value : prefill.text;

  const { code, error } = useMemo(() => {
    if (!text) return { code: null, error: "" };
    // Version 40-M cannot hold more than 5,596 numeric characters.
    if (text.length <= 5596) {
      try {
        return { code: makeQr(text), error: "" };
      } catch {
        // The usable limit depends on which characters must be encoded.
      }
    }
    return { code: null, error: "This text couldn’t fit in a QR code. Try a shorter version." };
  }, [text]);

  function clearText() {
    const base = path.startsWith("/tools/") ? "/tools/qrcode" : "/qrcode";
    setEdit({ path: base, value: "" });
    setDownloadError("");
    if (window.location.pathname !== base || window.location.search || window.location.hash) {
      window.history.replaceState(window.history.state, "", base);
      window.dispatchEvent(new Event("text-qr-clear"));
    }
    input.current?.focus();
  }

  function downloadPng() {
    if (!code) return;
    setDownloadError("");
    try {
      const scale = Math.ceil(768 / code.size);
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = scale * code.size;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Canvas unavailable");
      ctx.scale(scale, scale);
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, code.size, code.size);
      ctx.fillStyle = "#000";
      ctx.fill(new Path2D(code.path));
      const link = document.createElement("a");
      link.href = canvas.toDataURL("image/png");
      link.download = "text-qr-code.png";
      link.click();
    } catch {
      setDownloadError("Couldn’t download the image. You can still scan it here.");
    }
  }

  const issue = !isEdited && prefill.malformed
    ? "This link contains invalid URL encoding. Paste your text below instead."
    : error;

  return (
    <div className="mx-auto max-w-4xl py-3 text-zinc-900 [--qr-brand:#ee7c2b] [--qr-focus:#a04b10] md:pb-10 md:pt-6">
      <header className="mx-auto mb-8 max-w-2xl text-center lg:mb-9">
        <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-xl bg-orange-100">
          <QrCode aria-hidden="true" className="text-[var(--qr-focus)]" size={24} />
        </div>
        <h1 className="text-3xl font-bold tracking-tight md:text-4xl">Text to QR Code</h1>
        <p className="mt-3 text-base text-zinc-600 md:text-lg">Paste text, then scan it on your phone.</p>
      </header>
      <div className="mx-auto max-w-[832px]">
        <div className="grid grid-cols-1 items-start gap-y-6 lg:grid-cols-[minmax(0,448px)_minmax(0,336px)] lg:grid-rows-[auto_1fr] lg:gap-x-12 lg:gap-y-3">
          <section aria-label="Text input" className="min-w-0 pt-3">
            <div className="relative">
              <textarea
                id="qr-text"
                ref={input}
                rows={3}
                value={text}
                onChange={(event) => {
                  setEdit({ path, value: event.target.value });
                  setDownloadError("");
                }}
                placeholder="Paste or type text"
                autoComplete="off"
                spellCheck={false}
                aria-describedby={issue ? "qr-privacy qr-error" : "qr-privacy"}
                aria-invalid={issue ? true : undefined}
                className="peer block min-h-[94px] w-full resize-y rounded-xl border border-[#80746b] bg-white px-4 pb-3 pe-14 pt-5 text-base leading-6 outline-none placeholder:text-[#746962] focus:border-[var(--qr-focus)] focus:ring-1 focus:ring-[var(--qr-focus)] aria-invalid:border-[#b3261e] aria-invalid:focus:ring-[#b3261e] lg:min-h-32"
              />
              <label htmlFor="qr-text"
                className="absolute -top-2.5 start-3 bg-white px-1 text-xs font-semibold text-[#5b514a] peer-focus:text-[var(--qr-focus)] peer-aria-invalid:text-[#b3261e]">
                Text to encode
              </label>
              {(text || prefill.malformed && !isEdited) && (
                <button type="button" aria-label="Clear" onClick={clearText}
                  className="absolute end-1 top-1 inline-flex size-12 items-center justify-center rounded-full text-[#5b514a] hover:bg-[#f8f4f0] focus-visible:outline-2 focus-visible:outline-[var(--qr-focus)]">
                  <X aria-hidden="true" size={20} />
                </button>
              )}
            </div>
            <p id="qr-privacy" className="mt-3 flex items-start gap-2 text-[13px] leading-5 text-[#5b514a]">
              <LockKeyhole aria-hidden="true" size={16} className="mt-0.5 shrink-0 text-[var(--qr-focus)]" />
              Text you paste stays on this device.
            </p>
          </section>

          <section aria-label="QR preview" className="flex min-h-[301px] min-w-0 flex-col items-center rounded-3xl bg-[#f8f4f0] px-4 pb-3 pt-4 text-center lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:min-h-[313px]">
            <div className="flex min-h-[203px] w-full flex-col items-center justify-center">
              {issue ? (
                <p id="qr-error" role="alert" className="max-w-56 text-sm text-[#b3261e]">{issue}</p>
              ) : code ? (
                <svg
                  role="img"
                  aria-label="QR code for the entered text"
                  viewBox={`0 0 ${code.size} ${code.size}`}
                  width="203"
                  height="203"
                  shapeRendering="crispEdges"
                  className="block h-auto w-full max-w-[203px]"
                >
                  <rect width={code.size} height={code.size} fill="#fff" />
                  <path d={code.path} fill="#000" />
                </svg>
              ) : (
                <QrCode aria-hidden="true" size={44} strokeWidth={1.4} className="text-[#746962]" />
              )}
            </div>
            <p className="mt-1.5 text-[15px] font-semibold">
              {code ? "Scan to get the text" : !issue ? "Your QR code appears here" : null}
            </p>
            <button type="button" onClick={downloadPng} disabled={!code}
              className="mt-auto inline-flex min-h-12 items-center gap-2 rounded-full bg-[#ffe6d3] px-[18px] text-sm font-semibold text-[#3f240f] hover:bg-[#ffdbc0] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--qr-focus)] disabled:cursor-not-allowed disabled:bg-[#ece6e0] disabled:text-[#6e655d]">
              <Download aria-hidden="true" size={16} /> Download PNG
            </button>
            {downloadError && <p role="alert" className="mt-2 text-sm text-[#b3261e]">{downloadError}</p>}
          </section>

          <details className="group min-w-0 text-[13px] leading-5 text-[#5b514a] lg:col-start-1 lg:row-start-2">
            <summary className="flex min-h-12 w-full cursor-pointer list-none items-center gap-2 rounded-lg text-left text-sm font-semibold text-[#211a16] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--qr-focus)] [&::-webkit-details-marker]:hidden">
              <Link2 aria-hidden="true" size={18} className="shrink-0 text-[var(--qr-focus)]" />
              Open with text from a link
              <ChevronDown aria-hidden="true" size={17} className="ml-auto shrink-0 text-[#5b514a] group-open:rotate-180" />
            </summary>
            <div className="space-y-2 pb-2 pl-[26px]">
              <p>Add URL-encoded text after <code>/tools/qrcode/</code>.</p>
              <code className="block break-all font-semibold text-[var(--qr-focus)]">/tools/qrcode/hello%20world</code>
              <p>Opens with: <strong className="font-semibold text-[#211a16]">hello world</strong></p>
              <p>Use non-sensitive text. Links may be logged.</p>
            </div>
          </details>
        </div>
      </div>
    </div>
  );
}
