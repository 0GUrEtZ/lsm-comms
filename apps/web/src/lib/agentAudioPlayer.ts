import type { AgentSpeechEventDTO } from "@lsm/shared";

/**
 * Plays Plushkin's spoken replies locally:
 * - Server-synthesized local TTS audio (Piper / Kokoro / System OS WAV/MP3 base64)
 * - Automatic fallback to browser SpeechSynthesis (ru-RU)
 * Supports instant stop on barge-in (when a colleague starts speaking).
 */
export class AgentAudioPlayer {
  private muted = false;
  private sinkId = "";
  private playSeq = 0;
  private currentAudio: HTMLAudioElement | null = null;
  private currentBlobUrl: string | null = null;
  private isPlaying = false;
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

  public stop(): void {
    this.playSeq++;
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
      this.onSpeakingChange?.(false, null);
    }
  }

  public play(event: AgentSpeechEventDTO): void {
    if (this.muted) return;
    this.stop();
    const seq = ++this.playSeq;

    // 1. Server-synthesized local TTS (Piper / OpenAI-compatible local TTS / OS TTS)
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
            this.onSpeakingChange?.(false, null);
          }
        };

        const triggerFallback = () => {
          if (fallbackTriggered) return;
          fallbackTriggered = true;
          cleanup();
          if (this.muted || seq !== this.playSeq) return;
          this.speakWithBrowserSynthesis(event.text, event.speechId, seq);
        };

        audio.onended = cleanup;
        audio.onerror = triggerFallback;

        void audio.play().catch(triggerFallback);
        return;
      } catch {
        // Fallback to browser synthesis
      }
    }

    // 2. Local browser speechSynthesis fallback
    this.speakWithBrowserSynthesis(event.text, event.speechId, seq);
  }

  private speakWithBrowserSynthesis(text: string, speechId: string, seq: number): void {
    if (this.muted || seq !== this.playSeq) return;
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const clean = text.trim();
    if (!clean) return;

    try {
      const utter = new SpeechSynthesisUtterance(clean);
      utter.lang = "ru-RU";
      utter.rate = 1.04;

      const voices = window.speechSynthesis.getVoices();
      const ruVoice =
        voices.find((v) => v.lang.toLowerCase().startsWith("ru") && /dmitri|milena|yuri|irina|google/i.test(v.name)) ??
        voices.find((v) => v.lang.toLowerCase().startsWith("ru"));
      if (ruVoice) {
        utter.voice = ruVoice;
      }

      utter.onstart = () => {
        if (seq !== this.playSeq) return;
        this.isPlaying = true;
        this.onSpeakingChange?.(true, speechId);
      };
      utter.onend = () => {
        if (seq !== this.playSeq) return;
        this.isPlaying = false;
        this.onSpeakingChange?.(false, null);
      };
      utter.onerror = () => {
        if (seq !== this.playSeq) return;
        this.isPlaying = false;
        this.onSpeakingChange?.(false, null);
      };

      window.speechSynthesis.speak(utter);
    } catch {
      if (seq === this.playSeq) {
        this.isPlaying = false;
        this.onSpeakingChange?.(false, null);
      }
    }
  }
}
