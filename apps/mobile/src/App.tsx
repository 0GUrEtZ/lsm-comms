import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import { Ionicons } from "@expo/vector-icons";
import type { Socket } from "socket.io-client";
import { ApiError, mobileApi } from "./api";
import { attachMobileAppStateRecovery } from "./callResilience";
import { IncomingCallOverlay } from "./components/IncomingCallOverlay";
import { UpdateModal } from "./components/UpdateModal";
import { connectMobileSocket } from "./socket";
import {
  clearActiveCallRecovery,
  DEFAULT_SERVER_URL,
  getStoredServerUrl,
  getStoredToken,
  loadActiveCallRecovery,
  saveActiveCallRecovery,
  saveServerUrl,
  saveToken,
} from "./storage";
import { COLORS } from "./theme";
import type {
  ActiveCallState,
  CalendarEventDTO,
  ChatFolderDTO,
  ConversationSummaryDTO,
  IncomingCallPayload,
  MeetingSummary,
  PublicUser,
} from "./types";
import { checkForMobileUpdate, type MobileUpdateCheckResult } from "./updater";
import { AuthScreen } from "./screens/AuthScreen";
import { ChatDetailScreen } from "./screens/ChatDetailScreen";
import { ChatsScreen } from "./screens/ChatsScreen";
import { ContactsScreen } from "./screens/ContactsScreen";
import { MeetingRoomScreen } from "./screens/MeetingRoomScreen";
import { MeetingsScreen } from "./screens/MeetingsScreen";
import { SettingsScreen } from "./screens/SettingsScreen";

type MainTab = "chats" | "contacts" | "meetings" | "settings";

