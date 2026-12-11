import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type ReactNode,
} from "react";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Info,
  X,
} from "lucide-react";

export type WorkspaceToastTone = "info" | "success" | "warning" | "error";

export interface WorkspaceToastAction {
  label: string;
  onClick: () => void;
}

export interface WorkspaceToastItem {
  id: string;
  title?: string;
  message: string;
  tone?: WorkspaceToastTone;
  durationMs?: number;
  action?: WorkspaceToastAction;
  onClick?: () => void;
  avatarText?: string;
  createdAt?: string;
}

export interface WorkspaceToastStackProps {
  toasts: WorkspaceToastItem[];
  onDismiss: (id: string) => void;
  position?: "bottom-right" | "top-right" | "bottom-left";
  maxVisible?: number;
  embedded?: boolean;
  className?: string;
}

const DEFAULT_DURATION_MS = 4500;

const TONE_META: Record<
  WorkspaceToastTone,
  {
    border: string;
    iconBg: string;
    actionClass: string;
    icon: ReactNode;
  }
> = {
  info: {
    border: "border-sky-500/35",
    iconBg: "bg-sky-500/15 text-sky-400",
    actionClass:
      "border-sky-400/35 bg-sky-500/15 text-sky-300 hover:bg-sky-500/25 hover:text-sky-200",
    icon: <Info className="h-4 w-4 shrink-0" />,
  },
  success: {
    border: "border-emerald-500/35",
    iconBg: "bg-emerald-500/15 text-emerald-400",
    actionClass:
      "border-emerald-400/35 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25 hover:text-emerald-200",
    icon: <CheckCircle2 className="h-4 w-4 shrink-0" />,
  },
  warning: {
    border: "border-amber-500/40",
    iconBg: "bg-amber-500/15 text-amber-400",
    actionClass:
      "border-amber-400/35 bg-amber-500/15 text-amber-300 hover:bg-amber-500/25 hover:text-amber-200",
    icon: <AlertTriangle className="h-4 w-4 shrink-0" />,
  },
  error: {
    border: "border-rose-500/45",
    iconBg: "bg-rose-500/15 text-rose-400",
    actionClass:
      "border-rose-400/35 bg-rose-500/15 text-rose-300 hover:bg-rose-500/25 hover:text-rose-200",
    icon: <AlertCircle className="h-4 w-4 shrink-0" />,
  },
};

const POSITION_CLASSES: Record<
  NonNullable<WorkspaceToastStackProps["position"]>,
  string
> = {
  "bottom-right": "bottom-[5.25rem] right-4",
  "top-right": "top-4 right-4",
  "bottom-left": "bottom-4 left-4",
};

