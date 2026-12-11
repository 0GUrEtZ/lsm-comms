import { createAudioPlayer, type AudioPlayer } from "expo-audio";
import { File, Paths } from "expo-file-system";
import * as Speech from "expo-speech";
import type { AgentSpeechEventDTO } from "./types";

const EMOJI_OR_SYMBOL_REGEX = /[\p{Extended_Pictographic}\uFE0F\u200D]/gu;
const URL_REGEX = /https?:\/\/[^\s)<>]+/gi;
const UUID_REGEX = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/**
 * Strips Markdown, URLs, UUIDs, quotes, emojis, and technical punctuation
 * so native mobile TTS reads natural Russian speech cleanly.
 */
export function sanitizeTextForSpeechMobile(text: string): string {
  if (!text) return "";
  let s = text;

  s = s.replace(/```[\s\S]*?```/g, " ");
  s = s.replace(/`([^`]*)`/g, "$1");
  s = s.replace(/\[([^\]]+)\]\((?:https?:\/\/[^)]+)\)/gi, "$1");
  s = s.replace(URL_REGEX, "ссылка в чате");
  s = s.replace(UUID_REGEX, "");
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  s = s.replace(/^\s*[-*•+]\s+/gm, "");
  s = s.replace(/(\*{1,3}|_{1,3}|~~)/g, "");
  s = s.replace(EMOJI_OR_SYMBOL_REGEX, " ");
  s = s.replace(/[«»„"“”'`~^*_#|\\/<>{}[\]()]/g, " ");
  s = s.replace(/\s*[—–]\s*/g, ", ");
  s = s.replace(/[:;]+(?=\s|$)/g, ".");
  s = s.replace(/([.!?,]){2,}/g, "$1");
  s = s.replace(/\s+/g, " ").trim();

  if (s.length > 420) {
    const cut = s.slice(0, 420);
    const lastEnd = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
    s = lastEnd > 140 ? cut.slice(0, lastEnd + 1).trim() : `${cut.trim()}...`;
  }

  return s;
}

function extensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("mpeg") || lower.includes("mp3")) return "mp3";
  if (lower.includes("ogg")) return "ogg";
  return "wav";
}

/**
 * Native mobile audio player for Plushkin's spoken replies.
 * Plays server-synthesized Edge Neural / Piper / TTS API audio from a cache file
 * via expo-audio without altering LiveKit WebRTC AudioSession, falling back
 * gracefully to expo-speech when audio bytes are absent or playback fails.
 */
export interface MobileFloorSpeakerSample {
  identity: string;
  audioLevel?: number;
}

export interface MobileBargeInPlaybackState {
  isPlaying: boolean;
  priority: "direct" | "heartbeat" | null;
  startedAtMs: number;
}

export class MobileFloorBargeInTracker {
  private readonly directGraceMs = 1_200;
  private readonly directHoldMs = 1_500;
  private readonly heartbeatGraceMs = 700;
  private readonly heartbeatHoldMs = 900;
  private readonly briefPauseToleranceMs = 350;
  private readonly minAudioLevel = 0.14;

  private overlapStartedAt: number | null = null;
  private lastOverlapAt: number | null = null;
  private triggeredForPlaybackStart: number | null = null;

  public reset(): void {
    this.overlapStartedAt = null;
    this.lastOverlapAt = null;
    this.triggeredForPlaybackStart = null;
  }

