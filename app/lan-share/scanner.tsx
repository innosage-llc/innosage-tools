"use client";

import jsQR from "jsqr";
import { useEffect, useRef, useState } from "react";

export function readQr(source: CanvasImageSource, width: number, height: number, canvas: HTMLCanvasElement) {
  const scale = Math.min(1, 1280 / Math.max(width, height));
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  return jsQR(data, canvas.width, canvas.height, { inversionAttempts: "dontInvert" })?.data ?? null;
}

export async function readQrImage(file: File) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return readQr(image, image.naturalWidth, image.naturalHeight, document.createElement("canvas"));
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function Scanner({ onCode }: { onCode: (value: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [notice, setNotice] = useState("请将对方的配对码放入画面。");
  useEffect(() => {
    const target = video.current;
    if (!target) return;
    let cancelled = false;
    let camera: MediaStream | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const canvas = document.createElement("canvas");
    const scan = () => {
      if (cancelled) return;
      if (target.readyState >= 2 && target.videoWidth && target.videoHeight) {
        const code = readQr(target, target.videoWidth, target.videoHeight, canvas);
        if (code?.startsWith("IS1.")) {
          onCode(code);
          return;
        }
      }
      timer = setTimeout(scan, 140);
    };
    async function start(videoElement: HTMLVideoElement) {
      try {
        camera = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
        if (cancelled) {
          camera.getTracks().forEach(track => track.stop());
          return;
        }
        videoElement.srcObject = camera;
        await videoElement.play();
        scan();
      } catch {
        camera?.getTracks().forEach(track => track.stop());
        if (!cancelled) setNotice("无法打开相机。请允许相机访问，或导入二维码图片。");
      }
    }
    void start(target);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      camera?.getTracks().forEach(track => track.stop());
      target.srcObject = null;
    };
  }, [onCode]);
  return (
    <div className="mx-auto w-full max-w-sm">
      <video ref={video} autoPlay muted playsInline aria-label="扫码相机" className="aspect-square w-full rounded-2xl bg-zinc-900 object-contain" />
      <p role="status" className="mt-2 text-sm text-zinc-600">{notice}</p>
    </div>
  );
}
