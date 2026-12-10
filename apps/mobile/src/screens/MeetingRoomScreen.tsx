import { useEffect, useState } from "react";
import {
  FlatList,
  Modal,
  PermissionsAndroid,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  AndroidAudioTypePresets,
  AudioSession,
  LiveKitRoom,
  VideoTrack,
  isTrackReference,
  useLocalParticipant,
  useParticipants,
  useTracks,
} from "@livekit/react-native";
import { Track } from "livekit-client";
import { Ionicons } from "@expo/vector-icons";
import type { Socket } from "socket.io-client";
import { resolveLivekitUrlForDevice } from "../api";
import { COLORS, getAvatarColor, getInitials } from "../theme";
import type { ActiveCallState } from "../types";
import { ChatDetailScreen } from "./ChatDetailScreen";

interface MeetingRoomScreenProps {
  serverUrl: string;
  token: string;
  currentUserId: string;
  callState: ActiveCallState;
  socket: Socket | null;
  onLeave: () => void;
}

function RoomGrid({
  title,
  directCallRinging,
  onOpenChat,
  onLeave,
}: {
  title: string;
  directCallRinging: boolean;
  onOpenChat: () => void;
  onLeave: () => void;
}) {
  const participants = useParticipants();
  const tracks = useTracks([Track.Source.Camera, Track.Source.ScreenShare], {
    onlySubscribed: false,
  });
  const { localParticipant, isMicrophoneEnabled, isCameraEnabled } = useLocalParticipant();
  const [speakerEnabled, setSpeakerEnabled] = useState(true);

  const toggleMic = async () => {
    await localParticipant.setMicrophoneEnabled(!isMicrophoneEnabled);
  };

  const toggleCam = async () => {
    await localParticipant.setCameraEnabled(!isCameraEnabled);
  };

  const flipCamera = () => {
    const camPub = localParticipant.getTrackPublication(Track.Source.Camera);
    const track = camPub?.track as
      | { mediaStreamTrack?: { _switchCamera?: () => void } }
      | undefined;
    track?.mediaStreamTrack?._switchCamera?.();
  };

  const toggleSpeaker = async () => {
    const next = !speakerEnabled;
    setSpeakerEnabled(next);
    try {
      await AudioSession.selectAudioOutput(
        Platform.OS === "ios"
          ? next
            ? "force_speaker"
            : "default"
          : next
            ? "speaker"
            : "earpiece",
      );
    } catch {
      // Ignore on unsupported devices
    }
  };

  return (
    <View style={styles.roomContainer}>
      <View style={styles.roomHeader}>
        <View style={{ flex: 1 }}>
          <Text style={styles.roomTitle} numberOfLines={1}>
            {title}
          </Text>
          <Text style={styles.roomSubtitle}>
            {directCallRinging && participants.length < 2
              ? "Вызов... (ожидание ответа)"
              : `Участников: ${participants.length}`}
          </Text>
        </View>
        <Pressable style={styles.headerChatBtn} onPress={onOpenChat}>
          <Ionicons name="chatbubble-ellipses-outline" size={18} color="#fff" />
          <Text style={styles.headerChatText}>Чат</Text>
        </Pressable>
      </View>

      <FlatList
        data={participants}
        keyExtractor={(p) => p.identity}
        numColumns={participants.length <= 2 ? 1 : 2}
        key={participants.length <= 2 ? "cols-1" : "cols-2"}
        contentContainerStyle={styles.gridContent}
        renderItem={({ item: participant }) => {
          const videoTrackRef = tracks.find(
            (t) =>
              isTrackReference(t) &&
              t.participant.identity === participant.identity &&
              t.source === Track.Source.ScreenShare,
          ) ??
            tracks.find(
              (t) =>
                isTrackReference(t) &&
                t.participant.identity === participant.identity &&
                t.source === Track.Source.Camera &&
                !t.publication.isMuted,
            );

          const displayName = participant.name || participant.identity;
          let isAiAgent = false;
          try {
            const meta = participant.metadata ? JSON.parse(participant.metadata) : null;
            isAiAgent = Boolean(meta?.isAiAgent);
          } catch {
            // Ignore
          }

          return (
            <View
              style={[
                styles.tile,
                participants.length <= 2 ? styles.tileTall : styles.tileCompact,
                participant.isSpeaking && styles.tileSpeaking,
              ]}
            >
              {videoTrackRef && isTrackReference(videoTrackRef) ? (
                <VideoTrack
                  trackRef={videoTrackRef}
                  style={styles.videoView}
                  objectFit="cover"
                />
              ) : (
                <View style={styles.tilePlaceholder}>
                  <View
                    style={[
                      styles.tileAvatar,
                      { backgroundColor: getAvatarColor(displayName) },
                    ]}
                  >
                    <Text style={styles.tileAvatarText}>{getInitials(displayName)}</Text>
                  </View>
                </View>
              )}

              <View style={styles.tileLabel}>
                <Text style={styles.tileName} numberOfLines={1}>
                  {displayName}
                  {participant.isLocal ? " (Вы)" : ""}
                </Text>
                {isAiAgent && (
                  <View style={styles.aiPill}>
                    <Text style={styles.aiPillText}>ИИ</Text>
                  </View>
                )}
                <Ionicons
                  name={participant.isMicrophoneEnabled ? "mic" : "mic-off"}
                  size={13}
                  color={participant.isMicrophoneEnabled ? "#6ee7b7" : "#fda4af"}
                />
              </View>
            </View>
          );
        }}
      />

      <View style={styles.controlsBar}>
        <Pressable
          testID="call-toggle-mic-btn"
          style={[styles.ctrlBtn, !isMicrophoneEnabled && styles.ctrlBtnMuted]}
          onPress={() => void toggleMic()}
        >
          <Ionicons
            name={isMicrophoneEnabled ? "mic" : "mic-off"}
            size={22}
            color="#fff"
          />
        </Pressable>

        <Pressable
          testID="call-toggle-cam-btn"
          style={[styles.ctrlBtn, !isCameraEnabled && styles.ctrlBtnMuted]}
          onPress={() => void toggleCam()}
        >
          <Ionicons
            name={isCameraEnabled ? "videocam" : "videocam-off"}
            size={22}
            color="#fff"
          />
        </Pressable>

        <Pressable style={styles.ctrlBtn} onPress={flipCamera}>
          <Ionicons name="camera-reverse-outline" size={22} color="#fff" />
        </Pressable>

        <Pressable
          style={[styles.ctrlBtn, speakerEnabled && styles.ctrlBtnActive]}
          onPress={() => void toggleSpeaker()}
        >
          <Ionicons
            name={speakerEnabled ? "volume-high" : "ear-outline"}
            size={22}
            color="#fff"
          />
        </Pressable>

        <Pressable
          testID="call-hangup-btn"
          style={[styles.ctrlBtn, styles.hangupBtn]}
          onPress={onLeave}
        >
          <Ionicons name="call" size={22} color="#fff" style={{ transform: [{ rotate: "135deg" }] }} />
        </Pressable>
      </View>
    </View>
  );
}

