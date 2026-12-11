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
export class MobileAgentAudioPlayer {
  private muted = false;
  private playSeq = 0;
  private currentPlayer: AudioPlayer | null = null;
  private currentSub: { remove(): void } | null = null;
  private currentFile: File | null = null;

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      this.stop();
    }
  }

  public stop(): void {
    this.playSeq++;
    this.cleanupNativePlayer();
    try {
      void Speech.stop().catch(() => {});
    } catch {
      // ignore
    }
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
    if (event.deliveredViaLivekit) {
      this.stop();
      return;
    }
    if (this.muted) return;
    this.stop();
    const seq = ++this.playSeq;
    const cleanText = sanitizeTextForSpeechMobile(event.text) || event.text.trim();

    if (event.audioBase64 && event.audioMimeType) {
      const played = this.playBase64Audio(event.audioBase64, event.audioMimeType, seq, cleanText);
      if (played) return;
    }

    if (cleanText) {
      this.speakViaNativeTts(cleanText, seq);
    }
  }

  private playBase64Audio(
    base64: string,
    mimeType: string,
    seq: number,
    fallbackText: string,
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
      this.currentSub = player.addListener("playbackStatusUpdate", (status) => {
        if (seq !== this.playSeq) return;
        if (status.didJustFinish) {
          this.cleanupNativePlayer();
        }
      });

      player.play();
      return true;
    } catch {
      this.cleanupNativePlayer();
      if (seq === this.playSeq && fallbackText) {
        this.speakViaNativeTts(fallbackText, seq);
      }
      return false;
    }
  }

  private speakViaNativeTts(text: string, seq: number): void {
    if (seq !== this.playSeq) return;
    try {
      Speech.speak(text, {
        language: "ru-RU",
        rate: 1.0,
      });
    } catch {
      // ignore if speech engine unavailable
    }
  }
}
