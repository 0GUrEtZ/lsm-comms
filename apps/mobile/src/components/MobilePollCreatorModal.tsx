import { useEffect, useMemo, useState } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { useAppTheme, type ThemePalette } from "../theme";

interface MobilePollCreatorModalProps {
  visible: boolean;
  submitting: boolean;
  onClose: () => void;
  onSubmit: (payload: {
    question: string;
    options: string[];
    allowMultiple: boolean;
    isAnonymous: boolean;
  }) => Promise<void>;
}

export function MobilePollCreatorModal({
  visible,
  submitting,
  onClose,
  onSubmit,
}: MobilePollCreatorModalProps) {
  const insets = useSafeAreaInsets();
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [question, setQuestion] = useState("");
  const [options, setOptions] = useState<string[]>(["", ""]);
  const [allowMultiple, setAllowMultiple] = useState(false);
  const [isAnonymous, setIsAnonymous] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) {
      setQuestion("");
      setOptions(["", ""]);
      setAllowMultiple(false);
      setIsAnonymous(false);
      setLocalError(null);
    }
  }, [visible]);

  const cleanOptions = options.map((o) => o.trim()).filter(Boolean);
  const canSubmit = question.trim().length > 0 && cleanOptions.length >= 2 && !submitting;

  const handleOptionChange = (idx: number, val: string) => {
    setOptions((prev) => prev.map((o, i) => (i === idx ? val : o)));
  };

  const handleAddOption = () => {
    if (options.length >= 10) return;
    setOptions((prev) => [...prev, ""]);
  };

  const handleRemoveOption = (idx: number) => {
    if (options.length <= 2) return;
    setOptions((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleCreate = async () => {
    const q = question.trim();
    if (!q) {
      setLocalError("Введите вопрос опроса");
      return;
    }
    if (cleanOptions.length < 2) {
      setLocalError("Укажите минимум 2 варианта ответа");
      return;
    }
    setLocalError(null);
    try {
      await onSubmit({
        question: q,
        options: cleanOptions,
        allowMultiple,
        isAnonymous,
      });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "Не удалось создать опрос");
    }
  };

  return (
    <Modal
      visible={visible}
      transparent
      statusBarTranslucent
      animationType="slide"
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        style={styles.backdrop}
        behavior={Platform.OS === "ios" ? "padding" : "height"}
      >
        <View style={[styles.card, { paddingBottom: Math.max(insets.bottom, 16) + 4 }]}>
          <View style={styles.header}>
            <Text style={styles.title}>Новый опрос</Text>
            <Pressable
              hitSlop={8}
              style={({ pressed }) => [pressed && { opacity: 0.72 }]}
              onPress={onClose}
            >
              <Ionicons name="close" size={22} color={colors.textMuted} />
            </Pressable>
          </View>

          {localError && (
            <View style={styles.errBanner}>
              <Text style={styles.errText}>{localError}</Text>
            </View>
          )}

          <ScrollView style={{ maxHeight: 380 }} keyboardShouldPersistTaps="handled">
            <Text style={styles.label}>Вопрос</Text>
            <TextInput
              style={styles.input}
              placeholder="О чём спросить участников?"
              placeholderTextColor={colors.textDim}
              value={question}
              onChangeText={setQuestion}
              maxLength={300}
              multiline
            />

            <Text style={[styles.label, { marginTop: 12 }]}>Варианты ответа</Text>
            {options.map((opt, idx) => (
              <View key={idx} style={styles.optionRow}>
                <TextInput
                  style={[styles.input, { flex: 1 }]}
                  placeholder={`Вариант ${idx + 1}`}
                  placeholderTextColor={colors.textDim}
                  value={opt}
                  onChangeText={(v) => handleOptionChange(idx, v)}
                  maxLength={140}
                />
                {options.length > 2 && (
                  <Pressable
                    hitSlop={8}
                    style={({ pressed }) => [styles.removeBtn, pressed && { opacity: 0.72 }]}
                    onPress={() => handleRemoveOption(idx)}
                  >
                    <Ionicons name="trash-outline" size={18} color={colors.danger} />
                  </Pressable>
                )}
              </View>
            ))}

            {options.length < 10 && (
              <Pressable
                style={({ pressed }) => [styles.addOptionBtn, pressed && { opacity: 0.72 }]}
                onPress={handleAddOption}
              >
                <Ionicons name="add-circle-outline" size={18} color={colors.primary} />
                <Text style={styles.addOptionText}>Добавить вариант</Text>
              </Pressable>
            )}

            <View style={styles.switchRow}>
              <Text style={styles.switchLabel}>Выбор нескольких вариантов</Text>
              <Switch
                value={allowMultiple}
                onValueChange={setAllowMultiple}
                trackColor={{ false: colors.surfaceAlt, true: colors.primary }}
              />
            </View>

            <View style={styles.switchRow}>
              <Text style={styles.switchLabel}>Анонимное голосование</Text>
              <Switch
                value={isAnonymous}
                onValueChange={setIsAnonymous}
                trackColor={{ false: colors.surfaceAlt, true: colors.primary }}
              />
            </View>
          </ScrollView>

          <Pressable
            style={({ pressed }) => [
              styles.submitBtn,
              !canSubmit && { opacity: 0.45 },
              pressed && { opacity: 0.72 },
            ]}
            disabled={!canSubmit}
            onPress={() => void handleCreate()}
          >
            <Text style={styles.submitText}>
              {submitting ? "Создание..." : "Создать опрос"}
            </Text>
          </Pressable>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const createStyles = (colors: ThemePalette) =>
  StyleSheet.create({
    backdrop: {
      flex: 1,
      backgroundColor: colors.backdrop,
      justifyContent: "flex-end",
    },
    card: {
      backgroundColor: colors.surface,
      borderTopLeftRadius: 20,
      borderTopRightRadius: 20,
      padding: 16,
      maxHeight: "86%",
    },
    header: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      marginBottom: 12,
    },
    title: { color: colors.text, fontSize: 17, fontWeight: "700" },
    errBanner: {
      backgroundColor: colors.dangerSurface,
      borderRadius: 8,
      padding: 8,
      marginBottom: 10,
    },
    errText: { color: colors.dangerText, fontSize: 12 },
    label: { color: colors.textMuted, fontSize: 12, fontWeight: "600", marginBottom: 6 },
    input: {
      backgroundColor: colors.surfaceAlt,
      color: colors.text,
      borderRadius: 10,
      paddingHorizontal: 12,
      paddingVertical: 9,
      fontSize: 14,
    },
    optionRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      marginBottom: 8,
    },
    removeBtn: {
      padding: 8,
    },
    addOptionBtn: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      paddingVertical: 8,
      marginBottom: 8,
    },
    addOptionText: { color: colors.primary, fontSize: 13, fontWeight: "600" },
    switchRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingVertical: 8,
      borderTopWidth: 1,
      borderTopColor: colors.surfaceBorder,
    },
    switchLabel: { color: colors.text, fontSize: 14 },
    submitBtn: {
      marginTop: 12,
      backgroundColor: colors.primary,
      borderRadius: 12,
      paddingVertical: 12,
      alignItems: "center",
    },
    submitText: { color: "#fff", fontSize: 14, fontWeight: "700" },
  });
