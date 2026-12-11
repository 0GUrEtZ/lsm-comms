import { useRef, useState } from "react";
import { CalendarClock, Clock, Loader2, X } from "lucide-react";
import { useModalA11y } from "../lib/useModalA11y";

interface ScheduleMessageModalProps {
  messagePreview: string;
  submitting: boolean;
  onClose: () => void;
  onConfirm: (scheduledForIso: string) => void;
}

function toDatetimeLocalValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

export function ScheduleMessageModal({
  messagePreview,
  submitting,
  onClose,
  onConfirm,
}: ScheduleMessageModalProps) {
  const [dateTimeValue, setDateTimeValue] = useState(() =>
    toDatetimeLocalValue(new Date(Date.now() + 10 * 60_000)),
  );
  const [localError, setLocalError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLFormElement>(null);

  useModalA11y({
    open: true,
    onClose: () => {
      if (!submitting) onClose();
    },
    containerRef: dialogRef,
  });

  function applyPreset(minutesFromNow: number | "tomorrow_9am") {
    setLocalError(null);
    const target = new Date();
    if (minutesFromNow === "tomorrow_9am") {
      target.setDate(target.getDate() + 1);
      target.setHours(9, 0, 0, 0);
    } else {
      target.setTime(Date.now() + minutesFromNow * 60_000);
    }
    setDateTimeValue(toDatetimeLocalValue(target));
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;
    const parsed = new Date(dateTimeValue);
    if (Number.isNaN(parsed.getTime()) || parsed.getTime() < Date.now() + 5_000) {
      setLocalError("Выберите дату и время в будущем");
      return;
    }
    setLocalError(null);
    onConfirm(parsed.toISOString());
  }

  return (
    <div
      data-testid="schedule-message-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Отложить отправку"
      onClick={() => {
        if (!submitting) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
    >
      <form
        ref={dialogRef}
        onSubmit={handleSubmit}
        onClick={(e) => e.stopPropagation()}
        className="animate-lsm-pop w-full max-w-sm overflow-hidden rounded-2xl border border-white/10 bg-[#17212b] text-slate-100 shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-white/[0.07] px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <CalendarClock className="h-4 w-4 text-sky-400" />
            <span>Отложить отправку</span>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Закрыть"
            className="rounded-full p-1 text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-white disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 p-4">
          <div className="rounded-xl border border-white/[0.06] bg-[#0e1621] px-3 py-2 text-xs text-slate-200">
            <div className="mb-0.5 text-[10px] font-medium uppercase tracking-wide text-slate-400">
              Сообщение
            </div>
            <div className="line-clamp-3 whitespace-pre-wrap break-words">{messagePreview}</div>
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={() => applyPreset(5)}
              className="rounded-xl border border-white/[0.08] bg-white/[0.03] px-2.5 py-1.5 text-xs text-slate-200 transition-colors hover:bg-white/[0.08]"
            >
              Через 5 минут
            </button>
            <button
              type="button"
              onClick={() => applyPreset(30)}
              className="rounded-xl border border-white/[0.08] bg-white/[0.03] px-2.5 py-1.5 text-xs text-slate-200 transition-colors hover:bg-white/[0.08]"
            >
              Через 30 минут
            </button>
            <button
              type="button"
              onClick={() => applyPreset(60)}
              className="rounded-xl border border-white/[0.08] bg-white/[0.03] px-2.5 py-1.5 text-xs text-slate-200 transition-colors hover:bg-white/[0.08]"
            >
              Через 1 час
            </button>
            <button
              type="button"
              onClick={() => applyPreset("tomorrow_9am")}
              className="rounded-xl border border-white/[0.08] bg-white/[0.03] px-2.5 py-1.5 text-xs text-slate-200 transition-colors hover:bg-white/[0.08]"
            >
              Завтра в 09:00
            </button>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-slate-300">
              Дата и время отправки
            </label>
            <input
              type="datetime-local"
              data-testid="schedule-datetime-input"
              min={new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16)}
              value={dateTimeValue}
              onChange={(e) => {
                setDateTimeValue(e.target.value);
                setLocalError(null);
              }}
              className="w-full rounded-xl border border-white/10 bg-[#0e1621] px-3 py-2 text-sm text-slate-100 focus:border-sky-500/60 focus:outline-none"
            />
          </div>

          {localError && (
            <div className="rounded-lg border border-red-500/30 bg-red-950/60 px-2.5 py-1.5 text-xs text-red-200">
              {localError}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="rounded-xl border border-white/10 px-3.5 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:bg-white/[0.06] disabled:opacity-40"
            >
              Отмена
            </button>
            <button
              type="submit"
              disabled={submitting}
              data-testid="schedule-confirm-btn"
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#3390ec] px-4 py-1.5 text-xs font-semibold text-white shadow-md shadow-sky-500/20 transition-colors hover:bg-[#2b7fd4] disabled:opacity-40"
            >
              {submitting ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Сохранение...
                </>
              ) : (
                <>
                  <Clock className="h-3.5 w-3.5" />
                  Запланировать
                </>
              )}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
