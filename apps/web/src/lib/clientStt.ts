import {
  DEFAULT_WAKE_WORDS,
  detectWakeWord,
  type ClientSttMode,
  type TranscriptSource,
} from "@lsm/shared";

interface BrowserSpeechRecognitionEvent {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: {
      isFinal: boolean;
      0: { transcript: string; confidence: number };
    };
  };
}

interface BrowserSpeechRecognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type BrowserSpeechRecognitionCtor = new () => BrowserSpeechRecognition;

export interface LocalSttCallbacks {
  onInterim: (text: string, wakeDetected: boolean) => void;
  onFinal: (utterance: {
    text: string;
    source: TranscriptSource;
    confidence: number | null;
    wakeWordDetected: boolean;
    wakeCommand: string | null;
    startedAt: string;
    endedAt: string;
  }) => void;
  onStatusChange: (status: {
    state: "idle" | "loading_model" | "listening" | "error";
    engine: "whisper_local" | "web_speech" | "off";
    detail?: string;
    progress?: number;
  }) => void;
}

function getBrowserSpeechCtor(): BrowserSpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: BrowserSpeechRecognitionCtor;
    webkitSpeechRecognition?: BrowserSpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function isWebSpeechSupported(): boolean {
  return getBrowserSpeechCtor() !== null;
}

/**
 * Client-localized per-user real-time STT controller.
 * Runs ONLY on the current user's local microphone so:
 *  - backend spends ZERO CPU on real-time STT
 *  - speaker attribution is 100% accurate (no server diarization needed)
 * Supports:
 *  1) Web Speech API (instant, ultra-lightweight, ru-RU)
 *  2) Local Whisper ONNX/WASM via AudioContext + RMS VAD chunking (100% self-hosted)
 */
export class ClientLocalSttController {
  private mode: ClientSttMode = "off";
  private wakeWords: readonly string[] = DEFAULT_WAKE_WORDS;
  private whisperModel = "onnx-community/whisper-tiny";
  private callbacks: LocalSttCallbacks;

  private running = false;
  private recognition: BrowserSpeechRecognition | null = null;
  private restartTimer: number | null = null;
  private utteranceStartedAt: string | null = null;

  // Local Whisper WASM/ONNX pipeline state
  private whisperWorker: Worker | null = null;
  private audioCtx: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private ownsMediaStream = false;
  private processorNode: ScriptProcessorNode | null = null;
  private pcmChunks: Float32Array[] = [];
  private isSpeechActive = false;
  private lastVoiceMs = 0;
  private speechStartMs = 0;

  constructor(callbacks: LocalSttCallbacks) {
    this.callbacks = callbacks;
  }

  public setWakeWords(words: readonly string[]): void {
    this.wakeWords = words.length > 0 ? words : DEFAULT_WAKE_WORDS;
  }

  public setWhisperModel(model: string): void {
    if (model) this.whisperModel = model;
  }

  public async start(mode: ClientSttMode, existingMicTrack?: MediaStreamTrack | null): Promise<void> {
    this.stop();
    this.mode = mode;
    if (mode === "off") {
      this.callbacks.onStatusChange({ state: "idle", engine: "off", detail: "Локальная STT выключена" });
      return;
    }

    this.running = true;

    if (mode === "whisper_local") {
      await this.startWhisperLocal(existingMicTrack);
      return;
    }

    if (mode === "web_speech") {
      if (!this.startWebSpeech()) {
        this.callbacks.onStatusChange({
          state: "error",
          engine: "off",
          detail: "Браузерный SpeechRecognition не поддерживается — выберите «Whisper ONNX» или текстовый ввод",
        });
      }
      return;
    }

    // auto: prefer instant Web Speech if available, else Local Whisper ONNX
    if (this.startWebSpeech()) {
      return;
    }
    await this.startWhisperLocal(existingMicTrack);
  }

  public stop(): void {
    this.running = false;
    if (this.restartTimer !== null) {
      window.clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.recognition) {
      try {
        this.recognition.onend = null;
        this.recognition.onerror = null;
        this.recognition.onresult = null;
        this.recognition.stop();
      } catch {
        // ignore
      }
      this.recognition = null;
    }
    if (this.processorNode) {
      try {
        this.processorNode.disconnect();
      } catch {
        // ignore
      }
      this.processorNode = null;
    }
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    if (this.ownsMediaStream && this.mediaStream) {
      for (const t of this.mediaStream.getTracks()) t.stop();
    }
    this.mediaStream = null;
    this.ownsMediaStream = false;
    this.pcmChunks = [];
    this.isSpeechActive = false;

    if (this.whisperWorker) {
      this.whisperWorker.terminate();
      this.whisperWorker = null;
    }

    this.callbacks.onInterim("", false);
    this.callbacks.onStatusChange({ state: "idle", engine: "off" });
  }

