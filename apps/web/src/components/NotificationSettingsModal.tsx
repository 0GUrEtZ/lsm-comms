import { useEffect, useRef, useState } from "react";
import {
  Bell,
  BellOff,
  BellRing,
  CheckCircle2,
  Download,
  Loader2,
  Mail,
  MessageSquare,
  PhoneIncoming,
  Send,
  Shield,
  Smartphone,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import type { PushSubscriptionDTO } from "@lsm/shared";
import { api } from "../api";
import {
  detectPushEnvironment,
  getCurrentBrowserPushEndpoint,
  subscribeCurrentDeviceToPush,
  unsubscribeCurrentDeviceFromPush,
} from "../lib/pushClient";
import { useModalA11y } from "../lib/useModalA11y";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

interface NotificationSettingsModalProps {
  open: boolean;
  onClose: () => void;
  token: string;
  soundEnabled: boolean;
  onToggleSound: () => void;
  deferredInstallPrompt: BeforeInstallPromptEvent | null;
  onTriggerInstallPrompt: () => Promise<void>;
}

export function NotificationSettingsModal({
  open,
  onClose,
  token,
  soundEnabled,
  onToggleSound,
  deferredInstallPrompt,
  onTriggerInstallPrompt,
}: NotificationSettingsModalProps) {
  const [subscriptions, setSubscriptions] = useState<PushSubscriptionDTO[]>([]);
  const [currentEndpoint, setCurrentEndpoint] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testBusy, setTestBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useModalA11y({ open, onClose, containerRef: dialogRef });

  const env = detectPushEnvironment();

  const loadState = async () => {
    setLoading(true);
    setError(null);
    try {
      const [subsRes, endpoint] = await Promise.all([
        api.listPushSubscriptions(token),
        getCurrentBrowserPushEndpoint(),
      ]);
      setSubscriptions(subsRes.subscriptions);
      setCurrentEndpoint(endpoint);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось загрузить настройки уведомлений");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setStatusMessage(null);
    void loadState();
  }, [open, token]);

  if (!open) return null;

  const currentSub = currentEndpoint
    ? subscriptions.find((s) => s.endpoint === currentEndpoint) ?? null
    : null;

  const handleEnablePush = async () => {
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const sub = await subscribeCurrentDeviceToPush(token);
      setCurrentEndpoint(sub.endpoint);
      await loadState();
      setStatusMessage("Push-уведомления на этом устройстве включены.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось включить push-уведомления");
    } finally {
      setBusy(false);
    }
  };

  const handleDisablePush = async () => {
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      await unsubscribeCurrentDeviceFromPush(token);
      setCurrentEndpoint(null);
      await loadState();
      setStatusMessage("Push-уведомления на этом устройстве отключены.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось отключить push-уведомления");
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePreference = async (
    sub: PushSubscriptionDTO,
    field: "notifyMessages" | "notifyCalls" | "notifyMail" | "privacyHideContent",
  ) => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.updatePushSubscription(token, sub.id, {
        [field]: !sub[field],
      });
      setSubscriptions((prev) => prev.map((item) => (item.id === sub.id ? res.subscription : item)));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось сохранить настройку");
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSubscription = async (sub: PushSubscriptionDTO) => {
    setBusy(true);
    setError(null);
    try {
      if (sub.endpoint === currentEndpoint) {
        await unsubscribeCurrentDeviceFromPush(token);
        setCurrentEndpoint(null);
      } else {
        await api.deletePushSubscription(token, { id: sub.id });
      }
      setSubscriptions((prev) => prev.filter((item) => item.id !== sub.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось удалить устройство");
    } finally {
      setBusy(false);
    }
  };

  const handleSendTest = async () => {
    setTestBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const res = await api.sendTestPush(token);
      if (res.result.attempted === 0) {
        setStatusMessage("Нет активных push-подписок. Сначала включите push-уведомления.");
      } else if (res.result.delivered > 0) {
        setStatusMessage(
          `Тестовый push отправлен (доставлено на ${res.result.delivered} из ${res.result.attempted} устр.).`,
        );
      } else {
        setError(
          `Не удалось доставить push (ошибок: ${res.result.failed}, удалено устаревших: ${res.result.removed}).`,
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Ошибка отправки тестового push");
    } finally {
      setTestBusy(false);
    }
  };

  return (
    <div
      data-testid="notification-settings-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-3 sm:p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Уведомления и мобильное PWA"
        className="animate-lsm-pop flex max-h-[90dvh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-[#17212b] text-slate-100 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-white/[0.06] px-4 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-sky-500/15 text-sky-400">
              <BellRing className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-white">Уведомления и мобильное PWA</h2>
              <p className="text-[11px] text-slate-400">
                Фоновые Web Push для звонков, чатов и почты
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть настройки уведомлений"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white transition"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="lsm-scroll flex-1 space-y-4 overflow-y-auto p-4">
          {error && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              {error}
            </div>
          )}
          {statusMessage && (
            <div className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
              <span>{statusMessage}</span>
            </div>
          )}

          {/* Звук в приложении */}
          <div className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-[#1d2a38] p-3">
            <div className="flex items-center gap-2.5">
              {soundEnabled ? (
                <Volume2 className="h-4 w-4 text-sky-400" />
              ) : (
                <VolumeX className="h-4 w-4 text-slate-400" />
              )}
              <div>
                <div className="text-xs font-semibold text-white">Звук в открытом приложении</div>
                <div className="text-[11px] text-slate-400">
                  Звуковой сигнал при новых сообщениях и событиях
                </div>
              </div>
            </div>
            <button
              type="button"
              data-testid="modal-toggle-sound-btn"
              onClick={onToggleSound}
              className={`rounded-full px-3 py-1 text-xs font-medium transition ${
                soundEnabled
                  ? "bg-sky-500/20 text-sky-300 border border-sky-500/40"
                  : "bg-white/[0.06] text-slate-300 border border-white/10"
              }`}
            >
              {soundEnabled ? "Вкл" : "Выкл"}
            </button>
          </div>

          {/* Фоновые Web Push на этом устройстве */}
          <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#1d2a38] p-3.5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5">
                {currentSub ? (
                  <Bell className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                ) : (
                  <BellOff className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />
                )}
                <div>
                  <div className="text-xs font-semibold text-white">
                    Фоновые Push-уведомления (Web Push)
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-400">
                    Приходят даже когда вкладка или PWA закрыты. При входящем звонке приходит
                    высокоприоритетный push с кнопками «Принять / Отклонить».
                  </div>
                </div>
              </div>

              {currentSub ? (
                <button
                  type="button"
                  data-testid="disable-push-btn"
                  disabled={busy}
                  onClick={() => void handleDisablePush()}
                  className="shrink-0 rounded-lg border border-rose-500/35 bg-rose-500/15 px-3 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-500/25 disabled:opacity-50 transition"
                >
                  Отключить
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="enable-push-btn"
                  disabled={busy || env.needsIosInstall || !env.supported}
                  onClick={() => void handleEnablePush()}
                  className="shrink-0 rounded-lg bg-[#3390ec] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#2b82da] disabled:opacity-50 transition"
                >
                  {busy ? "Подключение..." : "Включить"}
                </button>
              )}
            </div>

            {env.needsIosInstall && (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] text-amber-200">
                <strong>Для iPhone / iPad (iOS 16.4+):</strong> нажмите кнопку{" "}
                <span className="font-semibold">«Поделиться»</span> в Safari →{" "}
                <span className="font-semibold">«На экран Домой»</span>, затем откройте LSM.Comms с
                рабочего стола, чтобы включить фоновые Push-уведомления.
              </div>
            )}

            {!env.supported && !env.needsIosInstall && (
              <div className="rounded-lg border border-slate-500/30 bg-slate-800/60 p-2.5 text-[11px] text-slate-300">
                {!env.isSecureContext
                  ? "Для Web Push и мобильных звонков требуется HTTPS-подключение (или localhost)."
                  : "Этот браузер не поддерживает Web Push / Service Worker."}
              </div>
            )}

            {currentSub && (
              <div className="space-y-2 border-t border-white/[0.06] pt-3">
                <div className="text-[11px] font-medium text-slate-300">
                  Что присылать на это устройство:
                </div>

                <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg bg-[#17212b]/70 px-3 py-2 text-xs">
                  <span className="flex items-center gap-2 text-slate-200">
                    <PhoneIncoming className="h-3.5 w-3.5 text-emerald-400" />
                    Входящие и пропущенные звонки
                  </span>
                  <input
                    type="checkbox"
                    checked={currentSub.notifyCalls}
                    disabled={busy}
                    onChange={() => void handleTogglePreference(currentSub, "notifyCalls")}
                    className="h-4 w-4 accent-[#3390ec]"
                  />
                </label>

                <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg bg-[#17212b]/70 px-3 py-2 text-xs">
                  <span className="flex items-center gap-2 text-slate-200">
                    <MessageSquare className="h-3.5 w-3.5 text-sky-400" />
                    Новые сообщения в чатах
                  </span>
                  <input
                    type="checkbox"
                    checked={currentSub.notifyMessages}
                    disabled={busy}
                    onChange={() => void handleTogglePreference(currentSub, "notifyMessages")}
                    className="h-4 w-4 accent-[#3390ec]"
                  />
                </label>

                <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg bg-[#17212b]/70 px-3 py-2 text-xs">
                  <span className="flex items-center gap-2 text-slate-200">
                    <Mail className="h-3.5 w-3.5 text-amber-400" />
                    Новые письма (Exchange)
                  </span>
                  <input
                    type="checkbox"
                    checked={currentSub.notifyMail}
                    disabled={busy}
                    onChange={() => void handleTogglePreference(currentSub, "notifyMail")}
                    className="h-4 w-4 accent-[#3390ec]"
                  />
                </label>

                <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg bg-[#17212b]/70 px-3 py-2 text-xs">
                  <span className="flex items-center gap-2 text-slate-200">
                    <Shield className="h-3.5 w-3.5 text-violet-400" />
                    <span>
                      Скрывать текст сообщений{" "}
                      <span className="text-[10px] text-slate-400">(приватность)</span>
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    checked={currentSub.privacyHideContent}
                    disabled={busy}
                    onChange={() => void handleTogglePreference(currentSub, "privacyHideContent")}
                    className="h-4 w-4 accent-[#3390ec]"
                  />
                </label>

                <div className="pt-1">
                  <button
                    type="button"
                    data-testid="send-test-push-btn"
                    disabled={testBusy}
                    onClick={() => void handleSendTest()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/35 bg-sky-500/15 px-3 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-500/25 disabled:opacity-50 transition"
                  >
                    {testBusy ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Send className="h-3.5 w-3.5" />
                    )}
                    Отправить тестовое уведомление
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Установка PWA */}
          <div className="rounded-xl border border-white/[0.06] bg-[#1d2a38] p-3.5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <Smartphone className="h-4 w-4 shrink-0 text-sky-400" />
                <div>
                  <div className="text-xs font-semibold text-white">
                    Мобильное приложение (PWA)
                  </div>
                  <div className="text-[11px] text-slate-400">
                    {env.isStandalone
                      ? "Приложение уже запущено в режиме PWA"
                      : "Установите на экран телефона для полноэкранного режима без адресной строки"}
                  </div>
                </div>
              </div>

              {deferredInstallPrompt && !env.isStandalone && (
                <button
                  type="button"
                  data-testid="install-pwa-btn"
                  onClick={() => void onTriggerInstallPrompt()}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 transition"
                >
                  <Download className="h-3.5 w-3.5" />
                  Установить
                </button>
              )}
            </div>
          </div>

          {/* Подключённые устройства */}
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs font-semibold text-slate-300">
              <span>Подключённые устройства ({subscriptions.length})</span>
              {loading && <Loader2 className="h-3.5 w-3.5 animate-spin text-slate-400" />}
            </div>

            {subscriptions.length === 0 ? (
              <p className="rounded-xl border border-dashed border-white/[0.08] px-3 py-4 text-center text-xs text-slate-400">
                Нет подключённых push-устройств.
              </p>
            ) : (
              <div className="space-y-1.5">
                {subscriptions.map((sub) => {
                  const isCurrent = sub.endpoint === currentEndpoint;
                  return (
                    <div
                      key={sub.id}
                      data-testid={`push-device-${sub.id}`}
                      className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-[#1d2a38] px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-xs font-medium text-white">
                          <span className="truncate">{sub.deviceLabel}</span>
                          {isCurrent && (
                            <span className="rounded-full bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300">
                              Это устройство
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 text-[10px] text-slate-400">
                          Добавлено:{" "}
                          {new Date(sub.createdAt).toLocaleString("ru-RU", {
                            day: "2-digit",
                            month: "2-digit",
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                          {sub.privacyHideContent ? " • Скрытый текст" : ""}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleDeleteSubscription(sub)}
                        title="Удалить устройство"
                        aria-label={`Удалить ${sub.deviceLabel}`}
                        className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-500/15 hover:text-rose-300 transition"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
