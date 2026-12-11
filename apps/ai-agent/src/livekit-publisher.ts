import { spawn } from "node:child_process";
import {
  AudioFrame,
  AudioSource,
  LocalAudioTrack,
  Room,
  RoomEvent,
  TrackPublishOptions,
  TrackSource,
} from "@livekit/rtc-node";

const SAMPLE_RATE = 48_000;
const CHANNELS = 1;
const SAMPLES_PER_FRAME = 960; // 20 ms at 48 kHz

function mimeToFfmpegInputFormat(mimeType: string): string | null {
  const lower = (mimeType || "").toLowerCase();
  if (lower.includes("mpeg") || lower.includes("mp3")) return "mp3";
  if (lower.includes("wav")) return "wav";
  if (lower.includes("ogg") || lower.includes("opus")) return "ogg";
  return null;
}

function tryDecodeWav48kMonoPcm16(inputBuf: Buffer): Int16Array | null {
  if (inputBuf.length < 44) return null;
  if (inputBuf.toString("ascii", 0, 4) !== "RIFF" || inputBuf.toString("ascii", 8, 12) !== "WAVE") {
    return null;
  }

  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataLength = 0;

  let offset = 12;
  while (offset + 8 <= inputBuf.length) {
    const chunkId = inputBuf.toString("ascii", offset, offset + 4);
    const chunkSize = inputBuf.readUInt32LE(offset + 4);
    const bodyOffset = offset + 8;

    if (chunkId === "fmt " && chunkSize >= 16 && bodyOffset + 16 <= inputBuf.length) {
      audioFormat = inputBuf.readUInt16LE(bodyOffset);
      channels = inputBuf.readUInt16LE(bodyOffset + 2);
      sampleRate = inputBuf.readUInt32LE(bodyOffset + 4);
      bitsPerSample = inputBuf.readUInt16LE(bodyOffset + 14);
    } else if (chunkId === "data") {
      dataOffset = bodyOffset;
      dataLength = Math.min(chunkSize, Math.max(0, inputBuf.length - bodyOffset));
      break;
    }

    const paddedSize = chunkSize + (chunkSize % 2);
    if (bodyOffset + paddedSize <= offset) break;
    offset = bodyOffset + paddedSize;
  }

  if (
    audioFormat !== 1 ||
    channels !== CHANNELS ||
    sampleRate !== SAMPLE_RATE ||
    bitsPerSample !== 16 ||
    dataOffset < 0
  ) {
    return null;
  }

  const usableBytes = dataLength - (dataLength % 2);
  if (usableBytes < SAMPLES_PER_FRAME * 2) return null;

  const sampleCount = usableBytes / 2;
  const out = new Int16Array(sampleCount);
  const peakLimit = 31128; // ~0.95 of full-scale int16
  for (let i = 0; i < sampleCount; i++) {
    const boosted = inputBuf.readInt16LE(dataOffset + i * 2) * 1.45;
    out[i] = boosted > peakLimit ? peakLimit : boosted < -peakLimit ? -peakLimit : Math.round(boosted);
  }
  return out;
}

/**
 * Decodes synthesized speech bytes (MP3/WAV/OGG) into 48 kHz mono PCM16 frames
 * normalized slightly louder with peak limiting for crisp WebRTC/Egress audio.
 */
