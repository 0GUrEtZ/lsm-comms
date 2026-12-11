import { useEffect, useRef } from "react";
import { Loader2, Phone, PhoneOff, Video } from "lucide-react";
import { useScreenWakeLock } from "../lib/screenWakeLock";
import { useModalA11y } from "../lib/useModalA11y";

export interface IncomingCallPayload {
  callId: string;
  conversationId: string;
  conversationTitle: string;
  callerName: string;
  withVideo: boolean;
  callKind?: "direct_call" | "meeting";
  inviteId?: string | null;
}

export interface IncomingCallModalProps {
  call: IncomingCallPayload | null;
  busy?: boolean;
  onAccept: () => void;
  onDecline: () => void;
}

function createRingtoneWavBlob(): Blob {
  const sampleRate = 22050;
  const durationSec = 2.4;
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataSize = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  // RIFF / WAVE header
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // Bits per sample
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);

  // Two gentle chime bursts: [0.0..0.38s] and [0.52..0.90s], then silence until 2.4s
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    let sample = 0;

    const inFirst = t >= 0 && t < 0.38;
    const inSecond = t >= 0.52 && t < 0.9;

    if (inFirst || inSecond) {
      const localT = inFirst ? t : t - 0.52;
      const env = Math.min(1, localT / 0.025) * Math.min(1, (0.38 - localT) / 0.06);
      const f1 = inFirst ? 523.25 : 659.25; // C5 / E5
      const f2 = inFirst ? 659.25 : 783.99; // E5 / G5
      sample = (Math.sin(2 * Math.PI * f1 * t) * 0.55 + Math.sin(2 * Math.PI * f2 * t) * 0.45) * env * 0.28;
    }

    const pcm = Math.max(-1, Math.min(1, sample));
    view.setInt16(44 + i * 2, Math.round(pcm * 32767), true);
  }

  return new Blob([buffer], { type: "audio/wav" });
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const first = parts[0];
  const second = parts[1];
  if (!first) return "?";
  if (!second) return first.slice(0, 2).toUpperCase();
  return `${first.charAt(0)}${second.charAt(0)}`.toUpperCase();
}

export function IncomingCallModal({
  call,
  busy = false,
  onAccept,
  onDecline,
}: IncomingCallModalProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const acceptBtnRef = useRef<HTMLButtonElement>(null);
  useScreenWakeLock(Boolean(call));
  useModalA11y({
    open: Boolean(call),
    onClose: () => {},
    containerRef: dialogRef,
    initialFocusRef: acceptBtnRef,
  });

  useEffect(() => {
    if (!call) return;

    let blobUrl: string | null = null;
    const audioEl = audioRef.current;

    try {
      const blob = createRingtoneWavBlob();
      blobUrl = URL.createObjectURL(blob);
      if (audioEl) {
        audioEl.src = blobUrl;
        audioEl.loop = true;
        audioEl.volume = 0.7;
        void audioEl.play().catch(() => {
          // Browser may block autoplay before user gesture; ignore silently.
        });
      }
    } catch {
      // Ignore audio synthesis errors in restricted environments.
    }

    let notification: Notification | null = null;
    if (
      typeof Notification !== "undefined" &&
      typeof document !== "undefined" &&
      document.hidden &&
      Notification.permission === "granted"
    ) {
      try {
        const notifTitle =
          call.callKind === "meeting"
            ? "Приглашение в созвон"
            : call.withVideo
              ? "Входящий видеозвонок"
              : "Входящий аудиозвонок";
        notification = new Notification(notifTitle, {
          body: `${call.callerName} — ${call.conversationTitle}`,
          tag: `call-${call.callId}`,
        });
        notification.onclick = () => {
          window.focus();
          notification?.close();
        };
      } catch {
        // Ignore notification errors.
      }
    }

    return () => {
      if (audioEl) {
        audioEl.pause();
        audioEl.removeAttribute("src");
        audioEl.load();
      }
      if (blobUrl) {
        URL.revokeObjectURL(blobUrl);
      }
      if (notification) {
        notification.close();
      }
    };
  }, [call]);

  if (!call) return null;

  const callLabel =
    call.callKind === "meeting"
      ? "Приглашение в созвон"
      : call.withVideo
        ? "Входящий видеозвонок"
        : "Входящий аудиозвонок";

  return (
    <div
      data-testid="incoming-call-modal"
      role="dialog"
      aria-modal="true"
      aria-label={callLabel}
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#060b12]/80 backdrop-blur-md p-4"
    >
      <audio ref={audioRef} loop className="hidden" />

      <div
        ref={dialogRef}
        className="animate-lsm-pop w-full max-w-sm rounded-3xl border border-white/10 bg-[#17212b]/95 shadow-2xl p-6 text-center flex flex-col items-center"
      >
        {/* Ringing avatar halo */}
        <div className="relative mb-5 mt-2 flex items-center justify-center">
          <span className="absolute inline-flex h-28 w-28 rounded-full bg-[#3390ec]/20 animate-ping" />
          <span className="absolute inline-flex h-24 w-24 rounded-full bg-[#3390ec]/30 animate-pulse" />
          <div className="relative h-20 w-20 rounded-full bg-gradient-to-br from-[#3390ec] to-[#1d6bb8] border-2 border-sky-400/60 shadow-lg flex items-center justify-center text-2xl font-bold text-white">
            {getInitials(call.callerName)}
          </div>
          <div className="absolute -bottom-1 -right-1 h-8 w-8 rounded-full bg-[#0e1621] border border-white/15 flex items-center justify-center text-sky-400 shadow">
            {call.withVideo ? <Video className="w-4 h-4" /> : <Phone className="w-4 h-4" />}
          </div>
        </div>

        <p className="text-xs font-semibold uppercase tracking-wider text-sky-400 mb-1">
          {callLabel}
        </p>
        <h2 className="text-xl font-bold text-slate-100 leading-tight break-words max-w-full">
          {call.callerName}
        </h2>
        <p className="text-sm text-slate-400 mt-1 break-words max-w-full">
          {call.conversationTitle}
        </p>

        <div className="mt-7 w-full grid grid-cols-2 gap-3">
          <button
            type="button"
            data-testid="decline-call-btn"
            disabled={busy}
            onClick={onDecline}
            className="inline-flex items-center justify-center gap-2 rounded-2xl bg-red-600 hover:bg-red-500 active:scale-[0.98] disabled:opacity-50 px-4 py-3 text-sm font-semibold text-white shadow-lg shadow-red-950/40 transition"
          >
            <PhoneOff className="w-4 h-4" />
            Отклонить
          </button>

          <button
            ref={acceptBtnRef}
            type="button"
            data-testid="accept-call-btn"
            disabled={busy}
            onClick={onAccept}
            className="inline-flex items-center justify-center gap-2 rounded-2xl bg-emerald-600 hover:bg-emerald-500 active:scale-[0.98] disabled:opacity-50 px-4 py-3 text-sm font-semibold text-white shadow-lg shadow-emerald-950/40 transition"
          >
            {busy ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : call.withVideo ? (
              <Video className="w-4 h-4" />
            ) : (
              <Phone className="w-4 h-4" />
            )}
            Принять
          </button>
        </div>
      </div>
    </div>
  );
}
