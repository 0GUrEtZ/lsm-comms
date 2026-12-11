import { useMemo, useState } from "react";
import {
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { formatLastSeenLabel } from "../chatUtils";
import { getAvatarColor, getInitials, useAppTheme, type ThemePalette } from "../theme";
import type { PublicUser, UserPresenceDTO } from "../types";

interface ContactsScreenProps {
  users: PublicUser[];
  currentUserId: string;
  presenceMap?: Record<string, UserPresenceDTO>;
  refreshing: boolean;
  onRefresh: () => void;
  onStartDm: (userId: string) => void;
  onStartCall: (userId: string, withVideo: boolean) => void;
}

export function ContactsScreen({
  users,
  currentUserId,
  presenceMap = {},
  refreshing,
  onRefresh,
  onStartDm,
  onStartCall,
}: ContactsScreenProps) {
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [search, setSearch] = useState("");
  const [selectedTag, setSelectedTag] = useState<string | null>(null);

  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const u of users) {
      for (const t of u.tags ?? []) set.add(t);
    }
    return Array.from(set).sort();
  }, [users]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return users.filter((u) => {
      if (u.id === currentUserId || u.role === "ai_agent") return false;
      if (selectedTag && !(u.tags ?? []).includes(selectedTag)) return false;
      if (!q) return true;
      const hay = `${u.displayName} ${u.email ?? ""} ${(u.tags ?? []).join(" ")}`.toLowerCase();
      return hay.includes(q);
    });
  }, [users, currentUserId, search, selectedTag]);

  const hasFilter = search.trim().length > 0 || selectedTag !== null;

  return (
    <View style={styles.container}>
      <View style={styles.searchWrap}>
        <View style={styles.searchBox}>
          <Ionicons name="search" size={16} color={colors.textMuted} />
          <TextInput
            testID="contacts-search-input"
            style={styles.searchInput}
            placeholder="Поиск сотрудников по имени, email, тегу..."
            placeholderTextColor={colors.textDim}
            value={search}
            onChangeText={setSearch}
          />
          {search.length > 0 && (
            <Pressable
              hitSlop={8}
              style={({ pressed }) => [pressed && { opacity: 0.72 }]}
              onPress={() => setSearch("")}
              accessibilityLabel="Очистить поиск контактов"
            >
              <Ionicons name="close-circle" size={17} color={colors.textMuted} />
            </Pressable>
          )}
        </View>
      </View>

      {allTags.length > 0 && (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.tagsRow}
          contentContainerStyle={{ paddingHorizontal: 12, paddingVertical: 6, gap: 6 }}
        >
          <Pressable
            style={({ pressed }) => [
              styles.tagChip,
              selectedTag === null && styles.tagChipActive,
              pressed && { opacity: 0.72 },
            ]}
            onPress={() => setSelectedTag(null)}
          >
            <Text style={[styles.tagText, selectedTag === null && styles.tagTextActive]}>Все</Text>
          </Pressable>
          {allTags.map((tag) => {
            const active = selectedTag === tag;
            return (
              <Pressable
                key={tag}
                style={({ pressed }) => [
                  styles.tagChip,
                  active && styles.tagChipActive,
                  pressed && { opacity: 0.72 },
                ]}
                onPress={() => setSelectedTag(active ? null : tag)}
              >
                <Text style={[styles.tagText, active && styles.tagTextActive]}>{tag}</Text>
              </Pressable>
            );
          })}
        </ScrollView>
      )}

      <FlatList
        data={filtered}
        keyExtractor={(u) => u.id}
        refreshing={refreshing}
        onRefresh={onRefresh}
        ListEmptyComponent={
          <View style={styles.emptyWrap}>
            <View style={styles.emptyCard}>
              <View style={styles.emptyIconCircle}>
                <Ionicons
                  name={hasFilter ? "search-outline" : "people-outline"}
                  size={28}
                  color={colors.primary}
                />
              </View>
              <Text style={styles.emptyTitle}>
                {hasFilter ? "Сотрудники не найдены" : "Список контактов пуст"}
              </Text>
              <Text style={styles.emptySubtitle}>
                {hasFilter
                  ? "Попробуйте изменить поисковый запрос или сбросить фильтр по тегу."
                  : "Потяните вниз, чтобы обновить адресную книгу компании."}
              </Text>
              {hasFilter && (
                <Pressable
                  style={({ pressed }) => [styles.emptyResetBtn, pressed && { opacity: 0.72 }]}
                  onPress={() => {
                    setSearch("");
                    setSelectedTag(null);
                  }}
                >
                  <Text style={styles.emptyResetText}>Сбросить поиск</Text>
                </Pressable>
              )}
            </View>
          </View>
        }
        renderItem={({ item }) => {
          const presence = presenceMap[item.id];
          const isOnline = presence?.status === "online";
          const isInCall = presence?.status === "in_call";
          const presenceText = formatLastSeenLabel(presence?.status, presence?.lastSeenAt);

          return (
            <View style={styles.row}>
              <View style={styles.avatarWrap}>
                <View style={[styles.avatar, { backgroundColor: getAvatarColor(item.displayName) }]}>
                  <Text style={styles.avatarText}>{getInitials(item.displayName)}</Text>
                </View>
                {(isOnline || isInCall) && (
                  <View
                    style={[
                      styles.presenceDot,
                      isInCall ? styles.presenceDotInCall : styles.presenceDotOnline,
                    ]}
                  />
                )}
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.name} numberOfLines={1}>
                  {item.displayName}
                </Text>
                <Text
                  style={[
                    styles.email,
                    isOnline && { color: colors.success },
                    isInCall && { color: colors.primary },
                  ]}
                  numberOfLines={1}
                >
                  {presenceText
                    ? `${presenceText}${item.email ? ` · ${item.email}` : ""}`
                    : item.email || "Сотрудник"}
                </Text>
                {item.tags.length > 0 && (
                  <View style={styles.userTags}>
                    {item.tags.map((t) => (
                      <View key={t} style={styles.badge}>
                        <Text style={styles.badgeText}>{t}</Text>
                      </View>
                    ))}
                  </View>
                )}
              </View>
              <View style={styles.actions}>
                <Pressable
                  hitSlop={8}
                  style={({ pressed }) => [styles.iconBtn, pressed && { opacity: 0.72 }]}
                  onPress={() => onStartDm(item.id)}
                >
                  <Ionicons name="chatbubble-outline" size={18} color={colors.text} />
                </Pressable>
                <Pressable
                  hitSlop={8}
                  style={({ pressed }) => [styles.iconBtn, pressed && { opacity: 0.72 }]}
                  onPress={() => onStartCall(item.id, true)}
                >
                  <Ionicons name="videocam-outline" size={18} color={colors.primary} />
                </Pressable>
              </View>
            </View>
          );
        }}
      />
    </View>
  );
}