function WorkspaceToastCard({
  toast,
  onDismiss,
}: {
  toast: WorkspaceToastItem;
  onDismiss: (id: string) => void;
}) {
  const tone: WorkspaceToastTone = toast.tone ?? "info";
  const meta = TONE_META[tone];
  const duration = toast.durationMs ?? DEFAULT_DURATION_MS;
  const hasAutoDismiss = Number.isFinite(duration) && duration > 0;

  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  const remainingRef = useRef<number>(duration);
  const startedAtRef = useRef<number>(0);
  const pausedRef = useRef<boolean>(false);
  const timerRef = useRef<number | null>(null);
  const [hovered, setHovered] = useState(false);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const scheduleTimer = useCallback(() => {
    clearTimer();
    if (!hasAutoDismiss || pausedRef.current || typeof window === "undefined") {
      return;
    }
    startedAtRef.current = Date.now();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      onDismissRef.current(toast.id);
    }, Math.max(0, remainingRef.current));
  }, [clearTimer, hasAutoDismiss, toast.id]);

  useEffect(() => {
    remainingRef.current = duration;
    scheduleTimer();
    return clearTimer;
  }, [clearTimer, duration, scheduleTimer, toast.message, toast.title, toast.createdAt]);

  const pauseTimer = useCallback(() => {
    setHovered(true);
    if (!hasAutoDismiss || pausedRef.current) return;
    pausedRef.current = true;
    if (startedAtRef.current > 0) {
      const elapsed = Date.now() - startedAtRef.current;
      remainingRef.current = Math.max(500, remainingRef.current - elapsed);
    }
    clearTimer();
  }, [clearTimer, hasAutoDismiss]);

  const resumeTimer = useCallback(() => {
    setHovered(false);
    if (!hasAutoDismiss || !pausedRef.current) return;
    pausedRef.current = false;
    scheduleTimer();
  }, [hasAutoDismiss, scheduleTimer]);

  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      resumeTimer();
    }
  };

  const handleCardClick = () => {
    if (!toast.onClick) return;
    toast.onClick();
    onDismiss(toast.id);
  };

  return (
    <div
      data-testid="workspace-toast"
      data-tone={tone}
      data-paused={hovered ? "true" : "false"}
      role={tone === "error" ? "alert" : "status"}
      onMouseEnter={pauseTimer}
      onMouseLeave={resumeTimer}
      onFocusCapture={pauseTimer}
      onBlurCapture={handleBlur}
      className={`animate-lsm-toast-in pointer-events-auto flex items-start gap-2.5 rounded-2xl border bg-[#17212b]/95 p-3 text-slate-100 shadow-2xl backdrop-blur-md transition ${meta.border} ${
        toast.onClick ? "cursor-pointer hover:border-sky-400/60" : ""
      }`}
      onClick={toast.onClick ? handleCardClick : undefined}
    >
      {toast.avatarText ? (
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-sky-500 to-blue-600 text-xs font-semibold text-white">
          {toast.avatarText}
        </div>
      ) : (
        <div
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-xl ${meta.iconBg}`}
        >
          {meta.icon}
        </div>
      )}

      <div className="min-w-0 flex-1">
        {toast.title && (
          <div className="truncate text-xs font-semibold text-slate-100">
            {toast.title}
          </div>
        )}
        <div
          className={`text-xs leading-snug break-words ${
            toast.title ? "mt-0.5 text-slate-300" : "text-slate-100"
          }`}
        >
          {toast.message}
        </div>

        {toast.action && (
          <div className="mt-2">
            <button
              type="button"
              data-testid="workspace-toast-action"
              onClick={(e) => {
                e.stopPropagation();
                toast.action!.onClick();
                onDismiss(toast.id);
              }}
              className={`inline-flex items-center rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${meta.actionClass}`}
            >
              {toast.action.label}
            </button>
          </div>
        )}
      </div>

      <button
        type="button"
        data-testid="workspace-toast-dismiss"
        onClick={(e) => {
          e.stopPropagation();
          onDismiss(toast.id);
        }}
        aria-label="Закрыть уведомление"
        className="shrink-0 rounded-full p-1 text-slate-400 transition hover:bg-white/10 hover:text-slate-100"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

export function WorkspaceToastStack({
  toasts,
  onDismiss,
  position = "bottom-right",
  maxVisible = 4,
  embedded = false,
  className = "",
}: WorkspaceToastStackProps) {
  if (toasts.length === 0) {
    return null;
  }

  const visibleToasts = toasts.slice(-Math.max(1, maxVisible));

  return (
    <div
      data-testid="workspace-toast-stack"
      role="region"
      aria-live="polite"
      aria-label="Уведомления рабочего пространства"
      className={
        embedded
          ? `pointer-events-none flex w-full flex-col gap-2 ${className}`
          : `pointer-events-none fixed z-50 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2 ${POSITION_CLASSES[position]} ${className}`
      }
    >
      {visibleToasts.map((toast) => (
        <WorkspaceToastCard key={toast.id} toast={toast} onDismiss={onDismiss} />
      ))}
    </div>
  );
}

export function useWorkspaceToasts(maxToasts = 4) {
  const [toasts, setToasts] = useState<WorkspaceToastItem[]>([]);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const pushToast = useCallback(
    (toast: Omit<WorkspaceToastItem, "id"> & { id?: string }) => {
      const id =
        toast.id ??
        `ws-toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [
        ...prev.filter((item) => item.id !== id).slice(-(Math.max(1, maxToasts) - 1)),
        { ...toast, id },
      ]);
      return id;
    },
    [maxToasts],
  );

  const clearToasts = useCallback(() => {
    setToasts([]);
  }, []);

  return {
    toasts,
    pushToast,
    dismissToast,
    clearToasts,
  };
}
