import { useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { mobileApi } from "../api";
import { DEFAULT_SERVER_URL, normalizeServerUrl } from "../storage";
import { useAppTheme, type ThemePalette } from "../theme";
import type { PublicUser } from "../types";

interface AuthScreenProps {
  initialServerUrl: string;
  onAuthenticated: (payload: { serverUrl: string; token: string; user: PublicUser }) => void;
}

export function AuthScreen({ initialServerUrl, onAuthenticated }: AuthScreenProps) {
  const insets = useSafeAreaInsets();
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const scrollRef = useRef<ScrollView>(null);

  const [mode, setMode] = useState<"login" | "register">("login");
  const [serverUrl, setServerUrl] = useState(initialServerUrl || DEFAULT_SERVER_URL);
  const [serverExpanded, setServerExpanded] = useState(false);
  const [serverStatus, setServerStatus] = useState<string | null>(null);

  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleProbeServer = async () => {
    setError(null);
    setServerStatus("Проверка сервера...");
    try {
      const normalized = normalizeServerUrl(serverUrl);
      setServerUrl(normalized);
      await mobileApi.getAuthProviders(normalized);
      setServerStatus(`Сервер доступен (${normalized})`);
    } catch (err) {
      setServerStatus(null);
      setError(err instanceof Error ? err.message : "Сервер недоступен");
    }
  };

  const handleSubmit = async () => {
    setError(null);
    let normalizedUrl: string;
    try {
      normalizedUrl = normalizeServerUrl(serverUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Некорректный URL сервера");
      return;
    }

    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !password) {
      setError("Введите email и пароль");
      return;
    }
    if (mode === "register") {
      if (displayName.trim().length < 2) {
        setError("Укажите имя (минимум 2 символа)");
        return;
      }
      if (password.length < 8) {
        setError("Пароль должен содержать минимум 8 символов");
        return;
      }
      if (password !== confirmPassword) {
        setError("Пароли не совпадают");
        return;
      }
    }

    setLoading(true);
    try {
      const res =
        mode === "login"
          ? await mobileApi.login(normalizedUrl, { email: cleanEmail, password })
          : await mobileApi.register(normalizedUrl, {
              email: cleanEmail,
              password,
              displayName: displayName.trim(),
            });
      onAuthenticated({
        serverUrl: normalizedUrl,
        token: res.token,
        user: res.user,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Ошибка авторизации");
    } finally {
      setLoading(false);
    }
  };

  const scrollToServerBox = () => {
    setTimeout(() => {
      scrollRef.current?.scrollToEnd({ animated: true });
    }, 140);
  };

  return (
    <KeyboardAvoidingView
      style={styles.flex}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
      keyboardVerticalOffset={Platform.OS === "ios" ? insets.top : 0}
    >
      <ScrollView
        ref={scrollRef}
        contentContainerStyle={[
          styles.container,
          { paddingBottom: Math.max(24, insets.bottom + 16) },
        ]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.card}>
          <View style={styles.brandRow}>
            <View style={styles.logoBox}>
              <Ionicons name="videocam" size={24} color="#fff" />
            </View>
            <View>
              <Text style={styles.title}>LSM.Comms</Text>
              <Text style={styles.subtitle}>Корпоративные ВКС, чаты и звонки</Text>
            </View>
          </View>

          <View style={styles.tabRow}>
            <Pressable
              testID="auth-tab-login"
              style={({ pressed }) => [
                styles.tabBtn,
                mode === "login" && styles.tabBtnActive,
                pressed && { opacity: 0.72 },
              ]}
              onPress={() => {
                setMode("login");
                setError(null);
              }}
            >
              <Text style={[styles.tabText, mode === "login" && styles.tabTextActive]}>Вход</Text>
            </Pressable>
            <Pressable
              testID="auth-tab-register"
              style={({ pressed }) => [
                styles.tabBtn,
                mode === "register" && styles.tabBtnActive,
                pressed && { opacity: 0.72 },
              ]}
              onPress={() => {
                setMode("register");
                setError(null);
              }}
            >
              <Text style={[styles.tabText, mode === "register" && styles.tabTextActive]}>
                Регистрация
              </Text>
            </Pressable>
          </View>

          {error && (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>{error}</Text>
            </View>
          )}
          {serverStatus && (
            <View style={styles.okBox}>
              <Text style={styles.okText}>{serverStatus}</Text>
            </View>
          )}

          {mode === "register" && (
            <TextInput
              testID="auth-name-input"
              style={styles.input}
              placeholder="Имя и фамилия"
              placeholderTextColor={colors.textDim}
              value={displayName}
              onChangeText={setDisplayName}
              autoCapitalize="words"
            />
          )}

          <TextInput
            testID="auth-email-input"
            style={styles.input}
            placeholder="name@company.local"
            placeholderTextColor={colors.textDim}
            value={email}
            onChangeText={setEmail}
            autoCapitalize="none"
            keyboardType="email-address"
          />

          <TextInput
            testID="auth-password-input"
            style={styles.input}
            placeholder="Пароль"
            placeholderTextColor={colors.textDim}
            value={password}
            onChangeText={setPassword}
            secureTextEntry
          />

          {mode === "register" && (
            <TextInput
              testID="auth-confirm-password-input"
              style={styles.input}
              placeholder="Повторите пароль"
              placeholderTextColor={colors.textDim}
              value={confirmPassword}
              onChangeText={setConfirmPassword}
              secureTextEntry
            />
          )}

          <Pressable
            testID="auth-submit-btn"
            style={({ pressed }) => [
              styles.submitBtn,
              loading && styles.disabledBtn,
              pressed && { opacity: 0.72 },
            ]}
            disabled={loading}
            onPress={() => void handleSubmit()}
          >
            {loading ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text style={styles.submitText}>
                {mode === "login" ? "Войти" : "Создать аккаунт"}
              </Text>
            )}
          </Pressable>

          <Pressable
            testID="auth-toggle-server-btn"
            hitSlop={8}
            style={({ pressed }) => [styles.serverToggle, pressed && { opacity: 0.72 }]}
            onPress={() => {
              setServerExpanded((v) => {
                const next = !v;
                if (next) scrollToServerBox();
                return next;
              });
            }}
          >
            <Ionicons name="server-outline" size={14} color={colors.textMuted} />
            <Text style={styles.serverToggleText} numberOfLines={1}>
              Сервер: {serverUrl}
            </Text>
            <Ionicons
              name={serverExpanded ? "chevron-up" : "chevron-down"}
              size={14}
              color={colors.textMuted}
            />
          </Pressable>

          {serverExpanded && (
            <View style={styles.serverBox}>
              <TextInput
                testID="auth-server-url-input"
                style={[styles.input, { marginBottom: 8 }]}
                placeholder="https://comms.countryclub.dev"
                placeholderTextColor={colors.textDim}
                value={serverUrl}
                onChangeText={setServerUrl}
                onFocus={scrollToServerBox}
                autoCapitalize="none"
                autoCorrect={false}
              />
              <View style={styles.presetRow}>
                <Pressable
                  hitSlop={8}
                  style={({ pressed }) => [styles.presetChip, pressed && { opacity: 0.72 }]}
                  onPress={() => setServerUrl(DEFAULT_SERVER_URL)}
                >
                  <Text style={styles.presetText}>Пилот</Text>
                </Pressable>
                <Pressable
                  hitSlop={8}
                  style={({ pressed }) => [styles.presetChip, pressed && { opacity: 0.72 }]}
                  onPress={() => setServerUrl("http://10.0.2.2:4000")}
                >
                  <Text style={styles.presetText}>Эмулятор (10.0.2.2)</Text>
                </Pressable>
                <Pressable
                  hitSlop={8}
                  style={({ pressed }) => [styles.presetChip, pressed && { opacity: 0.72 }]}
                  onPress={() => void handleProbeServer()}
                >
                  <Text style={styles.presetText}>Проверить</Text>
                </Pressable>
              </View>
            </View>
          )}
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const createStyles = (colors: ThemePalette) =>
  StyleSheet.create({
    flex: { flex: 1, backgroundColor: colors.bg },
    container: {
      flexGrow: 1,
      justifyContent: "center",
      padding: 20,
      backgroundColor: colors.bg,
    },
    card: {
      backgroundColor: colors.surface,
      borderRadius: 18,
      padding: 20,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
    },
    brandRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      marginBottom: 18,
    },
    logoBox: {
      width: 44,
      height: 44,
      borderRadius: 12,
      backgroundColor: colors.primary,
      alignItems: "center",
      justifyContent: "center",
    },
    title: { color: colors.text, fontSize: 20, fontWeight: "700" },
    subtitle: { color: colors.textMuted, fontSize: 12, marginTop: 2 },
    tabRow: {
      flexDirection: "row",
      backgroundColor: colors.bg,
      borderRadius: 10,
      padding: 4,
      marginBottom: 14,
    },
    tabBtn: {
      flex: 1,
      paddingVertical: 8,
      alignItems: "center",
      borderRadius: 8,
    },
    tabBtnActive: {
      backgroundColor: colors.surfaceAlt,
    },
    tabText: { color: colors.textMuted, fontSize: 13, fontWeight: "500" },
    tabTextActive: { color: colors.text, fontWeight: "600" },
    errorBox: {
      backgroundColor: colors.dangerSurface,
      borderRadius: 10,
      padding: 10,
      marginBottom: 12,
      borderWidth: 1,
      borderColor: colors.dangerBorder,
    },
    errorText: { color: colors.dangerText, fontSize: 12 },
    okBox: {
      backgroundColor: colors.successSurface,
      borderRadius: 10,
      padding: 10,
      marginBottom: 12,
      borderWidth: 1,
      borderColor: colors.success,
    },
    okText: { color: colors.successText, fontSize: 12 },
    input: {
      backgroundColor: colors.surfaceAlt,
      color: colors.text,
      borderRadius: 10,
      paddingHorizontal: 12,
      paddingVertical: 11,
      fontSize: 14,
      marginBottom: 10,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
    },
    submitBtn: {
      backgroundColor: colors.primary,
      borderRadius: 10,
      paddingVertical: 12,
      alignItems: "center",
      marginTop: 4,
    },
    disabledBtn: { opacity: 0.6 },
    submitText: { color: "#fff", fontSize: 15, fontWeight: "600" },
    serverToggle: {
      marginTop: 14,
      paddingTop: 12,
      borderTopWidth: 1,
      borderTopColor: colors.surfaceBorder,
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
    },
    serverToggleText: { flex: 1, color: colors.textMuted, fontSize: 12 },
    serverBox: { marginTop: 10 },
    presetRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
    presetChip: {
      backgroundColor: colors.surfaceAlt,
      borderRadius: 999,
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
    },
    presetText: { color: colors.text, fontSize: 11, fontWeight: "500" },
  });
