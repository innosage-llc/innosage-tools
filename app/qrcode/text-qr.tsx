"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { QrToolLayout, qrInputClass, qrPreviewClass } from "@/components/QrToolLayout";
import { makeQr, readQrPath } from "./qr-model";

function subscribeToPath(onChange: () => void) {
  window.addEventListener("popstate", onChange);
  return () => {
    window.removeEventListener("popstate", onChange);
  };
}

const browserPath = () => window.location.pathname;
const serverPath = () => "";

export function TextQr() {
  const path = useSyncExternalStore(subscribeToPath, browserPath, serverPath);
  const prefill = readQrPath(path);
  const [edit, setEdit] = useState<{ path: string; value: string } | null>(null);
  const [actionError, setActionError] = useState("");
  const [copied, setCopied] = useState(false);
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

  useEffect(() => {
    if (!copied) return;
    const timeout = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timeout);
  }, [copied]);

  async function copyText() {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setActionError("");
      setCopied(true);
    } catch {
      setActionError("Couldn’t copy the text. Select and copy it from the field.");
    }
  }

  function downloadPng() {
    if (!code) return;
    setActionError("");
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
      setActionError("Couldn’t download the image. You can still scan it here.");
    }
  }

  const issue = !isEdited && prefill.malformed
    ? "This link contains invalid URL encoding. Paste your text below instead."
    : error;

  return (
    <QrToolLayout
      title="Text to QR Code"
      description="Send text to your phone in seconds. Pasted text is not uploaded."
      label="Text to share"
      inputId="qr-text"
      input={<textarea
        id="qr-text"
        rows={1}
        value={text}
        onChange={(event) => {
          setEdit({ path, value: event.target.value });
          setActionError("");
          setCopied(false);
        }}
        placeholder="Paste or type text"
        autoComplete="off"
        spellCheck={false}
        className={`${qrInputClass} block resize-none`}
      />}
      privacy={prefill.text
        ? "URL text may appear in history or server logs."
        : "Pasted text stays here."}
      error={issue || actionError}
      preview={code && <svg
        role="img"
        aria-label="QR code for the entered text"
        viewBox={`0 0 ${code.size} ${code.size}`}
        width="280"
        height="280"
        shapeRendering="crispEdges"
        className={qrPreviewClass}
        data-testid="qr-preview"
      >
        <rect width={code.size} height={code.size} fill="#fff" />
        <path d={code.path} fill="#000" />
      </svg>}
      copyLabel="Copy text"
      canCopy={Boolean(text)}
      isCopied={copied}
      onCopy={copyText}
      onDownload={downloadPng}
    />
  );
}
