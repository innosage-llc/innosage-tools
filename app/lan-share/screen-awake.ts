import { useEffect, useState } from "react";

export function useScreenAwake(connected: boolean) {
  const [awake, setAwake] = useState(false);
  useEffect(() => {
    if (!connected) return;
    let disposed = false;
    let requesting = false;
    let lock: WakeLockSentinel | undefined;

    const keepAwake = async () => {
      if (disposed || requesting || document.visibilityState !== "visible" || lock || !navigator.wakeLock) return;
      requesting = true;
      try {
        const next = await navigator.wakeLock.request("screen");
        if (disposed || document.visibilityState !== "visible" || next.released) {
          await next.release();
          return;
        }
        lock = next;
        setAwake(true);
        next.addEventListener("release", () => {
          if (lock !== next) return;
          lock = undefined;
          if (!disposed) setAwake(false);
        }, { once: true });
      } catch {
        if (!disposed) setAwake(false);
      } finally {
        requesting = false;
      }
    };
    const release = () => {
      const previous = lock;
      lock = undefined;
      void previous?.release().catch(() => {});
    };
    const visibility = () => {
      if (document.visibilityState === "visible") void keepAwake();
      else {
        release();
        setAwake(false);
      }
    };
    document.addEventListener("visibilitychange", visibility);
    void keepAwake();
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", visibility);
      release();
      setAwake(false);
    };
  }, [connected]);
  return connected && awake;
}