  public evaluate(
    speakers: readonly MobileFloorSpeakerSample[],
    playback: MobileBargeInPlaybackState,
    nowMs = Date.now(),
  ): { shouldBargeIn: boolean; eligibleSpeakers: string[] } {
    if (!playback.isPlaying) {
      this.reset();
      return { shouldBargeIn: false, eligibleSpeakers: [] };
    }

    const eligibleSpeakers = speakers
      .filter((s) => {
        if (typeof s.audioLevel !== "number" || !Number.isFinite(s.audioLevel) || s.audioLevel <= 0) {
          return true;
        }
        return s.audioLevel >= this.minAudioLevel;
      })
      .map((s) => s.identity);

    if (this.triggeredForPlaybackStart === playback.startedAtMs) {
      return { shouldBargeIn: false, eligibleSpeakers };
    }

    const isHeartbeat = playback.priority === "heartbeat";
    const graceMs = isHeartbeat ? this.heartbeatGraceMs : this.directGraceMs;
    const holdMs = isHeartbeat ? this.heartbeatHoldMs : this.directHoldMs;
    const elapsedMs = Math.max(0, nowMs - playback.startedAtMs);

    if (elapsedMs < graceMs) {
      this.overlapStartedAt = null;
      this.lastOverlapAt = null;
      return { shouldBargeIn: false, eligibleSpeakers };
    }

    if (eligibleSpeakers.length > 0) {
      if (this.overlapStartedAt === null) {
        this.overlapStartedAt = nowMs;
      }
      this.lastOverlapAt = nowMs;
      if (nowMs - this.overlapStartedAt >= holdMs) {
        this.triggeredForPlaybackStart = playback.startedAtMs;
        this.overlapStartedAt = null;
        this.lastOverlapAt = null;
        return { shouldBargeIn: true, eligibleSpeakers };
      }
      return { shouldBargeIn: false, eligibleSpeakers };
    }

    if (
      this.overlapStartedAt !== null &&
      this.lastOverlapAt !== null &&
      nowMs - this.lastOverlapAt > this.briefPauseToleranceMs
    ) {
      this.overlapStartedAt = null;
      this.lastOverlapAt = null;
    }

    return { shouldBargeIn: false, eligibleSpeakers: [] };
  }
}

export class MobileAgentAudioPlayer {
  private muted = false;
  private playSeq = 0;
  private currentPlayer: AudioPlayer | null = null;
  private currentSub: { remove(): void } | null = null;
  private currentFile: File | null = null;
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private isPlaying = false;
  private livekitPlaying = false;
  private currentPriority: "direct" | "heartbeat" | null = null;
  private startedAtMs = 0;
  private onSpeakingChange?: (speaking: boolean, speechId: string | null) => void;

  constructor(onSpeakingChange?: (speaking: boolean, speechId: string | null) => void) {
    this.onSpeakingChange = onSpeakingChange;
  }

  public getIsPlaying(): boolean {
    return this.isPlaying;
  }

  public getPlaybackState(): MobileBargeInPlaybackState {
    return {
      isPlaying: this.isPlaying,
      priority: this.currentPriority,
      startedAtMs: this.startedAtMs,
    };
  }

  private clearTimer(): void {
    if (this.watchdogTimer !== null) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private setSpeaking(speaking: boolean, speechId: string | null): void {
    if (!speaking) {
      this.currentPriority = null;
      this.startedAtMs = 0;
    }
    if (this.isPlaying === speaking && (!speaking || speechId === null)) {
      return;
    }
    this.isPlaying = speaking;
    this.onSpeakingChange?.(speaking, speechId);
  }

  public stopSpeakingTimer(): void {
    this.clearTimer();
    if (this.livekitPlaying) {
      this.livekitPlaying = false;
      this.setSpeaking(false, null);
    }
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      this.stop();
    }
  }

  public stop(): void {
    this.playSeq++;
    this.clearTimer();
    this.livekitPlaying = false;
    this.cleanupNativePlayer();
    try {
      void Speech.stop().catch(() => {});
    } catch {
      // ignore
    }
    this.setSpeaking(false, null);
  }

