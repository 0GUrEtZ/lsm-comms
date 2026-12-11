import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Modal,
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
import { mobileApi } from "../api";
import {
  formatMobilePreview,
  getChatDraftsSnapshot,
  isConversationMuted,
  subscribeChatDrafts,
} from "../chatUtils";
import {
  formatShortDateTime,
  formatShortTime,
  getAvatarColor,
  getInitials,
  useAppTheme,
  type ThemePalette,
} from "../theme";
import type {
  ChatFolderDTO,
  ConversationSummaryDTO,
  GlobalSearchMessageDTO,
  PublicUser,
  UserPresenceDTO,
  UserRole,
} from "../types";

interface ChatsScreenProps {
  serverUrl: string;
  token: string;
  conversations: ConversationSummaryDTO[];
  folders: ChatFolderDTO[];
  users: PublicUser[];
  currentUserId: string;
  currentUserRole?: UserRole;
  presenceMap?: Record<string, UserPresenceDTO>;
  typingByConvId?: Record<string, Record<string, string>>;
  refreshing: boolean;
  onRefresh: () => void;
  onSelectConversation: (conv: ConversationSummaryDTO, targetMessageId?: string) => void;
  onCreateDm: (targetUserId: string) => Promise<void>;
  onCreateGroup: (title: string, memberIds: string[]) => Promise<void>;
  onChannelJoinedOrCreated?: (conv: ConversationSummaryDTO, openImmediately?: boolean) => void;
  onTogglePinConversation?: (conv: ConversationSummaryDTO) => Promise<void>;
  onUpdatePreferences?: (
    conversationId: string,
    prefs: { mutedUntil?: string | null; isArchived?: boolean; markedUnread?: boolean },
  ) => Promise<void>;
  onMarkConversationRead?: (conversationId: string) => Promise<void>;
  onLeaveConversation?: (conversationId: string) => Promise<void>;
}

function sortConversations(list: ConversationSummaryDTO[]): ConversationSummaryDTO[] {
  return [...list].sort((a, b) => {
    if (a.isPinned !== b.isPinned) {
      return a.isPinned ? -1 : 1;
    }
    if (a.isPinned && b.isPinned) {
      const orderA = a.pinOrder ?? Number.MAX_SAFE_INTEGER;
      const orderB = b.pinOrder ?? Number.MAX_SAFE_INTEGER;
      if (orderA !== orderB) return orderA - orderB;
    }
    const timeA = Date.parse(a.lastMessage?.createdAt ?? a.createdAt);
    const timeB = Date.parse(b.lastMessage?.createdAt ?? b.createdAt);
    return timeB - timeA;
  });
}

