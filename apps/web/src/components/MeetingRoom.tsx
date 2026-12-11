import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MutableRefObject,
} from "react";
import {
  RoomAudioRenderer,
  RoomContext,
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
  DisconnectReason,
  MediaDeviceFailure,
  Room,
  RoomEvent,
  Track,
  type LocalAudioTrack,
  type LocalVideoTrack,
  type Participant,
  type RemoteAudioTrack,
  type RemoteParticipant,
  type RemoteTrackPublication,
  type TrackPublication,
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
  Maximize2,
  MessageCircle,
  Mic,
  MicOff,
  Minimize2,
  Monitor,
  MonitorOff,
  MonitorUp,
  MoreVertical,
  Phone,
  PhoneCall,
  PhoneOff,
  RefreshCw,
  Settings,
  Shield,
  SmilePlus,
  Sparkles,
  Sun,
  Timer,
  User,
  UserPlus,
  Users,
  Video,
  VideoOff,
  Volume2,
  VolumeX,
  WifiOff,
  X,
} from "lucide-react";
import {
  FloorBargeInTracker,
  detectWakeWord,
  findTtsVoicePreset,
  type AgentHeartbeatEventDTO,
  type AgentMode,
  type AgentSessionStatus,
  type AgentToolExecutionDTO,
  type AgentToolProgressEventDTO,
  type CallInviteDTO,
  type ClientSttMode,
  type FloorSpeakerSample,
  type JoinMeetingResponse,
  type LobbyRequestDTO,
  type MeetingAiInsightsDTO,
  type RecordingMode,
  type ServerToClientEvents,
  type SpeakerTalkTimeDTO,
  type TranscriptUtteranceDTO,
  type TtsEngine,
  type UserRole,
} from "@lsm/shared";
import { api, ApiError, type RegisteredAgentDTO } from "../api";
import { AgentAudioPlayer } from "../lib/agentAudioPlayer";
import { ClientLocalSttController } from "../lib/clientStt";
import { PlushkinDrawer } from "./PlushkinDrawer";
import {
  MOBILE_CONNECT_OPTIONS,
  attachSocketLifecycleRecovery,
  classifyDisconnectReason,
  createMobileRoomOptions,
  disableCameraResilient,
  disableMicrophoneResilient,
  enableCameraResilient,
  enableMicrophoneResilient,
  getOuterReconnectDelayMs,
  isLocalAudioTrackHealthy,
  isLocalVideoTrackHealthy,
  withTimeout,
} from "../lib/callResilience";
import { acquireSharedSocket, retainSharedRoom } from "../lib/sharedSocket";
import {
  DEFAULT_BACKGROUND_EFFECT,
  DEFAULT_MEDIA_CONFIG,
  DEFAULT_NOISE_SUPPRESSION,
  sanitizeNoiseSuppressionConfig,
  saveMediaConfig,
  useAudioLevel,
  useBackgroundEffectManager,
  type AudioLevelState,
  type PreJoinMediaConfig,
} from "../lib/mediaStudio";
import { NoiseSuppressionManager } from "../lib/noiseSuppression";
import { useScreenWakeLock, type ScreenWakeLockState } from "../lib/screenWakeLock";
import { getAvatarGradient, getInitials } from "../lib/uiHelpers";
import { getOpenModalCount } from "../lib/useModalA11y";
import { computeVideoGridLayout } from "../lib/videoGridLayout";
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
import { CallInviteModal } from "./CallInviteModal";
import { DeviceSettingsPopover, type DeviceSettingsPopoverProps } from "./DeviceSettingsPopover";
import { MediaEffectsModal } from "./MediaEffectsModal";
import { MinimizedCallOverlay } from "./MinimizedCallOverlay";

const ClownMaskOverlay = lazy(() =>
  import("./ClownMaskOverlay").then((m) => ({ default: m.ClownMaskOverlay })),
);

type ReconnectPhase =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "offline"
  | "disconnected"
  | "duplicate"
  | "ended";

interface MeetingRoomProps {
  session: JoinMeetingResponse;
  userToken: string | null;
  userRole?: UserRole;
  initialMediaConfig?: PreJoinMediaConfig;
  directCallId?: string | null;
  directCallRinging?: boolean;
  canMinimize?: boolean;
  isMinimized?: boolean;
  onMinimize?: () => void;
  onExpand?: () => void;
  desktopHeaderSlot?: HTMLElement | null;
  mobileHeaderSlot?: HTMLElement | null;
  onSessionRefreshed?: (session: JoinMeetingResponse, directCallStatus?: string) => void;
  onCallEndedRemotely?: (reasonMessage?: string) => void;
  onLeave: () => void;
}

type PushToastFn = (toast: Omit<CallToastItem, "id">, durationMs?: number) => void;
type OpenPopover = null | "reactions" | "mic" | "camera" | "layout" | "more";
type RightPanel = null | "chat" | "participants" | "plushkin";

type ActiveAgentState = {
  sessionId: string;
  agentId: string;
  displayName: string;
  mode: AgentMode;
  status: AgentSessionStatus;
  detail?: string | null;
} | null;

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
  if (name === "NotReadableError" || name === "AbortError" || name === "TrackStartError") {
    return "Микрофон временно занят системой (например, после звонка или блокировки экрана). Нажмите «Повторить».";
  }
  if (name === "TimeoutError") {
    return "Браузер слишком долго отвечает на запрос микрофона. Нажмите «Повторить».";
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

/** Isolated timer so 1s ticks never re-render the video grid or LiveKitRoom tree */
function CallDurationBadge({ startedAt }: { startedAt: number }) {
  const [elapsedSec, setElapsedSec] = useState(() =>
    Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
  );
  useEffect(() => {
    setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    const id = window.setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    }, 1000);
    return () => window.clearInterval(id);
  }, [startedAt]);

  return (
    <div
      className="hidden sm:inline-flex items-center gap-1.5 px-1.5 sm:px-2 text-[13px] font-medium tabular-nums text-zinc-200"
      title="Длительность звонка"
    >
      <span>{formatCallDuration(elapsedSec)}</span>
      <Timer className="h-4 w-4 text-zinc-400" />
    </div>
  );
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
  fit?: "cover" | "contain";
  style?: CSSProperties;
  className?: string;
}

const CallParticipantTile = memo(function CallParticipantTile({
  trackRef,
  isHandRaised,
  recentReaction,
  isClownTarget,
  compact = false,
  fit = "cover",
  style,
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
  let isAiAgent = participant.identity.startsWith("agent:");
  if (!isAiAgent && participant.metadata) {
    try {
      const meta = JSON.parse(participant.metadata) as { isAiAgent?: boolean };
      isAiAgent = Boolean(meta?.isAiAgent);
    } catch {
      // ignore malformed metadata
    }
  }

  const hasActiveVideo =
    isTrackReference(trackRef) &&
    Boolean(trackRef.publication?.track) &&
    !trackRef.publication.isMuted;

  const videoDimensions = isTrackReference(trackRef)
    ? trackRef.publication?.dimensions
    : undefined;
  const isPortraitVideo = Boolean(
    videoDimensions &&
      videoDimensions.width > 0 &&
      videoDimensions.height > videoDimensions.width,
  );
  const useContainFit = fit === "contain" || isPortraitVideo;

  return (
    <div
      ref={tileRef}
      style={style}
      data-testid="participant-tile"
      className={`relative min-h-0 min-w-0 overflow-hidden rounded-2xl bg-[#323336] transition-[box-shadow,border-color] duration-200 ${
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
            className={`h-full w-full ${
              useContainFit ? "lsm-video-contain object-contain" : "object-cover object-center"
            } ${isLocal && trackRef.source === Track.Source.Camera ? "-scale-x-100" : ""}`}
          />
        </TrackRefContext.Provider>
      ) : (
        <div className="flex h-full w-full items-center justify-center bg-[#323336]">
          {avatarUrl ? (
            <img
              src={avatarUrl}
              alt={participantName}
              className={`rounded-full object-cover shadow-xl ring-1 ring-white/10 ${
                compact ? "h-12 w-12" : "h-24 w-24 sm:h-32 sm:w-32"
              }`}
            />
          ) : (
            <div
              className={`flex items-center justify-center rounded-full bg-gradient-to-br font-semibold text-white shadow-xl ring-1 ring-white/10 select-none ${getAvatarGradient(
                participant.identity || participantName,
              )} ${
                compact ? "h-12 w-12 text-base" : "h-24 w-24 text-3xl sm:h-32 sm:w-32 sm:text-4xl"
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
          <MicOff className="h-3.5 w-3.5 shrink-0 text-rose-400" />
        )}
        <span className="h-3 w-px bg-white/20" aria-hidden="true" />
        <span className="max-w-[160px] truncate font-medium leading-none">{displayLabel}</span>
        {isAiAgent && (
          <span className="rounded bg-violet-500/80 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-white">
            ИИ
          </span>
        )}
      </div>

      {isClownTarget && (
        <Suspense fallback={null}>
          <ClownMaskOverlay
            active={isClownTarget}
            containerRef={tileRef}
            targetIdentity={participant.identity}
            targetName={participantName}
          />
        </Suspense>
      )}
    </div>
  );
});

interface MeetingWorkspaceProps {
  session: JoinMeetingResponse;
  meetingTitle: string;
  userToken: string | null;
  isEmployee: boolean;
  isHost: boolean;
  currentUserId?: string;
  directCallId?: string | null;
  directCallRinging?: boolean;
  mediaConfig: PreJoinMediaConfig;
  onChangeMediaConfig: (next: PreJoinMediaConfig) => void;
  onLeave: () => void;
  leavingRef: MutableRefObject<boolean>;
  leaveHandlerRef: MutableRefObject<(() => Promise<void>) | null>;
  suppressMediaDeviceErrorRef: MutableRefObject<boolean>;
  wakeLock: ScreenWakeLockState;
  reconnectPhase: ReconnectPhase;
  reconnectAttempt: number;
  reconnectMessage: string | null;
  reconnectBusy: boolean;
  onManualReconnect: () => void;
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
  activeAgent: ActiveAgentState;
  agents: RegisteredAgentDTO[];
  agentBusy: boolean;
  onToggleAiAgent: () => void;
  onInviteAgentWithMode: (mode: AgentMode, agentId?: string) => void;
  onSwitchAgentMode: (mode: AgentMode) => void;
  onDisconnectAgent: () => void;
  onStopAgentSpeech: () => void;
  onActiveAgentChange: (next: ActiveAgentState) => void;
  agentVoiceMuted: boolean;
  onToggleAgentVoiceMuted: () => void;
  isAgentPlayingAudio: boolean;
  sttMode: ClientSttMode;
  onChangeSttMode: (mode: ClientSttMode) => void;
  sttStatus: {
    state: "idle" | "loading_model" | "listening" | "error";
    engine: "server_vad" | "web_speech" | "off";
    detail?: string;
    progress?: number;
  };
  interimCaption: string;
  interimWakeDetected: boolean;
  transcriptSegments: TranscriptUtteranceDTO[];
  latestHeartbeat: AgentHeartbeatEventDTO | null;
  toolLogs: AgentToolExecutionDTO[];
  toolProgress: AgentToolProgressEventDTO | null;
  meetingInsights: MeetingAiInsightsDTO | null;
  speakerTalkTime: SpeakerTalkTimeDTO[];
  onInsightsChange: (next: MeetingAiInsightsDTO | null) => void;
  onRefreshInsights: () => Promise<void>;
  onSendManualUtterance: (text: string, forceDirect: boolean) => Promise<void>;
  plushkinTtsEngine?: TtsEngine;
  plushkinTtsVoice?: string;
  canChangePlushkinVoice?: boolean;
  plushkinVoiceChanging?: boolean;
  onChangePlushkinVoice?: (engine: TtsEngine, voice: string) => Promise<void>;
  lobbyEnabled: boolean;
  lobbyBusy: boolean;
  lobbyRequests: LobbyRequestDTO[];
  resolvingLobbyId: string | null;
  onToggleLobby: () => void;
  onAdmitGuest: (requestId: string) => void;
  onRejectGuest: (requestId: string) => void;
  callStartedAt: number;
  canMinimize: boolean;
  isMinimized: boolean;
  onMinimize?: () => void;
  onExpand?: () => void;
  desktopHeaderSlot: HTMLElement | null;
  mobileHeaderSlot: HTMLElement | null;
}

const CONTROL_DATA_TOPIC = "lsm.room.control";
const MINI_METER_INDICES = [1, 4, 7, 10] as const;

const IDLE_AUDIO_LEVEL: AudioLevelState = {
  level: 0,
  bars: Array.from({ length: 12 }, () => 0),
  isSpeaking: false,
};

const MicLevelMeter = memo(function MicLevelMeter({
  track,
  enabled,
}: {
  track: MediaStreamTrack | null;
  enabled: boolean;
}) {
  const micLevel = useAudioLevel(track, enabled);
  const isLocalSpeaking = enabled && micLevel.level > 0.08;
  return (
    <>
      {isLocalSpeaking && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 rounded-full ring-1 ring-emerald-400/70"
        />
      )}
      <span data-testid="in-call-mic-level" aria-hidden="true" className="sr-only">
        {MINI_METER_INDICES.map((barIdx) => (
          <span key={barIdx}>{Math.round((micLevel.bars[barIdx] ?? 0) * 100)}</span>
        ))}
      </span>
    </>
  );
});

const MicSettingsPopover = memo(function MicSettingsPopover({
  micStreamTrack,
  open,
  ...props
}: Omit<DeviceSettingsPopoverProps, "kind" | "micLevel"> & {
  micStreamTrack: MediaStreamTrack | null;
}) {
  const micLevel = useAudioLevel(open ? micStreamTrack : null, open && props.micEnabled);
  if (!open) return null;
  return <DeviceSettingsPopover kind="mic" open={open} micLevel={micLevel} {...props} />;
});

