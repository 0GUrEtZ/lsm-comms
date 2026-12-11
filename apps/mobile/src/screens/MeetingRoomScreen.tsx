import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Modal,
  PermissionsAndroid,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from "react-native";
import {
  AndroidAudioTypePresets,
  AudioSession,
  LiveKitRoom,
  VideoTrack,
  isTrackReference,
  useLocalParticipant,
  useParticipants,
  useRoomContext,
  useTracks,
  type TrackReference,
} from "@livekit/react-native";
import {
  AudioPresets,
  DisconnectReason,
  RoomEvent,
  Track,
  type Participant,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
  type RoomConnectOptions,
  type RoomOptions,
} from "livekit-client";
import { Ionicons } from "@expo/vector-icons";
import type { Socket } from "socket.io-client";
import { mobileApi, resolveLivekitUrlForDevice } from "../api";
import { MobileAgentAudioPlayer } from "../agentAudio";
import {
  attachMobileAppStateRecovery,
  classifyMobileDisconnectReason,
  setMobileKeepScreenOn,
} from "../callResilience";
import {
  buildMobileAudioCaptureOptions,
  DEFAULT_MOBILE_NOISE_SUPPRESSION_MODE,
  getNoiseSuppressionMode,
  saveNoiseSuppressionMode,
  type MobileNoiseSuppressionMode,
} from "../storage";
import { COLORS, getAvatarColor, getInitials } from "../theme";
import type {
  ActiveAgentSessionDTO,
  ActiveCallState,
  AgentHeartbeatEventDTO,
  AgentMode,
  AgentSpeechEventDTO,
  AgentToolExecutionDTO,
  AgentToolProgressEventDTO,
  CallInviteDTO,
  MeetingActionItemDTO,
  MeetingActionItemStatus,
  MeetingAgentInsightsEventDTO,
  MeetingAiInsightsDTO,
  MeetingCatchUpResponseDTO,
  PublicUser,
  RegisteredAgentDTO,
  SpeakerTalkTimeDTO,
  TranscriptUtteranceDTO,
  UserRole,
} from "../types";
import { joinMobileConversationRoom } from "../socket";
import { PlushkinModal, type MobileAudioChunkInput } from "../components/PlushkinModal";
import { ChatDetailScreen } from "./ChatDetailScreen";

interface MeetingRoomScreenProps {
  serverUrl: string;
  token: string;
  currentUserId: string;
  currentUserRole?: UserRole;
  callState: ActiveCallState;
  socket: Socket | null;
  minimized: boolean;
  onMinimize: () => void;
  onExpand: () => void;
  onLeave: () => void;
  onCallEndedRemotely?: (reasonMessage?: string) => void;
}

function formatDuration(totalSec: number): string {
  const safe = Math.max(0, Math.floor(totalSec));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

/** Isolated 1s timer so ticks never re-render the video grid or LiveKitRoom tree */
function CallDurationText({ startedAt, style }: { startedAt: number; style?: object }) {
  const [elapsedSec, setElapsedSec] = useState(() =>
    Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
  );

  useEffect(() => {
    const id = setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    }, 1000);
    return () => clearInterval(id);
  }, [startedAt]);

  return <Text style={style}>{formatDuration(elapsedSec)}</Text>;
}

const INVITE_STATUS_LABELS: Record<CallInviteDTO["status"], string> = {
  ringing: "Дозвон...",
  accepted: "Принял",
  declined: "Отклонил",
  missed: "Нет ответа",
  cancelled: "Отменено",
};

function isAgentParticipant(participant: { identity: string; metadata?: string | null }): boolean {
  if (participant.identity.startsWith("agent:")) return true;
  if (!participant.metadata) return false;
  try {
    const meta = JSON.parse(participant.metadata) as { isAiAgent?: boolean };
    return Boolean(meta?.isAiAgent);
  } catch {
    return false;
  }
}

interface ParticipantTrackBundle {
  camPub?: TrackReference;
  micPub?: TrackReference;
  screenPub?: TrackReference;
}

interface ParticipantTileProps {
  videoTrackRef?: TrackReference;
  isScreenShare: boolean;
  useContainFit: boolean;
  tileHeight: number;
  isSpeaking: boolean;
  isMicEnabled: boolean;
  displayName: string;
  isLocal: boolean;
  isAiAgent: boolean;
}

