import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  VideoTrack,
  isTrackReference,
  type TrackReference,
  type TrackReferenceOrPlaceholder,
} from "@livekit/components-react";
import { ConnectionState, Track } from "livekit-client";
import {
  ChevronLeft,
  ChevronRight,
  Circle,
  Expand,
  GripHorizontal,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Monitor,
  PhoneOff,
  PictureInPicture2,
  RefreshCw,
  Users,
  Video,
  VideoOff,
  WifiOff,
  X,
} from "lucide-react";

type WebKitVideoElement = HTMLVideoElement & {
  webkitSupportsPresentationMode?: (mode: string) => boolean;
  webkitSetPresentationMode?: (mode: string) => void;
  webkitPresentationMode?: string;
};

export interface MinimizedCallOverlayProps {
  title: string;
  callStartedAt: number;
  connectionState: ConnectionState;
  reconnectPhase: string;
  participantCount: number;
  recordingActive: boolean;
  isMicrophoneEnabled: boolean;
  isCameraEnabled: boolean;
  micBusy: boolean;
  camBusy: boolean;
  screenTracks: TrackReference[];
  cameraTracks: TrackReferenceOrPlaceholder[];
  desktopHeaderSlot: HTMLElement | null;
  mobileHeaderSlot: HTMLElement | null;
  onToggleMicrophone: () => void;
  onToggleCamera: () => void;
  onExpand: () => void;
  onLeave: () => void;
}