export function ChatsScreen({
  serverUrl,
  token,
  conversations,
  folders,
  users,
  currentUserId,
  currentUserRole,
  presenceMap = {},
  typingByConvId = {},
  refreshing,
  onRefresh,
  onSelectConversation,
  onCreateDm,
  onCreateGroup,
  onChannelJoinedOrCreated,
  onTogglePinConversation,
  onUpdatePreferences,
  onMarkConversationRead,
  onLeaveConversation,
}: ChatsScreenProps) {
  const insets = useSafeAreaInsets();
  const { colors, isDark } = useAppTheme();
  const styles = useMemo(() => createStyles(colors, isDark), [colors, isDark]);
  const [search, setSearch] = useState("");
  const [activeFolderId, setActiveFolderId] = useState<string>("all");
  const [archiveExpanded, setArchiveExpanded] = useState(false);
  const [screenError, setScreenError] = useState<string | null>(null);

  // Drafts subscription
  const [drafts, setDrafts] = useState<Record<string, string>>(() => getChatDraftsSnapshot());
  useEffect(() => {
    setDrafts(getChatDraftsSnapshot());
    return subscribeChatDrafts(() => {
      setDrafts(getChatDraftsSnapshot());
    });
  }, []);

  // New chat / Group / Channels modal
  const [newChatModalOpen, setNewChatModalOpen] = useState(false);
  const [newMode, setNewMode] = useState<"dm" | "group" | "channels">("dm");
  const [groupTitle, setGroupTitle] = useState("");
  const [selectedMemberIds, setSelectedMemberIds] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  // Public channels discover & create
  const [discoverChannels, setDiscoverChannels] = useState<ConversationSummaryDTO[]>([]);
  const [loadingChannels, setLoadingChannels] = useState(false);
  const [joiningChannelId, setJoiningChannelId] = useState<string | null>(null);
  const [createChannelOpen, setCreateChannelOpen] = useState(false);
  const [channelTitle, setChannelTitle] = useState("");
  const [channelDesc, setChannelDesc] = useState("");
  const [channelPublic, setChannelPublic] = useState(true);
  const [channelBroadcast, setChannelBroadcast] = useState(true);

  // Conversation long-press actions modal
  const [actionConv, setActionConv] = useState<ConversationSummaryDTO | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  // Global message search modal
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
  const [globalQuery, setGlobalQuery] = useState("");
  const [globalHasAttachment, setGlobalHasAttachment] = useState(false);
  const [globalResults, setGlobalResults] = useState<GlobalSearchMessageDTO[]>([]);
  const [globalSearching, setGlobalSearching] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);

  const messengerConversations = useMemo(
    () => conversations.filter((c) => c.type !== "meeting"),
    [conversations],
  );

  const activeFolder = useMemo(
    () => folders.find((f) => f.id === activeFolderId) ?? null,
    [folders, activeFolderId],
  );

  const matchesSearchAndFolder = useCallback(
    (c: ConversationSummaryDTO) => {
      if (activeFolder) {
        const matchesType =
          c.type !== "meeting" && activeFolder.includeTypes.includes(c.type);
        const matchesExplicit = activeFolder.conversationIds.includes(c.id);
        if (!matchesType && !matchesExplicit) return false;
      }
      const q = search.trim().toLowerCase();
      if (!q) return true;
      return (
        c.title.toLowerCase().includes(q) ||
        (c.lastMessage?.content ?? "").toLowerCase().includes(q) ||
        (drafts[c.id] ?? "").toLowerCase().includes(q)
      );
    },
    [activeFolder, search, drafts],
  );

  const activeList = useMemo(
    () =>
      sortConversations(
        messengerConversations.filter((c) => !c.isArchived && matchesSearchAndFolder(c)),
      ),
    [messengerConversations, matchesSearchAndFolder],
  );

  const archivedList = useMemo(
    () =>
      sortConversations(
        messengerConversations.filter((c) => Boolean(c.isArchived) && matchesSearchAndFolder(c)),
      ),
    [messengerConversations, matchesSearchAndFolder],
  );

  const archivedUnreadCount = useMemo(
    () =>
      archivedList.reduce(
        (acc, c) => acc + (c.unreadCount > 0 ? c.unreadCount : c.markedUnread ? 1 : 0),
        0,
      ),
    [archivedList],
  );

  const otherUsers = useMemo(
    () => users.filter((u) => u.id !== currentUserId && u.role !== "ai_agent"),
    [users, currentUserId],
  );

  const loadDiscoverChannels = useCallback(async () => {
    if (currentUserRole === "guest") return;
    setLoadingChannels(true);
    setModalError(null);
    try {
      const res = await mobileApi.discoverChannels(serverUrl, token);
      setDiscoverChannels(res.channels);
    } catch (err) {
      setModalError(err instanceof Error ? err.message : "Не удалось загрузить каналы");
    } finally {
      setLoadingChannels(false);
    }
  }, [serverUrl, token, currentUserRole]);

  useEffect(() => {
    if (newChatModalOpen && newMode === "channels") {
      void loadDiscoverChannels();
    }
  }, [newChatModalOpen, newMode, loadDiscoverChannels]);

  // Global message search effect
  useEffect(() => {
    if (!globalSearchOpen) {
      setGlobalResults([]);
      setGlobalSearching(false);
      setGlobalError(null);
      return;
    }
    const q = globalQuery.trim();
    if (!q && !globalHasAttachment) {
      setGlobalResults([]);
      setGlobalSearching(false);
      setGlobalError(null);
      return;
    }
    const controller = new AbortController();
    setGlobalSearching(true);
    setGlobalError(null);
    const timer = setTimeout(() => {
      void mobileApi
        .searchGlobalMessages(serverUrl, token, {
          q: q || undefined,
          hasAttachment: globalHasAttachment || undefined,
          limit: 40,
          signal: controller.signal,
        })
        .then((res) => {
          if (!controller.signal.aborted) {
            setGlobalResults(res.messages);
          }
        })
        .catch((err) => {
          if (!controller.signal.aborted) {
            setGlobalError(err instanceof Error ? err.message : "Ошибка глобального поиска");
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) {
            setGlobalSearching(false);
          }
        });
    }, 300);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [globalSearchOpen, globalQuery, globalHasAttachment, serverUrl, token]);

  const resetNewChatModal = () => {
    setNewChatModalOpen(false);
    setGroupTitle("");
    setSelectedMemberIds([]);
    setCreateChannelOpen(false);
    setChannelTitle("");
    setChannelDesc("");
    setModalError(null);
  };

  const toggleMember = (id: string) => {
    setSelectedMemberIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const handleSelectDmUser = async (targetUserId: string) => {
    if (creating) return;
    setCreating(true);
    setModalError(null);
    setScreenError(null);
    try {
      await onCreateDm(targetUserId);
      resetNewChatModal();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Не удалось открыть личный чат";
      setModalError(msg);
      setScreenError(msg);
    } finally {
      setCreating(false);
    }
  };

  const handleCreateGroup = async () => {
    if (!groupTitle.trim() || creating) return;
    setCreating(true);
    setModalError(null);
    setScreenError(null);
    try {
      await onCreateGroup(groupTitle.trim(), selectedMemberIds);
      resetNewChatModal();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Не удалось создать группу";
      setModalError(msg);
      setScreenError(msg);
    } finally {
      setCreating(false);
    }
  };

  const handleCreateChannel = async () => {
    if (!channelTitle.trim() || creating) return;
    setCreating(true);
    setModalError(null);
    try {
      const res = await mobileApi.createChannel(serverUrl, token, {
        title: channelTitle.trim(),
        description: channelDesc.trim() || undefined,
        isPublic: channelPublic,
        isBroadcast: channelBroadcast,
      });
      onChannelJoinedOrCreated?.(res.conversation, true);
      resetNewChatModal();
    } catch (err) {
      setModalError(err instanceof Error ? err.message : "Не удалось создать канал");
    } finally {
      setCreating(false);
    }
  };

  const handleJoinChannel = async (channel: ConversationSummaryDTO) => {
    if (channel.myRole !== null) {
      resetNewChatModal();
      onSelectConversation(channel);
      return;
    }
    if (joiningChannelId) return;
    setJoiningChannelId(channel.id);
    setModalError(null);
    try {
      const res = await mobileApi.joinPublicChannel(serverUrl, token, channel.id);
      onChannelJoinedOrCreated?.(res.conversation, true);
      resetNewChatModal();
    } catch (err) {
      setModalError(err instanceof Error ? err.message : "Не удалось вступить в канал");
    } finally {
      setJoiningChannelId(null);
    }
  };

  const runConvAction = async (fn: () => Promise<void>, fallbackErr: string) => {
    if (actionBusy) return;
    setActionBusy(true);
    setScreenError(null);
    try {
      await fn();
      setActionConv(null);
    } catch (err) {
      setScreenError(err instanceof Error ? err.message : fallbackErr);
      setActionConv(null);
    } finally {
      setActionBusy(false);
    }
  };

  const renderConversationRow = (item: ConversationSummaryDTO) => {
    const peerUid = item.type === "dm" ? (item.peerUserId ?? item.peerUser?.id ?? null) : null;
    const peerPresence = peerUid ? presenceMap[peerUid] : undefined;
    const muted = isConversationMuted(item);
    const rawDraft = drafts[item.id] ?? "";
    const draftText = rawDraft.replace(/\s+/g, " ").trim();
    const typingMap = typingByConvId[item.id];
    const typingNames = typingMap
      ? Object.entries(typingMap)
          .filter(([uid]) => uid !== currentUserId)
          .map(([, name]) => name)
      : [];
    const hasUnread = item.unreadCount > 0 || Boolean(item.markedUnread);

    return (
      <Pressable
        key={item.id}
        testID={`chat-row-${item.id}`}
        style={({ pressed }) => [
          styles.row,
          item.isPinned && styles.rowPinned,
          pressed && { opacity: 0.72 },
        ]}
        onPress={() => onSelectConversation(item)}
        onLongPress={() => setActionConv(item)}
      >
        <View style={styles.avatarWrap}>
          <View style={[styles.avatar, { backgroundColor: getAvatarColor(item.title) }]}>
            <Text style={styles.avatarText}>{getInitials(item.title)}</Text>
          </View>
          {item.type === "dm" &&
            (peerPresence?.status === "online" || peerPresence?.status === "in_call") && (
              <View
                style={[
                  styles.presenceDot,
                  peerPresence.status === "in_call"
                    ? styles.presenceDotInCall
                    : styles.presenceDotOnline,
                ]}
              />
            )}
        </View>

        <View style={styles.rowBody}>
          <View style={styles.rowHeader}>
            <View style={styles.rowTitleWrap}>
              {item.type === "channel" && (
                <Ionicons
                  name="megaphone-outline"
                  size={13}
                  color={colors.primary}
                  style={{ marginRight: 4 }}
                />
              )}
              {item.type === "group" && (
                <Ionicons
                  name="people-outline"
                  size={13}
                  color={colors.textMuted}
                  style={{ marginRight: 4 }}
                />
              )}
              <Text style={styles.rowTitle} numberOfLines={1}>
                {item.title}
              </Text>
              {muted && (
                <Ionicons
                  name="volume-mute-outline"
                  size={13}
                  color={colors.textDim}
                  style={{ marginLeft: 5 }}
                />
              )}
              {(item.hasExternalMember ?? item.hasExternalParticipants) && (
                <View style={styles.extBadge}>
                  <Text style={styles.extBadgeText}>Внеш.</Text>
                </View>
              )}
            </View>
            <View style={styles.rowTimeWrap}>
              {item.isPinned && (
                <View style={styles.pinBadge}>
                  <Ionicons name="pin" size={11} color={colors.primary} />
                </View>
              )}
              <Text style={styles.rowTime}>
                {item.lastMessage ? formatShortTime(item.lastMessage.createdAt) : ""}
              </Text>
            </View>
          </View>

          <View style={styles.rowFooter}>
            {typingNames.length > 0 ? (
              <Text style={styles.typingPreview} numberOfLines={1}>
                {item.type === "dm"
                  ? "печатает..."
                  : `${typingNames[0]} печатает...`}
              </Text>
            ) : draftText ? (
              <Text style={styles.rowPreview} numberOfLines={1}>
                <Text style={styles.draftPrefix}>Черновик: </Text>
                {draftText}
              </Text>
            ) : (
              <Text style={styles.rowPreview} numberOfLines={1}>
                {item.lastMessage
                  ? `${item.lastMessage.senderName}: ${formatMobilePreview(
                      item.lastMessage.type,
                      item.lastMessage.content,
                    )}`
                  : "Нет сообщений"}
              </Text>
            )}

            {hasUnread && (
              <View style={[styles.unreadBadge, muted && styles.unreadBadgeMuted]}>
                <Text style={styles.unreadText}>
                  {item.unreadCount > 0
                    ? item.unreadCount > 99
                      ? "99+"
                      : item.unreadCount
                    : "•"}
                </Text>
              </View>
            )}
          </View>
        </View>
      </Pressable>
    );
  };

  const hasFilter = search.trim().length > 0 || activeFolderId !== "all";

  return (
    <View style={styles.container}>
      <View style={styles.topBar}>
        <View style={styles.searchBox}>
          <Ionicons name="search" size={16} color={colors.textMuted} />
          <TextInput
            testID="chats-search-input"
            style={styles.searchInput}
            placeholder="Поиск чатов и каналов..."
            placeholderTextColor={colors.textDim}
            value={search}
            onChangeText={setSearch}
          />
          {search.length > 0 && (
            <Pressable
              hitSlop={8}
              style={({ pressed }) => [pressed && { opacity: 0.72 }]}
              onPress={() => setSearch("")}
            >
              <Ionicons name="close-circle" size={16} color={colors.textMuted} />
            </Pressable>
          )}
        </View>
        <Pressable
          hitSlop={8}
          style={({ pressed }) => [styles.iconActionBtn, pressed && { opacity: 0.72 }]}
          onPress={() => {
            setGlobalQuery(search.trim());
            setGlobalSearchOpen(true);
          }}
        >
          <Ionicons name="globe-outline" size={19} color={colors.text} />
        </Pressable>
        <Pressable
          testID="chats-new-btn"
          hitSlop={8}
          style={({ pressed }) => [styles.newBtn, pressed && { opacity: 0.72 }]}
          onPress={() => {
            setModalError(null);
            setNewChatModalOpen(true);
          }}
        >
          <Ionicons name="create-outline" size={20} color="#fff" />
        </Pressable>
      </View>

      {screenError && (
        <Pressable
          style={({ pressed }) => [styles.errorBanner, pressed && { opacity: 0.72 }]}
          onPress={() => setScreenError(null)}
        >
          <Text style={styles.errorText}>{screenError}</Text>
        </Pressable>
      )}

      {folders.length > 0 && (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.foldersRow}
          contentContainerStyle={styles.foldersContent}
        >
          <Pressable
            style={({ pressed }) => [
              styles.folderChip,
              activeFolderId === "all" && styles.folderChipActive,
              pressed && { opacity: 0.72 },
            ]}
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
                if (c.type === "meeting" || c.isArchived) return false;
                return (
                  folder.conversationIds.includes(c.id) ||
                  folder.includeTypes.includes(c.type as "dm" | "group" | "channel")
                );
              })
              .reduce((acc, c) => acc + (c.unreadCount || 0), 0);
            return (
              <Pressable
                key={folder.id}
                style={({ pressed }) => [
                  styles.folderChip,
                  active && styles.folderChipActive,
                  pressed && { opacity: 0.72 },
                ]}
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

      {search.trim().length >= 2 && (
        <Pressable
          style={({ pressed }) => [styles.globalPromptRow, pressed && { opacity: 0.72 }]}
          onPress={() => {
            setGlobalQuery(search.trim());
            setGlobalSearchOpen(true);
          }}
        >
          <Ionicons name="search" size={14} color={colors.primary} />
          <Text style={styles.globalPromptText} numberOfLines={1}>
            Найти «{search.trim()}» во всех сообщениях →
          </Text>
        </Pressable>
      )}

      <FlatList
        data={activeList}
        keyExtractor={(item) => item.id}
        refreshing={refreshing}
        onRefresh={onRefresh}
        ListHeaderComponent={
          archivedList.length > 0 ? (
            <View style={styles.archiveSection}>
              <Pressable
                style={({ pressed }) => [styles.archiveHeader, pressed && { opacity: 0.72 }]}
                onPress={() => setArchiveExpanded((prev) => !prev)}
              >
                <View style={styles.archiveIconCircle}>
                  <Ionicons name="archive-outline" size={18} color={colors.textMuted} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.archiveTitle}>Архив ({archivedList.length})</Text>
                  <Text style={styles.archiveSub} numberOfLines={1}>
                    {archivedList.map((a) => a.title).slice(0, 3).join(", ")}
                  </Text>
                </View>
                {archivedUnreadCount > 0 && (
                  <View style={[styles.unreadBadge, styles.unreadBadgeMuted]}>
                    <Text style={styles.unreadText}>{archivedUnreadCount}</Text>
                  </View>
                )}
                <Ionicons
                  name={archiveExpanded ? "chevron-up" : "chevron-down"}
                  size={18}
                  color={colors.textMuted}
                />
              </Pressable>
              {archiveExpanded && (
                <View style={styles.archiveListWrap}>
                  {archivedList.map((archivedItem) => renderConversationRow(archivedItem))}
                </View>
              )}
            </View>
          ) : null
        }
        ListEmptyComponent={
          archivedList.length === 0 || hasFilter ? (
            <View style={styles.emptyWrap}>
              <View style={styles.emptyCard}>
                <View style={styles.emptyIconCircle}>
                  <Ionicons
                    name={hasFilter ? "search-outline" : "chatbubbles-outline"}
                    size={28}
                    color={colors.primary}
                  />
                </View>
                <Text style={styles.emptyTitle}>
                  {hasFilter ? "Чаты не найдены" : "Чатов пока нет"}
                </Text>
                <Text style={styles.emptyText}>
                  {hasFilter
                    ? "Попробуйте изменить запрос или сбросить фильтр по папке."
                    : "Начните личный диалог с коллегой, создайте рабочую группу или подключитесь к каналу."}
                </Text>
                <Pressable
                  style={({ pressed }) => [styles.emptyCtaBtn, pressed && { opacity: 0.72 }]}
                  onPress={() => {
                    if (hasFilter) {
                      setSearch("");
                      setActiveFolderId("all");
                    } else {
                      setModalError(null);
                      setNewChatModalOpen(true);
                    }
                  }}
                >
                  <Ionicons
                    name={hasFilter ? "refresh-outline" : "add-circle-outline"}
                    size={16}
                    color="#fff"
                  />
                  <Text style={styles.emptyCtaText}>
                    {hasFilter ? "Сбросить фильтры" : "Начать чат"}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null
        }
        renderItem={({ item }) => renderConversationRow(item)}
      />

      {/* Модалка: Новый чат / Группа / Публичные каналы */}
      <Modal
        visible={newChatModalOpen}
        animationType="slide"
        transparent
        statusBarTranslucent
        onRequestClose={resetNewChatModal}
      >
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalCard, { paddingBottom: Math.max(insets.bottom, 16) + 4 }]}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Новый чат</Text>
              <Pressable
                hitSlop={8}
                style={({ pressed }) => [pressed && { opacity: 0.72 }]}
                onPress={resetNewChatModal}
              >
                <Ionicons name="close" size={22} color={colors.textMuted} />
              </Pressable>
            </View>

            {modalError && (
              <View style={styles.modalErrorBanner}>
                <Text style={styles.errorText}>{modalError}</Text>
              </View>
            )}

            <View style={styles.modeSwitch}>
              <Pressable
                style={({ pressed }) => [
                  styles.modeBtn,
                  newMode === "dm" && styles.modeBtnActive,
                  pressed && { opacity: 0.72 },
                ]}
                onPress={() => {
                  setModalError(null);
                  setNewMode("dm");
                }}
              >
                <Text style={[styles.modeBtnText, newMode === "dm" && styles.modeBtnTextActive]}>
                  Личный
                </Text>
              </Pressable>
              <Pressable
                style={({ pressed }) => [
                  styles.modeBtn,
                  newMode === "group" && styles.modeBtnActive,
                  pressed && { opacity: 0.72 },
                ]}
                onPress={() => {
                  setModalError(null);
                  setNewMode("group");
                }}
              >
                <Text style={[styles.modeBtnText, newMode === "group" && styles.modeBtnTextActive]}>
                  Группа
                </Text>
              </Pressable>
              {currentUserRole !== "guest" && (
                <Pressable
                  style={({ pressed }) => [
                    styles.modeBtn,
                    newMode === "channels" && styles.modeBtnActive,
                    pressed && { opacity: 0.72 },
                  ]}
                  onPress={() => {
                    setModalError(null);
                    setNewMode("channels");
                  }}
                >
                  <Text
                    style={[
                      styles.modeBtnText,
                      newMode === "channels" && styles.modeBtnTextActive,
                    ]}
                  >
                    Каналы
                  </Text>
                </Pressable>
              )}
            </View>

            {newMode === "channels" ? (
              <View style={{ gap: 10 }}>
                <Pressable
                  style={({ pressed }) => [
                    styles.toggleCreateChannelBtn,
                    pressed && { opacity: 0.72 },
                  ]}
                  onPress={() => setCreateChannelOpen((prev) => !prev)}
                >
                  <Ionicons
                    name={createChannelOpen ? "chevron-up" : "add-circle-outline"}
                    size={18}
                    color={colors.primary}
                  />
                  <Text style={styles.toggleCreateChannelText}>
                    {createChannelOpen ? "Скрыть форму создания" : "Создать новый канал"}
                  </Text>
                </Pressable>

                {createChannelOpen ? (
                  <View style={{ gap: 8 }}>
                    <TextInput
                      style={styles.modalInput}
                      placeholder="Название канала"
                      placeholderTextColor={colors.textDim}
                      value={channelTitle}
                      onChangeText={setChannelTitle}
                    />
                    <TextInput
                      style={styles.modalInput}
                      placeholder="Описание (необязательно)"
                      placeholderTextColor={colors.textDim}
                      value={channelDesc}
                      onChangeText={setChannelDesc}
                    />
                    <View style={styles.switchRow}>
                      <Text style={styles.switchLabel}>Публичный канал (в каталоге)</Text>
                      <Switch
                        value={channelPublic}
                        onValueChange={setChannelPublic}
                        trackColor={{ false: colors.surfaceAlt, true: colors.primary }}
                      />
                    </View>
                    <View style={styles.switchRow}>
                      <Text style={styles.switchLabel}>Только авторы публикуют посты</Text>
                      <Switch
                        value={channelBroadcast}
                        onValueChange={setChannelBroadcast}
                        trackColor={{ false: colors.surfaceAlt, true: colors.primary }}
                      />
                    </View>
                    <Pressable
                      style={({ pressed }) => [
                        styles.createGroupBtn,
                        (!channelTitle.trim() || creating) && { opacity: 0.5 },
                        pressed && { opacity: 0.72 },
                      ]}
                      disabled={!channelTitle.trim() || creating}
                      onPress={() => void handleCreateChannel()}
                    >
                      <Text style={styles.createGroupText}>
                        {creating ? "Создание..." : "Создать канал"}
                      </Text>
                    </Pressable>
                  </View>
                ) : loadingChannels ? (
                  <ActivityIndicator color={colors.primary} style={{ paddingVertical: 28 }} />
                ) : (
                  <FlatList
                    data={discoverChannels}
                    keyExtractor={(c) => c.id}
                    style={{ maxHeight: 300 }}
                    ListEmptyComponent={
                      <Text style={styles.emptyChannelsText}>
                        Публичных каналов пока нет
                      </Text>
                    }
                    renderItem={({ item }) => {
                      const joined = item.myRole !== null;
                      const busy = joiningChannelId === item.id;
                      return (
                        <View style={styles.userRow}>
                          <View
                            style={[
                              styles.avatarSmall,
                              { backgroundColor: getAvatarColor(item.title) },
                            ]}
                          >
                            <Ionicons name="megaphone-outline" size={16} color="#fff" />
                          </View>
                          <View style={{ flex: 1, minWidth: 0 }}>
                            <Text style={styles.userName} numberOfLines={1}>
                              {item.title}
                            </Text>
                            <Text style={styles.userEmail} numberOfLines={1}>
                              {item.memberCount} участн.
                              {item.description ? ` · ${item.description}` : ""}
                            </Text>
                          </View>
                          <Pressable
                            hitSlop={8}
                            style={({ pressed }) => [
                              styles.joinChannelBtn,
                              joined && styles.joinedChannelBtn,
                              pressed && { opacity: 0.72 },
                            ]}
                            disabled={busy}
                            onPress={() => void handleJoinChannel(item)}
                          >
                            <Text style={[styles.joinChannelText, joined && styles.joinedChannelText]}>
                              {busy ? "..." : joined ? "Открыть" : "Вступить"}
                            </Text>
                          </Pressable>
                        </View>
                      );
                    }}
                  />
                )}
              </View>
            ) : (
              <>
                {newMode === "group" && (
                  <TextInput
                    style={styles.modalInput}
                    placeholder="Название группы"
                    placeholderTextColor={colors.textDim}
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
                    const p = presenceMap[item.id];
                    return (
                      <Pressable
                        style={({ pressed }) => [styles.userRow, pressed && { opacity: 0.72 }]}
                        disabled={creating}
                        onPress={() => {
                          if (newMode === "dm") {
                            void handleSelectDmUser(item.id);
                          } else {
                            toggleMember(item.id);
                          }
                        }}
                      >
                        <View style={styles.avatarWrap}>
                          <View
                            style={[
                              styles.avatarSmall,
                              { backgroundColor: getAvatarColor(item.displayName) },
                            ]}
                          >
                            <Text style={styles.avatarSmallText}>
                              {getInitials(item.displayName)}
                            </Text>
                          </View>
                          {(p?.status === "online" || p?.status === "in_call") && (
                            <View
                              style={[
                                styles.presenceDotSmall,
                                p.status === "in_call"
                                  ? styles.presenceDotInCall
                                  : styles.presenceDotOnline,
                              ]}
                            />
                          )}
                        </View>
                        <View style={{ flex: 1 }}>
                          <Text style={styles.userName}>{item.displayName}</Text>
                          <Text style={styles.userEmail}>{item.email || "Сотрудник"}</Text>
                        </View>
                        {newMode === "group" && (
                          <Ionicons
                            name={picked ? "checkbox" : "square-outline"}
                            size={20}
                            color={picked ? colors.primary : colors.textDim}
                          />
                        )}
                      </Pressable>
                    );
                  }}
                />

                {newMode === "group" && (
                  <Pressable
                    style={({ pressed }) => [
                      styles.createGroupBtn,
                      (!groupTitle.trim() || creating) && { opacity: 0.5 },
                      pressed && { opacity: 0.72 },
                    ]}
                    disabled={!groupTitle.trim() || creating}
                    onPress={() => void handleCreateGroup()}
                  >
                    <Text style={styles.createGroupText}>
                      {creating ? "Создание..." : "Создать группу"}
                    </Text>
                  </Pressable>
                )}
              </>
            )}
          </View>
        </View>
      </Modal>

      {/* Модалка действий с чатом (long-press) */}
      <Modal
        visible={Boolean(actionConv)}
        transparent
        statusBarTranslucent
        animationType="fade"
        onRequestClose={() => setActionConv(null)}
      >
        <Pressable style={styles.centerBackdrop} onPress={() => setActionConv(null)}>
          {actionConv && (
            <Pressable style={styles.actionCard} onPress={(e) => e.stopPropagation()}>
              <Text style={styles.actionCardTitle} numberOfLines={1}>
                {actionConv.title}
              </Text>

              {onTogglePinConversation && (
                <Pressable
                  style={({ pressed }) => [styles.actionRow, pressed && { opacity: 0.72 }]}
                  disabled={actionBusy}
                  onPress={() =>
                    void runConvAction(
                      () => onTogglePinConversation(actionConv),
                      "Не удалось закрепить чат",
                    )
                  }
                >
                  <Ionicons name="pin-outline" size={18} color={colors.text} />
                  <Text style={styles.actionText}>
                    {actionConv.isPinned ? "Открепить чат" : "Закрепить чат"}
                  </Text>
                </Pressable>
              )}

              {onUpdatePreferences && (
                <>
                  {isConversationMuted(actionConv) ? (
                    <Pressable
                      style={({ pressed }) => [styles.actionRow, pressed && { opacity: 0.72 }]}
                      disabled={actionBusy}
                      onPress={() =>
                        void runConvAction(
                          () => onUpdatePreferences(actionConv.id, { mutedUntil: null }),
                          "Не удалось включить уведомления",
                        )
                      }
                    >
                      <Ionicons name="notifications-outline" size={18} color={colors.text} />
                      <Text style={styles.actionText}>Включить уведомления</Text>
                    </Pressable>
                  ) : (
                    <>
                      <Pressable
                        style={({ pressed }) => [styles.actionRow, pressed && { opacity: 0.72 }]}
                        disabled={actionBusy}
                        onPress={() =>
                          void runConvAction(
                            () =>
                              onUpdatePreferences(actionConv.id, {
                                mutedUntil: new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString(),
                              }),
                            "Не удалось отключить уведомления",
                          )
                        }
                      >
                        <Ionicons name="notifications-off-outline" size={18} color={colors.text} />
                        <Text style={styles.actionText}>Отключить звук на 8 часов</Text>
                      </Pressable>
                      <Pressable
                        style={({ pressed }) => [styles.actionRow, pressed && { opacity: 0.72 }]}
                        disabled={actionBusy}
                        onPress={() =>
                          void runConvAction(
                            () =>
                              onUpdatePreferences(actionConv.id, {
                                mutedUntil: "2099-01-01T00:00:00.000Z",
                              }),
                            "Не удалось отключить уведомления",
                          )
                        }
                      >
                        <Ionicons name="volume-mute-outline" size={18} color={colors.text} />
                        <Text style={styles.actionText}>Отключить звук навсегда</Text>
                      </Pressable>
                    </>
                  )}

                  <Pressable
                    style={({ pressed }) => [styles.actionRow, pressed && { opacity: 0.72 }]}
                    disabled={actionBusy}
                    onPress={() =>
                      void runConvAction(
                        () =>
                          onUpdatePreferences(actionConv.id, {
                            isArchived: !actionConv.isArchived,
                          }),
                        "Не удалось изменить архив",
                      )
                    }
                  >
                    <Ionicons name="archive-outline" size={18} color={colors.text} />
                    <Text style={styles.actionText}>
                      {actionConv.isArchived ? "Убрать из архива" : "В архив"}
                    </Text>
                  </Pressable>

                  {actionConv.unreadCount > 0 || actionConv.markedUnread ? (
                    onMarkConversationRead && (
                      <Pressable
                        style={({ pressed }) => [styles.actionRow, pressed && { opacity: 0.72 }]}
                        disabled={actionBusy}
                        onPress={() =>
                          void runConvAction(
                            () => onMarkConversationRead(actionConv.id),
                            "Не удалось отметить прочитанным",
                          )
                        }
                      >
                        <Ionicons name="checkmark-done-outline" size={18} color={colors.text} />
                        <Text style={styles.actionText}>Отметить прочитанным</Text>
                      </Pressable>
                    )
                  ) : (
                    <Pressable
                      style={({ pressed }) => [styles.actionRow, pressed && { opacity: 0.72 }]}
                      disabled={actionBusy}
                      onPress={() =>
                        void runConvAction(
                          () => onUpdatePreferences(actionConv.id, { markedUnread: true }),
                          "Не удалось отметить непрочитанным",
                        )
                      }
                    >
                      <Ionicons name="mail-unread-outline" size={18} color={colors.text} />
                      <Text style={styles.actionText}>Отметить непрочитанным</Text>
                    </Pressable>
                  )}
                </>
              )}

              {onLeaveConversation &&
                (actionConv.type === "group" || actionConv.type === "channel") &&
                actionConv.myRole !== null && (
                  <Pressable
                    style={({ pressed }) => [styles.actionRow, pressed && { opacity: 0.72 }]}
                    disabled={actionBusy}
                    onPress={() => {
                      const target = actionConv;
                      setActionConv(null);
                      Alert.alert(
                        target.type === "channel" ? "Отписаться от канала?" : "Покинуть группу?",
                        `Вы уверены, что хотите выйти из «${target.title}»?`,
                        [
                          { text: "Отмена", style: "cancel" },
                          {
                            text: "Выйти",
                            style: "destructive",
                            onPress: () => {
                              void runConvAction(
                                () => onLeaveConversation(target.id),
                                "Не удалось выйти из чата",
                              );
                            },
                          },
                        ],
                      );
                    }}
                  >
                    <Ionicons name="exit-outline" size={18} color={colors.danger} />
                    <Text style={[styles.actionText, { color: colors.danger }]}>
                      {actionConv.type === "channel" ? "Отписаться от канала" : "Покинуть группу"}
                    </Text>
                  </Pressable>
                )}
            </Pressable>
          )}
        </Pressable>
      </Modal>

      {/* Модалка глобального поиска сообщений */}
      <Modal
        visible={globalSearchOpen}
        animationType="slide"
        transparent
        statusBarTranslucent
        onRequestClose={() => setGlobalSearchOpen(false)}
      >
        <View style={styles.modalBackdrop}>
          <View
            style={[
              styles.modalCard,
              { maxHeight: "88%", paddingBottom: Math.max(insets.bottom, 16) + 4 },
            ]}
          >
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Поиск по всем сообщениям</Text>
              <Pressable
                hitSlop={8}
                style={({ pressed }) => [pressed && { opacity: 0.72 }]}
                onPress={() => setGlobalSearchOpen(false)}
              >
                <Ionicons name="close" size={22} color={colors.textMuted} />
              </Pressable>
            </View>

            <View style={[styles.searchBox, { flex: 0, marginBottom: 8 }]}>
              <Ionicons name="search" size={16} color={colors.textMuted} />
              <TextInput
                style={styles.searchInput}
                placeholder="Текст сообщения или имя файла..."
                placeholderTextColor={colors.textDim}
                value={globalQuery}
                onChangeText={setGlobalQuery}
                autoFocus
              />
              {globalQuery.length > 0 && (
                <Pressable
                  hitSlop={8}
                  style={({ pressed }) => [pressed && { opacity: 0.72 }]}
                  onPress={() => setGlobalQuery("")}
                >
                  <Ionicons name="close-circle" size={16} color={colors.textMuted} />
                </Pressable>
              )}
            </View>

            <View style={styles.globalFilterRow}>
              <Pressable
                style={({ pressed }) => [
                  styles.folderChip,
                  globalHasAttachment && styles.folderChipActive,
                  pressed && { opacity: 0.72 },
                ]}
                onPress={() => setGlobalHasAttachment((prev) => !prev)}
              >
                <Text
                  style={[
                    styles.folderChipText,
                    globalHasAttachment && styles.folderChipTextActive,
                  ]}
                >
                  Только с вложениями
                </Text>
              </Pressable>
            </View>

            {globalError && (
              <View style={styles.modalErrorBanner}>
                <Text style={styles.errorText}>{globalError}</Text>
              </View>
            )}

            {globalSearching ? (
              <ActivityIndicator color={colors.primary} style={{ paddingVertical: 32 }} />
            ) : (
              <FlatList
                data={globalResults}
                keyExtractor={(m) => m.id}
                style={{ maxHeight: 380 }}
                keyboardShouldPersistTaps="handled"
                ListEmptyComponent={
                  <Text style={styles.emptyChannelsText}>
                    {globalQuery.trim() || globalHasAttachment
                      ? "Совпадений не найдено"
                      : "Введите запрос для поиска по перепискам"}
                  </Text>
                }
                renderItem={({ item }) => (
                  <Pressable
                    style={({ pressed }) => [
                      styles.globalResultRow,
                      pressed && { opacity: 0.72 },
                    ]}
                    onPress={() => {
                      const conv = conversations.find((c) => c.id === item.conversationId);
                      setGlobalSearchOpen(false);
                      if (conv) {
                        onSelectConversation(conv, item.id);
                      } else {
                        const synthetic: ConversationSummaryDTO = {
                          id: item.conversationId,
                          type: item.conversationType,
                          title: item.conversationTitle,
                          description: null,
                          isBroadcast: false,
                          isPublic: false,
                          isExternalAllowed: false,
                          myRole: "member",
                          memberCount: 2,
                          unreadCount: 0,
                          isPinned: false,
                          pinOrder: null,
                          peerUser: null,
                          lastMessage: null,
                          createdAt: item.createdAt,
                        };
                        onSelectConversation(synthetic, item.id);
                      }
                    }}
                  >
                    <View style={styles.rowHeader}>
                      <Text style={styles.globalResultChat} numberOfLines={1}>
                        {item.conversationTitle}
                      </Text>
                      <Text style={styles.rowTime}>{formatShortDateTime(item.createdAt)}</Text>
                    </View>
                    <Text style={styles.globalResultMeta} numberOfLines={1}>
                      {item.senderName}: {formatMobilePreview(item.type, item.content, item.deletedAt)}
                    </Text>
                  </Pressable>
                )}
              />
            )}
          </View>
        </View>
      </Modal>
    </View>
  );
}

