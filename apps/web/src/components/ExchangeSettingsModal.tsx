import { useEffect, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  CalendarDays,
  Check,
  CheckCircle2,
  Copy,
  Link2,
  Loader2,
  Mail,
  RefreshCw,
  Server,
  Shield,
  Trash2,
  X,
} from "lucide-react";
import {
  normalizeExchangeServerUrl,
  type CalendarFeedInfoDTO,
  type ConnectExchangeInput,
  type ExchangeAccountDTO,
  type ExchangeAuthType,
} from "@lsm/shared";
import { api } from "../api";

export interface ExchangeSettingsModalProps {
  open: boolean;
  onClose: () => void;
  token: string;
  userEmail: string | null;
  account: ExchangeAccountDTO | null;
  initialTab?: "ews" | "ics";
  onAccountChanged: (account: ExchangeAccountDTO | null) => void;
  onSyncCompleted: () => void;
}

export function ExchangeSettingsModal({
  open,
  onClose,
  token,
  userEmail,
  account,
  initialTab = "ews",
  onAccountChanged,
  onSyncCompleted,
}: ExchangeSettingsModalProps) {
  const [tab, setTab] = useState<"ews" | "ics">(initialTab);

  // EWS form state
  const [ewsUrl, setEwsUrl] = useState("");
  const [email, setEmail] = useState(userEmail ?? "");
  const [username, setUsername] = useState(userEmail ?? "");
  const [usernameTouched, setUsernameTouched] = useState(false);
  const [password, setPassword] = useState("");
  const [authType, setAuthType] = useState<ExchangeAuthType>("auto");
  const [allowSelfSignedTls, setAllowSelfSignedTls] = useState(true);
  const [pushMeetingsEnabled, setPushMeetingsEnabled] = useState(true);
  const [syncCalendarEnabled, setSyncCalendarEnabled] = useState(true);
  const [syncMailEnabled, setSyncMailEnabled] = useState(true);

  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [syncingNow, setSyncingNow] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // ICS feed state
  const [feed, setFeed] = useState<CalendarFeedInfoDTO | null>(null);
  const [feedLoading, setFeedLoading] = useState(false);
  const [rotatingFeed, setRotatingFeed] = useState(false);
  const [copiedField, setCopiedField] = useState<"webcal" | "https" | null>(null);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setStatusMessage(null);
    setErrorMessage(null);
    setPassword("");

    setFeedLoading(true);
    api
      .getCalendarFeedToken(token)
      .then((res) => setFeed(res.feed))
      .catch(() => {})
      .finally(() => setFeedLoading(false));
  }, [open, initialTab, token]);

  useEffect(() => {
    if (!open) return;
    if (account) {
      setEwsUrl(account.ewsUrl);
      setEmail(account.email);
      setUsername(account.username);
      setUsernameTouched(true);
      setAuthType(account.authType);
      setAllowSelfSignedTls(account.allowSelfSignedTls);
      setPushMeetingsEnabled(account.pushMeetingsEnabled);
      setSyncCalendarEnabled(account.syncCalendarEnabled);
      setSyncMailEnabled(account.syncMailEnabled);
    } else {
      setEwsUrl("");
      setEmail(userEmail ?? "");
      setUsername(userEmail ?? "");
      setUsernameTouched(false);
      setAuthType("auto");
      setAllowSelfSignedTls(true);
      setPushMeetingsEnabled(true);
      setSyncCalendarEnabled(true);
      setSyncMailEnabled(true);
    }
  }, [open, account, userEmail]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !saving && !testing) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, saving, testing, onClose]);

  if (!open) return null;

  const resolvedEwsPreview = (() => {
    try {
      return ewsUrl.trim() ? normalizeExchangeServerUrl(ewsUrl) : "";
    } catch {
      return "";
    }
  })();

  function buildPayload(): ConnectExchangeInput {
    return {
      ewsUrl: ewsUrl.trim(),
      email: email.trim(),
      username: username.trim() || email.trim(),
      ...(password ? { password } : {}),
      authType,
      allowSelfSignedTls,
      pushMeetingsEnabled,
      syncCalendarEnabled,
      syncMailEnabled,
    };
  }

  async function handleTest() {
    setTesting(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await api.testExchangeConnection(token, buildPayload());
      setStatusMessage(
        `Подключение успешно! Календарь: «${res.calendarDisplayName}», непрочитанных во Входящих: ${res.inboxUnreadCount}.`,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Ошибка проверки подключения Exchange");
    } finally {
      setTesting(false);
    }
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await api.saveExchangeAccount(token, buildPayload());
      onAccountChanged(res.account);
      onSyncCompleted();
      setPassword("");
      const calNote = res.calendarSync
        ? `событий Outlook: ${res.calendarSync.importedCount}`
        : "календарь отключён";
      const mailNote = res.mailSync
        ? `писем: ${res.mailSync.inboxCount + res.mailSync.sentCount}`
        : "почта отключена";
      setStatusMessage(`Exchange подключён и синхронизирован (${calNote}, ${mailNote}).`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Не удалось сохранить настройки Exchange");
    } finally {
      setSaving(false);
    }
  }

  async function handleSyncNow() {
    if (!account) return;
    setSyncingNow(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const [cal, mail] = await Promise.all([
        account.syncCalendarEnabled ? api.syncExchangeCalendar(token) : Promise.resolve(null),
        account.syncMailEnabled ? api.syncExchangeMail(token) : Promise.resolve(null),
      ]);
      const fresh = await api.getExchangeAccount(token);
      onAccountChanged(fresh.account);
      onSyncCompleted();
      setStatusMessage(
        `Синхронизация завершена${cal ? ` • событий Outlook: ${cal.importedCount}` : ""}${mail ? ` • писем: ${mail.inboxCount + mail.sentCount}` : ""}.`,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Ошибка синхронизации");
    } finally {
      setSyncingNow(false);
    }
  }

  async function handleDisconnect() {
    setDisconnecting(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await api.disconnectExchangeAccount(token);
      onAccountChanged(null);
      onSyncCompleted();
      setStatusMessage("Аккаунт Exchange отключён, сохранённые учётные данные и кэш удалены.");
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Не удалось отключить аккаунт Exchange");
    } finally {
      setDisconnecting(false);
    }
  }

  async function handleCopyFeed(kind: "webcal" | "https") {
    if (!feed) return;
    try {
      await navigator.clipboard.writeText(kind === "webcal" ? feed.webcalUrl : feed.httpsUrl);
      setCopiedField(kind);
      setTimeout(() => setCopiedField(null), 2000);
    } catch {
      setErrorMessage("Не удалось скопировать ссылку в буфер обмена");
    }
  }

  async function handleRotateFeed() {
    setRotatingFeed(true);
    try {
      const res = await api.rotateCalendarFeedToken(token);
      setFeed(res.feed);
    } finally {
      setRotatingFeed(false);
    }
  }

  return (
    <div
      data-testid="exchange-settings-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Интеграция с Outlook и Exchange"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving && !testing) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#060b12]/80 p-3 sm:p-5 backdrop-blur-sm"
    >
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-[#17212b] text-slate-100 shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-white/[0.06] bg-[#131c26] px-5 py-4 shrink-0">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-cyan-500/30 bg-cyan-500/15 text-cyan-400">
              <Server className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h2 className="truncate text-base font-semibold text-white">
                Интеграция с Outlook и Exchange
              </h2>
              <p className="mt-0.5 truncate text-xs text-slate-400">
                Личный аккаунт On-Premise Exchange (EWS) и календарная подписка .ics / webcal
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть"
            className="rounded-full p-1.5 text-slate-400 transition hover:bg-white/[0.06] hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Mode Tabs */}
        <div className="flex items-center gap-1 border-b border-white/[0.06] bg-[#141e29] px-5 py-2 shrink-0">
          <button
            type="button"
            data-testid="exchange-tab-ews"
            onClick={() => setTab("ews")}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-medium transition ${
              tab === "ews"
                ? "bg-[#2b5278] text-white"
                : "text-slate-400 hover:bg-white/[0.04] hover:text-slate-200"
            }`}
          >
            <Mail className="h-3.5 w-3.5" />
            On-Premise Exchange (EWS)
            {account?.status === "connected" && (
              <span className="h-2 w-2 rounded-full bg-emerald-400" />
            )}
          </button>
          <button
            type="button"
            data-testid="exchange-tab-ics"
            onClick={() => setTab("ics")}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-medium transition ${
              tab === "ics"
                ? "bg-[#2b5278] text-white"
                : "text-slate-400 hover:bg-white/[0.04] hover:text-slate-200"
            }`}
          >
            <Link2 className="h-3.5 w-3.5" />
            Подписка Outlook (.ics / webcal)
          </button>
        </div>

        <div className="lsm-scroll flex-1 overflow-y-auto p-5 space-y-4">
          {errorMessage && (
            <div
              role="alert"
              data-testid="exchange-modal-error"
              className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-950/60 p-3 text-xs text-rose-200"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              <span>{errorMessage}</span>
            </div>
          )}

          {statusMessage && (
            <div
              data-testid="exchange-modal-status"
              className="flex items-start gap-2 rounded-xl border border-emerald-500/35 bg-emerald-950/50 p-3 text-xs text-emerald-200"
            >
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
              <span>{statusMessage}</span>
            </div>
          )}

          {tab === "ews" ? (
            <form onSubmit={handleSave} className="space-y-4">
              {account && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.07] bg-[#0e1621]/80 px-3.5 py-2.5 text-xs">
                  <div className="flex items-center gap-2">
                    <span
                      className={`h-2.5 w-2.5 rounded-full ${
                        account.status === "connected" ? "bg-emerald-400" : "bg-amber-400"
                      }`}
                    />
                    <span className="font-medium text-slate-100">
                      {account.status === "connected" ? "Подключено:" : "Требует внимания:"}{" "}
                      {account.email}
                    </span>
                  </div>
                  <button
                    type="button"
                    data-testid="exchange-sync-now-btn"
                    disabled={syncingNow}
                    onClick={() => void handleSyncNow()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/35 bg-sky-500/15 px-2.5 py-1 text-[11px] font-medium text-sky-200 hover:bg-sky-500/25 disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3 w-3 ${syncingNow ? "animate-spin" : ""}`} />
                    Синхронизировать сейчас
                  </button>
                </div>
              )}

              <div className="space-y-3 rounded-2xl border border-white/[0.06] bg-[#131c26]/70 p-4">
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-300">
                    Сервер Exchange (как в Outlook) <span className="text-rose-400">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    data-testid="exchange-ews-url"
                    value={ewsUrl}
                    onChange={(e) => setEwsUrl(e.target.value)}
                    placeholder="mail.company.ru"
                    className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
                  />
                  <p className="mt-1 text-[11px] text-slate-400">
                    {resolvedEwsPreview ? (
                      <>
                        Адрес EWS:{" "}
                        <span className="font-mono text-sky-300">{resolvedEwsPreview}</span>
                      </>
                    ) : (
                      "Достаточно ввести имя сервера (например, mail.company.ru) — путь /EWS/Exchange.asmx подставится автоматически."
                    )}
                  </p>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-xs font-medium text-slate-300">
                      Корпоративный Email <span className="text-rose-400">*</span>
                    </label>
                    <input
                      type="email"
                      required
                      data-testid="exchange-email"
                      value={email}
                      onChange={(e) => {
                        const next = e.target.value;
                        setEmail(next);
                        if (!usernameTouched) {
                          setUsername(next);
                        }
                      }}
                      placeholder="ivanov@company.ru"
                      className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium text-slate-300">
                      Логин (email или DOMAIN\user) <span className="text-rose-400">*</span>
                    </label>
                    <input
                      type="text"
                      required
                      data-testid="exchange-username"
                      value={username}
                      onChange={(e) => {
                        setUsername(e.target.value);
                        setUsernameTouched(true);
                      }}
                      placeholder="ivanov@company.ru или DOMAIN\\ivanov"
                      className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-xs font-medium text-slate-300">
                      Пароль Exchange {!account && <span className="text-rose-400">*</span>}
                    </label>
                    <input
                      type="password"
                      required={!account}
                      data-testid="exchange-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder={
                        account ? "Оставьте пустым, чтобы не менять" : "Пароль от учётной записи"
                      }
                      className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium text-slate-300">
                      Авторизация EWS
                    </label>
                    <select
                      data-testid="exchange-auth-type"
                      value={authType}
                      onChange={(e) => setAuthType(e.target.value as ExchangeAuthType)}
                      className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] px-3 py-2 text-xs text-slate-100 focus:border-sky-500/60 focus:outline-none"
                    >
                      <option value="auto">Авто (NTLM → Basic, рекомендуется)</option>
                      <option value="ntlm">NTLM (Windows / Active Directory)</option>
                      <option value="basic">Basic Auth over HTTPS</option>
                    </select>
                  </div>
                </div>

                <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer pt-1">
                  <input
                    type="checkbox"
                    data-testid="exchange-allow-self-signed"
                    checked={allowSelfSignedTls}
                    onChange={(e) => setAllowSelfSignedTls(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-white/20 bg-[#0e1621] text-sky-500 focus:ring-sky-500"
                  />
                  <span>Доверять самоподписанному корпоративному SSL-сертификату</span>
                </label>

                <div className="flex items-center gap-2 rounded-xl border border-sky-500/20 bg-sky-500/5 px-3 py-2 text-[11px] text-slate-300">
                  <Shield className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                  <span>
                    Пароль шифруется на сервере алгоритмом <strong>AES-256-GCM</strong> и никогда не
                    передаётся обратно в браузер.
                  </span>
                </div>
              </div>

              {/* Sync toggles */}
              <div className="space-y-2 rounded-2xl border border-white/[0.06] bg-[#131c26]/70 p-4">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Направления синхронизации
                </div>
                <label className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.05] bg-[#0e1621]/70 px-3 py-2.5 text-xs cursor-pointer">
                  <div>
                    <div className="font-medium text-slate-100">
                      Передавать встречи LSM.Comms в Outlook / Exchange
                    </div>
                    <div className="text-[11px] text-slate-400">
                      Создание, перенос, отмена и повторения автоматически отправляются в ваш Exchange
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={pushMeetingsEnabled}
                    onChange={(e) => setPushMeetingsEnabled(e.target.checked)}
                    className="h-4 w-4 rounded border-white/20 bg-[#17212b] text-sky-500"
                  />
                </label>
                <label className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.05] bg-[#0e1621]/70 px-3 py-2.5 text-xs cursor-pointer">
                  <div>
                    <div className="font-medium text-slate-100">
                      Загружать встречи из Outlook в календарь LSM.Comms
                    </div>
                    <div className="text-[11px] text-slate-400">
                      Внешние события Outlook отображаются в календаре с бейджем «Outlook» (без дублей)
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={syncCalendarEnabled}
                    onChange={(e) => setSyncCalendarEnabled(e.target.checked)}
                    className="h-4 w-4 rounded border-white/20 bg-[#17212b] text-sky-500"
                  />
                </label>
                <label className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.05] bg-[#0e1621]/70 px-3 py-2.5 text-xs cursor-pointer">
                  <div>
                    <div className="font-medium text-slate-100">
                      Синхронизировать почту Exchange (Входящие / Отправленные)
                    </div>
                    <div className="text-[11px] text-slate-400">
                      Чтение, поиск и отправка писем прямо во вкладке «Почта» в LSM.Comms
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={syncMailEnabled}
                    onChange={(e) => setSyncMailEnabled(e.target.checked)}
                    className="h-4 w-4 rounded border-white/20 bg-[#17212b] text-sky-500"
                  />
                </label>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div>
                  {account && (
                    <button
                      type="button"
                      data-testid="exchange-disconnect-btn"
                      disabled={disconnecting}
                      onClick={() => void handleDisconnect()}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                    >
                      {disconnecting ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                      Отключить
                    </button>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    data-testid="exchange-test-btn"
                    disabled={testing || saving}
                    onClick={() => void handleTest()}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-[#242f3d] px-3.5 py-2 text-xs font-medium text-slate-100 hover:bg-[#2c394a] disabled:opacity-50"
                  >
                    {testing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    Проверить связь
                  </button>
                  <button
                    type="submit"
                    data-testid="exchange-save-btn"
                    disabled={saving || testing}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#3390ec] px-4 py-2 text-xs font-semibold text-white hover:bg-[#2b82da] disabled:opacity-50"
                  >
                    {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    Сохранить и синхронизировать
                  </button>
                </div>
              </div>
            </form>
          ) : (
            <div className="space-y-4">
              <div className="rounded-2xl border border-white/[0.06] bg-[#131c26]/70 p-4 space-y-3">
                <div className="flex items-center gap-2 text-xs font-semibold text-white">
                  <CalendarDays className="h-4 w-4 text-sky-400" />
                  <span>Персональная календарная подписка (RFC 5545 / .ics)</span>
                </div>
                <p className="text-xs leading-relaxed text-slate-400">
                  Подходит для локального <strong>Outlook (Windows / macOS)</strong>, Outlook Web и
                  Apple Calendar даже без ввода пароля от Exchange. Все ваши запланированные встречи
                  LSM.Comms (включая повторения и ссылки на ВКС) будут автоматически появляться в
                  Outlook.
                </p>

                {feedLoading || !feed ? (
                  <div className="flex items-center gap-2 py-4 text-xs text-slate-400">
                    <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
                    Генерация ссылки подписки...
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div>
                      <label className="mb-1 block text-[11px] font-medium text-slate-400">
                        Ссылка webcal:// (для быстрого добавления в Outlook Desktop)
                      </label>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          readOnly
                          data-testid="calendar-feed-webcal-input"
                          value={feed.webcalUrl}
                          className="min-w-0 flex-1 rounded-xl border border-white/[0.08] bg-[#0e1621] px-3 py-2 font-mono text-[11px] text-sky-200"
                        />
                        <button
                          type="button"
                          onClick={() => void handleCopyFeed("webcal")}
                          className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[#3390ec] px-3 py-2 text-xs font-medium text-white hover:bg-[#2b82da]"
                        >
                          {copiedField === "webcal" ? (
                            <Check className="h-3.5 w-3.5" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                          {copiedField === "webcal" ? "Скопировано" : "Копировать"}
                        </button>
                      </div>
                    </div>

                    <div>
                      <label className="mb-1 block text-[11px] font-medium text-slate-400">
                        Прямая HTTPS-ссылка (.ics)
                      </label>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          readOnly
                          data-testid="calendar-feed-https-input"
                          value={feed.httpsUrl}
                          className="min-w-0 flex-1 rounded-xl border border-white/[0.08] bg-[#0e1621] px-3 py-2 font-mono text-[11px] text-slate-300"
                        />
                        <button
                          type="button"
                          onClick={() => void handleCopyFeed("https")}
                          className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-white/10 bg-[#242f3d] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-[#2c394a]"
                        >
                          {copiedField === "https" ? (
                            <Check className="h-3.5 w-3.5 text-emerald-400" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                          Копировать
                        </button>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 pt-1 text-[11px] text-slate-400">
                      <span>Токен привязан к вашему аккаунту. Можно перевыпустить в любой момент.</span>
                      <button
                        type="button"
                        data-testid="calendar-feed-rotate-btn"
                        disabled={rotatingFeed}
                        onClick={() => void handleRotateFeed()}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/10 bg-[#242f3d] px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-[#2c394a]"
                      >
                        <RefreshCw className={`h-3 w-3 ${rotatingFeed ? "animate-spin" : ""}`} />
                        Обновить токен
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="rounded-2xl border border-white/[0.06] bg-[#0e1621]/70 p-4 text-xs text-slate-300 space-y-1.5">
                <div className="font-semibold text-slate-100">Как подключить в локальном Outlook:</div>
                <ol className="list-decimal list-inside space-y-1 text-slate-400">
                  <li>Откройте раздел «Календарь» в Outlook → «Добавить календарь».</li>
                  <li>Выберите «Подписаться из Интернета» (Subscribe from web).</li>
                  <li>Вставьте скопированную ссылку и задайте имя «LSM.Comms».</li>
                </ol>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