function formatDuration(totalSeconds: number): string {
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function CompactDuration({ startedAt }: { startedAt: number }) {
  const [elapsed, setElapsed] = useState(() =>
    Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
  );

  useEffect(() => {
    setElapsed(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    const id = window.setInterval(() => {
      setElapsed(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    }, 1000);
    return () => window.clearInterval(id);
  }, [startedAt]);

  return <span className="tabular-nums">{formatDuration(elapsed)}</span>;
}

function isActiveVideoTrackRef(t: TrackReferenceOrPlaceholder): t is TrackReference {
  return (
    isTrackReference(t) &&
    Boolean(t.publication?.track) &&
    !t.publication.isMuted
  );
}

function getTrackKey(t: TrackReference): string {
  return `${t.participant.identity}:${t.source}`;
}

function supportsBrowserPiP(videoEl: HTMLVideoElement | null): boolean {
  if (typeof document === "undefined") return false;
  if (videoEl) {
    const wk = videoEl as WebKitVideoElement;
    if (
      typeof wk.webkitSupportsPresentationMode === "function" &&
      wk.webkitSupportsPresentationMode("picture-in-picture")
    ) {
      return true;
    }
    if (
      document.pictureInPictureEnabled &&
      typeof videoEl.requestPictureInPicture === "function" &&
      !videoEl.disablePictureInPicture
    ) {
      return true;
    }
  }
  return Boolean(document.pictureInPictureEnabled);
}

function clampPosition(
  x: number,
  y: number,
  width: number,
  height: number,
  margin = 12,
): { x: number; y: number } {
  if (typeof window === "undefined") return { x, y };
  const maxX = Math.max(margin, window.innerWidth - width - margin);
  const maxY = Math.max(margin, window.innerHeight - height - margin);
  return {
    x: Math.min(Math.max(margin, x), maxX),
    y: Math.min(Math.max(margin, y), maxY),
  };
}

export function MinimizedCallOverlay({
  title,
  callStartedAt,
  connectionState,
  reconnectPhase,
  participantCount,
  recordingActive,
  isMicrophoneEnabled,
  isCameraEnabled,
  micBusy,
  camBusy,
  screenTracks,
  cameraTracks,
  desktopHeaderSlot,
  mobileHeaderSlot,
  onToggleMicrophone,
  onToggleCamera,
  onExpand,
  onLeave,
}: MinimizedCallOverlayProps) {
  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 767px)").matches : false,
  );
  const [floatingDismissed, setFloatingDismissed] = useState(false);
  const [expandedFloatingSize, setExpandedFloatingSize] = useState(false);
  const [pinnedTrackKey, setPinnedTrackKey] = useState<string | null>(null);
  const [nativePiPActive, setNativePiPActive] = useState(false);
  const [pipNotice, setPipNotice] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const videoContainerRef = useRef<HTMLDivElement>(null);
  const pipNoticeTimerRef = useRef<number | null>(null);

  // Sync desktop vs mobile viewport
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(max-width: 767px)");
    const update = () => setIsMobileViewport(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  // All currently active video tracks ordered by priority:
  // 1. Active screen shares
  // 2. Remote speaking cameras
  // 3. Other remote cameras
  // 4. Local camera
  const activeVideoTracks = useMemo<TrackReference[]>(() => {
    const activeScreens = screenTracks.filter(isActiveVideoTrackRef);
    const activeCameras = cameraTracks.filter(isActiveVideoTrackRef);
    const remoteSpeaking = activeCameras.filter(
      (t) => !t.participant.isLocal && t.participant.isSpeaking,
    );
    const remoteOther = activeCameras.filter(
      (t) => !t.participant.isLocal && !t.participant.isSpeaking,
    );
    const localCameras = activeCameras.filter((t) => t.participant.isLocal);
    return [...activeScreens, ...remoteSpeaking, ...remoteOther, ...localCameras];
  }, [cameraTracks, screenTracks]);

  const hasActiveVideo = activeVideoTracks.length > 0;

  // Pick featured video track (respecting manual selection if still active)
  const featuredTrack = useMemo<TrackReference | null>(() => {
    if (activeVideoTracks.length === 0) return null;
    if (pinnedTrackKey) {
      const found = activeVideoTracks.find((t) => getTrackKey(t) === pinnedTrackKey);
      if (found) return found;
    }
    return activeVideoTracks[0] ?? null;
  }, [activeVideoTracks, pinnedTrackKey]);

  // Reset dismissed state when video turns off so next time video starts it shows cleanly
  useEffect(() => {
    if (!hasActiveVideo) {
      setFloatingDismissed(false);
      setPinnedTrackKey(null);
    }
  }, [hasActiveVideo]);

  // Floating window dimensions
  const floatingWidth = isMobileViewport ? 176 : expandedFloatingSize ? 460 : 340;
  const floatingHeight = isMobileViewport ? 124 : expandedFloatingSize ? 314 : 244;

  const [position, setPosition] = useState<{ x: number; y: number }>(() => {
    if (typeof window === "undefined") return { x: 16, y: 80 };
    const initialW = window.matchMedia("(max-width: 767px)").matches ? 176 : 340;
    const initialH = window.matchMedia("(max-width: 767px)").matches ? 124 : 244;
    const bottomOffset = window.matchMedia("(max-width: 767px)").matches ? 84 : 20;
    return clampPosition(
      window.innerWidth - initialW - 16,
      window.innerHeight - initialH - bottomOffset,
      initialW,
      initialH,
    );
  });

  // Keep floating window inside viewport on resize or size toggle
  useEffect(() => {
    const syncBounds = () => {
      setPosition((prev) => clampPosition(prev.x, prev.y, floatingWidth, floatingHeight));
    };
    syncBounds();
    window.addEventListener("resize", syncBounds);
    return () => window.removeEventListener("resize", syncBounds);
  }, [floatingWidth, floatingHeight]);

  // Drag handling via Pointer Events (works for both mouse and touch)
  const dragStateRef = useRef<{
    pointerId: number;
    offsetX: number;
    offsetY: number;
  } | null>(null);

  const handleDragStart = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      // Ignore non-primary mouse buttons or clicks originating on interactive buttons
      if (e.pointerType === "mouse" && e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("button, a, input, select")) return;

      e.preventDefault();
      dragStateRef.current = {
        pointerId: e.pointerId,
        offsetX: e.clientX - position.x,
        offsetY: e.clientY - position.y,
      };
      setIsDragging(true);
    },
    [position.x, position.y],
  );

  useEffect(() => {
    if (!isDragging) return;

    let rafId = 0;
    let pendingPos: { x: number; y: number } | null = null;

    const flushPosition = () => {
      rafId = 0;
      if (pendingPos) {
        const next = pendingPos;
        pendingPos = null;
        setPosition(next);
      }
    };

    const handlePointerMove = (e: PointerEvent) => {
      const drag = dragStateRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      pendingPos = clampPosition(
        e.clientX - drag.offsetX,
        e.clientY - drag.offsetY,
        floatingWidth,
        floatingHeight,
      );
      if (rafId === 0) {
        rafId = window.requestAnimationFrame(flushPosition);
      }
    };

    const handlePointerUp = (e: PointerEvent) => {
      const drag = dragStateRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (pendingPos) {
        const next = pendingPos;
        pendingPos = null;
        setPosition(next);
      }
      dragStateRef.current = null;
      setIsDragging(false);
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);
    return () => {
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
      }
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
    };
  }, [isDragging, floatingWidth, floatingHeight]);

  // Listen for native Picture-in-Picture events (including WebKit/iOS Safari)
  const [pipSupported, setPipSupported] = useState(false);

  useEffect(() => {
    const onEnterPiP = () => setNativePiPActive(true);
    const onLeavePiP = () => setNativePiPActive(false);

    document.addEventListener("enterpictureinpicture", onEnterPiP);
    document.addEventListener("leavepictureinpicture", onLeavePiP);
    return () => {
      document.removeEventListener("enterpictureinpicture", onEnterPiP);
      document.removeEventListener("leavepictureinpicture", onLeavePiP);
    };
  }, []);

  const showFloatingVideo = hasActiveVideo && Boolean(featuredTrack) && !floatingDismissed;

  useEffect(() => {
    const videoEl = videoContainerRef.current?.querySelector("video") ?? null;
    setPipSupported(supportsBrowserPiP(videoEl));
    if (!videoEl) return;

    const wkVideo = videoEl as WebKitVideoElement;
    const onWebkitModeChange = () => {
      setNativePiPActive(wkVideo.webkitPresentationMode === "picture-in-picture");
    };
    videoEl.addEventListener("webkitpresentationmodechanged", onWebkitModeChange);
    return () => {
      videoEl.removeEventListener("webkitpresentationmodechanged", onWebkitModeChange);
      if (
        wkVideo.webkitPresentationMode === "picture-in-picture" &&
        typeof wkVideo.webkitSetPresentationMode === "function"
      ) {
        try {
          wkVideo.webkitSetPresentationMode("inline");
        } catch {
          // ignore
        }
      }
    };
  }, [showFloatingVideo, featuredTrack]);

  // Exit native PiP cleanly if minimized overlay unmounts (e.g. user expanded or left call)
  useEffect(() => {
    return () => {
      if (pipNoticeTimerRef.current) {
        window.clearTimeout(pipNoticeTimerRef.current);
      }
      if (document.pictureInPictureElement && typeof document.exitPictureInPicture === "function") {
        void document.exitPictureInPicture().catch(() => {});
      }
    };
  }, []);

  const showPipNotice = useCallback((msg: string) => {
    setPipNotice(msg);
    if (pipNoticeTimerRef.current) {
      window.clearTimeout(pipNoticeTimerRef.current);
    }
    pipNoticeTimerRef.current = window.setTimeout(() => {
      setPipNotice(null);
    }, 2800);
  }, []);

  const handleToggleNativePiP = useCallback(async () => {
    const videoEl = videoContainerRef.current?.querySelector("video") ?? null;
    if (!videoEl) {
      showPipNotice("Видеопоток ещё загружается");
      return;
    }

    const wkVideo = videoEl as WebKitVideoElement;
    try {
      // Standard Picture-in-Picture API (Chrome / Edge / Android Chrome / Desktop Safari)
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        setNativePiPActive(false);
        return;
      }

      if (
        document.pictureInPictureEnabled &&
        typeof videoEl.requestPictureInPicture === "function"
      ) {
        if (videoEl.disablePictureInPicture) {
          videoEl.disablePictureInPicture = false;
        }
        await videoEl.requestPictureInPicture();
        setNativePiPActive(true);
        return;
      }

      // WebKit / iOS Safari presentation mode PiP
      if (
        typeof wkVideo.webkitSupportsPresentationMode === "function" &&
        wkVideo.webkitSupportsPresentationMode("picture-in-picture") &&
        typeof wkVideo.webkitSetPresentationMode === "function"
      ) {
        const nextMode =
          wkVideo.webkitPresentationMode === "picture-in-picture"
            ? "inline"
            : "picture-in-picture";
        wkVideo.webkitSetPresentationMode(nextMode);
        setNativePiPActive(nextMode === "picture-in-picture");
        return;
      }

      showPipNotice("Системный PiP не поддерживается этим браузером — используется мини-окно");
    } catch {
      showPipNotice("Не удалось включить системный PiP — используется встроенное мини-окно");
    }
  }, [showPipNotice]);

  const handleCycleVideoTrack = useCallback(
    (delta: number) => {
      if (activeVideoTracks.length <= 1 || !featuredTrack) return;
      const currentIdx = activeVideoTracks.findIndex(
        (t) => getTrackKey(t) === getTrackKey(featuredTrack),
      );
      const nextIdx =
        (currentIdx + delta + activeVideoTracks.length) % activeVideoTracks.length;
      const nextTrack = activeVideoTracks[nextIdx];
      if (nextTrack) {
        setPinnedTrackKey(getTrackKey(nextTrack));
      }
    },
    [activeVideoTracks, featuredTrack],
  );

  const isReconnecting =
    reconnectPhase === "reconnecting" ||
    connectionState === ConnectionState.Reconnecting ||
    connectionState === ConnectionState.Connecting;
  const isOffline = reconnectPhase === "offline";

  const statusIndicator = isOffline ? (
    <WifiOff className="h-3.5 w-3.5 shrink-0 text-rose-400" />
  ) : isReconnecting ? (
    <RefreshCw className="h-3.5 w-3.5 shrink-0 animate-spin text-amber-400" />
  ) : (
    <span className="relative flex h-2.5 w-2.5 shrink-0">
      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
      <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-400" />
    </span>
  );

  const featuredLabel = featuredTrack
    ? featuredTrack.source === Track.Source.ScreenShare
      ? `${featuredTrack.participant.isLocal ? "Вы" : featuredTrack.participant.name || featuredTrack.participant.identity} • Экран`
      : featuredTrack.participant.isLocal
        ? "Вы"
        : featuredTrack.participant.name || featuredTrack.participant.identity
    : "";

  // 1. Desktop header pill (portaled into App <header>)
  const desktopHeaderPill = desktopHeaderSlot
    ? createPortal(
        <div
          data-testid="minimized-call-header-bar"
          className="hidden md:flex items-center gap-2 rounded-full border border-emerald-500/35 bg-emerald-950/75 px-2.5 py-1 text-xs text-emerald-50 shadow-lg shadow-emerald-950/30 backdrop-blur-md max-w-full"
        >
          <button
            type="button"
            data-testid="minimized-call-expand-btn"
            onClick={onExpand}
            title="Развернуть созвон"
            className="flex min-w-0 items-center gap-2 rounded-full px-1 py-0.5 text-left hover:bg-white/[0.08] transition cursor-pointer"
          >
            {statusIndicator}
            <span className="truncate max-w-[160px] lg:max-w-[220px] font-semibold text-white">
              {title}
            </span>
            <span className="text-[11px] font-medium text-emerald-300/90">
              <CompactDuration startedAt={callStartedAt} />
            </span>
            <span className="inline-flex items-center gap-1 text-[11px] text-emerald-200/80">
              <Users className="h-3 w-3" />
              <span className="tabular-nums">{participantCount}</span>
            </span>
            {recordingActive && (
              <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/25 px-1.5 py-0.5 text-[10px] font-semibold text-rose-200">
                <Circle className="h-1.5 w-1.5 fill-rose-400 text-rose-400 animate-pulse" />
                REC
              </span>
            )}
          </button>

          <span className="h-4 w-px bg-white/15 shrink-0" aria-hidden="true" />

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              data-testid="minimized-call-mic-btn"
              disabled={micBusy}
              onClick={onToggleMicrophone}
              title={isMicrophoneEnabled ? "Выключить микрофон" : "Включить микрофон"}
              aria-label={isMicrophoneEnabled ? "Выключить микрофон" : "Включить микрофон"}
              className={`flex h-7 w-7 items-center justify-center rounded-full transition cursor-pointer disabled:opacity-50 ${
                isMicrophoneEnabled
                  ? "bg-white/10 text-white hover:bg-white/20"
                  : "bg-rose-500/25 text-rose-200 hover:bg-rose-500/35"
              }`}
            >
              {isMicrophoneEnabled ? (
                <Mic className="h-3.5 w-3.5" />
              ) : (
                <MicOff className="h-3.5 w-3.5" />
              )}
            </button>

            <button
              type="button"
              data-testid="minimized-call-cam-btn"
              disabled={camBusy}
              onClick={onToggleCamera}
              title={isCameraEnabled ? "Выключить камеру" : "Включить камеру"}
              aria-label={isCameraEnabled ? "Выключить камеру" : "Включить камеру"}
              className={`flex h-7 w-7 items-center justify-center rounded-full transition cursor-pointer disabled:opacity-50 ${
                isCameraEnabled
                  ? "bg-white/10 text-white hover:bg-white/20"
                  : "bg-white/[0.06] text-emerald-200/70 hover:bg-white/15"
              }`}
            >
              {isCameraEnabled ? (
                <Video className="h-3.5 w-3.5" />
              ) : (
                <VideoOff className="h-3.5 w-3.5" />
              )}
            </button>

            {hasActiveVideo && floatingDismissed && (
              <button
                type="button"
                data-testid="minimized-call-show-video-btn"
                onClick={() => setFloatingDismissed(false)}
                title="Показать плавающее окно видео"
                aria-label="Показать плавающее окно видео"
                className="flex h-7 w-7 items-center justify-center rounded-full bg-sky-500/25 text-sky-200 hover:bg-sky-500/35 transition cursor-pointer"
              >
                <PictureInPicture2 className="h-3.5 w-3.5" />
              </button>
            )}

            <button
              type="button"
              data-testid="minimized-call-maximize-btn"
              onClick={onExpand}
              title="Развернуть созвон"
              aria-label="Развернуть созвон"
              className="flex h-7 w-7 items-center justify-center rounded-full bg-emerald-500/25 text-emerald-100 hover:bg-emerald-500/40 transition cursor-pointer"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              data-testid="minimized-call-leave-btn"
              onClick={onLeave}
              title="Завершить звонок"
              aria-label="Завершить звонок"
              className="flex h-7 w-7 items-center justify-center rounded-full bg-rose-600 text-white hover:bg-rose-500 transition cursor-pointer"
            >
              <PhoneOff className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>,
        desktopHeaderSlot,
      )
    : null;

  // 2. Mobile top call strip (portaled directly below App <header> on < md screens)
  const mobileHeaderBar = mobileHeaderSlot
    ? createPortal(
        <div
          data-testid="minimized-call-mobile-bar"
          className="flex md:hidden items-center justify-between gap-2 border-b border-emerald-500/30 bg-emerald-950/90 px-3 py-2 text-xs text-emerald-50 backdrop-blur-md"
        >
          <button
            type="button"
            data-testid="minimized-call-mobile-expand-btn"
            onClick={onExpand}
            className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
          >
            {statusIndicator}
            <div className="min-w-0 flex-1">
              <div className="truncate font-semibold text-white">{title}</div>
              <div className="flex items-center gap-2 text-[11px] text-emerald-300/90">
                <CompactDuration startedAt={callStartedAt} />
                <span>•</span>
                <span className="inline-flex items-center gap-0.5">
                  <Users className="h-3 w-3" />
                  {participantCount}
                </span>
                {recordingActive && <span className="font-semibold text-rose-300">REC</span>}
              </div>
            </div>
          </button>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              data-testid="minimized-call-mobile-mic-btn"
              disabled={micBusy}
              onClick={onToggleMicrophone}
              title={isMicrophoneEnabled ? "Выключить микрофон" : "Включить микрофон"}
              aria-label={isMicrophoneEnabled ? "Выключить микрофон" : "Включить микрофон"}
              className={`flex h-8 w-8 items-center justify-center rounded-full transition cursor-pointer disabled:opacity-50 ${
                isMicrophoneEnabled
                  ? "bg-white/12 text-white"
                  : "bg-rose-500/30 text-rose-200"
              }`}
            >
              {isMicrophoneEnabled ? <Mic className="h-4 w-4" /> : <MicOff className="h-4 w-4" />}
            </button>

            {hasActiveVideo && (
              <button
                type="button"
                data-testid="minimized-call-mobile-pip-btn"
                onClick={() => {
                  if (floatingDismissed) {
                    setFloatingDismissed(false);
                  } else {
                    void handleToggleNativePiP();
                  }
                }}
                title={
                  floatingDismissed
                    ? "Показать мини-видео (PiP)"
                    : nativePiPActive
                      ? "Выйти из PiP"
                      : "Открыть видео в режиме PiP"
                }
                aria-label="Режим PiP"
                className={`flex h-8 w-8 items-center justify-center rounded-full transition cursor-pointer ${
                  nativePiPActive || !floatingDismissed
                    ? "bg-sky-500/30 text-sky-200"
                    : "bg-white/12 text-white"
                }`}
              >
                <PictureInPicture2 className="h-4 w-4" />
              </button>
            )}

            <button
              type="button"
              onClick={onExpand}
              title="Развернуть созвон"
              aria-label="Развернуть созвон"
              className="flex h-8 w-8 items-center justify-center rounded-full bg-emerald-500/30 text-emerald-100 cursor-pointer"
            >
              <Maximize2 className="h-4 w-4" />
            </button>

            <button
              type="button"
              data-testid="minimized-call-mobile-leave-btn"
              onClick={onLeave}
              title="Завершить звонок"
              aria-label="Завершить звонок"
              className="flex h-8 w-8 items-center justify-center rounded-full bg-rose-600 text-white cursor-pointer"
            >
              <PhoneOff className="h-4 w-4" />
            </button>
          </div>
        </div>,
        mobileHeaderSlot,
      )
    : null;

  // 3. Floating video modal (Desktop draggable modal / Mobile draggable mini-PiP + native PiP)
  const floatingVideoWindow = showFloatingVideo && featuredTrack ? (
    <div
      data-testid={isMobileViewport ? "mobile-call-pip-window" : "desktop-call-floating-modal"}
      data-dragging={isDragging ? "true" : "false"}
      data-native-pip={nativePiPActive ? "true" : "false"}
      style={{
        left: `${position.x}px`,
        top: `${position.y}px`,
        width: `${floatingWidth}px`,
        height: `${floatingHeight}px`,
      }}
      className={`lsm-cinema-dark fixed z-[60] flex flex-col overflow-hidden rounded-2xl border border-white/15 bg-[#18191B]/95 shadow-2xl shadow-black/70 backdrop-blur-xl select-none transition-shadow ${
        isDragging ? "ring-2 ring-sky-400/70 shadow-sky-950/50" : ""
      } ${nativePiPActive ? "opacity-0 pointer-events-none" : ""}`}
    >
      {/* Drag Handle Header */}
      <div
        data-testid="floating-call-drag-handle"
        onPointerDown={handleDragStart}
        className={`flex shrink-0 items-center justify-between gap-1.5 border-b border-white/[0.08] bg-[#202226]/95 px-2.5 py-1.5 touch-none ${
          isDragging ? "cursor-grabbing" : "cursor-grab"
        }`}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <GripHorizontal className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
          {!isMobileViewport && statusIndicator}
          <span className="truncate text-[11px] font-medium text-zinc-100">
            {isMobileViewport ? featuredLabel : title}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {!isMobileViewport && (
            <button
              type="button"
              data-testid="floating-call-resize-btn"
              onClick={() => setExpandedFloatingSize((prev) => !prev)}
              title={expandedFloatingSize ? "Уменьшить окно" : "Увеличить окно"}
              aria-label={expandedFloatingSize ? "Уменьшить окно" : "Увеличить окно"}
              className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-300 hover:bg-white/10 hover:text-white transition cursor-pointer"
            >
              {expandedFloatingSize ? (
                <Minimize2 className="h-3.5 w-3.5" />
              ) : (
                <Expand className="h-3.5 w-3.5" />
              )}
            </button>
          )}

          {pipSupported && (
            <button
              type="button"
              data-testid="floating-call-native-pip-btn"
              onClick={() => void handleToggleNativePiP()}
              title="Системный Picture-in-Picture"
              aria-label="Системный Picture-in-Picture"
              className="flex h-6 w-6 items-center justify-center rounded-md text-sky-300 hover:bg-sky-500/20 hover:text-sky-200 transition cursor-pointer"
            >
              <PictureInPicture2 className="h-3.5 w-3.5" />
            </button>
          )}

          <button
            type="button"
            data-testid="floating-call-expand-btn"
            onClick={onExpand}
            title="Развернуть созвон"
            aria-label="Развернуть созвон"
            className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-300 hover:bg-white/10 hover:text-white transition cursor-pointer"
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            data-testid="floating-call-dismiss-btn"
            onClick={() => setFloatingDismissed(true)}
            title="Свернуть окно в шапку"
            aria-label="Свернуть окно в шапку"
            className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 hover:bg-white/10 hover:text-white transition cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Video Stage */}
      <div
        ref={videoContainerRef}
        onPointerDown={isMobileViewport ? handleDragStart : undefined}
        onDoubleClick={onExpand}
        className={`relative flex-1 min-h-0 overflow-hidden bg-zinc-950 ${
          isMobileViewport ? "touch-none cursor-grab" : ""
        }`}
      >
        <VideoTrack
          trackRef={featuredTrack}
          className={`h-full w-full ${
            featuredTrack.source === Track.Source.ScreenShare
              ? "object-contain bg-black"
              : "object-cover"
          }`}
        />

        {/* Participant / Screen label */}
        <div className="pointer-events-none absolute left-2 top-2 inline-flex max-w-[80%] items-center gap-1 rounded-md bg-black/60 px-1.5 py-0.5 text-[10px] font-medium text-white backdrop-blur-sm">
          {featuredTrack.source === Track.Source.ScreenShare && (
            <Monitor className="h-3 w-3 shrink-0 text-sky-400" />
          )}
          <span className="truncate">{featuredLabel}</span>
        </div>

        {/* Cycle between multiple video streams */}
        {activeVideoTracks.length > 1 && (
          <div className="absolute right-1.5 top-1.5 flex items-center gap-0.5 rounded-full bg-black/60 p-0.5 backdrop-blur-sm">
            <button
              type="button"
              onClick={() => handleCycleVideoTrack(-1)}
              title="Предыдущее видео"
              aria-label="Предыдущее видео"
              className="flex h-5 w-5 items-center justify-center rounded-full text-zinc-200 hover:bg-white/15 cursor-pointer"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <span className="px-1 text-[10px] tabular-nums text-zinc-300">
              {activeVideoTracks.findIndex((t) => getTrackKey(t) === getTrackKey(featuredTrack)) +
                1}
              /{activeVideoTracks.length}
            </span>
            <button
              type="button"
              onClick={() => handleCycleVideoTrack(1)}
              title="Следующее видео"
              aria-label="Следующее видео"
              className="flex h-5 w-5 items-center justify-center rounded-full text-zinc-200 hover:bg-white/15 cursor-pointer"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* PiP feedback notice */}
        {pipNotice && (
          <div className="pointer-events-none absolute inset-x-2 bottom-2 rounded-lg bg-zinc-900/90 px-2 py-1 text-center text-[10px] text-zinc-200 shadow-lg backdrop-blur-md">
            {pipNotice}
          </div>
        )}
      </div>

      {/* Desktop quick controls footer */}
      {!isMobileViewport && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-white/[0.08] bg-[#202226]/95 px-2.5 py-1.5">
          <div className="flex items-center gap-1.5 text-[11px] text-zinc-400">
            <CompactDuration startedAt={callStartedAt} />
            <span>•</span>
            <span className="inline-flex items-center gap-1">
              <Users className="h-3 w-3" />
              <span className="tabular-nums">{participantCount}</span>
            </span>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={micBusy}
              onClick={onToggleMicrophone}
              title={isMicrophoneEnabled ? "Выключить микрофон" : "Включить микрофон"}
              aria-label={isMicrophoneEnabled ? "Выключить микрофон" : "Включить микрофон"}
              className={`flex h-7 w-7 items-center justify-center rounded-full transition cursor-pointer disabled:opacity-50 ${
                isMicrophoneEnabled
                  ? "bg-white/10 text-white hover:bg-white/20"
                  : "bg-rose-500/25 text-rose-200 hover:bg-rose-500/35"
              }`}
            >
              {isMicrophoneEnabled ? (
                <Mic className="h-3.5 w-3.5" />
              ) : (
                <MicOff className="h-3.5 w-3.5" />
              )}
            </button>

            <button
              type="button"
              disabled={camBusy}
              onClick={onToggleCamera}
              title={isCameraEnabled ? "Выключить камеру" : "Включить камеру"}
              aria-label={isCameraEnabled ? "Выключить камеру" : "Включить камеру"}
              className={`flex h-7 w-7 items-center justify-center rounded-full transition cursor-pointer disabled:opacity-50 ${
                isCameraEnabled
                  ? "bg-white/10 text-white hover:bg-white/20"
                  : "bg-white/[0.06] text-zinc-400 hover:bg-white/15 hover:text-zinc-200"
              }`}
            >
              {isCameraEnabled ? (
                <Video className="h-3.5 w-3.5" />
              ) : (
                <VideoOff className="h-3.5 w-3.5" />
              )}
            </button>

            <button
              type="button"
              onClick={onLeave}
              title="Завершить звонок"
              aria-label="Завершить звонок"
              className="flex h-7 w-7 items-center justify-center rounded-full bg-rose-600 text-white hover:bg-rose-500 transition cursor-pointer"
            >
              <PhoneOff className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}
    </div>
  ) : null;

  return (
    <>
      {desktopHeaderPill}
      {mobileHeaderBar}
      {floatingVideoWindow}
    </>
  );
}