const createStyles = (colors: ThemePalette) =>
  StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.bg },
    searchWrap: {
      padding: 12,
      backgroundColor: colors.surface,
      borderBottomWidth: 1,
      borderBottomColor: colors.surfaceBorder,
    },
    searchBox: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      backgroundColor: colors.surfaceAlt,
      borderRadius: 20,
      paddingHorizontal: 12,
      height: 38,
    },
    searchInput: { flex: 1, color: colors.text, fontSize: 13 },
    tagsRow: { maxHeight: 44, backgroundColor: colors.surface },
    tagChip: {
      paddingHorizontal: 11,
      paddingVertical: 5,
      borderRadius: 999,
      backgroundColor: colors.surfaceAlt,
    },
    tagChipActive: { backgroundColor: colors.primary },
    tagText: { color: colors.textMuted, fontSize: 12, fontWeight: "500" },
    tagTextActive: { color: "#fff", fontWeight: "600" },
    row: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      paddingHorizontal: 14,
      paddingVertical: 11,
      borderBottomWidth: 1,
      borderBottomColor: colors.rowSeparator,
    },
    avatarWrap: { position: "relative" },
    avatar: {
      width: 44,
      height: 44,
      borderRadius: 22,
      alignItems: "center",
      justifyContent: "center",
    },
    avatarText: { color: "#fff", fontWeight: "700", fontSize: 14 },
    presenceDot: {
      position: "absolute",
      right: 0,
      bottom: 0,
      width: 12,
      height: 12,
      borderRadius: 6,
      borderWidth: 2,
      borderColor: colors.bg,
    },
    presenceDotOnline: { backgroundColor: colors.success },
    presenceDotInCall: { backgroundColor: colors.primary },
    name: { color: colors.text, fontSize: 15, fontWeight: "600" },
    email: { color: colors.textMuted, fontSize: 12 },
    userTags: { flexDirection: "row", flexWrap: "wrap", gap: 4, marginTop: 4 },
    badge: {
      backgroundColor: colors.primarySurface,
      borderRadius: 6,
      paddingHorizontal: 6,
      paddingVertical: 2,
    },
    badgeText: { color: colors.infoText, fontSize: 10, fontWeight: "600" },
    actions: { flexDirection: "row", gap: 8 },
    iconBtn: {
      width: 36,
      height: 36,
      borderRadius: 18,
      backgroundColor: colors.surfaceAlt,
      alignItems: "center",
      justifyContent: "center",
    },
    emptyWrap: {
      paddingHorizontal: 20,
      paddingTop: 52,
    },
    emptyCard: {
      backgroundColor: colors.surface,
      borderRadius: 18,
      padding: 24,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      alignItems: "center",
      gap: 10,
    },
    emptyIconCircle: {
      width: 56,
      height: 56,
      borderRadius: 28,
      backgroundColor: colors.primarySurface,
      alignItems: "center",
      justifyContent: "center",
      marginBottom: 2,
    },
    emptyTitle: { color: colors.text, fontSize: 16, fontWeight: "700", textAlign: "center" },
    emptySubtitle: {
      color: colors.textMuted,
      fontSize: 13,
      textAlign: "center",
      lineHeight: 18,
    },
    emptyResetBtn: {
      marginTop: 4,
      backgroundColor: colors.primarySurface,
      borderRadius: 10,
      paddingHorizontal: 14,
      paddingVertical: 8,
    },
    emptyResetText: { color: colors.primary, fontSize: 13, fontWeight: "600" },
  });
