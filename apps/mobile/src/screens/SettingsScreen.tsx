import { useEffect, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { mobileApi } from "../api";
import { COLORS, getAvatarColor, getInitials } from "../theme";
import type { PublicUser } from "../types";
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
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void getAppVersionInfo().then((info) => {
      setAppVersionLabel(`v${info.versionName} (build ${info.versionCode})`);
    });
  }, []);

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
      const ok = await mobileApi.registerDeviceToken(serverUrl, token, {
        platform: "android_fcm",
        token: `rn-android-${user.id}`,
        deviceLabel: "Android Mobile App",
        appVersion,
      });
      setStatusMsg(
        ok
          ? "Устройство зарегистрировано на сервере."
          : "Сервер пока без эндпоинта /api/v1/devices/token (используется WebSocket).",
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