export default function App() {
  const [booting, setBooting] = useState(true);
  const [serverUrl, setServerUrl] = useState(DEFAULT_SERVER_URL);
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<PublicUser | null>(null);

  const [activeTab, setActiveTab] = useState<MainTab>("chats");
  const [conversations, setConversations] = useState<ConversationSummaryDTO[]>([]);
  const [folders, setFolders] = useState<ChatFolderDTO[]>([]);
  const [users, setUsers] = useState<PublicUser[]>([]);
  const [meetings, setMeetings] = useState<MeetingSummary[]>([]);
  const [calendarEvents, setCalendarEvents] = useState<CalendarEventDTO[]>([]);
  const [refreshing, setRefreshing] = useState(false);

  const [selectedConversationId, setSelectedConversationId] = useState<string | null>(null);
  const [activeCall, setActiveCall] = useState<ActiveCallState | null>(null);
  const [isCallMinimized, setIsCallMinimized] = useState(false);
  const [incomingCall, setIncomingCall] = useState<IncomingCallPayload | null>(null);
  const [socketInstance, setSocketInstance] = useState<Socket | null>(null);
  const [socketConnected, setSocketConnected] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [updateCheck, setUpdateCheck] = useState<MobileUpdateCheckResult | null>(null);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);

  const socketRef = useRef<Socket | null>(null);
  const activeCallRef = useRef<ActiveCallState | null>(null);
  const callRecoveryAttemptedRef = useRef(false);
  activeCallRef.current = activeCall;

  useEffect(() => {
    if (!activeCall) {
      setIsCallMinimized(false);
      return;
    }
    void saveActiveCallRecovery({
      kind: activeCall.directCallId ? "direct_call" : "meeting",
      callId: activeCall.directCallId ?? undefined,
      meetingId: activeCall.session.meeting.id,
      initialAudio: activeCall.initialAudio,
      initialVideo: activeCall.initialVideo,
    });
  }, [activeCall]);

  // Авто-восстановление активного звонка/встречи после перезапуска приложения
  useEffect(() => {
    if (booting || !token || !user || callRecoveryAttemptedRef.current || activeCallRef.current) {
      return;
    }
    callRecoveryAttemptedRef.current = true;
    void loadActiveCallRecovery().then(async (saved) => {
      if (!saved || activeCallRef.current) return;
      try {
        if (saved.kind === "direct_call" && saved.callId) {
          const res = await mobileApi.rejoinDirectCall(serverUrl, token, saved.callId);
          if (!activeCallRef.current) {
            setActiveCall({
              session: res.session,
              directCallId: saved.callId,
              directCallRinging: res.status === "ringing",
              initialAudio: saved.initialAudio,
              initialVideo: saved.initialVideo,
            });
          }
          return;
        }
        const session = await mobileApi.joinMeeting(serverUrl, token, saved.meetingId);
        if (!activeCallRef.current) {
          setActiveCall({
            session,
            directCallId: null,
            directCallRinging: false,
            initialAudio: saved.initialAudio,
            initialVideo: saved.initialVideo,
          });
        }
      } catch {
        await clearActiveCallRecovery();
      }
    });
  }, [booting, token, user, serverUrl]);

  useEffect(() => {
    let active = true;
    async function bootstrap() {
      const [storedUrl, storedToken] = await Promise.all([
        getStoredServerUrl(),
        getStoredToken(),
      ]);
      if (!active) return;
      setServerUrl(storedUrl);
      if (storedToken) {
        try {
          const meRes = await mobileApi.me(storedUrl, storedToken);
          if (!active) return;
          setToken(storedToken);
          setUser(meRes.user);
        } catch (err) {
          if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
            await saveToken(null);
          } else {
            // Transient network/offline error at startup: keep stored token and show error banner
            setGlobalError("Нет связи с сервером — проверьте интернет и попробуйте снова.");
          }
        }
      }
      if (active) setBooting(false);
    }
    void bootstrap();
    return () => {
      active = false;
    };
  }, []);

  const runUpdateCheck = useCallback(
    async (targetServerUrl: string, openIfAvailable = true): Promise<MobileUpdateCheckResult | null> => {
      try {
        const res = await checkForMobileUpdate(targetServerUrl);
        setUpdateCheck(res);
        if (res.updateAvailable && res.latest && openIfAvailable) {
          setUpdateModalOpen(true);
        }
        return res;
      } catch {
        return null;
      }
    },
    [],
  );

  useEffect(() => {
    if (booting) return;
    const timer = setTimeout(() => {
      void runUpdateCheck(serverUrl, true);
    }, 1500);
    return () => clearTimeout(timer);
  }, [booting, serverUrl, runUpdateCheck]);

  const refreshWorkspace = useCallback(
    async (baseUrl: string, authToken: string): Promise<ConversationSummaryDTO[] | null> => {
      setRefreshing(true);
      try {
        const now = new Date();
        const from = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
        const to = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000).toISOString();

        const [convRes, folderRes, userRes, meetRes, calRes] = await Promise.all([
          mobileApi.listConversations(baseUrl, authToken),
          mobileApi.listChatFolders(baseUrl, authToken).catch(() => ({ folders: [] })),
          mobileApi.listUsers(baseUrl, authToken).catch(() => ({ users: [] })),
          mobileApi.listMeetings(baseUrl, authToken).catch(() => ({ meetings: [] })),
          mobileApi.listCalendarEvents(baseUrl, authToken, from, to).catch(() => ({ events: [] })),
        ]);
        setConversations(convRes.conversations);
        setFolders(folderRes.folders);
        setUsers(userRes.users);
        setMeetings(meetRes.meetings);
        setCalendarEvents(calRes.events);
        return convRes.conversations;
      } catch (err) {
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          await saveToken(null);
          setToken(null);
          setUser(null);
          return null;
        }
        setGlobalError(err instanceof Error ? err.message : "Ошибка обновления данных");
        return null;
      } finally {
        setRefreshing(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (!token || !user) {
      socketRef.current?.disconnect();
      socketRef.current = null;
      setSocketInstance(null);
      setSocketConnected(false);
      return;
    }

    const syncCallsState = async () => {
      try {
        const { incomingCalls } = await mobileApi.listActiveCalls(serverUrl, token);
        if (!activeCallRef.current) {
          const first = incomingCalls[0];
          if (first) {
            setIncomingCall({
              callId: first.callId,
              conversationId: first.conversationId,
              conversationTitle: first.conversationTitle,
              callerId: first.callerId,
              callerName: first.callerName,
              withVideo: first.withVideo,
              callKind: first.callKind,
              inviteId: first.inviteId ?? null,
            });
          } else {
            setIncomingCall(null);
          }
        }
      } catch {
        // ignore transient errors
      }

      const curCall = activeCallRef.current;
      if (curCall?.directCallId) {
        try {
          const res = await mobileApi.rejoinDirectCall(serverUrl, token, curCall.directCallId);
          if (res.status === "ended") {
            void clearActiveCallRecovery();
            setActiveCall((prev) => (prev?.directCallId === curCall.directCallId ? null : prev));
          } else if (res.status === "active" && curCall.directCallRinging) {
            setActiveCall((prev) =>
              prev?.directCallId === curCall.directCallId
                ? { ...prev, directCallRinging: false }
                : prev,
            );
          }
        } catch (err) {
          if (err instanceof ApiError && (err.status === 404 || err.status === 409 || err.status === 410)) {
            void clearActiveCallRecovery();
            setActiveCall((prev) => (prev?.directCallId === curCall.directCallId ? null : prev));
          }
        }
      }
    };

    void refreshWorkspace(serverUrl, token);
    void syncCallsState();

    const socket = connectMobileSocket(serverUrl, token);
    socketRef.current = socket;
    setSocketInstance(socket);

    let hasConnectedOnce = false;
    socket.on("connect", () => {
      setSocketConnected(true);
      if (hasConnectedOnce) {
        void refreshWorkspace(serverUrl, token);
        void syncCallsState();
      }
      hasConnectedOnce = true;
    });
    socket.on("disconnect", () => setSocketConnected(false));

    socket.on("conversation:updated", () => {
      void mobileApi
        .listConversations(serverUrl, token)
        .then((r) => setConversations(r.conversations))
        .catch(() => {});
    });

    socket.on("folders:updated", () => {
      void mobileApi
        .listChatFolders(serverUrl, token)
        .then((r) => setFolders(r.folders))
        .catch(() => {});
    });

    socket.on("meeting:updated", () => {
      void mobileApi
        .listMeetings(serverUrl, token)
        .then((r) => setMeetings(r.meetings))
        .catch(() => {});
    });

    socket.on("call:incoming", (payload: IncomingCallPayload) => {
      if (activeCallRef.current) return;
      setIncomingCall(payload);
    });

    socket.on("call:answered_elsewhere", (payload: { callId: string }) => {
      setIncomingCall((prev) => (prev?.callId === payload.callId ? null : prev));
    });

    socket.on("call:accepted", (payload: { callId: string }) => {
      setActiveCall((prev) =>
        prev?.directCallId === payload.callId ? { ...prev, directCallRinging: false } : prev,
      );
    });

    socket.on("call:ended", (payload: { callId: string }) => {
      setIncomingCall((prev) => (prev?.callId === payload.callId ? null : prev));
      setActiveCall((prev) => {
        if (prev?.directCallId === payload.callId) {
          void clearActiveCallRecovery();
          return null;
        }
        return prev;
      });
    });

    const detachAppState = attachMobileAppStateRecovery(socket, () => {
      void refreshWorkspace(serverUrl, token);
      void syncCallsState();
    });

    return () => {
      detachAppState();
      socket.disconnect();
      if (socketRef.current === socket) {
        socketRef.current = null;
      }
      setSocketInstance((prev) => (prev === socket ? null : prev));
      setSocketConnected(false);
    };
  }, [serverUrl, token, user, refreshWorkspace]);

  const selectedConversation = useMemo(
    () => conversations.find((c) => c.id === selectedConversationId) ?? null,
    [conversations, selectedConversationId],
  );

  const totalUnread = useMemo(
    () =>
      conversations
        .filter((c) => c.type !== "meeting")
        .reduce((acc, c) => acc + (c.unreadCount || 0), 0),
    [conversations],
  );

  const handleAuthenticated = async (payload: {
    serverUrl: string;
    token: string;
    user: PublicUser;
  }) => {
    await saveServerUrl(payload.serverUrl);
    await saveToken(payload.token);
    setServerUrl(payload.serverUrl);
    setToken(payload.token);
    setUser(payload.user);
    setGlobalError(null);
  };

  const handleLogout = async () => {
    socketRef.current?.disconnect();
    await saveToken(null);
    await clearActiveCallRecovery();
    setToken(null);
    setUser(null);
    setSelectedConversationId(null);
    setActiveCall(null);
    setIsCallMinimized(false);
    setIncomingCall(null);
  };

  const handleChangeServerUrl = async (nextUrl: string) => {
    const saved = await saveServerUrl(nextUrl);
    await saveToken(null);
    await clearActiveCallRecovery();
    setServerUrl(saved);
    setToken(null);
    setUser(null);
    setSelectedConversationId(null);
    setActiveCall(null);
    setIsCallMinimized(false);
  };

  const handleCreateDm = async (targetUserId: string) => {
    if (!token) return;
    const res = await mobileApi.createDm(serverUrl, token, targetUserId);
    setConversations((prev) => [
      res.conversation,
      ...prev.filter((c) => c.id !== res.conversation.id),
    ]);
    setSelectedConversationId(res.conversation.id);
    setActiveTab("chats");
  };

  const handleCreateGroup = async (title: string, memberIds: string[]) => {
    if (!token) return;
    const res = await mobileApi.createGroup(serverUrl, token, { title, memberIds });
    setConversations((prev) => [
      res.conversation,
      ...prev.filter((c) => c.id !== res.conversation.id),
    ]);
    setSelectedConversationId(res.conversation.id);
    setActiveTab("chats");
  };

  const handleStartDirectCall = async (conversationId: string, withVideo: boolean) => {
    if (!token) return;
    try {
      const res = await mobileApi.startDirectCall(serverUrl, token, conversationId, withVideo);
      setActiveCall({
        session: res.session,
        directCallId: res.call.callId,
        directCallRinging: res.call.status === "ringing",
        initialAudio: true,
        initialVideo: withVideo,
      });
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : "Не удалось начать звонок");
    }
  };

  const handleStartCallWithUser = async (targetUserId: string, withVideo: boolean) => {
    if (!token) return;
    const res = await mobileApi.createDm(serverUrl, token, targetUserId);
    setConversations((prev) => [
      res.conversation,
      ...prev.filter((c) => c.id !== res.conversation.id),
    ]);
    await handleStartDirectCall(res.conversation.id, withVideo);
  };

  const handleStartInstantMeeting = async (title?: string) => {
    if (!token) return;
    const label =
      title ||
      `Встреча ${new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}`;
    const created = await mobileApi.createMeeting(serverUrl, token, label);
    setMeetings((prev) => [created.meeting, ...prev]);
    const joined = await mobileApi.joinMeeting(serverUrl, token, created.meeting.id);
    setActiveCall({
      session: joined,
      directCallId: null,
      directCallRinging: false,
      initialAudio: true,
      initialVideo: true,
    });
  };

  const handleJoinMeeting = async (meetingId: string) => {
    if (!token) return;
    const joined = await mobileApi.joinMeeting(serverUrl, token, meetingId);
    setActiveCall({
      session: joined,
      directCallId: null,
      directCallRinging: false,
      initialAudio: true,
      initialVideo: true,
    });
  };

  const handleOpenMeetingChat = async (meeting: MeetingSummary) => {
    if (!token) return;
    const latestConvs = (await refreshWorkspace(serverUrl, token)) ?? conversations;
    const found = latestConvs.find((c) => c.id === meeting.conversationId);
    if (found) {
      setSelectedConversationId(found.id);
    } else {
      setConversations((prev) => [
        {
          id: meeting.conversationId,
          type: "meeting",
          title: meeting.title,
          description: meeting.description,
          isBroadcast: false,
          isPublic: false,
          isExternalAllowed: meeting.allowExternalGuests,
          hasExternalParticipants: false,
          myRole: "member",
          memberCount: 1,
          unreadCount: 0,
          isPinned: false,
          pinOrder: null,
          peerUser: null,
          lastMessage: null,
          createdAt: meeting.createdAt,
        },
        ...prev,
      ]);
      setSelectedConversationId(meeting.conversationId);
    }
    setActiveTab("chats");
  };

  const handleLeaveCall = async () => {
    const cur = activeCall;
    setActiveCall(null);
    setIsCallMinimized(false);
    await clearActiveCallRecovery();
    if (cur?.directCallId && token) {
      try {
        await mobileApi.endDirectCall(serverUrl, token, cur.directCallId);
      } catch {
        // Ignore
      }
    }
  };

  const handleAcceptIncoming = async (call: IncomingCallPayload) => {
    setIncomingCall(null);
    if (!token) return;
    try {
      const res = await mobileApi.acceptDirectCall(serverUrl, token, call.callId);
      const isDirectCall = res.callKind !== "meeting" && call.callKind !== "meeting";
      setActiveCall({
        session: res.session,
        directCallId: isDirectCall ? call.callId : null,
        directCallRinging: false,
        initialAudio: true,
        initialVideo: call.withVideo,
      });
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : "Не удалось принять вызов");
    }
  };

  const handleDeclineIncoming = async (call: IncomingCallPayload) => {
    setIncomingCall(null);
    if (!token) return;
    try {
      await mobileApi.declineDirectCall(serverUrl, token, call.callId);
    } catch {
      // Ignore
    }
  };

  return (
    <SafeAreaProvider>
      <SafeAreaView style={styles.safeArea} edges={["top", "bottom"]}>
        <StatusBar style="light" />

        {booting ? (
          <View style={styles.bootCenter}>
            <ActivityIndicator color={COLORS.primary} size="large" />
            <Text style={styles.bootText}>Запуск LSM.Comms...</Text>
          </View>
        ) : !token || !user ? (
          <View style={styles.mainWrap}>
            {globalError && (
              <Pressable style={styles.errorBanner} onPress={() => setGlobalError(null)}>
                <Text style={styles.errorText}>{globalError}</Text>
              </Pressable>
            )}
            <AuthScreen
              initialServerUrl={serverUrl}
              onAuthenticated={(p) => {
                setGlobalError(null);
                void handleAuthenticated(p);
              }}
            />
          </View>
        ) : (
          <View style={styles.mainWrap}>
            {selectedConversation ? (
              <ChatDetailScreen
                serverUrl={serverUrl}
                token={token}
                currentUserId={user.id}
                currentUserRole={user.role}
                conversation={selectedConversation}
                socket={socketInstance}
                onBack={() => setSelectedConversationId(null)}
                onStartDirectCall={(cid, v) => void handleStartDirectCall(cid, v)}
              />
            ) : (
              <View style={styles.mainWrap}>
                {globalError && (
                  <Pressable style={styles.errorBanner} onPress={() => setGlobalError(null)}>
                    <Text style={styles.errorText}>{globalError}</Text>
                  </Pressable>
                )}

                <View style={{ flex: 1 }}>
                  {activeTab === "chats" && (
                    <ChatsScreen
                      conversations={conversations}
                      folders={folders}
                      users={users}
                      currentUserId={user.id}
                      refreshing={refreshing}
                      onRefresh={() => void refreshWorkspace(serverUrl, token)}
                      onSelectConversation={(c) => setSelectedConversationId(c.id)}
                      onCreateDm={handleCreateDm}
                      onCreateGroup={handleCreateGroup}
                    />
                  )}
                  {activeTab === "contacts" && (
                    <ContactsScreen
                      users={users}
                      currentUserId={user.id}
                      refreshing={refreshing}
                      onRefresh={() => void refreshWorkspace(serverUrl, token)}
                      onStartDm={(uid) => void handleCreateDm(uid)}
                      onStartCall={(uid, v) => void handleStartCallWithUser(uid, v)}
                    />
                  )}
                  {activeTab === "meetings" && (
                    <MeetingsScreen
                      serverUrl={serverUrl}
                      meetings={meetings}
                      calendarEvents={calendarEvents}
                      refreshing={refreshing}
                      onRefresh={() => void refreshWorkspace(serverUrl, token)}
                      onStartInstantMeeting={handleStartInstantMeeting}
                      onJoinMeeting={handleJoinMeeting}
                      onOpenMeetingChat={(m) => void handleOpenMeetingChat(m)}
                    />
                  )}
                  {activeTab === "settings" && (
                    <SettingsScreen
                      serverUrl={serverUrl}
                      token={token}
                      user={user}
                      socketConnected={socketConnected}
                      onChangeServerUrl={handleChangeServerUrl}
                      onCheckForUpdates={() => runUpdateCheck(serverUrl, true)}
                      onLogout={() => void handleLogout()}
                    />
                  )}
                </View>

                {/* Нижний таб-бар */}
                <View style={styles.tabBar}>
                  <Pressable
                    testID="mobile-tab-chats"
                    style={styles.tabItem}
                    onPress={() => setActiveTab("chats")}
                  >
                    <View>
                      <Ionicons
                        name={activeTab === "chats" ? "chatbubbles" : "chatbubbles-outline"}
                        size={22}
                        color={activeTab === "chats" ? COLORS.primary : COLORS.textMuted}
                      />
                      {totalUnread > 0 && (
                        <View style={styles.tabBadge}>
                          <Text style={styles.tabBadgeText}>
                            {totalUnread > 99 ? "99+" : totalUnread}
                          </Text>
                        </View>
                      )}
                    </View>
                    <Text style={[styles.tabLabel, activeTab === "chats" && styles.tabLabelActive]}>
                      Чаты
                    </Text>
                  </Pressable>

                  <Pressable
                    testID="mobile-tab-contacts"
                    style={styles.tabItem}
                    onPress={() => setActiveTab("contacts")}
                  >
                    <Ionicons
                      name={activeTab === "contacts" ? "people" : "people-outline"}
                      size={22}
                      color={activeTab === "contacts" ? COLORS.primary : COLORS.textMuted}
                    />
                    <Text
                      style={[styles.tabLabel, activeTab === "contacts" && styles.tabLabelActive]}
                    >
                      Контакты
                    </Text>
                  </Pressable>

                  <Pressable
                    testID="mobile-tab-meetings"
                    style={styles.tabItem}
                    onPress={() => setActiveTab("meetings")}
                  >
                    <Ionicons
                      name={activeTab === "meetings" ? "videocam" : "videocam-outline"}
                      size={22}
                      color={activeTab === "meetings" ? COLORS.primary : COLORS.textMuted}
                    />
                    <Text
                      style={[styles.tabLabel, activeTab === "meetings" && styles.tabLabelActive]}
                    >
                      Встречи
                    </Text>
                  </Pressable>

                  <Pressable
                    testID="mobile-tab-settings"
                    style={styles.tabItem}
                    onPress={() => setActiveTab("settings")}
                  >
                    <Ionicons
                      name={activeTab === "settings" ? "settings" : "settings-outline"}
                      size={22}
                      color={activeTab === "settings" ? COLORS.primary : COLORS.textMuted}
                    />
                    <Text
                      style={[styles.tabLabel, activeTab === "settings" && styles.tabLabelActive]}
                    >
                      Настройки
                    </Text>
                  </Pressable>
                </View>
              </View>
            )}

            {activeCall && (
              <MeetingRoomScreen
                serverUrl={serverUrl}
                token={token}
                currentUserId={user.id}
                currentUserRole={user.role}
                callState={activeCall}
                socket={socketInstance}
                minimized={isCallMinimized}
                onMinimize={() => setIsCallMinimized(true)}
                onExpand={() => setIsCallMinimized(false)}
                onLeave={() => void handleLeaveCall()}
              />
            )}
          </View>
        )}

        <IncomingCallOverlay
          call={incomingCall}
          onAccept={(c) => void handleAcceptIncoming(c)}
          onDecline={(c) => void handleDeclineIncoming(c)}
        />

        <UpdateModal
          visible={updateModalOpen && Boolean(updateCheck?.latest)}
          serverUrl={serverUrl}
          currentVersion={updateCheck?.currentVersion ?? "0.1.0"}
          currentBuild={updateCheck?.currentBuild ?? 1}
          release={updateCheck?.latest ?? null}
          mandatory={Boolean(updateCheck?.mandatory)}
          onDismiss={() => setUpdateModalOpen(false)}
        />
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: COLORS.bg },
  bootCenter: { flex: 1, alignItems: "center", justifyContent: "center", gap: 12 },
  bootText: { color: COLORS.textMuted, fontSize: 13 },
  mainWrap: { flex: 1 },
  errorBanner: {
    backgroundColor: "rgba(244,63,94,0.2)",
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  errorText: { color: "#fecdd3", fontSize: 12, textAlign: "center" },
  tabBar: {
    flexDirection: "row",
    backgroundColor: COLORS.surface,
    borderTopWidth: 1,
    borderTopColor: COLORS.surfaceBorder,
    paddingVertical: 6,
  },
  tabItem: { flex: 1, alignItems: "center", justifyContent: "center", gap: 2 },
  tabLabel: { color: COLORS.textMuted, fontSize: 10, fontWeight: "500" },
  tabLabelActive: { color: COLORS.primary, fontWeight: "700" },
  tabBadge: {
    position: "absolute",
    top: -4,
    right: -10,
    backgroundColor: COLORS.primary,
    borderRadius: 999,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  tabBadgeText: { color: "#fff", fontSize: 9, fontWeight: "700" },
});
