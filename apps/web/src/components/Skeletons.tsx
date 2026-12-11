import type { ReactNode } from "react";

interface SkeletonProps {
  className?: string;
}

function SkeletonBlock({ className = "" }: SkeletonProps) {
  return <div aria-hidden="true" className={`animate-lsm-shimmer rounded-md ${className}`} />;
}

function SkeletonRegion({
  label,
  testId,
  className = "",
  children,
}: {
  label: string;
  testId: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={label}
      data-testid={testId}
      className={className}
    >
      <span className="sr-only">{label}</span>
      {children}
    </div>
  );
}

const CHAT_BUBBLE_PRESETS: Array<{
  outgoing: boolean;
  hasSender?: boolean;
  lines: string[];
}> = [
  { outgoing: false, hasSender: true, lines: ["w-44", "w-56"] },
  { outgoing: false, lines: ["w-36"] },
  { outgoing: true, lines: ["w-52", "w-32"] },
  { outgoing: false, hasSender: true, lines: ["w-64", "w-48", "w-28"] },
  { outgoing: true, lines: ["w-40"] },
  { outgoing: true, lines: ["w-56", "w-44"] },
  { outgoing: false, hasSender: true, lines: ["w-48"] },
];

export interface ChatMessagesSkeletonProps {
  count?: number;
  className?: string;
}

export function ChatMessagesSkeleton({
  count = CHAT_BUBBLE_PRESETS.length,
  className = "",
}: ChatMessagesSkeletonProps) {
  const items = Array.from({ length: Math.max(1, count) }, (_, i) => {
    const preset = CHAT_BUBBLE_PRESETS[i % CHAT_BUBBLE_PRESETS.length]!;
    return { ...preset, key: i };
  });

  return (
    <SkeletonRegion
      label="Загрузка сообщений..."
      testId="chat-messages-skeleton"
      className={`flex flex-col gap-3 px-4 py-4 ${className}`}
    >
      <div className="mx-auto my-1">
        <SkeletonBlock className="h-5 w-24 rounded-full" />
      </div>

      {items.map((item) => (
        <div
          key={item.key}
          className={`flex items-end gap-2 ${item.outgoing ? "justify-end" : "justify-start"}`}
        >
          {!item.outgoing && (
            <SkeletonBlock
              className={`h-7 w-7 shrink-0 rounded-full ${item.hasSender ? "opacity-100" : "opacity-0"}`}
            />
          )}
          <div
            className={`max-w-[72%] space-y-2 rounded-2xl border px-3.5 py-2.5 ${
              item.outgoing
                ? "rounded-br-xs border-[#3390ec]/20 bg-[#2b5278]/35"
                : "rounded-bl-xs border-white/[0.06] bg-[#182533]/80"
            }`}
          >
            {!item.outgoing && item.hasSender && <SkeletonBlock className="h-2.5 w-24 rounded" />}
            {item.lines.map((widthClass, lineIdx) => (
              <SkeletonBlock key={lineIdx} className={`h-3 rounded ${widthClass} max-w-full`} />
            ))}
            <div className="flex justify-end pt-0.5">
              <SkeletonBlock className="h-2 w-10 rounded" />
            </div>
          </div>
        </div>
      ))}
    </SkeletonRegion>
  );
}

export interface SidebarListSkeletonProps {
  count?: number;
  className?: string;
}

const SIDEBAR_TITLE_WIDTHS = ["w-28", "w-36", "w-24", "w-32", "w-40", "w-28"];
const SIDEBAR_PREVIEW_WIDTHS = ["w-44", "w-36", "w-48", "w-32", "w-40", "w-36"];

export function SidebarListSkeleton({
  count = 8,
  className = "",
}: SidebarListSkeletonProps) {
  return (
    <SkeletonRegion
      label="Загрузка списка..."
      testId="sidebar-list-skeleton"
      className={`space-y-1 p-2 ${className}`}
    >
      {Array.from({ length: Math.max(1, count) }, (_, i) => (
        <div
          key={i}
          className="flex items-center gap-3 rounded-xl px-2.5 py-2"
        >
          <SkeletonBlock className="h-11 w-11 shrink-0 rounded-full" />
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <SkeletonBlock
                className={`h-3.5 rounded ${SIDEBAR_TITLE_WIDTHS[i % SIDEBAR_TITLE_WIDTHS.length]!}`}
              />
              <SkeletonBlock className="h-2.5 w-9 shrink-0 rounded" />
            </div>
            <SkeletonBlock
              className={`h-3 rounded ${SIDEBAR_PREVIEW_WIDTHS[i % SIDEBAR_PREVIEW_WIDTHS.length]!}`}
            />
          </div>
        </div>
      ))}
    </SkeletonRegion>
  );
}

