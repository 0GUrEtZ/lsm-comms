import { memo, useState } from "react";
import { BarChart2, Check, Loader2, Lock } from "lucide-react";
import type { PollDTO } from "@lsm/shared";

export interface PollCardProps {
  poll: PollDTO;
  isOutgoing?: boolean;
  canVote?: boolean;
  onVote: (pollId: string, optionIds: string[], mode?: "toggle" | "replace") => Promise<void> | void;
}

export const PollCard = memo(function PollCard({
  poll,
  isOutgoing = false,
  canVote = true,
  onVote,
}: PollCardProps) {
  const [pendingOptionId, setPendingOptionId] = useState<string | null>(null);
  const isClosed = Boolean(poll.closedAt);
  const interactive = canVote && !isClosed;

  async function handleOptionClick(optionId: string, votedByMe: boolean) {
    if (!interactive || pendingOptionId) return;
    setPendingOptionId(optionId);
    try {
      if (poll.allowMultiple) {
        await onVote(poll.id, [optionId], "toggle");
      } else {
        await onVote(poll.id, votedByMe ? [] : [optionId], "replace");
      }
    } finally {
      setPendingOptionId(null);
    }
  }

  return (
    <div
      data-testid="poll-card"
      className="min-w-[230px] max-w-[340px] space-y-2.5 py-0.5"
    >
      <div className="space-y-1">
        <div className="flex items-start gap-2">
          <BarChart2
            className={`mt-0.5 h-4 w-4 shrink-0 ${
              isOutgoing ? "text-sky-200" : "text-sky-400"
            }`}
          />
          <div className="text-sm font-semibold leading-snug text-white break-words">
            {poll.question}
          </div>
        </div>
        <div
          className={`flex flex-wrap items-center gap-1.5 text-[10px] ${
            isOutgoing ? "text-sky-100/75" : "text-slate-400"
          }`}
        >
          <span>{poll.isAnonymous ? "Анонимный опрос" : "Публичный опрос"}</span>
          <span>·</span>
          <span>{poll.allowMultiple ? "Несколько вариантов" : "Один вариант"}</span>
          {isClosed && (
            <>
              <span>·</span>
              <span className="inline-flex items-center gap-0.5 text-amber-300">
                <Lock className="h-2.5 w-2.5" />
                Завершён
              </span>
            </>
          )}
        </div>
      </div>

      <div className="space-y-1.5">
        {poll.options.map((opt) => {
          const pct =
            poll.totalVotes > 0 ? Math.round((opt.voteCount / poll.totalVotes) * 100) : 0;
          const isPending = pendingOptionId === opt.id;

          return (
            <button
              key={opt.id}
              type="button"
              data-testid={`poll-option-${opt.id}`}
              disabled={!interactive || Boolean(pendingOptionId)}
              onClick={() => void handleOptionClick(opt.id, opt.votedByMe)}
              className={`relative w-full overflow-hidden rounded-xl border px-3 py-2 text-left transition-all disabled:cursor-default ${
                opt.votedByMe
                  ? isOutgoing
                    ? "border-sky-200/70 bg-white/15"
                    : "border-sky-400/70 bg-sky-500/15"
                  : isOutgoing
                    ? "border-white/15 bg-black/20 hover:bg-black/30"
                    : "border-white/10 bg-black/25 hover:bg-white/[0.06]"
              }`}
            >
              {/* Progress fill */}
              <div
                style={{ width: `${pct}%` }}
                className={`pointer-events-none absolute inset-y-0 left-0 transition-all duration-300 ${
                  opt.votedByMe
                    ? isOutgoing
                      ? "bg-white/20"
                      : "bg-sky-500/25"
                    : isOutgoing
                      ? "bg-white/10"
                      : "bg-white/[0.07]"
                }`}
              />

              <div className="relative flex items-center justify-between gap-2 text-xs">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span
                    className={`flex h-4 w-4 shrink-0 items-center justify-center border transition-colors ${
                      poll.allowMultiple ? "rounded" : "rounded-full"
                    } ${
                      opt.votedByMe
                        ? "border-sky-300 bg-[#3390ec] text-white"
                        : "border-white/35 bg-transparent"
                    }`}
                  >
                    {isPending ? (
                      <Loader2 className="h-2.5 w-2.5 animate-spin" />
                    ) : opt.votedByMe ? (
                      <Check className="h-2.5 w-2.5" />
                    ) : null}
                  </span>
                  <span className="truncate font-medium text-slate-100">{opt.text}</span>
                </div>

                <div className="flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums">
                  <span className={isOutgoing ? "text-sky-100/80" : "text-slate-400"}>
                    {opt.voteCount}
                  </span>
                  <span className="font-semibold text-white">{pct}%</span>
                </div>
              </div>
            </button>
          );
        })}
      </div>

      <div
        className={`text-[11px] ${
          isOutgoing ? "text-sky-100/75" : "text-slate-400"
        }`}
      >
        Всего голосов: {poll.totalVotes}
      </div>
    </div>
  );
});
