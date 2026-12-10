import { useEffect, useMemo, useRef, useState } from "react";
import { BookUser, Building2, Loader2, MailPlus, Plus, X } from "lucide-react";
import type { ExchangeContactDTO, PublicUser } from "@lsm/shared";
import { api } from "../api";
import { getAvatarGradient, getInitials } from "../lib/uiHelpers";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const SOURCE_LABELS: Record<ExchangeContactDTO["source"], { label: string; cls: string }> = {
  exchange_gal: {
    label: "GAL Exchange",
    cls: "border-cyan-500/35 bg-cyan-500/15 text-cyan-200",
  },
  exchange_contacts: {
    label: "Контакты Outlook",
    cls: "border-sky-500/35 bg-sky-500/15 text-sky-200",
  },
  exchange_recent: {
    label: "Недавние",
    cls: "border-white/15 bg-white/[0.06] text-slate-300",
  },
};

export interface ExchangeContactInputProps {
  token: string;
  exchangeConnected: boolean;
  users: PublicUser[];
  currentUserId: string;
  selectedParticipantIds: string[];
  selectedEmails: string[];
  onAddEmail: (email: string, contact?: ExchangeContactDTO) => void;
  onSelectRegisteredUser?: (userId: string) => void;
  placeholder?: string;
  buttonLabel?: string;
  dropdownDirection?: "up" | "down";
  inputTestId?: string;
  addButtonTestId?: string;
  className?: string;
}

