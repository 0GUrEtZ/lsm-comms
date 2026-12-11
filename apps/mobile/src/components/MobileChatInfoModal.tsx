import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Image,
  Linking,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { buildAuthAssetUrl, mobileApi } from "../api";
import { formatFileSize, isConversationMuted } from "../chatUtils";
import {
  formatShortDateTime,
  getAvatarColor,
  getInitials,
  useAppTheme,
  type ThemePalette,
} from "../theme";
import type {
  ConversationAttachmentItemDTO,
  ConversationLinkItemDTO,
  ConversationSummaryDTO,
  UserRole,
} from "../types";

type InfoTab = "info" | "media" | "files" | "links";

interface MobileChatInfoModalProps {
  visible: boolean;
  serverUrl: string;
  token: string;
  currentUserId: string;
  currentUserRole?: UserRole;
  conversation: ConversationSummaryDTO;
  onClose: () => void;
  onConversationUpdated?: (conv: ConversationSummaryDTO) => void;
  onLeftConversation?: (conversationId: string) => void;
  onOpenImageLightbox: (url: string, fileName: string) => void;
  onJumpToMessage: (messageId: string) => void;
}

export function MobileChatInfoModal({
  visible,
  serverUrl,
  token,
  currentUserId,
  currentUserRole,
  conversation,
  onClose,
  onConversationUpdated,
  onLeftConversation,
  onOpenImageLightbox,
  onJumpToMessage,
}: MobileChatInfoModalProps) {
  const insets = useSafeAreaInsets();
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [tab, setTab] = useState<InfoTab>("info");
  const [titleInput, setTitleInput] = useState(conversation.title);
  const [descInput, setDescInput] = useState(conversation.description ?? "");
  const [savingInfo, setSavingInfo] = useState(false);
  const [prefBusy, setPrefBusy] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [mediaItems, setMediaItems] = useState<ConversationAttachmentItemDTO[]>([]);
  const [fileItems, setFileItems] = useState<ConversationAttachmentItemDTO[]>([]);
  const [linkItems, setLinkItems] = useState<ConversationLinkItemDTO[]>([]);
  const [loadingTab, setLoadingTab] = useState(false);

  const canManage =
    conversation.type !== "dm" &&
    conversation.type !== "meeting" &&
    (conversation.myRole === "owner" ||
      conversation.myRole === "admin" ||
      currentUserRole === "admin");

  const canLeave =
    (conversation.type === "group" || conversation.type === "channel") &&
    conversation.myRole !== null;

  const muted = isConversationMuted(conversation);

  useEffect(() => {
    setTitleInput(conversation.title);
    setDescInput(conversation.description ?? "");
    setError(null);
  }, [conversation.id, conversation.title, conversation.description, visible]);

  const loadAttachmentsTab = useCallback(
    async (targetTab: Exclude<InfoTab, "info">) => {
      setLoadingTab(true);
      setError(null);
      try {
        const res = await mobileApi.listConversationAttachments(
          serverUrl,
          token,
          conversation.id,
          { kind: targetTab, limit: 50 },
        );
        if (res.kind === "media") setMediaItems(res.items);
        else if (res.kind === "files") setFileItems(res.items);
        else if (res.kind === "links") setLinkItems(res.items);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Не удалось загрузить вложения");
      } finally {
        setLoadingTab(false);
      }
    },
    [conversation.id, serverUrl, token],
  );

  useEffect(() => {
    if (!visible || tab === "info") return;
    void loadAttachmentsTab(tab);
  }, [visible, tab, loadAttachmentsTab]);

  const handleSaveConversation = async () => {
    const cleanTitle = titleInput.trim();
    if (!cleanTitle || savingInfo) return;
    setSavingInfo(true);
    setError(null);
    try {
      const res = await mobileApi.updateConversation(serverUrl, token, conversation.id, {
        title: cleanTitle,
        description: descInput.trim() || null,
      });
      onConversationUpdated?.(res.conversation);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось сохранить настройки чата");
    } finally {
      setSavingInfo(false);
    }
  };

  const handleToggleMute = async () => {
    if (prefBusy) return;
    setPrefBusy(true);
    setError(null);
    const nextMutedUntil = muted ? null : new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString();
    try {
      const res = await mobileApi.updateConversationPreferences(serverUrl, token, conversation.id, {
        mutedUntil: nextMutedUntil,
      });
      onConversationUpdated?.({
        ...conversation,
        mutedUntil: res.preferences.mutedUntil,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось обновить уведомления");
    } finally {
      setPrefBusy(false);
    }
  };

  const handleToggleArchive = async () => {
    if (prefBusy) return;
    setPrefBusy(true);
    setError(null);
    try {
      const res = await mobileApi.updateConversationPreferences(serverUrl, token, conversation.id, {
        isArchived: !conversation.isArchived,
      });
      onConversationUpdated?.({
        ...conversation,
        isArchived: res.preferences.isArchived,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось обновить архив");
    } finally {
      setPrefBusy(false);
    }
  };

  const handleLeave = () => {
    Alert.alert(
      conversation.type === "channel" ? "Отписаться от канала?" : "Покинуть группу?",
      `Вы уверены, что хотите выйти из «${conversation.title}»?`,
      [
        { text: "Отмена", style: "cancel" },
        {
          text: "Выйти",
          style: "destructive",
          onPress: () => {
            void (async () => {
              setLeaving(true);
              setError(null);
              try {
                await mobileApi.removeConversationMember(
                  serverUrl,
                  token,
                  conversation.id,
                  currentUserId,
                );
                onClose();
                onLeftConversation?.(conversation.id);
              } catch (err) {
                setError(err instanceof Error ? err.message : "Не удалось выйти из чата");
              } finally {
                setLeaving(false);
              }
            })();
          },
        },
      ],
    );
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
            <Text style={styles.headerTitle}>Информация о чате</Text>
            <Pressable
              hitSlop={8}
              style={({ pressed }) => [pressed && { opacity: 0.72 }]}
              onPress={onClose}
            >
              <Ionicons name="close" size={22} color={colors.textMuted} />
            </Pressable>
          </View>

          <View style={styles.tabsRow}>
            {(
              [
                { key: "info", label: "О чате" },
                { key: "media", label: "Медиа" },
                { key: "files", label: "Файлы" },
                { key: "links", label: "Ссылки" },
              ] as const
            ).map((item) => (
              <Pressable
                key={item.key}
                style={({ pressed }) => [
                  styles.tabBtn,
                  tab === item.key && styles.tabBtnActive,
                  pressed && { opacity: 0.72 },
                ]}
                onPress={() => setTab(item.key)}
              >
                <Text style={[styles.tabText, tab === item.key && styles.tabTextActive]}>
                  {item.label}
                </Text>
              </Pressable>
            ))}
          </View>

          {error && (
            <View style={styles.errBanner}>
              <Text style={styles.errText}>{error}</Text>
            </View>
          )}

          {tab === "info" ? (
            <View style={styles.infoBody}>
              <View style={styles.profileRow}>
                <View style={[styles.avatar, { backgroundColor: getAvatarColor(conversation.title) }]}>
                  <Text style={styles.avatarText}>{getInitials(conversation.title)}</Text>
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.convTitle}>{conversation.title}</Text>
                  <Text style={styles.convSub}>
                    {conversation.type === "dm"
                      ? "Личный чат"
                      : `${conversation.type === "channel" ? "Канал" : "Группа"} · ${conversation.memberCount} участн.`}
                  </Text>
                  {Boolean(conversation.description) && (
                    <Text style={styles.convDesc}>{conversation.description}</Text>
                  )}
                </View>
              </View>

              {canManage && (
                <View style={styles.editSection}>
                  <Text style={styles.label}>Название</Text>
                  <TextInput
                    style={styles.input}
                    value={titleInput}
                    onChangeText={setTitleInput}
                    placeholder="Название"
                    placeholderTextColor={colors.textDim}
                  />
                  <Text style={styles.label}>Описание</Text>
                  <TextInput
                    style={styles.input}
                    value={descInput}
                    onChangeText={setDescInput}
                    placeholder="Описание (необязательно)"
                    placeholderTextColor={colors.textDim}
                    multiline
                  />
                  <Pressable
                    style={({ pressed }) => [
                      styles.saveBtn,
                      (!titleInput.trim() || savingInfo) && { opacity: 0.5 },
                      pressed && { opacity: 0.72 },
                    ]}
                    disabled={!titleInput.trim() || savingInfo}
                    onPress={() => void handleSaveConversation()}
                  >
                    <Text style={styles.saveBtnText}>
                      {savingInfo ? "Сохранение..." : "Сохранить изменения"}
                    </Text>
                  </Pressable>
                </View>
              )}

              <View style={styles.actionsSection}>
                <Pressable
                  style={({ pressed }) => [styles.actionRow, pressed && { opacity: 0.72 }]}
                  disabled={prefBusy}
                  onPress={() => void handleToggleMute()}
                >
                  <Ionicons
                    name={muted ? "notifications-outline" : "notifications-off-outline"}
                    size={19}
                    color={colors.text}
                  />
                  <Text style={styles.actionText}>
                    {muted ? "Включить уведомления" : "Отключить уведомления на 8 ч"}
                  </Text>
                </Pressable>

                {conversation.type !== "meeting" && (
                  <Pressable
                    style={({ pressed }) => [styles.actionRow, pressed && { opacity: 0.72 }]}
                    disabled={prefBusy}
                    onPress={() => void handleToggleArchive()}
                  >
                    <Ionicons name="archive-outline" size={19} color={colors.text} />
                    <Text style={styles.actionText}>
                      {conversation.isArchived ? "Убрать из архива" : "Переместить в архив"}
                    </Text>
                  </Pressable>
                )}

                {canLeave && (
                  <Pressable
                    style={({ pressed }) => [styles.actionRow, pressed && { opacity: 0.72 }]}
                    disabled={leaving}
                    onPress={handleLeave}
                  >
                    <Ionicons name="exit-outline" size={19} color={colors.danger} />
                    <Text style={[styles.actionText, { color: colors.danger }]}>
                      {leaving
                        ? "Выход..."
                        : conversation.type === "channel"
                          ? "Отписаться от канала"
                          : "Покинуть группу"}
                    </Text>
                  </Pressable>
                )}
              </View>
            </View>
          ) : loadingTab ? (
            <View style={styles.center}>
              <ActivityIndicator color={colors.primary} />
            </View>
          ) : tab === "media" ? (
            <FlatList
              data={mediaItems}
              keyExtractor={(item) => item.id}
              numColumns={3}
              style={{ maxHeight: 360 }}
              ListEmptyComponent={<Text style={styles.emptyText}>Медиафайлов пока нет</Text>}
              renderItem={({ item }) => {
                const url = buildAuthAssetUrl(serverUrl, item.url, token);
                return (
                  <Pressable
                    style={({ pressed }) => [styles.mediaTile, pressed && { opacity: 0.72 }]}
                    onPress={() => {
                      if (item.kind === "image") {
                        onOpenImageLightbox(url, item.fileName);
                      } else {
                        void Linking.openURL(url).catch(() => {});
                      }
                    }}
                  >
                    {item.kind === "image" ? (
                      <Image source={{ uri: url }} style={styles.mediaImg} resizeMode="cover" />
                    ) : (
                      <View style={styles.videoTile}>
                        <Ionicons name="videocam" size={24} color={colors.text} />
                      </View>
                    )}
                  </Pressable>
                );
              }}
            />
          ) : tab === "files" ? (
            <FlatList
              data={fileItems}
              keyExtractor={(item) => item.id}
              style={{ maxHeight: 360 }}
              ListEmptyComponent={<Text style={styles.emptyText}>Файлов пока нет</Text>}
              renderItem={({ item }) => (
                <Pressable
                  style={({ pressed }) => [styles.itemRow, pressed && { opacity: 0.72 }]}
                  onPress={() => {
                    const url = buildAuthAssetUrl(serverUrl, item.url, token);
                    void Linking.openURL(url).catch(() => {});
                  }}
                >
                  <Ionicons
                    name={item.kind === "audio" ? "mic-outline" : "document-outline"}
                    size={20}
                    color={colors.primary}
                  />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.itemTitle} numberOfLines={1}>
                      {item.fileName}
                    </Text>
                    <Text style={styles.itemSub}>
                      {item.senderName} · {formatFileSize(item.sizeBytes)} ·{" "}
                      {formatShortDateTime(item.createdAt)}
                    </Text>
                  </View>
                  <Pressable
                    hitSlop={8}
                    style={({ pressed }) => [styles.jumpChip, pressed && { opacity: 0.72 }]}
                    onPress={() => {
                      onClose();
                      onJumpToMessage(item.messageId);
                    }}
                  >
                    <Text style={styles.jumpChipText}>К сообщ.</Text>
                  </Pressable>
                </Pressable>
              )}
            />
          ) : (
            <FlatList
              data={linkItems}
              keyExtractor={(item) => item.id}
              style={{ maxHeight: 360 }}
              ListEmptyComponent={<Text style={styles.emptyText}>Ссылок пока нет</Text>}
              renderItem={({ item }) => {
                const primaryUrl = item.urls[0] || "";
                const previewTitle = item.linkPreviews[0]?.title;
                return (
                  <Pressable
                    style={({ pressed }) => [styles.itemRow, pressed && { opacity: 0.72 }]}
                    onPress={() => {
                      if (/^https?:\/\//i.test(primaryUrl)) {
                        void Linking.openURL(primaryUrl).catch(() => {});
                      }
                    }}
                  >
                    <Ionicons name="link-outline" size={20} color={colors.primary} />
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={styles.itemTitle} numberOfLines={1}>
                        {previewTitle || primaryUrl}
                      </Text>
                      <Text style={styles.itemSub} numberOfLines={1}>
                        {primaryUrl}
                      </Text>
                      <Text style={styles.itemSub}>
                        {item.senderName} · {formatShortDateTime(item.createdAt)}
                      </Text>
                    </View>
                    <Pressable
                      hitSlop={8}
                      style={({ pressed }) => [styles.jumpChip, pressed && { opacity: 0.72 }]}
                      onPress={() => {
                        onClose();
                        onJumpToMessage(item.messageId);
                      }}
                    >
                      <Text style={styles.jumpChipText}>К сообщ.</Text>
                    </Pressable>
                  </Pressable>
                );
              }}
            />
          )}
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
      maxHeight: "86%",
    },
    header: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      marginBottom: 10,
    },
    headerTitle: { color: colors.text, fontSize: 17, fontWeight: "700" },
    tabsRow: {
      flexDirection: "row",
      backgroundColor: colors.bg,
      borderRadius: 10,
      padding: 3,
      marginBottom: 12,
    },
    tabBtn: { flex: 1, alignItems: "center", paddingVertical: 7, borderRadius: 8 },
    tabBtnActive: { backgroundColor: colors.surfaceAlt },
    tabText: { color: colors.textMuted, fontSize: 12, fontWeight: "500" },
    tabTextActive: { color: colors.text, fontWeight: "700" },
    errBanner: {
      backgroundColor: colors.dangerSurface,
      borderRadius: 8,
      padding: 8,
      marginBottom: 8,
    },
    errText: { color: colors.dangerText, fontSize: 12 },
    infoBody: { gap: 14 },
    profileRow: { flexDirection: "row", alignItems: "center", gap: 12 },
    avatar: {
      width: 52,
      height: 52,
      borderRadius: 26,
      alignItems: "center",
      justifyContent: "center",
    },
    avatarText: { color: "#fff", fontSize: 18, fontWeight: "700" },
    convTitle: { color: colors.text, fontSize: 16, fontWeight: "700" },
    convSub: { color: colors.textMuted, fontSize: 12, marginTop: 2 },
    convDesc: { color: colors.text, fontSize: 12.5, marginTop: 4 },
    editSection: {
      gap: 8,
      paddingTop: 8,
      borderTopWidth: 1,
      borderTopColor: colors.surfaceBorder,
    },
    label: { color: colors.textMuted, fontSize: 11, fontWeight: "600" },
    input: {
      backgroundColor: colors.surfaceAlt,
      color: colors.text,
      borderRadius: 10,
      paddingHorizontal: 12,
      paddingVertical: 8,
      fontSize: 13.5,
    },
    saveBtn: {
      backgroundColor: colors.primary,
      borderRadius: 10,
      paddingVertical: 10,
      alignItems: "center",
      marginTop: 2,
    },
    saveBtnText: { color: "#fff", fontSize: 13, fontWeight: "700" },
    actionsSection: {
      borderTopWidth: 1,
      borderTopColor: colors.surfaceBorder,
      paddingTop: 6,
    },
    actionRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      paddingVertical: 11,
    },
    actionText: { color: colors.text, fontSize: 14, fontWeight: "500" },
    center: { paddingVertical: 40, alignItems: "center" },
    emptyText: {
      color: colors.textMuted,
      fontSize: 13,
      textAlign: "center",
      paddingVertical: 32,
    },
    mediaTile: {
      width: "32%",
      aspectRatio: 1,
      margin: "0.66%",
      borderRadius: 8,
      overflow: "hidden",
      backgroundColor: colors.surfaceAlt,
    },
    mediaImg: { width: "100%", height: "100%" },
    videoTile: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
    },
    itemRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      paddingVertical: 10,
      borderBottomWidth: 1,
      borderBottomColor: colors.surfaceBorder,
    },
    itemTitle: { color: colors.text, fontSize: 13.5, fontWeight: "600" },
    itemSub: { color: colors.textMuted, fontSize: 11, marginTop: 2 },
    jumpChip: {
      backgroundColor: colors.surfaceAlt,
      borderRadius: 8,
      paddingHorizontal: 8,
      paddingVertical: 5,
    },
    jumpChipText: { color: colors.primary, fontSize: 11, fontWeight: "600" },
  });
