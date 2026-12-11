import type { ReactNode } from "react";

export type EmptyStateTone = "sky" | "emerald" | "violet" | "amber" | "slate";

export interface EmptyStateAction {
  label: string;
  onClick: () => void;
  icon?: ReactNode;
  disabled?: boolean;
  testId?: string;
}

export interface EmptyStateProps {
  icon?: ReactNode;
  title: string;
  description?: string;
  primaryAction?: EmptyStateAction;
  secondaryAction?: EmptyStateAction;
  children?: ReactNode;
  tone?: EmptyStateTone;
  compact?: boolean;
  className?: string;
  testId?: string;
}

const TONE_STYLES: Record<
  EmptyStateTone,
  { halo: string; ring: string; iconText: string }
> = {
  sky: {
    halo: "from-sky-500/25 via-blue-500/15 to-cyan-500/10",
    ring: "border-sky-400/25 bg-sky-500/12",
    iconText: "text-sky-400",
  },
  emerald: {
    halo: "from-emerald-500/25 via-teal-500/15 to-cyan-500/10",
    ring: "border-emerald-400/25 bg-emerald-500/12",
    iconText: "text-emerald-400",
  },
  violet: {
    halo: "from-violet-500/25 via-indigo-500/15 to-fuchsia-500/10",
    ring: "border-violet-400/25 bg-violet-500/12",
    iconText: "text-violet-400",
  },
  amber: {
    halo: "from-amber-500/25 via-orange-500/15 to-yellow-500/10",
    ring: "border-amber-400/25 bg-amber-500/12",
    iconText: "text-amber-400",
  },
  slate: {
    halo: "from-slate-400/20 via-slate-500/12 to-slate-600/5",
    ring: "border-white/12 bg-white/[0.06]",
    iconText: "text-slate-300",
  },
};

export function EmptyState({
  icon,
  title,
  description,
  primaryAction,
  secondaryAction,
  children,
  tone = "sky",
  compact = false,
  className = "",
  testId = "empty-state",
}: EmptyStateProps) {
  const palette = TONE_STYLES[tone];

  return (
    <div
      data-testid={testId}
      className={`animate-lsm-fade-in flex flex-col items-center justify-center rounded-2xl border border-white/[0.08] bg-[#17212b]/80 text-center shadow-lg backdrop-blur-sm ${
        compact ? "px-4 py-6" : "mx-auto max-w-md px-6 py-8"
      } ${className}`}
    >
      {icon && (
        <div className={`relative flex items-center justify-center ${compact ? "mb-3" : "mb-4"}`}>
          <div
            aria-hidden="true"
            className={`absolute -inset-2.5 rounded-full bg-gradient-to-br blur-md opacity-90 ${palette.halo}`}
          />
          <div
            className={`relative flex items-center justify-center rounded-2xl border shadow-inner ${
              compact ? "h-11 w-11" : "h-14 w-14"
            } ${palette.ring} ${palette.iconText}`}
          >
            {icon}
          </div>
        </div>
      )}

      <h3
        className={`font-semibold tracking-tight text-slate-100 ${
          compact ? "text-sm" : "text-base"
        }`}
      >
        {title}
      </h3>

      {description && (
        <p
          className={`mt-1.5 max-w-sm leading-relaxed text-slate-400 ${
            compact ? "text-xs" : "text-xs sm:text-sm"
          }`}
        >
          {description}
        </p>
      )}

      {children && <div className="mt-4 w-full">{children}</div>}

      {(primaryAction || secondaryAction) && (
        <div
          className={`flex flex-wrap items-center justify-center gap-2.5 ${
            compact ? "mt-4" : "mt-5"
          }`}
        >
          {primaryAction && (
            <button
              type="button"
              data-testid={primaryAction.testId}
              disabled={primaryAction.disabled}
              onClick={primaryAction.onClick}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#3390ec] px-4 py-2 text-xs sm:text-sm font-medium text-white shadow-sm shadow-sky-500/20 transition hover:bg-[#2b7fd4] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {primaryAction.icon}
              <span>{primaryAction.label}</span>
            </button>
          )}
          {secondaryAction && (
            <button
              type="button"
              data-testid={secondaryAction.testId}
              disabled={secondaryAction.disabled}
              onClick={secondaryAction.onClick}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-white/12 bg-white/[0.04] px-4 py-2 text-xs sm:text-sm font-medium text-slate-200 transition hover:bg-white/[0.08] hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
            >
              {secondaryAction.icon}
              <span>{secondaryAction.label}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