export function ExchangeContactInput({
  token,
  exchangeConnected,
  users,
  currentUserId,
  selectedParticipantIds,
  selectedEmails,
  onAddEmail,
  onSelectRegisteredUser,
  placeholder = "Поиск по книге контактов Exchange или email...",
  buttonLabel = "Добавить",
  dropdownDirection = "down",
  inputTestId = "exchange-contact-input",
  addButtonTestId = "exchange-contact-add-btn",
  className = "",
}: ExchangeContactInputProps) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [contacts, setContacts] = useState<ExchangeContactDTO[]>([]);
  const [warning, setWarning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    function handleOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, []);

  useEffect(() => {
    if (!open || !exchangeConnected) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setLoading(true);
      try {
        const res = await api.searchExchangeContacts(token, query.trim(), 25);
        if (!cancelled) {
          setContacts(res.contacts);
          setWarning(res.warning);
        }
      } catch (err) {
        if (!cancelled) {
          setWarning(
            err instanceof Error ? err.message : "Не удалось загрузить адресную книгу Exchange",
          );
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }, query.trim().length >= 2 ? 200 : 60);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, exchangeConnected, token, query]);

  const selectedEmailSet = useMemo(
    () => new Set(selectedEmails.map((e) => e.toLowerCase())),
    [selectedEmails],
  );
  const selectedUserEmailSet = useMemo(() => {
    const set = new Set<string>();
    const pSet = new Set([...selectedParticipantIds, currentUserId]);
    for (const u of users) {
      if (pSet.has(u.id) && u.email) {
        set.add(u.email.toLowerCase());
      }
    }
    return set;
  }, [users, selectedParticipantIds, currentUserId]);

  const filteredContacts = useMemo(() => {
    return contacts.filter((c) => {
      const lower = c.email.toLowerCase();
      return !selectedEmailSet.has(lower) && !selectedUserEmailSet.has(lower);
    });
  }, [contacts, selectedEmailSet, selectedUserEmailSet]);

  useEffect(() => {
    setHighlightIdx(0);
  }, [filteredContacts.length, query]);

  function commitContact(contact: ExchangeContactDTO) {
    const emailLower = contact.email.trim().toLowerCase();
    const matchedUser = users.find((u) => u.email?.toLowerCase() === emailLower);
    if (matchedUser && matchedUser.id !== currentUserId && onSelectRegisteredUser) {
      onSelectRegisteredUser(matchedUser.id);
    } else if (!selectedEmailSet.has(emailLower)) {
      onAddEmail(emailLower, contact);
    }
    setQuery("");
    setError(null);
    setOpen(false);
  }

  function commitRawInput() {
    const cleaned = query.trim().toLowerCase();
    if (!cleaned) return;

    // If user typed a name matching the highlighted Exchange contact, pick that contact!
    if (!EMAIL_RE.test(cleaned) && open && filteredContacts[highlightIdx]) {
      commitContact(filteredContacts[highlightIdx]!);
      return;
    }

    if (!EMAIL_RE.test(cleaned)) {
      setError(
        exchangeConnected
          ? "Выберите контакт из адресной книги Exchange или введите корректный email"
          : "Введите корректный email (например, colleague@company.local)",
      );
      return;
    }

    setError(null);
    const matchedUser = users.find((u) => u.email?.toLowerCase() === cleaned);
    if (matchedUser && matchedUser.id !== currentUserId && onSelectRegisteredUser) {
      onSelectRegisteredUser(matchedUser.id);
    } else if (!selectedEmailSet.has(cleaned)) {
      const matchedExchange = contacts.find((c) => c.email.toLowerCase() === cleaned);
      onAddEmail(cleaned, matchedExchange);
    }
    setQuery("");
    setOpen(false);
  }

  const dropdownPositionClass =
    dropdownDirection === "up" ? "bottom-full mb-1.5" : "top-full mt-1.5";

  return (
    <div ref={containerRef} className={`relative ${className}`}>
      <div className="flex items-center gap-1.5">
        <div className="relative flex-1 min-w-0">
          {exchangeConnected ? (
            <BookUser className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-cyan-400" />
          ) : (
            <MailPlus className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-cyan-400" />
          )}
          <input
            type="text"
            data-testid={inputTestId}
            value={query}
            onFocus={() => setOpen(true)}
            onChange={(e) => {
              setQuery(e.target.value);
              if (error) setError(null);
              setOpen(true);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" && filteredContacts.length > 0) {
                e.preventDefault();
                setOpen(true);
                setHighlightIdx((i) => (i + 1) % filteredContacts.length);
              } else if (e.key === "ArrowUp" && filteredContacts.length > 0) {
                e.preventDefault();
                setHighlightIdx(
                  (i) => (i - 1 + filteredContacts.length) % filteredContacts.length,
                );
              } else if (e.key === "Enter") {
                e.preventDefault();
                commitRawInput();
              } else if (e.key === "Escape") {
                setOpen(false);
              }
            }}
            placeholder={placeholder}
            className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] py-1.5 pl-8 pr-7 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-500/60 focus:outline-none"
          />
          {loading && (
            <Loader2 className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 animate-spin text-cyan-400" />
          )}
        </div>
        <button
          type="button"
          data-testid={addButtonTestId}
          onClick={commitRawInput}
          className="shrink-0 rounded-xl border border-cyan-500/35 bg-cyan-500/15 px-2.5 py-1.5 text-xs font-medium text-cyan-200 hover:bg-cyan-500/25 transition"
        >
          {buttonLabel}
        </button>
      </div>

      {error && <div className="mt-1 text-[11px] text-rose-300">{error}</div>}

      {open && exchangeConnected && (
        <div
          data-testid="exchange-contacts-dropdown"
          className={`lsm-scroll absolute left-0 right-0 z-50 max-h-56 overflow-y-auto rounded-xl border border-cyan-500/25 bg-[#17212b] p-1.5 shadow-2xl ${dropdownPositionClass}`}
        >
          <div className="flex items-center justify-between px-2 py-1 text-[10px] text-slate-400">
            <span className="inline-flex items-center gap-1.5 font-medium text-cyan-200">
              <BookUser className="h-3 w-3 text-cyan-400" />
              Адресная книга Exchange / Outlook
            </span>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="text-slate-400 hover:text-white"
            >
              <X className="h-3 w-3" />
            </button>
          </div>

          {warning && (
            <div className="mx-1 mb-1 rounded-lg border border-amber-500/30 bg-amber-950/40 px-2 py-1 text-[10px] text-amber-200">
              {warning}
            </div>
          )}

          {loading && filteredContacts.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-4 text-[11px] text-slate-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-cyan-400" />
              <span>Поиск в адресной книге Exchange...</span>
            </div>
          ) : filteredContacts.length === 0 ? (
            <div className="px-2 py-3 text-center text-[11px] text-slate-500">
              {query.trim().length < 2
                ? "Введите имя, фамилию или email (от 2 символов) для поиска в GAL Exchange"
                : "Совпадений в адресной книге Exchange не найдено. Можно ввести полный email вручную."}
            </div>
          ) : (
            filteredContacts.map((c, idx) => {
              const srcMeta = SOURCE_LABELS[c.source];
              const metaSub = [c.jobTitle, c.department, c.company].filter(Boolean).join(" • ");
              const isRoom =
                c.mailboxType?.toLowerCase().includes("room") ||
                /переговорн|room|conf/i.test(`${c.displayName} ${c.email}`);
              return (
                <button
                  key={c.email}
                  type="button"
                  data-testid={`exchange-contact-option-${c.email}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    commitContact(c);
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition ${
                    idx === highlightIdx
                      ? "bg-cyan-500/20 text-white"
                      : "text-slate-200 hover:bg-white/[0.06]"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <div
                      className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-[10px] font-semibold text-white ${getAvatarGradient(c.displayName)}`}
                    >
                      {isRoom ? (
                        <Building2 className="h-3.5 w-3.5" />
                      ) : (
                        getInitials(c.displayName)
                      )}
                    </div>
                    <div className="min-w-0">
                      <div className="truncate font-medium text-slate-100">{c.displayName}</div>
                      <div className="truncate text-[10px] text-slate-400">
                        {c.email}
                        {metaSub ? ` — ${metaSub}` : ""}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span
                      className={`rounded-full border px-1.5 py-0 text-[9px] font-medium ${srcMeta.cls}`}
                    >
                      {srcMeta.label}
                    </span>
                    <Plus className="h-3.5 w-3.5 text-cyan-400" />
                  </div>
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
