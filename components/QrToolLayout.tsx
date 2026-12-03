import type { ReactNode } from "react";
import { Check, Copy, Download, Link2, LockKeyhole, QrCode } from "lucide-react";
import { ToolsLayout } from "@/components/ToolsLayout";

export const qrInputClass = "w-full rounded-2xl border border-zinc-300 bg-white py-4 pl-12 pr-4 text-zinc-900 outline-none transition focus:border-orange-500 focus:ring-4 focus:ring-orange-100";
export const qrPreviewClass = "block w-full h-auto";

interface Props {
  title: string;
  description: string;
  label: string;
  inputId: string;
  input: ReactNode;
  privacy: string;
  error: string;
  preview: ReactNode;
  copyLabel: string;
  canCopy: boolean;
  isCopied: boolean;
  onCopy: () => void;
  onDownload: () => void;
}

export function QrToolLayout({
  title, description, label, inputId, input, privacy, error, preview,
  copyLabel, canCopy, isCopied, onCopy, onDownload,
}: Props) {
  return (
    <ToolsLayout compactDesktop>
      <div className="max-w-4xl mx-auto py-8 md:py-16 md:[@media(max-height:900px)]:py-6">
        <div className="text-center max-w-2xl mx-auto mb-10 md:[@media(max-height:900px)]:mb-6">
          <div className="w-12 h-12 bg-orange-100 rounded-xl flex items-center justify-center mx-auto mb-5">
            <QrCode aria-hidden="true" className="text-orange-600" size={24} />
          </div>
          <h1 className="text-3xl md:text-4xl font-bold tracking-tight text-zinc-900 mb-3">{title}</h1>
          <p className="text-lg text-zinc-600">{description}</p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-[1.1fr_0.9fr] gap-6 items-stretch">
          <section aria-label={label} className="bg-white border border-zinc-200 rounded-3xl p-6 md:p-8 shadow-sm flex flex-col">
            <label htmlFor={inputId} className="text-sm font-bold text-zinc-700 mb-3">{label}</label>
            <div className="relative">
              <Link2 aria-hidden="true" size={20} className="absolute left-4 top-1/2 -translate-y-1/2 text-zinc-400" />
              {input}
            </div>
            {error && <p role="alert" className="mt-3 text-sm font-medium text-red-600">{error}</p>}

            <div className="mt-6 rounded-2xl bg-orange-50 p-4 flex gap-3 text-sm text-zinc-700">
              <LockKeyhole aria-hidden="true" size={19} className="shrink-0 text-orange-600 mt-0.5" />
              <p><strong className="text-zinc-900">Local-only generation.</strong> The QR code is created on your device. {privacy}</p>
            </div>

            <div className="mt-auto pt-6 flex flex-wrap gap-3">
              <button
                type="button"
                onClick={onCopy}
                disabled={!canCopy}
                className="inline-flex items-center justify-center gap-2 rounded-xl border border-zinc-300 px-4 py-3 text-sm font-bold text-zinc-700 transition hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isCopied ? <Check size={18} className="text-green-600" /> : <Copy size={18} />}
                {isCopied ? 'Copied' : copyLabel}
              </button>
              <button
                type="button"
                onClick={onDownload}
                disabled={!preview}
                data-testid="download-button"
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-orange-500 px-4 py-3 text-sm font-bold text-white shadow-sm transition hover:bg-orange-600 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Download size={18} /> Download PNG
              </button>
            </div>
          </section>

          <section aria-label="QR preview" className="relative bg-zinc-50 border border-zinc-200 rounded-3xl p-6 md:p-8 flex flex-col items-center justify-center min-h-80">
            <div
              data-testid="qr-preview-slot"
              className={`grid w-full max-w-[216px] aspect-square place-items-center rounded-2xl border border-zinc-100 bg-white p-2 shadow-sm ${preview ? "" : "invisible"}`}
            >
              {preview}
            </div>
            <p className={`mt-4 text-center text-sm text-zinc-500 ${preview ? "" : "invisible"}`}>Point your phone camera at the code.</p>
            {!preview && (
              <div className="absolute inset-6 flex flex-col items-center justify-center gap-4 text-center text-zinc-400">
                <QrCode aria-hidden="true" size={56} strokeWidth={1.4} />
                <p className="font-medium">Your QR code will appear here.</p>
              </div>
            )}
          </section>
        </div>
      </div>
    </ToolsLayout>
  );
}