export interface ContactsListSkeletonProps {
  count?: number;
  className?: string;
}

export function ContactsListSkeleton({
  count = 6,
  className = "",
}: ContactsListSkeletonProps) {
  return (
    <SkeletonRegion
      label="Загрузка контактов..."
      testId="contacts-list-skeleton"
      className={`grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 ${className}`}
    >
      {Array.from({ length: Math.max(1, count) }, (_, i) => (
        <div
          key={i}
          className="flex flex-col justify-between gap-3 rounded-2xl border border-white/[0.06] bg-[#17212b]/80 p-4"
        >
          <div className="flex items-center gap-3">
            <SkeletonBlock className="h-11 w-11 shrink-0 rounded-full" />
            <div className="min-w-0 flex-1 space-y-2">
              <SkeletonBlock className="h-3.5 w-32 rounded" />
              <SkeletonBlock className="h-2.5 w-40 rounded" />
            </div>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <SkeletonBlock className="h-5 w-16 rounded-full" />
            <SkeletonBlock className="h-5 w-20 rounded-full" />
          </div>
          <div className="flex items-center gap-2 pt-1">
            <SkeletonBlock className="h-8 flex-1 rounded-xl" />
            <SkeletonBlock className="h-8 w-9 rounded-xl" />
          </div>
        </div>
      ))}
    </SkeletonRegion>
  );
}

export interface MailListSkeletonProps {
  count?: number;
  className?: string;
}

const MAIL_SUBJECT_WIDTHS = ["w-3/4", "w-2/3", "w-4/5", "w-1/2", "w-5/6"];

export function MailListSkeleton({
  count = 6,
  className = "",
}: MailListSkeletonProps) {
  return (
    <SkeletonRegion
      label="Загрузка писем..."
      testId="mail-list-skeleton"
      className={`divide-y divide-white/[0.06] ${className}`}
    >
      {Array.from({ length: Math.max(1, count) }, (_, i) => (
        <div key={i} className="flex items-start gap-3 px-4 py-3.5">
          <SkeletonBlock className="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full" />
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex items-center justify-between gap-3">
              <SkeletonBlock className="h-3.5 w-36 rounded" />
              <SkeletonBlock className="h-2.5 w-12 shrink-0 rounded" />
            </div>
            <SkeletonBlock
              className={`h-3.5 rounded ${MAIL_SUBJECT_WIDTHS[i % MAIL_SUBJECT_WIDTHS.length]!}`}
            />
            <SkeletonBlock className="h-2.5 w-11/12 rounded" />
          </div>
        </div>
      ))}
    </SkeletonRegion>
  );
}

export interface AdminTableSkeletonProps {
  rows?: number;
  cols?: number;
  className?: string;
}

const TABLE_CELL_WIDTHS = ["w-24", "w-32", "w-20", "w-16", "w-28"];

export function AdminTableSkeleton({
  rows = 6,
  cols = 5,
  className = "",
}: AdminTableSkeletonProps) {
  const colCount = Math.max(2, cols);
  const rowCount = Math.max(1, rows);

  return (
    <SkeletonRegion
      label="Загрузка таблицы..."
      testId="admin-table-skeleton"
      className={`overflow-hidden rounded-2xl border border-white/[0.07] bg-[#17212b]/80 ${className}`}
    >
      <div className="flex items-center gap-4 border-b border-white/[0.07] bg-[#131c26]/80 px-4 py-3">
        {Array.from({ length: colCount }, (_, c) => (
          <SkeletonBlock
            key={c}
            className={`h-3 rounded ${c === 0 ? "w-36" : "flex-1 max-w-[120px]"}`}
          />
        ))}
      </div>

      <div className="divide-y divide-white/[0.05]">
        {Array.from({ length: rowCount }, (_, r) => (
          <div key={r} className="flex items-center gap-4 px-4 py-3.5">
            <div className="flex w-44 shrink-0 items-center gap-2.5">
              <SkeletonBlock className="h-8 w-8 shrink-0 rounded-full" />
              <div className="min-w-0 flex-1 space-y-1.5">
                <SkeletonBlock className="h-3 w-28 rounded" />
                <SkeletonBlock className="h-2.5 w-20 rounded" />
              </div>
            </div>
            {Array.from({ length: colCount - 1 }, (_, c) => (
              <div key={c} className="flex-1">
                <SkeletonBlock
                  className={`h-3 rounded ${
                    TABLE_CELL_WIDTHS[(r + c) % TABLE_CELL_WIDTHS.length]!
                  }`}
                />
              </div>
            ))}
          </div>
        ))}
      </div>
    </SkeletonRegion>
  );
}
