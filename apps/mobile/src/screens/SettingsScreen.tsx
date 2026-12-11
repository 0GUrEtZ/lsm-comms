import { useEffect, useRef, useState } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import Constants, { ExecutionEnvironment } from "expo-constants";
import * as Notifications from "expo-notifications";
import { Ionicons } from "@expo/vector-icons";
import { MobileAgentAudioPlayer } from "../agentAudio";
import { mobileApi } from "../api";
import {
  DEFAULT_MOBILE_NOISE_SUPPRESSION_MODE,
  getNoiseSuppressionMode,
  saveNoiseSuppressionMode,
  type MobileNoiseSuppressionMode,
} from "../storage";
import { COLORS, getAvatarColor, getInitials } from "../theme";
import {
  findMobileTtsVoicePreset,
  getDefaultMobileVoiceForEngine,
  MOBILE_TTS_VOICES,
  type AgentPoolStatusDTO,
  type PublicUser,
  type TtsEngine,
} from "../types";
import { getAppVersionInfo, type MobileUpdateCheckResult } from "../updater";

interface SettingsScreenProps {
  serverUrl: string;
  token: string;
  user: PublicUser;
  socketConnected: boolean;
  onChangeServerUrl: (nextUrl: string) => Promise<void>;
  onCheckForUpdates: () => Promise<MobileUpdateCheckResult | null>;
  onLogout: () => void;
}

