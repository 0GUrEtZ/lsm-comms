import { useEffect, useRef, useState } from "react";
import { Loader2, SlidersHorizontal, X } from "lucide-react";
import type { ExchangeMailSettingsDTO } from "@lsm/shared";
import { useModalA11y } from "../../lib/useModalA11y";

export interface MailSettingsModalProps {
  open: boolean;
  settings: ExchangeMailSettingsDTO;
  saving?: boolean;
  onClose: () => void;
  onSave: (next: ExchangeMailSettingsDTO) => Promise<void>;
}

export function MailSettingsModal({
  open,
  settings,
  saving = false,
  onClose,
  onSave,
}: MailSettingsModalProps) {
  const [draft, setDraft] = useState<ExchangeMailSettingsDTO>(settings);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useModalA11y({ open, onClose, containerRef: dialogRef });

  useEffect(() => {
    if (open) {
      setDraft(settings);
      setError(null);
    }
  }, [open, settings]);

  if (!open) return null;

  async function handleSave() {
    setError(null);
    try {
      await onSave(draft);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось сохранить настройки почты");
    }
  }

  return (
    <div
      data-testid="mail-settings-modal"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-[2px]"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Настройки почты и ответов"
        onClick={(e) => e.stopPropagation()}
        className="animate-lsm-pop flex max-h-[88vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-[#17212b] shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-white/[0.06] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-sky-500/15 text-sky-400">
              <SlidersHorizontal className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-white">Настройки почты и ответов</h2>
              <p className="text-[11px] text-slate-400">
                Поведение ответов, группировка цепочек, подпись и отображение писем
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="lsm-scroll flex-1 overflow-y-auto px-5 py-4 space-y-5 text-xs">
          {error && (
            <div className="rounded-xl border border-rose-500/40 bg-rose-950/60 px-3 py-2 text-rose-200">
              {error}
            </div>
          )}

          {/* Reply behavior */}
          <div className="space-y-2.5">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
              Возможности ответа
            </div>

            <div className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-[#0e1621]/60 p-3">
              <div>
                <div className="font-medium text-slate-100">Кнопка ответа по умолчанию</div>
                <div className="text-[11px] text-slate-400">
                  Какое действие выполняется при нажатии основной кнопки ответа
                </div>
              </div>
              <select
                data-testid="mail-setting-default-reply"
                value={draft.defaultReplyAction}
                onChange={(e) =>
                  setDraft((d) => ({
                    ...d,
                    defaultReplyAction: e.target.value as "reply" | "reply_all",
                  }))
                }
                className="rounded-lg border border-white/10 bg-[#242f3d] px-2.5 py-1.5 text-xs text-white focus:border-sky-500/60 focus:outline-none"
              >
                <option value="reply">Ответить</option>
                <option value="reply_all">Ответить всем</option>
              </select>
            </div>

            <div className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-[#0e1621]/60 p-3">
              <div>
                <div className="font-medium text-slate-100">Формат отправки по умолчанию</div>
                <div className="text-[11px] text-slate-400">
                  HTML с форматированием или обычный текст
                </div>
              </div>
              <select
                data-testid="mail-setting-compose-format"
                value={draft.defaultComposeFormat}
                onChange={(e) =>
                  setDraft((d) => ({
                    ...d,
                    defaultComposeFormat: e.target.value as "html" | "text",
                  }))
                }
                className="rounded-lg border border-white/10 bg-[#242f3d] px-2.5 py-1.5 text-xs text-white focus:border-sky-500/60 focus:outline-none"
              >
                <option value="html">HTML (форматированный)</option>
                <option value="text">Обычный текст</option>
              </select>
            </div>

            <label className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-[#0e1621]/60 p-3 cursor-pointer">
              <div>
                <div className="font-medium text-slate-100">Включать цитату при ответе</div>
                <div className="text-[11px] text-slate-400">
                  Автоматически подставлять текст исходного письма в ответ
                </div>
              </div>
              <input
                type="checkbox"
                data-testid="mail-setting-include-quote"
                checked={draft.includeQuoteOnReply}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, includeQuoteOnReply: e.target.checked }))
                }
                className="h-4 w-4 rounded accent-[#3390ec]"
              />
            </label>
          </div>

          {/* Conversation & Reader */}
          <div className="space-y-2.5">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
              Переписки и отображение писем
            </div>

            <label className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-[#0e1621]/60 p-3 cursor-pointer">
              <div>
                <div className="font-medium text-slate-100">Группировать письма по перепискам</div>
                <div className="text-[11px] text-slate-400">
                  Объединять ответы и исходные письма в единую цепочку
                </div>
              </div>
              <input
                type="checkbox"
                data-testid="mail-setting-group-conversations"
                checked={draft.groupByConversation}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, groupByConversation: e.target.checked }))
                }
                className="h-4 w-4 rounded accent-[#3390ec]"
              />
            </label>

            <div className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-[#0e1621]/60 p-3">
              <div>
                <div className="font-medium text-slate-100">Тема области чтения HTML</div>
                <div className="text-[11px] text-slate-400">
                  Светлый лист сохраняет оригинальную верстку писем Outlook
                </div>
              </div>
              <select
                data-testid="mail-setting-reader-theme"
                value={draft.readerTheme}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, readerTheme: e.target.value as "light" | "dark" }))
                }
                className="rounded-lg border border-white/10 bg-[#242f3d] px-2.5 py-1.5 text-xs text-white focus:border-sky-500/60 focus:outline-none"
              >
                <option value="light">Светлый лист</option>
                <option value="dark">Тёмная тема</option>
              </select>
            </div>

            <label className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-[#0e1621]/60 p-3 cursor-pointer">
              <div>
                <div className="font-medium text-slate-100">Сворачивать цитируемый текст</div>
                <div className="text-[11px] text-slate-400">
                  Скрывать длинные цитаты под кнопкой «•••» при чтении
                </div>
              </div>
              <input
                type="checkbox"
                checked={draft.collapseQuotedText}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, collapseQuotedText: e.target.checked }))
                }
                className="h-4 w-4 rounded accent-[#3390ec]"
              />
            </label>

            <label className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-[#0e1621]/60 p-3 cursor-pointer">
              <div>
                <div className="font-medium text-slate-100">Автоматически загружать внешние изображения</div>
                <div className="text-[11px] text-slate-400">
                  Если выключено, картинки загружаются только по кнопке «Показать»
                </div>
              </div>
              <input
                type="checkbox"
                checked={draft.autoLoadExternalImages}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, autoLoadExternalImages: e.target.checked }))
                }
                className="h-4 w-4 rounded accent-[#3390ec]"
              />
            </label>

            <label className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-[#0e1621]/60 p-3 cursor-pointer">
              <div>
                <div className="font-medium text-slate-100">Отмечать прочитанным при открытии</div>
                <div className="text-[11px] text-slate-400">
                  Снимать статус «непрочитано» при выборе письма
                </div>
              </div>
              <input
                type="checkbox"
                checked={draft.markReadOnOpen}
                onChange={(e) => setDraft((d) => ({ ...d, markReadOnOpen: e.target.checked }))}
                className="h-4 w-4 rounded accent-[#3390ec]"
              />
            </label>
          </div>

          {/* Signature */}
          <div className="space-y-2.5">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
              Подпись в письмах
            </div>

            <label className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-[#0e1621]/60 p-3 cursor-pointer">
              <div>
                <div className="font-medium text-slate-100">Добавлять подпись автоматически</div>
                <div className="text-[11px] text-slate-400">
                  Подставляется в новые письма, ответы и пересылки
                </div>
              </div>
              <input
                type="checkbox"
                data-testid="mail-setting-signature-enabled"
                checked={draft.signatureEnabled}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, signatureEnabled: e.target.checked }))
                }
                className="h-4 w-4 rounded accent-[#3390ec]"
              />
            </label>

            {draft.signatureEnabled && (
              <textarea
                rows={4}
                data-testid="mail-setting-signature-text"
                value={draft.signatureText}
                onChange={(e) => setDraft((d) => ({ ...d, signatureText: e.target.value }))}
                placeholder={"С уважением,\nИмя Фамилия\nОтдел / Должность"}
                className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] p-3 text-xs text-slate-100 placeholder-slate-500 focus:border-sky-500/60 focus:outline-none"
              />
            )}
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-white/[0.06] bg-[#141d26] px-5 py-3.5">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="rounded-xl border border-white/10 bg-[#242f3d] px-4 py-2 text-xs font-medium text-slate-200 hover:bg-[#2c394a]"
          >
            Отмена
          </button>
          <button
            type="button"
            data-testid="mail-settings-save-btn"
            disabled={saving}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#3390ec] px-4 py-2 text-xs font-semibold text-white hover:bg-[#2b82da] disabled:opacity-50"
          >
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Сохранить настройки
          </button>
        </div>
      </div>
    </div>
  );
}