const ParticipantTile = memo(function ParticipantTile({
  videoTrackRef,
  isScreenShare,
  useContainFit,
  tileHeight,
  isSpeaking,
  isMicEnabled,
  displayName,
  isLocal,
  isAiAgent,
}: ParticipantTileProps) {
  return (
    <View
      style={[
        styles.tile,
        { height: tileHeight },
        isSpeaking && styles.tileSpeaking,
      ]}
    >
      {videoTrackRef ? (
        <VideoTrack
          trackRef={videoTrackRef}
          style={styles.videoView}
          objectFit={useContainFit ? "contain" : "cover"}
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
          {isLocal ? " (Вы)" : ""}
          {isScreenShare ? " • Экран" : ""}
        </Text>
        {isAiAgent && (
          <View style={styles.aiPill}>
            <Text style={styles.aiPillText}>ИИ</Text>
          </View>
        )}
        <Ionicons
          name={isMicEnabled ? "mic" : "mic-off"}
          size={13}
          color={isMicEnabled ? "#6ee7b7" : "#fda4af"}
        />
      </View>
    </View>
  );
});

function RoomContent({
  title,
  recordingActive = false,
  directCallRinging,
  startedAt,
  initialAudio,
  initialVideo,
  minimized,
  ringingInvites,
  socket,
  onSyncInvites,
  onCancelInvite,
  onOpenInvite,
  onOpenChat,
  onOpenPlushkin,
  hasActiveAgent,
  hasActiveVoiceAgent,
  agentVoiceMuted,
  onFloorUpdate,
  onMinimize,
  onExpand,
  onLeave,
  onParticipantsChange,
  noiseMode,
  onChangeNoiseMode,
}: {
  title: string;
  recordingActive?: boolean;
  directCallRinging: boolean;
  startedAt: number;
  initialAudio: boolean;
  initialVideo: boolean;
  minimized: boolean;
  ringingInvites: CallInviteDTO[];
  socket: Socket | null;
  onSyncInvites: () => void;
  onCancelInvite: (inviteId: string) => void;
  onOpenInvite: () => void;
  onOpenChat: () => void;
  onOpenPlushkin: () => void;
  hasActiveAgent: boolean;
  hasActiveVoiceAgent: boolean;
  agentVoiceMuted: boolean;
  onFloorUpdate: (speakingIdentities: string[], allowBargeIn?: boolean) => void;
  onMinimize: () => void;
  onExpand: () => void;
  onLeave: () => void;
  onParticipantsChange: (identities: string[]) => void;
  noiseMode: MobileNoiseSuppressionMode;
  onChangeNoiseMode: (mode: MobileNoiseSuppressionMode) => void;
}) {
  const room = useRoomContext();
  const participants = useParticipants();
  const tracks = useTracks(
    [Track.Source.Camera, Track.Source.Microphone, Track.Source.ScreenShare],
    {
      onlySubscribed: false,
    },
  );
  const trackByParticipantSid = useMemo(() => {
    const map = new Map<string, ParticipantTrackBundle>();
    for (const t of tracks) {
      if (!isTrackReference(t)) continue;
      const sid = t.participant.sid || t.participant.identity;
      let bundle = map.get(sid);
      if (!bundle) {
        bundle = {};
        map.set(sid, bundle);
      }
      if (t.source === Track.Source.Camera) {
        if (!bundle.camPub || (!t.publication.isMuted && bundle.camPub.publication.isMuted)) {
          bundle.camPub = t;
        }
      } else if (t.source === Track.Source.Microphone) {
        if (!bundle.micPub || (!t.publication.isMuted && bundle.micPub.publication.isMuted)) {
          bundle.micPub = t;
        }
      } else if (t.source === Track.Source.ScreenShare) {
        if (
          !bundle.screenPub ||
          (!t.publication.isMuted && bundle.screenPub.publication.isMuted)
        ) {
          bundle.screenPub = t;
        }
      }
    }
    return map;
  }, [tracks]);
  const { localParticipant, isMicrophoneEnabled, isCameraEnabled } = useLocalParticipant();
  const [speakerEnabled, setSpeakerEnabled] = useState(true);
  const [micSettingsOpen, setMicSettingsOpen] = useState(false);
  const [noiseApplying, setNoiseApplying] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const { height: windowHeight, width: windowWidth } = useWindowDimensions();

  const desiredMicRef = useRef(initialAudio);
  const desiredCamRef = useRef(initialVideo);
  const noiseModeRef = useRef<MobileNoiseSuppressionMode>(noiseMode);
  noiseModeRef.current = noiseMode;
  const syncInFlightRef = useRef(false);

  useEffect(() => {
    onParticipantsChange(participants.map((p) => p.identity));
  }, [participants, onParticipantsChange]);

  const resyncLocalMedia = useCallback(async () => {
    if (syncInFlightRef.current) return;
    syncInFlightRef.current = true;
    try {
      try {
        await AudioSession.startAudioSession();
      } catch {
        // Ignore if already started
      }
      if (desiredMicRef.current) {
        const micPub = localParticipant.getTrackPublication(Track.Source.Microphone);
        const mst = micPub?.track?.mediaStreamTrack;
        if (!micPub || micPub.isMuted || !mst || mst.readyState !== "live") {
          await localParticipant
            .setMicrophoneEnabled(true, buildMobileAudioCaptureOptions(noiseModeRef.current))
            .catch(() => {});
        }
      }
      if (desiredCamRef.current) {
        const camPub = localParticipant.getTrackPublication(Track.Source.Camera);
        const mst = camPub?.track?.mediaStreamTrack;
        if (!camPub || camPub.isMuted || !mst || mst.readyState !== "live") {
          await localParticipant.setCameraEnabled(true).catch(() => {});
        }
      }
    } finally {
      syncInFlightRef.current = false;
    }
  }, [localParticipant]);

  useEffect(() => {
    let reconnectedTimer: ReturnType<typeof setTimeout> | null = null;
    const handleReconnecting = () => setReconnecting(true);
    const handleReconnected = () => {
      setReconnecting(false);
      onSyncInvites();
      if (reconnectedTimer) clearTimeout(reconnectedTimer);
      reconnectedTimer = setTimeout(() => {
        reconnectedTimer = null;
        void resyncLocalMedia();
      }, 300);
    };
    const handleConnected = () => setReconnecting(false);

    room.on(RoomEvent.Reconnecting, handleReconnecting);
    room.on(RoomEvent.Reconnected, handleReconnected);
    room.on(RoomEvent.Connected, handleConnected);
    return () => {
      if (reconnectedTimer) clearTimeout(reconnectedTimer);
      room.off(RoomEvent.Reconnecting, handleReconnecting);
      room.off(RoomEvent.Reconnected, handleReconnected);
      room.off(RoomEvent.Connected, handleConnected);
    };
  }, [room, resyncLocalMedia, onSyncInvites]);

  // Only run the 1.8s floor heartbeat and speaker tracking when an active_voice AI agent is in the room
  useEffect(() => {
    if (!hasActiveVoiceAgent) return;
    let lastSentSpeakers: string[] = [];
    const readHumanSpeakers = (speakers?: Participant[]) => {
      const list = speakers ?? room.activeSpeakers ?? [];
      const localId = room.localParticipant.identity;
      const localMicOn = room.localParticipant.isMicrophoneEnabled;
      return list
        .filter((s) => !isAgentParticipant(s) && (localMicOn || s.identity !== localId))
        .map((s) => s.identity);
    };
    const handleActiveSpeakers = (speakers: Participant[]) => {
      const prevCount = lastSentSpeakers.length;
      const humans = readHumanSpeakers(speakers);
      lastSentSpeakers = humans;
      onFloorUpdate(humans, prevCount === 0 && humans.length > 0);
    };
    const handleLocalTrackMuted = () => {
      const localId = room.localParticipant.identity;
      if (lastSentSpeakers.includes(localId)) {
        const humans = readHumanSpeakers();
        lastSentSpeakers = humans;
        onFloorUpdate(humans, false);
      }
    };
    const floorHeartbeat = setInterval(() => {
      const current = readHumanSpeakers();
      if (current.length > 0 || lastSentSpeakers.length > 0) {
        lastSentSpeakers = current;
        onFloorUpdate(current, false);
      }
    }, 1800);
    room.on(RoomEvent.ActiveSpeakersChanged, handleActiveSpeakers);
    room.on(RoomEvent.TrackMuted, handleLocalTrackMuted);
    room.on(RoomEvent.LocalTrackUnpublished, handleLocalTrackMuted);
    return () => {
      clearInterval(floorHeartbeat);
      room.off(RoomEvent.ActiveSpeakersChanged, handleActiveSpeakers);
      room.off(RoomEvent.TrackMuted, handleLocalTrackMuted);
      room.off(RoomEvent.LocalTrackUnpublished, handleLocalTrackMuted);
      if (lastSentSpeakers.length > 0) {
        onFloorUpdate([], false);
      }
    };
  }, [room, hasActiveVoiceAgent, onFloorUpdate]);

  useEffect(() => {
    const syncAgentSubscriptions = () => {
      for (const participant of room.remoteParticipants.values()) {
        if (!isAgentParticipant(participant)) continue;
        for (const pub of participant.audioTrackPublications.values()) {
          if (pub.kind === Track.Kind.Audio && typeof pub.setSubscribed === "function") {
            pub.setSubscribed(!agentVoiceMuted);
          }
        }
      }
    };

    const handleTrackSubscribed = (
      _track: RemoteTrack,
      pub: RemoteTrackPublication,
      participant: RemoteParticipant,
    ) => {
      if (!agentVoiceMuted) return;
      if (!isAgentParticipant(participant)) return;
      if (pub.kind === Track.Kind.Audio && typeof pub.setSubscribed === "function") {
        pub.setSubscribed(false);
      }
    };

    syncAgentSubscriptions();
    room.on(RoomEvent.TrackPublished, syncAgentSubscriptions);
    room.on(RoomEvent.TrackSubscribed, handleTrackSubscribed);
    room.on(RoomEvent.ParticipantConnected, syncAgentSubscriptions);
    room.on(RoomEvent.ParticipantMetadataChanged, syncAgentSubscriptions);
    room.on(RoomEvent.Connected, syncAgentSubscriptions);
    room.on(RoomEvent.Reconnected, syncAgentSubscriptions);
    return () => {
      room.off(RoomEvent.TrackPublished, syncAgentSubscriptions);
      room.off(RoomEvent.TrackSubscribed, handleTrackSubscribed);
      room.off(RoomEvent.ParticipantConnected, syncAgentSubscriptions);
      room.off(RoomEvent.ParticipantMetadataChanged, syncAgentSubscriptions);
      room.off(RoomEvent.Connected, syncAgentSubscriptions);
      room.off(RoomEvent.Reconnected, syncAgentSubscriptions);
    };
  }, [room, agentVoiceMuted]);

  useEffect(() => {
    let appStateTimer: ReturnType<typeof setTimeout> | null = null;
    const detach = attachMobileAppStateRecovery(socket, () => {
      onSyncInvites();
      if (appStateTimer) clearTimeout(appStateTimer);
      appStateTimer = setTimeout(() => {
        appStateTimer = null;
        void resyncLocalMedia();
      }, 350);
    });
    return () => {
      if (appStateTimer) clearTimeout(appStateTimer);
      detach();
    };
  }, [socket, resyncLocalMedia, onSyncInvites]);

  const toggleMic = async () => {
    const next = !isMicrophoneEnabled;
    desiredMicRef.current = next;
    if (next) {
      await localParticipant.setMicrophoneEnabled(
        true,
        buildMobileAudioCaptureOptions(noiseModeRef.current),
      );
    } else {
      await localParticipant.setMicrophoneEnabled(false);
    }
  };

  const handleSelectNoiseMode = async (nextMode: MobileNoiseSuppressionMode) => {
    if (noiseApplying) return;
    setNoiseApplying(true);
    noiseModeRef.current = nextMode;
    onChangeNoiseMode(nextMode);
    try {
      await saveNoiseSuppressionMode(nextMode);
      try {
        await AudioSession.configureAudio({
          android: {
            preferredOutputList: speakerEnabled ? ["speaker", "earpiece"] : ["earpiece", "speaker"],
            audioTypeOptions:
              nextMode === "off"
                ? AndroidAudioTypePresets.media
                : AndroidAudioTypePresets.communication,
          },
          ios: {
            defaultOutput: speakerEnabled ? "speaker" : "earpiece",
          },
        });
      } catch {
        // Ignore on unsupported devices
      }
      if (isMicrophoneEnabled && desiredMicRef.current) {
        await localParticipant.setMicrophoneEnabled(false).catch(() => {});
        if (desiredMicRef.current) {
          await localParticipant
            .setMicrophoneEnabled(true, buildMobileAudioCaptureOptions(nextMode))
            .catch(() => {});
        }
      }
    } finally {
      setNoiseApplying(false);
    }
  };

  const toggleCam = async () => {
    const next = !isCameraEnabled;
    desiredCamRef.current = next;
    await localParticipant.setCameraEnabled(next);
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

  // Pick a featured video track for minimized PiP preview (ScreenShare > active speaker > remote camera > local camera)
  const featuredTrack = useMemo(() => {
    const screen = tracks.find(
      (t) => isTrackReference(t) && t.source === Track.Source.ScreenShare && !t.publication.isMuted,
    );
    if (screen && isTrackReference(screen)) return screen;

    const speakingRemote = tracks.find(
      (t) =>
        isTrackReference(t) &&
        t.source === Track.Source.Camera &&
        !t.publication.isMuted &&
        !t.participant.isLocal &&
        t.participant.isSpeaking,
    );
    if (speakingRemote && isTrackReference(speakingRemote)) return speakingRemote;

    const anyRemote = tracks.find(
      (t) =>
        isTrackReference(t) &&
        t.source === Track.Source.Camera &&
        !t.publication.isMuted &&
        !t.participant.isLocal,
    );
    if (anyRemote && isTrackReference(anyRemote)) return anyRemote;

    const localCam = tracks.find(
      (t) => isTrackReference(t) && t.source === Track.Source.Camera && !t.publication.isMuted,
    );
    return localCam && isTrackReference(localCam) ? localCam : null;
  }, [tracks]);

  if (minimized) {
    const speakingParticipant =
      participants.find((p) => p.isSpeaking && !p.isLocal) ??
      participants.find((p) => !p.isLocal) ??
      participants[0];

    return (
      <View testID="minimized-call-overlay" style={styles.minimizedBar}>
        <Pressable
          testID="minimized-call-expand-btn"
          style={styles.minimizedMain}
          onPress={onExpand}
        >
          <View style={styles.minimizedThumb}>
            {featuredTrack ? (
              <VideoTrack
                trackRef={featuredTrack}
                style={styles.minimizedThumbVideo}
                objectFit={featuredTrack.source === Track.Source.ScreenShare ? "contain" : "cover"}
              />
            ) : (
              <View
                style={[
                  styles.minimizedThumbAvatar,
                  {
                    backgroundColor: getAvatarColor(
                      speakingParticipant?.name || speakingParticipant?.identity || title,
                    ),
                  },
                ]}
              >
                <Ionicons name="videocam" size={18} color="#fff" />
              </View>
            )}
          </View>

          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={styles.minimizedTitle} numberOfLines={1}>
              {title}
            </Text>
            <View style={styles.minimizedMetaRow}>
              <View
                style={[
                  styles.minimizedDot,
                  { backgroundColor: reconnecting ? COLORS.warning : COLORS.success },
                ]}
              />
              <CallDurationText startedAt={startedAt} style={styles.minimizedMeta} />
              <Text style={styles.minimizedMeta}>• {participants.length} уч.</Text>
            </View>
          </View>
        </Pressable>

        <Pressable
          testID="minimized-call-mic-btn"
          style={[styles.miniBtn, !isMicrophoneEnabled && styles.ctrlBtnMuted]}
          onPress={() => void toggleMic()}
        >
          <Ionicons name={isMicrophoneEnabled ? "mic" : "mic-off"} size={18} color="#fff" />
        </Pressable>

        <Pressable
          testID="minimized-call-restore-btn"
          style={styles.miniBtn}
          onPress={onExpand}
        >
          <Ionicons name="expand-outline" size={18} color="#fff" />
        </Pressable>

        <Pressable
          testID="minimized-call-hangup-btn"
          style={[styles.miniBtn, styles.hangupBtn]}
          onPress={onLeave}
        >
          <Ionicons
            name="call"
            size={18}
            color="#fff"
            style={{ transform: [{ rotate: "135deg" }] }}
          />
        </Pressable>
      </View>
    );
  }

  // Adaptive tile height based on available viewport & participant count
  const availableGridHeight = Math.max(320, windowHeight - 190);
  const numColumns = participants.length <= 2 ? 1 : 2;
  const rows = Math.max(1, Math.ceil(participants.length / numColumns));
  const computedTileHeight =
    participants.length === 1
      ? Math.min(availableGridHeight - 24, 520)
      : participants.length === 2
        ? Math.max(210, Math.floor((availableGridHeight - 36) / 2))
        : Math.max(160, Math.floor((availableGridHeight - 40) / Math.min(rows, 3)));
  const isLandscape = windowWidth > windowHeight;

  const renderParticipantTile = useCallback(
    ({ item: participant }: { item: Participant }) => {
      const bundle = trackByParticipantSid.get(participant.sid || participant.identity);
      const screenTrackRef =
        bundle?.screenPub && !bundle.screenPub.publication.isMuted ? bundle.screenPub : undefined;
      const camTrackRef =
        bundle?.camPub && !bundle.camPub.publication.isMuted ? bundle.camPub : undefined;
      const videoTrackRef = screenTrackRef ?? camTrackRef;
      const isScreenShare = Boolean(screenTrackRef);
      const dims = videoTrackRef?.publication.dimensions;
      const isPortraitTrack = Boolean(dims && dims.height > dims.width);
      const useContainFit = isScreenShare || (isPortraitTrack && isLandscape);

      const displayName = participant.name || participant.identity;
      const isAiAgent = isAgentParticipant(participant);
      const isMicEnabled = bundle?.micPub
        ? !bundle.micPub.publication.isMuted
        : participant.isMicrophoneEnabled;

      return (
        <ParticipantTile
          videoTrackRef={videoTrackRef}
          isScreenShare={isScreenShare}
          useContainFit={useContainFit}
          tileHeight={computedTileHeight}
          isSpeaking={participant.isSpeaking}
          isMicEnabled={isMicEnabled}
          displayName={displayName}
          isLocal={participant.isLocal}
          isAiAgent={isAiAgent}
        />
      );
    },
    [trackByParticipantSid, computedTileHeight, isLandscape],
  );

  return (
    <View style={styles.roomContainer}>
      <View style={styles.roomHeader}>
        <Pressable
          testID="call-minimize-btn"
          style={styles.headerIconBtn}
          onPress={onMinimize}
        >
          <Ionicons name="chevron-down" size={20} color="#fff" />
        </Pressable>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.roomTitle} numberOfLines={1}>
            {title}
          </Text>
          <View style={styles.roomSubtitleRow}>
            {reconnecting ? (
              <Text style={[styles.roomSubtitle, { color: COLORS.warning }]}>
                Переподключение...
              </Text>
            ) : directCallRinging && participants.length < 2 ? (
              <Text style={styles.roomSubtitle}>Вызов... (ожидание ответа)</Text>
            ) : (
              <>
                <CallDurationText startedAt={startedAt} style={styles.roomSubtitle} />
                <Text style={styles.roomSubtitle}>• Участников: {participants.length}</Text>
                {recordingActive && (
                  <Text style={[styles.roomSubtitle, { color: "#f87171", fontWeight: "700" }]}>
                    • REC
                  </Text>
                )}
              </>
            )}
          </View>
        </View>
        <Pressable testID="call-invite-open-btn" style={styles.headerChatBtn} onPress={onOpenInvite}>
          <Ionicons name="person-add-outline" size={18} color="#fff" />
          {ringingInvites.length > 0 && (
            <View style={styles.ringingCountBadge}>
              <Text style={styles.ringingCountText}>{ringingInvites.length}</Text>
            </View>
          )}
        </Pressable>
        <Pressable
          testID="call-plushkin-open-btn"
          style={[
            styles.headerChatBtn,
            hasActiveAgent && { backgroundColor: "rgba(139, 92, 246, 0.4)" },
          ]}
          onPress={onOpenPlushkin}
        >
          <Ionicons name="sparkles-outline" size={18} color={hasActiveAgent ? "#ddd6fe" : "#fff"} />
        </Pressable>
        <Pressable style={styles.headerChatBtn} onPress={onOpenChat}>
          <Ionicons name="chatbubble-ellipses-outline" size={18} color="#fff" />
          <Text style={styles.headerChatText}>Чат</Text>
        </Pressable>
      </View>

      {ringingInvites.length > 0 && (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.ringingStrip}
          contentContainerStyle={styles.ringingStripContent}
        >
          {ringingInvites.map((inv) => (
            <View key={inv.id} style={styles.ringingChip}>
              <Ionicons name="call-outline" size={13} color="#6ee7b7" />
              <Text style={styles.ringingChipText} numberOfLines={1}>
                Дозвон: {inv.inviteeName}
              </Text>
              <Pressable
                hitSlop={6}
                onPress={() => onCancelInvite(inv.id)}
                style={styles.ringingChipCancel}
              >
                <Ionicons name="close" size={13} color="#fecdd3" />
              </Pressable>
            </View>
          ))}
        </ScrollView>
      )}

      <FlatList
        data={participants}
        extraData={participants}
        keyExtractor={(p) => p.identity}
        numColumns={numColumns}
        key={`cols-${numColumns}`}
        contentContainerStyle={styles.gridContent}
        renderItem={renderParticipantTile}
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
          testID="call-mic-settings-btn"
          style={[styles.ctrlBtn, noiseMode === "enhanced" && styles.ctrlBtnActive]}
          onPress={() => setMicSettingsOpen(true)}
        >
          <Ionicons name="options-outline" size={22} color="#fff" />
        </Pressable>

        <Pressable
          testID="call-hangup-btn"
          style={[styles.ctrlBtn, styles.hangupBtn]}
          onPress={onLeave}
        >
          <Ionicons
            name="call"
            size={22}
            color="#fff"
            style={{ transform: [{ rotate: "135deg" }] }}
          />
        </Pressable>
      </View>

      <Modal
        visible={micSettingsOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setMicSettingsOpen(false)}
      >
        <Pressable
          style={{
            flex: 1,
            backgroundColor: "rgba(0,0,0,0.6)",
            justifyContent: "flex-end",
          }}
          onPress={() => setMicSettingsOpen(false)}
        >
          <Pressable
            style={{
              backgroundColor: COLORS.surface,
              borderTopLeftRadius: 20,
              borderTopRightRadius: 20,
              padding: 18,
              borderTopWidth: 1,
              borderColor: COLORS.surfaceBorder,
              gap: 14,
            }}
            onPress={() => {}}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Ionicons name="mic-outline" size={18} color="#6ee7b7" />
                <Text style={{ color: COLORS.text, fontSize: 16, fontWeight: "700" }}>
                  Настройки микрофона
                </Text>
              </View>
              <Pressable onPress={() => setMicSettingsOpen(false)} hitSlop={8}>
                <Ionicons name="close" size={22} color={COLORS.textMuted} />
              </Pressable>
            </View>

            <View style={{ gap: 8 }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <Text style={{ color: COLORS.textMuted, fontSize: 12, fontWeight: "600" }}>
                  Шумоподавление
                </Text>
                {noiseApplying ? (
                  <ActivityIndicator size="small" color="#6ee7b7" />
                ) : (
                  <Text style={{ color: "#6ee7b7", fontSize: 12, fontWeight: "600" }}>
                    {noiseMode === "off"
                      ? "Выкл"
                      : noiseMode === "standard"
                        ? "Стандарт"
                        : "Усиленный"}
                  </Text>
                )}
              </View>

              <View style={{ flexDirection: "row", gap: 8 }}>
                {(
                  [
                    { id: "off", label: "Выкл" },
                    { id: "standard", label: "Стандарт" },
                    { id: "enhanced", label: "Усиленный" },
                  ] as const
                ).map((item) => {
                  const selected = noiseMode === item.id;
                  return (
                    <Pressable
                      key={item.id}
                      testID={`call-ns-${item.id}`}
                      disabled={noiseApplying}
                      onPress={() => void handleSelectNoiseMode(item.id)}
                      style={{
                        flex: 1,
                        paddingVertical: 10,
                        borderRadius: 12,
                        alignItems: "center",
                        backgroundColor: selected ? "rgba(16,185,129,0.22)" : COLORS.bg,
                        borderWidth: 1,
                        borderColor: selected ? "rgba(52,211,153,0.7)" : COLORS.surfaceBorder,
                      }}
                    >
                      <Text
                        style={{
                          color: selected ? "#6ee7b7" : COLORS.text,
                          fontSize: 13,
                          fontWeight: "600",
                        }}
                      >
                        {item.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <Text style={{ color: COLORS.textMuted, fontSize: 12, lineHeight: 17 }}>
                {noiseMode === "off"
                  ? "Без фильтрации — подходит для музыки и тихих помещений."
                  : noiseMode === "standard"
                    ? "Встроенное шумоподавление WebRTC с минимальной нагрузкой."
                    : "Аппаратная изоляция голоса ОС (Voice Isolation + режим голосовой связи)."}
              </Text>
            </View>

            <Pressable
              onPress={() => void toggleSpeaker()}
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                padding: 12,
                borderRadius: 12,
                backgroundColor: COLORS.bg,
                borderWidth: 1,
                borderColor: COLORS.surfaceBorder,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                <Ionicons
                  name={speakerEnabled ? "volume-high" : "ear-outline"}
                  size={18}
                  color={COLORS.text}
                />
                <Text style={{ color: COLORS.text, fontSize: 14, fontWeight: "600" }}>
                  Вывод звука: {speakerEnabled ? "Громкая связь" : "Разговорный динамик"}
                </Text>
              </View>
              <Text style={{ color: COLORS.primary, fontSize: 12, fontWeight: "600" }}>
                Переключить
              </Text>
            </Pressable>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

export function MeetingRoomScreen({
  serverUrl,
  token,
  currentUserId,
  currentUserRole,
  callState,
  socket,
  minimized,
  onMinimize,
  onExpand,
  onLeave,
  onCallEndedRemotely,
}: MeetingRoomScreenProps) {
  const [permissionsReady, setPermissionsReady] = useState(false);
  const [noiseMode, setNoiseMode] = useState<MobileNoiseSuppressionMode>(
    DEFAULT_MOBILE_NOISE_SUPPRESSION_MODE,
  );
  const [livekitUrl, setLivekitUrl] = useState(() =>
    resolveLivekitUrlForDevice(serverUrl, callState.session.livekit.url),
  );
  const [livekitToken, setLivekitToken] = useState(callState.session.livekit.token);
  const [lkReconnectKey, setLkReconnectKey] = useState(0);
  const [lkReconnectingExternal, setLkReconnectingExternal] = useState(false);
  const [lkErrorBanner, setLkErrorBanner] = useState<string | null>(null);
  const leavingRef = useRef(false);
  const externalReconnectAttemptRef = useRef(0);
  const externalReconnectInFlightRef = useRef(false);
  const activeLkKeyRef = useRef(0);
  const externalReconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [chatOpen, setChatOpen] = useState(false);
  const [plushkinOpen, setPlushkinOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteQuery, setInviteQuery] = useState("");
  const [inviteUsers, setInviteUsers] = useState<PublicUser[]>([]);
  const [inviteLoading, setInviteLoading] = useState(false);
  const [callInvites, setCallInvites] = useState<CallInviteDTO[]>([]);
  const [participantIdentities, setParticipantIdentities] = useState<string[]>([]);
  const [agents, setAgents] = useState<RegisteredAgentDTO[]>([]);
  const [activeAgent, setActiveAgent] = useState<ActiveAgentSessionDTO | null>(
    callState.session.meeting.activeAgentSession ?? null,
  );
  const [agentBusy, setAgentBusy] = useState(false);
  const [transcriptSegments, setTranscriptSegments] = useState<TranscriptUtteranceDTO[]>([]);
  const [latestHeartbeat, setLatestHeartbeat] = useState<AgentHeartbeatEventDTO | null>(null);
  const [toolLogs, setToolLogs] = useState<AgentToolExecutionDTO[]>([]);
  const [insights, setInsights] = useState<MeetingAiInsightsDTO | null>(null);
  const [talkTime, setTalkTime] = useState<SpeakerTalkTimeDTO[]>([]);
  const [insightsLoading, setInsightsLoading] = useState(false);
  const [toolProgress, setToolProgress] = useState<AgentToolProgressEventDTO | null>(null);
  const [catchUp, setCatchUp] = useState<MeetingCatchUpResponseDTO | null>(null);
  const [catchUpLoading, setCatchUpLoading] = useState(false);
  const [catchUpError, setCatchUpError] = useState<string | null>(null);
  const [togglingActionItemId, setTogglingActionItemId] = useState<string | null>(null);
  const [creatingJiraItemId, setCreatingJiraItemId] = useState<string | null>(null);
  const [insightsActionError, setInsightsActionError] = useState<string | null>(null);
  const [lastSpeechBanner, setLastSpeechBanner] = useState<AgentSpeechEventDTO | null>(null);
  const [meetingTitle, setMeetingTitle] = useState(callState.session.meeting.title);
  const [recordingActive, setRecordingActive] = useState(
    Boolean(callState.session.meeting.activeRecordingId),
  );
  const [agentVoiceMuted, setAgentVoiceMuted] = useState(false);
  const [serverSttAvailable, setServerSttAvailable] = useState(true);
  const [plushkinTtsEngine, setPlushkinTtsEngine] = useState("auto");
  const [plushkinTtsVoice, setPlushkinTtsVoice] = useState("ru_m5");
  const [plushkinVoiceChanging, setPlushkinVoiceChanging] = useState(false);
  const agentVoiceMutedRef = useRef(agentVoiceMuted);
  agentVoiceMutedRef.current = agentVoiceMuted;
  const mobileAudioPlayerRef = useRef<MobileAgentAudioPlayer | null>(null);
  const bargeInSentDuringSpeechRef = useRef(false);
  const onLeaveRef = useRef(onLeave);
  onLeaveRef.current = onLeave;
  const onCallEndedRemotelyRef = useRef(onCallEndedRemotely);
  onCallEndedRemotelyRef.current = onCallEndedRemotely;
  const startedAtRef = useRef(Date.now());
  const activeAgentRef = useRef(activeAgent);
  activeAgentRef.current = activeAgent;
  const noiseModeRef = useRef(noiseMode);
  noiseModeRef.current = noiseMode;
  const wasInviteOpenRef = useRef(false);

  useEffect(() => {
    setMeetingTitle(callState.session.meeting.title);
    setRecordingActive(Boolean(callState.session.meeting.activeRecordingId));
  }, [callState.session.meeting.activeRecordingId, callState.session.meeting.title]);

  useEffect(() => {
    mobileAudioPlayerRef.current?.setMuted(agentVoiceMuted);
  }, [agentVoiceMuted]);

  const callSessionId = callState.session.meeting.id;
  const conversationId = callState.session.meeting.conversationId;
  const isHost = callState.session.meeting.isOrganizer;

  const refreshTranscript = useCallback(() => {
    void mobileApi
      .getMeetingTranscript(serverUrl, token, callSessionId)
      .then((res) => {
        setTranscriptSegments(res.segments);
        if (res.latestHeartbeat) setLatestHeartbeat(res.latestHeartbeat);
        setToolLogs(res.toolLogs);
      })
      .catch(() => {});
  }, [callSessionId, serverUrl, token]);

  const refreshInsights = useCallback(() => {
    if (currentUserRole === "guest") return;
    setInsightsLoading(true);
    void mobileApi
      .getMeetingInsights(serverUrl, token, callSessionId)
      .then((res) => {
        setInsights(res.insights);
        setTalkTime(res.talkTime);
      })
      .catch(() => {})
      .finally(() => {
        setInsightsLoading(false);
      });
  }, [callSessionId, currentUserRole, serverUrl, token]);

  useEffect(() => {
    void mobileApi
      .getAiClientSettings(serverUrl)
      .then((s) => {
        setServerSttAvailable(s.serverSttAvailable ?? s.serverSttEngine !== "none");
        if (s.ttsEngine) setPlushkinTtsEngine(s.ttsEngine);
        if (s.ttsVoice) setPlushkinTtsVoice(s.ttsVoice);
      })
      .catch(() => {});
    void mobileApi
      .listAgents(serverUrl, token)
      .then((res) => setAgents(res.agents))
      .catch(() => {});
    refreshTranscript();
    refreshInsights();
  }, [refreshInsights, refreshTranscript, serverUrl, token]);

  useEffect(() => {
    if (plushkinOpen) {
      refreshInsights();
    }
  }, [plushkinOpen, refreshInsights]);

  useEffect(() => {
    if (!socket) return;
    let speechBannerTimer: ReturnType<typeof setTimeout> | null = null;
    let toolProgressClearTimer: ReturnType<typeof setTimeout> | null = null;
    let needsTranscriptResync = false;
    const player = new MobileAgentAudioPlayer();
    player.setMuted(agentVoiceMutedRef.current);
    mobileAudioPlayerRef.current = player;
    const leaveRoom = joinMobileConversationRoom(socket, conversationId);

    const onDisconnect = () => {
      needsTranscriptResync = true;
    };
    const onConnect = () => {
      if (needsTranscriptResync) {
        needsTranscriptResync = false;
        refreshTranscript();
        refreshInsights();
      }
    };

    const onAgentStatus = (ev: {
      meetingId: string;
      sessionId: string;
      agentId: string;
      displayName: string;
      mode: AgentMode;
      status: ActiveAgentSessionDTO["status"];
      detail?: string | null;
    }) => {
      if (ev.meetingId !== callSessionId) return;
      if (ev.status === "disconnected" || ev.status === "error") {
        bargeInSentDuringSpeechRef.current = false;
        setActiveAgent(null);
        setToolProgress(null);
        player.stop();
      } else {
        if (ev.status === "listening") {
          bargeInSentDuringSpeechRef.current = false;
          player.stopSpeakingTimer();
        } else if (ev.status !== "speaking") {
          bargeInSentDuringSpeechRef.current = false;
        }
        setActiveAgent({
          sessionId: ev.sessionId,
          agentId: ev.agentId,
          displayName: ev.displayName,
          mode: ev.mode,
          status: ev.status,
          detail: ev.detail ?? null,
        });
      }
    };
    const onSegment = (seg: TranscriptUtteranceDTO) => {
      if (seg.meetingId !== callSessionId) return;
      setTranscriptSegments((prev) =>
        prev.some((s) => s.id === seg.id) ? prev : [...prev.slice(-149), seg],
      );
    };
    const onHeartbeat = (hb: AgentHeartbeatEventDTO) => {
      if (hb.meetingId !== callSessionId) return;
      setLatestHeartbeat(hb);
    };
    const onToolLog = (log: AgentToolExecutionDTO) => {
      if (log.meetingId !== callSessionId) return;
      setToolLogs((prev) => [log, ...prev.filter((l) => l.id !== log.id)].slice(0, 30));
    };
    const onAgentInsights = (ev: MeetingAgentInsightsEventDTO) => {
      if (ev.meetingId !== callSessionId) return;
      setInsights(ev.insights);
    };
    const onAgentToolProgress = (ev: AgentToolProgressEventDTO) => {
      if (ev.callSessionId !== callSessionId) return;
      setToolProgress(ev);
      if (toolProgressClearTimer) {
        clearTimeout(toolProgressClearTimer);
        toolProgressClearTimer = null;
      }
      if (ev.status !== "running") {
        toolProgressClearTimer = setTimeout(() => {
          toolProgressClearTimer = null;
          setToolProgress((cur) =>
            cur && cur.toolName === ev.toolName && cur.status === ev.status ? null : cur,
          );
        }, 4500);
      }
    };
    const onSpeech = (sp: AgentSpeechEventDTO) => {
      if (sp.meetingId !== callSessionId) return;
      bargeInSentDuringSpeechRef.current = false;
      player.play(sp);
      setLastSpeechBanner(sp);
      if (speechBannerTimer) clearTimeout(speechBannerTimer);
      speechBannerTimer = setTimeout(() => {
        speechBannerTimer = null;
        setLastSpeechBanner((cur) => (cur?.speechId === sp.speechId ? null : cur));
      }, 7000);
    };
    const onSpeechCancel = (ev: { meetingId: string }) => {
      if (ev.meetingId !== callSessionId) return;
      bargeInSentDuringSpeechRef.current = false;
      player.stop();
      if (speechBannerTimer) {
        clearTimeout(speechBannerTimer);
        speechBannerTimer = null;
      }
      setLastSpeechBanner(null);
    };
    const onRecording = (ev: {
      meetingId: string;
      recordingId: string | null;
      status: string;
    }) => {
      if (ev.meetingId !== callSessionId) return;
      setRecordingActive(ev.status === "active");
    };
    const onRoomUpdated = (ev: {
      meetingId: string;
      title: string;
      status: "ringing" | "active" | "ended";
    }) => {
      if (ev.meetingId !== callSessionId) return;
      if (ev.title) setMeetingTitle(ev.title);
      if (ev.status === "ended") {
        leavingRef.current = true;
        if (externalReconnectTimerRef.current) {
          clearTimeout(externalReconnectTimerRef.current);
          externalReconnectTimerRef.current = null;
        }
        if (onCallEndedRemotelyRef.current) {
          onCallEndedRemotelyRef.current("Встреча завершена.");
        } else {
          onLeaveRef.current();
        }
      }
    };

    socket.on("disconnect", onDisconnect);
    socket.on("connect", onConnect);
    socket.on("meeting:agent_status", onAgentStatus);
    socket.on("meeting:transcript_segment", onSegment);
    socket.on("meeting:agent_heartbeat", onHeartbeat);
    socket.on("meeting:agent_tool_log", onToolLog);
    socket.on("meeting:agent_insights", onAgentInsights);
    socket.on("meeting:agent_tool_progress", onAgentToolProgress);
    socket.on("meeting:agent_speech", onSpeech);
    socket.on("meeting:agent_speech_cancel", onSpeechCancel);
    socket.on("meeting:recording", onRecording);
    socket.on("meeting:room_updated", onRoomUpdated);

    return () => {
      if (speechBannerTimer) clearTimeout(speechBannerTimer);
      if (toolProgressClearTimer) clearTimeout(toolProgressClearTimer);
      player.stop();
      mobileAudioPlayerRef.current = null;
      leaveRoom();
      socket.off("disconnect", onDisconnect);
      socket.off("connect", onConnect);
      socket.off("meeting:agent_status", onAgentStatus);
      socket.off("meeting:transcript_segment", onSegment);
      socket.off("meeting:agent_heartbeat", onHeartbeat);
      socket.off("meeting:agent_tool_log", onToolLog);
      socket.off("meeting:agent_insights", onAgentInsights);
      socket.off("meeting:agent_tool_progress", onAgentToolProgress);
      socket.off("meeting:agent_speech", onSpeech);
      socket.off("meeting:agent_speech_cancel", onSpeechCancel);
      socket.off("meeting:recording", onRecording);
      socket.off("meeting:room_updated", onRoomUpdated);
    };
  }, [callSessionId, conversationId, refreshInsights, refreshTranscript, socket]);

  const handleFloorUpdate = useCallback(
    (speakingIdentities: string[], allowBargeIn = false) => {
      if (!activeAgentRef.current || activeAgentRef.current.mode !== "active_voice") return;
      const isAgentSpeaking =
        activeAgentRef.current.status === "speaking" ||
        (mobileAudioPlayerRef.current?.getIsPlaying() ?? false);
      const bargeIn =
        allowBargeIn &&
        isAgentSpeaking &&
        speakingIdentities.length > 0 &&
        !bargeInSentDuringSpeechRef.current;
      if (bargeIn) {
        bargeInSentDuringSpeechRef.current = true;
        mobileAudioPlayerRef.current?.stop();
      }
      void mobileApi
        .updateAgentFloor(serverUrl, token, callSessionId, {
          speakingIdentities,
          bargeIn,
        })
        .catch(() => {});
    },
    [callSessionId, serverUrl, token],
  );

  const handleInviteAgent = useCallback(
    async (mode: AgentMode, agentId?: string) => {
      if (agentBusy) return;
      const target =
        (agentId ? agents.find((a) => a.id === agentId) : undefined) ??
        agents.find((a) => a.slug === "plushkin") ??
        agents[0];
      if (!target) return;
      setAgentBusy(true);
      try {
        const res = await mobileApi.inviteAgent(serverUrl, token, callSessionId, target.id, mode);
        setActiveAgent({
          sessionId: res.session.id,
          agentId: target.id,
          displayName: target.displayName,
          mode,
          status: "requested",
        });
      } catch {
        // Ignore transient agent invite error
      } finally {
        setAgentBusy(false);
      }
    },
    [agentBusy, agents, callSessionId, serverUrl, token],
  );

  const handleSwitchAgentMode = useCallback(
    async (mode: AgentMode) => {
      if (agentBusy || !activeAgent || activeAgent.mode === mode) return;
      setAgentBusy(true);
      try {
        await mobileApi.switchAgentMode(serverUrl, token, callSessionId, mode);
        setActiveAgent((prev) => (prev ? { ...prev, mode } : prev));
      } catch {
        // Ignore transient agent mode error
      } finally {
        setAgentBusy(false);
      }
    },
    [activeAgent, agentBusy, callSessionId, serverUrl, token],
  );

  const handleDisconnectAgent = useCallback(async () => {
    if (agentBusy || !activeAgent) return;
    setAgentBusy(true);
    try {
      await mobileApi.disconnectAgent(serverUrl, token, callSessionId, activeAgent.sessionId);
      bargeInSentDuringSpeechRef.current = false;
      setActiveAgent(null);
      setToolProgress(null);
      mobileAudioPlayerRef.current?.stop();
    } catch {
      // Ignore transient disconnect error
    } finally {
      setAgentBusy(false);
    }
  }, [activeAgent, agentBusy, callSessionId, serverUrl, token]);

  const handleStopAgentSpeech = useCallback(() => {
    bargeInSentDuringSpeechRef.current = false;
    mobileAudioPlayerRef.current?.stop();
    setLastSpeechBanner(null);
    void mobileApi.stopAgentSpeech(serverUrl, token, callSessionId).catch(() => {});
  }, [callSessionId, serverUrl, token]);

  const handleSendMobileUtterance = useCallback(
    async (text: string) => {
      const res = await mobileApi.submitTranscriptUtterance(serverUrl, token, callSessionId, {
        text,
        source: "manual",
        forceDirect: true,
      });
      if (res.utterance) {
        const seg = res.utterance;
        setTranscriptSegments((prev) =>
          prev.some((s) => s.id === seg.id) ? prev : [...prev.slice(-149), seg],
        );
      }
    },
    [callSessionId, serverUrl, token],
  );

  const handleRequestCatchUp = useCallback(
    async (sinceMinutes?: number) => {
      if (catchUpLoading) return;
      setCatchUpError(null);
      setCatchUpLoading(true);
      try {
        const res = await mobileApi.requestPlushkinCatchUp(
          serverUrl,
          token,
          callSessionId,
          sinceMinutes,
        );
        setCatchUp(res);
      } catch (err) {
        setCatchUpError(
          err instanceof Error ? err.message : "Не удалось получить сводку «Что я пропустил?»",
        );
      } finally {
        setCatchUpLoading(false);
      }
    },
    [callSessionId, catchUpLoading, serverUrl, token],
  );

  const handleToggleActionItem = useCallback(
    async (item: MeetingActionItemDTO) => {
      if (togglingActionItemId) return;
      const nextStatus: MeetingActionItemStatus = item.status === "done" ? "open" : "done";
      setInsightsActionError(null);
      setTogglingActionItemId(item.id);
      try {
        const res = await mobileApi.toggleMeetingActionItem(
          serverUrl,
          token,
          callSessionId,
          item.id,
          nextStatus,
        );
        setInsights(res.insights);
      } catch (err) {
        setInsightsActionError(
          err instanceof Error ? err.message : "Не удалось обновить статус задачи",
        );
      } finally {
        setTogglingActionItemId(null);
      }
    },
    [callSessionId, serverUrl, togglingActionItemId, token],
  );

  const handleCreateJiraFromActionItem = useCallback(
    async (item: MeetingActionItemDTO) => {
      if (creatingJiraItemId || item.jiraKey) return;
      setInsightsActionError(null);
      setCreatingJiraItemId(item.id);
      try {
        const res = await mobileApi.createJiraFromActionItem(
          serverUrl,
          token,
          callSessionId,
          item.id,
        );
        setInsights(res.insights);
      } catch (err) {
        setInsightsActionError(
          err instanceof Error ? err.message : "Не удалось создать задачу в Jira",
        );
      } finally {
        setCreatingJiraItemId(null);
      }
    },
    [callSessionId, creatingJiraItemId, serverUrl, token],
  );

  const handleSendMobileAudioChunk = useCallback(
    async (chunk: MobileAudioChunkInput) => {
      const res = await mobileApi.submitTranscriptAudioChunk(serverUrl, token, callSessionId, {
        audioBase64: chunk.audioBase64,
        mimeType: chunk.mimeType,
        startedAt: chunk.startedAt,
        endedAt: chunk.endedAt,
        source: "server_stt",
      });
      if (res.utterance) {
        const seg = res.utterance;
        setTranscriptSegments((prev) =>
          prev.some((s) => s.id === seg.id) ? prev : [...prev.slice(-149), seg],
        );
      }
      return {
        utterance: res.utterance,
        ignored: res.ignored,
        engine: res.engine,
        latencyMs: res.latencyMs,
      };
    },
    [callSessionId, serverUrl, token],
  );

  const handleChangePlushkinVoice = useCallback(
    async (engine: string, voice: string) => {
      if (currentUserRole !== "admin") return;
      setPlushkinVoiceChanging(true);
      try {
        const res = await mobileApi.updateAdminAiConfig(serverUrl, token, {
          ttsEngine: engine,
          ttsVoice: voice,
        });
        setPlushkinTtsEngine(res.config.ttsEngine);
        setPlushkinTtsVoice(res.config.ttsVoice);
      } finally {
        setPlushkinVoiceChanging(false);
      }
    },
    [currentUserRole, serverUrl, token],
  );

  const refreshInvites = useCallback(() => {
    void mobileApi
      .listCallInvites(serverUrl, token, callSessionId)
      .then((res) => setCallInvites(res.invites))
      .catch(() => {});
  }, [serverUrl, token, callSessionId]);

  // Keep screen awake during active call/meeting
  useEffect(() => {
    setMobileKeepScreenOn(true);
    return () => {
      setMobileKeepScreenOn(false);
    };
  }, []);

  // Subscribe to live call:invite_updated events via socket (without duplicate mount fetch)
  useEffect(() => {
    refreshInvites();
    if (!socket) return;

    let needsInvitesResync = false;
    const handleSocketDisconnect = () => {
      needsInvitesResync = true;
    };
    const joinCallRoom = () => {
      socket.emit("call:join", callSessionId);
      if (needsInvitesResync) {
        needsInvitesResync = false;
        refreshInvites();
      }
    };

    const handleInviteUpdated = (payload: { callSessionId: string; invite: CallInviteDTO }) => {
      if (payload.callSessionId !== callSessionId) return;
      const updated = payload.invite;
      setCallInvites((prev) => {
        const exists = prev.some((i) => i.id === updated.id);
        return exists ? prev.map((i) => (i.id === updated.id ? updated : i)) : [updated, ...prev];
      });
    };

    if (socket.connected) {
      socket.emit("call:join", callSessionId);
    }
    socket.on("disconnect", handleSocketDisconnect);
    socket.on("connect", joinCallRoom);
    socket.on("call:invite_updated", handleInviteUpdated);

    return () => {
      socket.off("disconnect", handleSocketDisconnect);
      socket.off("connect", joinCallRoom);
      socket.off("call:invite_updated", handleInviteUpdated);
      socket.emit("call:leave", callSessionId);
    };
  }, [socket, callSessionId, refreshInvites]);

  useEffect(() => {
    if (!inviteOpen) {
      wasInviteOpenRef.current = false;
      return;
    }
    const isInitialOpen = !wasInviteOpenRef.current;
    wasInviteOpenRef.current = true;
    if (isInitialOpen) {
      refreshInvites();
    }

    let active = true;
    setInviteLoading(true);
    const delayMs = isInitialOpen ? 0 : 300;
    const timer = setTimeout(() => {
      mobileApi
        .listUsers(serverUrl, token, inviteQuery.trim() || undefined)
        .then((res) => {
          if (active) {
            setInviteUsers(res.users.filter((u) => u.id !== currentUserId && u.role !== "guest"));
          }
        })
        .catch(() => {})
        .finally(() => {
          if (active) setInviteLoading(false);
        });
    }, delayMs);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [inviteOpen, inviteQuery, serverUrl, token, currentUserId, refreshInvites]);

  const ringingInvites = useMemo(
    () => callInvites.filter((i) => i.status === "ringing"),
    [callInvites],
  );

  const latestInviteByUser = useMemo(() => {
    const map = new Map<string, CallInviteDTO>();
    for (const inv of callInvites) {
      const existing = map.get(inv.inviteeId);
      if (!existing || inv.createdAt > existing.createdAt) {
        map.set(inv.inviteeId, inv);
      }
    }
    return map;
  }, [callInvites]);

  const activeParticipantSet = useMemo(
    () => new Set(participantIdentities),
    [participantIdentities],
  );

  const handleCallColleague = async (targetUserId: string) => {
    try {
      const res = await mobileApi.inviteToCall(
        serverUrl,
        token,
        callSessionId,
        [targetUserId],
        true,
      );
      if (res.invites.length > 0) {
        setCallInvites((prev) => {
          const byId = new Map(prev.map((i) => [i.id, i]));
          for (const inv of res.invites) {
            byId.set(inv.id, inv);
          }
          return Array.from(byId.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        });
      }
    } catch {
      // Ignore transient invite error
    }
  };

  const handleCancelInvite = useCallback(
    async (inviteId: string) => {
      try {
        const res = await mobileApi.cancelCallInvite(serverUrl, token, callSessionId, inviteId);
        if (res.invite) {
          const cancelled = res.invite;
          setCallInvites((prev) => prev.map((i) => (i.id === cancelled.id ? cancelled : i)));
        } else {
          setCallInvites((prev) =>
            prev.map((i) => (i.id === inviteId ? { ...i, status: "cancelled" } : i)),
          );
        }
      } catch {
        // Ignore
      }
    },
    [serverUrl, token, callSessionId],
  );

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
      const savedNoiseMode = await getNoiseSuppressionMode();
      if (active) setNoiseMode(savedNoiseMode);
      try {
        await AudioSession.configureAudio({
          android: {
            preferredOutputList: ["speaker", "earpiece"],
            audioTypeOptions:
              savedNoiseMode === "off"
                ? AndroidAudioTypePresets.media
                : AndroidAudioTypePresets.communication,
          },
          ios: {
            defaultOutput: "speaker",
          },
        });
        await AudioSession.startAudioSession();
      } catch {
        // Ignore audio session startup error on emulator
      }
      if (active) setPermissionsReady(true);
    }
    void initMedia();

    return () => {
      active = false;
      leavingRef.current = true;
      if (externalReconnectTimerRef.current) {
        clearTimeout(externalReconnectTimerRef.current);
        externalReconnectTimerRef.current = null;
      }
      void AudioSession.stopAudioSession().catch(() => {});
    };
  }, []);

  const triggerExternalReconnect = useCallback(
    async (manual = false) => {
      if (leavingRef.current) return;
      if (externalReconnectInFlightRef.current && !manual) return;
      if (externalReconnectTimerRef.current) {
        clearTimeout(externalReconnectTimerRef.current);
        externalReconnectTimerRef.current = null;
      }
      if (manual) {
        externalReconnectAttemptRef.current = 0;
      }
      externalReconnectInFlightRef.current = true;
      setLkReconnectingExternal(true);
      setLkErrorBanner("Восстановление соединения со звонком...");
      try {
        if (callState.directCallId) {
          const res = await mobileApi.rejoinDirectCall(serverUrl, token, callState.directCallId);
          if (leavingRef.current) return;
          if (res.status === "ended") {
            setLkReconnectingExternal(false);
            setLkErrorBanner(null);
            leavingRef.current = true;
            if (onCallEndedRemotelyRef.current) {
              onCallEndedRemotelyRef.current("Встреча завершена.");
            } else {
              onLeaveRef.current();
            }
            return;
          }
          setLivekitUrl(resolveLivekitUrlForDevice(serverUrl, res.session.livekit.url));
          setLivekitToken(res.session.livekit.token);
        } else {
          const res = await mobileApi.joinMeeting(serverUrl, token, callSessionId);
          if (leavingRef.current) return;
          setLivekitUrl(resolveLivekitUrlForDevice(serverUrl, res.livekit.url));
          setLivekitToken(res.livekit.token);
        }
        externalReconnectAttemptRef.current = 0;
        setLkReconnectingExternal(false);
        setLkErrorBanner(null);
        setLkReconnectKey((k) => {
          const next = k + 1;
          activeLkKeyRef.current = next;
          return next;
        });
      } catch (err) {
        if (leavingRef.current) return;
        const status = (err as { status?: number })?.status;
        if (status === 404 || status === 409 || status === 410) {
          setLkReconnectingExternal(false);
          setLkErrorBanner(null);
          leavingRef.current = true;
          if (onCallEndedRemotelyRef.current) {
            onCallEndedRemotelyRef.current("Встреча завершена.");
          } else {
            onLeaveRef.current();
          }
          return;
        }
        setLkReconnectingExternal(false);
        const attempt = ++externalReconnectAttemptRef.current;
        const delayMs =
          Math.min(15_000, 1500 * 2 ** Math.min(attempt - 1, 4)) + Math.floor(Math.random() * 500);
        setLkErrorBanner(`Нет связи со звонком. Повтор через ${Math.round(delayMs / 1000)}с...`);
        externalReconnectTimerRef.current = setTimeout(() => {
          externalReconnectTimerRef.current = null;
          void triggerExternalReconnect(false);
        }, delayMs);
      } finally {
        externalReconnectInFlightRef.current = false;
      }
    },
    [callSessionId, callState.directCallId, serverUrl, token],
  );

  const handleLeaveExplicit = useCallback(() => {
    leavingRef.current = true;
    if (externalReconnectTimerRef.current) {
      clearTimeout(externalReconnectTimerRef.current);
      externalReconnectTimerRef.current = null;
    }
    onLeaveRef.current();
  }, []);

  const roomOptions = useMemo<RoomOptions>(
    () => ({
      adaptiveStream: true,
      dynacast: true,
      stopLocalTrackOnUnpublish: true,
      disconnectOnPageLeave: false,
      audioCaptureDefaults: buildMobileAudioCaptureOptions(noiseModeRef.current),
      publishDefaults: {
        audioPreset: AudioPresets.speech,
        dtx: true,
        red: true,
        simulcast: true,
        stopMicTrackOnMute: false,
        videoCodec: "vp8",
        screenShareSimulcastLayers: [],
      },
      reconnectPolicy: {
        nextRetryDelayInMs: (ctx) => {
          if (ctx.retryCount >= 6) return null;
          return Math.min(10_000, 1000 * 2 ** ctx.retryCount);
        },
      },
    }),
    [lkReconnectKey, permissionsReady],
  );

  const roomConnectOptions = useMemo<RoomConnectOptions>(
    () => ({
      autoSubscribe: true,
      maxRetries: 5,
      peerConnectionTimeout: 25_000,
      websocketTimeout: 20_000,
    }),
    [],
  );

  const handleRoomConnected = useCallback(() => {
    externalReconnectAttemptRef.current = 0;
    setLkReconnectingExternal(false);
    setLkErrorBanner(null);
  }, []);

  const handleRoomDisconnected = useCallback(
    (reason?: DisconnectReason) => {
      if (leavingRef.current || lkReconnectKey !== activeLkKeyRef.current) return;
      const classification = classifyMobileDisconnectReason(reason, leavingRef.current);
      if (classification.fatal) {
        leavingRef.current = true;
        if (externalReconnectTimerRef.current) {
          clearTimeout(externalReconnectTimerRef.current);
          externalReconnectTimerRef.current = null;
        }
        setLkReconnectingExternal(false);
        setLkErrorBanner(classification.message);
        if (onCallEndedRemotelyRef.current) {
          onCallEndedRemotelyRef.current(classification.message ?? undefined);
        } else {
          onLeaveRef.current();
        }
        return;
      }
      void triggerExternalReconnect(false);
    },
    [lkReconnectKey, triggerExternalReconnect],
  );

  if (!permissionsReady) {
    if (minimized) return null;
    return (
      <View style={[styles.fullscreenWrap, styles.loadingBox]}>
        <Text style={styles.loadingText}>Подготовка камеры и микрофона...</Text>
      </View>
    );
  }

  const meetingConv = {
    id: callState.session.meeting.conversationId,
    type: "meeting" as const,
    title: meetingTitle,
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
    <View
      pointerEvents="box-none"
      style={minimized ? styles.minimizedAnchor : styles.fullscreenWrap}
    >
      <LiveKitRoom
        key={lkReconnectKey}
        serverUrl={livekitUrl}
        token={livekitToken}
        connect={true}
        audio={callState.initialAudio}
        video={callState.initialVideo}
        options={roomOptions}
        connectOptions={roomConnectOptions}
        onConnected={handleRoomConnected}
        onDisconnected={handleRoomDisconnected as () => void}
      >
        {!minimized && lkErrorBanner && (
          <View
            style={{
              backgroundColor: "#78350f",
              paddingHorizontal: 14,
              paddingVertical: 8,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <Text style={{ color: "#fef3c7", fontSize: 12, flex: 1 }}>{lkErrorBanner}</Text>
            <Pressable
              onPress={() => void triggerExternalReconnect(true)}
              disabled={lkReconnectingExternal}
              style={{
                backgroundColor: "#f59e0b",
                borderRadius: 8,
                paddingHorizontal: 10,
                paddingVertical: 5,
              }}
            >
              <Text style={{ color: "#111827", fontSize: 12, fontWeight: "700" }}>
                Переподключиться
              </Text>
            </Pressable>
          </View>
        )}
        <RoomContent
          title={meetingTitle}
          recordingActive={recordingActive}
          directCallRinging={callState.directCallRinging}
          startedAt={startedAtRef.current}
          initialAudio={callState.initialAudio}
          initialVideo={callState.initialVideo}
          minimized={minimized}
          ringingInvites={ringingInvites}
          socket={socket}
          onSyncInvites={refreshInvites}
          onCancelInvite={(id) => void handleCancelInvite(id)}
          onOpenInvite={() => setInviteOpen(true)}
          onOpenChat={() => setChatOpen(true)}
          onOpenPlushkin={() => setPlushkinOpen(true)}
          hasActiveAgent={Boolean(activeAgent)}
          hasActiveVoiceAgent={activeAgent?.mode === "active_voice"}
          agentVoiceMuted={agentVoiceMuted}
          onFloorUpdate={handleFloorUpdate}
          onMinimize={onMinimize}
          onExpand={onExpand}
          onLeave={handleLeaveExplicit}
          onParticipantsChange={setParticipantIdentities}
          noiseMode={noiseMode}
          onChangeNoiseMode={setNoiseMode}
        />
      </LiveKitRoom>

      {!minimized && lastSpeechBanner && (
        <Pressable
          onPress={() => setPlushkinOpen(true)}
          style={{
            position: "absolute",
            left: 14,
            right: 14,
            bottom: 96,
            borderRadius: 14,
            padding: 12,
            backgroundColor: "rgba(91, 33, 182, 0.92)",
            borderWidth: 1,
            borderColor: "rgba(196, 181, 253, 0.45)",
          }}
        >
          <Text style={{ color: "#ede9fe", fontSize: 11, fontWeight: "700" }}>
            {lastSpeechBanner.agentName}
          </Text>
          <Text style={{ color: "#fff", fontSize: 13, marginTop: 2 }} numberOfLines={3}>
            {lastSpeechBanner.text}
          </Text>
        </Pressable>
      )}

      <PlushkinModal
        visible={!minimized && plushkinOpen}
        onClose={() => setPlushkinOpen(false)}
        meetingTitle={meetingTitle}
        isHost={isHost}
        canManageInsights={currentUserRole !== "guest"}
        agents={agents}
        activeAgent={activeAgent}
        busy={agentBusy}
        onInvite={(mode, agentId) => void handleInviteAgent(mode, agentId)}
        onSwitchMode={(mode) => void handleSwitchAgentMode(mode)}
        onDisconnect={() => void handleDisconnectAgent()}
        onStopSpeech={handleStopAgentSpeech}
        voiceMuted={agentVoiceMuted}
        onToggleVoiceMuted={() => setAgentVoiceMuted((prev) => !prev)}
        serverSttAvailable={serverSttAvailable}
        segments={transcriptSegments}
        latestHeartbeat={latestHeartbeat}
        toolLogs={toolLogs}
        toolProgress={toolProgress}
        insights={insights}
        talkTime={talkTime}
        insightsLoading={insightsLoading}
        onRefreshInsights={refreshInsights}
        catchUp={catchUp}
        catchUpLoading={catchUpLoading}
        catchUpError={catchUpError}
        onRequestCatchUp={(sinceMinutes) => void handleRequestCatchUp(sinceMinutes)}
        onToggleActionItem={(item) => void handleToggleActionItem(item)}
        onCreateJiraFromActionItem={(item) => void handleCreateJiraFromActionItem(item)}
        togglingActionItemId={togglingActionItemId}
        creatingJiraItemId={creatingJiraItemId}
        insightsActionError={insightsActionError}
        onSendUtterance={handleSendMobileUtterance}
        onSendAudioChunk={handleSendMobileAudioChunk}
        ttsEngine={plushkinTtsEngine}
        ttsVoice={plushkinTtsVoice}
        canChangeVoice={currentUserRole === "admin"}
        voiceChanging={plushkinVoiceChanging}
        onChangeVoice={handleChangePlushkinVoice}
      />

      <Modal visible={!minimized && inviteOpen} animationType="slide">
        <View style={styles.inviteModal}>
          <View style={styles.roomHeader}>
            <Text style={[styles.roomTitle, { flex: 1 }]}>Позвонить коллеге в созвон</Text>
            <Pressable style={styles.headerChatBtn} onPress={() => setInviteOpen(false)}>
              <Ionicons name="close" size={18} color="#fff" />
              <Text style={styles.headerChatText}>Закрыть</Text>
            </Pressable>
          </View>
          <View style={styles.inviteSearchWrap}>
            <TextInput
              value={inviteQuery}
              onChangeText={setInviteQuery}
              placeholder="Поиск коллеги..."
              placeholderTextColor={COLORS.textMuted}
              style={styles.inviteSearchInput}
            />
          </View>
          {inviteLoading ? (
            <View style={styles.loadingBox}>
              <ActivityIndicator color={COLORS.primary} />
            </View>
          ) : (
            <FlatList
              data={inviteUsers}
              keyExtractor={(u) => u.id}
              contentContainerStyle={{ padding: 14, gap: 8 }}
              renderItem={({ item }) => {
                const isInCall = activeParticipantSet.has(`user:${item.id}`);
                const latestInvite = latestInviteByUser.get(item.id);
                const isRinging = latestInvite?.status === "ringing";

                return (
                  <View style={styles.inviteRow}>
                    <View
                      style={[
                        styles.inviteAvatar,
                        { backgroundColor: getAvatarColor(item.displayName) },
                      ]}
                    >
                      <Text style={styles.inviteAvatarText}>{getInitials(item.displayName)}</Text>
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.inviteName} numberOfLines={1}>
                        {item.displayName}
                      </Text>
                      {item.email ? (
                        <Text style={styles.inviteEmail} numberOfLines={1}>
                          {item.email}
                        </Text>
                      ) : null}
                      {!isInCall && latestInvite && latestInvite.status !== "cancelled" && (
                        <Text
                          style={[
                            styles.inviteStatusText,
                            latestInvite.status === "ringing" && { color: "#6ee7b7" },
                            latestInvite.status === "declined" && { color: "#fda4af" },
                            latestInvite.status === "missed" && { color: "#fcd34d" },
                          ]}
                        >
                          {INVITE_STATUS_LABELS[latestInvite.status]}
                        </Text>
                      )}
                    </View>
                    {isInCall ? (
                      <View style={[styles.inviteActionBtn, { backgroundColor: COLORS.surfaceAlt }]}>
                        <Text style={styles.inviteActionText}>В созвоне</Text>
                      </View>
                    ) : isRinging && latestInvite ? (
                      <Pressable
                        style={[styles.inviteActionBtn, { backgroundColor: COLORS.danger }]}
                        onPress={() => void handleCancelInvite(latestInvite.id)}
                      >
                        <Text style={styles.inviteActionText}>Отменить</Text>
                      </Pressable>
                    ) : (
                      <Pressable
                        style={[styles.inviteActionBtn, { backgroundColor: COLORS.success }]}
                        onPress={() => void handleCallColleague(item.id)}
                      >
                        <Ionicons name="call" size={14} color="#fff" />
                        <Text style={styles.inviteActionText}>Позвонить</Text>
                      </Pressable>
                    )}
                  </View>
                );
              }}
            />
          )}
        </View>
      </Modal>

      <Modal
        visible={!minimized && chatOpen}
        animationType="slide"
        onRequestClose={() => setChatOpen(false)}
      >
        <View style={{ flex: 1, backgroundColor: COLORS.bg }}>
          <ChatDetailScreen
            serverUrl={serverUrl}
            token={token}
            currentUserId={currentUserId}
            currentUserRole={currentUserRole}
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
  fullscreenWrap: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 40,
    backgroundColor: "#080d14",
  },
  minimizedAnchor: {
    position: "absolute",
    left: 10,
    right: 10,
    bottom: 66,
    zIndex: 45,
  },
  minimizedBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: "rgba(17, 25, 39, 0.96)",
    borderRadius: 16,
    borderWidth: 1,
    borderColor: "rgba(56, 189, 248, 0.35)",
    padding: 8,
    shadowColor: "#000",
    shadowOpacity: 0.35,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 10,
  },
  minimizedMain: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minWidth: 0,
  },
  minimizedThumb: {
    width: 44,
    height: 44,
    borderRadius: 10,
    overflow: "hidden",
    backgroundColor: COLORS.surface,
  },
  minimizedThumbVideo: {
    width: "100%",
    height: "100%",
  },
  minimizedThumbAvatar: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  minimizedTitle: {
    color: "#fff",
    fontSize: 13,
    fontWeight: "700",
  },
  minimizedMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    marginTop: 2,
  },
  minimizedDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  minimizedMeta: {
    color: COLORS.textMuted,
    fontSize: 11,
    fontWeight: "600",
  },
  miniBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: COLORS.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
  },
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
    paddingHorizontal: 12,
    paddingVertical: 10,
    backgroundColor: COLORS.surface,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.surfaceBorder,
    gap: 8,
  },
  headerIconBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: COLORS.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
  },
  roomTitle: { color: COLORS.text, fontSize: 15, fontWeight: "700" },
  roomSubtitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 2,
  },
  roomSubtitle: { color: COLORS.textMuted, fontSize: 11 },
  headerChatBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    backgroundColor: COLORS.surfaceAlt,
    borderRadius: 999,
    paddingHorizontal: 11,
    paddingVertical: 6,
  },
  headerChatText: { color: "#fff", fontSize: 12, fontWeight: "600" },
  ringingCountBadge: {
    backgroundColor: COLORS.success,
    borderRadius: 999,
    minWidth: 16,
    height: 16,
    paddingHorizontal: 4,
    alignItems: "center",
    justifyContent: "center",
  },
  ringingCountText: { color: "#052e16", fontSize: 10, fontWeight: "800" },
  ringingStrip: {
    maxHeight: 42,
    backgroundColor: "rgba(16, 185, 129, 0.1)",
    borderBottomWidth: 1,
    borderBottomColor: "rgba(16, 185, 129, 0.25)",
  },
  ringingStripContent: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    gap: 8,
    alignItems: "center",
  },
  ringingChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: "rgba(15, 23, 42, 0.85)",
    borderRadius: 999,
    borderWidth: 1,
    borderColor: "rgba(110, 231, 183, 0.35)",
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  ringingChipText: { color: "#d1fae5", fontSize: 12, fontWeight: "600", maxWidth: 160 },
  ringingChipCancel: {
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: "rgba(244, 63, 94, 0.35)",
    alignItems: "center",
    justifyContent: "center",
  },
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
  tileSpeaking: { borderColor: COLORS.success },
  videoView: { flex: 1, width: "100%", height: "100%", backgroundColor: "#050910" },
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
  inviteModal: { flex: 1, backgroundColor: COLORS.bg },
  inviteSearchWrap: { padding: 14, paddingBottom: 6 },
  inviteSearchInput: {
    backgroundColor: COLORS.surface,
    borderWidth: 1,
    borderColor: COLORS.surfaceBorder,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: COLORS.text,
    fontSize: 14,
  },
  inviteRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    backgroundColor: COLORS.surface,
    borderRadius: 12,
    padding: 10,
    borderWidth: 1,
    borderColor: COLORS.surfaceBorder,
  },
  inviteAvatar: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: "center",
    justifyContent: "center",
  },
  inviteAvatarText: { color: "#fff", fontSize: 14, fontWeight: "700" },
  inviteName: { color: COLORS.text, fontSize: 14, fontWeight: "600" },
  inviteEmail: { color: COLORS.textMuted, fontSize: 11, marginTop: 1 },
  inviteStatusText: { color: COLORS.textMuted, fontSize: 11, fontWeight: "600", marginTop: 2 },
  inviteActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
  },
  inviteActionText: { color: "#fff", fontSize: 12, fontWeight: "700" },
});
