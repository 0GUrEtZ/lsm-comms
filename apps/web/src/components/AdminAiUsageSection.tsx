import { useCallback, useEffect, useState } from "react";
import {
  BarChart3,
  ChevronDown,
  ChevronUp,
  Coins,
  Cpu,
  Loader2,
  Mic,
  RefreshCw,
  Trash2,
  Zap,
} from "lucide-react";
import type {
  AiAgentUsageStatsDTO,
  AiUsageOperation,
  AiUsageRange,
  AiUsageServiceType,
} from "@lsm/shared";
import { api } from "../api";

interface AdminAiUsageSectionProps {
  token: string;
  refreshKey?: number;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}

const RANGE_OPTIONS: Array<{ value: AiUsageRange; label: string }> = [
  { value: "24h", label: "24 часа" },
  { value: "7d", label: "7 дней" },
  { value: "30d", label: "30 дней" },
  { value: "all", label: "Всё время" },
];

const OPERATION_LABELS: Record<AiUsageOperation, string> = {
  voice_command: "Голосовые команды",
  chat_mention: "Упоминания в чате",
  heartbeat: "Проактивный анализ (Heartbeat)",
  catch_up: "Catch-up («что я пропустил»)",
  post_process: "Итоговое саммари (Post-process)",
  stt_realtime: "Распознавание речи (Live STT)",
  stt_postprocess: "Транскрибация записи (STT)",
  tts_reply: "Озвучка ответов (TTS)",
  other: "Прочие вызовы",
};

const SERVICE_LABELS: Record<AiUsageServiceType, string> = {
  llm: "LLM",
  stt: "STT",
  tts: "TTS",
};

function formatUsd(val: number): string {
  if (!Number.isFinite(val) || val <= 0) return "$0.00";
  if (val < 0.01) return `$${val.toFixed(4)}`;
  if (val < 1) return `$${val.toFixed(3)}`;
  return `$${val.toFixed(2)}`;
}

function formatCompactNumber(val: number): string {
  if (!Number.isFinite(val) || val <= 0) return "0";
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`;
  if (val >= 10_000) return `${(val / 1_000).toFixed(1)}k`;
  return val.toLocaleString("ru-RU");
}

function formatDurationSec(sec: number): string {
  if (sec <= 0) return "0 с";
  if (sec < 60) return `${sec} с`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min} м ${rem} с` : `${min} м`;
}

function formatBucketLabel(dateStr: string, range: AiUsageRange): string {
  if (range === "24h") {
    const d = new Date(dateStr);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    }
  }
  const parts = dateStr.split("-");
  if (parts.length === 3) {
    return `${parts[2]}.${parts[1]}`;
  }
  return dateStr;
}

