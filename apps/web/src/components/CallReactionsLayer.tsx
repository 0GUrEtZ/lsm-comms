import type { CSSProperties, ReactNode } from "react";
import {
  Bot,
  CopyCheck,
  Disc,
  Hand,
  Info,
  MicOff,
  MonitorUp,
  ShieldAlert,
  UserMinus,
  UserPlus,
} from "lucide-react";

export const CALL_REACTION_EMOJIS = ["👍", "❤️", "🔥", "😂", "👏", "🎉", "🤡"] as const;
export const CLOWN_EMOJI = "🤡" as const;
export const CLOWN_WINDOW_MS = 20_000;
export const CLOWN_MASK_DURATION_MS = 20_000;

export interface FloatingReactionItem {
  id: string;
  emoji: string;
  senderName: string;
  leftPercent: number;
  swayPx: number;
  createdAt: number;
}

export type CallToastTone = "info" | "success" | "warning" | "clown";

export type CallToastIcon =
  | "join"
  | "leave"
  | "hand"
  | "screen"
  | "copy"
  | "record"
  | "ai"
  | "lobby"
  | "clown"
  | "mute";

export interface CallToastItem {
  id: string;
  message: string;
  tone?: CallToastTone;
  icon?: CallToastIcon;
}

export function evaluateClownEasterEgg(params: {
  participantIdentities: string[];
  clownVotes: Map<string, number>;
  now: number;
  windowMs?: number;
}): { triggered: true; targetIdentity: string } | { triggered: false } {
  const { participantIdentities, clownVotes, now, windowMs } = params;
  const cutoff = now - (windowMs ?? CLOWN_WINDOW_MS);

  const participantSet = new Set<string>();
  for (const identity of participantIdentities) {
    if (identity.trim().length > 0) {
      participantSet.add(identity);
    }
  }
  const uniqueParticipants = Array.from(participantSet);

  if (uniqueParticipants.length < 5) {
    return { triggered: false };
  }

  const activeVoterSet = new Set<string>();
  for (const [voterId, timestamp] of clownVotes.entries()) {
    if (!participantSet.has(voterId) || timestamp < cutoff) {
      clownVotes.delete(voterId);
    } else {
      activeVoterSet.add(voterId);
    }
  }

  if (activeVoterSet.size < 4) {
    return { triggered: false };
  }

  const nonVoters = uniqueParticipants
    .filter((id) => !activeVoterSet.has(id))
    .sort();

  if (nonVoters.length >= 1) {
    return { triggered: true, targetIdentity: nonVoters[0]! };
  }

  return { triggered: false };
}

export interface CallReactionsLayerProps {
  reactions: FloatingReactionItem[];
}

export function CallReactionsLayer({ reactions }: CallReactionsLayerProps) {
  return (
    <div
      data-testid="floating-reactions-layer"
      className="pointer-events-none absolute inset-0 z-20 overflow-hidden"
    >
      {reactions.map((item) => (
        <div
          key={item.id}
          data-testid="floating-reaction"
          style={
            {
              left: `${item.leftPercent}%`,
              bottom: "88px",
              "--sway-x": `${item.swayPx}px`,
            } as CSSProperties
          }
          className="animate-lsm-float-up absolute flex -translate-x-1/2 flex-col items-center gap-1 select-none"
        >
          <span
            aria-hidden="true"
            className="text-4xl drop-shadow-[0_6px_14px_rgba(0,0,0,0.65)]"
          >
            {item.emoji}
          </span>
          <span className="rounded-full bg-zinc-950/75 border border-white/10 px-2 py-0.5 text-[11px] font-medium text-zinc-100 backdrop-blur-xs whitespace-nowrap">
            {item.senderName}
          </span>
        </div>
      ))}
    </div>
  );
}

function renderToastIcon(icon: CallToastIcon | undefined, tone: CallToastTone): ReactNode {
  if (icon === "clown" || tone === "clown") {
    return (
      <span aria-hidden="true" className="text-base leading-none shrink-0">
        {CLOWN_EMOJI}
      </span>
    );
  }

  const iconClass = "h-4 w-4 shrink-0";
  switch (icon) {
    case "join":
      return <UserPlus className={`${iconClass} text-emerald-400`} />;
    case "leave":
      return <UserMinus className={`${iconClass} text-zinc-400`} />;
    case "hand":
      return <Hand className={`${iconClass} text-amber-400`} />;
    case "screen":
      return <MonitorUp className={`${iconClass} text-sky-400`} />;
    case "copy":
      return <CopyCheck className={`${iconClass} text-emerald-400`} />;
    case "record":
      return <Disc className={`${iconClass} text-rose-400`} />;
    case "ai":
      return <Bot className={`${iconClass} text-violet-400`} />;
    case "lobby":
      return <ShieldAlert className={`${iconClass} text-amber-400`} />;
    case "mute":
      return <MicOff className={`${iconClass} text-rose-400`} />;
    default:
      return <Info className={`${iconClass} text-sky-400`} />;
  }
}

function getToastToneClasses(tone: CallToastTone): string {
  switch (tone) {
    case "success":
      return "border-emerald-400/35 bg-zinc-950/85 text-emerald-100";
    case "warning":
      return "border-amber-400/40 bg-zinc-950/85 text-amber-100";
    case "clown":
      return "border-rose-400/65 bg-gradient-to-r from-rose-950/95 via-amber-950/90 to-fuchsia-950/95 text-amber-100 shadow-[0_0_24px_rgba(244,63,94,0.35)]";
    case "info":
    default:
      return "border-white/15 bg-zinc-950/85 text-zinc-100";
  }
}

export interface CallToastStackProps {
  toasts: CallToastItem[];
}

export function CallToastStack({ toasts }: CallToastStackProps) {
  return (
    <div
      data-testid="call-toast-stack"
      className="pointer-events-none absolute right-4 top-4 z-30 flex max-w-xs flex-col gap-2"
    >
      {toasts.map((toast) => {
        const tone: CallToastTone = toast.tone ?? "info";
        return (
          <div
            key={toast.id}
            data-testid="call-toast"
            data-tone={tone}
            className={`animate-lsm-toast-in flex items-center gap-2.5 rounded-xl border px-3 py-2 text-xs font-medium shadow-xl backdrop-blur-md ${getToastToneClasses(tone)}`}
          >
            {renderToastIcon(toast.icon, tone)}
            <span className="leading-snug">{toast.message}</span>
          </div>
        );
      })}
    </div>
  );
}
