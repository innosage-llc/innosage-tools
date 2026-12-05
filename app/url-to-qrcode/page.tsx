"use client";

import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { QrToolLayout, qrInputClass, qrPreviewClass } from '@/components/QrToolLayout';

const QR_SIZE = 640;

function normalizeUrl(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return '';

  try {
    return new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`).toString();
  } catch {
    return null;
  }
}

export default function UrlToQrcodePage() {
  const [input, setInput] = useState('');
  const [qrCode, setQrCode] = useState('');
  const [error, setError] = useState('');
  const [isCopied, setIsCopied] = useState(false);

  const normalizedUrl = normalizeUrl(input);

  useEffect(() => {
    let isCurrent = true;

    async function createQrCode() {
      if (!normalizedUrl) {
        if (isCurrent) setQrCode('');
        return;
      }

      try {
        const dataUrl = await QRCode.toDataURL(normalizedUrl, {
          width: QR_SIZE,
          margin: 2,
          errorCorrectionLevel: 'M',
          color: { dark: '#18181b', light: '#ffffff' },
        });
        if (isCurrent) setQrCode(dataUrl);
      } catch {
        if (isCurrent) setError('We could not generate a QR code for this URL.');
      }
    }

    createQrCode();
    return () => { isCurrent = false; };
  }, [normalizedUrl]);

  const handleInput = (value: string) => {
    setInput(value);
    setError(value.trim() && normalizeUrl(value) === null ? 'Enter a valid web address.' : '');
  };

  const copyUrl = async () => {
    if (!normalizedUrl) return;
    await navigator.clipboard.writeText(normalizedUrl);
    setIsCopied(true);
    window.setTimeout(() => setIsCopied(false), 1600);
  };

  const downloadQr = () => {
    if (!qrCode) return;
    const link = document.createElement('a');
    link.href = qrCode;
    link.download = 'url-qrcode.png';
    link.click();
  };

  return (
    <QrToolLayout
      title="URL to QR Code"
      description="Send a link to your phone in seconds. Your URL never leaves this browser."
      label="Link to share"
      inputId="url"
      input={<input id="url" type="url" inputMode="url" autoComplete="off" value={input}
        onChange={(event) => handleInput(event.target.value)} placeholder="https://example.com/a-long-link"
        data-testid="url-input" className={qrInputClass} />}
      privacy="Your link stays in this browser. Anyone who scans the QR code can read it."
      error={error}
      preview={qrCode && <img src={qrCode} alt={`QR code for ${normalizedUrl}`}
        width={280} height={280} className={qrPreviewClass} data-testid="qr-preview" />}
      copyLabel="Copy link"
      canCopy={Boolean(normalizedUrl)}
      isCopied={isCopied}
      onCopy={copyUrl}
      onDownload={downloadQr}
    />
  );
}
