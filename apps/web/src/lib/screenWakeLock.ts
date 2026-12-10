import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export type WakeLockMode = "inactive" | "acquiring" | "native" | "video-fallback" | "hybrid";

export interface ScreenWakeLockState {
  active: boolean;
  mode: WakeLockMode;
  reacquire: () => Promise<void>;
}

/**
 * Valid minimal 16x16 2s H.264 Baseline silent MP4 (+faststart, 1515 bytes).
 * Used ONLY as a fallback when Screen Wake Lock API is unsupported/rejected,
 * or on iOS standalone PWAs where WebKit bug #254545 may still dim the screen
 * despite a resolved WakeLockSentinel.
 */
const SILENT_KEEPALIVE_MP4_DATA_URI =
  "data:video/mp4;base64," +
  "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMrbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAB9AAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAlV0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAB9AAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAfQAAAAAAABAAAAAAHNbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAAAgABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABeG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAThzdGJsAAAAuHN0c2QAAAAAAAAAAQAAAKhhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABFUxhdmM2Mi4yOC4xMDEgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAALmF2Y0MBQsAe/+EAFmdCwB7ZHsBEAAADAAQAAAMACDxYuSABAAVoy4PLIAAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAAApAAAAAAAAAABhzdHRzAAAAAAAAAAEAAAACAABAAAAAABRzdHNzAAAAAAAAAAEAAAABAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAACAAAAAQAAABxzdHN6AAAAAAAAAAAAAAACAAAChgAAAAoAAAAUc3RjbwAAAAAAAAABAAADWwAAAGJ1ZHRhAAAAWm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALWlsc3QAAAAlqXRvbwAAAB1kYXRhAAAAAQAAAABMYXZmNjIuMTIuMTAxAAAACGZyZWUAAAKYbWRhdAAAAnAGBf//bNxF6b3m2Ui3lizYINkj7u94MjY0IC0gY29yZSAxNjUgcjMyMjIgYjM1NjA1YSAtIEguMjY0L01QRUctNCBBVkMgY29kZWMgLSBDb3B5bGVmdCAyMDAzLTIwMjUgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0wIHJlZj0zIGRlYmxvY2s9MTowOjAgYW5hbHlzZT0weDE6MHgxMTEgbWU9aGV4IHN1Ym1lPTcgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MSBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTEgOHg4ZGN0PTAgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9LTIgdGhyZWFkcz0xIGxvb2thaGVhZF90aHJlYWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlZD0wIGJsdXJheV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MCB3ZWlnaHRwPTAga2V5aW50PTI1MCBrZXlpbnRfbWluPTEgc2NlbmVjdXQ9NDAgaW50cmFfcmVmcmVzaD0wIHJjX2xvb2thaGVhZD00MCByYz1jcmYgbWJ0cmVlPTEgY3JmPTIzLjAgcWNvbXA9MC42MCBxcG1pbj0wIHFwbWF4PTY5IHFwc3RlcD00IGlwX3JhdGlvPTEuNDAgYXE9MToxLjAwAIAAAAAOZYiEBb///w9FAAFPf4AAAAAGQZo4CvqA";

interface WakeLockSentinelLike extends EventTarget {
  readonly released: boolean;
  release(): Promise<void>;
}

type NavigatorWithIosStandalone = Navigator & {
  standalone?: boolean;
};

function isIosStandalonePwa(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as NavigatorWithIosStandalone;
  const ua = nav.userAgent || "";
  const isIos =
    /iPad|iPhone|iPod/i.test(ua) ||
    (nav.platform === "MacIntel" && typeof nav.maxTouchPoints === "number" && nav.maxTouchPoints > 1);
  return Boolean(isIos && nav.standalone === true);
}

/**
 * Keeps the device screen awake while `enabled` is true.
 *
 * Strategy:
 * 1. Requests standard Screen Wake Lock API (`navigator.wakeLock.request("screen")`).
 * 2. Automatically re-acquires on `visibilitychange` (visible), `pageshow`, `focus`,
 *    sentinel `release` events, and user interaction gestures (`pointerdown`, `touchstart`, `click`).
 * 3. Falls back to a hidden muted inline looping `<video>` when `navigator.wakeLock`
 *    is unavailable/rejected, and runs in hybrid mode on iOS standalone PWAs.
 */
