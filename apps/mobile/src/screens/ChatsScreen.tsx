import { useMemo, useState } from "react";
import {
  FlatList,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { COLORS, formatShortTime, getAvatarColor, getInitials } from "../theme";
import type { ChatFolderDTO, ConversationSummaryDTO, PublicUser } from "../types";

interface ChatsScreenProps {
  conversations: ConversationSummaryDTO[];
  folders: ChatFolderDTO[];
  users: PublicUser[];
  currentUserId: string;
  refreshing: boolean;
  onRefresh: () => void;
  onSelectConversation: (conv: ConversationSummaryDTO) => void;
  onCreateDm: (targetUserId: string) => Promise<void>;
  onCreateGroup: (title: string, memberIds: string[]) => Promise<void>;
}

export function ChatsScreen({
  conversations,
  folders,
  users,
  currentUserId,
  refreshing,
  onRefresh,
  onSelectConversation,
  onCreateDm,
  onCreateGroup,
}: ChatsScreenProps) {
  const [search, setSearch] = useState("");
  const [activeFolderId, setActiveFolderId] = useState<string>("all");
  const [newChatModalOpen, setNewChatModalOpen] = useState(false);
  const [newMode, setNewMode] = useState<"dm" | "group">("dm");
  const [groupTitle, setGroupTitle] = useState("");
  const [selectedMemberIds, setSelectedMemberIds] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);

  const messengerConversations = useMemo(
    () => conversations.filter((c) => c.type !== "meeting"),
    [conversations],
  );

  const activeFolder = useMemo(
    () => folders.find((f) => f.id === activeFolderId) ?? null,
    [folders, activeFolderId],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return messengerConversations.filter((c) => {
      if (activeFolder) {
        const matchesType =
          c.type !== "meeting" && activeFolder.includeTypes.includes(c.type);
        const matchesExplicit = activeFolder.conversationIds.includes(c.id);
        if (!matchesType && !matchesExplicit) return false;
      }
      if (!q) return true;
      return (
        c.title.toLowerCase().includes(q) ||
        (c.lastMessage?.content ?? "").toLowerCase().includes(q)
      );
    });
  }, [messengerConversations, activeFolder, search]);

  const otherUsers = useMemo(
    () => users.filter((u) => u.id !== currentUserId && u.role !== "ai_agent"),
    [users, currentUserId],
  );

  const toggleMember = (id: string) => {
    setSelectedMemberIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const handleCreateGroup = async () => {
    if (!groupTitle.trim()) return;
    setCreating(true);
    try {
      await onCreateGroup(groupTitle.trim(), selectedMemberIds);
      setGroupTitle("");
      setSelectedMemberIds([]);
      setNewChatModalOpen(false);
    } finally {
      setCreating(false);
    }
  };

  return (
    <View style={styles.container}>
      <View style={styles.topBar}>
        <View style={styles.searchBox}>
          <Ionicons name="search" size={16} color={COLORS.textMuted} />
          <TextInput
            testID="chats-search-input"
            style={styles.searchInput}
            placeholder="Поиск чатов и каналов..."
            placeholderTextColor={COLORS.textDim}
            value={search}
            onChangeText={setSearch}
          />
          {search.length > 0 && (
            <Pressable onPress={() => setSearch("")}>
              <Ionicons name="close-circle" size={16} color={COLORS.textMuted} />
            </Pressable>
          )}
        </View>
        <Pressable
          testID="chats-new-btn"
          style={styles.newBtn}
          onPress={() => setNewChatModalOpen(true)}
        >
          <Ionicons name="create-outline" size={20} color="#fff" />
        </Pressable>
      </View>

      {folders.length > 0 && (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.foldersRow}
          contentContainerStyle={styles.foldersContent}
        >
          <Pressable
            style={[styles.folderChip, activeFolderId === "all" && styles.folderChipActive]}
            onPress={() => setActiveFolderId("all")}
          >
            <Text
              style={[
                styles.folderChipText,
                activeFolderId === "all" && styles.folderChipTextActive,
              ]}
            >
              Все
            </Text>
          </Pressable>
          {folders.map((folder) => {
            const active = activeFolderId === folder.id;
            const folderUnread = conversations
              .filter((c) => {
                if (c.type === "meeting") return false;
                return (
                  folder.conversationIds.includes(c.id) ||
                  folder.includeTypes.includes(c.type as "dm" | "group" | "channel")
                );
              })
              .reduce((acc, c) => acc + (c.unreadCount || 0), 0);
            return (
              <Pressable
                key={folder.id}
                style={[styles.folderChip, active && styles.folderChipActive]}
                onPress={() => setActiveFolderId(folder.id)}
              >
                <Text style={[styles.folderChipText, active && styles.folderChipTextActive]}>
                  {folder.name}
                  {folderUnread > 0 ? ` (${folderUnread})` : ""}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      )}

      <FlatList
        data={filtered}
        keyExtractor={(item) => item.id}
        refreshing={refreshing}
        onRefresh={onRefresh}
        ListEmptyComponent={
          <View style={styles.emptyBox}>
            <Ionicons name="chatbubbles-outline" size={38} color={COLORS.textDim} />
            <Text style={styles.emptyText}>Чатов пока нет. Создайте новый диалог.</Text>
          </View>
        }
        renderItem={({ item }) => (
          <Pressable
            testID={`chat-row-${item.id}`}
            style={styles.row}
            onPress={() => onSelectConversation(item)}
          >
            <View style={[styles.avatar, { backgroundColor: getAvatarColor(item.title) }]}>
              <Text style={styles.avatarText}>{getInitials(item.title)}</Text>
            </View>
            <View style={styles.rowBody}>
              <View style={styles.rowHeader}>
                <View style={styles.rowTitleWrap}>
                  {item.type === "channel" && (
                    <Ionicons
                      name="megaphone-outline"
                      size={13}
                      color={COLORS.primary}
                      style={{ marginRight: 4 }}
                    />
                  )}
                  {item.type === "group" && (
                    <Ionicons
                      name="people-outline"
                      size={13}
                      color={COLORS.textMuted}
                      style={{ marginRight: 4 }}
                    />
                  )}
                  <Text style={styles.rowTitle} numberOfLines={1}>
                    {item.title}
                  </Text>
                  {(item.hasExternalMember ?? item.hasExternalParticipants) && (
                    <View style={styles.extBadge}>
                      <Text style={styles.extBadgeText}>Внеш.</Text>
                    </View>
                  )}
                </View>
                <Text style={styles.rowTime}>
                  {item.lastMessage ? formatShortTime(item.lastMessage.createdAt) : ""}
                </Text>
              </View>
              <View style={styles.rowFooter}>
                <Text style={styles.rowPreview} numberOfLines={1}>
                  {item.lastMessage
                    ? `${item.lastMessage.senderName}: ${
                        item.lastMessage.type === "sticker"
                          ? "Стикер"
                          : item.lastMessage.type === "gif"
                            ? "GIF"
                            : item.lastMessage.type === "voice"
                              ? "Голосовое сообщение"
                              : item.lastMessage.type === "media" || item.lastMessage.type === "file"
                                ? item.lastMessage.content?.trim() || "Файл"
                                : item.lastMessage.content
                      }`
                    : "Нет сообщений"}
                </Text>
                {item.unreadCount > 0 && (
                  <View style={styles.unreadBadge}>
                    <Text style={styles.unreadText}>
                      +{item.unreadCount > 99 ? "99" : item.unreadCount}
                    </Text>
                  </View>
                )}
              </View>
            </View>
          </Pressable>
        )}
      />

      <Modal
        visible={newChatModalOpen}
        animationType="slide"
        transparent
        onRequestClose={() => {
          setNewChatModalOpen(false);
          setGroupTitle("");
          setSelectedMemberIds([]);
        }}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Новый чат</Text>
              <Pressable
                onPress={() => {
                  setNewChatModalOpen(false);
                  setGroupTitle("");
                  setSelectedMemberIds([]);
                }}
              >
                <Ionicons name="close" size={22} color={COLORS.textMuted} />
              </Pressable>
            </View>

            <View style={styles.modeSwitch}>
              <Pressable
                style={[styles.modeBtn, newMode === "dm" && styles.modeBtnActive]}
                onPress={() => setNewMode("dm")}
              >
                <Text style={styles.modeBtnText}>Личный (1-на-1)</Text>
              </Pressable>
              <Pressable
                style={[styles.modeBtn, newMode === "group" && styles.modeBtnActive]}
                onPress={() => setNewMode("group")}
              >
                <Text style={styles.modeBtnText}>Группа</Text>
              </Pressable>
            </View>

            {newMode === "group" && (
              <TextInput
                style={styles.modalInput}
                placeholder="Название группы"
                placeholderTextColor={COLORS.textDim}
                value={groupTitle}
                onChangeText={setGroupTitle}
              />
            )}

            <FlatList
              data={otherUsers}
              keyExtractor={(u) => u.id}
              style={{ maxHeight: 280 }}
              renderItem={({ item }) => {
                const picked = selectedMemberIds.includes(item.id);
                return (
                  <Pressable
                    style={styles.userRow}
                    onPress={() => {
                      if (newMode === "dm") {
                        setNewChatModalOpen(false);
                        void onCreateDm(item.id);
                      } else {
                        toggleMember(item.id);
                      }
                    }}
                  >
                    <View
                      style={[
                        styles.avatarSmall,
                        { backgroundColor: getAvatarColor(item.displayName) },
                      ]}
                    >
                      <Text style={styles.avatarSmallText}>{getInitials(item.displayName)}</Text>
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.userName}>{item.displayName}</Text>
                      <Text style={styles.userEmail}>{item.email || "Сотрудник"}</Text>
                    </View>
                    {newMode === "group" && (
                      <Ionicons
                        name={picked ? "checkbox" : "square-outline"}
                        size={20}
                        color={picked ? COLORS.primary : COLORS.textDim}
                      />
                    )}
                  </Pressable>
                );
              }}
            />

            {newMode === "group" && (
              <Pressable
                style={[styles.createGroupBtn, (!groupTitle.trim() || creating) && { opacity: 0.5 }]}
                disabled={!groupTitle.trim() || creating}
                onPress={() => void handleCreateGroup()}
              >
                <Text style={styles.createGroupText}>
                  {creating ? "Создание..." : "Создать группу"}
                </Text>
              </Pressable>
            )}
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bg },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    backgroundColor: COLORS.surface,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.surfaceBorder,
  },
  searchBox: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: COLORS.surfaceAlt,
    borderRadius: 20,
    paddingHorizontal: 12,
    height: 38,
  },
  searchInput: { flex: 1, color: COLORS.text, fontSize: 13 },
  newBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: COLORS.primary,
    alignItems: "center",
    justifyContent: "center",
  },
  foldersRow: { maxHeight: 44, backgroundColor: COLORS.surface },
  foldersContent: { paddingHorizontal: 12, paddingVertical: 6, gap: 6 },
  folderChip: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: COLORS.surfaceAlt,
  },
  folderChipActive: { backgroundColor: COLORS.primary },
  folderChipText: { color: COLORS.textMuted, fontSize: 12, fontWeight: "500" },
  folderChipTextActive: { color: "#fff", fontWeight: "600" },
  row: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 14,
    paddingVertical: 11,
    gap: 12,
    borderBottomWidth: 1,
    borderBottomColor: "rgba(255,255,255,0.04)",
  },
  avatar: {
    width: 46,
    height: 46,
    borderRadius: 23,
    alignItems: "center",
    justifyContent: "center",
  },
  avatarText: { color: "#fff", fontWeight: "700", fontSize: 15 },
  rowBody: { flex: 1, minWidth: 0 },
  rowHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  rowTitleWrap: { flexDirection: "row", alignItems: "center", flex: 1, minWidth: 0 },
  rowTitle: { color: COLORS.text, fontSize: 15, fontWeight: "600", flexShrink: 1 },
  extBadge: {
    marginLeft: 6,
    backgroundColor: "rgba(245,158,11,0.2)",
    borderRadius: 6,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  extBadgeText: { color: "#fcd34d", fontSize: 10, fontWeight: "600" },
  rowTime: { color: COLORS.textDim, fontSize: 11 },
  rowFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: 3,
    gap: 8,
  },
  rowPreview: { color: COLORS.textMuted, fontSize: 13, flex: 1 },
  unreadBadge: {
    backgroundColor: COLORS.primary,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  unreadText: { color: "#fff", fontSize: 11, fontWeight: "700" },
  emptyBox: { alignItems: "center", justifyContent: "center", paddingTop: 80, gap: 10 },
  emptyText: { color: COLORS.textMuted, fontSize: 13 },
  modalBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.65)",
    justifyContent: "flex-end",
  },
  modalCard: {
    backgroundColor: COLORS.surface,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    padding: 16,
    maxHeight: "80%",
  },
  modalHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 12,
  },
  modalTitle: { color: COLORS.text, fontSize: 17, fontWeight: "700" },
  modeSwitch: {
    flexDirection: "row",
    backgroundColor: COLORS.bg,
    borderRadius: 10,
    padding: 4,
    marginBottom: 12,
  },
  modeBtn: { flex: 1, alignItems: "center", paddingVertical: 7, borderRadius: 8 },
  modeBtnActive: { backgroundColor: COLORS.surfaceAlt },
  modeBtnText: { color: COLORS.text, fontSize: 13, fontWeight: "500" },
  modalInput: {
    backgroundColor: COLORS.surfaceAlt,
    color: COLORS.text,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    marginBottom: 10,
  },
  userRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 9,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.surfaceBorder,
  },
  avatarSmall: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  avatarSmallText: { color: "#fff", fontWeight: "700", fontSize: 12 },
  userName: { color: COLORS.text, fontSize: 14, fontWeight: "600" },
  userEmail: { color: COLORS.textMuted, fontSize: 11 },
  createGroupBtn: {
    marginTop: 12,
    backgroundColor: COLORS.primary,
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: "center",
  },
  createGroupText: { color: "#fff", fontWeight: "600", fontSize: 14 },
});