const createStyles = (colors: ThemePalette, isDark: boolean) =>
  StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.bg },
    topBar: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      paddingHorizontal: 12,
      paddingVertical: 10,
      backgroundColor: colors.surface,
      borderBottomWidth: 1,
      borderBottomColor: colors.surfaceBorder,
    },
    searchBox: {
      flex: 1,
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      backgroundColor: colors.surfaceAlt,
      borderRadius: 20,
      paddingHorizontal: 12,
      height: 38,
    },
    searchInput: { flex: 1, color: colors.text, fontSize: 13 },
    iconActionBtn: {
      width: 38,
      height: 38,
      borderRadius: 19,
      backgroundColor: colors.surfaceAlt,
      alignItems: "center",
      justifyContent: "center",
    },
    newBtn: {
      width: 38,
      height: 38,
      borderRadius: 19,
      backgroundColor: colors.primary,
      alignItems: "center",
      justifyContent: "center",
    },
    errorBanner: {
      backgroundColor: colors.dangerSurface,
      paddingHorizontal: 14,
      paddingVertical: 8,
    },
    modalErrorBanner: {
      backgroundColor: colors.dangerSurface,
      borderRadius: 8,
      paddingHorizontal: 10,
      paddingVertical: 7,
      marginBottom: 10,
    },
    errorText: { color: colors.dangerText, fontSize: 12, textAlign: "center" },
    foldersRow: { maxHeight: 44, backgroundColor: colors.surface },
    foldersContent: { paddingHorizontal: 12, paddingVertical: 6, gap: 6 },
    folderChip: {
      paddingHorizontal: 12,
      paddingVertical: 5,
      borderRadius: 999,
      backgroundColor: colors.surfaceAlt,
    },
    folderChipActive: { backgroundColor: colors.primary },
    folderChipText: { color: colors.textMuted, fontSize: 12, fontWeight: "500" },
    folderChipTextActive: { color: "#fff", fontWeight: "600" },
    globalPromptRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      paddingHorizontal: 14,
      paddingVertical: 8,
      backgroundColor: colors.primarySurface,
      borderBottomWidth: 1,
      borderBottomColor: colors.surfaceBorder,
    },
    globalPromptText: { color: colors.primary, fontSize: 12.5, fontWeight: "600", flex: 1 },
    archiveSection: {
      borderBottomWidth: 1,
      borderBottomColor: colors.surfaceBorder,
      backgroundColor: colors.surfaceElevated,
    },
    archiveHeader: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      paddingHorizontal: 14,
      paddingVertical: 10,
    },
    archiveIconCircle: {
      width: 46,
      height: 46,
      borderRadius: 23,
      backgroundColor: colors.surfaceAlt,
      alignItems: "center",
      justifyContent: "center",
    },
    archiveTitle: { color: colors.text, fontSize: 14.5, fontWeight: "600" },
    archiveSub: { color: colors.textMuted, fontSize: 12, marginTop: 2 },
    archiveListWrap: {
      backgroundColor: colors.bg,
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: 14,
      paddingVertical: 11,
      gap: 12,
      borderBottomWidth: 1,
      borderBottomColor: colors.rowSeparator,
    },
    rowPinned: {
      backgroundColor: isDark ? "rgba(51, 144, 236, 0.05)" : "rgba(34, 128, 222, 0.04)",
    },
    avatarWrap: { position: "relative" },
    avatar: {
      width: 46,
      height: 46,
      borderRadius: 23,
      alignItems: "center",
      justifyContent: "center",
    },
    avatarText: { color: "#fff", fontWeight: "700", fontSize: 15 },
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
    presenceDotSmall: {
      position: "absolute",
      right: -1,
      bottom: -1,
      width: 10,
      height: 10,
      borderRadius: 5,
      borderWidth: 2,
      borderColor: colors.surface,
    },
    presenceDotOnline: { backgroundColor: colors.success },
    presenceDotInCall: { backgroundColor: colors.primary },
    rowBody: { flex: 1, minWidth: 0 },
    rowHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
    rowTitleWrap: { flexDirection: "row", alignItems: "center", flex: 1, minWidth: 0 },
    rowTitle: { color: colors.text, fontSize: 15, fontWeight: "600", flexShrink: 1 },
    extBadge: {
      marginLeft: 6,
      backgroundColor: colors.warningSurface,
      borderRadius: 6,
      paddingHorizontal: 5,
      paddingVertical: 1,
    },
    extBadgeText: { color: colors.warningText, fontSize: 10, fontWeight: "600" },
    rowTimeWrap: { flexDirection: "row", alignItems: "center" },
    pinBadge: {
      width: 20,
      height: 20,
      borderRadius: 10,
      backgroundColor: colors.primarySurface,
      alignItems: "center",
      justifyContent: "center",
      marginRight: 5,
    },
    rowTime: { color: colors.textDim, fontSize: 11 },
    rowFooter: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      marginTop: 3,
      gap: 8,
    },
    rowPreview: { color: colors.textMuted, fontSize: 13, flex: 1 },
    draftPrefix: { color: colors.danger, fontWeight: "600" },
    typingPreview: { color: colors.primary, fontSize: 13, fontWeight: "600", flex: 1 },
    unreadBadge: {
      backgroundColor: colors.primary,
      borderRadius: 999,
      paddingHorizontal: 7,
      paddingVertical: 2,
    },
    unreadBadgeMuted: {
      backgroundColor: colors.textDim,
    },
    unreadText: { color: "#fff", fontSize: 11, fontWeight: "700" },
    emptyWrap: { paddingHorizontal: 20, paddingTop: 56 },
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
    emptyText: { color: colors.textMuted, fontSize: 13, textAlign: "center", lineHeight: 18 },
    emptyCtaBtn: {
      marginTop: 4,
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      backgroundColor: colors.primary,
      borderRadius: 10,
      paddingHorizontal: 16,
      paddingVertical: 10,
    },
    emptyCtaText: { color: "#fff", fontSize: 13, fontWeight: "600" },
    modalBackdrop: {
      flex: 1,
      backgroundColor: colors.backdrop,
      justifyContent: "flex-end",
    },
    modalCard: {
      backgroundColor: colors.surface,
      borderTopLeftRadius: 20,
      borderTopRightRadius: 20,
      padding: 16,
      maxHeight: "84%",
    },
    modalHeader: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      marginBottom: 12,
    },
    modalTitle: { color: colors.text, fontSize: 17, fontWeight: "700" },
    modeSwitch: {
      flexDirection: "row",
      backgroundColor: colors.bg,
      borderRadius: 10,
      padding: 4,
      marginBottom: 12,
    },
    modeBtn: { flex: 1, alignItems: "center", paddingVertical: 7, borderRadius: 8 },
    modeBtnActive: { backgroundColor: colors.surfaceAlt },
    modeBtnText: { color: colors.textMuted, fontSize: 13, fontWeight: "500" },
    modeBtnTextActive: { color: colors.text, fontWeight: "700" },
    modalInput: {
      backgroundColor: colors.surfaceAlt,
      color: colors.text,
      borderRadius: 10,
      paddingHorizontal: 12,
      paddingVertical: 10,
      fontSize: 14,
      marginBottom: 8,
    },
    toggleCreateChannelBtn: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      paddingVertical: 6,
    },
    toggleCreateChannelText: { color: colors.primary, fontSize: 13, fontWeight: "600" },
    switchRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingVertical: 4,
    },
    switchLabel: { color: colors.text, fontSize: 13 },
    joinChannelBtn: {
      backgroundColor: colors.primary,
      borderRadius: 8,
      paddingHorizontal: 12,
      paddingVertical: 6,
    },
    joinedChannelBtn: {
      backgroundColor: colors.surfaceAlt,
    },
    joinChannelText: { color: "#fff", fontSize: 12, fontWeight: "600" },
    joinedChannelText: { color: colors.text },
    emptyChannelsText: {
      color: colors.textMuted,
      fontSize: 13,
      textAlign: "center",
      paddingVertical: 28,
    },
    userRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      paddingVertical: 9,
      borderBottomWidth: 1,
      borderBottomColor: colors.surfaceBorder,
    },
    avatarSmall: {
      width: 36,
      height: 36,
      borderRadius: 18,
      alignItems: "center",
      justifyContent: "center",
    },
    avatarSmallText: { color: "#fff", fontWeight: "700", fontSize: 12 },
    userName: { color: colors.text, fontSize: 14, fontWeight: "600" },
    userEmail: { color: colors.textMuted, fontSize: 11 },
    createGroupBtn: {
      marginTop: 12,
      backgroundColor: colors.primary,
      borderRadius: 10,
      paddingVertical: 12,
      alignItems: "center",
    },
    createGroupText: { color: "#fff", fontWeight: "600", fontSize: 14 },
    centerBackdrop: {
      flex: 1,
      backgroundColor: colors.backdrop,
      justifyContent: "center",
      padding: 24,
    },
    actionCard: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      padding: 14,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
    },
    actionCardTitle: {
      color: colors.text,
      fontSize: 15,
      fontWeight: "700",
      paddingBottom: 10,
      marginBottom: 4,
      borderBottomWidth: 1,
      borderBottomColor: colors.surfaceBorder,
    },
    actionRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      paddingVertical: 10,
    },
    actionText: { color: colors.text, fontSize: 14 },
    globalFilterRow: {
      flexDirection: "row",
      marginBottom: 8,
    },
    globalResultRow: {
      paddingVertical: 10,
      borderBottomWidth: 1,
      borderBottomColor: colors.surfaceBorder,
    },
    globalResultChat: { color: colors.primary, fontSize: 13, fontWeight: "700", flex: 1 },
    globalResultMeta: { color: colors.text, fontSize: 12.5, marginTop: 3 },
  });