export async function decodeAudioToPcm48k(
  audioBase64: string,
  audioMimeType: string,
): Promise<Int16Array | null> {
  if (!audioBase64) return null;
  const inputBuf = Buffer.from(audioBase64, "base64");
  if (inputBuf.length < 64) return null;

  const fmt = mimeToFfmpegInputFormat(audioMimeType);
  if (fmt === "wav" || inputBuf.toString("ascii", 0, 4) === "RIFF") {
    const fastPcm = tryDecodeWav48kMonoPcm16(inputBuf);
    if (fastPcm) return fastPcm;
  }

  const args = ["-hide_banner", "-loglevel", "error"];
  if (fmt) {
    args.push("-f", fmt);
  }
  args.push(
    "-i",
    "pipe:0",
    "-af",
    "volume=1.45,alimiter=limit=0.95",
    "-f",
    "s16le",
    "-ar",
    String(SAMPLE_RATE),
    "-ac",
    String(CHANNELS),
    "pipe:1",
  );

  return new Promise<Int16Array | null>((resolve) => {
    const child = spawn("ffmpeg", args, { stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let stderr = "";
    let settled = false;

    const finish = (res: Int16Array | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish(null);
    }, 15_000);
    timer.unref?.();

    child.stdout.on("data", (d: Buffer) => chunks.push(d));
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < 512) stderr += d.toString();
    });
    child.stdin.on("error", () => {});
    child.on("error", (err) => {
      console.warn("[plushkin:lk-audio] ffmpeg decode spawn error:", err.message);
      finish(null);
    });
    child.on("close", (code) => {
      if (code !== 0) {
        console.warn(`[plushkin:lk-audio] ffmpeg decode exited ${code}: ${stderr.trim()}`);
        finish(null);
        return;
      }
      const raw = Buffer.concat(chunks);
      const usableBytes = raw.length - (raw.length % 2);
      if (usableBytes < SAMPLES_PER_FRAME * 2) {
        finish(null);
        return;
      }
      if (raw.byteOffset % 2 === 0) {
        finish(new Int16Array(raw.buffer, raw.byteOffset, usableBytes / 2));
        return;
      }
      const aligned = Uint8Array.from(raw.subarray(0, usableBytes));
      finish(new Int16Array(aligned.buffer, aligned.byteOffset, usableBytes / 2));
    });

    child.stdin.write(inputBuf);
    child.stdin.end();
  });
}

function toWsUrl(raw?: string | null): string | null {
  const trimmed = (raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  if (trimmed.startsWith("http://")) return `ws://${trimmed.slice("http://".length)}`;
  if (trimmed.startsWith("https://")) return `wss://${trimmed.slice("https://".length)}`;
  if (trimmed.startsWith("ws://") || trimmed.startsWith("wss://")) return trimmed;
  return null;
}

/**
 * Resolves ordered LiveKit WebSocket URLs: internal container/host URL first
 * (e.g. ws://livekit:7880), falling back to the public URL.
 */
export function resolveLivekitWsUrls(publicUrl?: string | null): string[] {
  const candidates = [
    toWsUrl(process.env.PLUSHKIN_LIVEKIT_URL),
    toWsUrl(process.env.LIVEKIT_HOST),
    toWsUrl(publicUrl),
  ];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const url of candidates) {
    if (url && !seen.has(url)) {
      seen.add(url);
      result.push(url);
    }
  }
  return result;
}

/**
 * Publishes Plushkin's synthesized speech directly into a LiveKit room as a 48 kHz
 * WebRTC microphone track so LiveKit Egress recordings capture him alongside humans.
 */
export class LivekitVoicePublisher {
  private readonly urls: string[];
  private readonly token: string;
  private readonly roomName: string;
  private readonly identity: string;
  private readonly sessionId: string;

  private room: Room | null = null;
  private source: AudioSource | null = null;
  private track: LocalAudioTrack | null = null;
  private connectInFlight: Promise<boolean> | null = null;
  private speakTail: Promise<void> = Promise.resolve();
  private speakGen = 0;
  private disposed = false;

  constructor(opts: {
    urls: string[];
    token: string;
    roomName: string;
    identity?: string;
    sessionId: string;
  }) {
    this.urls = opts.urls;
    this.token = opts.token;
    this.roomName = opts.roomName;
    this.identity = opts.identity || "agent:plushkin";
    this.sessionId = opts.sessionId;
  }

  public isConnected(): boolean {
    return Boolean(!this.disposed && this.room?.isConnected && this.source && this.track);
  }

