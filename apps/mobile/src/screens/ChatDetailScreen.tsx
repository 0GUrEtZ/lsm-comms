import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import * as ImagePicker from "expo-image-picker";
import { Ionicons } from "@expo/vector-icons";
import type { Socket } from "socket.io-client";
import { buildAuthAssetUrl, mobileApi } from "../api";
import { COLORS, formatShortTime, getAvatarColor, getInitials } from "../theme";
import type { ChatMessageDTO, ConversationSummaryDTO } from "../types";

interface ChatDetailScreenProps {
  serverUrl: string;
  token: string;
  currentUserId: string;
  conversation: ConversationSummaryDTO;
  socket: Socket | null;
  onBack: () => void;
  onStartDirectCall?: (conversationId: string, withVideo: boolean) => void;
}

const QUICK_REACTIONS = ["👍", "❤️", "🔥", "😂", "🤡"];

export function ChatDetailScreen({
  serverUrl,
  token,
  currentUserId,
  conversation,
  socket,
  onBack,
  onStartDirectCall,
}: ChatDetailScreenProps) {
  const [messages, setMessages] = useState<ChatMessageDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [text, setText] = useState("");
  const [replyTo, setReplyTo] = useState<ChatMessageDTO | null>(null);
  const [menuMessage, setMenuMessage] = useState<ChatMessageDTO | null>(null);
  const [pinnedModalOpen, setPinnedModalOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listRef = useRef<FlatList<ChatMessageDTO>>(null);

  const canPost = !conversation.isBroadcast || conversation.myRole !== "readonly";
  const canDirectCall =
    (conversation.type === "dm" || conversation.type === "group") && Boolean(onStartDirectCall);

  const loadMessages = useCallback(async () => {
    setLoading(true);
    try {
      const res = await mobileApi.listMessages(serverUrl, token, conversation.id);
      setMessages(res.messages);
      void mobileApi.markConversationRead(serverUrl, token, conversation.id).catch(() => {});
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось загрузить сообщения");
    } finally {
      setLoading(false);
    }
  }, [serverUrl, token, conversation.id]);

  useEffect(() => {
    void loadMessages();
  }, [loadMessages]);

  useEffect(() => {
    if (!socket) return;
    socket.emit("conversation:join", conversation.id);

    const onNew = (msg: ChatMessageDTO) => {
      if (msg.conversationId !== conversation.id) return;
      setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
      void mobileApi.markConversationRead(serverUrl, token, conversation.id).catch(() => {});
    };

    const onReaction = (payload: {
      conversationId: string;
      messageId: string;
      reactions: ChatMessageDTO["reactions"];
    }) => {
      if (payload.conversationId !== conversation.id) return;
      setMessages((prev) =>
        prev.map((m) =>
          m.id === payload.messageId ? { ...m, reactions: payload.reactions } : m,
        ),
      );
    };

    const onPinned = (payload: {
      conversationId: string;
      messageId: string;
      pinnedAt: string | null;
    }) => {
      if (payload.conversationId !== conversation.id) return;
      setMessages((prev) =>
        prev.map((m) =>
          m.id === payload.messageId ? { ...m, pinnedAt: payload.pinnedAt } : m,
        ),
      );
    };

    socket.on("message:new", onNew);
    socket.on("message:reaction", onReaction);
    socket.on("message:pinned", onPinned);

    return () => {
      socket.emit("conversation:leave", conversation.id);
      socket.off("message:new", onNew);
      socket.off("message:reaction", onReaction);
      socket.off("message:pinned", onPinned);
    };
  }, [socket, conversation.id, serverUrl, token]);

  const pinnedMessages = useMemo(
    () => messages.filter((m) => Boolean(m.pinnedAt || m.personalPinnedAt)),
    [messages],
  );

  const handleSend = async () => {
    const content = text.trim();
    if (!content || sending) return;
    setSending(true);
    setError(null);
    try {
      const res = await mobileApi.sendMessage(serverUrl, token, conversation.id, {
        content,
        replyToId: replyTo?.id,
      });
      setMessages((prev) =>
        prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
      );
      setText("");
      setReplyTo(null);
      setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 80);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось отправить сообщение");
    } finally {
      setSending(false);
    }
  };

  const handlePickImage = async () => {
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        setError("Нет доступа к галерее");
        return;
      }
      const picked = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images"],
        quality: 0.85,
      });
      if (picked.canceled || !picked.assets[0]) return;
      const asset = picked.assets[0];
      setSending(true);
      const res = await mobileApi.uploadAttachment(
        serverUrl,
        token,
        conversation.id,
        {
          uri: asset.uri,
          name: asset.fileName || `photo-${Date.now()}.jpg`,
          type: asset.mimeType || "image/jpeg",
        },
        text.trim() || undefined,
      );
      setMessages((prev) =>
        prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
      );
      setText("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось загрузить фото");
    } finally {
      setSending(false);
    }
  };

  const handleReact = async (msg: ChatMessageDTO, emoji: string) => {
    setMenuMessage(null);
    try {
      const res = await mobileApi.toggleReaction(serverUrl, token, conversation.id, msg.id, emoji);
      setMessages((prev) =>
        prev.map((m) => (m.id === msg.id ? { ...m, reactions: res.reactions } : m)),
      );
    } catch {
      // Ignore
    }
  };

  const handleTogglePin = async (msg: ChatMessageDTO) => {
    setMenuMessage(null);
    try {
      const res = await mobileApi.pinMessage(
        serverUrl,
        token,
        conversation.id,
        msg.id,
        !msg.pinnedAt,
      );
      setMessages((prev) =>
        prev.map((m) => (m.id === msg.id ? { ...m, pinnedAt: res.pinnedAt } : m)),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось закрепить сообщение");
    }
  };

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      {/* Шапка чата */}
      <View style={styles.header}>
        <Pressable testID="chat-back-btn" style={styles.backBtn} onPress={onBack}>
          <Ionicons name="arrow-back" size={22} color={COLORS.text} />
        </Pressable>
        <View style={[styles.avatar, { backgroundColor: getAvatarColor(conversation.title) }]}>
          <Text style={styles.avatarText}>{getInitials(conversation.title)}</Text>
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.title} numberOfLines={1}>
            {conversation.title}
          </Text>
          <Text style={styles.subtitle} numberOfLines={1}>
            {conversation.type === "dm"
              ? conversation.hasExternalParticipants
                ? "Внешний собеседник"
                : "Личный чат"
              : `${conversation.memberCount} участн.`}
          </Text>
        </View>
        {canDirectCall && (
          <View style={styles.callBtns}>
            <Pressable
              testID="chat-audio-call-btn"
              style={styles.callIconBtn}
              onPress={() => onStartDirectCall?.(conversation.id, false)}
            >
              <Ionicons name="call" size={18} color={COLORS.primary} />
            </Pressable>
            <Pressable
              testID="chat-video-call-btn"
              style={styles.callIconBtn}
              onPress={() => onStartDirectCall?.(conversation.id, true)}
            >
              <Ionicons name="videocam" size={18} color={COLORS.primary} />
            </Pressable>
          </View>
        )}
      </View>

      {/* Баннер закрепленных сообщений */}
      {pinnedMessages.length > 0 && (
        <Pressable style={styles.pinBanner} onPress={() => setPinnedModalOpen(true)}>
          <Ionicons name="pin" size={14} color={COLORS.primary} />
          <Text style={styles.pinBannerText} numberOfLines={1}>
            Закреплено ({pinnedMessages.length}): {pinnedMessages[pinnedMessages.length - 1]!.content}
          </Text>
        </Pressable>
      )}

      {error && (
        <View style={styles.errorBanner}>
          <Text style={styles.errorText}>{error}</Text>
        </View>
      )}

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={COLORS.primary} />
        </View>
      ) : (
        <FlatList
          ref={listRef}
          data={messages}
          keyExtractor={(m) => m.id}
          contentContainerStyle={styles.listContent}
          onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: false })}
          renderItem={({ item }) => {
            const isSystem = item.type === "system" || item.type === "call_log";
            if (isSystem) {
              return (
                <View style={styles.systemMsg}>
                  <Text style={styles.systemMsgText}>{item.content}</Text>
                </View>
              );
            }
            const isMine = item.senderId === currentUserId;
            return (
              <Pressable
                onLongPress={() => setMenuMessage(item)}
                style={[styles.bubbleWrap, isMine ? styles.bubbleWrapMine : styles.bubbleWrapOther]}
              >
                <View
                  style={[styles.bubble, isMine ? styles.bubbleMine : styles.bubbleOther]}
                >
                  {!isMine && (
                    <Text style={styles.senderName}>
                      {item.senderName}
                      {item.senderRole === "ai_agent" ? " · ИИ" : ""}
                    </Text>
                  )}

                  {item.replyTo && (
                    <View style={styles.replyQuote}>
                      <Text style={styles.replyQuoteAuthor} numberOfLines={1}>
                        {item.replyTo.senderName}
                      </Text>
                      <Text style={styles.replyQuoteText} numberOfLines={1}>
                        {item.replyTo.content}
                      </Text>
                    </View>
                  )}

                  {item.attachments?.map((att) =>
                    att.kind === "image" ? (
                      <Image
                        key={att.id}
                        source={{ uri: buildAuthAssetUrl(serverUrl, att.url, token) }}
                        style={styles.attImage}
                        resizeMode="cover"
                      />
                    ) : (
                      <View key={att.id} style={styles.attFile}>
                        <Ionicons name="document-attach-outline" size={16} color={COLORS.primary} />
                        <Text style={styles.attFileName} numberOfLines={1}>
                          {att.fileName}
                        </Text>
                      </View>
                    ),
                  )}

                  <Text style={styles.msgText}>{item.content}</Text>

                  <View style={styles.msgMeta}>
                    {item.pinnedAt && (
                      <Ionicons
                        name="pin"
                        size={11}
                        color={COLORS.textMuted}
                        style={{ marginRight: 4 }}
                      />
                    )}
                    <Text style={styles.msgTime}>{formatShortTime(item.createdAt)}</Text>
                  </View>

                  {item.reactions && item.reactions.length > 0 && (
                    <View style={styles.reactionsRow}>
                      {item.reactions.map((r) => (
                        <Pressable
                          key={r.emoji}
                          style={[
                            styles.reactionBadge,
                            r.reactedByMe && styles.reactionBadgeActive,
                          ]}
                          onPress={() => void handleReact(item, r.emoji)}
                        >
                          <Text style={styles.reactionText}>
                            {r.emoji} {r.count}
                          </Text>
                        </Pressable>
                      ))}
                    </View>
                  )}
                </View>
              </Pressable>
            );
          }}
        />
      )}

      {canPost ? (
        <View style={styles.composerWrap}>
          {replyTo && (
            <View style={styles.replyBar}>
              <View style={{ flex: 1 }}>
                <Text style={styles.replyBarTitle}>Ответ для {replyTo.senderName}</Text>
                <Text style={styles.replyBarBody} numberOfLines={1}>
                  {replyTo.content}
                </Text>
              </View>
              <Pressable onPress={() => setReplyTo(null)}>
                <Ionicons name="close" size={18} color={COLORS.textMuted} />
              </Pressable>
            </View>
          )}
          <View style={styles.composerRow}>
            <Pressable style={styles.attachBtn} onPress={() => void handlePickImage()}>
              <Ionicons name="image-outline" size={22} color={COLORS.textMuted} />
            </Pressable>
            <TextInput
              testID="chat-message-input"
              style={styles.input}
              placeholder="Сообщение..."
              placeholderTextColor={COLORS.textDim}
              value={text}
              onChangeText={setText}
              multiline
            />
            <Pressable
              testID="chat-send-btn"
              style={[styles.sendBtn, (!text.trim() || sending) && { opacity: 0.45 }]}
              disabled={!text.trim() || sending}
              onPress={() => void handleSend()}
            >
              <Ionicons name="send" size={18} color="#fff" />
            </Pressable>
          </View>
        </View>
      ) : (
        <View style={styles.readOnlyBar}>
          <Text style={styles.readOnlyText}>Канал только для чтения</Text>
        </View>
      )}

      {/* Контекстное меню сообщения */}
      <Modal visible={Boolean(menuMessage)} transparent animationType="fade">
        <Pressable style={styles.menuBackdrop} onPress={() => setMenuMessage(null)}>
          {menuMessage && (
            <View style={styles.menuCard}>
              <View style={styles.quickReactions}>
                {QUICK_REACTIONS.map((emoji) => (
                  <Pressable
                    key={emoji}
                    style={styles.quickReactionBtn}
                    onPress={() => void handleReact(menuMessage, emoji)}
                  >
                    <Text style={{ fontSize: 22 }}>{emoji}</Text>
                  </Pressable>
                ))}
              </View>
              <Pressable
                style={styles.menuAction}
                onPress={() => {
                  setReplyTo(menuMessage);
                  setMenuMessage(null);
                }}
              >
                <Ionicons name="arrow-undo-outline" size={18} color={COLORS.text} />
                <Text style={styles.menuActionText}>Ответить</Text>
              </Pressable>
              <Pressable
                style={styles.menuAction}
                onPress={() => void handleTogglePin(menuMessage)}
              >
                <Ionicons name="pin-outline" size={18} color={COLORS.text} />
                <Text style={styles.menuActionText}>
                  {menuMessage.pinnedAt ? "Открепить" : "Закрепить для всех"}
                </Text>
              </Pressable>
            </View>
          )}
        </Pressable>
      </Modal>

      {/* Список закрепленных сообщений */}
      <Modal visible={pinnedModalOpen} transparent animationType="slide">
        <View style={styles.menuBackdrop}>
          <View style={styles.pinnedModal}>
            <View style={styles.pinnedHeader}>
              <Text style={styles.pinnedTitle}>Закреплённые сообщения</Text>
              <Pressable onPress={() => setPinnedModalOpen(false)}>
                <Ionicons name="close" size={22} color={COLORS.textMuted} />
              </Pressable>
            </View>
            <FlatList
              data={pinnedMessages}
              keyExtractor={(m) => m.id}
              renderItem={({ item }) => (
                <View style={styles.pinnedItem}>
                  <Text style={styles.pinnedAuthor}>{item.senderName}</Text>
                  <Text style={styles.pinnedContent}>{item.content}</Text>
                </View>
              )}
            />
          </View>
        </View>
      </Modal>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bg },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 10,
    paddingVertical: 10,
    backgroundColor: COLORS.surface,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.surfaceBorder,
  },
  backBtn: { padding: 6 },
  avatar: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: "center",
    justifyContent: "center",
  },
  avatarText: { color: "#fff", fontWeight: "700", fontSize: 13 },
  title: { color: COLORS.text, fontSize: 15, fontWeight: "700" },
  subtitle: { color: COLORS.textMuted, fontSize: 11 },
  callBtns: { flexDirection: "row", gap: 6 },
  callIconBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: COLORS.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
  },
  pinBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    backgroundColor: COLORS.surface,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.surfaceBorder,
  },
  pinBannerText: { flex: 1, color: COLORS.text, fontSize: 12 },
  errorBanner: { backgroundColor: "rgba(244,63,94,0.2)", padding: 8 },
  errorText: { color: "#fecdd3", fontSize: 12, textAlign: "center" },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  listContent: { padding: 12, gap: 8 },
  systemMsg: {
    alignSelf: "center",
    backgroundColor: "rgba(255,255,255,0.08)",
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 4,
    marginVertical: 4,
  },
  systemMsgText: { color: COLORS.textMuted, fontSize: 11, textAlign: "center" },
  bubbleWrap: { flexDirection: "row", marginVertical: 2 },
  bubbleWrapMine: { justifyContent: "flex-end" },
  bubbleWrapOther: { justifyContent: "flex-start" },
  bubble: { maxWidth: "82%", borderRadius: 14, paddingHorizontal: 12, paddingVertical: 8 },
  bubbleMine: { backgroundColor: COLORS.outgoingBubble, borderBottomRightRadius: 4 },
  bubbleOther: { backgroundColor: COLORS.incomingBubble, borderBottomLeftRadius: 4 },
  senderName: { color: COLORS.primary, fontSize: 11, fontWeight: "600", marginBottom: 3 },
  replyQuote: {
    borderLeftWidth: 2,
    borderLeftColor: COLORS.primary,
    paddingLeft: 8,
    marginBottom: 5,
  },
  replyQuoteAuthor: { color: COLORS.primary, fontSize: 11, fontWeight: "600" },
  replyQuoteText: { color: COLORS.textMuted, fontSize: 11 },
  attImage: { width: 220, height: 150, borderRadius: 10, marginBottom: 6 },
  attFile: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: "rgba(0,0,0,0.2)",
    borderRadius: 8,
    padding: 8,
    marginBottom: 6,
  },
  attFileName: { color: COLORS.text, fontSize: 12, flex: 1 },
  msgText: { color: COLORS.text, fontSize: 14, lineHeight: 19 },
  msgMeta: { flexDirection: "row", alignItems: "center", justifyContent: "flex-end", marginTop: 3 },
  msgTime: { color: COLORS.textMuted, fontSize: 10 },
  reactionsRow: { flexDirection: "row", flexWrap: "wrap", gap: 4, marginTop: 6 },
  reactionBadge: {
    backgroundColor: "rgba(255,255,255,0.08)",
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  reactionBadgeActive: { backgroundColor: "rgba(51,144,236,0.35)" },
  reactionText: { color: COLORS.text, fontSize: 12 },
  composerWrap: {
    backgroundColor: COLORS.surface,
    borderTopWidth: 1,
    borderTopColor: COLORS.surfaceBorder,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  replyBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderLeftWidth: 3,
    borderLeftColor: COLORS.primary,
    paddingLeft: 8,
    paddingBottom: 6,
    marginBottom: 4,
  },
  replyBarTitle: { color: COLORS.primary, fontSize: 11, fontWeight: "600" },
  replyBarBody: { color: COLORS.textMuted, fontSize: 12 },
  composerRow: { flexDirection: "row", alignItems: "flex-end", gap: 8 },
  attachBtn: { padding: 8 },
  input: {
    flex: 1,
    maxHeight: 110,
    backgroundColor: COLORS.surfaceAlt,
    color: COLORS.text,
    borderRadius: 20,
    paddingHorizontal: 14,
    paddingVertical: 9,
    fontSize: 14,
  },
  sendBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: COLORS.primary,
    alignItems: "center",
    justifyContent: "center",
  },
  readOnlyBar: {
    padding: 12,
    backgroundColor: COLORS.surface,
    borderTopWidth: 1,
    borderTopColor: COLORS.surfaceBorder,
    alignItems: "center",
  },
  readOnlyText: { color: COLORS.textMuted, fontSize: 12 },
  menuBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.6)",
    justifyContent: "center",
    padding: 24,
  },
  menuCard: {
    backgroundColor: COLORS.surface,
    borderRadius: 16,
    padding: 14,
    borderWidth: 1,
    borderColor: COLORS.surfaceBorder,
  },
  quickReactions: {
    flexDirection: "row",
    justifyContent: "space-around",
    paddingBottom: 12,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.surfaceBorder,
    marginBottom: 8,
  },
  quickReactionBtn: { padding: 4 },
  menuAction: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 10 },
  menuActionText: { color: COLORS.text, fontSize: 14 },
  pinnedModal: {
    backgroundColor: COLORS.surface,
    borderRadius: 16,
    padding: 16,
    maxHeight: "70%",
  },
  pinnedHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 10,
  },
  pinnedTitle: { color: COLORS.text, fontSize: 16, fontWeight: "700" },
  pinnedItem: {
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.surfaceBorder,
  },
  pinnedAuthor: { color: COLORS.primary, fontSize: 12, fontWeight: "600" },
  pinnedContent: { color: COLORS.text, fontSize: 13, marginTop: 2 },
});
