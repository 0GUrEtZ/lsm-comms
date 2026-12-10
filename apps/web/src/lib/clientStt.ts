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
  private runId = 0;
  private recognition: BrowserSpeechRecognition | null = null;
  private restartTimer: number | null = null;
  private initTimeout: number | null = null;
  private utteranceStartedAt: string | null = null;
  private lastMicTrack: MediaStreamTrack | null = null;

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
    this.lastMicTrack = existingMicTrack ?? null;
    if (mode === "off") {
      this.callbacks.onStatusChange({ state: "idle", engine: "off", detail: "Локальная STT выключена" });
      return;
    }

    const currentRunId = ++this.runId;
    this.running = true;

    if (mode === "whisper_local") {
      await this.startWhisperLocal(existingMicTrack, currentRunId);
      return;
    }

    if (mode === "web_speech") {
      if (!this.startWebSpeech(currentRunId)) {
        this.callbacks.onStatusChange({
          state: "error",
          engine: "off",
          detail: "Браузерный SpeechRecognition не поддерживается — выберите «Whisper ONNX» или текстовый ввод",
        });
      }
      return;
    }

    // auto: в Electron Chromium webkitSpeechRecognition не имеет Google API ключей и падает с "network",
    // поэтому в Desktop сразу запускаем локальный Whisper ONNX.
    const isDesktop =
      typeof window !== "undefined" &&
      Boolean((window as unknown as { lsmDesktop?: { isDesktop?: boolean } }).lsmDesktop?.isDesktop);
    if (!isDesktop && this.startWebSpeech(currentRunId)) {
      return;
    }
    await this.startWhisperLocal(existingMicTrack, currentRunId);
  }

  public stop(): void {
    this.running = false;
    this.runId++;
    if (this.restartTimer !== null) {
      window.clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.initTimeout !== null) {
      window.clearTimeout(this.initTimeout);
      this.initTimeout = null;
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

  private startWebSpeech(runId: number): boolean {
    const Ctor = getBrowserSpeechCtor();
    if (!Ctor) return false;

    try {
      const rec = new Ctor();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = "ru-RU";

      let quickErrorCount = 0;
      let lastStartMs = Date.now();

      const detachRecognition = () => {
        try {
          rec.onend = null;
          rec.onerror = null;
          rec.onresult = null;
          rec.stop();
        } catch {
          // ignore
        }
        if (this.recognition === rec) {
          this.recognition = null;
        }
      };

      rec.onresult = (event) => {
        if (!this.running || runId !== this.runId) return;
        quickErrorCount = 0;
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
        if (!this.running || runId !== this.runId) return;
        if (ev.error === "not-allowed" || ev.error === "service-not-allowed") {
          detachRecognition();
          this.running = false;
          this.callbacks.onStatusChange({
            state: "error",
            engine: "web_speech",
            detail: "Нет доступа к микрофону для локальной транскрибации",
          });
          return;
        }
        if (ev.error === "network" || ev.error === "audio-capture") {
          detachRecognition();
          if (this.mode === "auto") {
            void this.startWhisperLocal(this.lastMicTrack, runId, true);
          } else {
            this.running = false;
            this.callbacks.onStatusChange({
              state: "error",
              engine: "web_speech",
              detail:
                ev.error === "network"
                  ? "Браузерный STT недоступен (network). Переключитесь на «Whisper ONNX»."
                  : "Не удалось захватить микрофон для браузерного STT.",
            });
          }
          return;
        }
        if (Date.now() - lastStartMs < 1500) {
          quickErrorCount++;
        }
      };

      rec.onend = () => {
        if (!this.running || runId !== this.runId) return;
        if (quickErrorCount >= 4) {
          detachRecognition();
          if (this.mode === "auto") {
            void this.startWhisperLocal(this.lastMicTrack, runId, true);
          } else {
            this.running = false;
            this.callbacks.onStatusChange({
              state: "error",
              engine: "web_speech",
              detail: "Браузерный STT циклически прерывается. Переключитесь на «Whisper ONNX».",
            });
          }
          return;
        }
        this.restartTimer = window.setTimeout(() => {
          this.restartTimer = null;
          if (!this.running || runId !== this.runId) return;
          lastStartMs = Date.now();
          try {
            rec.start();
          } catch {
            quickErrorCount++;
            if (quickErrorCount >= 4) {
              detachRecognition();
              if (this.mode === "auto") {
                void this.startWhisperLocal(this.lastMicTrack, runId, true);
              } else {
                this.running = false;
                this.callbacks.onStatusChange({
                  state: "error",
                  engine: "web_speech",
                  detail: "Не удалось перезапустить браузерный STT.",
                });
              }
            }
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

  private async startWhisperLocal(
    existingMicTrack: MediaStreamTrack | null | undefined,
    runId: number,
    fromWebSpeechFallback = false,
  ): Promise<void> {
    this.callbacks.onStatusChange({
      state: "loading_model",
      engine: "whisper_local",
      detail: `Инициализация локального Whisper (${this.whisperModel})...`,
      progress: 5,
    });

    let worker: Worker | null = null;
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
      worker = new Worker(workerUrl, { type: "module" });
      const currentWorker = worker;
      URL.revokeObjectURL(workerUrl);
      this.whisperWorker = currentWorker;

      await new Promise<void>((resolve, reject) => {
        let initialized = false;
        this.initTimeout = window.setTimeout(() => {
          this.initTimeout = null;
          reject(new Error("Таймаут загрузки Whisper ONNX"));
        }, 45_000);
        const clearInitTimer = () => {
          if (this.initTimeout !== null) {
            window.clearTimeout(this.initTimeout);
            this.initTimeout = null;
          }
        };
        currentWorker.onerror = (errEv) => {
          clearInitTimer();
          if (!initialized) {
            reject(new Error(errEv.message || "Ошибка запуска WebWorker Whisper ONNX"));
          } else if (this.running && runId === this.runId) {
            this.callbacks.onInterim("", false);
          }
        };
        currentWorker.onmessage = (ev) => {
          if (!this.running || runId !== this.runId) return;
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
            initialized = true;
            clearInitTimer();
            resolve();
          } else if (data.type === "error") {
            clearInitTimer();
            if (!initialized) {
              reject(new Error(data.error || "Ошибка Whisper ONNX"));
            } else {
              this.callbacks.onInterim("", false);
            }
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
        currentWorker.postMessage({ type: "init", model: this.whisperModel });
      });

      if (!this.running || runId !== this.runId) return;

      // Capture local mic stream with lightweight RMS VAD -> 16kHz Float32 PCM
      let capturedStream: MediaStream;
      let ownsStream = false;
      if (existingMicTrack && existingMicTrack.readyState === "live") {
        capturedStream = new MediaStream([existingMicTrack]);
        ownsStream = false;
      } else {
        capturedStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        ownsStream = true;
      }

      if (!this.running || runId !== this.runId) {
        if (ownsStream) {
          for (const t of capturedStream.getTracks()) t.stop();
        }
        return;
      }

      this.mediaStream = capturedStream;
      this.ownsMediaStream = ownsStream;

      // Используем системный sampleRate (совместимо с Firefox) и ресемплим до 16 kHz в JS
      const audioCtx = new AudioContext();
      this.audioCtx = audioCtx;
      const source = audioCtx.createMediaStreamSource(this.mediaStream);
      const processor = audioCtx.createScriptProcessor(4096, 1, 1);
      this.processorNode = processor;

      const TARGET_SAMPLE_RATE = 16_000;
      const srcRate = audioCtx.sampleRate || 48_000;
      const downsampleTo16k = (input: Float32Array): Float32Array => {
        if (srcRate === TARGET_SAMPLE_RATE) return new Float32Array(input);
        const ratio = srcRate / TARGET_SAMPLE_RATE;
        const outLen = Math.max(1, Math.floor(input.length / ratio));
        const out = new Float32Array(outLen);
        for (let i = 0; i < outLen; i++) {
          const srcIdx = i * ratio;
          const idx0 = Math.floor(srcIdx);
          const idx1 = Math.min(input.length - 1, idx0 + 1);
          const frac = srcIdx - idx0;
          out[i] = input[idx0]! * (1 - frac) + input[idx1]! * frac;
        }
        return out;
      };

      const SILENCE_HANGOVER_MS = 950;
      const MAX_CHUNK_MS = 12_000;
      const RMS_THRESHOLD = 0.015;

      processor.onaudioprocess = (ev) => {
        if (!this.running || runId !== this.runId || !this.whisperWorker) return;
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
          this.pcmChunks.push(downsampleTo16k(input));
          const silentTooLong = now - this.lastVoiceMs >= SILENCE_HANGOVER_MS;
          const chunkTooLong = now - this.speechStartMs >= MAX_CHUNK_MS;

          if (silentTooLong || chunkTooLong) {
            const totalLen = this.pcmChunks.reduce((acc, c) => acc + c.length, 0);
            if (totalLen >= TARGET_SAMPLE_RATE * 0.45) {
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
      if (worker) {
        try {
          worker.terminate();
        } catch {
          // ignore
        }
        if (this.whisperWorker === worker) {
          this.whisperWorker = null;
        }
      }
      if (!this.running || runId !== this.runId) return;
      const msg = err instanceof Error ? err.message : "Не удалось запустить Whisper ONNX";
      const isDesktop =
        typeof window !== "undefined" &&
        Boolean((window as unknown as { lsmDesktop?: { isDesktop?: boolean } }).lsmDesktop?.isDesktop);
      // Fallback to Web Speech if auto mode (outside Electron and not already fallen back from Web Speech)
      if (this.mode === "auto" && !isDesktop && !fromWebSpeechFallback && this.startWebSpeech(runId)) {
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
