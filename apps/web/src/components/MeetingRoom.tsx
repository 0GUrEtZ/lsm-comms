import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { io, type Socket } from "socket.io-client";
import {
  LiveKitRoom,
  RoomAudioRenderer,
  TrackRefContext,
  VideoTrack,
  isTrackReference,
  useConnectionState,
  useLocalParticipant,
  useParticipants,
  useRoomContext,
  useStartAudio,
  useTracks,
  type TrackReferenceOrPlaceholder,
} from "@livekit/components-react";
import {
  ConnectionState,
  RoomEvent,
  Track,
  type LocalVideoTrack,
  type RemoteParticipant,
  type RemoteTrackPublication,
  type RoomOptions,
} from "livekit-client";
import {
  AlertTriangle,
  Bot,
  Briefcase,
  Check,
  ChevronUp,
  Circle,
  CircleDot,
  Hand,
  LayoutGrid,
  Link2,
  MessageCircle,
  Mic,
  MicOff,
  Monitor,
  MonitorOff,
  MonitorUp,
  MoreVertical,
  Phone,
  RefreshCw,
  Settings,
  Shield,
  SmilePlus,
  Sparkles,
  Timer,
  User,
  Users,
  Video,
  VideoOff,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import type {
  ClientToServerEvents,
  JoinMeetingResponse,
  LobbyRequestDTO,
  RecordingMode,
  ServerToClientEvents,
  UserRole,
} from "@lsm/shared";
import { api, type RegisteredAgentDTO } from "../api";
import {
  DEFAULT_BACKGROUND_EFFECT,
  DEFAULT_MEDIA_CONFIG,
  useAudioLevel,
  useBackgroundEffectManager,
  type PreJoinMediaConfig,
} from "../lib/mediaStudio";
import { getAvatarGradient, getInitials } from "../lib/uiHelpers";
import {
  CALL_REACTION_EMOJIS,
  CLOWN_EMOJI,
  CLOWN_MASK_DURATION_MS,
  CallReactionsLayer,
  CallToastStack,
  evaluateClownEasterEgg,
  type CallToastItem,
  type FloatingReactionItem,
} from "./CallReactionsLayer";
import { ChatPanel } from "./ChatPanel";
import { ClownMaskOverlay } from "./ClownMaskOverlay";
import { DeviceSettingsPopover } from "./DeviceSettingsPopover";
import { MediaEffectsModal } from "./MediaEffectsModal";

interface MeetingRoomProps {
  session: JoinMeetingResponse;
  userToken: string | null;
  userRole?: UserRole;
  initialMediaConfig?: PreJoinMediaConfig;
  directCallId?: string | null;
  directCallRinging?: boolean;
  onLeave: () => void;
}

type PushToastFn = (toast: Omit<CallToastItem, "id">, durationMs?: number) => void;
type OpenPopover = null | "reactions" | "mic" | "camera" | "layout" | "more";
type RightPanel = null | "chat" | "participants";

function formatMediaError(kind: "mic" | "camera" | "screen", err: unknown): string {
  const name = err instanceof Error ? err.name : "";
  const msg = err instanceof Error ? err.message : String(err);

  if (kind === "screen") {
    if (name === "NotAllowedError") {
      return "Доступ к показу экрана отклонен. Если вы не нажимали «Отмена», проверьте разрешение «Запись экрана» для браузера в настройках ОС.";
    }
    return `Не удалось запустить показ экрана (${name || "error"}): ${msg}`;
  }
  if (kind === "camera") {
    if (name === "NotAllowedError") {
      return "Нет доступа к камере. Разрешите использование камеры в адресной строке браузера.";
    }
    if (name === "NotFoundError") {
      return "Камера не найдена на этом устройстве.";
    }
    if (name === "NotReadableError") {
      return "Камера занята другим приложением или вкладкой браузера.";
    }
    return `Ошибка камеры (${name || "error"}): ${msg}`;
  }
  if (name === "NotAllowedError") {
    return "Нет доступа к микрофону. Разрешите использование микрофона в браузере.";
  }
  if (name === "NotFoundError") {
    return "Микрофон не найден на этом устройстве.";
  }
  return `Ошибка микрофона (${name || "error"}): ${msg}`;
}

function formatCallDuration(totalSeconds: number): string {
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function parseAvatarFromMetadata(metadata?: string): string | null {
  if (!metadata) return null;
  try {
    const parsed = JSON.parse(metadata) as { avatarUrl?: unknown };
    return typeof parsed.avatarUrl === "string" && parsed.avatarUrl.trim()
      ? parsed.avatarUrl
      : null;
  } catch {
    return null;
  }
}

interface CallParticipantTileProps {
  trackRef: TrackReferenceOrPlaceholder;
  isHandRaised: boolean;
  recentReaction?: string;
  isClownTarget: boolean;
  compact?: boolean;
  className?: string;
}

function CallParticipantTile({
  trackRef,
  isHandRaised,
  recentReaction,
  isClownTarget,
  compact = false,
  className = "",
}: CallParticipantTileProps) {
  const tileRef = useRef<HTMLDivElement>(null);
  const participant = trackRef.participant;
  const isSpeaking = participant.isSpeaking;
  const isLocal = participant.isLocal;
  const isMicEnabled = participant.isMicrophoneEnabled;
  const participantName = participant.name || participant.identity;
  const displayLabel = isLocal ? "Вы" : participantName;
  const avatarUrl = parseAvatarFromMetadata(participant.metadata);

  const hasActiveVideo =
    isTrackReference(trackRef) &&
    Boolean(trackRef.publication?.track) &&
    !trackRef.publication.isMuted;

  return (
    <div
      ref={tileRef}
      data-testid="participant-tile"
      className={`relative overflow-hidden rounded-2xl bg-[#323336] transition-all duration-200 ${
        isSpeaking
          ? "ring-2 ring-emerald-400/80 shadow-[0_0_24px_rgba(52,211,153,0.2)]"
          : "ring-1 ring-white/[0.05]"
      } ${className}`}
    >
      {isHandRaised && (
        <span
          data-testid="raised-hand-badge"
          className="animate-lsm-pop pointer-events-none absolute right-3 top-3 z-20 inline-flex items-center gap-1 rounded-full border border-amber-400/50 bg-amber-500/95 px-2.5 py-0.5 text-xs font-semibold text-zinc-950 shadow-lg"
        >
          ✋
        </span>
      )}

      {recentReaction && (
        <span
          aria-hidden="true"
          className="animate-lsm-pop pointer-events-none absolute left-3 top-3 z-20 inline-flex h-9 w-9 items-center justify-center rounded-full border border-white/15 bg-[#18191B]/85 text-lg shadow-lg backdrop-blur-md"
        >
          {recentReaction}
        </span>
      )}

      {hasActiveVideo && isTrackReference(trackRef) ? (
        <TrackRefContext.Provider value={trackRef}>
          <VideoTrack
            trackRef={trackRef}
            className={`h-full w-full object-cover ${
              isLocal && trackRef.source === Track.Source.Camera ? "-scale-x-100" : ""
            }`}
          />
        </TrackRefContext.Provider>
      ) : (
        <div className="flex h-full w-full items-center justify-center bg-[#323336]">
          {avatarUrl ? (
            <img
              src={avatarUrl}
              alt={participantName}
              className={`rounded-full object-cover shadow-xl ring-1 ring-white/10 ${
                compact ? "h-14 w-14" : "h-32 w-32 sm:h-44 sm:w-44"
              }`}
            />
          ) : (
            <div
              className={`flex items-center justify-center rounded-full bg-gradient-to-br font-semibold text-white shadow-xl ring-1 ring-white/10 select-none ${getAvatarGradient(
                participant.identity || participantName,
              )} ${
                compact ? "h-14 w-14 text-lg" : "h-32 w-32 text-4xl sm:h-44 sm:w-44 sm:text-5xl"
              }`}
            >
              {getInitials(participantName)}
            </div>
          )}
        </div>
      )}

      {/* Bottom-left participant pill badge matching reference */}
      <div
        title={participantName}
        className={`pointer-events-none absolute z-10 inline-flex items-center gap-2 rounded-lg bg-[#18191B]/72 text-white backdrop-blur-md ${
          compact ? "bottom-2 left-2 px-2 py-0.5 text-[11px]" : "bottom-3.5 left-3.5 px-2.5 py-1.5 text-xs"
        }`}
      >
        {isMicEnabled ? (
          <Mic
            className={`h-3.5 w-3.5 shrink-0 ${
              isSpeaking ? "text-emerald-400" : "text-zinc-200"
            }`}
          />
        ) : (
          <MicOff className="h-3.5 w-3.5 shrink-0 text-zinc-200" />
        )}
        <span className="h-3 w-px bg-white/20" aria-hidden="true" />
        <span className="max-w-[160px] truncate font-medium leading-none">{displayLabel}</span>
      </div>

      <ClownMaskOverlay
        active={isClownTarget}
        containerRef={tileRef}
        targetIdentity={participant.identity}
        targetName={participantName}
      />
    </div>
  );
}

interface MeetingWorkspaceProps {
  session: JoinMeetingResponse;
  userToken: string | null;
  isEmployee: boolean;
  isHost: boolean;
  currentUserId?: string;
  directCallId?: string | null;
  directCallRinging?: boolean;
  mediaConfig: PreJoinMediaConfig;
  onChangeMediaConfig: (next: PreJoinMediaConfig) => void;
  onLeave: () => void;
  leaveHandlerRef: MutableRefObject<(() => Promise<void>) | null>;
  callDurationSec: number;
  toasts: CallToastItem[];
  pushToast: PushToastFn;
  actionError: string | null;
  onActionError: (message: string | null) => void;
  copied: boolean;
  onCopyInviteLink: () => void;
  recordingActive: boolean;
  recordingMode: RecordingMode | null;
  recordingBusy: boolean;
  onStartRecording: (mode: RecordingMode) => void;
  onStopRecording: () => void;
  onRecordingStateChange: (active: boolean, mode?: RecordingMode | null) => void;
  activeAgent: JoinMeetingResponse["meeting"]["activeAgentSession"];
  agentBusy: boolean;
  onToggleAiAgent: () => void;
  onActiveAgentChange: (next: JoinMeetingResponse["meeting"]["activeAgentSession"]) => void;
  lobbyEnabled: boolean;
  lobbyBusy: boolean;
  lobbyRequests: LobbyRequestDTO[];
  resolvingLobbyId: string | null;
  onToggleLobby: () => void;
  onAdmitGuest: (requestId: string) => void;
  onRejectGuest: (requestId: string) => void;
}

const CONTROL_DATA_TOPIC = "lsm.room.control";
const MINI_METER_INDICES = [1, 4, 7, 10] as const;

function MeetingWorkspace({
  session,
  userToken,
  isEmployee,
  isHost,
  currentUserId,
  directCallId,
  directCallRinging,
  mediaConfig,
  onChangeMediaConfig,
  onLeave,
  leaveHandlerRef,
  callDurationSec,
  toasts,
  pushToast,
  actionError,
  onActionError,
  copied,
  onCopyInviteLink,
  recordingActive,
  recordingMode,
  recordingBusy,
  onStartRecording,
  onStopRecording,
  onRecordingStateChange,
  activeAgent,
  agentBusy,
  onToggleAiAgent,
  onActiveAgentChange,
  lobbyEnabled,
  lobbyBusy,
  lobbyRequests,
  resolvingLobbyId,
  onToggleLobby,
  onAdmitGuest,
  onRejectGuest,
}: MeetingWorkspaceProps) {
  const [recordingMenuOpen, setRecordingMenuOpen] = useState(false);
  const recordingMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!recordingMenuOpen) return;
    const handlePointerDown = (ev: MouseEvent) => {
      if (recordingMenuRef.current && !recordingMenuRef.current.contains(ev.target as Node)) {
        setRecordingMenuOpen(false);
      }
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setRecordingMenuOpen(false);
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [recordingMenuOpen]);

  useEffect(() => {
    if (recordingActive) {
      setRecordingMenuOpen(false);
    }
  }, [recordingActive]);

  const room = useRoomContext();
  const connectionState = useConnectionState();
  const participants = useParticipants();
  const {
    localParticipant,
    isMicrophoneEnabled,
    isCameraEnabled,
    isScreenShareEnabled,
    cameraTrack,
    microphoneTrack,
  } = useLocalParticipant();

  const { mergedProps: startAudioProps, canPlayAudio } = useStartAudio({
    room,
    props: {},
  });

  const [busyControl, setBusyControl] = useState<
    "mic" | "cam" | "screen" | "reconnect" | "mute_all" | null
  >(null);
  const [page, setPage] = useState(0);
  const [viewMode, setViewMode] = useState<"grid" | "speaker">("grid");
  const [rightPanel, setRightPanel] = useState<RightPanel>(null);
  const [openPopover, setOpenPopover] = useState<OpenPopover>(null);
  const [mediaModalOpen, setMediaModalOpen] = useState(false);
  const [handRaised, setHandRaised] = useState(false);
  const [raisedHands, setRaisedHands] = useState<Set<string>>(() => new Set());
  const [effectBusy, setEffectBusy] = useState(false);
  const [effectWarning, setEffectWarning] = useState<string | null>(null);

  // Floating reactions, tile corner pop badges, and 5+ clown mask easter egg
  const [floatingReactions, setFloatingReactions] = useState<FloatingReactionItem[]>([]);
  const [recentReactions, setRecentReactions] = useState<Record<string, string>>({});
  const [clownTarget, setClownTarget] = useState<{ identity: string; name: string } | null>(null);

  const initialAppliedRef = useRef(false);
  const effectSeqRef = useRef(0);
  const leavingRef = useRef(false);
  const bgManager = useBackgroundEffectManager();

  const participantsRef = useRef(participants);
  const clownVotesRef = useRef<Map<string, number>>(new Map());
  const seenReactionIdsRef = useRef<Set<string>>(new Set());
  const clownClearTimerRef = useRef<number | null>(null);
  const reactionTimersRef = useRef<Set<number>>(new Set());
  const tileReactionTimersRef = useRef<Map<string, number>>(new Map());
  const bottomBarRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    participantsRef.current = participants;
  }, [participants]);

  // Close active popover on outside click or Escape
  useEffect(() => {
    if (!openPopover) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (bottomBarRef.current && !bottomBarRef.current.contains(e.target as Node)) {
        setOpenPopover(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpenPopover(null);
      }
    };
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [openPopover]);

  // Cleanup all reaction and clown timers on unmount
  useEffect(() => {
    return () => {
      if (clownClearTimerRef.current !== null) {
        window.clearTimeout(clownClearTimerRef.current);
      }
      for (const id of reactionTimersRef.current) {
        window.clearTimeout(id);
      }
      reactionTimersRef.current.clear();
      for (const id of tileReactionTimersRef.current.values()) {
        window.clearTimeout(id);
      }
      tileReactionTimersRef.current.clear();
    };
  }, []);

  const micStreamTrack = microphoneTrack?.track?.mediaStreamTrack ?? null;
  const micLevel = useAudioLevel(micStreamTrack, isMicrophoneEnabled);

  // Применяем настройки Pre-Join один раз ПОСЛЕ успешного WebRTC-подключения
  useEffect(() => {
    if (connectionState !== ConnectionState.Connected || initialAppliedRef.current) return;
    initialAppliedRef.current = true;

    if (mediaConfig.audioOutputDeviceId) {
      void room.switchActiveDevice("audiooutput", mediaConfig.audioOutputDeviceId).catch(() => {});
    }
    if (mediaConfig.audioEnabled) {
      void localParticipant
        .setMicrophoneEnabled(
          true,
          mediaConfig.audioInputDeviceId
            ? { deviceId: mediaConfig.audioInputDeviceId }
            : undefined,
        )
        .catch((err) => {
          onActionError(formatMediaError("mic", err));
        });
    }
    if (mediaConfig.videoEnabled) {
      void localParticipant
        .setCameraEnabled(
          true,
          mediaConfig.videoInputDeviceId
            ? { deviceId: mediaConfig.videoInputDeviceId }
            : undefined,
        )
        .catch((err) => {
          onActionError(formatMediaError("camera", err));
        });
    }
  }, [connectionState, localParticipant, mediaConfig, onActionError, room]);

  // Реактивное применение размытия / виртуального фона к локальному видеотреку
  const localCamVideoTrack =
    isCameraEnabled && cameraTrack?.track
      ? (cameraTrack.track as LocalVideoTrack)
      : undefined;

  useEffect(() => {
    if (!localCamVideoTrack || !isCameraEnabled) {
      setEffectBusy(false);
      void bgManager.dispose();
      return;
    }

    const seq = ++effectSeqRef.current;
    let cancelled = false;

    const applyEffect = async () => {
      if (mediaConfig.backgroundEffect.mode !== "none") {
        setEffectBusy(true);
      }
      const res = await bgManager.apply(localCamVideoTrack, mediaConfig.backgroundEffect);
      if (cancelled || seq !== effectSeqRef.current) return;
      setEffectWarning(res.warning);
      if (res.warning) {
        onActionError(res.warning);
      }
      setEffectBusy(false);
    };

    void applyEffect();
    return () => {
      cancelled = true;
    };
  }, [localCamVideoTrack, isCameraEnabled, mediaConfig.backgroundEffect, bgManager, onActionError]);

  useEffect(() => {
    return () => {
      void bgManager.dispose();
    };
  }, [bgManager]);

  const processReaction = useCallback(
    (params: { id: string; emoji: string; senderIdentity: string; senderName: string }) => {
      const { id, emoji, senderIdentity, senderName } = params;
      if (!id || !emoji || seenReactionIdsRef.current.has(id)) return;
      seenReactionIdsRef.current.add(id);
      if (seenReactionIdsRef.current.size > 400) {
        const oldest = seenReactionIdsRef.current.values().next().value;
        if (oldest) seenReactionIdsRef.current.delete(oldest);
      }

      const now = Date.now();
      const item: FloatingReactionItem = {
        id,
        emoji,
        senderName,
        leftPercent: 16 + Math.random() * 68,
        swayPx: Math.round((Math.random() - 0.5) * 56),
        createdAt: now,
      };

      setFloatingReactions((prev) => [...prev.slice(-24), item]);
      const floatTimer = window.setTimeout(() => {
        reactionTimersRef.current.delete(floatTimer);
        setFloatingReactions((prev) => prev.filter((r) => r.id !== id));
      }, 3400);
      reactionTimersRef.current.add(floatTimer);

      setRecentReactions((prev) => ({ ...prev, [senderIdentity]: emoji }));
      const prevTileTimer = tileReactionTimersRef.current.get(senderIdentity);
      if (prevTileTimer !== undefined) {
        window.clearTimeout(prevTileTimer);
      }
      const tileTimer = window.setTimeout(() => {
        tileReactionTimersRef.current.delete(senderIdentity);
        setRecentReactions((prev) => {
          if (!(senderIdentity in prev)) return prev;
          const copy = { ...prev };
          delete copy[senderIdentity];
          return copy;
        });
      }, 3200);
      tileReactionTimersRef.current.set(senderIdentity, tileTimer);

      if (emoji === CLOWN_EMOJI) {
        clownVotesRef.current.set(senderIdentity, now);
        const identities = participantsRef.current.map((p) => p.identity);
        if (localParticipant.identity && !identities.includes(localParticipant.identity)) {
          identities.push(localParticipant.identity);
        }
        const res = evaluateClownEasterEgg({
          participantIdentities: identities,
          clownVotes: clownVotesRef.current,
          now,
        });
        if (res.triggered) {
          const victim = participantsRef.current.find((p) => p.identity === res.targetIdentity);
          const victimName = victim?.name || victim?.identity || "Участник";
          clownVotesRef.current.clear();
          setClownTarget({ identity: res.targetIdentity, name: victimName });
          if (clownClearTimerRef.current !== null) {
            window.clearTimeout(clownClearTimerRef.current);
          }
          clownClearTimerRef.current = window.setTimeout(() => {
            clownClearTimerRef.current = null;
            setClownTarget(null);
          }, CLOWN_MASK_DURATION_MS);
          pushToast(
            {
              message: `4 коллеги выбрали клоуна — маска на ${victimName}!`,
              tone: "clown",
              icon: "clown",
            },
            6500,
          );
        }
      }
    },
    [localParticipant.identity, pushToast],
  );

  const sendReaction = useCallback(
    (emoji: string) => {
      const id = `${localParticipant.identity}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const senderName = session.participant.displayName;
      processReaction({
        id,
        emoji,
        senderIdentity: localParticipant.identity,
        senderName,
      });
      const encoded = new TextEncoder().encode(
        JSON.stringify({
          type: "reaction",
          id,
          emoji,
          senderName,
        }),
      );
      void localParticipant
        .publishData(encoded, { reliable: true, topic: CONTROL_DATA_TOPIC })
        .catch(() => {});
    },
    [localParticipant, processReaction, session.participant.displayName],
  );

  // DataChannel события (поднятая рука + реакции) и события комнаты (тосты)
  useEffect(() => {
    const handleDataReceived = (
      payload: Uint8Array,
      participant?: RemoteParticipant,
      _kind?: unknown,
      topic?: string,
    ) => {
      if (topic !== CONTROL_DATA_TOPIC || !participant) return;
      try {
        const parsed = JSON.parse(new TextDecoder().decode(payload)) as {
          type?: string;
          raised?: boolean;
          id?: string;
          emoji?: string;
          senderName?: string;
        };
        if (parsed.type === "hand" && typeof parsed.raised === "boolean") {
          setRaisedHands((prev) => {
            const next = new Set(prev);
            if (parsed.raised) next.add(participant.identity);
            else next.delete(participant.identity);
            return next;
          });
          if (parsed.raised) {
            const name = participant.name || participant.identity;
            pushToast({ message: `${name} поднял(а) руку`, tone: "warning", icon: "hand" });
          }
        } else if (
          parsed.type === "reaction" &&
          typeof parsed.emoji === "string" &&
          typeof parsed.id === "string"
        ) {
          processReaction({
            id: parsed.id,
            emoji: parsed.emoji,
            senderIdentity: participant.identity,
            senderName: parsed.senderName || participant.name || participant.identity,
          });
        }
      } catch {
        // Ignore malformed payloads
      }
    };

    const handleParticipantConnected = (participant: RemoteParticipant) => {
      const name = participant.name || participant.identity;
      pushToast({ message: `${name} присоединился(лась) к звонку`, tone: "success", icon: "join" });
    };

    const handleParticipantDisconnected = (participant: RemoteParticipant) => {
      const name = participant.name || participant.identity;
      setRaisedHands((prev) => {
        if (!prev.has(participant.identity)) return prev;
        const next = new Set(prev);
        next.delete(participant.identity);
        return next;
      });
      clownVotesRef.current.delete(participant.identity);
      setClownTarget((prev) => (prev?.identity === participant.identity ? null : prev));
      pushToast({ message: `${name} покинул(а) звонок`, tone: "info", icon: "leave" });
    };

    const handleTrackPublished = (
      publication: RemoteTrackPublication,
      participant: RemoteParticipant,
    ) => {
      if (publication.source === Track.Source.ScreenShare) {
        const name = participant.name || participant.identity;
        pushToast({ message: `${name} начал(а) показ экрана`, tone: "info", icon: "screen" });
      }
    };

    room.on(RoomEvent.DataReceived, handleDataReceived);
    room.on(RoomEvent.ParticipantConnected, handleParticipantConnected);
    room.on(RoomEvent.ParticipantDisconnected, handleParticipantDisconnected);
    room.on(RoomEvent.TrackPublished, handleTrackPublished);
    return () => {
      room.off(RoomEvent.DataReceived, handleDataReceived);
      room.off(RoomEvent.ParticipantConnected, handleParticipantConnected);
      room.off(RoomEvent.ParticipantDisconnected, handleParticipantDisconnected);
      room.off(RoomEvent.TrackPublished, handleTrackPublished);
    };
  }, [room, processReaction, pushToast]);

  const tracks = useTracks(
    [
      { source: Track.Source.Camera, withPlaceholder: true },
      { source: Track.Source.ScreenShare, withPlaceholder: false },
    ],
    { onlySubscribed: false },
  );

  const screenTracks = useMemo(
    () =>
      tracks.filter(
        (t): t is Extract<TrackReferenceOrPlaceholder, { publication: NonNullable<unknown> }> =>
          isTrackReference(t) && t.source === Track.Source.ScreenShare,
      ),
    [tracks],
  );

  const cameraTracks = useMemo(
    () => tracks.filter((t) => t.source === Track.Source.Camera),
    [tracks],
  );

  const activeScreenTrack = screenTracks[0] ?? null;

  const PAGE_SIZE = 12;
  const totalPages = Math.max(1, Math.ceil(cameraTracks.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const visibleCameraTracks = cameraTracks.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const speakerParticipant = useMemo(
    () => participants.find((p) => p.isSpeaking) ?? participants[0] ?? null,
    [participants],
  );
  const speakerTrack = useMemo(
    () =>
      cameraTracks.find((t) => t.participant.identity === speakerParticipant?.identity) ??
      cameraTracks[0] ??
      null,
    [cameraTracks, speakerParticipant],
  );
  const otherCameraTracks = useMemo(
    () => (speakerTrack ? cameraTracks.filter((t) => t !== speakerTrack) : []),
    [cameraTracks, speakerTrack],
  );

  const handleModalConfigChange = useCallback(
    (next: PreJoinMediaConfig) => {
      if (next.audioInputDeviceId !== mediaConfig.audioInputDeviceId) {
        void room
          .switchActiveDevice("audioinput", next.audioInputDeviceId || "default")
          .catch((err) => onActionError(formatMediaError("mic", err)));
      }
      if (next.videoInputDeviceId !== mediaConfig.videoInputDeviceId) {
        if (next.videoInputDeviceId) {
          void room
            .switchActiveDevice("videoinput", next.videoInputDeviceId)
            .catch((err) => onActionError(formatMediaError("camera", err)));
        } else if (isCameraEnabled) {
          void localParticipant
            .setCameraEnabled(false)
            .then(() => localParticipant.setCameraEnabled(true))
            .catch((err) => onActionError(formatMediaError("camera", err)));
        }
      }
      if (next.audioOutputDeviceId !== mediaConfig.audioOutputDeviceId) {
        void room
          .switchActiveDevice("audiooutput", next.audioOutputDeviceId || "default")
          .catch(() => {});
      }
      setEffectWarning(null);
      onChangeMediaConfig(next);
    },
    [isCameraEnabled, localParticipant, mediaConfig, onChangeMediaConfig, onActionError, room],
  );

  const toggleMic = useCallback(async () => {
    if (busyControl) return;
    setBusyControl("mic");
    onActionError(null);
    try {
      const nextEnabled = !isMicrophoneEnabled;
      await localParticipant.setMicrophoneEnabled(
        nextEnabled,
        nextEnabled && mediaConfig.audioInputDeviceId
          ? { deviceId: mediaConfig.audioInputDeviceId }
          : undefined,
      );
    } catch (err) {
      onActionError(formatMediaError("mic", err));
    } finally {
      setBusyControl(null);
    }
  }, [
    busyControl,
    isMicrophoneEnabled,
    localParticipant,
    mediaConfig.audioInputDeviceId,
    onActionError,
  ]);

  const toggleCamera = useCallback(async () => {
    if (busyControl) return;
    setBusyControl("cam");
    onActionError(null);
    try {
      const nextEnabled = !isCameraEnabled;
      await localParticipant.setCameraEnabled(
        nextEnabled,
        nextEnabled && mediaConfig.videoInputDeviceId
          ? { deviceId: mediaConfig.videoInputDeviceId }
          : undefined,
      );
    } catch (err) {
      onActionError(formatMediaError("camera", err));
    } finally {
      setBusyControl(null);
    }
  }, [
    busyControl,
    isCameraEnabled,
    localParticipant,
    mediaConfig.videoInputDeviceId,
    onActionError,
  ]);

  const toggleScreenShare = useCallback(async () => {
    if (busyControl) return;
    setBusyControl("screen");
    onActionError(null);
    try {
      if (isScreenShareEnabled) {
        await localParticipant.setScreenShareEnabled(false);
      } else {
        try {
          await localParticipant.setScreenShareEnabled(true, {
            audio: true,
            contentHint: "detail",
          });
        } catch (err) {
          if (err instanceof Error && err.name === "NotAllowedError") {
            throw err;
          }
          await localParticipant.setScreenShareEnabled(true, {
            audio: false,
            contentHint: "detail",
          });
        }
      }
    } catch (err) {
      onActionError(formatMediaError("screen", err));
    } finally {
      setBusyControl(null);
    }
  }, [busyControl, isScreenShareEnabled, localParticipant, onActionError]);

  const toggleRaiseHand = useCallback(() => {
    const next = !handRaised;
    setHandRaised(next);
    setRaisedHands((prev) => {
      const copy = new Set(prev);
      if (next) copy.add(localParticipant.identity);
      else copy.delete(localParticipant.identity);
      return copy;
    });
    const encoded = new TextEncoder().encode(JSON.stringify({ type: "hand", raised: next }));
    void localParticipant
      .publishData(encoded, { reliable: true, topic: CONTROL_DATA_TOPIC })
      .catch(() => {});
  }, [handRaised, localParticipant]);

  const handleMuteAll = useCallback(async () => {
    if (!userToken || !isHost || busyControl) return;
    setBusyControl("mute_all");
    onActionError(null);
    try {
      await api.moderateMeeting(userToken, session.meeting.id, { action: "mute_all" });
      pushToast({ message: "Микрофоны участников выключены", tone: "info", icon: "mute" });
    } catch (err) {
      onActionError(err instanceof Error ? err.message : "Не удалось выключить звук участникам");
    } finally {
      setBusyControl(null);
    }
  }, [busyControl, isHost, onActionError, pushToast, session.meeting.id, userToken]);

  const handleReconnect = useCallback(async () => {
    setBusyControl("reconnect");
    onActionError(null);
    try {
      await room.connect(session.livekit.url, session.livekit.token);
    } catch (err) {
      onActionError(
        `Не удалось переподключиться к ВКС: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusyControl(null);
    }
  }, [onActionError, room, session.livekit.token, session.livekit.url]);

  const handleLeaveClick = useCallback(async () => {
    if (leavingRef.current) return;
    leavingRef.current = true;
    try {
      await bgManager.dispose();
    } catch {
      // ignore
    }
    try {
      await room.disconnect();
    } catch {
      // ignore
    }
    if (directCallId && userToken) {
      await api.endCall(userToken, directCallId).catch(() => {});
    }
    onLeave();
  }, [bgManager, directCallId, onLeave, room, userToken]);

  useEffect(() => {
    leaveHandlerRef.current = handleLeaveClick;
    return () => {
      if (leaveHandlerRef.current === handleLeaveClick) {
        leaveHandlerRef.current = null;
      }
    };
  }, [handleLeaveClick, leaveHandlerRef]);

  const gridColsClass =
    visibleCameraTracks.length <= 1
      ? "grid-cols-1"
      : visibleCameraTracks.length === 2
        ? "grid-cols-1 md:grid-cols-2"
        : visibleCameraTracks.length <= 4
          ? "grid-cols-2"
          : visibleCameraTracks.length <= 6
            ? "grid-cols-2 lg:grid-cols-3"
            : "grid-cols-2 lg:grid-cols-3 xl:grid-cols-4";

  const isLocalSpeaking = isMicrophoneEnabled && micLevel.level > 0.08;
  const aiActive = Boolean(activeAgent && activeAgent.status !== "disconnected");
  const togglePopover = (target: Exclude<OpenPopover, null>) =>
    setOpenPopover((prev) => (prev === target ? null : target));

  return (
    <div className="flex h-[100dvh] pt-safe pb-safe flex-col bg-[#18191B] text-zinc-100 select-none">
      {/* Аудио всех удаленных участников + звук расшаренного экрана */}
      <RoomAudioRenderer />

      {/* Верхняя панель (minimalist header matching reference) */}
      <header className="flex h-14 shrink-0 items-center justify-between gap-3 bg-[#18191B] px-5">
        {/* Левая часть: иконка встречи + название + статусные бейджи */}
        <div className="flex min-w-0 items-center gap-2.5">
          <Briefcase className="h-4 w-4 shrink-0 text-[#5B9BF8] fill-[#5B9BF8]/25" />
          <h1 className="truncate text-[15px] font-semibold tracking-tight text-white">
            {session.meeting.title}
          </h1>

          {/* Статус WebRTC-соединения */}
          {connectionState === ConnectionState.Connected ? (
            <span
              data-testid="rtc-status"
              title="Подключено"
              className="inline-flex items-center gap-1 text-emerald-400"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400/90" />
              <span className="sr-only">Подключено</span>
            </span>
          ) : connectionState === ConnectionState.Disconnected ? (
            <span
              data-testid="rtc-status"
              className="inline-flex items-center gap-1.5 rounded-full bg-rose-500/15 px-2.5 py-0.5 text-xs font-medium text-rose-300"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />
              Отключено
            </span>
          ) : (
            <span
              data-testid="rtc-status"
              className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-medium text-amber-300"
            >
              <RefreshCw className="h-3 w-3 animate-spin" />
              {connectionState === ConnectionState.Reconnecting
                ? "Переподключение..."
                : "Подключение..."}
            </span>
          )}

          {directCallRinging && participants.length < 2 && (
            <span
              data-testid="direct-call-ringing-badge"
              className="inline-flex items-center gap-1.5 rounded-full bg-sky-500/15 px-2.5 py-0.5 text-xs font-medium text-sky-300 animate-pulse"
            >
              <Phone className="h-3 w-3" />
              Вызов собеседника...
            </span>
          )}

          {recordingActive && (
            <span
              data-testid="recording-active-badge"
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-rose-500/20 px-2.5 py-0.5 text-[11px] font-semibold text-rose-300"
            >
              <Circle className="h-2 w-2 fill-rose-500 text-rose-500 animate-pulse" />
              {recordingMode === "audio_only" ? "REC • Аудио" : "REC • Видео"}
            </span>
          )}

          {aiActive && activeAgent && (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-violet-500/20 px-2.5 py-0.5 text-[11px] font-medium text-violet-200">
              <Bot className="h-3.5 w-3.5 text-violet-300" />
              <span className="hidden sm:inline">{activeAgent.displayName}</span>
            </span>
          )}

          {!canPlayAudio && connectionState === ConnectionState.Connected && (
            <button
              {...startAudioProps}
              className="inline-flex items-center gap-1.5 rounded-full bg-amber-500 px-3 py-1 text-xs font-semibold text-zinc-950 hover:bg-amber-400 transition cursor-pointer"
            >
              <Volume2 className="h-3.5 w-3.5" />
              Включить звук
            </button>
          )}

          {connectionState === ConnectionState.Disconnected && (
            <button
              type="button"
              onClick={handleReconnect}
              disabled={busyControl === "reconnect"}
              className="inline-flex items-center gap-1.5 rounded-full bg-sky-600 px-3 py-1 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50 transition cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Переподключиться
            </button>
          )}
        </div>

        {/* Правая часть: таймер | участники + чат | запись + ссылка | настройки */}
        <div className="flex shrink-0 items-center gap-1 text-zinc-200">
          {/* Таймер */}
          <div
            className="inline-flex items-center gap-1.5 px-2 text-[13px] font-medium tabular-nums text-zinc-200"
            title="Длительность звонка"
          >
            <span>{formatCallDuration(callDurationSec)}</span>
            <Timer className="h-4 w-4 text-zinc-400" />
          </div>

          <span className="mx-1.5 h-4 w-px bg-white/12" aria-hidden="true" />

          {/* Участники */}
          <button
            type="button"
            data-testid="participant-count"
            onClick={() =>
              setRightPanel((prev) => (prev === "participants" ? null : "participants"))
            }
            title="Участники"
            className={`relative inline-flex h-9 items-center gap-1.5 rounded-lg px-2 text-[13px] font-medium transition cursor-pointer ${
              rightPanel === "participants"
                ? "bg-white/14 text-white"
                : "text-zinc-200 hover:bg-white/[0.08]"
            }`}
          >
            <Users className="h-[18px] w-[18px]" />
            <span className="sr-only">Участников: </span>
            <span className="tabular-nums">{participants.length}</span>
            {isHost && lobbyRequests.length > 0 && (
              <span className="absolute right-1 top-1 h-2 w-2 rounded-full bg-amber-400" />
            )}
          </button>

          {/* Чат */}
          <button
            type="button"
            data-testid="toggle-chat-btn"
            onClick={() => setRightPanel((prev) => (prev === "chat" ? null : "chat"))}
            title="Чат"
            aria-label="Чат"
            className={`inline-flex h-9 w-9 items-center justify-center rounded-lg transition cursor-pointer ${
              rightPanel === "chat"
                ? "bg-white/14 text-white"
                : "text-zinc-200 hover:bg-white/[0.08]"
            }`}
          >
            <MessageCircle className="h-[18px] w-[18px]" />
          </button>

          <span className="mx-1.5 h-4 w-px bg-white/12" aria-hidden="true" />

          {/* Запись */}
          {isHost && (
            <div ref={recordingMenuRef} className="relative">
              <button
                type="button"
                data-testid="toggle-recording-btn"
                onClick={() => {
                  if (recordingActive) {
                    onStopRecording();
                  } else {
                    setRecordingMenuOpen((prev) => !prev);
                  }
                }}
                disabled={recordingBusy}
                title={recordingActive ? "Остановить запись" : "Начать серверную запись"}
                aria-label={recordingActive ? "Остановить запись" : "Начать запись"}
                aria-expanded={!recordingActive && recordingMenuOpen}
                className={`inline-flex h-9 w-9 items-center justify-center rounded-lg transition cursor-pointer disabled:opacity-40 ${
                  recordingActive
                    ? "bg-rose-500/20 text-rose-400 hover:bg-rose-500/30"
                    : recordingMenuOpen
                      ? "bg-white/14 text-white"
                      : "text-zinc-200 hover:bg-white/[0.08]"
                }`}
              >
                <CircleDot
                  className={`h-[18px] w-[18px] ${recordingActive ? "animate-pulse" : ""}`}
                />
              </button>

              {!recordingActive && recordingMenuOpen && (
                <div
                  data-testid="recording-mode-menu"
                  className="absolute right-0 top-11 z-40 w-64 rounded-xl border border-white/12 bg-[#1e2229]/95 p-2 shadow-2xl backdrop-blur-xl"
                >
                  <div className="px-2 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    Серверная запись встречи
                  </div>
                  <div className="space-y-1">
                    <button
                      type="button"
                      data-testid="start-recording-audio-video-btn"
                      disabled={recordingBusy}
                      onClick={() => {
                        setRecordingMenuOpen(false);
                        onStartRecording("audio_video");
                      }}
                      className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-white/[0.08] cursor-pointer disabled:opacity-50"
                    >
                      <Video className="mt-0.5 h-4 w-4 shrink-0 text-sky-400" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-100">
                          <span>Видео + звук</span>
                          {(session.meeting.recordingMode ?? "audio_video") === "audio_video" && (
                            <span className="rounded bg-sky-500/20 px-1.5 py-0.5 text-[10px] text-sky-300">
                              по умолч.
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-zinc-400">
                          MP4 • камеры, показ экрана и аудио
                        </div>
                      </div>
                    </button>
                    <button
                      type="button"
                      data-testid="start-recording-audio-only-btn"
                      disabled={recordingBusy}
                      onClick={() => {
                        setRecordingMenuOpen(false);
                        onStartRecording("audio_only");
                      }}
                      className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-white/[0.08] cursor-pointer disabled:opacity-50"
                    >
                      <Mic className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-100">
                          <span>Только звук</span>
                          {session.meeting.recordingMode === "audio_only" && (
                            <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] text-emerald-300">
                              по умолч.
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-zinc-400">
                          MP3 • только аудиодорожка на сервере
                        </div>
                      </div>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Копировать ссылку */}
          <button
            type="button"
            data-testid="copy-invite-link-btn"
            onClick={onCopyInviteLink}
            title={copied ? "Ссылка скопирована" : "Скопировать ссылку"}
            aria-label={copied ? "Ссылка скопирована" : "Скопировать ссылку"}
            className={`inline-flex h-9 w-9 items-center justify-center rounded-lg transition cursor-pointer ${
              copied
                ? "bg-emerald-500/20 text-emerald-400"
                : "text-zinc-200 hover:bg-white/[0.08]"
            }`}
          >
            {copied ? <Check className="h-[18px] w-[18px]" /> : <Link2 className="h-[18px] w-[18px]" />}
          </button>

          <span className="mx-1.5 h-4 w-px bg-white/12" aria-hidden="true" />

          {/* Настройки */}
          <button
            type="button"
            data-testid="open-media-settings"
            onClick={() => {
              setOpenPopover(null);
              setMediaModalOpen(true);
            }}
            title="Настройки"
            aria-label="Настройки"
            className={`relative inline-flex h-9 w-9 items-center justify-center rounded-lg transition cursor-pointer ${
              mediaModalOpen
                ? "bg-white/14 text-white"
                : "text-zinc-200 hover:bg-white/[0.08]"
            }`}
          >
            <Settings className="h-[18px] w-[18px]" />
            {mediaConfig.backgroundEffect.mode !== "none" && (
              <span
                aria-hidden="true"
                className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-sky-400"
              />
            )}
          </button>
        </div>
      </header>

      {/* Баннер комнаты ожидания (лобби) для организатора */}
      {isHost && !directCallId && lobbyRequests.length > 0 && (
        <div
          data-testid="lobby-banner"
          className="mx-5 mb-2 flex flex-col gap-2 rounded-xl border border-amber-500/30 bg-amber-950/50 px-4 py-2.5 text-xs text-amber-100 shrink-0"
        >
          {lobbyRequests.map((req) => (
            <div key={req.id} className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-2">
                <Shield className="h-4 w-4 shrink-0 text-amber-400" />
                <span>
                  Гость <strong className="text-white">{req.displayName}</strong> ожидает допуска
                  во встречу
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="lobby-admit-btn"
                  disabled={resolvingLobbyId === req.id}
                  onClick={() => onAdmitGuest(req.id)}
                  className="inline-flex items-center gap-1 rounded-full bg-emerald-600 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50 transition cursor-pointer"
                >
                  <Check className="h-3.5 w-3.5" />
                  Допустить
                </button>
                <button
                  type="button"
                  data-testid="lobby-reject-btn"
                  disabled={resolvingLobbyId === req.id}
                  onClick={() => onRejectGuest(req.id)}
                  className="inline-flex items-center gap-1 rounded-full border border-red-500/40 bg-red-950/60 px-3 py-1 text-xs font-medium text-red-200 hover:bg-red-900/60 disabled:opacity-50 transition cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                  Отклонить
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Ошибка действия / медиаустройств */}
      {actionError && (
        <div
          role="alert"
          className="mx-5 mb-2 flex items-center justify-between gap-2 rounded-xl border border-rose-500/30 bg-rose-950/80 px-4 py-2 text-xs text-rose-200 shrink-0"
        >
          <span className="inline-flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
            {actionError}
          </span>
          <button
            type="button"
            onClick={() => onActionError(null)}
            className="text-rose-300 hover:text-white underline cursor-pointer"
          >
            Скрыть
          </button>
        </div>
      )}

      {/* Центральная область: видеосцена + опциональная правая панель (Чат / Участники) */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
        {/* Видеосцена */}
        <div className="relative flex flex-1 min-w-0 flex-col px-5 py-2 gap-3 overflow-hidden">
          <CallToastStack toasts={toasts} />
          <CallReactionsLayer reactions={floatingReactions} />

          {activeScreenTrack ? (
            <div className="flex flex-1 min-h-0 flex-col gap-3">
              <div
                className="relative flex flex-1 min-h-0 items-center justify-center overflow-hidden rounded-2xl bg-[#111214] ring-1 ring-white/10"
                data-testid="screen-share-stage"
              >
                <TrackRefContext.Provider value={activeScreenTrack}>
                  <VideoTrack
                    trackRef={activeScreenTrack}
                    className="h-full w-full object-contain"
                  />
                </TrackRefContext.Provider>
                <div className="absolute left-3.5 top-3.5 inline-flex items-center gap-1.5 rounded-lg bg-[#18191B]/80 px-3 py-1.5 text-xs font-medium text-sky-200 backdrop-blur-md">
                  <Monitor className="h-3.5 w-3.5 text-sky-400" />
                  Экран:{" "}
                  {activeScreenTrack.participant.name || activeScreenTrack.participant.identity}
                </div>
              </div>

              <div className="lsm-scroll flex h-32 shrink-0 gap-2.5 overflow-x-auto pb-1">
                {cameraTracks.map((trackRef) => (
                  <CallParticipantTile
                    key={`${trackRef.participant.identity}-${trackRef.source}`}
                    trackRef={trackRef}
                    isHandRaised={raisedHands.has(trackRef.participant.identity)}
                    recentReaction={recentReactions[trackRef.participant.identity]}
                    isClownTarget={clownTarget?.identity === trackRef.participant.identity}
                    compact
                    className="h-full w-48 shrink-0"
                  />
                ))}
              </div>
            </div>
          ) : viewMode === "speaker" && speakerTrack ? (
            <div className="flex flex-1 min-h-0 flex-col gap-3" data-testid="speaker-stage">
              <CallParticipantTile
                trackRef={speakerTrack}
                isHandRaised={raisedHands.has(speakerTrack.participant.identity)}
                recentReaction={recentReactions[speakerTrack.participant.identity]}
                isClownTarget={clownTarget?.identity === speakerTrack.participant.identity}
                className="flex-1 min-h-0"
              />

              {otherCameraTracks.length > 0 && (
                <div className="lsm-scroll flex h-32 shrink-0 gap-2.5 overflow-x-auto pb-1">
                  {otherCameraTracks.map((trackRef) => (
                    <CallParticipantTile
                      key={`${trackRef.participant.identity}-${trackRef.source}`}
                      trackRef={trackRef}
                      isHandRaised={raisedHands.has(trackRef.participant.identity)}
                      recentReaction={recentReactions[trackRef.participant.identity]}
                      isClownTarget={clownTarget?.identity === trackRef.participant.identity}
                      compact
                      className="h-full w-48 shrink-0"
                    />
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className={`grid flex-1 min-h-0 w-full gap-3 ${gridColsClass}`}>
              {visibleCameraTracks.map((trackRef) => (
                <CallParticipantTile
                  key={`${trackRef.participant.identity}-${trackRef.source}`}
                  trackRef={trackRef}
                  isHandRaised={raisedHands.has(trackRef.participant.identity)}
                  recentReaction={recentReactions[trackRef.participant.identity]}
                  isClownTarget={clownTarget?.identity === trackRef.participant.identity}
                  compact={visibleCameraTracks.length > 4}
                  className="min-h-[180px]"
                />
              ))}
            </div>
          )}

          {totalPages > 1 && !activeScreenTrack && viewMode === "grid" && (
            <div className="flex items-center justify-center gap-2 text-xs text-zinc-400">
              <button
                type="button"
                disabled={safePage === 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                className="rounded-full bg-white/[0.08] px-3 py-1 hover:bg-white/[0.14] disabled:opacity-40 transition cursor-pointer"
              >
                Назад
              </button>
              <span className="tabular-nums">
                Страница {safePage + 1} / {totalPages}
              </span>
              <button
                type="button"
                disabled={safePage >= totalPages - 1}
                onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                className="rounded-full bg-white/[0.08] px-3 py-1 hover:bg-white/[0.14] disabled:opacity-40 transition cursor-pointer"
              >
                Вперед
              </button>
            </div>
          )}
        </div>

        {/* Правая панель: Чат */}
        {rightPanel === "chat" && (
          <aside className="w-full max-w-sm shrink-0 border-l border-white/[0.08] bg-[#1E2023]">
            <ChatPanel
              conversationId={session.meeting.conversationId}
              token={session.chatToken}
              isEmployee={isEmployee}
              currentUserId={currentUserId}
              currentUserName={session.participant.displayName}
              onRecordingEvent={(ev) => {
                if (ev.meetingId === session.meeting.id) {
                  onRecordingStateChange(ev.status === "active", ev.mode ?? null);
                }
              }}
              onAgentStatusEvent={(ev) => {
                if (ev.meetingId !== session.meeting.id) return;
                if (ev.status === "disconnected" || ev.status === "error") {
                  onActiveAgentChange(null);
                } else {
                  onActiveAgentChange({
                    sessionId: ev.sessionId,
                    agentId: ev.agentId,
                    displayName: ev.displayName,
                    mode: ev.mode,
                    status: ev.status as NonNullable<typeof activeAgent>["status"],
                  });
                }
              }}
            />
          </aside>
        )}

        {/* Правая панель: Участники */}
        {rightPanel === "participants" && (
          <aside
            data-testid="participants-panel"
            className="flex w-full max-w-xs shrink-0 flex-col border-l border-white/[0.08] bg-[#1E2023]"
          >
            <div className="flex items-center justify-between border-b border-white/[0.08] px-4 py-3">
              <span className="text-sm font-semibold text-white">
                Участники ({participants.length})
              </span>
              <button
                type="button"
                onClick={() => setRightPanel(null)}
                aria-label="Закрыть панель участников"
                className="rounded-lg p-1 text-zinc-400 hover:bg-white/10 hover:text-white transition cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="lsm-scroll flex-1 overflow-y-auto p-3 space-y-1.5">
              {participants.map((p) => {
                const name = p.name || p.identity;
                const raised = raisedHands.has(p.identity);
                return (
                  <div
                    key={p.identity}
                    className="flex items-center justify-between gap-2 rounded-xl bg-white/[0.04] px-3 py-2"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <div
                        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-xs font-semibold text-white ${getAvatarGradient(
                          p.identity || name,
                        )}`}
                      >
                        {getInitials(name)}
                      </div>
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium text-white">
                          {p.isLocal ? `${name} (Вы)` : name}
                        </div>
                        {p.isSpeaking && (
                          <div className="text-[10px] text-emerald-400">Говорит</div>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5 text-zinc-400">
                      {raised && <span title="Поднял(а) руку">✋</span>}
                      {p.isMicrophoneEnabled ? (
                        <Mic className="h-3.5 w-3.5 text-emerald-400" />
                      ) : (
                        <MicOff className="h-3.5 w-3.5 text-zinc-500" />
                      )}
                      {p.isCameraEnabled ? (
                        <Video className="h-3.5 w-3.5 text-zinc-200" />
                      ) : (
                        <VideoOff className="h-3.5 w-3.5 text-zinc-500" />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {isHost && userToken && (
              <div className="border-t border-white/[0.08] p-3">
                <button
                  type="button"
                  onClick={() => void handleMuteAll()}
                  disabled={
                    busyControl === "mute_all" || connectionState !== ConnectionState.Connected
                  }
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-white/[0.08] px-3 py-2 text-xs font-medium text-zinc-100 hover:bg-white/[0.14] disabled:opacity-40 transition cursor-pointer"
                >
                  <VolumeX className="h-4 w-4" />
                  Выключить звук всем
                </button>
              </div>
            )}
          </aside>
        )}
      </div>

      {/* Нижняя панель управления (3 группы с подписями и шевронами как на референсе) */}
      <footer
        ref={bottomBarRef}
        className="relative flex shrink-0 items-end justify-between gap-2 bg-[#18191B] px-4 sm:px-7 pb-4 pt-3"
      >
        {/* Левая группа: Поднять руку, Реакция */}
        <div className="flex items-center gap-3 sm:gap-6">
          {/* Поднять руку */}
          <div className="flex flex-col items-center gap-1.5">
            <button
              type="button"
              data-testid="raise-hand-btn"
              data-active={handRaised ? "true" : "false"}
              aria-pressed={handRaised}
              onClick={toggleRaiseHand}
              disabled={connectionState !== ConnectionState.Connected}
              title={handRaised ? "Опустить руку" : "Поднять руку"}
              aria-label={handRaised ? "Опустить руку" : "Поднять руку"}
              className={`flex h-12 w-12 items-center justify-center rounded-full transition active:scale-95 disabled:opacity-40 cursor-pointer ${
                handRaised
                  ? "bg-amber-500 text-zinc-950 hover:bg-amber-400"
                  : "bg-[#36383B] text-white hover:bg-[#44474B]"
              }`}
            >
              <Hand className="h-5 w-5" />
            </button>
            <span className="hidden sm:block text-[11px] font-normal text-zinc-300 whitespace-nowrap">
              Поднять руку
            </span>
          </div>

          {/* Реакция */}
          <div className="relative flex flex-col items-center gap-1.5">
            {openPopover === "reactions" && (
              <div
                data-testid="call-reactions-tray"
                className="animate-lsm-pop absolute bottom-full left-0 z-50 mb-3 flex items-center gap-1 rounded-full border border-white/12 bg-[#25272A]/98 px-2.5 py-1.5 shadow-2xl shadow-black/75 backdrop-blur-xl"
              >
                {CALL_REACTION_EMOJIS.map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    data-testid={`call-react-${emoji}`}
                    onClick={() => {
                      sendReaction(emoji);
                      setOpenPopover(null);
                    }}
                    title={`Реакция ${emoji}`}
                    aria-label={`Реакция ${emoji}`}
                    className="flex h-9 w-9 items-center justify-center rounded-full text-xl transition-transform duration-150 hover:scale-125 hover:bg-white/10 active:scale-95 cursor-pointer"
                  >
                    {emoji}
                  </button>
                ))}
              </div>
            )}

            <button
              type="button"
              data-testid="call-reactions-btn"
              aria-expanded={openPopover === "reactions"}
              onClick={() => togglePopover("reactions")}
              disabled={connectionState !== ConnectionState.Connected}
              title="Реакция"
              aria-label="Реакция"
              className={`flex h-12 w-12 items-center justify-center rounded-full transition active:scale-95 disabled:opacity-40 cursor-pointer ${
                openPopover === "reactions"
                  ? "bg-[#4A4D52] text-white ring-1 ring-white/20"
                  : "bg-[#36383B] text-white hover:bg-[#44474B]"
              }`}
            >
              <SmilePlus className="h-5 w-5" />
            </button>
            <span className="hidden sm:block text-[11px] font-normal text-zinc-300 whitespace-nowrap">
              Реакция
            </span>
          </div>
        </div>

        {/* Центральная группа: Микрофон (пилюля + шеврон), Камера (пилюля + шеврон), Демонстрация, Покинуть */}
        <div className="flex items-center gap-3 sm:gap-6">
          {/* Микрофон */}
          <div className="relative flex flex-col items-center gap-1.5">
            <DeviceSettingsPopover
              kind="mic"
              open={openPopover === "mic"}
              onClose={() => setOpenPopover(null)}
              config={mediaConfig}
              onChangeConfig={handleModalConfigChange}
              micEnabled={isMicrophoneEnabled}
              micLevel={micLevel}
              onOpenFullSettings={() => setMediaModalOpen(true)}
            />

            <div className="relative">
              <button
                type="button"
                data-testid="toggle-mic"
                data-active={isMicrophoneEnabled ? "true" : "false"}
                aria-pressed={isMicrophoneEnabled}
                onClick={toggleMic}
                disabled={busyControl === "mic" || connectionState !== ConnectionState.Connected}
                title={isMicrophoneEnabled ? "Выключить микрофон" : "Включить микрофон"}
                className={`inline-flex h-12 items-center gap-2.5 rounded-full px-3.5 transition active:scale-95 disabled:opacity-40 cursor-pointer ${
                  isMicrophoneEnabled
                    ? `bg-[#36383B] text-white hover:bg-[#44474B] ${
                        isLocalSpeaking ? "ring-1 ring-emerald-400/70" : ""
                      }`
                    : "bg-[#36383B] text-white hover:bg-[#44474B]"
                }`}
              >
                {isMicrophoneEnabled ? (
                  <Mic className="h-[18px] w-[18px] text-white" />
                ) : (
                  <MicOff className="h-[18px] w-[18px] text-white" />
                )}
                <span className="sr-only">
                  {isMicrophoneEnabled ? "Микрофон вкл" : "Микрофон выкл"}
                </span>

                {/* Визуальный переключатель (toggle switch) как на референсе */}
                <span
                  aria-hidden="true"
                  className={`inline-flex h-[18px] w-[34px] items-center rounded-full p-0.5 transition-colors ${
                    isMicrophoneEnabled
                      ? "justify-end border border-emerald-400 bg-emerald-500"
                      : "justify-start border border-white/75 bg-transparent"
                  }`}
                >
                  <span className="h-3 w-3 rounded-full bg-white shadow-sm" />
                </span>

                {/* Компактный скрытый/тонкий индикатор уровня микрофона (для live-фидбека и E2E) */}
                <span
                  data-testid="in-call-mic-level"
                  aria-hidden="true"
                  className="sr-only"
                >
                  {MINI_METER_INDICES.map((barIdx) => (
                    <span key={barIdx}>{Math.round((micLevel.bars[barIdx] ?? 0) * 100)}</span>
                  ))}
                </span>
              </button>

              {/* Шеврон настроек микрофона */}
              <button
                type="button"
                data-testid="mic-settings-chevron"
                aria-expanded={openPopover === "mic"}
                aria-label="Настройки микрофона и выбор источника"
                title="Настройки микрофона и выбор источника"
                onClick={(e) => {
                  e.stopPropagation();
                  togglePopover("mic");
                }}
                className={`absolute -bottom-0.5 -left-1 flex h-[22px] w-[22px] items-center justify-center rounded-full border-2 border-[#18191B] transition cursor-pointer ${
                  openPopover === "mic"
                    ? "bg-white text-zinc-950"
                    : "bg-[#2B2D30] text-zinc-200 hover:bg-[#44474B]"
                }`}
              >
                <ChevronUp
                  className={`h-3 w-3 transition-transform duration-150 ${
                    openPopover === "mic" ? "rotate-180" : ""
                  }`}
                />
              </button>
            </div>

            <span className="hidden sm:block text-[11px] font-normal text-zinc-300 whitespace-nowrap">
              Микрофон
            </span>
          </div>

          {/* Камера */}
          <div className="relative flex flex-col items-center gap-1.5">
            <DeviceSettingsPopover
              kind="camera"
              open={openPopover === "camera"}
              onClose={() => setOpenPopover(null)}
              config={mediaConfig}
              onChangeConfig={handleModalConfigChange}
              micEnabled={isMicrophoneEnabled}
              micLevel={micLevel}
              effectBusy={effectBusy}
              onOpenFullSettings={() => setMediaModalOpen(true)}
            />

            <div className="relative">
              <button
                type="button"
                data-testid="toggle-camera"
                data-active={isCameraEnabled ? "true" : "false"}
                aria-pressed={isCameraEnabled}
                onClick={toggleCamera}
                disabled={busyControl === "cam" || connectionState !== ConnectionState.Connected}
                title={isCameraEnabled ? "Выключить камеру" : "Включить камеру"}
                className="inline-flex h-12 items-center gap-2.5 rounded-full bg-[#36383B] px-3.5 text-white hover:bg-[#44474B] transition active:scale-95 disabled:opacity-40 cursor-pointer"
              >
                {isCameraEnabled ? (
                  <Video className="h-[18px] w-[18px] text-white" />
                ) : (
                  <VideoOff className="h-[18px] w-[18px] text-white" />
                )}
                <span className="sr-only">
                  {isCameraEnabled ? "Камера вкл" : "Включить камеру"}
                </span>

                {/* Визуальный переключатель (toggle switch) */}
                <span
                  aria-hidden="true"
                  className={`inline-flex h-[18px] w-[34px] items-center rounded-full p-0.5 transition-colors ${
                    isCameraEnabled
                      ? "justify-end border border-emerald-400 bg-emerald-500"
                      : "justify-start border border-white/75 bg-transparent"
                  }`}
                >
                  <span className="h-3 w-3 rounded-full bg-white shadow-sm" />
                </span>
              </button>

              {/* Шеврон настроек камеры */}
              <button
                type="button"
                data-testid="camera-settings-chevron"
                aria-expanded={openPopover === "camera"}
                aria-label="Настройки камеры и выбор источника"
                title="Настройки камеры и выбор источника"
                onClick={(e) => {
                  e.stopPropagation();
                  togglePopover("camera");
                }}
                className={`absolute -bottom-0.5 -left-1 flex h-[22px] w-[22px] items-center justify-center rounded-full border-2 border-[#18191B] transition cursor-pointer ${
                  openPopover === "camera"
                    ? "bg-white text-zinc-950"
                    : "bg-[#2B2D30] text-zinc-200 hover:bg-[#44474B]"
                }`}
              >
                <ChevronUp
                  className={`h-3 w-3 transition-transform duration-150 ${
                    openPopover === "camera" ? "rotate-180" : ""
                  }`}
                />
              </button>
            </div>

            <span className="hidden sm:block text-[11px] font-normal text-zinc-300 whitespace-nowrap">
              Камера
            </span>
          </div>

          {/* Демонстрация экрана */}
          <div className="flex flex-col items-center gap-1.5">
            <button
              type="button"
              data-testid="toggle-screen"
              data-active={isScreenShareEnabled ? "true" : "false"}
              aria-pressed={isScreenShareEnabled}
              onClick={toggleScreenShare}
              disabled={busyControl === "screen" || connectionState !== ConnectionState.Connected}
              title={isScreenShareEnabled ? "Остановить демонстрацию" : "Демонстрация экрана"}
              className={`flex h-12 w-12 items-center justify-center rounded-full transition active:scale-95 disabled:opacity-40 cursor-pointer ${
                isScreenShareEnabled
                  ? "bg-sky-500 text-white hover:bg-sky-400"
                  : "bg-[#36383B] text-white hover:bg-[#44474B]"
              }`}
            >
              {isScreenShareEnabled ? (
                <MonitorOff className="h-5 w-5" />
              ) : (
                <MonitorUp className="h-5 w-5" />
              )}
              <span className="sr-only">Демонстрация</span>
            </button>
            <span className="hidden sm:block text-[11px] font-normal text-zinc-300 whitespace-nowrap">
              Демонстрация
            </span>
          </div>

          {/* Покинуть */}
          <div className="flex flex-col items-center gap-1.5">
            <button
              type="button"
              data-testid="leave-meeting"
              onClick={handleLeaveClick}
              title="Покинуть"
              className="flex h-12 w-12 items-center justify-center rounded-full bg-[#E55850] text-white hover:bg-[#EB6B64] transition active:scale-95 cursor-pointer"
            >
              <Phone className="h-5 w-5 rotate-[135deg]" />
              <span className="sr-only">Покинуть</span>
            </button>
            <span className="hidden sm:block text-[11px] font-normal text-zinc-300 whitespace-nowrap">
              Покинуть
            </span>
          </div>
        </div>

        {/* Правая группа: Раскладка (с шевроном), Ещё */}
        <div className="flex items-center gap-3 sm:gap-6">
          {/* Раскладка */}
          <div className="relative flex flex-col items-center gap-1.5">
            {openPopover === "layout" && (
              <div
                data-testid="layout-popover"
                className="animate-lsm-pop absolute bottom-full right-0 z-50 mb-3 w-52 overflow-hidden rounded-2xl border border-white/10 bg-[#25272A]/98 p-1.5 text-zinc-100 shadow-2xl shadow-black/75 backdrop-blur-xl"
              >
                <div className="px-2.5 py-1.5 text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                  Раскладка
                </div>
                <button
                  type="button"
                  data-testid="view-mode-grid"
                  onClick={() => {
                    setViewMode("grid");
                    setOpenPopover(null);
                  }}
                  className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-xs transition cursor-pointer ${
                    viewMode === "grid"
                      ? "bg-white/12 font-medium text-white"
                      : "text-zinc-300 hover:bg-white/[0.06]"
                  }`}
                >
                  <span className="inline-flex items-center gap-2">
                    <LayoutGrid className="h-4 w-4 text-zinc-300" />
                    Сетка
                  </span>
                  {viewMode === "grid" && <Check className="h-3.5 w-3.5 text-emerald-400" />}
                </button>
                <button
                  type="button"
                  data-testid="view-mode-speaker"
                  onClick={() => {
                    setViewMode("speaker");
                    setOpenPopover(null);
                  }}
                  className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-xs transition cursor-pointer ${
                    viewMode === "speaker"
                      ? "bg-white/12 font-medium text-white"
                      : "text-zinc-300 hover:bg-white/[0.06]"
                  }`}
                >
                  <span className="inline-flex items-center gap-2">
                    <User className="h-4 w-4 text-zinc-300" />
                    Докладчик
                  </span>
                  {viewMode === "speaker" && <Check className="h-3.5 w-3.5 text-emerald-400" />}
                </button>
              </div>
            )}

            <div className="relative">
              <button
                type="button"
                data-testid="layout-menu-btn"
                aria-expanded={openPopover === "layout"}
                onClick={() => togglePopover("layout")}
                title="Раскладка"
                aria-label="Раскладка"
                className={`flex h-12 w-12 items-center justify-center rounded-full transition active:scale-95 cursor-pointer ${
                  openPopover === "layout"
                    ? "bg-[#4A4D52] text-white ring-1 ring-white/20"
                    : "bg-[#36383B] text-white hover:bg-[#44474B]"
                }`}
              >
                <LayoutGrid className="h-5 w-5" />
              </button>

              {/* Декоративный/активный шеврон на кнопке раскладки */}
              <span
                aria-hidden="true"
                className={`pointer-events-none absolute -bottom-0.5 -left-1 flex h-[22px] w-[22px] items-center justify-center rounded-full border-2 border-[#18191B] transition ${
                  openPopover === "layout"
                    ? "bg-white text-zinc-950"
                    : "bg-[#2B2D30] text-zinc-200"
                }`}
              >
                <ChevronUp
                  className={`h-3 w-3 transition-transform duration-150 ${
                    openPopover === "layout" ? "rotate-180" : ""
                  }`}
                />
              </span>
            </div>

            <span className="hidden sm:block text-[11px] font-normal text-zinc-300 whitespace-nowrap">
              Раскладка
            </span>
          </div>

          {/* Ещё */}
          <div className="relative flex flex-col items-center gap-1.5">
            {openPopover === "more" && (
              <div
                data-testid="more-menu-popover"
                className="animate-lsm-pop absolute bottom-full right-0 z-50 mb-3 w-64 overflow-hidden rounded-2xl border border-white/10 bg-[#25272A]/98 p-1.5 text-zinc-100 shadow-2xl shadow-black/75 backdrop-blur-xl"
              >
                <button
                  type="button"
                  onClick={() => {
                    setOpenPopover(null);
                    setMediaModalOpen(true);
                  }}
                  className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-xs text-zinc-200 hover:bg-white/[0.08] transition cursor-pointer"
                >
                  <Sparkles className="h-4 w-4 text-sky-400" />
                  <span>Фон, размытие и устройства</span>
                </button>

                {isHost && (
                  <>
                    <div className="my-1 h-px bg-white/[0.08]" />

                    <button
                      type="button"
                      onClick={() => {
                        setOpenPopover(null);
                        onToggleAiAgent();
                      }}
                      disabled={agentBusy}
                      className="flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs text-zinc-200 hover:bg-white/[0.08] disabled:opacity-40 transition cursor-pointer"
                    >
                      <span className="inline-flex items-center gap-2.5">
                        <Bot className="h-4 w-4 text-violet-400" />
                        <span>{aiActive ? "Отключить ИИ-агента" : "Позвать ИИ-агента"}</span>
                      </span>
                      {aiActive && (
                        <span className="rounded-full bg-violet-500/25 px-1.5 py-0.5 text-[10px] text-violet-200">
                          Вкл
                        </span>
                      )}
                    </button>

                    {userToken && (
                      <button
                        type="button"
                        data-testid="mute-all-btn"
                        onClick={() => {
                          setOpenPopover(null);
                          void handleMuteAll();
                        }}
                        disabled={
                          busyControl === "mute_all" ||
                          connectionState !== ConnectionState.Connected
                        }
                        className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-xs text-zinc-200 hover:bg-white/[0.08] disabled:opacity-40 transition cursor-pointer"
                      >
                        <VolumeX className="h-4 w-4 text-zinc-300" />
                        <span>Выключить звук всем</span>
                      </button>
                    )}
                  </>
                )}
              </div>
            )}

            <button
              type="button"
              data-testid="more-menu-btn"
              aria-expanded={openPopover === "more"}
              onClick={() => togglePopover("more")}
              title="Ещё"
              aria-label="Ещё"
              className={`flex h-12 w-12 items-center justify-center rounded-full transition active:scale-95 cursor-pointer ${
                openPopover === "more"
                  ? "bg-[#4A4D52] text-white ring-1 ring-white/20"
                  : "bg-[#36383B] text-white hover:bg-[#44474B]"
              }`}
            >
              <MoreVertical className="h-5 w-5" />
            </button>
            <span className="hidden sm:block text-[11px] font-normal text-zinc-300 whitespace-nowrap">
              Ещё
            </span>
          </div>
        </div>
      </footer>

      {/* Полная модалка настроек встречи, устройств и виртуальных фонов */}
      <MediaEffectsModal
        open={mediaModalOpen}
        onClose={() => setMediaModalOpen(false)}
        config={mediaConfig}
        onChangeConfig={handleModalConfigChange}
        micStreamTrack={micStreamTrack}
        micEnabled={isMicrophoneEnabled}
        effectWarning={effectWarning}
        effectBusy={effectBusy}
        showLobbyControl={isHost && !directCallId}
        lobbyEnabled={lobbyEnabled}
        lobbyBusy={lobbyBusy}
        onToggleLobby={onToggleLobby}
      />
    </div>
  );
}

export function MeetingRoom({
  session,
  userToken,
  userRole,
  initialMediaConfig,
  directCallId,
  directCallRinging,
  onLeave,
}: MeetingRoomProps) {
  const leaveHandlerRef = useRef<(() => Promise<void>) | null>(null);
  const [copied, setCopied] = useState(false);
  const [recordingActive, setRecordingActive] = useState(
    Boolean(session.meeting.activeRecordingId),
  );
  const [recordingMode, setRecordingMode] = useState<RecordingMode | null>(
    session.meeting.activeRecordingMode ?? null,
  );
  const [recordingBusy, setRecordingBusy] = useState(false);
  const [agents, setAgents] = useState<RegisteredAgentDTO[]>([]);
  const [activeAgent, setActiveAgent] = useState(session.meeting.activeAgentSession);
  const [agentBusy, setAgentBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [lobbyEnabled, setLobbyEnabled] = useState(session.meeting.lobbyEnabled);
  const [lobbyBusy, setLobbyBusy] = useState(false);
  const [lobbyRequests, setLobbyRequests] = useState<LobbyRequestDTO[]>([]);
  const [resolvingLobbyId, setResolvingLobbyId] = useState<string | null>(null);

  // Live call duration timer & animated toast stack
  const [callDurationSec, setCallDurationSec] = useState(0);
  const [toasts, setToasts] = useState<CallToastItem[]>([]);
  const toastTimersRef = useRef<Set<number>>(new Set());

  const pushToast = useCallback((toast: Omit<CallToastItem, "id">, durationMs = 4200) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev.slice(-3), { ...toast, id }]);
    const timerId = window.setTimeout(() => {
      toastTimersRef.current.delete(timerId);
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, durationMs);
    toastTimersRef.current.add(timerId);
  }, []);

  useEffect(() => {
    const intervalId = window.setInterval(() => {
      setCallDurationSec((s) => s + 1);
    }, 1000);
    return () => {
      window.clearInterval(intervalId);
      for (const timerId of toastTimersRef.current) {
        window.clearTimeout(timerId);
      }
      toastTimersRef.current.clear();
    };
  }, []);

  const [mediaConfig, setMediaConfig] = useState<PreJoinMediaConfig>(() =>
    initialMediaConfig
      ? {
          ...initialMediaConfig,
          backgroundEffect: { ...initialMediaConfig.backgroundEffect },
        }
      : {
          ...DEFAULT_MEDIA_CONFIG,
          backgroundEffect: { ...DEFAULT_BACKGROUND_EFFECT },
        },
  );

  const isEmployee = Boolean(userToken) && !session.participant.isExternal && userRole !== "guest";
  const isHost =
    isEmployee &&
    (userRole === "admin" ||
      !session.meeting.createdById ||
      session.participant.identity === `user:${session.meeting.createdById}`);

  const currentUserId = session.participant.identity.startsWith("user:")
    ? session.participant.identity.slice(5)
    : undefined;

  const roomOptions = useMemo<RoomOptions>(
    () => ({
      singlePeerConnection: false,
      adaptiveStream: true,
      dynacast: true,
      publishDefaults: {
        videoCodec: "vp8",
        simulcast: true,
        screenShareSimulcastLayers: [],
      },
    }),
    [],
  );

  useEffect(() => {
    if (!isHost || !userToken) return;
    api
      .listAgents(userToken)
      .then((res) => setAgents(res.agents))
      .catch(() => {});
  }, [isHost, userToken]);

  // Socket.IO подписка организатора на запросы в комнату ожидания (лобби)
  useEffect(() => {
    if (!isHost || !userToken || directCallId) return;
    let active = true;

    api
      .listLobbyRequests(userToken, session.meeting.id)
      .then((res) => {
        if (active) setLobbyRequests(res.requests);
      })
      .catch(() => {});

    const socket: Socket<ServerToClientEvents, ClientToServerEvents> = io("/", {
      auth: { token: userToken },
    });

    socket.on("connect", () => {
      socket.emit("meeting:join_host", session.meeting.id);
    });

    socket.on("meeting:lobby_request", (req) => {
      if (!active || req.meetingId !== session.meeting.id) return;
      setLobbyRequests((prev) =>
        prev.some((item) => item.id === req.id) ? prev : [...prev, req],
      );
      pushToast({
        message: `Гость ${req.displayName} ожидает допуска`,
        tone: "warning",
        icon: "lobby",
      });
    });

    socket.on("meeting:lobby_resolved", (ev) => {
      if (!active || ev.meetingId !== session.meeting.id) return;
      setLobbyRequests((prev) => prev.filter((item) => item.id !== ev.requestId));
    });

    return () => {
      active = false;
      socket.emit("meeting:leave_host", session.meeting.id);
      socket.disconnect();
    };
  }, [isHost, userToken, directCallId, session.meeting.id, pushToast]);

  const copyInviteLink = useCallback(async () => {
    const url = `${window.location.origin}/m/${session.meeting.inviteSlug}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      pushToast({ message: "Ссылка для гостей скопирована", tone: "success", icon: "copy" });
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setActionError("Не удалось скопировать ссылку в буфер обмена");
    }
  }, [pushToast, session.meeting.inviteSlug]);

  const toggleLobby = useCallback(async () => {
    if (!userToken || lobbyBusy) return;
    setLobbyBusy(true);
    setActionError(null);
    try {
      const next = !lobbyEnabled;
      const res = await api.updateMeeting(userToken, session.meeting.id, { lobbyEnabled: next });
      setLobbyEnabled(res.meeting.lobbyEnabled);
      pushToast({
        message: res.meeting.lobbyEnabled
          ? "Комната ожидания включена"
          : "Комната ожидания выключена",
        tone: "info",
        icon: "lobby",
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Не удалось обновить настройку лобби");
    } finally {
      setLobbyBusy(false);
    }
  }, [lobbyBusy, lobbyEnabled, pushToast, session.meeting.id, userToken]);

  const handleAdmitGuest = useCallback(
    async (requestId: string) => {
      if (!userToken || resolvingLobbyId) return;
      setResolvingLobbyId(requestId);
      setActionError(null);
      try {
        await api.admitLobbyRequest(userToken, session.meeting.id, requestId);
        setLobbyRequests((prev) => prev.filter((item) => item.id !== requestId));
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Не удалось допустить гостя");
      } finally {
        setResolvingLobbyId(null);
      }
    },
    [resolvingLobbyId, session.meeting.id, userToken],
  );

  const handleRejectGuest = useCallback(
    async (requestId: string) => {
      if (!userToken || resolvingLobbyId) return;
      setResolvingLobbyId(requestId);
      setActionError(null);
      try {
        await api.rejectLobbyRequest(userToken, session.meeting.id, requestId);
        setLobbyRequests((prev) => prev.filter((item) => item.id !== requestId));
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Не удалось отклонить запрос");
      } finally {
        setResolvingLobbyId(null);
      }
    },
    [resolvingLobbyId, session.meeting.id, userToken],
  );

  const startRecording = useCallback(
    async (mode: RecordingMode) => {
      if (!userToken || recordingBusy) return;
      setRecordingBusy(true);
      setActionError(null);
      try {
        await api.startRecording(userToken, session.meeting.id, mode);
        setRecordingActive(true);
        setRecordingMode(mode);
        pushToast({
          message:
            mode === "audio_only"
              ? "Запись встречи (только звук) запущена"
              : "Запись встречи (видео + звук) запущена",
          tone: "warning",
          icon: "record",
        });
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Ошибка записи");
      } finally {
        setRecordingBusy(false);
      }
    },
    [pushToast, recordingBusy, session.meeting.id, userToken],
  );

  const stopRecording = useCallback(async () => {
    if (!userToken || recordingBusy) return;
    setRecordingBusy(true);
    setActionError(null);
    try {
      await api.stopRecording(userToken, session.meeting.id);
      setRecordingActive(false);
      setRecordingMode(null);
      pushToast({ message: "Запись остановлена", tone: "info", icon: "record" });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Ошибка записи");
    } finally {
      setRecordingBusy(false);
    }
  }, [pushToast, recordingBusy, session.meeting.id, userToken]);

  const toggleAiAgent = useCallback(async () => {
    if (!userToken || agentBusy) return;
    setAgentBusy(true);
    setActionError(null);
    try {
      if (activeAgent) {
        await api.disconnectAgent(userToken, session.meeting.id, activeAgent.sessionId);
        setActiveAgent(null);
        pushToast({ message: "ИИ-агент отключен", tone: "info", icon: "ai" });
      } else {
        const defaultAgent = agents[0];
        if (!defaultAgent) {
          throw new Error("Нет зарегистрированных ИИ-агентов (запустите mock-ai-agent)");
        }
        const res = await api.inviteAgent(
          userToken,
          session.meeting.id,
          defaultAgent.id,
          "passive_notetaker",
        );
        setActiveAgent({
          sessionId: res.session.id,
          agentId: defaultAgent.id,
          displayName: defaultAgent.displayName,
          mode: "passive_notetaker",
          status: "requested",
        });
        pushToast({
          message: `ИИ-агент «${defaultAgent.displayName}» приглашен`,
          tone: "success",
          icon: "ai",
        });
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Ошибка подключения ИИ-агента");
    } finally {
      setAgentBusy(false);
    }
  }, [activeAgent, agentBusy, agents, pushToast, session.meeting.id, userToken]);

  return (
    <LiveKitRoom
      video={false}
      audio={false}
      connect={true}
      token={session.livekit.token}
      serverUrl={session.livekit.url}
      options={roomOptions}
      data-lk-theme="default"
      onError={(err) => setActionError(`Ошибка ВКС: ${err.message}`)}
      onMediaDeviceFailure={(failure) =>
        setActionError(`Не удалось получить доступ к медиаустройству (${failure ?? "unknown"})`)
      }
      style={{ height: "100vh", width: "100%" }}
    >
      <MeetingWorkspace
        session={session}
        userToken={userToken}
        isEmployee={isEmployee}
        isHost={isHost}
        currentUserId={currentUserId}
        directCallId={directCallId}
        directCallRinging={directCallRinging}
        mediaConfig={mediaConfig}
        onChangeMediaConfig={setMediaConfig}
        onLeave={onLeave}
        leaveHandlerRef={leaveHandlerRef}
        callDurationSec={callDurationSec}
        toasts={toasts}
        pushToast={pushToast}
        actionError={actionError}
        onActionError={setActionError}
        copied={copied}
        onCopyInviteLink={() => void copyInviteLink()}
        recordingActive={recordingActive}
        recordingMode={recordingMode}
        recordingBusy={recordingBusy}
        onStartRecording={(mode) => void startRecording(mode)}
        onStopRecording={() => void stopRecording()}
        onRecordingStateChange={(active, mode) => {
          setRecordingActive(active);
          setRecordingMode(active ? (mode ?? "audio_video") : null);
        }}
        activeAgent={activeAgent}
        agentBusy={agentBusy}
        onToggleAiAgent={() => void toggleAiAgent()}
        onActiveAgentChange={setActiveAgent}
        lobbyEnabled={lobbyEnabled}
        lobbyBusy={lobbyBusy}
        lobbyRequests={lobbyRequests}
        resolvingLobbyId={resolvingLobbyId}
        onToggleLobby={() => void toggleLobby()}
        onAdmitGuest={(id) => void handleAdmitGuest(id)}
        onRejectGuest={(id) => void handleRejectGuest(id)}
      />
    </LiveKitRoom>
  );
}
