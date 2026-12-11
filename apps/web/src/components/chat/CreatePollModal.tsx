import { useEffect, useState, type FormEvent } from "react";
import { BarChart2, Loader2, Plus, Trash2, X } from "lucide-react";

export interface CreatePollModalProps {
  open: boolean;
  onClose: () => void;
  onCreatePoll: (body: {
    question: string;
    options: string[];
    allowMultiple: boolean;
    isAnonymous: boolean;
  }) => Promise<void>;
}

export function CreatePollModal({ open, onClose, onCreatePoll }: CreatePollModalProps) {
  const [question, setQuestion] = useState("");
  const [options, setOptions] = useState<string[]>(["", ""]);
  const [allowMultiple, setAllowMultiple] = useState(false);
  const [isAnonymous, setIsAnonymous] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setQuestion("");
      setOptions(["", ""]);
      setAllowMultiple(false);
      setIsAnonymous(false);
      setSubmitting(false);
      setError(null);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, submitting, onClose]);

  if (!open) return null;

  const cleanedOptions = options.map((o) => o.trim()).filter(Boolean);
  const canSubmit = question.trim().length > 0 && cleanedOptions.length >= 2 && !submitting;

  function handleAddOption() {
    if (options.length >= 10) return;
    setOptions((prev) => [...prev, ""]);
  }

  function handleRemoveOption(index: number) {
    if (options.length <= 2) return;
    setOptions((prev) => prev.filter((_, i) => i !== index));
  }

  function handleOptionChange(index: number, value: string) {
    setOptions((prev) => prev.map((opt, i) => (i === index ? value : opt)));
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      await onCreatePoll({
        question: question.trim(),
        options: cleanedOptions,
        allowMultiple,
        isAnonymous,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось создать опрос");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      data-testid="create-poll-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Создать опрос"
      onClick={() => {
        if (!submitting) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[86vh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#17212b] text-slate-100 shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-white/[0.07] px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <BarChart2 className="h-4 w-4 text-sky-400" />
            <span>Новый опрос</span>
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

        <div className="lsm-scroll flex-1 space-y-4 overflow-y-auto p-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">Вопрос</label>
            <input
              type="text"
              required
              maxLength={300}
              autoFocus
              data-testid="poll-question-input"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="Например: Когда проводим ретро?"
              className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
            />
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-xs font-medium text-slate-300">
                Варианты ответа ({options.length}/10)
              </label>
            </div>

            {options.map((opt, idx) => (
              <div key={idx} className="flex items-center gap-2">
                <input
                  type="text"
                  maxLength={140}
                  data-testid={`poll-option-input-${idx}`}
                  value={opt}
                  onChange={(e) => handleOptionChange(idx, e.target.value)}
                  placeholder={`Вариант ${idx + 1}`}
                  className="flex-1 rounded-xl border border-white/[0.08] bg-[#0e1621] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
                />
                {options.length > 2 && (
                  <button
                    type="button"
                    onClick={() => handleRemoveOption(idx)}
                    title="Удалить вариант"
                    className="rounded-lg p-1.5 text-slate-400 transition hover:bg-red-500/20 hover:text-red-300"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            ))}

            {options.length < 10 && (
              <button
                type="button"
                data-testid="poll-add-option-btn"
                onClick={handleAddOption}
                className="inline-flex items-center gap-1.5 rounded-xl border border-dashed border-white/15 px-3 py-1.5 text-xs font-medium text-sky-300 transition hover:border-sky-400/50 hover:bg-sky-500/10"
              >
                <Plus className="h-3.5 w-3.5" />
                Добавить вариант
              </button>
            )}
          </div>

          <div className="space-y-2 rounded-xl border border-white/[0.06] bg-[#0e1621]/70 p-3">
            <label className="flex cursor-pointer items-center gap-2.5 text-xs text-slate-200">
              <input
                type="checkbox"
                data-testid="poll-allow-multiple-checkbox"
                checked={allowMultiple}
                onChange={(e) => setAllowMultiple(e.target.checked)}
                className="rounded border-slate-600 bg-[#17212b] text-sky-500 focus:ring-sky-500"
              />
              <span>Выбор нескольких вариантов</span>
            </label>

            <label className="flex cursor-pointer items-center gap-2.5 text-xs text-slate-200">
              <input
                type="checkbox"
                data-testid="poll-anonymous-checkbox"
                checked={isAnonymous}
                onChange={(e) => setIsAnonymous(e.target.checked)}
                className="rounded border-slate-600 bg-[#17212b] text-sky-500 focus:ring-sky-500"
              />
              <span>Анонимное голосование</span>
            </label>
          </div>

          {error && (
            <div className="rounded-xl border border-red-500/30 bg-red-950/60 px-3 py-2 text-xs text-red-200">
              {error}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="rounded-xl border border-white/10 px-3.5 py-1.5 text-xs font-medium text-slate-300 transition hover:bg-white/[0.06] disabled:opacity-40"
            >
              Отмена
            </button>
            <button
              type="submit"
              data-testid="poll-submit-btn"
              disabled={!canSubmit}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#3390ec] px-4 py-1.5 text-xs font-semibold text-white shadow-md shadow-sky-500/20 transition hover:bg-[#2b7fd4] disabled:opacity-40"
            >
              {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Создать опрос
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