  private startWebSpeech(): boolean {
    const Ctor = getBrowserSpeechCtor();
    if (!Ctor) return false;

    try {
      const rec = new Ctor();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = "ru-RU";

      rec.onresult = (event) => {
        if (!this.running) return;
        let interim = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const res = event.results[i];
          if (!res || !res[0]) continue;
          const transcript = res[0].transcript?.trim() ?? "";
          if (!transcript) continue;

          if (!this.utteranceStartedAt) {
            this.utteranceStartedAt = new Date().toISOString();
          }

          if (res.isFinal) {
            const wake = detectWakeWord(transcript, this.wakeWords);
            const endedAt = new Date().toISOString();
            const startedAt = this.utteranceStartedAt ?? endedAt;
            this.utteranceStartedAt = null;
            this.callbacks.onInterim("", false);
            this.callbacks.onFinal({
              text: transcript,
              source: "client_webspeech",
              confidence: typeof res[0].confidence === "number" ? res[0].confidence : null,
              wakeWordDetected: wake.matched,
              wakeCommand: wake.matched ? wake.command : null,
              startedAt,
              endedAt,
            });
          } else {
            interim += (interim ? " " : "") + transcript;
          }
        }
        if (interim) {
          const wake = detectWakeWord(interim, this.wakeWords);
          this.callbacks.onInterim(interim, wake.matched);
        }
      };

      rec.onerror = (ev) => {
        if (!this.running) return;
        if (ev.error === "not-allowed" || ev.error === "service-not-allowed") {
          this.running = false;
          this.callbacks.onStatusChange({
            state: "error",
            engine: "web_speech",
            detail: "Нет доступа к микрофону для локальной транскрибации",
          });
        }
      };

      rec.onend = () => {
        if (!this.running) return;
        this.restartTimer = window.setTimeout(() => {
          if (!this.running) return;
          try {
            rec.start();
          } catch {
            // Retry next cycle
          }
        }, 350);
      };

      this.recognition = rec;
      rec.start();
      this.callbacks.onStatusChange({
        state: "listening",
        engine: "web_speech",
        detail: "Браузерный STT (ru-RU) активен",
      });
      return true;
    } catch {
      return false;
    }
  }

  private async startWhisperLocal(existingMicTrack?: MediaStreamTrack | null): Promise<void> {
    this.callbacks.onStatusChange({
      state: "loading_model",
      engine: "whisper_local",
      detail: `Инициализация локального Whisper (${this.whisperModel})...`,
      progress: 5,
    });

    try {
      // Spawn inline module worker that dynamically loads @huggingface/transformers ONNX runtime in browser
      const workerCode = `
        let transcriber = null;
        self.onmessage = async (e) => {
          const msg = e.data;
          if (msg.type === "init") {
            try {
              const mod = await import("https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.4.0/+esm");
              mod.env.allowLocalModels = false;
              transcriber = await mod.pipeline("automatic-speech-recognition", msg.model, {
                dtype: "q8",
                progress_callback: (p) => {
                  if (typeof p.progress === "number") {
                    self.postMessage({ type: "progress", progress: Math.round(p.progress) });
                  }
                }
              });
              self.postMessage({ type: "ready" });
            } catch (err) {
              self.postMessage({ type: "error", error: String(err && err.message ? err.message : err) });
            }
          } else if (msg.type === "transcribe" && transcriber) {
            try {
              const out = await transcriber(msg.audio, {
                language: "russian",
                task: "transcribe",
                chunk_length_s: 20,
              });
              const text = (out && out.text ? String(out.text) : "").trim();
              self.postMessage({
                type: "result",
                text,
                startedAt: msg.startedAt,
                endedAt: msg.endedAt,
              });
            } catch (err) {
              self.postMessage({ type: "error", error: String(err && err.message ? err.message : err) });
            }
          }
        };
      `;

      const blob = new Blob([workerCode], { type: "application/javascript" });
      const workerUrl = URL.createObjectURL(blob);
      const worker = new Worker(workerUrl, { type: "module" });
      URL.revokeObjectURL(workerUrl);
      this.whisperWorker = worker;

      await new Promise<void>((resolve, reject) => {
        const timeout = window.setTimeout(() => reject(new Error("Таймаут загрузки Whisper ONNX")), 45_000);
        worker.onmessage = (ev) => {
          const data = ev.data as {
            type: string;
            progress?: number;
            text?: string;
            startedAt?: string;
            endedAt?: string;
            error?: string;
          };
          if (data.type === "progress") {
            this.callbacks.onStatusChange({
              state: "loading_model",
              engine: "whisper_local",
              detail: `Загрузка модели Whisper ONNX (${data.progress ?? 0}%)...`,
              progress: data.progress,
            });
          } else if (data.type === "ready") {
            window.clearTimeout(timeout);
            resolve();
          } else if (data.type === "error") {
            window.clearTimeout(timeout);
            reject(new Error(data.error || "Ошибка Whisper ONNX"));
          } else if (data.type === "result" && data.text) {
            const clean = data.text.replace(/\[.*?\]|\(.*?\)/g, "").trim();
            if (clean.length >= 2) {
              const wake = detectWakeWord(clean, this.wakeWords);
              this.callbacks.onInterim("", false);
              this.callbacks.onFinal({
                text: clean,
                source: "client_whisper",
                confidence: 0.9,
                wakeWordDetected: wake.matched,
                wakeCommand: wake.matched ? wake.command : null,
                startedAt: data.startedAt ?? new Date().toISOString(),
                endedAt: data.endedAt ?? new Date().toISOString(),
              });
            }
          }
        };
        worker.postMessage({ type: "init", model: this.whisperModel });
      });

      if (!this.running) return;

      // Capture local mic stream with lightweight RMS VAD -> 16kHz Float32 PCM
      if (existingMicTrack && existingMicTrack.readyState === "live") {
        this.mediaStream = new MediaStream([existingMicTrack]);
        this.ownsMediaStream = false;
      } else {
        this.mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        this.ownsMediaStream = true;
      }

      const audioCtx = new AudioContext({ sampleRate: 16000 });
      this.audioCtx = audioCtx;
      const source = audioCtx.createMediaStreamSource(this.mediaStream);
      const processor = audioCtx.createScriptProcessor(4096, 1, 1);
      this.processorNode = processor;

      const SILENCE_HANGOVER_MS = 950;
      const MAX_CHUNK_MS = 12_000;
      const RMS_THRESHOLD = 0.015;

      processor.onaudioprocess = (ev) => {
        if (!this.running || !this.whisperWorker) return;
        const input = ev.inputBuffer.getChannelData(0);
        let sumSq = 0;
        for (let i = 0; i < input.length; i++) {
          sumSq += input[i]! * input[i]!;
        }
        const rms = Math.sqrt(sumSq / input.length);
        const now = Date.now();

        if (rms >= RMS_THRESHOLD) {
          if (!this.isSpeechActive) {
            this.isSpeechActive = true;
            this.speechStartMs = now;
            this.callbacks.onInterim("Распознавание речи (Whisper)...", false);
          }
          this.lastVoiceMs = now;
        }

        if (this.isSpeechActive) {
          this.pcmChunks.push(new Float32Array(input));
          const silentTooLong = now - this.lastVoiceMs >= SILENCE_HANGOVER_MS;
          const chunkTooLong = now - this.speechStartMs >= MAX_CHUNK_MS;

          if (silentTooLong || chunkTooLong) {
            const totalLen = this.pcmChunks.reduce((acc, c) => acc + c.length, 0);
            if (totalLen >= 16000 * 0.45) {
              const merged = new Float32Array(totalLen);
              let offset = 0;
              for (const c of this.pcmChunks) {
                merged.set(c, offset);
                offset += c.length;
              }
              this.whisperWorker.postMessage(
                {
                  type: "transcribe",
                  audio: merged,
                  startedAt: new Date(this.speechStartMs).toISOString(),
                  endedAt: new Date(now).toISOString(),
                },
                [merged.buffer],
              );
            }
            this.pcmChunks = [];
            this.isSpeechActive = false;
          }
        }
      };

      source.connect(processor);
      processor.connect(audioCtx.destination);

      this.callbacks.onStatusChange({
        state: "listening",
        engine: "whisper_local",
        detail: "Локальный Whisper ONNX (16kHz VAD) активен",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Не удалось запустить Whisper ONNX";
      // Fallback to Web Speech if auto mode
      if (this.mode === "auto" && this.startWebSpeech()) {
        return;
      }
      this.callbacks.onStatusChange({
        state: "error",
        engine: "whisper_local",
        detail: `${msg}. Используйте «Браузерный STT» или текстовый ввод.`,
      });
    }
  }
}
