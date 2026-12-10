import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { COLORS } from "../theme";
import type { ClientReleaseDTO } from "../types";
import {
  canInstallPackages,
  downloadMobileUpdate,
  installMobileApk,
  openInstallPermissionSettings,
  type DownloadProgress,
} from "../updater";

interface UpdateModalProps {
  visible: boolean;
  serverUrl: string;
  currentVersion: string;
  currentBuild: number;
  release: ClientReleaseDTO | null;
  mandatory: boolean;
  onDismiss: () => void;
}

type ModalPhase =
  | "available"
  | "downloading"
  | "permission_needed"
  | "ready"
  | "error";

function formatMb(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 МБ";
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

export function UpdateModal({
  visible,
  serverUrl,
  currentVersion,
  currentBuild,
  release,
  mandatory,
  onDismiss,
}: UpdateModalProps) {
  const [phase, setPhase] = useState<ModalPhase>("available");
  const [progress, setProgress] = useState<DownloadProgress>({
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 0,
  });
  const [downloadedPath, setDownloadedPath] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) return;
    setPhase("available");
    setErrorMsg(null);
    setProgress({ downloadedBytes: 0, totalBytes: release?.sizeBytes ?? 0, percent: 0 });
    setDownloadedPath(null);
  }, [visible, release?.id, release?.sizeBytes]);

  useEffect(() => {
    if (!visible || phase !== "permission_needed" || !downloadedPath) return;
    const sub = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") {
        void canInstallPackages().then((allowed) => {
          if (allowed) {
            setPhase("ready");
            void installMobileApk(downloadedPath).catch((err) => {
              setPhase("error");
              setErrorMsg(err instanceof Error ? err.message : "Не удалось запустить установщик");
            });
          }
        });
      }
    });
    return () => sub.remove();
  }, [visible, phase, downloadedPath]);

  if (!release) return null;

  const handleDownloadAndInstall = async () => {
    setPhase("downloading");
    setErrorMsg(null);
    setProgress({ downloadedBytes: 0, totalBytes: release.sizeBytes, percent: 0 });

    try {
      const result = await downloadMobileUpdate(serverUrl, release, (p) => {
        setProgress(p);
      });
      setDownloadedPath(result.filePath);

      const allowed = await canInstallPackages();
      if (!allowed) {
        setPhase("permission_needed");
        return;
      }

      setPhase("ready");
      await installMobileApk(result.filePath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Не удалось скачать обновление";
      if (msg.includes("INSTALL_PERMISSION_REQUIRED")) {
        setPhase("permission_needed");
        return;
      }
      setPhase("error");
      setErrorMsg(msg);
    }
  };

  const handleInstallReady = async () => {
    if (!downloadedPath) return;
    try {
      const allowed = await canInstallPackages();
      if (!allowed) {
        setPhase("permission_needed");
        return;
      }
      await installMobileApk(downloadedPath);
    } catch (err) {
      setPhase("error");
      setErrorMsg(err instanceof Error ? err.message : "Не удалось запустить установку");
    }
  };

  const handleOpenPermSettings = async () => {
    try {
      await openInstallPermissionSettings();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Не удалось открыть настройки Android");
    }
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={() => { if (!mandatory) onDismiss(); }}>
      <View style={styles.backdrop}>
        <View style={styles.card}>
          <View style={styles.header}>
            <View style={styles.iconWrap}>
              <Ionicons name="cloud-download-outline" size={24} color="#fff" />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.title}>Обновление LSM.Comms</Text>
              <Text style={styles.subtitle}>
                v{currentVersion} (build {currentBuild}) → v{release.version} (build{" "}
                {release.versionCode})
              </Text>
            </View>
          </View>

          <View style={styles.badges}>
            <View style={styles.badge}>
              <Text style={styles.badgeText}>{formatMb(release.sizeBytes)}</Text>
            </View>
            {mandatory && (
              <View style={[styles.badge, styles.badgeWarn]}>
                <Text style={[styles.badgeText, styles.badgeWarnText]}>Обязательное</Text>
              </View>
            )}
            {(phase === "ready" || phase === "permission_needed") && (
              <View style={[styles.badge, styles.badgeOk]}>
                <Text style={[styles.badgeText, styles.badgeOkText]}>SHA-256 подтверждён</Text>
              </View>
            )}
          </View>

          {Boolean(release.releaseNotes) && (
            <ScrollView style={styles.notesBox}>
              <Text style={styles.notesText}>{release.releaseNotes}</Text>
            </ScrollView>
          )}

          {phase === "downloading" && (
            <View style={styles.progressWrap}>
              <View style={styles.progressHeader}>
                <Text style={styles.progressLabel}>
                  Загрузка и проверка SHA-256...
                </Text>
                <Text style={styles.progressLabel}>
                  {formatMb(progress.downloadedBytes)} /{" "}
                  {formatMb(progress.totalBytes || release.sizeBytes)} ({progress.percent}%)
                </Text>
              </View>
              <View style={styles.bar}>
                <View style={[styles.barFill, { width: `${progress.percent}%` }]} />
              </View>
            </View>
          )}

          {phase === "permission_needed" && (
            <View style={styles.infoBox}>
              <Text style={styles.infoText}>
                Файл APK скачан и проверен по SHA-256. Разрешите «Установку неизвестных приложений»
                для LSM.Comms в настройках Android, затем вернитесь — установка начнётся автоматически.
              </Text>
            </View>
          )}

          {phase === "error" && errorMsg && (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>{errorMsg}</Text>
            </View>
          )}

          <View style={styles.actions}>
            {!mandatory && phase !== "downloading" && (
              <Pressable testID="update-later-btn" style={styles.secondaryBtn} onPress={onDismiss}>
                <Text style={styles.secondaryBtnText}>Позже</Text>
              </Pressable>
            )}

            {(phase === "available" || phase === "error") && (
              <Pressable
                testID="update-download-btn"
                style={styles.primaryBtn}
                onPress={() => void handleDownloadAndInstall()}
              >
                <Text style={styles.primaryBtnText}>
                  {phase === "error" ? "Повторить загрузку" : "Скачать и установить"}
                </Text>
              </Pressable>
            )}

            {phase === "downloading" && (
              <View style={[styles.primaryBtn, { opacity: 0.75 }]}>
                <ActivityIndicator color="#fff" size="small" />
              </View>
            )}

            {phase === "permission_needed" && (
              <Pressable
                testID="update-permission-btn"
                style={styles.primaryBtn}
                onPress={() => void handleOpenPermSettings()}
              >
                <Text style={styles.primaryBtnText}>Открыть настройки Android</Text>
              </Pressable>
            )}

            {phase === "ready" && (
              <Pressable
                testID="update-install-btn"
                style={styles.successBtn}
                onPress={() => void handleInstallReady()}
              >
                <Text style={styles.primaryBtnText}>Установить обновление</Text>
              </Pressable>
            )}
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.72)",
    justifyContent: "center",
    padding: 20,
  },
  card: {
    backgroundColor: COLORS.surface,
    borderRadius: 18,
    padding: 18,
    borderWidth: 1,
    borderColor: COLORS.surfaceBorder,
    gap: 12,
  },
  header: { flexDirection: "row", alignItems: "center", gap: 12 },
  iconWrap: {
    width: 44,
    height: 44,
    borderRadius: 12,
    backgroundColor: COLORS.primary,
    alignItems: "center",
    justifyContent: "center",
  },
  title: { color: COLORS.text, fontSize: 17, fontWeight: "700" },
  subtitle: { color: COLORS.textMuted, fontSize: 12, marginTop: 2 },
  badges: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  badge: {
    backgroundColor: "rgba(51,144,236,0.16)",
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  badgeText: { color: "#7dd3fc", fontSize: 11, fontWeight: "600" },
  badgeWarn: { backgroundColor: "rgba(245,158,11,0.18)" },
  badgeWarnText: { color: "#fcd34d" },
  badgeOk: { backgroundColor: "rgba(16,185,129,0.18)" },
  badgeOkText: { color: "#6ee7b7" },
  notesBox: {
    maxHeight: 140,
    backgroundColor: COLORS.bg,
    borderRadius: 10,
    padding: 10,
    borderWidth: 1,
    borderColor: COLORS.surfaceBorder,
  },
  notesText: { color: COLORS.text, fontSize: 12, lineHeight: 18 },
  progressWrap: { gap: 6 },
  progressHeader: { flexDirection: "row", justifyContent: "space-between", gap: 8 },
  progressLabel: { color: COLORS.textMuted, fontSize: 11 },
  bar: {
    height: 8,
    borderRadius: 999,
    backgroundColor: COLORS.surfaceAlt,
    overflow: "hidden",
  },
  barFill: {
    height: "100%",
    backgroundColor: COLORS.primary,
  },
  infoBox: {
    backgroundColor: "rgba(51,144,236,0.14)",
    borderRadius: 10,
    padding: 10,
    borderWidth: 1,
    borderColor: "rgba(51,144,236,0.35)",
  },
  infoText: { color: "#bae6fd", fontSize: 12, lineHeight: 17 },
  errorBox: {
    backgroundColor: "rgba(244,63,94,0.16)",
    borderRadius: 10,
    padding: 10,
    borderWidth: 1,
    borderColor: "rgba(244,63,94,0.35)",
  },
  errorText: { color: "#fecdd3", fontSize: 12 },
  actions: { flexDirection: "row", gap: 8, justifyContent: "flex-end", marginTop: 4 },
  primaryBtn: {
    flex: 1,
    backgroundColor: COLORS.primary,
    borderRadius: 10,
    paddingVertical: 11,
    alignItems: "center",
    justifyContent: "center",
  },
  successBtn: {
    flex: 1,
    backgroundColor: COLORS.success,
    borderRadius: 10,
    paddingVertical: 11,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryBtnText: { color: "#fff", fontSize: 13, fontWeight: "700" },
  secondaryBtn: {
    backgroundColor: COLORS.surfaceAlt,
    borderRadius: 10,
    paddingHorizontal: 16,
    paddingVertical: 11,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryBtnText: { color: COLORS.text, fontSize: 13, fontWeight: "600" },
});