export function SettingsScreen({
  serverUrl,
  token,
  user,
  socketConnected,
  onChangeServerUrl,
  onCheckForUpdates,
  onLogout,
}: SettingsScreenProps) {
  const [urlInput, setUrlInput] = useState(serverUrl);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [updateStatusMsg, setUpdateStatusMsg] = useState<string | null>(null);
  const [appVersionLabel, setAppVersionLabel] = useState("v0.1.0 (build 1)");
  const [noiseMode, setNoiseMode] = useState<MobileNoiseSuppressionMode>(
    DEFAULT_MOBILE_NOISE_SUPPRESSION_MODE,
  );
  const [busy, setBusy] = useState(false);
  const [aiPool, setAiPool] = useState<AgentPoolStatusDTO | null>(null);
  const [poolBusy, setPoolBusy] = useState(false);
  const [ttsEngine, setTtsEngine] = useState<TtsEngine>("auto");
  const [ttsVoice, setTtsVoice] = useState<string>("ru_m5");
  const [ttsBusy, setTtsBusy] = useState(false);
  const [ttsMsg, setTtsMsg] = useState<string | null>(null);
  const previewPlayerRef = useRef<MobileAgentAudioPlayer | null>(null);

  useEffect(() => {
    void getAppVersionInfo().then((info) => {
      setAppVersionLabel(`v${info.versionName} (build ${info.versionCode})`);
    });
    void getNoiseSuppressionMode().then((mode) => {
      setNoiseMode(mode);
    });
    return () => {
      previewPlayerRef.current?.stop();
    };
  }, []);

  const handleSelectNoiseMode = async (mode: MobileNoiseSuppressionMode) => {
    setNoiseMode(mode);
    await saveNoiseSuppressionMode(mode);
  };

  useEffect(() => {
    if (user.role !== "admin") return;
    void mobileApi
      .getAdminAiPool(serverUrl, token)
      .then((res) => setAiPool(res.pool))
      .catch(() => {});
    void mobileApi
      .getAdminAiConfig(serverUrl, token)
      .then((res) => {
        if (res.config?.ttsEngine) setTtsEngine(res.config.ttsEngine as TtsEngine);
        if (res.config?.ttsVoice) setTtsVoice(res.config.ttsVoice);
      })
      .catch(() => {});
  }, [serverUrl, token, user.role]);

  const handleSaveTtsVoice = async () => {
    setTtsBusy(true);
    setTtsMsg(null);
    try {
      const res = await mobileApi.updateAdminAiConfig(serverUrl, token, {
        ttsEngine,
        ttsVoice,
      });
      setTtsEngine(res.config.ttsEngine as TtsEngine);
      setTtsVoice(res.config.ttsVoice);
      setTtsMsg("Голос Плюшкина сохранён.");
    } catch (err) {
      setTtsMsg(err instanceof Error ? err.message : "Ошибка сохранения голоса");
    } finally {
      setTtsBusy(false);
    }
  };

  const handlePreviewTtsVoice = async () => {
    setTtsBusy(true);
    setTtsMsg("Синтез тестовой фразы...");
    try {
      const res = await mobileApi.testAdminAiTts(serverUrl, token, {
        ttsEngine,
        ttsVoice,
      });
      if (!res.ok) {
        setTtsMsg(res.error || "Ошибка синтеза TTS");
        return;
      }
      if (!previewPlayerRef.current) {
        previewPlayerRef.current = new MobileAgentAudioPlayer();
      }
      previewPlayerRef.current.play({
        meetingId: "preview",
        sessionId: "preview",
        speechId: `preview-${Date.now()}`,
        agentName: "Плюшкин",
        text: res.spokenText || "Привет! Я Плюшкин. Голос настроен и работает без задержек.",
        priority: "direct",
        ttsEngine: res.ttsEngine ?? ttsEngine,
        audioBase64: res.audioBase64 ?? null,
        audioMimeType: res.audioMimeType ?? null,
        createdAt: new Date().toISOString(),
      });
      setTtsMsg(
        `Готово (${res.ttsEngine || ttsEngine} · ${res.voiceUsed || res.voice || ttsVoice} · ${res.latencyMs ?? 0} мс)`,
      );
    } catch (err) {
      setTtsMsg(err instanceof Error ? err.message : "Не удалось прослушать голос");
    } finally {
      setTtsBusy(false);
    }
  };

  const handleScalePool = async (action: "scale_up" | "scale_down") => {
    setPoolBusy(true);
    try {
      const res = await mobileApi.scaleAdminAiPool(serverUrl, token, action);
      setAiPool(res.pool);
    } catch {
      // ignore transient
    } finally {
      setPoolBusy(false);
    }
  };

  const appVersion = appVersionLabel;

  const handleSaveUrl = async () => {
    setBusy(true);
    setStatusMsg(null);
    try {
      await onChangeServerUrl(urlInput);
      setStatusMsg("Сервер обновлён.");
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Ошибка сохранения URL");
    } finally {
      setBusy(false);
    }
  };

  const handleRegisterDevice = async () => {
    setBusy(true);
    setStatusMsg(null);
    try {
      if (Platform.OS === "android") {
        await Notifications.setNotificationChannelAsync("default", {
          name: "LSM.Comms",
          importance: Notifications.AndroidImportance.MAX,
        }).catch(() => {});
      }

      const isPermGranted = (perms: Notifications.NotificationPermissionsStatus) =>
        perms.granted ||
        perms.status === "granted" ||
        perms.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL;

      let perms = await Notifications.getPermissionsAsync();
      if (!isPermGranted(perms)) {
        perms = await Notifications.requestPermissionsAsync({
          ios: {
            allowAlert: true,
            allowBadge: true,
            allowSound: true,
          },
        });
      }

      if (!isPermGranted(perms)) {
        setStatusMsg(
          "Разрешение на уведомления не выдано. Включите их в настройках системы.",
        );
        return;
      }

      const platform: "android_fcm" | "ios_apns" =
        Platform.OS === "ios" ? "ios_apns" : "android_fcm";
      const baseDeviceLabel = Platform.OS === "ios" ? "iOS Mobile App" : "Android Mobile App";
      const isExpoGoOrDev =
        __DEV__ || Constants.executionEnvironment === ExecutionEnvironment.StoreClient;

      let resolvedToken: string | null = null;
      let tokenKind = "";
      let pushErrorReason = "";

      try {
        const devicePush = await Notifications.getDevicePushTokenAsync();
        if (typeof devicePush?.data === "string" && devicePush.data.trim().length >= 8) {
          resolvedToken = devicePush.data.trim();
          tokenKind = Platform.OS === "ios" ? "APNs" : "FCM";
        }
      } catch (err) {
        pushErrorReason = err instanceof Error ? err.message : "device push unavailable";
      }

      if (!resolvedToken) {
        try {
          const extra = Constants.expoConfig?.extra as
            | { eas?: { projectId?: string } }
            | undefined;
          const projectId = extra?.eas?.projectId ?? Constants.easConfig?.projectId;
          const expoPush = await Notifications.getExpoPushTokenAsync(
            projectId ? { projectId } : undefined,
          );
          if (typeof expoPush?.data === "string" && expoPush.data.trim().length >= 8) {
            resolvedToken = expoPush.data.trim();
            tokenKind = "Expo Push";
          }
        } catch (err) {
          if (!pushErrorReason) {
            pushErrorReason = err instanceof Error ? err.message : "expo push unavailable";
          }
        }
      }

      if (resolvedToken) {
        const ok = await mobileApi.registerDeviceToken(serverUrl, token, {
          platform,
          token: resolvedToken,
          deviceLabel: baseDeviceLabel,
          appVersion,
        });
        setStatusMsg(
          ok
            ? `Устройство зарегистрировано на сервере (${tokenKind}).`
            : "Сервер пока без эндпоинта /api/v1/devices/token (используется WebSocket).",
        );
        return;
      }

      if (isExpoGoOrDev) {
        const fallbackToken = `dev-fallback-${Platform.OS}-${user.id}`;
        const ok = await mobileApi.registerDeviceToken(serverUrl, token, {
          platform,
          token: fallbackToken,
          deviceLabel: `${baseDeviceLabel} [dev-fallback]`,
          appVersion,
        });
        setStatusMsg(
          ok
            ? `Push-токен ОС не получен (${pushErrorReason || "dev/Expo Go"}). Зарегистрирован временный dev-fallback — вызовы доставляются через WebSocket.`
            : "Push-токен недоступен в dev/Expo Go; сервер без /api/v1/devices/token (используется WebSocket).",
        );
        return;
      }

      setStatusMsg(
        `Не удалось получить push-токен ОС (${pushErrorReason || "push credentials не настроены"}). Входящие звонки работают через WebSocket.`,
      );
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Не удалось зарегистрировать устройство");
    } finally {
      setBusy(false);
    }
  };

  const handleCheckUpdates = async () => {
    setBusy(true);
    setUpdateStatusMsg("Проверка обновлений...");
    try {
      const res = await onCheckForUpdates();
      if (!res) {
        setUpdateStatusMsg("Не удалось проверить обновления.");
      } else if (!res.supported) {
        setUpdateStatusMsg("Сервер пока не поддерживает эндпоинт обновлений.");
      } else if (res.updateAvailable && res.latest) {
        setUpdateStatusMsg(`Доступна новая версия v${res.latest.version}!`);
      } else {
        setUpdateStatusMsg(`Установлена актуальная версия (${appVersionLabel}).`);
      }
    } catch (err) {
      setUpdateStatusMsg(err instanceof Error ? err.message : "Ошибка проверки обновлений");
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <View style={styles.profileCard}>
        <View style={[styles.avatar, { backgroundColor: getAvatarColor(user.displayName) }]}>
          <Text style={styles.avatarText}>{getInitials(user.displayName)}</Text>
        </View>
        <View style={{ flex: 1 }}>
          <Text style={styles.name}>{user.displayName}</Text>
          <Text style={styles.email}>{user.email || "Сотрудник"}</Text>
          <View style={styles.badges}>
            <View style={styles.roleBadge}>
              <Text style={styles.roleText}>
                {user.role === "admin" ? "Администратор" : "Сотрудник"}
              </Text>
            </View>
            <View style={[styles.connBadge, !socketConnected && styles.connBadgeOff]}>
              <Text style={styles.connText}>
                {socketConnected ? "Socket.IO подключен" : "Переподключение..."}
              </Text>
            </View>
          </View>
        </View>
      </View>

      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Сервер LSM.Comms</Text>
        <TextInput
          style={styles.input}
          value={urlInput}
          onChangeText={setUrlInput}
          autoCapitalize="none"
          autoCorrect={false}
        />
        <Pressable
          style={[styles.primaryBtn, busy && { opacity: 0.6 }]}
          disabled={busy}
          onPress={() => void handleSaveUrl()}
        >
          <Text style={styles.primaryBtnText}>Сохранить и переподключиться</Text>
        </Pressable>
      </View>

      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Микрофон и шумоподавление</Text>
        <View style={{ flexDirection: "row", gap: 8 }}>
          {(
            [
              { id: "off", label: "Выкл" },
              { id: "standard", label: "Стандарт" },
              { id: "enhanced", label: "Усиленный" },
            ] as const
          ).map((item) => {
            const active = noiseMode === item.id;
            return (
              <Pressable
                key={item.id}
                testID={`settings-ns-${item.id}`}
                style={[
                  styles.secondaryBtn,
                  {
                    flex: 1,
                    paddingVertical: 9,
                    paddingHorizontal: 6,
                    backgroundColor: active ? "rgba(16,185,129,0.2)" : COLORS.bg,
                    borderColor: active ? "rgba(52,211,153,0.65)" : COLORS.surfaceBorder,
                  },
                ]}
                onPress={() => void handleSelectNoiseMode(item.id)}
              >
                <Text
                  style={[
                    styles.secondaryBtnText,
                    { fontSize: 12, color: active ? "#6ee7b7" : COLORS.text },
                  ]}
                >
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <Text style={styles.metaText}>
          {noiseMode === "off"
            ? "Без фильтрации — чистый сигнал микрофона."
            : noiseMode === "standard"
              ? "Встроенное шумоподавление WebRTC для повседневных звонков."
              : "Аппаратная изоляция голоса ОС (Voice Isolation + режим голосовой связи)."}
        </Text>
      </View>

      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Устройство и уведомления</Text>
        <Pressable
          style={styles.secondaryBtn}
          disabled={busy}
          onPress={() => void handleRegisterDevice()}
        >
          <Ionicons name="notifications-outline" size={18} color={COLORS.text} />
          <Text style={styles.secondaryBtnText}>Зарегистрировать устройство на сервере</Text>
        </Pressable>
        {statusMsg && <Text style={styles.statusMsg}>{statusMsg}</Text>}
      </View>

      {user.role === "admin" && (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Голос Плюшкина (TTS)</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {(
              [
                { id: "auto", label: "Авто" },
                { id: "teratts_v2", label: "TeraTTSv2" },
                { id: "silero_v5", label: "Silero v5" },
                { id: "piper", label: "Piper" },
                { id: "edge_neural", label: "Edge" },
              ] as const
            ).map((eng) => {
              const active = ttsEngine === eng.id;
              return (
                <Pressable
                  key={eng.id}
                  testID={`settings-tts-engine-${eng.id}`}
                  style={[
                    styles.secondaryBtn,
                    {
                      paddingVertical: 7,
                      paddingHorizontal: 10,
                      backgroundColor: active ? "rgba(124,58,237,0.28)" : COLORS.bg,
                      borderWidth: 1,
                      borderColor: active ? "#a78bfa" : COLORS.surfaceBorder,
                    },
                  ]}
                  onPress={() => {
                    const nextEng = eng.id as TtsEngine;
                    setTtsEngine(nextEng);
                    const cur = findMobileTtsVoicePreset(ttsVoice);
                    if (
                      nextEng !== "auto" &&
                      cur &&
                      cur.engine !== nextEng
                    ) {
                      setTtsVoice(getDefaultMobileVoiceForEngine(nextEng));
                    }
                  }}
                >
                  <Text
                    style={[
                      styles.secondaryBtnText,
                      { fontSize: 11.5, color: active ? "#ede9fe" : COLORS.text },
                    ]}
                  >
                    {eng.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {MOBILE_TTS_VOICES.filter((v) =>
              ttsEngine === "auto"
                ? v.engine === "teratts_v2" || v.engine === "silero_v5"
                : v.engine === ttsEngine,
            ).map((v) => {
              const selected = ttsVoice.toLowerCase() === v.id.toLowerCase();
              return (
                <Pressable
                  key={v.id}
                  testID={`settings-tts-voice-${v.id}`}
                  style={[
                    styles.secondaryBtn,
                    {
                      paddingVertical: 7,
                      paddingHorizontal: 10,
                      backgroundColor: selected ? "rgba(16,185,129,0.2)" : COLORS.bg,
                      borderWidth: 1,
                      borderColor: selected ? "rgba(52,211,153,0.65)" : COLORS.surfaceBorder,
                    },
                  ]}
                  onPress={() => setTtsVoice(v.id)}
                >
                  <Text
                    style={[
                      styles.secondaryBtnText,
                      { fontSize: 11.5, color: selected ? "#a7f3d0" : COLORS.text },
                    ]}
                  >
                    {v.shortLabel}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {(() => {
            const preset = findMobileTtsVoicePreset(ttsVoice);
            if (!preset) return null;
            return (
              <Text style={styles.metaText}>
                {Math.round(preset.sampleRateHz / 100) / 10} кГц · {preset.licenseNote}
              </Text>
            );
          })()}

          <View style={{ flexDirection: "row", gap: 8 }}>
            <Pressable
              style={[styles.secondaryBtn, { flex: 1 }, ttsBusy && { opacity: 0.5 }]}
              disabled={ttsBusy}
              onPress={() => void handlePreviewTtsVoice()}
            >
              <Ionicons name="volume-high-outline" size={17} color="#c4b5fd" />
              <Text style={styles.secondaryBtnText}>Прослушать</Text>
            </Pressable>
            <Pressable
              style={[styles.primaryBtn, { flex: 1 }, ttsBusy && { opacity: 0.5 }]}
              disabled={ttsBusy}
              onPress={() => void handleSaveTtsVoice()}
            >
              <Text style={styles.primaryBtnText}>Сохранить голос</Text>
            </Pressable>
          </View>
          {ttsMsg && <Text style={styles.statusMsg}>{ttsMsg}</Text>}
        </View>
      )}

      {user.role === "admin" && aiPool && (
        <View style={styles.section}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Text style={styles.sectionTitle}>Пул ИИ-агента «Плюшкин»</Text>
            <View
              style={[
                styles.connBadge,
                !aiPool.available && styles.connBadgeOff,
              ]}
            >
              <Text style={styles.connText}>
                {aiPool.available ? "Онлайн" : "Оффлайн"}
              </Text>
            </View>
          </View>
          <Text style={styles.metaText}>
            {aiPool.available
              ? `Воркеров: ${aiPool.activeWorkers}/${aiPool.maxWorkers} • Встреч: ${aiPool.totalActiveSessions}/${aiPool.totalCapacity} (${aiPool.utilizationPct}%) • ${aiPool.totalMemoryRssMb} МБ RAM`
              : `Сервис воркеров недоступен${aiPool.error ? `: ${aiPool.error}` : ""}`}
          </Text>
          {aiPool.available && (
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Pressable
                style={[styles.secondaryBtn, { flex: 1 }, poolBusy && { opacity: 0.5 }]}
                disabled={poolBusy || aiPool.activeWorkers <= aiPool.minWorkers}
                onPress={() => void handleScalePool("scale_down")}
              >
                <Ionicons name="remove-circle-outline" size={18} color={COLORS.text} />
                <Text style={styles.secondaryBtnText}>-1 воркер</Text>
              </Pressable>
              <Pressable
                style={[styles.primaryBtn, { flex: 1 }, poolBusy && { opacity: 0.5 }]}
                disabled={poolBusy || aiPool.activeWorkers >= aiPool.maxWorkers}
                onPress={() => void handleScalePool("scale_up")}
              >
                <Text style={styles.primaryBtnText}>+1 Плюшкин</Text>
              </Pressable>
            </View>
          )}
        </View>
      )}

      <View style={styles.section}>
        <Text style={styles.metaText}>Версия приложения: LSM.Comms Mobile {appVersion}</Text>
        <Pressable
          testID="settings-check-updates-btn"
          style={styles.secondaryBtn}
          disabled={busy}
          onPress={() => void handleCheckUpdates()}
        >
          <Ionicons name="cloud-download-outline" size={18} color={COLORS.primary} />
          <Text style={styles.secondaryBtnText}>Проверить обновления</Text>
        </Pressable>
        {updateStatusMsg && <Text style={styles.statusMsg}>{updateStatusMsg}</Text>}
        <Pressable testID="settings-logout-btn" style={styles.logoutBtn} onPress={onLogout}>
          <Ionicons name="log-out-outline" size={18} color="#fecdd3" />
          <Text style={styles.logoutText}>Выйти из аккаунта</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bg },
  content: { padding: 14, gap: 14 },
  profileCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    backgroundColor: COLORS.surface,
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
    borderColor: COLORS.surfaceBorder,
  },
  avatar: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: "center",
    justifyContent: "center",
  },
  avatarText: { color: "#fff", fontSize: 19, fontWeight: "700" },
  name: { color: COLORS.text, fontSize: 17, fontWeight: "700" },
  email: { color: COLORS.textMuted, fontSize: 12, marginTop: 2 },
  badges: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 8 },
  roleBadge: {
    backgroundColor: "rgba(139,92,246,0.2)",
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  roleText: { color: "#ddd6fe", fontSize: 10, fontWeight: "600" },
  connBadge: {
    backgroundColor: "rgba(16,185,129,0.2)",
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  connBadgeOff: { backgroundColor: "rgba(245,158,11,0.2)" },
  connText: { color: "#a7f3d0", fontSize: 10, fontWeight: "600" },
  section: {
    backgroundColor: COLORS.surface,
    borderRadius: 16,
    padding: 14,
    borderWidth: 1,
    borderColor: COLORS.surfaceBorder,
    gap: 10,
  },
  sectionTitle: { color: COLORS.text, fontSize: 14, fontWeight: "700" },
  input: {
    backgroundColor: COLORS.surfaceAlt,
    color: COLORS.text,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 13,
  },
  primaryBtn: {
    backgroundColor: COLORS.primary,
    borderRadius: 10,
    paddingVertical: 11,
    alignItems: "center",
  },
  primaryBtnText: { color: "#fff", fontSize: 13, fontWeight: "600" },
  secondaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: COLORS.surfaceAlt,
    borderRadius: 10,
    paddingVertical: 11,
  },
  secondaryBtnText: { color: COLORS.text, fontSize: 13, fontWeight: "500" },
  statusMsg: { color: "#7dd3fc", fontSize: 12 },
  metaText: { color: COLORS.textMuted, fontSize: 12 },
  logoutBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: "rgba(244,63,94,0.16)",
    borderWidth: 1,
    borderColor: "rgba(244,63,94,0.35)",
    borderRadius: 10,
    paddingVertical: 11,
  },
  logoutText: { color: "#fecdd3", fontSize: 14, fontWeight: "600" },
});