export function AdminAiUsageSection({
  token,
  refreshKey = 0,
  onNotice,
  onError,
}: AdminAiUsageSectionProps) {
  const [range, setRange] = useState<AiUsageRange>("7d");
  const [stats, setStats] = useState<AiAgentUsageStatsDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [clearing, setClearing] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [showRecent, setShowRecent] = useState(false);

  const loadStats = useCallback(
    async (targetRange: AiUsageRange) => {
      setLoading(true);
      try {
        const res = await api.getAdminAiUsageStats(token, targetRange);
        setStats(res.stats);
      } catch (err) {
        onError(err instanceof Error ? err.message : "Не удалось загрузить статистику затрат");
      } finally {
        setLoading(false);
      }
    },
    [onError, token],
  );

  useEffect(() => {
    void loadStats(range);
  }, [loadStats, range, refreshKey]);

  const handleClear = async () => {
    setClearing(true);
    try {
      const res = await api.clearAdminAiUsageStats(token);
      setConfirmClear(false);
      onNotice(`Статистика затрат очищена (удалено записей: ${res.deletedCount})`);
      await loadStats(range);
    } catch (err) {
      onError(err instanceof Error ? err.message : "Не удалось очистить статистику затрат");
    } finally {
      setClearing(false);
    }
  };

  const totals = stats?.totals;
  const maxDayCost = Math.max(
    0.000001,
    ...(stats?.byDay.map((d) => d.costUsd) ?? [0]),
  );
  const maxDayRequests = Math.max(
    1,
    ...(stats?.byDay.map((d) => d.requests) ?? [1]),
  );
  const useRequestsForChart = (totals?.totalCostUsd ?? 0) <= 0;

  return (
    <section
      id="ai-sec-usage"
      data-testid="admin-ai-usage-section"
      className="scroll-mt-32 rounded-2xl border border-amber-500/25 bg-amber-500/[0.03] p-4 sm:p-5 space-y-4 min-w-0"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Coins className="h-4 w-4 shrink-0 text-amber-300" />
          <h4 className="text-sm font-semibold text-white">
            Статистика затрат «Плюшкина»
          </h4>
          {totals && (
            <span
              data-testid="admin-ai-usage-total-badge"
              className="rounded-full border border-amber-400/30 bg-amber-500/15 px-2.5 py-0.5 text-[10px] font-medium text-amber-200"
            >
              {formatUsd(totals.totalCostUsd)} · {formatCompactNumber(totals.totalRequests)} запр.
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <div className="inline-flex rounded-xl border border-white/10 bg-slate-900/80 p-0.5">
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                data-testid={`admin-ai-usage-range-${opt.value}`}
                onClick={() => setRange(opt.value)}
                className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition cursor-pointer ${
                  range === opt.value
                    ? "bg-amber-500/25 text-amber-100"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            data-testid="admin-ai-usage-refresh"
            disabled={loading}
            onClick={() => void loadStats(range)}
            className="inline-flex h-8 items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2.5 text-xs text-slate-200 hover:bg-white/10 disabled:opacity-40 cursor-pointer"
            title="Обновить статистику"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>

          {!confirmClear ? (
            <button
              type="button"
              data-testid="admin-ai-usage-clear-btn"
              disabled={clearing || !totals || totals.totalRequests === 0}
              onClick={() => setConfirmClear(true)}
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-rose-400/25 bg-rose-500/10 px-2.5 text-xs text-rose-200 hover:bg-rose-500/20 disabled:opacity-40 cursor-pointer"
              title="Очистить статистику затрат"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Сбросить</span>
            </button>
          ) : (
            <div className="inline-flex items-center gap-1 rounded-lg border border-rose-400/40 bg-rose-500/15 px-2 py-1 text-[11px] text-rose-100">
              <span>Удалить всю историю?</span>
              <button
                type="button"
                data-testid="admin-ai-usage-clear-confirm"
                disabled={clearing}
                onClick={() => void handleClear()}
                className="rounded bg-rose-600 px-2 py-0.5 font-medium text-white hover:bg-rose-500 cursor-pointer"
              >
                {clearing ? "..." : "Да"}
              </button>
              <button
                type="button"
                onClick={() => setConfirmClear(false)}
                className="rounded bg-white/10 px-2 py-0.5 text-slate-200 hover:bg-white/20 cursor-pointer"
              >
                Отмена
              </button>
            </div>
          )}
        </div>
      </div>

      {loading && !stats ? (
        <div className="flex items-center justify-center py-8 text-xs text-slate-400">
          <Loader2 className="h-4 w-4 animate-spin mr-2" />
          Загрузка статистики затрат...
        </div>
      ) : !stats || !totals ? (
        <p className="text-xs text-slate-400">Нет данных по затратам.</p>
      ) : (
        <>
          {/* KPI Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
            <div className="rounded-xl border border-white/10 bg-slate-900/60 p-3 space-y-1">
              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>Общие затраты</span>
                <Coins className="h-3.5 w-3.5 text-amber-300" />
              </div>
              <div
                data-testid="admin-ai-usage-total-cost"
                className="text-lg font-semibold text-white tabular-nums"
              >
                {formatUsd(totals.totalCostUsd)}
              </div>
              <div className="text-[11px] text-slate-400">
                LLM: {formatUsd(totals.llmCostUsd)} · STT: {formatUsd(totals.sttCostUsd)} · TTS:{" "}
                {formatUsd(totals.ttsCostUsd)}
              </div>
            </div>

            <div className="rounded-xl border border-white/10 bg-slate-900/60 p-3 space-y-1">
              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>Токены LLM</span>
                <Cpu className="h-3.5 w-3.5 text-violet-300" />
              </div>
              <div
                data-testid="admin-ai-usage-total-tokens"
                className="text-lg font-semibold text-white tabular-nums"
              >
                {formatCompactNumber(totals.totalTokens)}
              </div>
              <div className="text-[11px] text-slate-400">
                Вход: {formatCompactNumber(totals.inputTokens)} · Выход:{" "}
                {formatCompactNumber(totals.outputTokens)}
                {totals.cachedTokens > 0 ? ` · Кэш: ${formatCompactNumber(totals.cachedTokens)}` : ""}
              </div>
            </div>

            <div className="rounded-xl border border-white/10 bg-slate-900/60 p-3 space-y-1">
              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>Запросы и задержка</span>
                <Zap className="h-3.5 w-3.5 text-sky-300" />
              </div>
              <div
                data-testid="admin-ai-usage-total-requests"
                className="text-lg font-semibold text-white tabular-nums"
              >
                {formatCompactNumber(totals.totalRequests)}
              </div>
              <div className="text-[11px] text-slate-400">
                Ср. {totals.avgLatencyMs} мс · Лок: {totals.freeRequests}
                {totals.errorRequests > 0 && (
                  <span className="ml-1.5 text-rose-300">· Ошибок: {totals.errorRequests}</span>
                )}
              </div>
            </div>

            <div className="rounded-xl border border-white/10 bg-slate-900/60 p-3 space-y-1">
              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>Речь (STT / TTS)</span>
                <Mic className="h-3.5 w-3.5 text-emerald-300" />
              </div>
              <div className="text-lg font-semibold text-white tabular-nums">
                {formatDurationSec(totals.totalAudioSec)}
              </div>
              <div className="text-[11px] text-slate-400">
                Озвучка TTS: {formatCompactNumber(totals.totalTtsChars)} симв.
              </div>
            </div>
          </div>

          {totals.totalRequests === 0 ? (
            <div className="rounded-xl border border-dashed border-white/10 bg-white/[0.02] p-4 text-xs text-slate-400">
              За выбранный период запросов к ИИ-агенту «Плюшкин» ещё не было. Как только Плюшкин
              ответит на встрече, в чате или сделает саммари, здесь появится детализация по токенам и
              стоимости.
            </div>
          ) : (
            <>
              {/* Chart + Operations breakdown */}
              <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                {/* Bar Chart */}
                <div className="rounded-xl border border-white/10 bg-slate-900/50 p-3.5 space-y-2.5 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
                      <BarChart3 className="h-3.5 w-3.5 text-amber-300" />
                      <span>
                        {useRequestsForChart
                          ? "Динамика запросов (локальный/бесплатный режим)"
                          : "Динамика затрат (USD)"}
                      </span>
                    </div>
                    <span className="text-[10px] text-slate-400">
                      {stats.byDay.length} интерв.
                    </span>
                  </div>
                  {stats.byDay.length === 0 ? (
                    <p className="text-xs text-slate-500 py-4 text-center">Нет данных</p>
                  ) : (
                    <div className="flex items-end gap-1.5 h-28 pt-2 overflow-x-auto">
                      {stats.byDay.map((d) => {
                        const pct = useRequestsForChart
                          ? Math.max(6, Math.round((d.requests / maxDayRequests) * 100))
                          : Math.max(6, Math.round((d.costUsd / maxDayCost) * 100));
                        return (
                          <div
                            key={d.date}
                            className="flex flex-col items-center justify-end gap-1 flex-1 min-w-[26px] h-full group"
                            title={`${d.date}: ${formatUsd(d.costUsd)} · ${d.requests} запр. · ${formatCompactNumber(d.totalTokens)} ток.`}
                          >
                            <div className="w-full flex-1 flex items-end justify-center">
                              <div
                                style={{ height: `${pct}%` }}
                                className="w-full max-w-[28px] rounded-t-md bg-gradient-to-t from-amber-500/60 to-violet-400/80 group-hover:from-amber-400 group-hover:to-violet-300 transition-all"
                              />
                            </div>
                            <span className="text-[10px] text-slate-400 truncate max-w-full">
                              {formatBucketLabel(d.date, range)}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* By Operation */}
                <div className="rounded-xl border border-white/10 bg-slate-900/50 p-3.5 space-y-2.5 min-w-0">
                  <div className="text-xs font-medium text-slate-200">
                    Разбивка по операциям
                  </div>
                  <div className="space-y-2">
                    {stats.byOperation.slice(0, 6).map((op) => {
                      const sharePct =
                        totals.totalCostUsd > 0
                          ? Math.round((op.costUsd / totals.totalCostUsd) * 100)
                          : totals.totalRequests > 0
                            ? Math.round((op.requests / totals.totalRequests) * 100)
                            : 0;
                      return (
                        <div key={op.operation} className="space-y-1">
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <span className="text-slate-200 truncate">
                              {OPERATION_LABELS[op.operation] || op.operation}
                            </span>
                            <span className="shrink-0 text-slate-300 tabular-nums">
                              {formatUsd(op.costUsd)}{" "}
                              <span className="text-slate-500">
                                ({op.requests} запр.
                                {op.totalTokens > 0 ? ` · ${formatCompactNumber(op.totalTokens)} т.` : ""})
                              </span>
                            </span>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.06]">
                            <div
                              className="h-full rounded-full bg-amber-400/80"
                              style={{ width: `${Math.max(2, sharePct)}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* By Model Table */}
              <div className="rounded-xl border border-white/10 bg-slate-900/50 p-3.5 space-y-2.5 min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-slate-200">
                    Детализация по моделям и провайдерам
                  </span>
                  <span className="text-[10px] text-slate-400">
                    Оценочные тарифы используются, если провайдер не возвращает биллинг в ответе
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-white/10 text-slate-400">
                        <th className="py-1.5 pr-3">Сервис</th>
                        <th className="py-1.5 pr-3">Провайдер / Модель</th>
                        <th className="py-1.5 pr-3 text-right">Запросы</th>
                        <th className="py-1.5 pr-3 text-right">Объём</th>
                        <th className="py-1.5 pr-3 text-right">Ср. задержка</th>
                        <th className="py-1.5 text-right">Затраты</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/[0.05]">
                      {stats.byModel.map((row) => (
                        <tr key={`${row.serviceType}-${row.provider}-${row.model}`}>
                          <td className="py-1.5 pr-3 whitespace-nowrap">
                            <span
                              className={`inline-flex rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                row.serviceType === "llm"
                                  ? "bg-violet-500/20 text-violet-200"
                                  : row.serviceType === "stt"
                                    ? "bg-sky-500/20 text-sky-200"
                                    : "bg-emerald-500/20 text-emerald-200"
                              }`}
                            >
                              {SERVICE_LABELS[row.serviceType]}
                            </span>
                          </td>
                          <td className="py-1.5 pr-3">
                            <div className="font-mono text-[11px] text-slate-100">
                              {row.model}
                            </div>
                            <div className="text-[10px] text-slate-400">{row.provider}</div>
                          </td>
                          <td className="py-1.5 pr-3 text-right tabular-nums text-slate-200 whitespace-nowrap">
                            {row.requests}
                            {row.errorRequests > 0 && (
                              <span className="ml-1 text-[10px] text-rose-300">
                                ({row.errorRequests} ош.)
                              </span>
                            )}
                          </td>
                          <td className="py-1.5 pr-3 text-right tabular-nums text-slate-300 whitespace-nowrap">
                            {row.serviceType === "llm"
                              ? `${formatCompactNumber(row.inputTokens)} / ${formatCompactNumber(row.outputTokens)} т.`
                              : row.serviceType === "stt"
                                ? formatDurationSec(row.audioSec)
                                : `${formatCompactNumber(row.ttsChars)} симв.`}
                          </td>
                          <td className="py-1.5 pr-3 text-right tabular-nums text-slate-400 whitespace-nowrap">
                            {row.avgLatencyMs} мс
                          </td>
                          <td className="py-1.5 text-right whitespace-nowrap">
                            <span className="font-medium text-amber-200 tabular-nums">
                              {formatUsd(row.costUsd)}
                            </span>
                            <span
                              className={`ml-1.5 rounded px-1 py-0.5 text-[9px] ${
                                row.costSource === "free"
                                  ? "bg-emerald-500/15 text-emerald-300"
                                  : row.costSource === "provider"
                                    ? "bg-sky-500/15 text-sky-300"
                                    : "bg-white/[0.06] text-slate-400"
                              }`}
                            >
                              {row.costSource === "free"
                                ? "лок."
                                : row.costSource === "provider"
                                  ? "биллинг"
                                  : "оценка"}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Top Meetings */}
              {stats.topMeetings.length > 0 && (
                <div className="rounded-xl border border-white/10 bg-slate-900/50 p-3.5 space-y-2 min-w-0">
                  <div className="text-xs font-medium text-slate-200">
                    Топ встреч по затратам
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-white/10 text-slate-400">
                          <th className="py-1.5 pr-3">Встреча</th>
                          <th className="py-1.5 pr-3 text-right">Запросы</th>
                          <th className="py-1.5 pr-3 text-right">Токены</th>
                          <th className="py-1.5 text-right">Затраты</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/[0.05]">
                        {stats.topMeetings.map((m) => (
                          <tr key={m.callSessionId}>
                            <td className="py-1.5 pr-3 text-slate-200 truncate max-w-[280px]">
                              {m.title}
                            </td>
                            <td className="py-1.5 pr-3 text-right tabular-nums text-slate-300">
                              {m.requests}
                            </td>
                            <td className="py-1.5 pr-3 text-right tabular-nums text-slate-300">
                              {formatCompactNumber(m.totalTokens)}
                            </td>
                            <td className="py-1.5 text-right font-medium tabular-nums text-amber-200">
                              {formatUsd(m.costUsd)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Collapsible Recent Requests */}
              {stats.recent.length > 0 && (
                <div className="rounded-xl border border-white/10 bg-slate-900/40 p-3 space-y-2 min-w-0">
                  <button
                    type="button"
                    data-testid="admin-ai-usage-recent-toggle"
                    onClick={() => setShowRecent((v) => !v)}
                    className="flex w-full items-center justify-between text-xs font-medium text-slate-300 hover:text-white cursor-pointer"
                  >
                    <span>Последние вызовы ({stats.recent.length})</span>
                    {showRecent ? (
                      <ChevronUp className="h-4 w-4" />
                    ) : (
                      <ChevronDown className="h-4 w-4" />
                    )}
                  </button>
                  {showRecent && (
                    <div className="overflow-x-auto pt-1">
                      <table className="w-full text-left text-[11px]">
                        <thead>
                          <tr className="border-b border-white/10 text-slate-400">
                            <th className="py-1.5 pr-2">Время</th>
                            <th className="py-1.5 pr-2">Операция</th>
                            <th className="py-1.5 pr-2">Модель</th>
                            <th className="py-1.5 pr-2 text-right">Токены / Объём</th>
                            <th className="py-1.5 pr-2 text-right">Время</th>
                            <th className="py-1.5 text-right">Цена</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/[0.05]">
                          {stats.recent.map((item) => (
                            <tr key={item.id}>
                              <td className="py-1.5 pr-2 whitespace-nowrap text-slate-400">
                                {new Date(item.createdAt).toLocaleString("ru-RU", {
                                  day: "2-digit",
                                  month: "2-digit",
                                  hour: "2-digit",
                                  minute: "2-digit",
                                })}
                              </td>
                              <td className="py-1.5 pr-2 text-slate-200 whitespace-nowrap">
                                <span
                                  className={`mr-1.5 inline-block h-1.5 w-1.5 rounded-full ${
                                    item.status === "ok" ? "bg-emerald-400" : "bg-rose-400"
                                  }`}
                                />
                                {OPERATION_LABELS[item.operation] || item.operation}
                              </td>
                              <td className="py-1.5 pr-2 font-mono text-slate-300 whitespace-nowrap">
                                {item.model}
                              </td>
                              <td className="py-1.5 pr-2 text-right tabular-nums text-slate-300 whitespace-nowrap">
                                {item.serviceType === "llm"
                                  ? `${item.inputTokens} / ${item.outputTokens}`
                                  : item.serviceType === "stt"
                                    ? `${(item.audioDurationMs / 1000).toFixed(1)} с`
                                    : `${item.charactersCount} симв.`}
                              </td>
                              <td className="py-1.5 pr-2 text-right tabular-nums text-slate-400 whitespace-nowrap">
                                {item.latencyMs} мс
                              </td>
                              <td className="py-1.5 text-right tabular-nums text-amber-200 whitespace-nowrap">
                                {formatUsd(item.costUsd)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