  public async connect(timeoutMs = 5_000): Promise<boolean> {
    if (this.disposed) return false;
    if (this.isConnected()) return true;
    if (this.connectInFlight) return this.connectInFlight;

    this.connectInFlight = (async () => {
      if (!this.token || this.urls.length === 0) {
        return false;
      }

      for (const url of this.urls) {
        if (this.disposed) return false;
        const room = new Room();
        let source: AudioSource | null = null;
        let track: LocalAudioTrack | null = null;

        try {
          let connectTimer: ReturnType<typeof setTimeout> | null = null;
          let timedOut = false;
          const connectPromise = room.connect(url, this.token, {
            autoSubscribe: false,
            dynacast: false,
          });
          try {
            await Promise.race([
              connectPromise,
              new Promise<never>((_, reject) => {
                connectTimer = setTimeout(() => {
                  timedOut = true;
                  reject(new Error(`LiveKit connect timeout (${timeoutMs}ms)`));
                }, timeoutMs);
                connectTimer.unref?.();
              }),
            ]);
          } finally {
            if (connectTimer) {
              clearTimeout(connectTimer);
              connectTimer = null;
            }
            if (timedOut || this.disposed) {
              void connectPromise
                .then(() => room.disconnect().catch(() => {}))
                .catch(() => {});
            }
          }

          if (this.disposed) {
            await room.disconnect().catch(() => {});
            return false;
          }

          if (!room.localParticipant) {
            throw new Error("Missing localParticipant");
          }

          source = new AudioSource(SAMPLE_RATE, CHANNELS);
          track = LocalAudioTrack.createAudioTrack("plushkin-voice", source);
          const pubOpts = new TrackPublishOptions({
            source: TrackSource.SOURCE_MICROPHONE,
            dtx: true,
          });
          await room.localParticipant.publishTrack(track, pubOpts);

          if (this.disposed) {
            await track.close(true).catch(() => {});
            await room.disconnect().catch(() => {});
            return false;
          }

          // Prime LiveKit SFU & Egress subscription immediately with 100 ms of silence
          for (let i = 0; i < 5; i++) {
            if (this.disposed) {
              await track.close(true).catch(() => {});
              await room.disconnect().catch(() => {});
              return false;
            }
            await source.captureFrame(
              new AudioFrame(
                new Int16Array(SAMPLES_PER_FRAME),
                SAMPLE_RATE,
                CHANNELS,
                SAMPLES_PER_FRAME,
              ),
            );
            if (this.disposed) {
              await track.close(true).catch(() => {});
              await room.disconnect().catch(() => {});
              return false;
            }
          }

          room.on(RoomEvent.Disconnected, () => {
            if (this.room === room) {
              const oldTrack = this.track;
              const oldSource = this.source;
              this.room = null;
              this.track = null;
              this.source = null;
              this.speakGen += 1;
              if (oldTrack) {
                void oldTrack.close(true).catch(() => {});
              } else if (oldSource) {
                void oldSource.close().catch(() => {});
              }
            }
          });

          if (this.disposed) {
            await track.close(true).catch(() => {});
            await room.disconnect().catch(() => {});
            return false;
          }

          this.room = room;
          this.source = source;
          this.track = track;
          console.info(
            `[plushkin:lk-audio] Connected session=${this.sessionId.slice(0, 8)} room=${this.roomName} identity=${this.identity} url=${url}`,
          );
          return true;
        } catch (err) {
          console.warn(
            `[plushkin:lk-audio] Failed connecting to ${url} for room=${this.roomName}:`,
            err instanceof Error ? err.message : String(err),
          );
          if (track) {
            await track.close(true).catch(() => {});
          } else if (source) {
            await source.close().catch(() => {});
          }
          await room.disconnect().catch(() => {});
        }
      }

      return false;
    })().finally(() => {
      this.connectInFlight = null;
    });

    return this.connectInFlight;
  }

  public stopSpeaking(): void {
    this.speakGen += 1;
    try {
      this.source?.clearQueue();
    } catch {
      // ignore if already closed
    }
  }