function MeetingWorkspace({
  session,
  meetingTitle,
  userToken,
  isEmployee,
  isHost,
  currentUserId,
  directCallId,
  directCallRinging,
  mediaConfig,
  onChangeMediaConfig,
  onLeave,
  leavingRef,
  leaveHandlerRef,
  suppressMediaDeviceErrorRef,
  wakeLock,
  reconnectPhase,
  reconnectAttempt,
  reconnectMessage,
  reconnectBusy,
  onManualReconnect,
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
  agents,
  agentBusy,
  onToggleAiAgent,
  onInviteAgentWithMode,
  onSwitchAgentMode,
  onDisconnectAgent,
  onStopAgentSpeech,
  onActiveAgentChange,
  agentVoiceMuted,
  onToggleAgentVoiceMuted,
  isAgentPlayingAudio,
  sttMode,
  onChangeSttMode,
  sttStatus,
  interimCaption,
  interimWakeDetected,
  transcriptSegments,
  latestHeartbeat,
  toolLogs,
  toolProgress,
  meetingInsights,
  speakerTalkTime,
  onInsightsChange,
  onRefreshInsights,
  onSendManualUtterance,
  plushkinTtsEngine,
  plushkinTtsVoice,
  canChangePlushkinVoice,
  plushkinVoiceChanging,
  onChangePlushkinVoice,
  lobbyEnabled,
  lobbyBusy,
  lobbyRequests,
  resolvingLobbyId,
  onToggleLobby,
  onAdmitGuest,
  onRejectGuest,
  callStartedAt,
  canMinimize,
  isMinimized,
  onMinimize,
  onExpand,
  desktopHeaderSlot,
  mobileHeaderSlot,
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

  const [inviteModalOpen, setInviteModalOpen] = useState(false);
  const [callInvites, setCallInvites] = useState<CallInviteDTO[]>([]);

  // Подписка на статусы звонков из созвона (дозвон, принял, отклонил, нет ответа)
  useEffect(() => {
    if (!isEmployee || !userToken) return;
    let active = true;

    const refreshInvites = () => {
      api
        .listCallInvites(userToken, session.meeting.id)
        .then((res) => {
          if (active) setCallInvites(res.invites);
        })
        .catch(() => {});
    };
    refreshInvites();

    const { socket, release } = acquireSharedSocket(userToken);
    const releaseRoom = retainSharedRoom(socket, "call:join", "call:leave", session.meeting.id);

    const onConnect = () => {
      refreshInvites();
    };

    const onCallInviteUpdated: ServerToClientEvents["call:invite_updated"] = (payload) => {
      if (!active || payload.callSessionId !== session.meeting.id) return;
      const updated = payload.invite;
      setCallInvites((prev) => {
        const exists = prev.some((item) => item.id === updated.id);
        return exists
          ? prev.map((item) => (item.id === updated.id ? updated : item))
          : [updated, ...prev];
      });
      if (updated.status === "declined") {
        pushToast({
          message: `${updated.inviteeName} отклонил(а) приглашение`,
          tone: "warning",
          icon: "leave",
        });
      } else if (updated.status === "missed") {
        pushToast({
          message: `${updated.inviteeName} не ответил(а) на вызов`,
          tone: "info",
          icon: "leave",
        });
      } else if (updated.status === "accepted") {
        pushToast({
          message: `${updated.inviteeName} подключается к созвону`,
          tone: "success",
          icon: "join",
        });
      }
    };

    socket.on("connect", onConnect);
    socket.on("call:invite_updated", onCallInviteUpdated);

    const detachLifecycle = attachSocketLifecycleRecovery(socket, refreshInvites);

    return () => {
      active = false;
      detachLifecycle();
      socket.off("connect", onConnect);
      socket.off("call:invite_updated", onCallInviteUpdated);
      releaseRoom();
      release();
    };
  }, [isEmployee, userToken, session.meeting.id, pushToast]);

  const handleInvitesCreated = useCallback(
    (created: CallInviteDTO[]) => {
      setCallInvites((prev) => {
        const byId = new Map(prev.map((i) => [i.id, i]));
        for (const item of created) {
          byId.set(item.id, item);
        }
        return Array.from(byId.values()).sort(
          (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
        );
      });
      if (created.length === 1 && created[0]) {
        pushToast({
          message: `Дозвон до ${created[0].inviteeName}...`,
          tone: "info",
          icon: "join",
        });
      } else if (created.length > 1) {
        pushToast({
          message: `Вызываем коллег (${created.length})...`,
          tone: "info",
          icon: "join",
        });
      }
    },
    [pushToast],
  );

  const handleCancelCallInvite = useCallback(
    async (inviteId: string) => {
      if (!userToken) return;
      const res = await api.cancelCallInvite(userToken, session.meeting.id, inviteId);
      if (res.invite) {
        setCallInvites((prev) =>
          prev.map((item) => (item.id === res.invite!.id ? res.invite! : item)),
        );
      } else {
        setCallInvites((prev) =>
          prev.map((item) => (item.id === inviteId ? { ...item, status: "cancelled" } : item)),
        );
      }
    },
    [session.meeting.id, userToken],
  );

  const room = useRoomContext();
  const connectionState = useConnectionState();
  const participants = useParticipants();
  const ringingInvites = useMemo(
    () => callInvites.filter((inv) => inv.status === "ringing"),
    [callInvites],
  );
  const activeParticipantIdentities = useMemo(
    () => new Set(participants.map((p) => p.identity)),
    [participants],
  );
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

  const [micBusy, setMicBusy] = useState(false);
  const [camBusy, setCamBusy] = useState(false);
  const [screenBusy, setScreenBusy] = useState(false);
  const [muteAllBusy, setMuteAllBusy] = useState(false);
  const [micRecoveryPrompt, setMicRecoveryPrompt] = useState(false);
  const [page, setPage] = useState(0);
  const [viewMode, setViewMode] = useState<"grid" | "speaker">("grid");
  const [rightPanel, setRightPanel] = useState<RightPanel>(null);
  const [openPopover, setOpenPopover] = useState<OpenPopover>(null);
  const [mediaModalOpen, setMediaModalOpen] = useState(false);
  const [handRaised, setHandRaised] = useState(false);
  const [raisedHands, setRaisedHands] = useState<Set<string>>(() => new Set());
  const [effectBusy, setEffectBusy] = useState(false);
  const [effectWarning, setEffectWarning] = useState<string | null>(null);
  const [noiseBusy, setNoiseBusy] = useState(false);
  const [noiseWarning, setNoiseWarning] = useState<string | null>(null);
  const [processedMicTrack, setProcessedMicTrack] = useState<MediaStreamTrack | null>(null);

  // Floating reactions, tile corner pop badges, and 5+ clown mask easter egg
  const [floatingReactions, setFloatingReactions] = useState<FloatingReactionItem[]>([]);
  const [recentReactions, setRecentReactions] = useState<Record<string, string>>({});
  const [clownTarget, setClownTarget] = useState<{ identity: string; name: string } | null>(null);

  const initialAppliedRef = useRef(false);
  const desiredMicRef = useRef<boolean>(mediaConfig.audioEnabled);
  const desiredCamRef = useRef<boolean>(mediaConfig.videoEnabled);
  const mediaConfigRef = useRef<PreJoinMediaConfig>(mediaConfig);
  mediaConfigRef.current = mediaConfig;
  const micRecoveryNeededRef = useRef(false);
  const mediaSyncInFlightRef = useRef(false);
  const micBusyRef = useRef(false);
  const camBusyRef = useRef(false);
  const effectSeqRef = useRef(0);
  const noiseSeqRef = useRef(0);
  const bgManager = useBackgroundEffectManager();
  const noiseManagerRef = useRef<NoiseSuppressionManager | null>(null);
  if (!noiseManagerRef.current) {
    noiseManagerRef.current = new NoiseSuppressionManager();
  }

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

  const micStreamTrack = processedMicTrack ?? microphoneTrack?.track?.mediaStreamTrack ?? null;

  const clearStaleDevicePreference = useCallback(
    (kind: "audio" | "video") => {
      const current = mediaConfigRef.current;
      if (kind === "audio" && current.audioInputDeviceId) {
        const next: PreJoinMediaConfig = { ...current, audioInputDeviceId: "" };
        mediaConfigRef.current = next;
        saveMediaConfig(next);
        onChangeMediaConfig(next);
      } else if (kind === "video" && current.videoInputDeviceId) {
        const next: PreJoinMediaConfig = { ...current, videoInputDeviceId: "" };
        mediaConfigRef.current = next;
        saveMediaConfig(next);
        onChangeMediaConfig(next);
      }
    },
    [onChangeMediaConfig],
  );

  // Синхронизация и самовосстановление локальных медиа-треков после подключения,
  // реконнекта, возврата из фона (iOS/Android), смены Bluetooth или системного завершения/глушения трека
  const syncDesiredMediaTracks = useCallback(
    async (
      reason:
        | "initial"
        | "reconnected"
        | "foreground"
        | "online"
        | "track-ended"
        | "track-muted"
        | "device-change",
    ) => {
      if (leavingRef.current || room.state !== ConnectionState.Connected) return;
      if (mediaSyncInFlightRef.current) return;
      mediaSyncInFlightRef.current = true;
      suppressMediaDeviceErrorRef.current = true;

      try {
        const cfg = mediaConfigRef.current;
        if (cfg.audioOutputDeviceId) {
          void room
            .switchActiveDevice("audiooutput", cfg.audioOutputDeviceId)
            .catch(() => {});
        }

        // Разблокируем воспроизведение удаленного аудио после возврата из фона/реконнекта
        void room.startAudio().catch(() => {});

        if (desiredMicRef.current && !micBusyRef.current) {
          const micPub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
          const rawMst = micPub?.track?.mediaStreamTrack;
          const stuckOsMuted =
            (reason === "foreground" || reason === "track-muted") &&
            Boolean(rawMst && rawMst.readyState === "live" && rawMst.muted);
          const needsMicFix =
            reason === "initial" ||
            micRecoveryNeededRef.current ||
            stuckOsMuted ||
            !isLocalAudioTrackHealthy(micPub);

          if (needsMicFix) {
            micBusyRef.current = true;
            setMicBusy(true);
            try {
              const res = await enableMicrophoneResilient(room, {
                deviceId: cfg.audioInputDeviceId || undefined,
                noiseSuppression: cfg.noiseSuppression ?? DEFAULT_NOISE_SUPPRESSION,
                forceRecreate:
                  reason !== "initial" &&
                  (micRecoveryNeededRef.current ||
                    stuckOsMuted ||
                    Boolean(micPub && !isLocalAudioTrackHealthy(micPub))),
              });
              micRecoveryNeededRef.current = false;
              setMicRecoveryPrompt(false);
              onActionError(null);
              if (res.clearedStaleDeviceId) {
                clearStaleDevicePreference("audio");
              }
              if (reason !== "initial" && res.recreated) {
                pushToast({ message: "Микрофон восстановлен", tone: "success" }, 3000);
              }
            } catch (err) {
              micRecoveryNeededRef.current = true;
              setMicRecoveryPrompt(true);
              onActionError(formatMediaError("mic", err));
            } finally {
              micBusyRef.current = false;
              setMicBusy(false);
            }
          }
        }

        if (desiredCamRef.current && !camBusyRef.current) {
          const camPub = room.localParticipant.getTrackPublication(Track.Source.Camera);
          const needsCamFix = reason === "initial" || !isLocalVideoTrackHealthy(camPub);
          if (needsCamFix) {
            camBusyRef.current = true;
            setCamBusy(true);
            try {
              const res = await enableCameraResilient(room, {
                deviceId: cfg.videoInputDeviceId || undefined,
                forceRecreate:
                  reason !== "initial" && Boolean(camPub && !isLocalVideoTrackHealthy(camPub)),
              });
              if (res.clearedStaleDeviceId) {
                clearStaleDevicePreference("video");
              }
            } catch (err) {
              // На мобильном при возврате из фона камера может не успеть освободиться — не ломаем аудио
              if (reason === "initial") {
                onActionError(formatMediaError("camera", err));
              }
            } finally {
              camBusyRef.current = false;
              setCamBusy(false);
            }
          }
        }
      } finally {
        mediaSyncInFlightRef.current = false;
        suppressMediaDeviceErrorRef.current = false;
      }
    },
    [clearStaleDevicePreference, leavingRef, onActionError, pushToast, room, suppressMediaDeviceErrorRef],
  );

  // Применяем настройки Pre-Join при первом подключении и восстанавливаем треки после внешнего реконнекта
  useEffect(() => {
    if (connectionState !== ConnectionState.Connected) return;
    if (!initialAppliedRef.current) {
      initialAppliedRef.current = true;
      void syncDesiredMediaTracks("initial");
    } else {
      void syncDesiredMediaTracks("reconnected");
    }
  }, [connectionState, syncDesiredMediaTracks]);

  // Отслеживаем внутренний реконнект LiveKit, удаленный mute (от хоста) и возврат на экран
  useEffect(() => {
    let foregroundTimer: number | null = null;

    const handleRoomReconnected = () => {
      void syncDesiredMediaTracks("reconnected");
    };

    const handleTrackMuted = (publication: TrackPublication, participant: Participant) => {
      if (!participant.isLocal || publication.source !== Track.Source.Microphone) return;
      const mst = publication.track?.mediaStreamTrack;
      // Если трек жив и вкладка видна — это осознанный mute (пользователем или модератором)
      if (
        room.state === ConnectionState.Connected &&
        document.visibilityState === "visible" &&
        !mediaSyncInFlightRef.current &&
        mst &&
        mst.readyState === "live"
      ) {
        desiredMicRef.current = false;
      } else if (desiredMicRef.current) {
        micRecoveryNeededRef.current = true;
      }
    };

    const handleForeground = () => {
      if (document.visibilityState !== "visible") return;
      void wakeLock.reacquire();
      void room.startAudio().catch(() => {});
      if (room.state !== ConnectionState.Connected) return;
      if (foregroundTimer !== null) {
        window.clearTimeout(foregroundTimer);
      }
      // Небольшая пауза (300ms), чтобы мобильная ОС вернула аудиосессию браузеру после разблокировки
      foregroundTimer = window.setTimeout(() => {
        foregroundTimer = null;
        void syncDesiredMediaTracks("foreground");
      }, 300);
    };

    const handleOnline = () => {
      if (room.state === ConnectionState.Connected) {
        void syncDesiredMediaTracks("online");
      }
    };

    room.on(RoomEvent.Reconnected, handleRoomReconnected);
    room.on(RoomEvent.TrackMuted, handleTrackMuted);
    document.addEventListener("visibilitychange", handleForeground);
    window.addEventListener("pageshow", handleForeground);
    window.addEventListener("online", handleOnline);

    return () => {
      if (foregroundTimer !== null) {
        window.clearTimeout(foregroundTimer);
      }
      room.off(RoomEvent.Reconnected, handleRoomReconnected);
      room.off(RoomEvent.TrackMuted, handleTrackMuted);
      document.removeEventListener("visibilitychange", handleForeground);
      window.removeEventListener("pageshow", handleForeground);
      window.removeEventListener("online", handleOnline);
    };
  }, [room, syncDesiredMediaTracks, wakeLock]);

  // Следим за системным завершением/глушением аудиотрека (GSM-звонок, Siri, блокировка экрана, Bluetooth)
  useEffect(() => {
    if (!micStreamTrack) return;
    let mutedRecoveryTimer: number | null = null;

    const clearMutedTimer = () => {
      if (mutedRecoveryTimer !== null) {
        window.clearTimeout(mutedRecoveryTimer);
        mutedRecoveryTimer = null;
      }
    };

    const handleTrackEnded = () => {
      clearMutedTimer();
      if (leavingRef.current || !desiredMicRef.current) return;
      micRecoveryNeededRef.current = true;
      if (document.visibilityState === "visible" && room.state === ConnectionState.Connected) {
        void syncDesiredMediaTracks("track-ended");
      }
    };

    const handleTrackMute = () => {
      if (leavingRef.current || !desiredMicRef.current) return;
      clearMutedTimer();
      // На iOS/Android ОС может временно заглушить трек (уведомление/Siri/Bluetooth-переключение).
      // Если через 2.5с трек всё ещё заглушён ОС при активном звонке — пересоздаём трек автоматически.
      mutedRecoveryTimer = window.setTimeout(() => {
        mutedRecoveryTimer = null;
        if (
          leavingRef.current ||
          !desiredMicRef.current ||
          room.state !== ConnectionState.Connected
        ) {
          return;
        }
        if (micStreamTrack.readyState === "ended" || micStreamTrack.muted) {
          micRecoveryNeededRef.current = true;
          if (document.visibilityState === "visible") {
            void syncDesiredMediaTracks("track-muted");
          }
        }
      }, 2500);
    };

    const handleTrackUnmute = () => {
      clearMutedTimer();
    };

    micStreamTrack.addEventListener("ended", handleTrackEnded);
    micStreamTrack.addEventListener("mute", handleTrackMute);
    micStreamTrack.addEventListener("unmute", handleTrackUnmute);
    return () => {
      clearMutedTimer();
      micStreamTrack.removeEventListener("ended", handleTrackEnded);
      micStreamTrack.removeEventListener("mute", handleTrackMute);
      micStreamTrack.removeEventListener("unmute", handleTrackUnmute);
    };
  }, [leavingRef, micStreamTrack, room, syncDesiredMediaTracks]);

  // Реакция на подключение/отключение гарнитуры (Bluetooth AirPods / наушники) во время звонка
  useEffect(() => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.addEventListener) return;
    let deviceTimer: number | null = null;
    const handleDeviceChange = () => {
      if (leavingRef.current || !desiredMicRef.current || room.state !== ConnectionState.Connected) {
        return;
      }
      if (deviceTimer !== null) window.clearTimeout(deviceTimer);
      deviceTimer = window.setTimeout(() => {
        deviceTimer = null;
        const pub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
        if (!isLocalAudioTrackHealthy(pub) || pub?.track?.mediaStreamTrack?.muted) {
          micRecoveryNeededRef.current = true;
          if (document.visibilityState === "visible") {
            void syncDesiredMediaTracks("device-change");
          }
        }
      }, 650);
    };
    navigator.mediaDevices.addEventListener("devicechange", handleDeviceChange);
    return () => {
      if (deviceTimer !== null) window.clearTimeout(deviceTimer);
      navigator.mediaDevices.removeEventListener("devicechange", handleDeviceChange);
    };
  }, [leavingRef, room, syncDesiredMediaTracks]);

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

  // Реактивное применение шумоподавления к локальному аудиотреку
  const localMicAudioTrack =
    isMicrophoneEnabled && microphoneTrack?.track
      ? (microphoneTrack.track as LocalAudioTrack)
      : undefined;

  const activeNoiseConfig = mediaConfig.noiseSuppression ?? DEFAULT_NOISE_SUPPRESSION;

  useEffect(() => {
    const manager = noiseManagerRef.current;
    if (!manager) return;
    if (!localMicAudioTrack || !isMicrophoneEnabled) {
      setNoiseBusy(false);
      setProcessedMicTrack(null);
      void manager.dispose();
      return;
    }

    const seq = ++noiseSeqRef.current;
    let cancelled = false;

    const applyNoise = async () => {
      if (activeNoiseConfig.mode === "enhanced") {
        setNoiseBusy(true);
      }
      const res = await manager.apply(localMicAudioTrack, activeNoiseConfig);
      if (cancelled || seq !== noiseSeqRef.current) return;
      setNoiseWarning(res.warning);
      setProcessedMicTrack(
        localMicAudioTrack.getProcessor()?.processedTrack ?? localMicAudioTrack.mediaStreamTrack,
      );
      setNoiseBusy(false);
    };

    void applyNoise();
    return () => {
      cancelled = true;
    };
  }, [
    localMicAudioTrack,
    isMicrophoneEnabled,
    activeNoiseConfig.mode,
    activeNoiseConfig.strength,
  ]);

  useEffect(() => {
    return () => {
      void noiseManagerRef.current?.dispose();
    };
  }, []);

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
          .catch(async (err) => {
            if (desiredMicRef.current && room.state === ConnectionState.Connected) {
              try {
                await enableMicrophoneResilient(room, {
                  deviceId: next.audioInputDeviceId || undefined,
                  noiseSuppression: next.noiseSuppression ?? DEFAULT_NOISE_SUPPRESSION,
                  forceRecreate: true,
                });
                return;
              } catch (fallbackErr) {
                onActionError(formatMediaError("mic", fallbackErr));
                return;
              }
            }
            onActionError(formatMediaError("mic", err));
          });
      }
      if (next.videoInputDeviceId !== mediaConfig.videoInputDeviceId) {
        if (next.videoInputDeviceId) {
          void room
            .switchActiveDevice("videoinput", next.videoInputDeviceId)
            .catch((err) => onActionError(formatMediaError("camera", err)));
        } else if (isCameraEnabled) {
          void enableCameraResilient(room, { forceRecreate: true }).catch((err) =>
            onActionError(formatMediaError("camera", err)),
          );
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
    [isCameraEnabled, mediaConfig, onChangeMediaConfig, onActionError, room],
  );

  const toggleMic = useCallback(async () => {
    if (micBusyRef.current) return;
    micBusyRef.current = true;
    suppressMediaDeviceErrorRef.current = true;
    setMicBusy(true);
    onActionError(null);
    void wakeLock.reacquire();
    void room.startAudio().catch(() => {});

    try {
      const currentPub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
      const currentlyLive = isMicrophoneEnabled && isLocalAudioTrackHealthy(currentPub);
      const nextEnabled = !currentlyLive;

      desiredMicRef.current = nextEnabled;
      if (nextEnabled) {
        const res = await enableMicrophoneResilient(room, {
          deviceId: mediaConfigRef.current.audioInputDeviceId || undefined,
          noiseSuppression:
            mediaConfigRef.current.noiseSuppression ?? DEFAULT_NOISE_SUPPRESSION,
          forceRecreate: Boolean(currentPub && !isLocalAudioTrackHealthy(currentPub)),
        });
        micRecoveryNeededRef.current = false;
        setMicRecoveryPrompt(false);
        if (res.clearedStaleDeviceId) {
          clearStaleDevicePreference("audio");
        }
      } else {
        micRecoveryNeededRef.current = false;
        setMicRecoveryPrompt(false);
        await disableMicrophoneResilient(room);
      }
    } catch (err) {
      setMicRecoveryPrompt(true);
      onActionError(formatMediaError("mic", err));
    } finally {
      micBusyRef.current = false;
      suppressMediaDeviceErrorRef.current = false;
      setMicBusy(false);
    }
  }, [
    clearStaleDevicePreference,
    isMicrophoneEnabled,
    onActionError,
    room,
    suppressMediaDeviceErrorRef,
    wakeLock,
  ]);

  const handleRestartMic = useCallback(async () => {
    if (micBusyRef.current || room.state !== ConnectionState.Connected) return;
    micBusyRef.current = true;
    suppressMediaDeviceErrorRef.current = true;
    setMicBusy(true);
    onActionError(null);
    void wakeLock.reacquire();
    void room.startAudio().catch(() => {});
    desiredMicRef.current = true;

    try {
      const res = await enableMicrophoneResilient(room, {
        deviceId: mediaConfigRef.current.audioInputDeviceId || undefined,
        noiseSuppression:
          mediaConfigRef.current.noiseSuppression ?? DEFAULT_NOISE_SUPPRESSION,
        forceRecreate: true,
      });
      micRecoveryNeededRef.current = false;
      setMicRecoveryPrompt(false);
      if (res.clearedStaleDeviceId) {
        clearStaleDevicePreference("audio");
      }
      pushToast({ message: "Микрофон перезапущен", tone: "success" }, 2800);
    } catch (err) {
      setMicRecoveryPrompt(true);
      onActionError(formatMediaError("mic", err));
    } finally {
      micBusyRef.current = false;
      suppressMediaDeviceErrorRef.current = false;
      setMicBusy(false);
    }
  }, [
    clearStaleDevicePreference,
    onActionError,
    pushToast,
    room,
    suppressMediaDeviceErrorRef,
    wakeLock,
  ]);

  const toggleCamera = useCallback(async () => {
    if (camBusyRef.current) return;
    camBusyRef.current = true;
    setCamBusy(true);
    onActionError(null);
    void wakeLock.reacquire();
    void room.startAudio().catch(() => {});

    try {
      const currentPub = room.localParticipant.getTrackPublication(Track.Source.Camera);
      const currentlyLive = isCameraEnabled && isLocalVideoTrackHealthy(currentPub);
      const nextEnabled = !currentlyLive;

      desiredCamRef.current = nextEnabled;
      if (nextEnabled) {
        const res = await enableCameraResilient(room, {
          deviceId: mediaConfigRef.current.videoInputDeviceId || undefined,
          forceRecreate: Boolean(currentPub && !isLocalVideoTrackHealthy(currentPub)),
        });
        if (res.clearedStaleDeviceId) {
          clearStaleDevicePreference("video");
        }
      } else {
        await disableCameraResilient(room);
      }
    } catch (err) {
      onActionError(formatMediaError("camera", err));
    } finally {
      camBusyRef.current = false;
      setCamBusy(false);
    }
  }, [clearStaleDevicePreference, isCameraEnabled, onActionError, room, wakeLock]);

  const toggleScreenShare = useCallback(async () => {
    if (screenBusy) return;
    setScreenBusy(true);
    onActionError(null);
    try {
      if (isScreenShareEnabled) {
        await withTimeout(localParticipant.setScreenShareEnabled(false), 10_000, "screen-stop");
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
      setScreenBusy(false);
    }
  }, [isScreenShareEnabled, localParticipant, onActionError, screenBusy]);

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
    if (!userToken || !isHost || muteAllBusy) return;
    setMuteAllBusy(true);
    onActionError(null);
    try {
      await api.moderateMeeting(userToken, session.meeting.id, { action: "mute_all" });
      pushToast({ message: "Микрофоны участников выключены", tone: "info", icon: "mute" });
    } catch (err) {
      onActionError(err instanceof Error ? err.message : "Не удалось выключить звук участникам");
    } finally {
      setMuteAllBusy(false);
    }
  }, [isHost, muteAllBusy, onActionError, pushToast, session.meeting.id, userToken]);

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
  }, [bgManager, directCallId, leavingRef, onLeave, room, userToken]);

  useEffect(() => {
    leaveHandlerRef.current = handleLeaveClick;
    return () => {
      if (leaveHandlerRef.current === handleLeaveClick) {
        leaveHandlerRef.current = null;
      }
    };
  }, [handleLeaveClick, leaveHandlerRef]);

  const screenStageRef = useRef<HTMLDivElement | null>(null);
  const videoGridContainerRef = useRef<HTMLDivElement | null>(null);
  const [gridBounds, setGridBounds] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [isScreenFullscreen, setIsScreenFullscreen] = useState(false);
  const [isScreenViewportFallback, setIsScreenViewportFallback] = useState(false);

  const hasActiveScreenShare = Boolean(activeScreenTrack);

  useEffect(() => {
    if (hasActiveScreenShare || viewMode !== "grid") return;
    const el = videoGridContainerRef.current;
    if (!el) return;

    const updateBounds = () => {
      const rect = el.getBoundingClientRect();
      const nextW = Math.floor(rect.width);
      const nextH = Math.floor(rect.height);
      setGridBounds((prev) =>
        prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH },
      );
    };

    updateBounds();

    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", updateBounds);
      return () => window.removeEventListener("resize", updateBounds);
    }

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const nextW = Math.floor(entry.contentRect.width);
      const nextH = Math.floor(entry.contentRect.height);
      setGridBounds((prev) =>
        prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH },
      );
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasActiveScreenShare, viewMode]);

  useEffect(() => {
    const syncFullscreenState = () => {
      const doc = document as Document & { webkitFullscreenElement?: Element | null };
      const fsEl = document.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
      if (fsEl && screenStageRef.current && fsEl === screenStageRef.current) {
        setIsScreenFullscreen(true);
        setIsScreenViewportFallback(false);
      } else {
        setIsScreenFullscreen((prev) => (isScreenViewportFallback ? prev : false));
      }
    };

    document.addEventListener("fullscreenchange", syncFullscreenState);
    document.addEventListener("webkitfullscreenchange", syncFullscreenState as EventListener);
    return () => {
      document.removeEventListener("fullscreenchange", syncFullscreenState);
      document.removeEventListener("webkitfullscreenchange", syncFullscreenState as EventListener);
    };
  }, [isScreenViewportFallback]);

  useEffect(() => {
    if (!isScreenViewportFallback) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setIsScreenViewportFallback(false);
        setIsScreenFullscreen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isScreenViewportFallback]);

  useEffect(() => {
    if (hasActiveScreenShare) return;
    setIsScreenViewportFallback(false);
    setIsScreenFullscreen(false);
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
    };
    const fsEl = document.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
    if (fsEl && screenStageRef.current && fsEl === screenStageRef.current) {
      if (document.exitFullscreen) {
        void document.exitFullscreen().catch(() => {});
      } else if (doc.webkitExitFullscreen) {
        void Promise.resolve(doc.webkitExitFullscreen()).catch(() => {});
      }
    }
  }, [hasActiveScreenShare]);

  const toggleScreenFullscreen = useCallback(async () => {
    const el = screenStageRef.current as
      | (HTMLDivElement & { webkitRequestFullscreen?: () => Promise<void> | void })
      | null;
    if (!el) return;

    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
    };
    const fsEl = document.fullscreenElement ?? doc.webkitFullscreenElement ?? null;

    if (fsEl === el) {
      try {
        if (document.exitFullscreen) {
          await document.exitFullscreen();
        } else if (doc.webkitExitFullscreen) {
          await Promise.resolve(doc.webkitExitFullscreen());
        }
      } catch {
        // ignore
      }
      setIsScreenFullscreen(false);
      setIsScreenViewportFallback(false);
      return;
    }

    if (isScreenViewportFallback) {
      setIsScreenViewportFallback(false);
      setIsScreenFullscreen(false);
      return;
    }

    try {
      if (typeof el.requestFullscreen === "function") {
        await el.requestFullscreen();
        setIsScreenFullscreen(true);
        setIsScreenViewportFallback(false);
        return;
      }
      if (typeof el.webkitRequestFullscreen === "function") {
        await Promise.resolve(el.webkitRequestFullscreen());
        setIsScreenFullscreen(true);
        setIsScreenViewportFallback(false);
        return;
      }
    } catch {
      // Fallback to viewport-wide fullscreen overlay (e.g. iOS Safari / restricted iframe)
    }

    setIsScreenViewportFallback(true);
    setIsScreenFullscreen(true);
  }, [isScreenViewportFallback]);

  useEffect(() => {
    if (isMinimized) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || e.defaultPrevented) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (mediaModalOpen || inviteModalOpen || getOpenModalCount() > 0) return;

      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable ||
          Boolean(target.closest?.("input, textarea, select, [contenteditable='true']")))
      ) {
        return;
      }

      const code = e.code;
      const key = e.key.toLowerCase();

      if (code === "KeyM" || key === "m") {
        if (!micBusy && connectionState === ConnectionState.Connected) {
          e.preventDefault();
          void toggleMic();
        }
      } else if (code === "KeyV" || key === "v") {
        if (!camBusy && connectionState === ConnectionState.Connected) {
          e.preventDefault();
          void toggleCamera();
        }
      } else if (code === "KeyH" || key === "h") {
        if (connectionState === ConnectionState.Connected) {
          e.preventDefault();
          toggleRaiseHand();
        }
      } else if (code === "KeyC" || key === "c") {
        e.preventDefault();
        setRightPanel((prev) => (prev === "chat" ? null : "chat"));
      } else if (code === "KeyP" || key === "p") {
        e.preventDefault();
        setRightPanel((prev) => (prev === "participants" ? null : "participants"));
      } else if (code === "KeyA" || key === "a") {
        e.preventDefault();
        setRightPanel((prev) => (prev === "plushkin" ? null : "plushkin"));
      } else if (code === "KeyS" || key === "s") {
        if (!screenBusy && connectionState === ConnectionState.Connected) {
          e.preventDefault();
          void toggleScreenShare();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    isMinimized,
    mediaModalOpen,
    inviteModalOpen,
    micBusy,
    camBusy,
    screenBusy,
    connectionState,
    toggleMic,
    toggleCamera,
    toggleRaiseHand,
    toggleScreenShare,
  ]);

  const gridLayout = useMemo(
    () => computeVideoGridLayout(gridBounds.width, gridBounds.height, visibleCameraTracks.length, 12),
    [gridBounds.height, gridBounds.width, visibleCameraTracks.length],
  );

  const gridTileStyle = useMemo<CSSProperties | undefined>(
    () =>
      gridLayout
        ? {
            width: `${gridLayout.tileWidth}px`,
            height: `${gridLayout.tileHeight}px`,
          }
        : undefined,
    [gridLayout],
  );

  const isCompactGridTile = gridLayout
    ? gridLayout.tileWidth < 300 || gridLayout.tileHeight < 180
    : visibleCameraTracks.length > 4;

  const aiActive = Boolean(activeAgent && activeAgent.status !== "disconnected");
  const togglePopover = (target: Exclude<OpenPopover, null>) =>
    setOpenPopover((prev) => (prev === target ? null : target));

  return (
    <>
      {/* Аудио всех удаленных участников + звук расшаренного экрана — всегда активно, даже в свёрнутом режиме */}
      <RoomAudioRenderer />

      {isMinimized && onExpand && (
        <MinimizedCallOverlay
          title={meetingTitle}
          callStartedAt={callStartedAt}
          connectionState={connectionState}
          reconnectPhase={reconnectPhase}
          participantCount={participants.length}
          recordingActive={recordingActive}
          isMicrophoneEnabled={isMicrophoneEnabled}
          isCameraEnabled={isCameraEnabled}
          micBusy={micBusy}
          camBusy={camBusy}
          screenTracks={screenTracks}
          cameraTracks={cameraTracks}
          desktopHeaderSlot={desktopHeaderSlot}
          mobileHeaderSlot={mobileHeaderSlot}
          onToggleMicrophone={() => void toggleMic()}
          onToggleCamera={() => void toggleCamera()}
          onExpand={onExpand}
          onLeave={() => void handleLeaveClick()}
        />
      )}

      <div
        style={isMinimized ? undefined : { backgroundColor: "#18191B" }}
        className={
          isMinimized
            ? "hidden"
            : "flex h-[100dvh] pt-safe pb-safe flex-col bg-[#18191B] text-zinc-100 select-none"
        }
      >
        {/* Верхняя панель (minimalist header matching reference) */}
        <header className="lsm-cinema-dark relative z-30 flex h-14 shrink-0 items-center justify-between gap-2 sm:gap-3 bg-[#18191B] px-3 sm:px-5">
          {/* Левая часть: свернуть + иконка встречи + название + статусные бейджи */}
          <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2.5 overflow-hidden">
            {canMinimize && onMinimize && (
              <button
                type="button"
                data-testid="minimize-call-btn"
                onClick={() => {
                  setOpenPopover(null);
                  setRecordingMenuOpen(false);
                  onMinimize();
                }}
                title="Свернуть созвон (перейти к чатам и встречам)"
                aria-label="Свернуть созвон"
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.06] px-2 sm:px-2.5 text-xs font-medium text-zinc-200 hover:bg-white/[0.14] hover:text-white transition cursor-pointer"
              >
                <Minimize2 className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Свернуть</span>
              </button>
            )}
            <Briefcase className="hidden sm:block h-4 w-4 shrink-0 text-[#5B9BF8] fill-[#5B9BF8]/25" />
          <h1 className="truncate text-[14px] sm:text-[15px] font-semibold tracking-tight text-white">
            {meetingTitle}
          </h1>

          {/* Статус WebRTC-соединения */}
          {reconnectPhase === "offline" ? (
            <span
              data-testid="rtc-status"
              data-connection-phase="offline"
              title="Нет сети"
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-rose-500/15 px-2 sm:px-2.5 py-0.5 text-xs font-medium text-rose-300"
            >
              <WifiOff className="h-3 w-3" />
              <span className="hidden sm:inline">Нет сети</span>
            </span>
          ) : connectionState === ConnectionState.Connected && reconnectPhase !== "reconnecting" ? (
            <span
              data-testid="rtc-status"
              data-connection-phase={reconnectPhase}
              title="Подключено"
              className="inline-flex shrink-0 items-center gap-1 text-emerald-400"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400/90" />
              <span className="sr-only">Подключено</span>
            </span>
          ) : reconnectPhase === "reconnecting" ||
            connectionState === ConnectionState.Reconnecting ||
            connectionState === ConnectionState.Connecting ? (
            <span
              data-testid="rtc-status"
              data-connection-phase={reconnectPhase}
              title={
                connectionState === ConnectionState.Reconnecting || reconnectPhase === "reconnecting"
                  ? "Переподключение..."
                  : "Подключение..."
              }
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-amber-500/15 px-2 sm:px-2.5 py-0.5 text-xs font-medium text-amber-300"
            >
              <RefreshCw className="h-3 w-3 animate-spin" />
              <span className="hidden sm:inline">
                {connectionState === ConnectionState.Reconnecting || reconnectPhase === "reconnecting"
                  ? "Переподключение..."
                  : "Подключение..."}
              </span>
            </span>
          ) : (
            <span
              data-testid="rtc-status"
              data-connection-phase={reconnectPhase}
              title="Отключено"
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-rose-500/15 px-2 sm:px-2.5 py-0.5 text-xs font-medium text-rose-300"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />
              <span className="hidden sm:inline">Отключено</span>
            </span>
          )}

          {/* Индикатор активного удержания экрана (Wake Lock) */}
          <span
            data-testid="wake-lock-status"
            data-wake-lock-active={wakeLock.active ? "true" : "false"}
            data-wake-lock-mode={wakeLock.mode}
            title={
              wakeLock.active
                ? "Экран не погаснет во время звонка"
                : "Удержание экрана активируется при взаимодействии"
            }
            className={`hidden sm:inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] ${
              wakeLock.active
                ? "bg-amber-400/10 text-amber-300/90"
                : "text-zinc-500"
            }`}
          >
            <Sun className="h-3 w-3" />
            <span className="sr-only">
              {wakeLock.active ? "Экран удерживается активным" : "Удержание экрана не активно"}
            </span>
          </span>

          {directCallRinging && participants.length < 2 && (
            <span
              data-testid="direct-call-ringing-badge"
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-sky-500/15 px-2.5 py-0.5 text-xs font-medium text-sky-300 animate-pulse"
            >
              <Phone className="h-3 w-3" />
              <span className="hidden sm:inline">Вызов собеседника...</span>
              <span className="sm:hidden">Вызов...</span>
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
              data-testid="unlock-audio-btn-header"
              className="hidden sm:inline-flex shrink-0 items-center gap-1.5 rounded-full bg-amber-500 px-3 py-1 text-xs font-semibold text-zinc-950 hover:bg-amber-400 transition cursor-pointer"
            >
              <Volume2 className="h-3.5 w-3.5" />
              Включить звук
            </button>
          )}
        </div>

        {/* Правая часть: таймер | участники + чат | запись + ссылка | настройки */}
        <div className="flex shrink-0 items-center gap-0.5 sm:gap-1 text-zinc-200">
          {/* Изолированный таймер звонка */}
          <CallDurationBadge startedAt={callStartedAt} />

          <span className="hidden sm:block mx-1.5 h-4 w-px bg-white/12" aria-hidden="true" />

          {/* Позвонить и добавить участника */}
          {isEmployee && userToken && (
            <button
              type="button"
              data-testid="invite-to-call-btn"
              onClick={() => setInviteModalOpen(true)}
              title="Позвонить коллеге и добавить в созвон"
              aria-label="Позвонить коллеге и добавить в созвон"
              className={`relative inline-flex h-8 sm:h-9 items-center gap-1.5 rounded-lg px-1.5 sm:px-2 text-[13px] font-medium transition cursor-pointer ${
                inviteModalOpen || ringingInvites.length > 0
                  ? "bg-sky-500/20 text-sky-300 hover:bg-sky-500/30"
                  : "text-zinc-200 hover:bg-white/[0.08]"
              }`}
            >
              <UserPlus className="h-[18px] w-[18px]" />
              <span className="hidden md:inline">Позвонить</span>
              {ringingInvites.length > 0 && (
                <span className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-sky-500 px-1 text-[10px] font-bold text-white animate-pulse">
                  {ringingInvites.length}
                </span>
              )}
            </button>
          )}

          {/* Участники */}
          <button
            type="button"
            data-testid="participant-count"
            onClick={() =>
              setRightPanel((prev) => (prev === "participants" ? null : "participants"))
            }
            title="Участники (P)"
            className={`relative inline-flex h-8 sm:h-9 items-center gap-1 sm:gap-1.5 rounded-lg px-1.5 sm:px-2 text-[13px] font-medium transition cursor-pointer ${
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
            title="Чат (C)"
            aria-label="Чат"
            className={`inline-flex h-8 w-8 sm:h-9 sm:w-9 items-center justify-center rounded-lg transition cursor-pointer ${
              rightPanel === "chat"
                ? "bg-white/14 text-white"
                : "text-zinc-200 hover:bg-white/[0.08]"
            }`}
          >
            <MessageCircle className="h-[18px] w-[18px]" />
          </button>

          {/* ИИ-агент Плюшкин */}
          <button
            type="button"
            data-testid="toggle-plushkin-btn"
            onClick={() => setRightPanel((prev) => (prev === "plushkin" ? null : "plushkin"))}
            title={
              activeAgent
                ? `Плюшкин (${activeAgent.mode === "active_voice" ? "Активный" : "Постобработка"}) (A)`
                : "ИИ-агент Плюшкин (A)"
            }
            aria-label="ИИ-агент Плюшкин"
            className={`relative inline-flex h-8 sm:h-9 items-center gap-1.5 rounded-lg px-1.5 sm:px-2 text-xs font-medium transition cursor-pointer ${
              rightPanel === "plushkin"
                ? "bg-violet-500/30 text-violet-100 ring-1 ring-violet-400/40"
                : activeAgent
                  ? "bg-violet-500/18 text-violet-200 hover:bg-violet-500/28"
                  : "text-zinc-200 hover:bg-white/[0.08]"
            }`}
          >
            <Bot className="h-[18px] w-[18px]" />
            <span className="hidden md:inline">Плюшкин</span>
            {activeAgent && (
              <span
                className={`h-2 w-2 rounded-full ${
                  activeAgent.status === "speaking" || activeAgent.status === "thinking"
                    ? "bg-fuchsia-400 animate-ping"
                    : "bg-emerald-400"
                }`}
              />
            )}
          </button>

          <span className="hidden sm:block mx-1.5 h-4 w-px bg-white/12" aria-hidden="true" />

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
                className={`inline-flex h-8 w-8 sm:h-9 sm:w-9 items-center justify-center rounded-lg transition cursor-pointer disabled:opacity-40 ${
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
                  className="animate-lsm-popover absolute right-0 top-11 z-50 w-64 max-w-[calc(100vw-1rem)] rounded-xl border border-white/12 bg-[#1e2229]/95 p-2 shadow-2xl backdrop-blur-xl"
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
            className={`inline-flex h-8 w-8 sm:h-9 sm:w-9 items-center justify-center rounded-lg transition cursor-pointer ${
              copied
                ? "bg-emerald-500/20 text-emerald-400"
                : "text-zinc-200 hover:bg-white/[0.08]"
            }`}
          >
            {copied ? <Check className="h-[18px] w-[18px]" /> : <Link2 className="h-[18px] w-[18px]" />}
          </button>

          <span className="hidden sm:block mx-1.5 h-4 w-px bg-white/12" aria-hidden="true" />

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
            className={`relative inline-flex h-8 w-8 sm:h-9 sm:w-9 items-center justify-center rounded-lg transition cursor-pointer ${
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

      {/* Баннер разблокировки звука собеседников (актуально для iOS Safari после возврата из фона/реконнекта) */}
      {!canPlayAudio && connectionState === ConnectionState.Connected && (
        <div
          data-testid="unlock-audio-banner"
          className="mx-3 sm:mx-5 mb-2 flex items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-950/75 px-3.5 py-2 text-xs text-amber-100 shrink-0"
        >
          <span className="inline-flex items-center gap-2">
            <Volume2 className="h-4 w-4 shrink-0 text-amber-400" />
            <span>Браузер приостановил звук собеседников</span>
          </span>
          <button
            {...startAudioProps}
            data-testid="unlock-audio-btn"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-amber-500 px-3 py-1 text-xs font-semibold text-zinc-950 hover:bg-amber-400 transition cursor-pointer"
          >
            <Volume2 className="h-3.5 w-3.5" />
            Включить звук
          </button>
        </div>
      )}

      {/* Баннер переподключения / потери сети */}
      {(reconnectPhase === "reconnecting" ||
        reconnectPhase === "offline" ||
        reconnectPhase === "duplicate" ||
        (connectionState !== ConnectionState.Connected && reconnectPhase === "disconnected")) && (
        <div
          data-testid="reconnect-banner"
          data-reconnect-phase={reconnectPhase}
          role="status"
          className={`lsm-cinema-dark mx-3 sm:mx-5 mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-xs shrink-0 ${
            reconnectPhase === "offline" || reconnectPhase === "duplicate"
              ? "border-rose-500/35 bg-rose-950/75 text-rose-100"
              : "border-amber-500/35 bg-amber-950/70 text-amber-100"
          }`}
        >
            <span className="inline-flex items-center gap-2">
              {reconnectPhase === "offline" ? (
                <WifiOff className="h-4 w-4 shrink-0 text-rose-400" />
              ) : (
                <RefreshCw
                  className={`h-4 w-4 shrink-0 ${
                    reconnectPhase === "reconnecting" || reconnectBusy
                      ? "animate-spin text-amber-300"
                      : "text-rose-300"
                  }`}
                />
              )}
              <span>
                {reconnectMessage ||
                  (reconnectPhase === "offline"
                    ? "Нет подключения к интернету — переподключимся автоматически при появлении сети."
                    : reconnectPhase === "reconnecting"
                      ? reconnectAttempt > 0
                        ? `Связь прервалась — автоматическое переподключение (попытка ${reconnectAttempt})…`
                        : "Восстанавливаем соединение со звонком…"
                      : "Соединение прервано.")}
              </span>
            </span>
            <button
              type="button"
              data-testid="manual-reconnect-btn"
              onClick={onManualReconnect}
              disabled={reconnectBusy}
              className="inline-flex items-center gap-1.5 rounded-full bg-sky-600 px-3 py-1 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50 transition cursor-pointer"
            >
              <RefreshCw className={`h-3 w-3 ${reconnectBusy ? "animate-spin" : ""}`} />
              {reconnectPhase === "duplicate" ? "Вернуть звонок сюда" : "Переподключиться"}
            </button>
          </div>
        )}

      {/* Ошибка действия / медиаустройств */}
      {actionError && (
        <div
          role="alert"
          data-testid="call-action-error"
          className="lsm-cinema-dark mx-3 sm:mx-5 mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-500/30 bg-rose-950/80 px-3.5 py-2 text-xs text-rose-200 shrink-0"
        >
          <span className="inline-flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
            {actionError}
          </span>
          <div className="flex items-center gap-2">
            {micRecoveryPrompt && connectionState === ConnectionState.Connected && (
              <button
                type="button"
                data-testid="retry-mic-btn"
                disabled={micBusy}
                onClick={() => void handleRestartMic()}
                className="inline-flex items-center gap-1 rounded-full bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-500 disabled:opacity-50 transition cursor-pointer"
              >
                <Mic className="h-3 w-3" />
                {micBusy ? "Включаем..." : "Повторить"}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setMicRecoveryPrompt(false);
                onActionError(null);
              }}
              className="text-rose-300 hover:text-white underline cursor-pointer"
            >
              Скрыть
            </button>
          </div>
        </div>
      )}

      {/* Центральная область: видеосцена + опциональная правая панель (Чат / Участники) */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
        {/* Видеосцена */}
        <div
          className="lsm-cinema-dark flex relative flex-1 min-w-0 flex-col bg-[#18191B] px-3 sm:px-5 py-2 gap-3 overflow-hidden"
        >
          <CallToastStack toasts={toasts} />
          <CallReactionsLayer reactions={floatingReactions} />

          {activeScreenTrack ? (
            <div className="flex flex-1 min-h-0 flex-col gap-3">
              <div
                ref={screenStageRef}
                onDoubleClick={() => void toggleScreenFullscreen()}
                data-testid="screen-share-stage"
                data-fullscreen={isScreenFullscreen ? "true" : "false"}
                className={`lsm-screen-stage flex items-center justify-center overflow-hidden ${
                  isScreenViewportFallback
                    ? "fixed inset-0 z-50 rounded-none bg-black ring-0"
                    : isScreenFullscreen
                      ? "relative flex-1 min-h-0 rounded-none bg-black ring-0"
                      : "relative flex-1 min-h-0 rounded-2xl bg-[#111214] ring-1 ring-white/10"
                }`}
              >
                <TrackRefContext.Provider value={activeScreenTrack}>
                  <VideoTrack
                    trackRef={activeScreenTrack}
                    className="lsm-video-contain h-full w-full object-contain"
                  />
                </TrackRefContext.Provider>
                <div className="pointer-events-none absolute left-3.5 top-3.5 z-20 inline-flex items-center gap-1.5 rounded-lg bg-[#18191B]/80 px-3 py-1.5 text-xs font-medium text-sky-200 backdrop-blur-md">
                  <Monitor className="h-3.5 w-3.5 text-sky-400" />
                  Экран:{" "}
                  {activeScreenTrack.participant.name || activeScreenTrack.participant.identity}
                </div>
                <button
                  type="button"
                  data-testid="screen-share-fullscreen-btn"
                  data-fullscreen={isScreenFullscreen ? "true" : "false"}
                  onClick={(e) => {
                    e.stopPropagation();
                    void toggleScreenFullscreen();
                  }}
                  title={
                    isScreenFullscreen
                      ? "Выйти из полноэкранного режима"
                      : "Развернуть показ экрана на весь экран"
                  }
                  aria-label={
                    isScreenFullscreen
                      ? "Выйти из полноэкранного режима"
                      : "Развернуть показ экрана на весь экран"
                  }
                  className="absolute bottom-3.5 right-3.5 z-20 inline-flex items-center gap-1.5 rounded-lg bg-[#18191B]/80 px-2.5 py-1.5 text-xs font-medium text-zinc-100 ring-1 ring-white/15 backdrop-blur-md transition hover:bg-[#25272A] cursor-pointer"
                >
                  {isScreenFullscreen ? (
                    <>
                      <Minimize2 className="h-3.5 w-3.5" />
                      <span className="hidden sm:inline">Свернуть</span>
                    </>
                  ) : (
                    <>
                      <Maximize2 className="h-3.5 w-3.5" />
                      <span className="hidden sm:inline">На весь экран</span>
                    </>
                  )}
                </button>
              </div>

              <div className="lsm-scroll flex h-28 shrink-0 gap-2.5 overflow-x-auto pb-1">
                {cameraTracks.map((trackRef) => (
                  <CallParticipantTile
                    key={`${trackRef.participant.identity}-${trackRef.source}`}
                    trackRef={trackRef}
                    isHandRaised={raisedHands.has(trackRef.participant.identity)}
                    recentReaction={recentReactions[trackRef.participant.identity]}
                    isClownTarget={clownTarget?.identity === trackRef.participant.identity}
                    compact
                    className="h-full aspect-video shrink-0"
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
                fit="contain"
                className="flex-1 min-h-0"
              />

              {otherCameraTracks.length > 0 && (
                <div className="lsm-scroll flex h-28 shrink-0 gap-2.5 overflow-x-auto pb-1">
                  {otherCameraTracks.map((trackRef) => (
                    <CallParticipantTile
                      key={`${trackRef.participant.identity}-${trackRef.source}`}
                      trackRef={trackRef}
                      isHandRaised={raisedHands.has(trackRef.participant.identity)}
                      recentReaction={recentReactions[trackRef.participant.identity]}
                      isClownTarget={clownTarget?.identity === trackRef.participant.identity}
                      compact
                      className="h-full aspect-video shrink-0"
                    />
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div
              ref={videoGridContainerRef}
              data-testid="video-grid"
              className="flex flex-1 min-h-0 w-full flex-wrap content-center items-center justify-center gap-3 overflow-hidden"
            >
              {visibleCameraTracks.map((trackRef) => (
                <CallParticipantTile
                  key={`${trackRef.participant.identity}-${trackRef.source}`}
                  trackRef={trackRef}
                  isHandRaised={raisedHands.has(trackRef.participant.identity)}
                  recentReaction={recentReactions[trackRef.participant.identity]}
                  isClownTarget={clownTarget?.identity === trackRef.participant.identity}
                  compact={isCompactGridTile}
                  style={gridTileStyle}
                  className={gridLayout ? "shrink-0" : "aspect-video w-full max-w-2xl"}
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
          <aside className="fixed inset-0 z-40 pt-safe pb-safe sm:pt-0 sm:pb-0 sm:static sm:z-auto animate-lsm-slide-in-right flex w-full sm:max-w-sm shrink-0 flex-col border-l border-white/[0.08] bg-[#1E2023]">
            <ChatPanel
              conversationId={session.meeting.conversationId}
              token={session.chatToken}
              isEmployee={isEmployee}
              currentUserId={currentUserId}
              currentUserName={session.participant.displayName}
              onMobileBack={() => setRightPanel(null)}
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
                    detail: ev.detail ?? null,
                  });
                }
              }}
            />
          </aside>
        )}

        {/* Правая панель: ИИ-агент Плюшкин */}
        {rightPanel === "plushkin" && (
          <div className="fixed inset-0 z-40 flex pt-safe pb-safe sm:pt-0 sm:pb-0 bg-[#17212b] sm:bg-transparent sm:static sm:z-auto sm:shrink-0 animate-lsm-slide-in-right">
            <PlushkinDrawer
              open={true}
              onClose={() => setRightPanel(null)}
              meetingId={session.meeting.id}
              meetingTitle={meetingTitle}
              authToken={session.chatToken}
              mutationToken={userToken}
              canManageInsights={isEmployee}
              isHost={isHost}
              agents={agents}
              activeAgent={activeAgent}
              agentBusy={agentBusy}
              onInviteAgent={onInviteAgentWithMode}
              onSwitchMode={onSwitchAgentMode}
              onDisconnectAgent={onDisconnectAgent}
              onStopSpeech={onStopAgentSpeech}
              agentVoiceMuted={agentVoiceMuted}
              onToggleAgentVoiceMuted={onToggleAgentVoiceMuted}
              isAgentPlayingAudio={isAgentPlayingAudio}
              sttMode={sttMode}
              onChangeSttMode={onChangeSttMode}
              sttStatus={sttStatus}
              interimCaption={interimCaption}
              interimWakeDetected={interimWakeDetected}
              segments={transcriptSegments}
              latestHeartbeat={latestHeartbeat}
              toolLogs={toolLogs}
              toolProgress={toolProgress}
              insights={meetingInsights}
              talkTime={speakerTalkTime}
              onInsightsChange={onInsightsChange}
              onRefreshInsights={onRefreshInsights}
              onSendManualUtterance={onSendManualUtterance}
              ttsEngine={plushkinTtsEngine}
              ttsVoice={plushkinTtsVoice}
              canChangeVoice={canChangePlushkinVoice}
              voiceChanging={plushkinVoiceChanging}
              onChangeVoice={onChangePlushkinVoice}
            />
          </div>
        )}

        {/* Правая панель: Участники */}
        {rightPanel === "participants" && (
          <aside
            data-testid="participants-panel"
            className="fixed inset-0 z-40 pt-safe pb-safe sm:pt-0 sm:pb-0 sm:static sm:z-auto animate-lsm-slide-in-right flex w-full sm:max-w-xs shrink-0 flex-col border-l border-white/[0.08] bg-[#1E2023]"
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
              {isEmployee && userToken && (
                <button
                  type="button"
                  data-testid="participants-invite-call-btn"
                  onClick={() => setInviteModalOpen(true)}
                  className="mb-2 flex w-full items-center justify-center gap-2 rounded-xl bg-sky-600/90 hover:bg-sky-500 px-3 py-2 text-xs font-semibold text-white transition cursor-pointer"
                >
                  <UserPlus className="h-3.5 w-3.5" />
                  Позвонить и добавить коллегу
                </button>
              )}

              {ringingInvites.length > 0 && (
                <div className="mb-2 space-y-1 rounded-xl border border-sky-500/25 bg-sky-500/[0.07] p-2">
                  <div className="px-1 text-[10px] font-semibold uppercase tracking-wider text-sky-400">
                    Дозвон ({ringingInvites.length})
                  </div>
                  {ringingInvites.map((inv) => (
                    <div
                      key={inv.id}
                      className="flex items-center justify-between gap-2 rounded-lg bg-white/[0.04] px-2.5 py-1.5"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <PhoneCall className="h-3.5 w-3.5 shrink-0 text-sky-400 animate-pulse" />
                        <span className="truncate text-xs text-zinc-100">{inv.inviteeName}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleCancelCallInvite(inv.id)}
                        title="Отменить дозвон"
                        className="rounded-md p-1 text-rose-300 hover:bg-rose-500/20 transition cursor-pointer"
                      >
                        <PhoneOff className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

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
                  disabled={muteAllBusy || connectionState !== ConnectionState.Connected}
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

      {/* Нижняя панель управления (адаптивна под 360px+ мобильные и desktop) */}
      <footer
        ref={bottomBarRef}
        className="lsm-cinema-dark relative flex shrink-0 items-end justify-center sm:justify-between gap-2 bg-[#18191B] px-2 sm:px-7 pb-3.5 sm:pb-4 pt-2.5 sm:pt-3"
      >
        {/* Левая группа: Поднять руку, Реакция */}
        <div className="flex items-center gap-1.5 sm:gap-6">
          {/* Поднять руку */}
          <div className="flex flex-col items-center gap-1.5">
            <button
              type="button"
              data-testid="raise-hand-btn"
              data-active={handRaised ? "true" : "false"}
              aria-pressed={handRaised}
              onClick={toggleRaiseHand}
              disabled={connectionState !== ConnectionState.Connected}
              title={handRaised ? "Опустить руку (H)" : "Поднять руку (H)"}
              aria-label={handRaised ? "Опустить руку" : "Поднять руку"}
              className={`flex h-10 w-10 sm:h-12 sm:w-12 items-center justify-center rounded-full transition active:scale-95 disabled:opacity-40 cursor-pointer ${
                handRaised
                  ? "bg-amber-500 text-zinc-950 hover:bg-amber-400"
                  : "bg-[#36383B] text-white hover:bg-[#44474B]"
              }`}
            >
              <Hand className="h-4 w-4 sm:h-5 sm:w-5" />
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
                className="animate-lsm-popover absolute bottom-full left-0 z-50 mb-3 flex items-center gap-1 rounded-full border border-white/15 bg-[#25272A] px-2.5 py-1.5 shadow-2xl shadow-black/80"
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
              className={`flex h-10 w-10 sm:h-12 sm:w-12 items-center justify-center rounded-full transition active:scale-95 disabled:opacity-40 cursor-pointer ${
                openPopover === "reactions"
                  ? "bg-[#4A4D52] text-white ring-1 ring-white/20"
                  : "bg-[#36383B] text-white hover:bg-[#44474B]"
              }`}
            >
              <SmilePlus className="h-4 w-4 sm:h-5 sm:w-5" />
            </button>
            <span className="hidden sm:block text-[11px] font-normal text-zinc-300 whitespace-nowrap">
              Реакция
            </span>
          </div>
        </div>

        {/* Центральная группа: Микрофон (пилюля + шеврон), Камера (пилюля + шеврон), Демонстрация, Покинуть */}
        <div className="flex items-center gap-1.5 sm:gap-6">
          {/* Микрофон */}
          <div className="relative flex flex-col items-center gap-1.5">
            <MicSettingsPopover
              open={openPopover === "mic"}
              onClose={() => setOpenPopover(null)}
              config={mediaConfig}
              onChangeConfig={handleModalConfigChange}
              micEnabled={isMicrophoneEnabled}
              micStreamTrack={micStreamTrack}
              noiseBusy={noiseBusy}
              noiseWarning={noiseWarning}
              micBusy={micBusy}
              onRestartMic={() => void handleRestartMic()}
              onOpenFullSettings={() => setMediaModalOpen(true)}
            />

            <div className="relative">
              <button
                type="button"
                data-testid="toggle-mic"
                data-active={isMicrophoneEnabled ? "true" : "false"}
                aria-pressed={isMicrophoneEnabled}
                onClick={toggleMic}
                disabled={micBusy || connectionState !== ConnectionState.Connected}
                title={isMicrophoneEnabled ? "Выключить микрофон (M)" : "Включить микрофон (M)"}
                className={`relative inline-flex h-11 sm:h-12 items-center gap-1.5 sm:gap-2.5 rounded-full px-2.5 sm:px-3.5 transition active:scale-95 disabled:opacity-40 cursor-pointer ${
                  isMicrophoneEnabled
                    ? "bg-[#36383B] text-white hover:bg-[#44474B]"
                    : "bg-rose-500/20 text-rose-200 ring-1 ring-rose-500/40 hover:bg-rose-500/30"
                }`}
              >
                {isMicrophoneEnabled ? (
                  <Mic className="h-[17px] w-[17px] sm:h-[18px] sm:w-[18px] text-white" />
                ) : (
                  <MicOff className="h-[17px] w-[17px] sm:h-[18px] sm:w-[18px] text-rose-200" />
                )}
                <span className="sr-only">
                  {isMicrophoneEnabled ? "Микрофон вкл" : "Микрофон выкл"}
                </span>

                {/* Визуальный переключатель (toggle switch) как на референсе */}
                <span
                  aria-hidden="true"
                  className={`inline-flex h-[16px] w-[28px] sm:h-[18px] sm:w-[34px] items-center rounded-full p-0.5 transition-colors ${
                    isMicrophoneEnabled
                      ? "justify-end border border-emerald-400 bg-emerald-500"
                      : "justify-start border border-white/75 bg-transparent"
                  }`}
                >
                  <span className="h-2.5 w-2.5 sm:h-3 sm:w-3 rounded-full bg-white shadow-sm" />
                </span>

                {/* Компактный скрытый/тонкий индикатор уровня микрофона (для live-фидбека и E2E) */}
                <MicLevelMeter track={micStreamTrack} enabled={isMicrophoneEnabled} />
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
                className={`absolute -bottom-0.5 -left-1 flex h-[20px] w-[20px] sm:h-[22px] sm:w-[22px] items-center justify-center rounded-full border-2 border-[#18191B] transition cursor-pointer ${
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
              micLevel={IDLE_AUDIO_LEVEL}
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
                disabled={camBusy || connectionState !== ConnectionState.Connected}
                title={isCameraEnabled ? "Выключить камеру (V)" : "Включить камеру (V)"}
                className={`inline-flex h-11 sm:h-12 items-center gap-1.5 sm:gap-2.5 rounded-full px-2.5 sm:px-3.5 transition active:scale-95 disabled:opacity-40 cursor-pointer ${
                  isCameraEnabled
                    ? "bg-[#36383B] text-white hover:bg-[#44474B]"
                    : "bg-rose-500/20 text-rose-200 ring-1 ring-rose-500/40 hover:bg-rose-500/30"
                }`}
              >
                {isCameraEnabled ? (
                  <Video className="h-[17px] w-[17px] sm:h-[18px] sm:w-[18px] text-white" />
                ) : (
                  <VideoOff className="h-[17px] w-[17px] sm:h-[18px] sm:w-[18px] text-rose-200" />
                )}
                <span className="sr-only">
                  {isCameraEnabled ? "Камера вкл" : "Включить камеру"}
                </span>

                {/* Визуальный переключатель (toggle switch) */}
                <span
                  aria-hidden="true"
                  className={`inline-flex h-[16px] w-[28px] sm:h-[18px] sm:w-[34px] items-center rounded-full p-0.5 transition-colors ${
                    isCameraEnabled
                      ? "justify-end border border-emerald-400 bg-emerald-500"
                      : "justify-start border border-white/75 bg-transparent"
                  }`}
                >
                  <span className="h-2.5 w-2.5 sm:h-3 sm:w-3 rounded-full bg-white shadow-sm" />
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
                className={`absolute -bottom-0.5 -left-1 flex h-[20px] w-[20px] sm:h-[22px] sm:w-[22px] items-center justify-center rounded-full border-2 border-[#18191B] transition cursor-pointer ${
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

          {/* Демонстрация экрана (скрыта на узких телефонах, где браузер не поддерживает захват экрана) */}
          <div className="hidden sm:flex flex-col items-center gap-1.5">
            <button
              type="button"
              data-testid="toggle-screen"
              data-active={isScreenShareEnabled ? "true" : "false"}
              aria-pressed={isScreenShareEnabled}
              onClick={toggleScreenShare}
              disabled={screenBusy || connectionState !== ConnectionState.Connected}
              title={isScreenShareEnabled ? "Остановить демонстрацию (S)" : "Демонстрация экрана (S)"}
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
              className="flex h-11 w-11 sm:h-12 sm:w-12 items-center justify-center rounded-full bg-[#E55850] text-white hover:bg-[#EB6B64] transition active:scale-95 cursor-pointer"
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
        <div className="flex items-center gap-1.5 sm:gap-6">
          {/* Раскладка */}
          <div className="relative hidden sm:flex flex-col items-center gap-1.5">
            {openPopover === "layout" && (
              <div
                data-testid="layout-popover"
                className="animate-lsm-popover absolute bottom-full right-0 z-50 mb-3 w-52 overflow-hidden rounded-2xl border border-white/15 bg-[#25272A] p-1.5 text-zinc-100 shadow-2xl shadow-black/80"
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
                className="animate-lsm-popover absolute bottom-full right-0 z-50 mb-3 w-64 overflow-hidden rounded-2xl border border-white/15 bg-[#25272A] p-1.5 text-zinc-100 shadow-2xl shadow-black/80"
              >
                <div className="sm:hidden">
                  <div className="px-3 py-1 text-[10px] font-medium uppercase tracking-wider text-zinc-400">
                    Раскладка
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setViewMode("grid");
                      setOpenPopover(null);
                    }}
                    className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs transition cursor-pointer ${
                      viewMode === "grid"
                        ? "bg-white/12 font-medium text-white"
                        : "text-zinc-200 hover:bg-white/[0.08]"
                    }`}
                  >
                    <span className="inline-flex items-center gap-2.5">
                      <LayoutGrid className="h-4 w-4 text-zinc-300" />
                      <span>Сетка</span>
                    </span>
                    {viewMode === "grid" && <Check className="h-3.5 w-3.5 text-emerald-400" />}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setViewMode("speaker");
                      setOpenPopover(null);
                    }}
                    className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs transition cursor-pointer ${
                      viewMode === "speaker"
                        ? "bg-white/12 font-medium text-white"
                        : "text-zinc-200 hover:bg-white/[0.08]"
                    }`}
                  >
                    <span className="inline-flex items-center gap-2.5">
                      <User className="h-4 w-4 text-zinc-300" />
                      <span>Докладчик</span>
                    </span>
                    {viewMode === "speaker" && <Check className="h-3.5 w-3.5 text-emerald-400" />}
                  </button>
                  <div className="my-1 h-px bg-white/[0.08]" />
                </div>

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
                          muteAllBusy || connectionState !== ConnectionState.Connected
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
              className={`flex h-10 w-10 sm:h-12 sm:w-12 items-center justify-center rounded-full transition active:scale-95 cursor-pointer ${
                openPopover === "more"
                  ? "bg-[#4A4D52] text-white ring-1 ring-white/20"
                  : "bg-[#36383B] text-white hover:bg-[#44474B]"
              }`}
            >
              <MoreVertical className="h-4 w-4 sm:h-5 sm:w-5" />
            </button>
            <span className="hidden sm:block text-[11px] font-normal text-zinc-300 whitespace-nowrap">
              Ещё
            </span>
          </div>
        </div>
      </footer>

      {/* Модалка звонка коллеге из активного созвона */}
      {isEmployee && userToken && (
        <CallInviteModal
          open={inviteModalOpen}
          onClose={() => setInviteModalOpen(false)}
          userToken={userToken}
          callSessionId={session.meeting.id}
          callTitle={meetingTitle}
          currentUserId={currentUserId ?? null}
          activeParticipantIdentities={activeParticipantIdentities}
          invites={callInvites}
          onInviteCreated={handleInvitesCreated}
          onCancelInvite={handleCancelCallInvite}
        />
      )}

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
        noiseWarning={noiseWarning}
        noiseBusy={noiseBusy}
        showLobbyControl={isHost && !directCallId}
        lobbyEnabled={lobbyEnabled}
        lobbyBusy={lobbyBusy}
        onToggleLobby={onToggleLobby}
      />
      </div>
    </>
  );
}

interface NetworkInformationLike {
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export function MeetingRoom({
  session,
  userToken,
  userRole,
  initialMediaConfig,
  directCallId,
  directCallRinging,
  canMinimize = false,
  isMinimized = false,
  onMinimize,
  onExpand,
  desktopHeaderSlot = null,
  mobileHeaderSlot = null,
  onSessionRefreshed,
  onCallEndedRemotely,
  onLeave,
}: MeetingRoomProps) {
  const [callStartedAt] = useState(() => Date.now());
  const leaveHandlerRef = useRef<(() => Promise<void>) | null>(null);
  const leavingRef = useRef(false);
  const unmountedRef = useRef(false);
  const suppressMediaDeviceErrorRef = useRef(false);
  const forcingManualReconnectRef = useRef(false);

  // Стабильный экземпляр LiveKit Room с мобильными настройками (disconnectOnPageLeave: false,
  // устойчивый ReconnectPolicy, speech audio preset). Управляется напрямую через RoomContext.Provider,
  // чтобы избежать паразитных room.connect() на ререндерах и авто-отключения микрофона на SignalConnected.
  const [room] = useState<Room>(
    () =>
      new Room(
        createMobileRoomOptions(
          sanitizeNoiseSuppressionConfig(initialMediaConfig?.noiseSuppression),
        ),
      ),
  );

  // Удержание экрана активным на мобильных устройствах (Screen Wake Lock API + fallback для iOS PWA)
  const wakeLock = useScreenWakeLock(true);

  const [copied, setCopied] = useState(false);
  const [recordingActive, setRecordingActive] = useState(
    Boolean(session.meeting.activeRecordingId),
  );
  const [recordingMode, setRecordingMode] = useState<RecordingMode | null>(
    session.meeting.activeRecordingMode ?? null,
  );
  const [recordingBusy, setRecordingBusy] = useState(false);
  const [agents, setAgents] = useState<RegisteredAgentDTO[]>([]);
  const [activeAgent, setActiveAgent] = useState<ActiveAgentState>(session.meeting.activeAgentSession);
  const [agentBusy, setAgentBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Phase 4: Plushkin client-localized STT, local TTS audio player, transcript, heartbeat & tools
  const [agentVoiceMuted, setAgentVoiceMuted] = useState(false);
  const [isAgentPlayingAudio, setIsAgentPlayingAudio] = useState(false);
  const [sttMode, setSttMode] = useState<ClientSttMode>("auto");
  const [sttStatus, setSttStatus] = useState<{
    state: "idle" | "loading_model" | "listening" | "error";
    engine: "server_vad" | "web_speech" | "off";
    detail?: string;
    progress?: number;
  }>({ state: "idle", engine: "off" });
  const [interimCaption, setInterimCaption] = useState("");
  const [interimWakeDetected, setInterimWakeDetected] = useState(false);
  const [transcriptSegments, setTranscriptSegments] = useState<TranscriptUtteranceDTO[]>([]);
  const [latestHeartbeat, setLatestHeartbeat] = useState<AgentHeartbeatEventDTO | null>(null);
  const [toolLogs, setToolLogs] = useState<AgentToolExecutionDTO[]>([]);
  const [toolProgress, setToolProgress] = useState<AgentToolProgressEventDTO | null>(null);
  const [meetingInsights, setMeetingInsights] = useState<MeetingAiInsightsDTO | null>(null);
  const [speakerTalkTime, setSpeakerTalkTime] = useState<SpeakerTalkTimeDTO[]>([]);
  const [clientAiSettings, setClientAiSettings] = useState<{
    wakeWords: string[];
    serverSttAvailable: boolean;
  }>({ wakeWords: [], serverSttAvailable: true });
  const [plushkinTtsEngine, setPlushkinTtsEngine] = useState<TtsEngine>("auto");
  const [plushkinTtsVoice, setPlushkinTtsVoice] = useState<string>("ru_m5");
  const [plushkinVoiceChanging, setPlushkinVoiceChanging] = useState(false);

  const audioPlayerRef = useRef<AgentAudioPlayer | null>(null);
  const sttControllerRef = useRef<ClientLocalSttController | null>(null);
  const toolProgressClearTimerRef = useRef<number | null>(null);
  const insightsRefreshTimerRef = useRef<number | null>(null);
  const activeAgentRef = useRef<ActiveAgentState>(activeAgent);
  activeAgentRef.current = activeAgent;
  const clientAiSettingsRef = useRef(clientAiSettings);
  clientAiSettingsRef.current = clientAiSettings;

  const [meetingTitle, setMeetingTitle] = useState(session.meeting.title);
  useEffect(() => {
    setMeetingTitle(session.meeting.title);
  }, [session.meeting.title]);

  const [lobbyEnabled, setLobbyEnabled] = useState(session.meeting.lobbyEnabled);
  const [lobbyBusy, setLobbyBusy] = useState(false);
  const [lobbyRequests, setLobbyRequests] = useState<LobbyRequestDTO[]>([]);
  const [resolvingLobbyId, setResolvingLobbyId] = useState<string | null>(null);

  // Состояние подключения и внешнего авто-реконнекта с обновлением LiveKit-токена
  const [reconnectPhase, setReconnectPhase] = useState<ReconnectPhase>("connecting");
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [reconnectMessage, setReconnectMessage] = useState<string | null>(null);
  const [reconnectBusy, setReconnectBusy] = useState(false);

  // Animated toast stack (таймер звонка вынесен в CallDurationBadge, чтобы не ререндерить MeetingRoom каждую секунду)
  const [toasts, setToasts] = useState<CallToastItem[]>([]);
  const toastTimersRef = useRef<Set<number>>(new Set());

  const liveSessionRef = useRef(session);
  const userTokenRef = useRef(userToken);
  const directCallIdRef = useRef(directCallId);
  const onSessionRefreshedRef = useRef(onSessionRefreshed);
  const onCallEndedRemotelyRef = useRef(onCallEndedRemotely);
  const onLeaveRef = useRef(onLeave);

  userTokenRef.current = userToken;
  directCallIdRef.current = directCallId;
  onSessionRefreshedRef.current = onSessionRefreshed;
  onCallEndedRemotelyRef.current = onCallEndedRemotely;
  onLeaveRef.current = onLeave;

  const hasConnectedOnceRef = useRef(false);
  const outerAttemptRef = useRef(0);
  const outerReconnectTimerRef = useRef<number | null>(null);
  const connectInFlightRef = useRef(false);
  const fatalDisconnectRef = useRef(false);
  const duplicateIdentityRef = useRef(false);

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
    return () => {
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
          noiseSuppression: sanitizeNoiseSuppressionConfig(initialMediaConfig.noiseSuppression),
        }
      : {
          ...DEFAULT_MEDIA_CONFIG,
          backgroundEffect: { ...DEFAULT_BACKGROUND_EFFECT },
          noiseSuppression: { ...DEFAULT_NOISE_SUPPRESSION },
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

  const clearOuterReconnectTimer = useCallback(() => {
    if (outerReconnectTimerRef.current !== null) {
      window.clearTimeout(outerReconnectTimerRef.current);
      outerReconnectTimerRef.current = null;
    }
  }, []);

  const refreshLiveKitCredentials = useCallback(async (): Promise<
    | { status: "ok"; url: string; token: string }
    | { status: "ended"; message: string }
    | { status: "fallback"; url: string; token: string }
  > => {
    const curSession = liveSessionRef.current;
    const authToken = userTokenRef.current;
    const callId = directCallIdRef.current;

    try {
      if (callId && authToken) {
        const res = await api.rejoinDirectCall(authToken, callId, { timeoutMs: 10_000 });
        liveSessionRef.current = res.session;
        onSessionRefreshedRef.current?.(res.session, res.status);
        return {
          status: "ok",
          url: res.session.livekit.url,
          token: res.session.livekit.token,
        };
      }

      if (!curSession.participant.isExternal && authToken) {
        const fresh = await api.joinMeeting(authToken, curSession.meeting.id, {
          timeoutMs: 10_000,
        });
        liveSessionRef.current = fresh;
        onSessionRefreshedRef.current?.(fresh);
        return {
          status: "ok",
          url: fresh.livekit.url,
          token: fresh.livekit.token,
        };
      }

      if (curSession.participant.isExternal && curSession.chatToken) {
        const fresh = await api.rejoinMeetingAsGuest(curSession.chatToken, curSession.meeting.id, {
          timeoutMs: 10_000,
        });
        liveSessionRef.current = fresh;
        onSessionRefreshedRef.current?.(fresh);
        return {
          status: "ok",
          url: fresh.livekit.url,
          token: fresh.livekit.token,
        };
      }
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.status === 404 || err.status === 403)) {
        return {
          status: "ended",
          message: err.message || "Звонок уже завершён",
        };
      }
      // Временная сетевая ошибка при запросе токена — пробуем переподключиться с текущим JWT
    }

    return {
      status: "fallback",
      url: curSession.livekit.url,
      token: curSession.livekit.token,
    };
  }, []);

  const runReconnectAttemptRef = useRef<
    ((opts: { refreshToken: boolean; manual?: boolean }) => Promise<void>) | null
  >(null);

  const scheduleOuterReconnect = useCallback(
    (delayOverrideMs?: number) => {
      if (
        unmountedRef.current ||
        leavingRef.current ||
        fatalDisconnectRef.current ||
        duplicateIdentityRef.current
      ) {
        return;
      }

      clearOuterReconnectTimer();

      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        setReconnectPhase("offline");
        setReconnectMessage(
          "Нет подключения к интернету — переподключимся автоматически при появлении сети.",
        );
        return;
      }

      const attempt = outerAttemptRef.current;
      const delay = delayOverrideMs ?? getOuterReconnectDelayMs(attempt);
      setReconnectPhase("reconnecting");
      setReconnectAttempt(attempt + 1);
      setReconnectMessage(null);

      outerReconnectTimerRef.current = window.setTimeout(() => {
        outerReconnectTimerRef.current = null;
        void runReconnectAttemptRef.current?.({ refreshToken: true });
      }, delay);
    },
    [clearOuterReconnectTimer],
  );

  const connectAttemptIdRef = useRef(0);

  const runReconnectAttempt = useCallback(
    async ({ refreshToken, manual = false }: { refreshToken: boolean; manual?: boolean }) => {
      if (unmountedRef.current || leavingRef.current) return;
      if (connectInFlightRef.current && !manual) return;
      if (room.state === ConnectionState.Connected) {
        clearOuterReconnectTimer();
        outerAttemptRef.current = 0;
        setReconnectAttempt(0);
        setReconnectPhase("connected");
        setReconnectMessage(null);
        return;
      }

      if (manual) {
        fatalDisconnectRef.current = false;
        duplicateIdentityRef.current = false;
        outerAttemptRef.current = 0;
        clearOuterReconnectTimer();
      } else if (fatalDisconnectRef.current || duplicateIdentityRef.current) {
        return;
      }

      if (typeof navigator !== "undefined" && navigator.onLine === false && !manual) {
        setReconnectPhase("offline");
        setReconnectMessage(
          "Нет подключения к интернету — переподключимся автоматически при появлении сети.",
        );
        return;
      }

      const attemptId = ++connectAttemptIdRef.current;
      connectInFlightRef.current = true;
      if (manual) {
        setReconnectBusy(true);
        setActionError(null);
      }

      try {
        if (hasConnectedOnceRef.current || manual) {
          setReconnectPhase("reconnecting");
          setReconnectAttempt(outerAttemptRef.current + 1);
        } else {
          setReconnectPhase("connecting");
        }

        let targetUrl = liveSessionRef.current.livekit.url;
        let targetToken = liveSessionRef.current.livekit.token;

        if (refreshToken) {
          const creds = await refreshLiveKitCredentials();
          if (unmountedRef.current || leavingRef.current || attemptId !== connectAttemptIdRef.current) return;
          if (creds.status === "ended") {
            fatalDisconnectRef.current = true;
            clearOuterReconnectTimer();
            setReconnectPhase("ended");
            setReconnectMessage(creds.message);
            if (onCallEndedRemotelyRef.current) {
              onCallEndedRemotelyRef.current(creds.message);
            } else {
              onLeaveRef.current();
            }
            return;
          }
          targetUrl = creds.url;
          targetToken = creds.token;
        }

        if (unmountedRef.current || leavingRef.current || attemptId !== connectAttemptIdRef.current) return;

        // При ручном «Переподключиться» сбрасываем зависший внутренний Connecting/Reconnecting,
        // чтобы немедленно переподключиться со свежим токеном
        if (room.state !== ConnectionState.Disconnected) {
          if (manual) {
            forcingManualReconnectRef.current = true;
            try {
              await withTimeout(room.disconnect(false), 5_000, "manual-reset");
            } catch {
              // ignore reset error and try connect anyway
            } finally {
              forcingManualReconnectRef.current = false;
            }
          } else if (
            room.state === ConnectionState.Reconnecting ||
            room.state === ConnectionState.Connecting
          ) {
            return;
          }
        }

        if (unmountedRef.current || leavingRef.current || attemptId !== connectAttemptIdRef.current) return;
        await withTimeout(
          room.connect(targetUrl, targetToken, MOBILE_CONNECT_OPTIONS),
          25_000,
          "room-connect",
        );

        if (unmountedRef.current || leavingRef.current || attemptId !== connectAttemptIdRef.current) return;
        outerAttemptRef.current = 0;
        setReconnectAttempt(0);
        setReconnectPhase("connected");
        setReconnectMessage(null);
        setActionError(null);
      } catch (err) {
        if (unmountedRef.current || leavingRef.current || attemptId !== connectAttemptIdRef.current) return;
        outerAttemptRef.current += 1;
        if (manual) {
          setActionError(
            `Не удалось переподключиться к ВКС: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        scheduleOuterReconnect();
      } finally {
        if (attemptId === connectAttemptIdRef.current) {
          connectInFlightRef.current = false;
          if (manual && !unmountedRef.current) {
            setReconnectBusy(false);
          }
        }
      }
    },
    [clearOuterReconnectTimer, refreshLiveKitCredentials, room, scheduleOuterReconnect],
  );

  runReconnectAttemptRef.current = runReconnectAttempt;

  const handleManualReconnect = useCallback(() => {
    void wakeLock.reacquire();
    void room.startAudio().catch(() => {});
    void runReconnectAttempt({ refreshToken: true, manual: true });
  }, [room, runReconnectAttempt, wakeLock]);

  // Основной жизненный цикл подключения Room + реакция на сеть/видимость/сон
  useEffect(() => {
    unmountedRef.current = false;
    leavingRef.current = false;
    fatalDisconnectRef.current = false;
    duplicateIdentityRef.current = false;

    let offlineSettleTimer: number | null = null;
    let wasOffline = false;

    const verifySessionStillAlive = async () => {
      if (unmountedRef.current || leavingRef.current || fatalDisconnectRef.current) return;
      const creds = await refreshLiveKitCredentials();
      if (unmountedRef.current || leavingRef.current) return;
      if (creds.status === "ended") {
        fatalDisconnectRef.current = true;
        clearOuterReconnectTimer();
        setReconnectPhase("ended");
        setReconnectMessage(creds.message);
        void room.disconnect().catch(() => {});
        if (onCallEndedRemotelyRef.current) {
          onCallEndedRemotelyRef.current(creds.message);
        } else {
          onLeaveRef.current();
        }
      }
    };

    const handleConnected = () => {
      if (unmountedRef.current) return;
      if (offlineSettleTimer !== null) {
        window.clearTimeout(offlineSettleTimer);
        offlineSettleTimer = null;
      }
      wasOffline = false;
      clearOuterReconnectTimer();
      outerAttemptRef.current = 0;
      setReconnectAttempt(0);
      setReconnectPhase("connected");
      setReconnectMessage(null);
      setActionError(null);
      if (hasConnectedOnceRef.current) {
        pushToast({ message: "Связь восстановлена", tone: "success" }, 3000);
      }
      hasConnectedOnceRef.current = true;
    };

    const handleReconnecting = () => {
      if (unmountedRef.current || leavingRef.current) return;
      if (offlineSettleTimer !== null) {
        window.clearTimeout(offlineSettleTimer);
        offlineSettleTimer = null;
      }
      setReconnectPhase(
        typeof navigator !== "undefined" && navigator.onLine === false ? "offline" : "reconnecting",
      );
      setReconnectMessage(null);
    };

    const handleReconnected = () => {
      if (unmountedRef.current) return;
      if (offlineSettleTimer !== null) {
        window.clearTimeout(offlineSettleTimer);
        offlineSettleTimer = null;
      }
      wasOffline = false;
      clearOuterReconnectTimer();
      outerAttemptRef.current = 0;
      setReconnectAttempt(0);
      setReconnectPhase("connected");
      setReconnectMessage(null);
      setActionError(null);
      pushToast({ message: "Связь восстановлена", tone: "success" }, 3000);
      // Проверяем, не завершился ли звонок/встреча на сервере, пока клиент был без связи
      void verifySessionStillAlive();
    };

    const handleDisconnected = (reason?: DisconnectReason) => {
      if (unmountedRef.current || leavingRef.current || forcingManualReconnectRef.current) return;
      if (offlineSettleTimer !== null) {
        window.clearTimeout(offlineSettleTimer);
        offlineSettleTimer = null;
      }
      const classification = classifyDisconnectReason(reason, leavingRef.current);

      if (classification.duplicateIdentity) {
        duplicateIdentityRef.current = true;
        clearOuterReconnectTimer();
        setReconnectPhase("duplicate");
        setReconnectMessage(classification.message);
        return;
      }

      if (classification.fatal) {
        fatalDisconnectRef.current = true;
        clearOuterReconnectTimer();
        setReconnectPhase("ended");
        setReconnectMessage(classification.message);
        if (onCallEndedRemotelyRef.current) {
          onCallEndedRemotelyRef.current(classification.message ?? undefined);
        } else {
          onLeaveRef.current();
        }
        return;
      }

      // Любой непреднамеренный обрыв (потеря сети, сон экрана, перезапуск SFU, истёкший сигнал)
      // запускает автоматический реконнект с обновлением токена
      scheduleOuterReconnect(600);
    };

    const handleMediaDevicesError = (err: Error) => {
      if (unmountedRef.current || suppressMediaDeviceErrorRef.current) return;
      const failure = MediaDeviceFailure.getFailure(err);
      setActionError(
        `Не удалось получить доступ к медиаустройству (${failure ?? err.name ?? "unknown"})`,
      );
    };

    const handleOffline = () => {
      if (unmountedRef.current || leavingRef.current) return;
      wasOffline = true;
      clearOuterReconnectTimer();
      setReconnectPhase("offline");
      setReconnectMessage(
        "Нет подключения к интернету — переподключимся автоматически при появлении сети.",
      );
    };

    const triggerImmediateRecovery = () => {
      if (
        unmountedRef.current ||
        leavingRef.current ||
        fatalDisconnectRef.current ||
        duplicateIdentityRef.current
      ) {
        return;
      }
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (room.state === ConnectionState.Disconnected && !connectInFlightRef.current) {
        outerAttemptRef.current = 0;
        clearOuterReconnectTimer();
        void runReconnectAttemptRef.current?.({ refreshToken: true });
      } else if (wasOffline) {
        wasOffline = false;
        // Проверяем актуальность звонка/встречи после выхода из офлайна (на случай если собеседник завершил звонок)
        void verifySessionStillAlive();
        if (room.state === ConnectionState.Connected) {
          setReconnectPhase("reconnecting");
          setReconnectMessage("Проверяем соединение после восстановления сети…");
          if (offlineSettleTimer !== null) {
            window.clearTimeout(offlineSettleTimer);
          }
          offlineSettleTimer = window.setTimeout(() => {
            offlineSettleTimer = null;
            if (!unmountedRef.current && room.state === ConnectionState.Connected) {
              setReconnectPhase("connected");
              setReconnectMessage(null);
            }
          }, 1800);
        }
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        triggerImmediateRecovery();
      }
    };

    const netConn =
      typeof navigator !== "undefined"
        ? ((navigator as Navigator & { connection?: NetworkInformationLike }).connection ?? null)
        : null;

    room.on(RoomEvent.Connected, handleConnected);
    room.on(RoomEvent.Reconnecting, handleReconnecting);
    room.on(RoomEvent.SignalReconnecting, handleReconnecting);
    room.on(RoomEvent.Reconnected, handleReconnected);
    room.on(RoomEvent.Disconnected, handleDisconnected);
    room.on(RoomEvent.MediaDevicesError, handleMediaDevicesError);
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", triggerImmediateRecovery);
    window.addEventListener("pageshow", triggerImmediateRecovery);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    netConn?.addEventListener?.("change", triggerImmediateRecovery);

    // Первичное подключение (выполняется один раз на монтирование комнаты)
    void runReconnectAttemptRef.current?.({ refreshToken: false });

    return () => {
      unmountedRef.current = true;
      connectAttemptIdRef.current++;
      connectInFlightRef.current = false;
      if (offlineSettleTimer !== null) {
        window.clearTimeout(offlineSettleTimer);
      }
      clearOuterReconnectTimer();
      room.off(RoomEvent.Connected, handleConnected);
      room.off(RoomEvent.Reconnecting, handleReconnecting);
      room.off(RoomEvent.SignalReconnecting, handleReconnecting);
      room.off(RoomEvent.Reconnected, handleReconnected);
      room.off(RoomEvent.Disconnected, handleDisconnected);
      room.off(RoomEvent.MediaDevicesError, handleMediaDevicesError);
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", triggerImmediateRecovery);
      window.removeEventListener("pageshow", triggerImmediateRecovery);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      netConn?.removeEventListener?.("change", triggerImmediateRecovery);
      void room.disconnect().catch(() => {});
    };
  }, [clearOuterReconnectTimer, pushToast, refreshLiveKitCredentials, room, scheduleOuterReconnect]);

  useEffect(() => {
    if (!isHost || !userToken) return;
    api
      .listAgents(userToken)
      .then((res) => setAgents(res.agents))
      .catch(() => {});
  }, [isHost, userToken]);

  // Socket.IO подписка организатора на запросы в комнату ожидания (лобби) с мобильным авто-реконнектом
  useEffect(() => {
    if (!isHost || !userToken || directCallId) return;
    let active = true;

    const refreshLobby = () => {
      api
        .listLobbyRequests(userToken, session.meeting.id)
        .then((res) => {
          if (active) setLobbyRequests(res.requests);
        })
        .catch(() => {});
    };
    refreshLobby();

    const { socket, release } = acquireSharedSocket(userToken);
    const releaseRoom = retainSharedRoom(
      socket,
      "meeting:join_host",
      "meeting:leave_host",
      session.meeting.id,
    );

    const onConnect = () => {
      refreshLobby();
    };

    const onLobbyRequest: ServerToClientEvents["meeting:lobby_request"] = (req) => {
      if (!active || req.meetingId !== session.meeting.id) return;
      setLobbyRequests((prev) =>
        prev.some((item) => item.id === req.id) ? prev : [...prev, req],
      );
      pushToast({
        message: `Гость ${req.displayName} ожидает допуска`,
        tone: "warning",
        icon: "lobby",
      });
    };

    const onLobbyResolved: ServerToClientEvents["meeting:lobby_resolved"] = (ev) => {
      if (!active || ev.meetingId !== session.meeting.id) return;
      setLobbyRequests((prev) => prev.filter((item) => item.id !== ev.requestId));
    };

    socket.on("connect", onConnect);
    socket.on("meeting:lobby_request", onLobbyRequest);
    socket.on("meeting:lobby_resolved", onLobbyResolved);

    const detachLifecycle = attachSocketLifecycleRecovery(socket, refreshLobby);

    return () => {
      active = false;
      detachLifecycle();
      socket.off("connect", onConnect);
      socket.off("meeting:lobby_request", onLobbyRequest);
      socket.off("meeting:lobby_resolved", onLobbyResolved);
      releaseRoom();
      release();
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

  const mergeInsightsIfNewer = useCallback((next: MeetingAiInsightsDTO | null) => {
    setMeetingInsights((prev) => {
      if (!next) return prev ?? null;
      if (!prev) return next;
      const prevMs = Date.parse(prev.updatedAt);
      const nextMs = Date.parse(next.updatedAt);
      if (Number.isFinite(prevMs) && Number.isFinite(nextMs) && nextMs < prevMs) {
        return prev;
      }
      return next;
    });
  }, []);

  const refreshInsights = useCallback(async () => {
    if (!isEmployee) return;
    try {
      const res = await api.getMeetingInsights(session.chatToken, session.meeting.id);
      if (!unmountedRef.current) {
        mergeInsightsIfNewer(res?.insights ?? null);
        setSpeakerTalkTime(Array.isArray(res?.talkTime) ? res.talkTime : []);
      }
    } catch {
      // Ignore transient insights fetch errors
    }
  }, [isEmployee, mergeInsightsIfNewer, session.chatToken, session.meeting.id]);

  // Phase 4: инициализация AudioPlayer, загрузка настроек STT и транскрипта, Socket.IO события Плюшкина
  useEffect(() => {
    const player = new AgentAudioPlayer((playing) => {
      setIsAgentPlayingAudio(playing);
    });
    audioPlayerRef.current = player;

    api
      .getAiClientSettings()
      .then((s) => {
        setClientAiSettings({
          wakeWords: s.wakeWords,
          serverSttAvailable: s.serverSttAvailable ?? s.serverSttEngine !== "none",
        });
        setPlushkinTtsEngine(s.ttsEngine);
        if (s.ttsVoice) setPlushkinTtsVoice(s.ttsVoice);
        setSttMode(s.clientSttDefault === "whisper_local" ? "server_vad" : s.clientSttDefault);
      })
      .catch(() => {});

    let active = true;
    const reloadTranscriptAndInsights = () => {
      api
        .getMeetingTranscript(session.chatToken, session.meeting.id)
        .then((res) => {
          if (!active) return;
          setTranscriptSegments(res.segments);
          if (res.latestHeartbeat) setLatestHeartbeat(res.latestHeartbeat);
          setToolLogs(res.toolLogs);
        })
        .catch(() => {});
      if (isEmployee) {
        api
          .getMeetingInsights(session.chatToken, session.meeting.id)
          .then((res) => {
            if (!active) return;
            mergeInsightsIfNewer(res?.insights ?? null);
            setSpeakerTalkTime(Array.isArray(res?.talkTime) ? res.talkTime : []);
          })
          .catch(() => {});
      }
    };

    reloadTranscriptAndInsights();

    const { socket, release } = acquireSharedSocket(session.chatToken);
    const releaseRoom = retainSharedRoom(
      socket,
      "conversation:join",
      "conversation:leave",
      session.meeting.conversationId,
    );
    const detachRecovery = attachSocketLifecycleRecovery(socket, () => {
      if (active) reloadTranscriptAndInsights();
    });

    const onConnect = () => {
      if (active) reloadTranscriptAndInsights();
    };

    const onAgentStatus: ServerToClientEvents["meeting:agent_status"] = (ev) => {
      if (ev.meetingId !== session.meeting.id) return;
      const statusStr = ev.status as string;
      if (statusStr === "disconnected" || statusStr === "error") {
        setActiveAgent(null);
        setToolProgress(null);
        if (toolProgressClearTimerRef.current !== null) {
          window.clearTimeout(toolProgressClearTimerRef.current);
          toolProgressClearTimerRef.current = null;
        }
        player.stop();
      } else {
        setActiveAgent({
          sessionId: ev.sessionId,
          agentId: ev.agentId,
          displayName: ev.displayName,
          mode: ev.mode,
          status: ev.status,
          detail: ev.detail ?? null,
        });
        if (statusStr === "listening" || statusStr === "idle") {
          player.finishLivekitPlayback();
        }
      }
    };

    const onTranscriptSegment: ServerToClientEvents["meeting:transcript_segment"] = (seg) => {
      if (seg.meetingId !== session.meeting.id) return;
      setTranscriptSegments((prev) => {
        if (prev.some((p) => p.id === seg.id)) return prev;
        return [...prev.slice(-199), seg];
      });
      if (insightsRefreshTimerRef.current !== null) {
        window.clearTimeout(insightsRefreshTimerRef.current);
      }
      insightsRefreshTimerRef.current = window.setTimeout(() => {
        insightsRefreshTimerRef.current = null;
        if (active) {
          void refreshInsights();
        }
      }, 1500);
    };

    const onAgentSpeech: ServerToClientEvents["meeting:agent_speech"] = (speech) => {
      if (speech.meetingId !== session.meeting.id) return;
      player.play(speech);
      pushToast({
        message: `${speech.agentName}: ${speech.text.slice(0, 90)}${speech.text.length > 90 ? "…" : ""}`,
        tone: "info",
        icon: "ai",
      });
    };

    const onAgentSpeechCancel: ServerToClientEvents["meeting:agent_speech_cancel"] = (ev) => {
      if (ev.meetingId !== session.meeting.id) return;
      player.stop();
    };

    const onAgentHeartbeat: ServerToClientEvents["meeting:agent_heartbeat"] = (hb) => {
      if (hb.meetingId !== session.meeting.id) return;
      setLatestHeartbeat(hb);
    };

    const onAgentToolLog: ServerToClientEvents["meeting:agent_tool_log"] = (log) => {
      if (log.meetingId !== session.meeting.id) return;
      setToolLogs((prev) => [log, ...prev.filter((l) => l.id !== log.id)].slice(0, 50));
      pushToast({
        message: `Плюшкин (${log.provider.toUpperCase()}): ${log.summary.slice(0, 80)}`,
        tone: log.status === "ok" ? "success" : "warning",
        icon: "ai",
      });
    };

    const onAgentToolProgress: ServerToClientEvents["meeting:agent_tool_progress"] = (ev) => {
      if (ev.callSessionId !== session.meeting.id) return;
      if (toolProgressClearTimerRef.current !== null) {
        window.clearTimeout(toolProgressClearTimerRef.current);
        toolProgressClearTimerRef.current = null;
      }
      setToolProgress(ev);
      if (ev.status !== "running") {
        toolProgressClearTimerRef.current = window.setTimeout(() => {
          toolProgressClearTimerRef.current = null;
          setToolProgress((prev) => (prev === ev ? null : prev));
        }, 4_000);
      }
    };

    const onAgentInsights: ServerToClientEvents["meeting:agent_insights"] = (ev) => {
      if (ev.meetingId !== session.meeting.id) return;
      mergeInsightsIfNewer(ev.insights);
    };

    const onMeetingRecording: ServerToClientEvents["meeting:recording"] = (ev) => {
      if (ev.meetingId !== session.meeting.id) return;
      const isRec = ev.status === "active";
      setRecordingActive(isRec);
      setRecordingMode(isRec ? (ev.mode ?? "audio_video") : null);
    };

    const onRoomUpdated: ServerToClientEvents["meeting:room_updated"] = (ev) => {
      if (ev.meetingId !== session.meeting.id) return;
      setMeetingTitle(ev.title);
      setLobbyEnabled(ev.lobbyEnabled);
      if (ev.status === "ended") {
        onCallEndedRemotelyRef.current?.("Встреча завершена");
      }
    };

    socket.on("connect", onConnect);
    socket.on("meeting:agent_status", onAgentStatus);
    socket.on("meeting:transcript_segment", onTranscriptSegment);
    socket.on("meeting:agent_speech", onAgentSpeech);
    socket.on("meeting:agent_speech_cancel", onAgentSpeechCancel);
    socket.on("meeting:agent_heartbeat", onAgentHeartbeat);
    socket.on("meeting:agent_tool_log", onAgentToolLog);
    socket.on("meeting:agent_tool_progress", onAgentToolProgress);
    socket.on("meeting:agent_insights", onAgentInsights);
    socket.on("meeting:recording", onMeetingRecording);
    socket.on("meeting:room_updated", onRoomUpdated);

    return () => {
      active = false;
      if (toolProgressClearTimerRef.current !== null) {
        window.clearTimeout(toolProgressClearTimerRef.current);
        toolProgressClearTimerRef.current = null;
      }
      if (insightsRefreshTimerRef.current !== null) {
        window.clearTimeout(insightsRefreshTimerRef.current);
        insightsRefreshTimerRef.current = null;
      }
      detachRecovery();
      socket.off("connect", onConnect);
      socket.off("meeting:agent_status", onAgentStatus);
      socket.off("meeting:transcript_segment", onTranscriptSegment);
      socket.off("meeting:agent_speech", onAgentSpeech);
      socket.off("meeting:agent_speech_cancel", onAgentSpeechCancel);
      socket.off("meeting:agent_heartbeat", onAgentHeartbeat);
      socket.off("meeting:agent_tool_log", onAgentToolLog);
      socket.off("meeting:agent_tool_progress", onAgentToolProgress);
      socket.off("meeting:agent_insights", onAgentInsights);
      socket.off("meeting:recording", onMeetingRecording);
      socket.off("meeting:room_updated", onRoomUpdated);
      player.stop();
      audioPlayerRef.current = null;
      releaseRoom();
      release();
    };
  }, [isEmployee, pushToast, refreshInsights, session.chatToken, session.meeting.conversationId, session.meeting.id]);

  useEffect(() => {
    audioPlayerRef.current?.setMuted(agentVoiceMuted);
    const isAgentParticipant = (p: RemoteParticipant) => {
      if (p.identity.startsWith("agent:")) return true;
      if (!p.metadata) return false;
      try {
        const meta = JSON.parse(p.metadata) as { isAiAgent?: boolean };
        return Boolean(meta?.isAiAgent);
      } catch {
        return false;
      }
    };
    const syncAgentLivekitVolume = () => {
      const targetVolume = agentVoiceMuted ? 0 : 1;
      for (const p of room.remoteParticipants.values()) {
        if (!isAgentParticipant(p)) continue;
        for (const pub of p.audioTrackPublications.values()) {
          const remoteTrack = pub.track as RemoteAudioTrack | undefined;
          if (remoteTrack && typeof remoteTrack.setVolume === "function") {
            remoteTrack.setVolume(targetVolume);
          }
        }
      }
    };

    syncAgentLivekitVolume();
    room.on(RoomEvent.TrackSubscribed, syncAgentLivekitVolume);
    room.on(RoomEvent.TrackUnmuted, syncAgentLivekitVolume);
    room.on(RoomEvent.ParticipantConnected, syncAgentLivekitVolume);
    room.on(RoomEvent.Connected, syncAgentLivekitVolume);
    room.on(RoomEvent.Reconnected, syncAgentLivekitVolume);
    return () => {
      room.off(RoomEvent.TrackSubscribed, syncAgentLivekitVolume);
      room.off(RoomEvent.TrackUnmuted, syncAgentLivekitVolume);
      room.off(RoomEvent.ParticipantConnected, syncAgentLivekitVolume);
      room.off(RoomEvent.Connected, syncAgentLivekitVolume);
      room.off(RoomEvent.Reconnected, syncAgentLivekitVolume);
    };
  }, [room, agentVoiceMuted]);

  useEffect(() => {
    audioPlayerRef.current?.setSinkId(mediaConfig.audioOutputDeviceId || "");
  }, [mediaConfig.audioOutputDeviceId]);

  // Отслеживаем живое состояние локального микрофона (для приватности STT — НИКОГДА не слушать замьюченный микрофон)
  const [localMicActive, setLocalMicActive] = useState(false);
  const [localMicMediaTrack, setLocalMicMediaTrack] = useState<MediaStreamTrack | null>(null);

  useEffect(() => {
    const syncLocalMic = () => {
      const pub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
      const track = pub?.track?.mediaStreamTrack ?? null;
      const enabled =
        Boolean(pub && track && !pub.isMuted && track.readyState === "live" && room.localParticipant.isMicrophoneEnabled);
      setLocalMicActive(enabled);
      setLocalMicMediaTrack(enabled ? track : null);
    };

    syncLocalMic();
    room.on(RoomEvent.LocalTrackPublished, syncLocalMic);
    room.on(RoomEvent.LocalTrackUnpublished, syncLocalMic);
    room.on(RoomEvent.TrackMuted, syncLocalMic);
    room.on(RoomEvent.TrackUnmuted, syncLocalMic);
    room.on(RoomEvent.Connected, syncLocalMic);
    room.on(RoomEvent.Reconnected, syncLocalMic);
    return () => {
      room.off(RoomEvent.LocalTrackPublished, syncLocalMic);
      room.off(RoomEvent.LocalTrackUnpublished, syncLocalMic);
      room.off(RoomEvent.TrackMuted, syncLocalMic);
      room.off(RoomEvent.TrackUnmuted, syncLocalMic);
      room.off(RoomEvent.Connected, syncLocalMic);
      room.off(RoomEvent.Reconnected, syncLocalMic);
    };
  }, [room]);

  // Floor Control + устойчивый Barge-in: сообщаем Плюшкину, кто говорит,
  // и уступаем слово только при устойчивой речи (после grace-окна), а не от случайного шума/эха
  useEffect(() => {
    let lastSentKey = "";
    let lastSentIdentities: string[] = [];
    const bargeInTracker = new FloorBargeInTracker();
    let bargeInPollTimer: number | null = null;

    const clearBargeInPoll = () => {
      if (bargeInPollTimer !== null) {
        window.clearTimeout(bargeInPollTimer);
        bargeInPollTimer = null;
      }
    };

    const readCurrentHumanSpeakerSamples = (speakers?: Participant[]): FloorSpeakerSample[] => {
      const list = speakers ?? room.activeSpeakers ?? [];
      const localId = room.localParticipant.identity;
      const localMicEnabled = room.localParticipant.isMicrophoneEnabled;
      return list
        .filter((p) => !p.identity.startsWith("agent:") && (localMicEnabled || p.identity !== localId))
        .map((p) => ({
          identity: p.identity,
          audioLevel: typeof p.audioLevel === "number" ? p.audioLevel : undefined,
        }));
    };

    const sendFloor = (samples: FloorSpeakerSample[], force = false) => {
      if (!activeAgentRef.current || activeAgentRef.current.mode !== "active_voice") {
        clearBargeInPoll();
        bargeInTracker.reset();
        lastSentIdentities = [];
        lastSentKey = "";
        return;
      }

      const playback = audioPlayerRef.current?.getPlaybackState() ?? {
        isPlaying: false,
        priority: null,
        startedAtMs: 0,
      };
      const evalRes = bargeInTracker.evaluate(samples, playback, Date.now());
      const bargeIn = evalRes.shouldBargeIn;

      if (bargeIn) {
        clearBargeInPoll();
        audioPlayerRef.current?.stop();
      } else if (playback.isPlaying && evalRes.eligibleSpeakers.length > 0) {
        // Re-check sustained speech in 200ms while a human keeps speaking over Plushkin
        if (bargeInPollTimer === null) {
          bargeInPollTimer = window.setTimeout(() => {
            bargeInPollTimer = null;
            sendFloor(readCurrentHumanSpeakerSamples(), false);
          }, 200);
        }
      } else if (!playback.isPlaying) {
        clearBargeInPoll();
      }

      const sorted = samples.map((s) => s.identity).sort();
      const key = `${sorted.join(",")}|${bargeIn ? "1" : "0"}`;
      if (!force && key === lastSentKey && !bargeIn) return;
      lastSentKey = key;
      lastSentIdentities = sorted;

      void api
        .updateAgentFloor(session.chatToken, session.meeting.id, {
          speakingIdentities: sorted,
          bargeIn,
        })
        .catch(() => {});
    };

    const handleActiveSpeakers = (speakers: Participant[]) => {
      sendFloor(readCurrentHumanSpeakerSamples(speakers));
    };

    const handleLocalMicMuted = () => {
      const localId = room.localParticipant.identity;
      if (lastSentIdentities.includes(localId)) {
        sendFloor(readCurrentHumanSpeakerSamples());
      }
    };

    // Периодическая ре-синхронизация пока есть активные спикеры:
    // продлевает свежий TTL на сервере при долгой речи и сбрасывает зависшее состояние при пропущенном событии
    const floorHeartbeat = window.setInterval(() => {
      if (!activeAgentRef.current || activeAgentRef.current.mode !== "active_voice") return;
      const current = readCurrentHumanSpeakerSamples();
      if (current.length > 0 || lastSentIdentities.length > 0) {
        sendFloor(current, current.length > 0);
      }
    }, 1800);

    room.on(RoomEvent.ActiveSpeakersChanged, handleActiveSpeakers);
    room.on(RoomEvent.TrackMuted, handleLocalMicMuted);
    room.on(RoomEvent.LocalTrackUnpublished, handleLocalMicMuted);
    return () => {
      clearBargeInPoll();
      window.clearInterval(floorHeartbeat);
      room.off(RoomEvent.ActiveSpeakersChanged, handleActiveSpeakers);
      room.off(RoomEvent.TrackMuted, handleLocalMicMuted);
      room.off(RoomEvent.LocalTrackUnpublished, handleLocalMicMuted);
      if (
        lastSentIdentities.length > 0 &&
        activeAgentRef.current &&
        activeAgentRef.current.mode === "active_voice"
      ) {
        void api
          .updateAgentFloor(session.chatToken, session.meeting.id, {
            speakingIdentities: [],
            bargeIn: false,
          })
          .catch(() => {});
      }
    };
  }, [room, session.chatToken, session.meeting.id]);

  // Клиентский VAD → Серверный STT (Вариант 1) / опциональный браузерный Web Speech
  // ВАЖНО: запускается ТОЛЬКО когда микрофон реально включён (localMicActive === true).
  useEffect(() => {
    const shouldRun =
      Boolean(activeAgent && activeAgent.mode === "active_voice") &&
      sttMode !== "off" &&
      !directCallId &&
      localMicActive &&
      Boolean(localMicMediaTrack);

    if (!shouldRun) {
      sttControllerRef.current?.stop();
      sttControllerRef.current = null;
      setInterimCaption("");
      setInterimWakeDetected(false);
      return;
    }

    const controller = new ClientLocalSttController({
      onInterim: (text, wakeDetected) => {
        if (audioPlayerRef.current?.getIsPlaying()) {
          if (!wakeDetected) return;
          audioPlayerRef.current.stop();
        }
        setInterimCaption(text);
        setInterimWakeDetected(wakeDetected);
      },
      shouldSuppressCapture: () => Boolean(audioPlayerRef.current?.getIsPlaying()),
      onAudioChunk: async (chunk) => {
        const res = await api.submitTranscriptAudioChunk(session.chatToken, session.meeting.id, {
          audioBase64: chunk.audioBase64,
          mimeType: chunk.mimeType,
          language: chunk.language,
          startedAt: chunk.startedAt,
          endedAt: chunk.endedAt,
          source: "server_stt",
        });
        return {
          text: res.utterance?.text ?? null,
          engine: res.engine,
          model: res.model,
          latencyMs: res.latencyMs,
          ignored: res.ignored,
        };
      },
      onFinal: (utterance) => {
        const wake = detectWakeWord(utterance.text, clientAiSettingsRef.current.wakeWords);
        if (wake.matched) {
          audioPlayerRef.current?.stop();
        } else if (
          audioPlayerRef.current?.isLikelyOwnEcho(utterance.text) ||
          audioPlayerRef.current?.getIsPlaying()
        ) {
          // Не отправляем эхо собственного голоса Плюшкина из динамиков обратно в транскрипт
          return;
        }
        void api
          .submitTranscriptUtterance(session.chatToken, session.meeting.id, {
            text: utterance.text,
            isFinal: true,
            source: utterance.source,
            language: "ru",
            confidence: utterance.confidence,
            startedAt: utterance.startedAt,
            endedAt: utterance.endedAt,
          })
          .catch(() => {});
      },
      onStatusChange: (status) => {
        setSttStatus(status);
      },
    });
    controller.setWakeWords(clientAiSettings.wakeWords);
    controller.setServerSttAvailable(clientAiSettings.serverSttAvailable);
    sttControllerRef.current = controller;

    void controller.start(sttMode, localMicMediaTrack);

    return () => {
      controller.stop();
      if (sttControllerRef.current === controller) {
        sttControllerRef.current = null;
      }
    };
  }, [
    activeAgent?.mode,
    activeAgent?.sessionId,
    clientAiSettings.serverSttAvailable,
    clientAiSettings.wakeWords,
    directCallId,
    localMicActive,
    localMicMediaTrack,
    session.chatToken,
    session.meeting.id,
    sttMode,
  ]);

  const inviteAgentWithMode = useCallback(
    async (mode: AgentMode, explicitAgentId?: string) => {
      if (!userToken || agentBusy) return;
      setAgentBusy(true);
      setActionError(null);
      try {
        const targetAgent =
          (explicitAgentId ? agents.find((a) => a.id === explicitAgentId) : null) ??
          agents.find((a) => a.slug === "plushkin") ??
          agents[0];
        if (!targetAgent) {
          throw new Error("Нет зарегистрированных ИИ-агентов (запустите apps/ai-agent)");
        }
        const res = await api.inviteAgent(userToken, session.meeting.id, targetAgent.id, mode);
        setActiveAgent({
          sessionId: res.session.id,
          agentId: targetAgent.id,
          displayName: targetAgent.displayName,
          mode,
          status: "requested",
        });
        pushToast({
          message: `«${targetAgent.displayName}» подключен (${mode === "active_voice" ? "Активный" : "Постобработка"})`,
          tone: "success",
          icon: "ai",
        });
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Ошибка подключения ИИ-агента");
      } finally {
        setAgentBusy(false);
      }
    },
    [agentBusy, agents, pushToast, session.meeting.id, userToken],
  );

  const switchAgentMode = useCallback(
    async (mode: AgentMode) => {
      if (!userToken || agentBusy || !activeAgent || activeAgent.mode === mode) return;
      setAgentBusy(true);
      setActionError(null);
      try {
        await api.switchAgentMode(userToken, session.meeting.id, mode);
        setActiveAgent((prev) => (prev ? { ...prev, mode } : prev));
        pushToast({
          message: `Режим Плюшкина: ${mode === "active_voice" ? "Активный" : "Постобработка"}`,
          tone: "info",
          icon: "ai",
        });
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Ошибка переключения режима агента");
      } finally {
        setAgentBusy(false);
      }
    },
    [activeAgent, agentBusy, pushToast, session.meeting.id, userToken],
  );

  const disconnectAgent = useCallback(async () => {
    if (!userToken || agentBusy || !activeAgent) return;
    setAgentBusy(true);
    setActionError(null);
    try {
      await api.disconnectAgent(userToken, session.meeting.id, activeAgent.sessionId);
      setActiveAgent(null);
      audioPlayerRef.current?.stop();
      pushToast({ message: "ИИ-агент отключен", tone: "info", icon: "ai" });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Ошибка отключения ИИ-агента");
    } finally {
      setAgentBusy(false);
    }
  }, [activeAgent, agentBusy, pushToast, session.meeting.id, userToken]);

  const stopAgentSpeech = useCallback(() => {
    audioPlayerRef.current?.stop();
    void api.stopAgentSpeech(session.chatToken, session.meeting.id).catch(() => {});
  }, [session.chatToken, session.meeting.id]);

  const sendManualUtterance = useCallback(
    async (text: string, forceDirect: boolean) => {
      await api.submitTranscriptUtterance(session.chatToken, session.meeting.id, {
        text,
        isFinal: true,
        source: "manual",
        language: "ru",
        forceDirect,
      });
    },
    [session.chatToken, session.meeting.id],
  );

  const toggleAiAgent = useCallback(async () => {
    if (activeAgent) {
      await disconnectAgent();
    } else {
      await inviteAgentWithMode("active_voice");
    }
  }, [activeAgent, disconnectAgent, inviteAgentWithMode]);

  const handleChangePlushkinVoice = useCallback(
    async (engine: TtsEngine, voice: string) => {
      if (!userToken || userRole !== "admin") return;
      setPlushkinVoiceChanging(true);
      try {
        const res = await api.updateAdminAiConfig(userToken, {
          ttsEngine: engine,
          ttsVoice: voice,
        });
        setPlushkinTtsEngine(res.config.ttsEngine);
        setPlushkinTtsVoice(res.config.ttsVoice);
        const presetLabel = findTtsVoicePreset(res.config.ttsVoice)?.shortLabel || res.config.ttsVoice;
        pushToast({
          message: `Голос Плюшкина обновлён: ${presetLabel}`,
          tone: "info",
          icon: "join",
        });
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Не удалось сменить голос Плюшкина");
      } finally {
        setPlushkinVoiceChanging(false);
      }
    },
    [pushToast, userRole, userToken],
  );

  return (
    <RoomContext.Provider value={room}>
      <div
        data-lk-theme="default"
        className={
          isMinimized
            ? "contents"
            : canMinimize
              ? "fixed inset-0 z-50 h-[100dvh] w-full overflow-hidden"
              : "h-[100dvh] w-full overflow-hidden"
        }
      >
        <MeetingWorkspace
          session={session}
          meetingTitle={meetingTitle}
          userToken={userToken}
          isEmployee={isEmployee}
          isHost={isHost}
          currentUserId={currentUserId}
          directCallId={directCallId}
          directCallRinging={directCallRinging}
          mediaConfig={mediaConfig}
          onChangeMediaConfig={setMediaConfig}
          onLeave={onLeave}
          leavingRef={leavingRef}
          leaveHandlerRef={leaveHandlerRef}
          suppressMediaDeviceErrorRef={suppressMediaDeviceErrorRef}
          wakeLock={wakeLock}
          reconnectPhase={reconnectPhase}
          reconnectAttempt={reconnectAttempt}
          reconnectMessage={reconnectMessage}
          reconnectBusy={reconnectBusy}
          onManualReconnect={handleManualReconnect}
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
          agents={agents}
          agentBusy={agentBusy}
          onToggleAiAgent={() => void toggleAiAgent()}
          onInviteAgentWithMode={(mode, agentId) => void inviteAgentWithMode(mode, agentId)}
          onSwitchAgentMode={(mode) => void switchAgentMode(mode)}
          onDisconnectAgent={() => void disconnectAgent()}
          onStopAgentSpeech={stopAgentSpeech}
          onActiveAgentChange={setActiveAgent}
          agentVoiceMuted={agentVoiceMuted}
          onToggleAgentVoiceMuted={() => setAgentVoiceMuted((prev) => !prev)}
          isAgentPlayingAudio={isAgentPlayingAudio}
          sttMode={sttMode}
          onChangeSttMode={setSttMode}
          sttStatus={sttStatus}
          interimCaption={interimCaption}
          interimWakeDetected={interimWakeDetected}
          transcriptSegments={transcriptSegments}
          latestHeartbeat={latestHeartbeat}
          toolLogs={toolLogs}
          toolProgress={toolProgress}
          meetingInsights={meetingInsights}
          speakerTalkTime={speakerTalkTime}
          onInsightsChange={mergeInsightsIfNewer}
          onRefreshInsights={refreshInsights}
          onSendManualUtterance={sendManualUtterance}
          plushkinTtsEngine={plushkinTtsEngine}
          plushkinTtsVoice={plushkinTtsVoice}
          canChangePlushkinVoice={Boolean(userToken && userRole === "admin")}
          plushkinVoiceChanging={plushkinVoiceChanging}
          onChangePlushkinVoice={handleChangePlushkinVoice}
          lobbyEnabled={lobbyEnabled}
          lobbyBusy={lobbyBusy}
          lobbyRequests={lobbyRequests}
          resolvingLobbyId={resolvingLobbyId}
          onToggleLobby={() => void toggleLobby()}
          onAdmitGuest={(id) => void handleAdmitGuest(id)}
          onRejectGuest={(id) => void handleRejectGuest(id)}
          callStartedAt={callStartedAt}
          canMinimize={canMinimize}
          isMinimized={isMinimized}
          onMinimize={onMinimize}
          onExpand={onExpand}
          desktopHeaderSlot={desktopHeaderSlot}
          mobileHeaderSlot={mobileHeaderSlot}
        />
      </div>
    </RoomContext.Provider>
  );
}