  private cleanupNativePlayer(): void {
    if (this.currentSub) {
      try {
        this.currentSub.remove();
      } catch {
        // ignore
      }
      this.currentSub = null;
    }
    if (this.currentPlayer) {
      try {
        this.currentPlayer.pause();
        this.currentPlayer.remove();
      } catch {
        // ignore
      }
      this.currentPlayer = null;
    }
    if (this.currentFile) {
      const f = this.currentFile;
      this.currentFile = null;
      try {
        if (f.exists) {
          f.delete();
        }
      } catch {
        // ignore
      }
    }
  }

  public play(event: AgentSpeechEventDTO): void {
    const cleanText = sanitizeTextForSpeechMobile(event.text) || event.text.trim();
    const priority = event.priority ?? "direct";
    if (event.deliveredViaLivekit) {
      this.stop();
      if (!this.muted) {
        const seq = this.playSeq;
        const estMs = Math.min(25_000, Math.max(1_800, cleanText.length * 65));
        this.livekitPlaying = true;
        this.currentPriority = priority;
        this.startedAtMs = Date.now();
        this.setSpeaking(true, event.speechId);
        this.watchdogTimer = setTimeout(() => {
          this.watchdogTimer = null;
          if (seq === this.playSeq && this.livekitPlaying) {
            this.livekitPlaying = false;
            this.setSpeaking(false, null);
          }
        }, estMs);
      }
      return;
    }
    if (this.muted) return;
    this.stop();
    const seq = ++this.playSeq;
    this.currentPriority = priority;
    this.startedAtMs = Date.now();

    if (event.audioBase64 && event.audioMimeType) {
      const played = this.playBase64Audio(
        event.audioBase64,
        event.audioMimeType,
        seq,
        cleanText,
        event.speechId,
      );
      if (played) return;
    }

    if (cleanText) {
      this.speakViaNativeTts(cleanText, seq, event.speechId);
    }
  }

  private playBase64Audio(
    base64: string,
    mimeType: string,
    seq: number,
    fallbackText: string,
    speechId: string,
  ): boolean {
    try {
      const ext = extensionForMime(mimeType);
      const file = new File(Paths.cache, `plushkin-tts-${Date.now()}-${seq}.${ext}`);
      file.create({ overwrite: true });
      file.write(base64, { encoding: "base64" });

      if (seq !== this.playSeq) {
        try {
          file.delete();
        } catch {
          // ignore
        }
        return true;
      }

      const player = createAudioPlayer(file.uri);
      this.currentFile = file;
      this.currentPlayer = player;
      this.setSpeaking(true, speechId);

      this.watchdogTimer = setTimeout(() => {
        this.watchdogTimer = null;
        if (seq === this.playSeq) {
          this.cleanupNativePlayer();
          this.setSpeaking(false, null);
        }
      }, 30_000);

      this.currentSub = player.addListener("playbackStatusUpdate", (status) => {
        if (seq !== this.playSeq) return;
        if (status.didJustFinish) {
          this.clearTimer();
          this.cleanupNativePlayer();
          this.setSpeaking(false, null);
        }
      });

      player.play();
      return true;
    } catch {
      this.clearTimer();
      this.cleanupNativePlayer();
      this.setSpeaking(false, null);
      if (seq === this.playSeq && fallbackText) {
        this.speakViaNativeTts(fallbackText, seq, speechId);
      }
      return false;
    }
  }

  private speakViaNativeTts(text: string, seq: number, speechId: string): void {
    if (seq !== this.playSeq) return;
    const finish = () => {
      if (seq !== this.playSeq) return;
      this.clearTimer();
      this.setSpeaking(false, null);
    };
    try {
      this.setSpeaking(true, speechId);
      const maxExpectedMs = Math.min(25_000, Math.max(6_000, text.length * 140));
      this.watchdogTimer = setTimeout(() => {
        this.watchdogTimer = null;
        finish();
      }, maxExpectedMs);

      Speech.speak(text, {
        language: "ru-RU",
        rate: 1.0,
        onDone: finish,
        onStopped: finish,
        onError: finish,
      });
    } catch {
      finish();
    }
  }
}