  public async speakPcm(
    pcm16: Int16Array,
    shouldAbort?: () => boolean,
  ): Promise<{ completed: boolean; durationMs: number }> {
    this.stopSpeaking();
    const myGen = this.speakGen;

    const run = async (): Promise<{ completed: boolean; durationMs: number }> => {
      const startedAt = Date.now();
      const source = this.source;
      if (!source || !this.isConnected()) {
        return { completed: false, durationMs: Date.now() - startedAt };
      }

      const isAborted = () =>
        myGen !== this.speakGen ||
        this.disposed ||
        !this.isConnected() ||
        Boolean(shouldAbort?.());

      try {
        // 60 ms lead-in silence so Opus / Egress never clip the first syllable
        for (let i = 0; i < 3; i++) {
          if (isAborted()) {
            try {
              source.clearQueue();
            } catch {}
            return { completed: false, durationMs: Date.now() - startedAt };
          }
          await source.captureFrame(
            new AudioFrame(
              new Int16Array(SAMPLES_PER_FRAME),
              SAMPLE_RATE,
              CHANNELS,
              SAMPLES_PER_FRAME,
            ),
          );
        }

        for (let offset = 0; offset < pcm16.length; offset += SAMPLES_PER_FRAME) {
          if (isAborted()) {
            try {
              source.clearQueue();
            } catch {}
            return { completed: false, durationMs: Date.now() - startedAt };
          }
          const end = Math.min(offset + SAMPLES_PER_FRAME, pcm16.length);
          let frameData: Int16Array;
          if (end - offset === SAMPLES_PER_FRAME) {
            frameData = pcm16.slice(offset, end);
          } else {
            frameData = new Int16Array(SAMPLES_PER_FRAME);
            frameData.set(pcm16.subarray(offset, end));
          }
          await source.captureFrame(
            new AudioFrame(frameData, SAMPLE_RATE, CHANNELS, SAMPLES_PER_FRAME),
          );
        }

        // 160 ms tail silence + playout drain
        for (let i = 0; i < 8; i++) {
          if (isAborted()) {
            try {
              source.clearQueue();
            } catch {}
            return { completed: false, durationMs: Date.now() - startedAt };
          }
          await source.captureFrame(
            new AudioFrame(
              new Int16Array(SAMPLES_PER_FRAME),
              SAMPLE_RATE,
              CHANNELS,
              SAMPLES_PER_FRAME,
            ),
          );
        }

        await source.waitForPlayout();
        if (isAborted()) {
          return { completed: false, durationMs: Date.now() - startedAt };
        }
        return { completed: true, durationMs: Date.now() - startedAt };
      } catch (err) {
        console.warn(
          `[plushkin:lk-audio] Playback error session=${this.sessionId.slice(0, 8)}:`,
          err instanceof Error ? err.message : String(err),
        );
        try {
          source.clearQueue();
        } catch {}
        return { completed: false, durationMs: Date.now() - startedAt };
      }
    };

    const prev = this.speakTail;
    let resolveResult!: (res: { completed: boolean; durationMs: number }) => void;
    const resultPromise = new Promise<{ completed: boolean; durationMs: number }>((resolve) => {
      resolveResult = resolve;
    });
    this.speakTail = prev.then(async () => {
      const res = await run();
      resolveResult(res);
    });
    return resultPromise;
  }

  public async disconnect(): Promise<void> {
    this.disposed = true;
    this.stopSpeaking();

    if (this.connectInFlight) {
      await Promise.race([
        this.connectInFlight.catch(() => {}),
        new Promise<void>((r) => {
          const t = setTimeout(r, 1_500);
          t.unref?.();
        }),
      ]);
    }

    const room = this.room;
    const track = this.track;
    const source = this.source;
    this.room = null;
    this.track = null;
    this.source = null;

    if (track?.sid && room?.isConnected) {
      await room.localParticipant?.unpublishTrack(track.sid, true).catch(() => {});
    }
    if (track) {
      await track.close(true).catch(() => {});
    } else if (source) {
      await source.close().catch(() => {});
    }
    await room?.disconnect().catch(() => {});
  }
}
