import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Search, Tag, UserPlus, Users, X } from "lucide-react";
import type { ExchangeEmailAddressDTO, PublicUser } from "@lsm/shared";
import { getAvatarGradient, getInitials, getTagBadgeClass } from "../../lib/uiHelpers";
import { useModalA11y } from "../../lib/useModalA11y";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface RecipientPickerInputProps {
  label: string;
  emails: string[];
  onChange: (emails: string[]) => void;
  contacts: PublicUser[];
  recentContacts?: ExchangeEmailAddressDTO[];
  placeholder?: string;
  testId?: string;
  pickerBtnTestId?: string;
  onOpenContactModal?: () => void;
}

export function RecipientPickerInput({
  label,
  emails,
  onChange,
  contacts,
  recentContacts = [],
  placeholder = "Введите имя, email или выберите из контактов...",
  testId,
  pickerBtnTestId,
  onOpenContactModal,
}: RecipientPickerInputProps) {
  const [inputVal, setInputVal] = useState("");
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const contactByEmail = useMemo(() => {
    const map = new Map<string, { name: string; email: string; tags?: string[] }>();
    for (const c of contacts) {
      if (c.email) {
        map.set(c.email.toLowerCase(), { name: c.displayName, email: c.email, tags: c.tags });
      }
    }
    for (const rc of recentContacts) {
      if (rc.email && !map.has(rc.email.toLowerCase())) {
        map.set(rc.email.toLowerCase(), { name: rc.name || rc.email, email: rc.email });
      }
    }
    return map;
  }, [contacts, recentContacts]);

  const suggestions = useMemo(() => {
    const q = inputVal.trim().toLowerCase();
    const selectedSet = new Set(emails.map((e) => e.toLowerCase()));
    const pool = Array.from(contactByEmail.values()).filter(
      (item) => !selectedSet.has(item.email.toLowerCase()),
    );
    if (!q) return pool.slice(0, 8);
    return pool
      .filter((item) => {
        if (item.email.toLowerCase().includes(q)) return true;
        if (item.name.toLowerCase().includes(q)) return true;
        if (item.tags?.some((t) => t.toLowerCase().includes(q.replace(/^#/, "")))) return true;
        return false;
      })
      .slice(0, 10);
  }, [contactByEmail, emails, inputVal]);

  useEffect(() => {
    setHighlightIdx(0);
  }, [suggestions.length, inputVal]);

  useEffect(() => {
    function handleOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    }
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, []);

  function addEmail(raw: string) {
    const cleaned = raw.trim().replace(/^<|>$/g, "");
    if (!cleaned) return;
    if (!emails.some((e) => e.toLowerCase() === cleaned.toLowerCase())) {
      onChange([...emails, cleaned]);
    }
    setInputVal("");
  }

  function addMultiple(raw: string) {
    const tokens = raw
      .split(/[,\s;]+/)
      .map((t) => t.trim().replace(/^<|>$/g, ""))
      .filter(Boolean);
    if (tokens.length === 0) return;
    const next = [...emails];
    for (const t of tokens) {
      if (!next.some((e) => e.toLowerCase() === t.toLowerCase())) {
        next.push(t);
      }
    }
    onChange(next);
    setInputVal("");
  }

  function removeEmail(email: string) {
    onChange(emails.filter((e) => e.toLowerCase() !== email.toLowerCase()));
  }

  return (
    <div ref={containerRef} className="relative">
      <div className="mb-1 flex items-center justify-between gap-2">
        <label className="text-xs text-slate-400">{label}</label>
        {onOpenContactModal && (
          <button
            type="button"
            data-testid={pickerBtnTestId}
            onClick={onOpenContactModal}
            className="inline-flex items-center gap-1 rounded-md border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[11px] font-medium text-sky-300 hover:bg-sky-500/20 transition"
          >
            <UserPlus className="h-3 w-3" />
            Из контактов
          </button>
        )}
      </div>

      <div
        onClick={() => inputRef.current?.focus()}
        className="flex min-h-[40px] flex-wrap items-center gap-1.5 rounded-xl border border-white/[0.08] bg-[#17212b] px-2.5 py-1.5 focus-within:border-sky-500/60 transition cursor-text"
      >
        {emails.map((email) => {
          const info = contactByEmail.get(email.toLowerCase());
          const isValid = EMAIL_RE.test(email);
          return (
            <span
              key={email}
              data-testid={`recipient-chip-${email}`}
              className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-xs ${
                isValid
                  ? "border-sky-500/35 bg-sky-500/15 text-sky-100"
                  : "border-rose-500/45 bg-rose-500/15 text-rose-200"
              }`}
            >
              <span className="max-w-[200px] truncate font-medium">
                {info && info.name !== info.email ? `${info.name} (${info.email})` : email}
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  removeEmail(email);
                }}
                aria-label={`Удалить ${email}`}
                className="rounded-full p-0.5 text-slate-300 hover:bg-black/25 hover:text-white transition"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          );
        })}

        <input
          ref={inputRef}
          type="text"
          data-testid={testId}
          value={inputVal}
          onFocus={() => setDropdownOpen(true)}
          onChange={(e) => {
            const v = e.target.value;
            if (/[;,]\s*$/.test(v)) {
              addMultiple(v);
            } else {
              setInputVal(v);
              setDropdownOpen(true);
            }
          }}
          onBlur={() => {
            if (inputVal.trim() && EMAIL_RE.test(inputVal.trim())) {
              addEmail(inputVal);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" && suggestions.length > 0) {
              e.preventDefault();
              setDropdownOpen(true);
              setHighlightIdx((i) => (i + 1) % suggestions.length);
            } else if (e.key === "ArrowUp" && suggestions.length > 0) {
              e.preventDefault();
              setHighlightIdx((i) => (i - 1 + suggestions.length) % suggestions.length);
            } else if (e.key === "Enter" || e.key === "Tab") {
              if (dropdownOpen && suggestions[highlightIdx] && inputVal.trim()) {
                e.preventDefault();
                addEmail(suggestions[highlightIdx]!.email);
              } else if (inputVal.trim()) {
                e.preventDefault();
                addMultiple(inputVal);
              }
            } else if (e.key === "Backspace" && !inputVal && emails.length > 0) {
              removeEmail(emails[emails.length - 1]!);
            } else if (e.key === "Escape") {
              setDropdownOpen(false);
            }
          }}
          placeholder={emails.length === 0 ? placeholder : "Добавить ещё..."}
          className="min-w-[160px] flex-1 bg-transparent py-0.5 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none"
        />
      </div>

      {/* Autocomplete dropdown */}
      {dropdownOpen && suggestions.length > 0 && (
        <div
          data-testid="recipient-suggestions-dropdown"
          className="lsm-scroll absolute left-0 right-0 z-30 mt-1 max-h-56 overflow-y-auto rounded-xl border border-white/[0.1] bg-[#1a2634] p-1 shadow-2xl"
        >
          {suggestions.map((item, idx) => (
            <button
              key={item.email}
              type="button"
              onMouseDown={(e) => {
                e.preventDefault();
                addEmail(item.email);
                setDropdownOpen(false);
              }}
              className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                idx === highlightIdx
                  ? "bg-[#2b5278] text-white"
                  : "text-slate-200 hover:bg-white/[0.06]"
              }`}
            >
              <div
                className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-[10px] font-semibold text-white ${getAvatarGradient(item.name)}`}
              >
                {getInitials(item.name)}
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">{item.name}</div>
                <div className="truncate text-[11px] text-slate-400">{item.email}</div>
              </div>
              {item.tags && item.tags.length > 0 && (
                <div className="hidden sm:flex items-center gap-1">
                  {item.tags.slice(0, 2).map((t) => (
                    <span
                      key={t}
                      className={`rounded-full border px-1.5 py-0.2 text-[10px] ${getTagBadgeClass(t)}`}
                    >
                      #{t}
                    </span>
                  ))}
                </div>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export interface ContactPickerModalProps {
  open: boolean;
  targetField: "to" | "cc" | "bcc";
  contacts: PublicUser[];
  alreadySelected: string[];
  alreadySelectedByTarget?: { to: string[]; cc: string[]; bcc: string[] };
  onClose: () => void;
  onConfirm: (targetField: "to" | "cc" | "bcc", emails: string[]) => void;
}

export function ContactPickerModal({
  open,
  targetField,
  contacts,
  alreadySelected,
  alreadySelectedByTarget,
  onClose,
  onConfirm,
}: ContactPickerModalProps) {
  const [search, setSearch] = useState("");
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [activeTarget, setActiveTarget] = useState<"to" | "cc" | "bcc">(targetField);
  const dialogRef = useRef<HTMLDivElement>(null);

  useModalA11y({ open, onClose, containerRef: dialogRef });

  useEffect(() => {
    if (open) {
      setActiveTarget(targetField);
      setPicked(new Set());
      setSearch("");
      setSelectedTag(null);
    }
  }, [open, targetField]);

  const contactsWithEmail = useMemo(
    () => contacts.filter((c): c is PublicUser & { email: string } => Boolean(c.email)),
    [contacts],
  );

  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const c of contactsWithEmail) {
      for (const t of c.tags) set.add(t);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, "ru"));
  }, [contactsWithEmail]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return contactsWithEmail.filter((c) => {
      if (selectedTag && !c.tags.includes(selectedTag)) return false;
      if (!q) return true;
      return (
        c.displayName.toLowerCase().includes(q) ||
        c.email.toLowerCase().includes(q) ||
        c.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [contactsWithEmail, search, selectedTag]);

  if (!open) return null;

  const activeAlreadyList = alreadySelectedByTarget
    ? alreadySelectedByTarget[activeTarget]
    : alreadySelected;
  const alreadySet = new Set(activeAlreadyList.map((e) => e.toLowerCase()));

  function toggleEmail(email: string) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(email)) next.delete(email);
      else next.add(email);
      return next;
    });
  }

  function selectAllFiltered() {
    setPicked((prev) => {
      const next = new Set(prev);
      for (const c of filtered) {
        next.add(c.email);
      }
      return next;
    });
  }

  return (
    <div
      data-testid="mail-contact-picker-modal"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-[2px]"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Выбрать получателей из контактов"
        onClick={(e) => e.stopPropagation()}
        className="animate-lsm-pop flex max-h-[82vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-[#17212b] shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-white/[0.06] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-sky-400" />
            <h3 className="text-sm font-semibold text-white">Выбрать получателей из контактов</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="border-b border-white/[0.06] px-5 py-3 space-y-2.5">
          <div className="flex items-center gap-2">
            <span className="text-xs text-slate-400">Добавить в:</span>
            <div className="inline-flex rounded-lg bg-[#0e1621] p-0.5 text-xs">
              {(
                [
                  ["to", "Кому"],
                  ["cc", "Копия (CC)"],
                  ["bcc", "Скрытая (BCC)"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setActiveTarget(key)}
                  className={`rounded-md px-2.5 py-1 font-medium transition ${
                    activeTarget === key
                      ? "bg-[#2b5278] text-white"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              data-testid="contact-picker-search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Поиск по имени, email или тегу..."
              className="w-full rounded-xl border border-white/[0.08] bg-[#242f3d] py-1.5 pl-8 pr-3 text-xs text-slate-100 placeholder-slate-400 focus:border-sky-500/60 focus:outline-none"
            />
          </div>

          {allTags.length > 0 && (
            <div className="lsm-scroll flex items-center gap-1.5 overflow-x-auto pb-0.5">
              <button
                type="button"
                onClick={() => setSelectedTag(null)}
                className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition ${
                  selectedTag === null
                    ? "bg-[#3390ec] text-white"
                    : "border border-white/10 bg-[#242f3d] text-slate-300 hover:text-white"
                }`}
              >
                Все
              </button>
              {allTags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  onClick={() => setSelectedTag((cur) => (cur === tag ? null : tag))}
                  className={`shrink-0 inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition ${
                    selectedTag === tag
                      ? "bg-[#3390ec] text-white"
                      : "border border-white/10 bg-[#242f3d] text-slate-300 hover:text-white"
                  }`}
                >
                  <Tag className="h-2.5 w-2.5" />
                  {tag}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="lsm-scroll flex-1 overflow-y-auto p-3 space-y-1">
          {filtered.length > 1 && (
            <div className="flex justify-end px-1 pb-1">
              <button
                type="button"
                data-testid="contact-picker-select-all"
                onClick={selectAllFiltered}
                className="text-[11px] font-medium text-sky-400 hover:text-sky-300 transition"
              >
                Выбрать всех показанных ({filtered.length})
              </button>
            </div>
          )}

          {filtered.length === 0 ? (
            <div className="py-10 text-center text-xs text-slate-400">
              Контакты с email не найдены.
            </div>
          ) : (
            filtered.map((c) => {
              const isPicked = picked.has(c.email);
              const isAlready = alreadySet.has(c.email.toLowerCase());
              return (
                <button
                  key={c.id}
                  type="button"
                  data-testid={`contact-picker-row-${c.email}`}
                  onClick={() => toggleEmail(c.email)}
                  className={`flex w-full items-center gap-3 rounded-xl border px-3 py-2 text-left transition ${
                    isPicked
                      ? "border-sky-500/50 bg-[#2b5278]/45 text-white"
                      : "border-white/[0.04] bg-[#0e1621]/50 text-slate-200 hover:bg-[#1e2c3a]"
                  }`}
                >
                  <div
                    className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                      isPicked
                        ? "border-sky-400 bg-sky-500 text-white"
                        : "border-slate-500 bg-transparent"
                    }`}
                  >
                    {isPicked && <Check className="h-3 w-3" />}
                  </div>
                  <div
                    className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-[11px] font-semibold text-white ${getAvatarGradient(c.displayName)}`}
                  >
                    {getInitials(c.displayName)}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-xs font-medium text-white">
                        {c.displayName}
                      </span>
                      {isAlready && (
                        <span className="rounded bg-white/10 px-1.5 py-0.2 text-[10px] text-slate-300">
                          уже добавлен
                        </span>
                      )}
                    </div>
                    <div className="truncate text-[11px] text-slate-400">{c.email}</div>
                  </div>
                  {c.tags.length > 0 && (
                    <div className="hidden sm:flex flex-wrap justify-end gap-1 max-w-[140px]">
                      {c.tags.slice(0, 2).map((t) => (
                        <span
                          key={t}
                          className={`rounded-full border px-1.5 py-0.2 text-[10px] ${getTagBadgeClass(t)}`}
                        >
                          #{t}
                        </span>
                      ))}
                    </div>
                  )}
                </button>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between border-t border-white/[0.06] bg-[#141d26] px-5 py-3">
          <span className="text-xs text-slate-400">Выбрано: {picked.size}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-white/10 bg-[#242f3d] px-3.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-[#2c394a]"
            >
              Отмена
            </button>
            <button
              type="button"
              data-testid="contact-picker-confirm-btn"
              disabled={picked.size === 0}
              onClick={() => {
                onConfirm(activeTarget, Array.from(picked));
                onClose();
              }}
              className="rounded-xl bg-[#3390ec] px-4 py-1.5 text-xs font-semibold text-white hover:bg-[#2b82da] disabled:opacity-50 transition"
            >
              Добавить ({picked.size})
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
