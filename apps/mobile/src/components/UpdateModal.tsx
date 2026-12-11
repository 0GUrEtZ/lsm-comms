import { useEffect, useMemo, useState } from "react";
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
import { useAppTheme, type ThemePalette } from "../theme";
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
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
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
              <Pressable
                testID="update-later-btn"
                style={({ pressed }) => [styles.secondaryBtn, pressed && { opacity: 0.72 }]}
                onPress={onDismiss}
              >
                <Text style={styles.secondaryBtnText}>Позже</Text>
              </Pressable>
            )}

            {(phase === "available" || phase === "error") && (
              <Pressable
                testID="update-download-btn"
                style={({ pressed }) => [styles.primaryBtn, pressed && { opacity: 0.72 }]}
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
                style={({ pressed }) => [styles.primaryBtn, pressed && { opacity: 0.72 }]}
                onPress={() => void handleOpenPermSettings()}
              >
                <Text style={styles.primaryBtnText}>Открыть настройки Android</Text>
              </Pressable>
            )}

            {phase === "ready" && (
              <Pressable
                testID="update-install-btn"
                style={({ pressed }) => [styles.successBtn, pressed && { opacity: 0.72 }]}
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

const createStyles = (colors: ThemePalette) =>
  StyleSheet.create({
    backdrop: {
      flex: 1,
      backgroundColor: colors.backdrop,
      justifyContent: "center",
      padding: 20,
    },
    card: {
      backgroundColor: colors.surface,
      borderRadius: 18,
      padding: 18,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      gap: 12,
    },
    header: { flexDirection: "row", alignItems: "center", gap: 12 },
    iconWrap: {
      width: 44,
      height: 44,
      borderRadius: 12,
      backgroundColor: colors.primary,
      alignItems: "center",
      justifyContent: "center",
    },
    title: { color: colors.text, fontSize: 17, fontWeight: "700" },
    subtitle: { color: colors.textMuted, fontSize: 12, marginTop: 2 },
    badges: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
    badge: {
      backgroundColor: colors.primarySurface,
      borderRadius: 999,
      paddingHorizontal: 10,
      paddingVertical: 3,
    },
    badgeText: { color: colors.infoText, fontSize: 11, fontWeight: "600" },
    badgeWarn: { backgroundColor: colors.warningSurface },
    badgeWarnText: { color: colors.warningText },
    badgeOk: { backgroundColor: colors.successSurface },
    badgeOkText: { color: colors.successText },
    notesBox: {
      maxHeight: 140,
      backgroundColor: colors.bg,
      borderRadius: 10,
      padding: 10,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
    },
    notesText: { color: colors.text, fontSize: 12, lineHeight: 18 },
    progressWrap: { gap: 6 },
    progressHeader: { flexDirection: "row", justifyContent: "space-between", gap: 8 },
    progressLabel: { color: colors.textMuted, fontSize: 11 },
    bar: {
      height: 8,
      borderRadius: 999,
      backgroundColor: colors.surfaceAlt,
      overflow: "hidden",
    },
    barFill: {
      height: "100%",
      backgroundColor: colors.primary,
    },
    infoBox: {
      backgroundColor: colors.infoSurface,
      borderRadius: 10,
      padding: 10,
      borderWidth: 1,
      borderColor: colors.infoBorder,
    },
    infoText: { color: colors.infoText, fontSize: 12, lineHeight: 17 },
    errorBox: {
      backgroundColor: colors.dangerSurface,
      borderRadius: 10,
      padding: 10,
      borderWidth: 1,
      borderColor: colors.dangerBorder,
    },
    errorText: { color: colors.dangerText, fontSize: 12 },
    actions: { flexDirection: "row", gap: 8, justifyContent: "flex-end", marginTop: 4 },
    primaryBtn: {
      flex: 1,
      backgroundColor: colors.primary,
      borderRadius: 10,
      paddingVertical: 11,
      alignItems: "center",
      justifyContent: "center",
    },
    successBtn: {
      flex: 1,
      backgroundColor: colors.success,
      borderRadius: 10,
      paddingVertical: 11,
      alignItems: "center",
      justifyContent: "center",
    },
    primaryBtnText: { color: "#fff", fontSize: 13, fontWeight: "700" },
    secondaryBtn: {
      backgroundColor: colors.surfaceAlt,
      borderRadius: 10,
      paddingHorizontal: 16,
      paddingVertical: 11,
      alignItems: "center",
      justifyContent: "center",
    },
    secondaryBtnText: { color: colors.text, fontSize: 13, fontWeight: "600" },
  });