export function useScreenWakeLock(enabled: boolean): ScreenWakeLockState {
  const [mode, setMode] = useState<WakeLockMode>(enabled ? "acquiring" : "inactive");

  const enabledRef = useRef(enabled);
  const sentinelRef = useRef<WakeLockSentinelLike | null>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const acquiringRef = useRef(false);
  const unmountedRef = useRef(false);

  enabledRef.current = enabled;

  const stopVideoFallback = useCallback(() => {
    const video = videoElRef.current;
    if (!video) return;
    try {
      video.pause();
      video.removeAttribute("src");
      video.load();
    } catch {
      // ignore cleanup errors
    }
    try {
      video.remove();
    } catch {
      // ignore
    }
    videoElRef.current = null;
  }, []);

  const startVideoFallback = useCallback(async (): Promise<boolean> => {
    if (typeof document === "undefined" || !enabledRef.current || unmountedRef.current) {
      return false;
    }

    let video = videoElRef.current;
    if (!video) {
      video = document.createElement("video");
      video.muted = true;
      video.loop = true;
      video.playsInline = true;
      video.preload = "auto";
      video.setAttribute("muted", "");
      video.setAttribute("playsinline", "");
      video.setAttribute("webkit-playsinline", "");
      video.setAttribute("aria-hidden", "true");
      video.setAttribute("data-testid", "wake-lock-video-fallback");
      video.disablePictureInPicture = true;
      if ("disableRemotePlayback" in video) {
        (video as HTMLVideoElement & { disableRemotePlayback?: boolean }).disableRemotePlayback =
          true;
      }
      // Keep 1x1 within viewport at near-zero opacity so iOS WebKit treats it as visible playing media
      video.style.position = "fixed";
      video.style.top = "0";
      video.style.left = "0";
      video.style.width = "1px";
      video.style.height = "1px";
      video.style.opacity = "0.001";
      video.style.pointerEvents = "none";
      video.style.zIndex = "-1";
      const createdVideo = video;
      createdVideo.src = SILENT_KEEPALIVE_MP4_DATA_URI;
      createdVideo.addEventListener("pause", () => {
        if (!enabledRef.current || unmountedRef.current || videoElRef.current !== createdVideo) {
          return;
        }
        if (document.visibilityState === "visible") {
          void createdVideo.play().catch(() => {
            if (!unmountedRef.current && !(sentinelRef.current && !sentinelRef.current.released)) {
              setMode("acquiring");
            }
          });
        }
      });
      document.body.appendChild(createdVideo);
      videoElRef.current = createdVideo;
    }

    try {
      if (video.paused) {
        await video.play();
      }
      return !video.paused;
    } catch {
      return false;
    }
  }, []);

  const releaseAll = useCallback(async () => {
    const sentinel = sentinelRef.current;
    sentinelRef.current = null;
    if (sentinel && !sentinel.released) {
      try {
        await sentinel.release();
      } catch {
        // ignore
      }
    }
    stopVideoFallback();
    if (!unmountedRef.current) {
      setMode("inactive");
    }
  }, [stopVideoFallback]);

  const acquire = useCallback(async () => {
    if (
      typeof document === "undefined" ||
      !enabledRef.current ||
      unmountedRef.current ||
      document.visibilityState !== "visible"
    ) {
      return;
    }

    const wakeLockApi = (
      navigator as unknown as {
        wakeLock?: { request(type: "screen"): Promise<WakeLockSentinelLike> };
      }
    ).wakeLock;
    const needHybridForIosPwa = isIosStandalonePwa();
    const hasLiveNative = Boolean(sentinelRef.current && !sentinelRef.current.released);
    const hasLiveVideo = Boolean(videoElRef.current && !videoElRef.current.paused);

    if (hasLiveNative && (!needHybridForIosPwa || hasLiveVideo)) {
      if (!unmountedRef.current) {
        setMode(needHybridForIosPwa ? "hybrid" : "native");
      }
      return;
    }

    if (acquiringRef.current) return;
    acquiringRef.current = true;

    try {
      let nativeOk = hasLiveNative;

      if (!nativeOk && wakeLockApi && typeof wakeLockApi.request === "function") {
        try {
          const sentinel = await wakeLockApi.request("screen");
          if (!enabledRef.current || unmountedRef.current) {
            void sentinel.release().catch(() => {});
            return;
          }
          sentinelRef.current = sentinel;
          nativeOk = true;

          const handleRelease = () => {
            if (sentinelRef.current === sentinel) {
              sentinelRef.current = null;
            }
            if (
              enabledRef.current &&
              !unmountedRef.current &&
              document.visibilityState === "visible"
            ) {
              // Re-acquire asynchronously after OS/browser released the lock while visible
              if (reacquireTimerRef.current !== null) {
                window.clearTimeout(reacquireTimerRef.current);
              }
              reacquireTimerRef.current = window.setTimeout(() => {
                reacquireTimerRef.current = null;
                if (!unmountedRef.current && enabledRef.current) {
                  void acquire();
                }
              }, 150);
            } else if (!unmountedRef.current) {
              setMode(enabledRef.current ? "acquiring" : "inactive");
            }
          };
          sentinel.addEventListener("release", handleRelease, { once: true });
        } catch {
          nativeOk = false;
        }
      }

      if (nativeOk && !needHybridForIosPwa) {
        stopVideoFallback();
        if (!unmountedRef.current) {
          setMode("native");
        }
        return;
      }

      // Either native wake lock failed/unsupported, or iOS standalone PWA needs hybrid video keepalive
      const videoOk = await startVideoFallback();
      if (!enabledRef.current || unmountedRef.current) {
        stopVideoFallback();
        return;
      }

      if (nativeOk && videoOk) {
        setMode("hybrid");
      } else if (nativeOk) {
        setMode("native");
      } else if (videoOk) {
        setMode("video-fallback");
      } else {
        setMode("acquiring");
      }
    } finally {
      acquiringRef.current = false;
    }
  }, [startVideoFallback, stopVideoFallback]);

  useEffect(() => {
    unmountedRef.current = false;
    if (!enabled) {
      void releaseAll();
      return;
    }

    setMode("acquiring");
    void acquire();

    const handleVisibilityOrFocus = () => {
      if (!enabledRef.current) return;
      if (document.visibilityState === "visible") {
        void acquire();
      }
    };

    const handleGesture = () => {
      if (!enabledRef.current) return;
      const hasLiveNative = Boolean(sentinelRef.current && !sentinelRef.current.released);
      const hasLiveVideo = Boolean(videoElRef.current && !videoElRef.current.paused);
      if (!hasLiveNative && !hasLiveVideo) {
        void acquire();
      } else if (isIosStandalonePwa() && !hasLiveVideo) {
        void acquire();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityOrFocus);
    window.addEventListener("pageshow", handleVisibilityOrFocus);
    window.addEventListener("focus", handleVisibilityOrFocus);
    window.addEventListener("pointerdown", handleGesture, { passive: true });
    window.addEventListener("touchstart", handleGesture, { passive: true });
    window.addEventListener("click", handleGesture, { passive: true });

    // Periodic gentle health check every 15s while visible in case a browser silently drops wake lock
    const healthTimer = window.setInterval(() => {
      if (enabledRef.current && document.visibilityState === "visible") {
        const hasLiveNative = Boolean(sentinelRef.current && !sentinelRef.current.released);
        const hasLiveVideo = Boolean(videoElRef.current && !videoElRef.current.paused);
        if (!hasLiveNative && !hasLiveVideo) {
          void acquire();
        }
      }
    }, 15_000);

    return () => {
      window.clearInterval(healthTimer);
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
      window.removeEventListener("pageshow", handleVisibilityOrFocus);
      window.removeEventListener("focus", handleVisibilityOrFocus);
      window.removeEventListener("pointerdown", handleGesture);
      window.removeEventListener("touchstart", handleGesture);
      window.removeEventListener("click", handleGesture);
      void releaseAll();
    };
  }, [enabled, acquire, releaseAll]);

  const reacquireTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      unmountedRef.current = true;
      if (reacquireTimerRef.current !== null) {
        window.clearTimeout(reacquireTimerRef.current);
        reacquireTimerRef.current = null;
      }
    };
  }, []);

  return useMemo(
    () => ({
      active: mode === "native" || mode === "video-fallback" || mode === "hybrid",
      mode,
      reacquire: acquire,
    }),
    [mode, acquire],
  );
}