export function MeetingRoomScreen({
  serverUrl,
  token,
  currentUserId,
  callState,
  socket,
  onLeave,
}: MeetingRoomScreenProps) {
  const [permissionsReady, setPermissionsReady] = useState(Platform.OS !== "android");
  const [chatOpen, setChatOpen] = useState(false);

  useEffect(() => {
    let active = true;
    async function initMedia() {
      if (Platform.OS === "android") {
        try {
          await PermissionsAndroid.requestMultiple([
            PermissionsAndroid.PERMISSIONS.CAMERA,
            PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
          ]);
        } catch {
          // Proceed even if permissions denied so user can at least listen/leave
        }
      }
      if (active) setPermissionsReady(true);
      try {
        await AudioSession.configureAudio({
          android: {
            preferredOutputList: ["speaker", "earpiece"],
            audioTypeOptions: AndroidAudioTypePresets.communication,
          },
          ios: {
            defaultOutput: "speaker",
          },
        });
        await AudioSession.startAudioSession();
      } catch {
        // Ignore audio session startup error on emulator
      }
    }
    void initMedia();

    return () => {
      active = false;
      void AudioSession.stopAudioSession().catch(() => {});
    };
  }, []);

  const lkUrl = resolveLivekitUrlForDevice(serverUrl, callState.session.livekit.url);

  if (!permissionsReady) {
    return (
      <View style={styles.loadingBox}>
        <Text style={styles.loadingText}>Подготовка камеры и микрофона...</Text>
      </View>
    );
  }

  const meetingConv = {
    id: callState.session.meeting.conversationId,
    type: "meeting" as const,
    title: callState.session.meeting.title,
    description: null,
    isBroadcast: false,
    isPublic: false,
    isExternalAllowed: callState.session.meeting.allowExternalGuests,
    hasExternalParticipants: false,
    myRole: "member" as const,
    memberCount: 1,
    unreadCount: 0,
    isPinned: false,
    pinOrder: null,
    peerUser: null,
    lastMessage: null,
    createdAt: callState.session.meeting.createdAt,
  };

  return (
    <View style={styles.roomContainer}>
      <LiveKitRoom
        serverUrl={lkUrl}
        token={callState.session.livekit.token}
        connect={true}
        audio={callState.initialAudio}
        video={callState.initialVideo}
        options={{ adaptiveStream: true }}
        onDisconnected={() => {
          // Leave handled explicitly by button or call:ended socket event
        }}
      >
        <RoomGrid
          title={callState.session.meeting.title}
          directCallRinging={callState.directCallRinging}
          onOpenChat={() => setChatOpen(true)}
          onLeave={onLeave}
        />
      </LiveKitRoom>

      <Modal visible={chatOpen} animationType="slide">
        <View style={{ flex: 1, backgroundColor: COLORS.bg }}>
          <ChatDetailScreen
            serverUrl={serverUrl}
            token={token}
            currentUserId={currentUserId}
            conversation={meetingConv}
            socket={socket}
            onBack={() => setChatOpen(false)}
          />
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  roomContainer: { flex: 1, backgroundColor: "#080d14" },
  loadingBox: {
    flex: 1,
    backgroundColor: "#080d14",
    alignItems: "center",
    justifyContent: "center",
  },
  loadingText: { color: COLORS.textMuted, fontSize: 14 },
  roomHeader: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 14,
    paddingVertical: 12,
    backgroundColor: COLORS.surface,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.surfaceBorder,
    gap: 10,
  },
  roomTitle: { color: COLORS.text, fontSize: 15, fontWeight: "700" },
  roomSubtitle: { color: COLORS.textMuted, fontSize: 11, marginTop: 2 },
  headerChatBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    backgroundColor: COLORS.surfaceAlt,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  headerChatText: { color: "#fff", fontSize: 12, fontWeight: "600" },
  gridContent: { padding: 10, gap: 10 },
  tile: {
    flex: 1,
    margin: 4,
    borderRadius: 16,
    overflow: "hidden",
    backgroundColor: COLORS.surface,
    borderWidth: 2,
    borderColor: COLORS.surfaceBorder,
  },
  tileTall: { height: 260 },
  tileCompact: { height: 185 },
  tileSpeaking: { borderColor: COLORS.success },
  videoView: { flex: 1, width: "100%", height: "100%" },
  tilePlaceholder: { flex: 1, alignItems: "center", justifyContent: "center" },
  tileAvatar: {
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: "center",
    justifyContent: "center",
  },
  tileAvatarText: { color: "#fff", fontSize: 22, fontWeight: "700" },
  tileLabel: {
    position: "absolute",
    bottom: 8,
    left: 8,
    right: 8,
    backgroundColor: "rgba(0,0,0,0.65)",
    borderRadius: 10,
    paddingHorizontal: 8,
    paddingVertical: 4,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  tileName: { flex: 1, color: "#fff", fontSize: 12, fontWeight: "600" },
  aiPill: {
    backgroundColor: COLORS.violet,
    borderRadius: 5,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  aiPillText: { color: "#fff", fontSize: 9, fontWeight: "700" },
  controlsBar: {
    flexDirection: "row",
    justifyContent: "space-evenly",
    alignItems: "center",
    paddingVertical: 14,
    paddingHorizontal: 12,
    backgroundColor: COLORS.surface,
    borderTopWidth: 1,
    borderTopColor: COLORS.surfaceBorder,
  },
  ctrlBtn: {
    width: 50,
    height: 50,
    borderRadius: 25,
    backgroundColor: COLORS.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
  },
  ctrlBtnActive: { backgroundColor: COLORS.primary },
  ctrlBtnMuted: { backgroundColor: "#475569" },
  hangupBtn: { backgroundColor: COLORS.danger },
});
