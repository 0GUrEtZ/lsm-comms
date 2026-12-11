export interface FloorSpeakerSample {
  identity: string;
  /** Optional LiveKit audioLevel in 0..1 range; 0/undefined means unknown/unavailable */
  audioLevel?: number;
}

export interface BargeInPlaybackState {
  isPlaying: boolean;
  priority: "direct" | "heartbeat" | null;
  startedAtMs: number;
}

export interface FloorBargeInOptions {
  /** Minimum ms after Plushkin starts a direct reply before voice barge-in is accepted */
  directGraceMs?: number;
  /** Minimum ms of sustained human speech required to barge in on a direct reply */
  directHoldMs?: number;
  /** Minimum ms after Plushkin starts a heartbeat reply before voice barge-in is accepted */
  heartbeatGraceMs?: number;
  /** Minimum ms of sustained human speech required to barge in on a heartbeat reply */
  heartbeatHoldMs?: number;
  /** Brief silence tolerance (ms) inside a sustained speech burst before resetting hold timer */
  briefPauseToleranceMs?: number;
  /** Minimum LiveKit audioLevel (when > 0 is reported) to ignore quiet mic bleed/echo */
  minAudioLevel?: number;
}

export interface FloorBargeInEvaluation {
  shouldBargeIn: boolean;
  eligibleSpeakers: string[];
  /** Remaining ms until barge-in would trigger if speakers continue talking, or null */
  pendingRemainingMs: number | null;
}

export const DEFAULT_BARGE_IN_OPTIONS: Required<FloorBargeInOptions> = {
  directGraceMs: 1_200,
  directHoldMs: 1_500,
  heartbeatGraceMs: 700,
  heartbeatHoldMs: 900,
  briefPauseToleranceMs: 350,
  minAudioLevel: 0.14,
};

/**
 * Resilient barge-in detector shared by Web/Desktop (and mirrored on Mobile).
 * Prevents brief noises, coughs, backchannels ("угу"/"ага"), and speaker-to-mic echo
 * from immediately cutting off Plushkin mid-sentence, while still yielding cleanly when
 * a participant speaks over him persistently.
 */
export class FloorBargeInTracker {
  private readonly opts: Required<FloorBargeInOptions>;
  private overlapStartedAt: number | null = null;
  private lastOverlapAt: number | null = null;
  private triggeredForPlaybackStart: number | null = null;

  constructor(options?: FloorBargeInOptions) {
    this.opts = {
      directGraceMs: options?.directGraceMs ?? DEFAULT_BARGE_IN_OPTIONS.directGraceMs,
      directHoldMs: options?.directHoldMs ?? DEFAULT_BARGE_IN_OPTIONS.directHoldMs,
      heartbeatGraceMs: options?.heartbeatGraceMs ?? DEFAULT_BARGE_IN_OPTIONS.heartbeatGraceMs,
      heartbeatHoldMs: options?.heartbeatHoldMs ?? DEFAULT_BARGE_IN_OPTIONS.heartbeatHoldMs,
      briefPauseToleranceMs:
        options?.briefPauseToleranceMs ?? DEFAULT_BARGE_IN_OPTIONS.briefPauseToleranceMs,
      minAudioLevel: options?.minAudioLevel ?? DEFAULT_BARGE_IN_OPTIONS.minAudioLevel,
    };
  }

  public reset(): void {
    this.overlapStartedAt = null;
    this.lastOverlapAt = null;
    this.triggeredForPlaybackStart = null;
  }

  public evaluate(
    speakers: readonly FloorSpeakerSample[],
    playback: BargeInPlaybackState,
    nowMs = Date.now(),
  ): FloorBargeInEvaluation {
    if (!playback.isPlaying) {
      this.reset();
      return { shouldBargeIn: false, eligibleSpeakers: [], pendingRemainingMs: null };
    }

    const eligibleSpeakers = speakers
      .filter((s) => {
        if (typeof s.audioLevel !== "number" || !Number.isFinite(s.audioLevel) || s.audioLevel <= 0) {
          return true;
        }
        return s.audioLevel >= this.opts.minAudioLevel;
      })
      .map((s) => s.identity);

    if (this.triggeredForPlaybackStart === playback.startedAtMs) {
      return { shouldBargeIn: false, eligibleSpeakers, pendingRemainingMs: null };
    }

    const isHeartbeat = playback.priority === "heartbeat";
    const graceMs = isHeartbeat ? this.opts.heartbeatGraceMs : this.opts.directGraceMs;
    const holdMs = isHeartbeat ? this.opts.heartbeatHoldMs : this.opts.directHoldMs;
    const elapsedMs = Math.max(0, nowMs - playback.startedAtMs);

    if (elapsedMs < graceMs) {
      this.overlapStartedAt = null;
      this.lastOverlapAt = null;
      return { shouldBargeIn: false, eligibleSpeakers, pendingRemainingMs: null };
    }

    if (eligibleSpeakers.length > 0) {
      if (this.overlapStartedAt === null) {
        this.overlapStartedAt = nowMs;
      }
      this.lastOverlapAt = nowMs;
      const heldMs = nowMs - this.overlapStartedAt;
      if (heldMs >= holdMs) {
        this.triggeredForPlaybackStart = playback.startedAtMs;
        this.overlapStartedAt = null;
        this.lastOverlapAt = null;
        return { shouldBargeIn: true, eligibleSpeakers, pendingRemainingMs: 0 };
      }
      return {
        shouldBargeIn: false,
        eligibleSpeakers,
        pendingRemainingMs: Math.max(0, holdMs - heldMs),
      };
    }

    if (
      this.overlapStartedAt !== null &&
      this.lastOverlapAt !== null &&
      nowMs - this.lastOverlapAt > this.opts.briefPauseToleranceMs
    ) {
      this.overlapStartedAt = null;
      this.lastOverlapAt = null;
    }

    return { shouldBargeIn: false, eligibleSpeakers: [], pendingRemainingMs: null };
  }
}

const PURE_STOP_COMMAND_RE =
  /^(?:(?:пожалуйста|плиз|ну|эй)[,!?\s]+)?(?:стоп|стой|хватит|тихо|тише|замолчи|молчи|подожди|погоди|секунду|секундочку|прекрати|отбой|не\s+надо|не\s+говори|stop|quiet|wait)(?:[,!?\s]+(?:пожалуйста|плиз|секунду|секундочку))?[.!?,\s]*$/i;

/**
 * Returns true if the direct command text (after stripping wake word) is purely a stop/pause
 * instruction like "стоп", "тихо", "подожди", so Plushkin can yield immediately without
 * overwriting his interrupted-speech memory.
 */
export function isExplicitStopOnlyCommand(commandText: string): boolean {
  const cleaned = commandText.trim();
  if (!cleaned || cleaned.length > 48) return false;
  return PURE_STOP_COMMAND_RE.test(cleaned);
}
