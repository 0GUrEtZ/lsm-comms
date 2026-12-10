import { useState } from "react";
import { Check, ChevronDown, ChevronUp, Copy, Mail, Users } from "lucide-react";
import type { ExchangeEmailAddressDTO } from "@lsm/shared";

export interface RecipientsViewerProps {
  fromName: string | null;
  fromEmail: string | null;
  toRecipients: ExchangeEmailAddressDTO[];
  ccRecipients: ExchangeEmailAddressDTO[];
  bccRecipients: ExchangeEmailAddressDTO[];
  receivedAt: string;
  folderLabel?: string;
  onComposeTo?: (email: string) => void;
}

function formatRecipient(r: ExchangeEmailAddressDTO): string {
  if (r.name && r.email && r.name.toLowerCase() !== r.email.toLowerCase()) {
    return `${r.name} <${r.email}>`;
  }
  return r.email || r.name;
}

export function RecipientsViewer({
  fromName,
  fromEmail,
  toRecipients,
  ccRecipients,
  bccRecipients,
  receivedAt,
  folderLabel,
  onComposeTo,
}: RecipientsViewerProps) {
  const [expanded, setExpanded] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const totalRecipients = toRecipients.length + ccRecipients.length + bccRecipients.length;
  const previewNames = toRecipients
    .slice(0, 2)
    .map((r) => r.name || r.email)
    .join(", ");
  const extraCount = Math.max(0, totalRecipients - Math.min(2, toRecipients.length));

  async function copyText(text: string, key: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
    } catch {
      // ignore
    }
  }

  function renderRecipientRow(label: string, list: ExchangeEmailAddressDTO[], rowKey: string) {
    if (list.length === 0) return null;
    return (
      <div className="grid grid-cols-[90px_1fr] items-start gap-2 text-xs">
        <span className="pt-0.5 text-slate-400 font-medium">{label}</span>
        <div className="flex flex-wrap gap-1.5">
          {list.map((r, idx) => {
            const key = `${rowKey}-${idx}-${r.email}`;
            return (
              <div
                key={key}
                className="inline-flex items-center gap-1 rounded-lg border border-white/[0.08] bg-[#1b2733] px-2 py-0.5 text-[11px] text-slate-200"
              >
                <span className="font-medium text-white">
                  {r.name && r.name !== r.email ? r.name : r.email}
                </span>
                {r.name && r.email && r.name !== r.email && (
                  <span className="text-slate-400">&lt;{r.email}&gt;</span>
                )}
                {r.email && (
                  <button
                    type="button"
                    onClick={() => void copyText(r.email, key)}
                    title="Скопировать email"
                    className="ml-0.5 rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white transition"
                  >
                    {copiedKey === key ? (
                      <Check className="h-3 w-3 text-emerald-400" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                )}
                {r.email && onComposeTo && (
                  <button
                    type="button"
                    onClick={() => onComposeTo(r.email)}
                    title={`Написать ${r.email}`}
                    className="rounded p-0.5 text-slate-400 hover:bg-sky-500/20 hover:text-sky-300 transition"
                  >
                    <Mail className="h-3 w-3" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="mt-1">
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
        {toRecipients.length > 0 && (
          <span className="truncate max-w-[340px]">
            Кому: <span className="text-slate-300">{previewNames}</span>
            {extraCount > 0 && (
              <span className="ml-1 text-sky-400 font-medium">+ ещё {extraCount}</span>
            )}
          </span>
        )}
        {ccRecipients.length > 0 && !expanded && (
          <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-slate-300">
            CC: {ccRecipients.length}
          </span>
        )}
        {bccRecipients.length > 0 && !expanded && (
          <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-slate-300">
            BCC: {bccRecipients.length}
          </span>
        )}

        <button
          type="button"
          data-testid="mail-recipients-toggle-btn"
          onClick={() => setExpanded((e) => !e)}
          className="inline-flex items-center gap-1 rounded-md border border-white/[0.08] bg-[#242f3d]/80 px-2 py-0.5 text-[11px] font-medium text-sky-300 hover:bg-[#2c394a] transition"
        >
          <Users className="h-3 w-3" />
          <span>Адресаты ({totalRecipients})</span>
          {expanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
        </button>
      </div>

      {expanded && (
        <div
          data-testid="mail-recipients-details"
          className="mt-2.5 rounded-xl border border-white/[0.08] bg-[#0e1621]/90 p-3.5 space-y-2.5"
        >
          <div className="flex items-center justify-between border-b border-white/[0.06] pb-2">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
              Сведения о письме и адресатах
            </span>
            {totalRecipients > 0 && (
              <button
                type="button"
                data-testid="mail-copy-all-recipients-btn"
                onClick={() => {
                  const all = [...toRecipients, ...ccRecipients, ...bccRecipients]
                    .map((r) => formatRecipient(r))
                    .join(", ");
                  void copyText(all, "all-recipients");
                }}
                className="inline-flex items-center gap-1 rounded-md bg-white/[0.06] px-2 py-0.5 text-[11px] text-slate-300 hover:bg-white/[0.12] transition"
              >
                {copiedKey === "all-recipients" ? (
                  <>
                    <Check className="h-3 w-3 text-emerald-400" />
                    Скопировано
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" />
                    Копировать всех
                  </>
                )}
              </button>
            )}
          </div>

          <div className="grid grid-cols-[90px_1fr] items-start gap-2 text-xs">
            <span className="pt-0.5 text-slate-400 font-medium">От кого</span>
            <div className="flex flex-wrap items-center gap-1.5">
              <div className="inline-flex items-center gap-1 rounded-lg border border-white/[0.08] bg-[#1b2733] px-2 py-0.5 text-[11px] text-slate-200">
                <span className="font-medium text-white">
                  {fromName || fromEmail || "Неизвестно"}
                </span>
                {fromEmail && fromName && fromName !== fromEmail && (
                  <span className="text-slate-400">&lt;{fromEmail}&gt;</span>
                )}
                {fromEmail && (
                  <button
                    type="button"
                    onClick={() => void copyText(fromEmail, "from")}
                    title="Скопировать email"
                    className="ml-0.5 rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white transition"
                  >
                    {copiedKey === "from" ? (
                      <Check className="h-3 w-3 text-emerald-400" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                )}
              </div>
            </div>
          </div>

          {renderRecipientRow("Кому", toRecipients, "to")}
          {renderRecipientRow("Копия (CC)", ccRecipients, "cc")}
          {renderRecipientRow("Скрытая (BCC)", bccRecipients, "bcc")}

          <div className="grid grid-cols-[90px_1fr] items-center gap-2 text-xs pt-1 border-t border-white/[0.05]">
            <span className="text-slate-400 font-medium">Дата</span>
            <span className="text-slate-300">
              {new Date(receivedAt).toLocaleString("ru-RU", {
                day: "2-digit",
                month: "long",
                year: "numeric",
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
              })}
              {folderLabel && (
                <span className="ml-2 rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-slate-400">
                  Папка: {folderLabel}
                </span>
              )}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
