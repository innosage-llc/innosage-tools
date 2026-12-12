"use client";

import jsQR from "jsqr";
import { useEffect, useRef, useState } from "react";

function readQr(source: CanvasImageSource, width: number, height: number, canvas: HTMLCanvasElement,
  { left = 0, top = 0, mirrored = false } = {}) {
  const scale = Math.min(1, 1280 / Math.max(width, height));
  const outputWidth = Math.round(width * scale);
  const outputHeight = Math.round(height * scale);
  if (canvas.width !== outputWidth) canvas.width = outputWidth;
  if (canvas.height !== outputHeight) canvas.height = outputHeight;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  context.setTransform(mirrored ? -1 : 1, 0, 0, 1, mirrored ? outputWidth : 0, 0);
  context.drawImage(source, left, top, width, height, 0, 0, outputWidth, outputHeight);
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  return jsQR(data, canvas.width, canvas.height, { inversionAttempts: "dontInvert" })?.data ?? null;
}

function scanFrame(video: HTMLVideoElement, canvas: HTMLCanvasElement) {
  const { videoWidth: width, videoHeight: height } = video;
  const size = Math.floor(Math.min(width, height) * 0.8);
  const crop = { left: Math.floor((width - size) / 2), top: Math.floor((height - size) / 2) };
  for (const mirrored of [false, true]) {
    const centered = readQr(video, size, size, canvas, { ...crop, mirrored });
    if (centered?.startsWith("IS1.")) return centered;
    const full = readQr(video, width, height, canvas, { mirrored });
    if (full?.startsWith("IS1.")) return full;
  }
  return null;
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
  const [mirror, setMirror] = useState(false);
  const [notice, setNotice] = useState("请让对方的二维码尽量填满取景框。");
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
        const code = scanFrame(target, canvas);
        if (code) {
          onCode(code);
          return;
        }
      }
      timer = setTimeout(scan, 180);
    };
    async function start(videoElement: HTMLVideoElement) {
      try {
        camera = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        });
        if (cancelled) {
          camera.getTracks().forEach(track => track.stop());
          return;
        }
        const track = camera.getVideoTracks()[0];
        const facing = track?.getSettings().facingMode;
        // Laptop cameras commonly omit facingMode.
        setMirror(facing ? facing === "user" : navigator.maxTouchPoints === 0);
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
      <div className="relative overflow-hidden rounded-2xl bg-zinc-900">
        <video ref={video} autoPlay muted playsInline aria-label="扫码相机"
          style={{ transform: mirror ? "scaleX(-1)" : undefined }}
          className="block w-full object-contain" />
        <div aria-hidden="true" className="pointer-events-none absolute left-1/2 top-1/2 aspect-square h-4/5 max-w-[80%] -translate-x-1/2 -translate-y-1/2 rounded-xl border-2 border-dashed border-white/80" />
      </div>
      <p role="status" className="mt-2 text-sm text-zinc-600">{notice}</p>
    </div>
  );
}
