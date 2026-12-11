import {
  computeTextSimilarity,
  sanitizeTextForSpeech,
  type AgentSpeechEventDTO,
  type BargeInPlaybackState,
} from "@lsm/shared";

/**
 * Plays Plushkin's spoken replies locally:
 * - Server-synthesized neural/local TTS audio (Edge Neural / Piper ONNX / OpenAI-compatible / OS TTS)
 * - Automatic sanitized fallback to browser SpeechSynthesis (ru-RU)
 * Supports instant stop on barge-in, watchdog protection against stuck browser SpeechSynthesis,
 * and smart echo detection so wake-word barge-in is never discarded.
 */
export class AgentAudioPlayer {
  private muted = false;
  private sinkId = "";
  private playSeq = 0;
  private currentAudio: HTMLAudioElement | null = null;
  private currentBlobUrl: string | null = null;
  private watchdogTimer: number | null = null;
  private isPlaying = false;
  private playingViaLivekit = false;
  private currentPriority: "direct" | "heartbeat" | null = null;
  private startedAtMs = 0;
  private lastSpokenText = "";
  private lastEndedAt = 0;
  private onSpeakingChange?: (speaking: boolean, speechId: string | null) => void;

  constructor(onSpeakingChange?: (speaking: boolean, speechId: string | null) => void) {
    this.onSpeakingChange = onSpeakingChange;
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) this.stop();
  }

  public setSinkId(deviceId?: string | null): void {
    this.sinkId = deviceId ?? "";
    const audio = this.currentAudio as (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }) | null;
    if (audio && typeof audio.setSinkId === "function" && this.sinkId) {
      void audio.setSinkId(this.sinkId).catch(() => {});
    }
  }

  public getIsPlaying(): boolean {
    return this.isPlaying;
  }

  public getPlaybackState(): BargeInPlaybackState {
    return {
      isPlaying: this.isPlaying,
      priority: this.currentPriority,
      startedAtMs: this.startedAtMs,
    };
  }

  /**
   * Immediately clears LiveKit playback state and its heuristic watchdog timer when the
   * server confirms Plushkin returned to listening/idle, so user mic VAD resumes with zero delay.
   * Local <audio>/SpeechSynthesis fallback playback is left untouched.
   */
  public finishLivekitPlayback(): void {
    if (!this.playingViaLivekit) return;
    this.stop();
  }

  public isLikelyOwnEcho(transcript: string): boolean {
    if (!this.lastSpokenText) return false;
    if (!this.isPlaying && Date.now() - this.lastEndedAt > 2_500) {
      return false;
    }
    return computeTextSimilarity(this.lastSpokenText, transcript) >= 0.55;
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  public stop(): void {
    this.playSeq++;
    this.clearWatchdog();
    this.playingViaLivekit = false;
    if (this.currentAudio) {
      const audio = this.currentAudio;
      this.currentAudio = null;
      try {
        audio.onended = null;
        audio.onerror = null;
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
      } catch {
        // ignore
      }
    }
    if (this.currentBlobUrl) {
      URL.revokeObjectURL(this.currentBlobUrl);
      this.currentBlobUrl = null;
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore
      }
    }
    if (this.isPlaying) {
      this.isPlaying = false;
      this.currentPriority = null;
      this.startedAtMs = 0;
      this.lastEndedAt = Date.now();
      this.onSpeakingChange?.(false, null);
    } else {
      this.currentPriority = null;
      this.startedAtMs = 0;
    }
  }

  public play(event: AgentSpeechEventDTO): void {
    const cleanText = sanitizeTextForSpeech(event.text) || event.text.trim();
    const priority = event.priority ?? "direct";
    if (event.deliveredViaLivekit) {
      this.stop();
      this.lastSpokenText = cleanText;
      if (!this.muted) {
        const seq = this.playSeq;
        this.playingViaLivekit = true;
        this.isPlaying = true;
        this.currentPriority = priority;
        this.startedAtMs = Date.now();
        this.onSpeakingChange?.(true, event.speechId);
        if (typeof window !== "undefined") {
          const estMs = Math.min(25_000, Math.max(1_800, cleanText.length * 65));
          this.watchdogTimer = window.setTimeout(() => {
            if (seq === this.playSeq && this.isPlaying) {
              this.playingViaLivekit = false;
              this.isPlaying = false;
              this.currentPriority = null;
              this.startedAtMs = 0;
              this.lastEndedAt = Date.now();
              this.onSpeakingChange?.(false, null);
            }
          }, estMs);
        }
      }
      return;
    }

    if (this.muted) return;
    this.stop();
    const seq = ++this.playSeq;
    this.lastSpokenText = cleanText;
    this.currentPriority = priority;
    this.startedAtMs = Date.now();

    // 1. Server-synthesized neural/local TTS (Edge Neural / Piper / OpenAI-compatible / OS TTS)
    if (event.audioBase64 && event.audioMimeType) {
      try {
        const binary = atob(event.audioBase64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
          bytes[i] = binary.charCodeAt(i);
        }
        const blob = new Blob([bytes], { type: event.audioMimeType });
        const url = URL.createObjectURL(blob);
        this.currentBlobUrl = url;

        const audio = new Audio(url) as HTMLAudioElement & {
          setSinkId?: (id: string) => Promise<void>;
        };
        if (this.sinkId && typeof audio.setSinkId === "function") {
          void audio.setSinkId(this.sinkId).catch(() => {});
        }
        this.currentAudio = audio;
        this.isPlaying = true;
        this.onSpeakingChange?.(true, event.speechId);

        let fallbackTriggered = false;

        const cleanup = () => {
          this.clearWatchdog();
          audio.onended = null;
          audio.onerror = null;
          if (this.currentBlobUrl === url) {
            URL.revokeObjectURL(url);
            this.currentBlobUrl = null;
          }
          if (this.currentAudio === audio) {
            this.currentAudio = null;
          }
          if (seq === this.playSeq && this.isPlaying) {
            this.isPlaying = false;
            this.currentPriority = null;
            this.startedAtMs = 0;
            this.lastEndedAt = Date.now();
            this.onSpeakingChange?.(false, null);
          }
        };

        const triggerFallback = () => {
          if (fallbackTriggered) return;
          fallbackTriggered = true;
          cleanup();
          if (this.muted || seq !== this.playSeq) return;
          this.speakWithBrowserSynthesis(cleanText, event.speechId, seq);
        };

        audio.onended = cleanup;
        audio.onerror = triggerFallback;
        if (typeof window !== "undefined") {
          this.watchdogTimer = window.setTimeout(() => {
            if (seq === this.playSeq && this.isPlaying) {
              cleanup();
            }
          }, 30_000);
        }

        void audio.play().catch(triggerFallback);
        return;
      } catch {
        // Fallback to browser synthesis
      }
    }

    // 2. Local browser speechSynthesis fallback (always sanitized!)
    this.speakWithBrowserSynthesis(cleanText, event.speechId, seq);
  }

  private speakWithBrowserSynthesis(text: string, speechId: string, seq: number): void {
    if (this.muted || seq !== this.playSeq) return;
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const clean = sanitizeTextForSpeech(text) || text.trim();
    if (!clean) return;

    const finishSpeaking = () => {
      this.clearWatchdog();
      if (seq !== this.playSeq) return;
      if (this.isPlaying) {
        this.isPlaying = false;
        this.currentPriority = null;
        this.startedAtMs = 0;
        this.lastEndedAt = Date.now();
        this.onSpeakingChange?.(false, null);
      }
    };

    try {
      const utter = new SpeechSynthesisUtterance(clean);
      utter.lang = "ru-RU";
      utter.rate = 1.04;

      const voices = window.speechSynthesis.getVoices();
      const ruVoice =
        voices.find(
          (v) =>
            v.lang.toLowerCase().startsWith("ru") &&
            /dmitri|svetlana|milena|yuri|irina|google|microsoft/i.test(v.name),
        ) ?? voices.find((v) => v.lang.toLowerCase().startsWith("ru"));
      if (ruVoice) {
        utter.voice = ruVoice;
      }

      utter.onstart = () => {
        if (seq !== this.playSeq) return;
        this.isPlaying = true;
        this.onSpeakingChange?.(true, speechId);
      };
      utter.onend = finishSpeaking;
      utter.onerror = finishSpeaking;

      this.isPlaying = true;
      this.onSpeakingChange?.(true, speechId);

      // Watchdog prevents Chromium/Safari missed onend events from keeping isPlaying stuck true
      const maxExpectedMs = Math.min(25_000, Math.max(6_000, clean.length * 140));
      const checkWatchdog = () => {
        if (seq !== this.playSeq) return;
        if (!window.speechSynthesis.speaking) {
          finishSpeaking();
        } else {
          this.watchdogTimer = window.setTimeout(finishSpeaking, 6_000);
        }
      };
      this.watchdogTimer = window.setTimeout(checkWatchdog, maxExpectedMs);

      window.speechSynthesis.speak(utter);
    } catch {
      finishSpeaking();
    }
  }
}
