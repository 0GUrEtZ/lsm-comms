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
import { COLORS, getAvatarColor, getInitials } from "../theme";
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

  return (
    <View style={styles.container}>
      <View style={styles.searchWrap}>
        <View style={styles.searchBox}>
          <Ionicons name="search" size={16} color={COLORS.textMuted} />
          <TextInput
            testID="contacts-search-input"
            style={styles.searchInput}
            placeholder="Поиск сотрудников по имени, email, тегу..."
            placeholderTextColor={COLORS.textDim}
            value={search}
            onChangeText={setSearch}
          />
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
            style={[styles.tagChip, selectedTag === null && styles.tagChipActive]}
            onPress={() => setSelectedTag(null)}
          >
            <Text style={styles.tagText}>Все</Text>
          </Pressable>
          {allTags.map((tag) => (
            <Pressable
              key={tag}
              style={[styles.tagChip, selectedTag === tag && styles.tagChipActive]}
              onPress={() => setSelectedTag(selectedTag === tag ? null : tag)}
            >
              <Text style={styles.tagText}>{tag}</Text>
            </Pressable>
          ))}
        </ScrollView>
      )}

      <FlatList
        data={filtered}
        keyExtractor={(u) => u.id}
        refreshing={refreshing}
        onRefresh={onRefresh}
        ListEmptyComponent={
          <View style={styles.emptyBox}>
            <Text style={styles.emptyText}>Сотрудники не найдены</Text>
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
                    isOnline && { color: COLORS.success },
                    isInCall && { color: COLORS.primary },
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
                <Pressable style={styles.iconBtn} onPress={() => onStartDm(item.id)}>
                  <Ionicons name="chatbubble-outline" size={18} color={COLORS.text} />
                </Pressable>
                <Pressable style={styles.iconBtn} onPress={() => onStartCall(item.id, true)}>
                  <Ionicons name="videocam-outline" size={18} color={COLORS.primary} />
                </Pressable>
              </View>
            </View>
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bg },
  searchWrap: {
    padding: 12,
    backgroundColor: COLORS.surface,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.surfaceBorder,
  },
  searchBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: COLORS.surfaceAlt,
    borderRadius: 20,
    paddingHorizontal: 12,
    height: 38,
  },
  searchInput: { flex: 1, color: COLORS.text, fontSize: 13 },
  tagsRow: { maxHeight: 44, backgroundColor: COLORS.surface },
  tagChip: {
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: COLORS.surfaceAlt,
  },
  tagChipActive: { backgroundColor: COLORS.primary },
  tagText: { color: COLORS.text, fontSize: 12 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderBottomWidth: 1,
    borderBottomColor: "rgba(255,255,255,0.04)",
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
    borderColor: COLORS.bg,
  },
  presenceDotOnline: { backgroundColor: COLORS.success },
  presenceDotInCall: { backgroundColor: COLORS.primary },
  name: { color: COLORS.text, fontSize: 15, fontWeight: "600" },
  email: { color: COLORS.textMuted, fontSize: 12 },
  userTags: { flexDirection: "row", flexWrap: "wrap", gap: 4, marginTop: 4 },
  badge: {
    backgroundColor: "rgba(51,144,236,0.18)",
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  badgeText: { color: "#7dd3fc", fontSize: 10 },
  actions: { flexDirection: "row", gap: 6 },
  iconBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: COLORS.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
  },
  emptyBox: { alignItems: "center", paddingTop: 60 },
  emptyText: { color: COLORS.textMuted, fontSize: 13 },
});
