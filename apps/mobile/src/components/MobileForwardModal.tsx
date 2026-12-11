import { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { getAvatarColor, getInitials, useAppTheme, type ThemePalette } from "../theme";
import type { ConversationSummaryDTO, UserRole } from "../types";

interface MobileForwardModalProps {
  visible: boolean;
  conversations: ConversationSummaryDTO[];
  currentUserRole?: UserRole;
  busy: boolean;
  onClose: () => void;
  onForward: (targetConversationIds: string[]) => Promise<void>;
}

export function MobileForwardModal({
  visible,
  conversations,
  currentUserRole,
  busy,
  onClose,
  onForward,
}: MobileForwardModalProps) {
  const insets = useSafeAreaInsets();
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [query, setQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) {
      setQuery("");
      setSelectedIds([]);
      setLocalError(null);
    }
  }, [visible]);

  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase();
    return conversations.filter((c) => {
      if (c.type === "meeting") return false;
      if (c.myRole === "readonly") return false;
      if (
        c.type === "channel" &&
        c.isBroadcast &&
        c.myRole !== "owner" &&
        c.myRole !== "admin" &&
        currentUserRole !== "admin"
      ) {
        return false;
      }
      if (!q) return true;
      return c.title.toLowerCase().includes(q);
    });
  }, [conversations, currentUserRole, query]);

  const toggleTarget = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : prev.length < 10 ? [...prev, id] : prev,
    );
  };

  const handleSubmit = async () => {
    if (selectedIds.length === 0 || busy) return;
    setLocalError(null);
    try {
      await onForward(selectedIds);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "Не удалось переслать сообщение");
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
      <View style={styles.backdrop}>
        <View style={[styles.card, { paddingBottom: Math.max(insets.bottom, 16) + 4 }]}>
          <View style={styles.header}>
            <Text style={styles.title}>Переслать в чат</Text>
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

          <View style={styles.searchBox}>
            <Ionicons name="search" size={16} color={colors.textMuted} />
            <TextInput
              style={styles.searchInput}
              placeholder="Поиск чата..."
              placeholderTextColor={colors.textDim}
              value={query}
              onChangeText={setQuery}
            />
            {query.length > 0 && (
              <Pressable
                hitSlop={8}
                style={({ pressed }) => [pressed && { opacity: 0.72 }]}
                onPress={() => setQuery("")}
              >
                <Ionicons name="close-circle" size={16} color={colors.textMuted} />
              </Pressable>
            )}
          </View>

          <FlatList
            data={candidates}
            keyExtractor={(c) => c.id}
            style={{ maxHeight: 300 }}
            ListEmptyComponent={
              <Text style={styles.emptyText}>Нет доступных чатов для пересылки</Text>
            }
            renderItem={({ item }) => {
              const picked = selectedIds.includes(item.id);
              return (
                <Pressable
                  style={({ pressed }) => [styles.row, pressed && { opacity: 0.72 }]}
                  onPress={() => toggleTarget(item.id)}
                >
                  <View style={[styles.avatar, { backgroundColor: getAvatarColor(item.title) }]}>
                    <Text style={styles.avatarText}>{getInitials(item.title)}</Text>
                  </View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.rowTitle} numberOfLines={1}>
                      {item.title}
                    </Text>
                    <Text style={styles.rowSub}>
                      {item.type === "dm"
                        ? "Личный чат"
                        : item.type === "channel"
                          ? "Канал"
                          : "Группа"}
                    </Text>
                  </View>
                  <Ionicons
                    name={picked ? "checkbox" : "square-outline"}
                    size={21}
                    color={picked ? colors.primary : colors.textDim}
                  />
                </Pressable>
              );
            }}
          />

          <Pressable
            style={({ pressed }) => [
              styles.submitBtn,
              (selectedIds.length === 0 || busy) && { opacity: 0.45 },
              pressed && { opacity: 0.72 },
            ]}
            disabled={selectedIds.length === 0 || busy}
            onPress={() => void handleSubmit()}
          >
            {busy ? (
              <ActivityIndicator size="small" color="#fff" />
            ) : (
              <Text style={styles.submitText}>
                Переслать{selectedIds.length > 0 ? ` (${selectedIds.length})` : ""}
              </Text>
            )}
          </Pressable>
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
      justifyContent: "flex-end",
    },
    card: {
      backgroundColor: colors.surface,
      borderTopLeftRadius: 20,
      borderTopRightRadius: 20,
      padding: 16,
      maxHeight: "82%",
    },
    header: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      marginBottom: 10,
    },
    title: { color: colors.text, fontSize: 17, fontWeight: "700" },
    errBanner: {
      backgroundColor: colors.dangerSurface,
      borderRadius: 8,
      padding: 8,
      marginBottom: 8,
    },
    errText: { color: colors.dangerText, fontSize: 12 },
    searchBox: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      backgroundColor: colors.surfaceAlt,
      borderRadius: 12,
      paddingHorizontal: 10,
      height: 38,
      marginBottom: 10,
    },
    searchInput: { flex: 1, color: colors.text, fontSize: 13 },
    row: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      paddingVertical: 9,
      borderBottomWidth: 1,
      borderBottomColor: colors.surfaceBorder,
    },
    avatar: {
      width: 36,
      height: 36,
      borderRadius: 18,
      alignItems: "center",
      justifyContent: "center",
    },
    avatarText: { color: "#fff", fontWeight: "700", fontSize: 12 },
    rowTitle: { color: colors.text, fontSize: 14, fontWeight: "600" },
    rowSub: { color: colors.textMuted, fontSize: 11 },
    emptyText: {
      color: colors.textMuted,
      fontSize: 13,
      textAlign: "center",
      paddingVertical: 24,
    },
    submitBtn: {
      marginTop: 12,
      backgroundColor: colors.primary,
      borderRadius: 12,
      paddingVertical: 12,
      alignItems: "center",
    },
    submitText: { color: "#fff", fontSize: 14, fontWeight: "700" },
  });
