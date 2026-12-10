import type {
  AudioCaptureOptions,
  AudioProcessorOptions,
  LocalAudioTrack,
  Track,
  TrackProcessor,
} from "livekit-client";

export type NoiseSuppressionMode = "off" | "standard" | "enhanced";

export interface NoiseSuppressionConfig {
  mode: NoiseSuppressionMode;
  /** Интенсивность клиентского DSP-шумодава в режиме "enhanced" (0..100). */
  strength: number;
}

export const DEFAULT_NOISE_SUPPRESSION: NoiseSuppressionConfig = {
  mode: "standard",
  strength: 65,
};

export function sanitizeNoiseSuppressionConfig(
  raw: Partial<NoiseSuppressionConfig> | null | undefined,
): NoiseSuppressionConfig {
  const mode: NoiseSuppressionMode =
    raw?.mode === "off" || raw?.mode === "standard" || raw?.mode === "enhanced"
      ? raw.mode
      : DEFAULT_NOISE_SUPPRESSION.mode;
  const strength =
    typeof raw?.strength === "number" && Number.isFinite(raw.strength)
      ? Math.min(100, Math.max(0, Math.round(raw.strength)))
      : DEFAULT_NOISE_SUPPRESSION.strength;
  return { mode, strength };
}

export function buildAudioCaptureOptions(
  noiseSuppression: NoiseSuppressionConfig = DEFAULT_NOISE_SUPPRESSION,
  deviceId?: string,
): AudioCaptureOptions {
  const nsEnabled = noiseSuppression.mode !== "off";
  const voiceIsolation = noiseSuppression.mode === "enhanced";
  return {
    echoCancellation: true,
    noiseSuppression: nsEnabled,
    autoGainControl: true,
    voiceIsolation,
    ...(deviceId ? { deviceId } : {}),
  };
}

/**
 * Пробует обновить WebRTC constraints на живом MediaStreamTrack без пересоздания трека.
 * Возвращает true при успехе.
 */
export async function applyAudioConstraintsToTrack(
  track: MediaStreamTrack | null | undefined,
  config: NoiseSuppressionConfig,
): Promise<boolean> {
  if (!track || track.readyState !== "live" || typeof track.applyConstraints !== "function") {
    return false;
  }
  const nsEnabled = config.mode !== "off";
  const voiceIsolation = config.mode === "enhanced";
  const constraints: MediaTrackConstraints & { voiceIsolation?: boolean } = {
    echoCancellation: true,
    autoGainControl: true,
    noiseSuppression: nsEnabled,
    voiceIsolation,
  };
  try {
    await track.applyConstraints(constraints);
    return true;
  } catch {
    // Некоторые браузеры отклоняют неизвестный voiceIsolation — пробуем без него
    try {
      await track.applyConstraints({
        echoCancellation: true,
        autoGainControl: true,
        noiseSuppression: nsEnabled,
      });
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Inline FOSS AudioWorkletProcessor: адаптивный шумодав (adaptive noise-floor estimation
 * + soft noise gate / expander с гистерезисом, hold-таймером и детектором высокочастотного шипения).
 * Задержка — 1 блок (128 сэмплов ≈ 2.67 мс при 48 kHz), выполняется в отдельном audio thread.
 */
const WORKLET_PROCESSOR_NAME = "lsm-adaptive-noise-gate";

const WORKLET_SOURCE = `
class LsmAdaptiveNoiseGateProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const initStrength = options?.processorOptions?.strength;
    this.strength = typeof initStrength === "number" ? Math.min(100, Math.max(0, initStrength)) : 65;
    this.noiseFloor = 0.004;
    this.currentGain = 1.0;
    this.gateOpen = false;
    this.holdRemainingSamples = 0;
    this.port.onmessage = (event) => {
      const data = event.data;
      if (data && data.type === "config" && typeof data.strength === "number") {
        this.strength = Math.min(100, Math.max(0, data.strength));
      }
    };
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || input.length === 0 || !output || output.length === 0) {
      return true;
    }

    const ch0 = input[0];
    if (!ch0 || ch0.length === 0) {
      return true;
    }

    const frameLen = ch0.length;
    const s = this.strength / 100; // 0..1

    // 1. RMS и Zero-Crossing Rate по первому каналу
    let sumSq = 0;
    let zeroCrossings = 0;
    let prev = ch0[0];
    for (let i = 0; i < frameLen; i++) {
      const sample = ch0[i];
      sumSq += sample * sample;
      if ((sample >= 0 && prev < 0) || (sample < 0 && prev >= 0)) {
        zeroCrossings++;
      }
      prev = sample;
    }
    const rms = Math.sqrt(sumSq / frameLen);
    const zcr = zeroCrossings / frameLen;

    // 2. Адаптивная оценка уровня фонового шума (noiseFloor)
    // Быстро опускается к тишине и медленно подстраивается вверх на стационарном шуме
    if (rms < this.noiseFloor) {
      this.noiseFloor = this.noiseFloor * 0.92 + rms * 0.08;
    } else if (!this.gateOpen || rms < this.noiseFloor * 2.1) {
      this.noiseFloor = Math.min(0.045, this.noiseFloor * 0.996 + rms * 0.004);
    }
    if (this.noiseFloor < 0.0008) {
      this.noiseFloor = 0.0008;
    }

    // 3. Пороги открытия/закрытия с гистерезисом и поправкой на высокочастотное шипение
    const baseThreshold = 0.004 + s * 0.016;
    const hissPenalty = zcr > 0.36 ? 1.25 : 1.0;
    const openThreshold = Math.max(baseThreshold, this.noiseFloor * (1.55 + s * 2.15)) * hissPenalty;
    const closeThreshold = openThreshold * 0.72;

    const holdSamples = Math.round(sampleRate * (0.14 - s * 0.03)); // ~110-140ms

    if (rms >= openThreshold) {
      this.gateOpen = true;
      this.holdRemainingSamples = holdSamples;
    } else if (this.gateOpen) {
      if (rms >= closeThreshold) {
        this.holdRemainingSamples = holdSamples;
      } else if (this.holdRemainingSamples > 0) {
        this.holdRemainingSamples -= frameLen;
      } else {
        this.gateOpen = false;
      }
    }

    // 4. Целевой коэффициент усиления (мягкий экспандер вместо жесткого обрезания в 0)
    // При strength=0: -8 dB, при strength=100: -34 dB
    const minGainDb = -(8 + s * 26);
    const minGain = Math.pow(10, minGainDb / 20);
    let targetGain = 1.0;
    if (!this.gateOpen) {
      const ratio = Math.min(1, rms / Math.max(openThreshold, 0.0001));
      targetGain = minGain + (1 - minGain) * Math.pow(ratio, 2.2 + s * 1.5);
    }

    // 5. Плавное по-сэмпловое сглаживание (атака ~6ms, релиз ~130ms)
    const attackCoeff = Math.exp(-1 / Math.max(1, sampleRate * 0.006));
    const releaseCoeff = Math.exp(-1 / Math.max(1, sampleRate * 0.13));

    const numChannels = Math.min(input.length, output.length);
    for (let i = 0; i < frameLen; i++) {
      const coeff = targetGain > this.currentGain ? attackCoeff : releaseCoeff;
      this.currentGain = targetGain + coeff * (this.currentGain - targetGain);
      const g = this.currentGain;
      for (let c = 0; c < numChannels; c++) {
        output[c][i] = input[c][i] * g;
      }
    }

    return true;
  }
}

registerProcessor("${WORKLET_PROCESSOR_NAME}", LsmAdaptiveNoiseGateProcessor);
`;

const registeredContexts = new WeakMap<AudioContext, Promise<boolean>>();

async function ensureWorkletRegistered(audioContext: AudioContext): Promise<boolean> {
  if (!audioContext.audioWorklet || typeof Blob === "undefined" || typeof URL === "undefined") {
    return false;
  }
  const existing = registeredContexts.get(audioContext);
  if (existing) {
    return existing;
  }
  const registration = (async () => {
    const blob = new Blob([WORKLET_SOURCE], { type: "application/javascript" });
    const url = URL.createObjectURL(blob);
    try {
      await audioContext.audioWorklet.addModule(url);
      return true;
    } catch {
      registeredContexts.delete(audioContext);
      return false;
    } finally {
      URL.revokeObjectURL(url);
    }
  })();
  registeredContexts.set(audioContext, registration);
  return registration;
}

export type NoiseSuppressionEngine = "off" | "webrtc" | "worklet-dsp" | "webaudio-filters";

export class NoiseSuppressionTrackProcessor
  implements TrackProcessor<Track.Kind.Audio, AudioProcessorOptions>
{
  name = "lsm-noise-suppression";
  processedTrack?: MediaStreamTrack;
  engine: NoiseSuppressionEngine = "webaudio-filters";

  private strength: number;
  private initSeq = 0;
  private destroyed = false;
  private audioContext: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private highPassNode: BiquadFilterNode | null = null;
  private lowPassNode: BiquadFilterNode | null = null;
  private presenceNode: BiquadFilterNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private compressorNode: DynamicsCompressorNode | null = null;
  private destinationNode: MediaStreamAudioDestinationNode | null = null;

  constructor(strength: number = DEFAULT_NOISE_SUPPRESSION.strength) {
    this.strength = Math.min(100, Math.max(0, Math.round(strength)));
  }

  async init(opts: AudioProcessorOptions): Promise<void> {
    const seq = ++this.initSeq;
    this.destroyed = false;
    this.teardownGraph();
    this.audioContext = opts.audioContext;

    if (opts.audioContext.state === "suspended") {
      await opts.audioContext.resume().catch(() => {});
    }
    if (this.destroyed || seq !== this.initSeq) return;

    const inputStream = new MediaStream([opts.track]);
    const ctx = opts.audioContext;

    const workletOk = await ensureWorkletRegistered(ctx);
    if (this.destroyed || seq !== this.initSeq) return;

    const source = ctx.createMediaStreamSource(inputStream);

    const highPass = ctx.createBiquadFilter();
    highPass.type = "highpass";
    highPass.Q.value = 0.707;

    const lowPass = ctx.createBiquadFilter();
    lowPass.type = "lowpass";
    lowPass.Q.value = 0.707;

    const presence = ctx.createBiquadFilter();
    presence.type = "peaking";
    presence.frequency.value = 2600;
    presence.Q.value = 1.1;

    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -18;
    compressor.knee.value = 18;
    compressor.ratio.value = 3.5;
    compressor.attack.value = 0.005;
    compressor.release.value = 0.14;

    const destination = ctx.createMediaStreamDestination();

    this.sourceNode = source;
    this.highPassNode = highPass;
    this.lowPassNode = lowPass;
    this.presenceNode = presence;
    this.compressorNode = compressor;
    this.destinationNode = destination;

    this.applyFilterParams(ctx.currentTime);

    let workletNode: AudioWorkletNode | null = null;
    if (workletOk) {
      try {
        workletNode = new AudioWorkletNode(ctx, WORKLET_PROCESSOR_NAME, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
          processorOptions: { strength: this.strength },
        });
        this.workletNode = workletNode;
        this.engine = "worklet-dsp";
      } catch {
        workletNode = null;
      }
    }

    source.connect(highPass);
    highPass.connect(lowPass);
    lowPass.connect(presence);

    if (workletNode) {
      presence.connect(workletNode);
      workletNode.connect(compressor);
    } else {
      this.engine = "webaudio-filters";
      presence.connect(compressor);
    }

    compressor.connect(destination);

    this.processedTrack = destination.stream.getAudioTracks()[0];
  }

  async restart(opts: AudioProcessorOptions): Promise<void> {
    await this.init(opts);
  }

  updateStrength(nextStrength: number): void {
    const clamped = Math.min(100, Math.max(0, Math.round(nextStrength)));
    this.strength = clamped;
    if (this.audioContext) {
      this.applyFilterParams(this.audioContext.currentTime);
    }
    if (this.workletNode) {
      try {
        this.workletNode.port.postMessage({ type: "config", strength: clamped });
      } catch {
        // Ignore if port is closed
      }
    }
  }

  private applyFilterParams(now: number): void {
    const s = this.strength / 100;
    if (this.highPassNode) {
      const hpFreq = 80 + s * 45; // 80..125 Hz — срезает гул вентиляторов/стола
      this.highPassNode.frequency.setTargetAtTime(hpFreq, now, 0.02);
    }
    if (this.lowPassNode) {
      const lpFreq = 9800 - s * 2000; // 9800..7800 Hz — срезает высокочастотное шипение
      this.lowPassNode.frequency.setTargetAtTime(lpFreq, now, 0.02);
    }
    if (this.presenceNode) {
      const gain = 0.8 + s * 1.4; // лёгкое подчёркивание разборчивости голоса
      this.presenceNode.gain.setTargetAtTime(gain, now, 0.02);
    }
  }

  private teardownGraph(): void {
    try {
      this.sourceNode?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.highPassNode?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.lowPassNode?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.presenceNode?.disconnect();
    } catch {
      // ignore
    }
    try {
      if (this.workletNode) {
        this.workletNode.port.onmessage = null;
        this.workletNode.disconnect();
      }
    } catch {
      // ignore
    }
    try {
      this.compressorNode?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.processedTrack?.stop();
    } catch {
      // ignore
    }
    this.sourceNode = null;
    this.highPassNode = null;
    this.lowPassNode = null;
    this.presenceNode = null;
    this.workletNode = null;
    this.compressorNode = null;
    this.destinationNode = null;
    this.processedTrack = undefined;
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    this.initSeq++;
    this.teardownGraph();
    this.audioContext = null;
  }
}

export interface NoiseSuppressionApplyResult {
  appliedMode: NoiseSuppressionMode;
  engine: NoiseSuppressionEngine;
  warning: string | null;
}

/**
 * Управляет жизненным циклом NoiseSuppressionTrackProcessor на LocalAudioTrack
 * (защита от гонок, бесшовное обновление strength, корректный teardown).
 */
export class NoiseSuppressionManager {
  private processor: NoiseSuppressionTrackProcessor | null = null;
  private boundTrack: LocalAudioTrack | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  apply(
    track: LocalAudioTrack | null | undefined,
    config: NoiseSuppressionConfig,
  ): Promise<NoiseSuppressionApplyResult> {
    const task = this.queue.then(() => this.applyInternal(track, config));
    this.queue = task.catch(() => undefined);
    return task;
  }

  dispose(): Promise<void> {
    const task = this.queue.then(() => this.disposeInternal());
    this.queue = task.catch(() => undefined);
    return task;
  }

  private async applyInternal(
    track: LocalAudioTrack | null | undefined,
    rawConfig: NoiseSuppressionConfig,
  ): Promise<NoiseSuppressionApplyResult> {
    const config = sanitizeNoiseSuppressionConfig(rawConfig);

    if (!track || track.isStopped) {
      await this.disposeInternal();
      return {
        appliedMode: config.mode,
        engine: config.mode === "off" ? "off" : "webrtc",
        warning: null,
      };
    }

    // 1. Обновляем WebRTC constraints на исходном треке (best effort)
    await applyAudioConstraintsToTrack(track.mediaStreamTrack, config);

    // 2. Если режим не "enhanced" — снимаем клиентский DSP-процессор
    if (config.mode !== "enhanced") {
      if (this.boundTrack === track && this.processor) {
        try {
          await track.stopProcessor();
        } catch {
          // ignore
        }
        this.processor = null;
        this.boundTrack = null;
      } else if (track.getProcessor()?.name === "lsm-noise-suppression") {
        try {
          await track.stopProcessor();
        } catch {
          // ignore
        }
      }
      return {
        appliedMode: config.mode,
        engine: config.mode === "off" ? "off" : "webrtc",
        warning: null,
      };
    }

    // 3. Режим "enhanced": если процессор уже привязан к этому же треку — обновляем strength на лету
    if (
      this.boundTrack === track &&
      this.processor &&
      track.getProcessor() === this.processor
    ) {
      this.processor.updateStrength(config.strength);
      return {
        appliedMode: "enhanced",
        engine: this.processor.engine,
        warning: null,
      };
    }

    // 4. Иначе ставим новый NoiseSuppressionTrackProcessor на трек
    if (this.boundTrack && this.boundTrack !== track) {
      await this.disposeInternal();
    }

    const processor = new NoiseSuppressionTrackProcessor(config.strength);
    try {
      await track.setProcessor(processor);
      this.processor = processor;
      this.boundTrack = track;
      return {
        appliedMode: "enhanced",
        engine: processor.engine,
        warning: null,
      };
    } catch {
      try {
        await processor.destroy();
      } catch {
        // ignore
      }
      this.processor = null;
      this.boundTrack = null;
      return {
        appliedMode: "standard",
        engine: "webrtc",
        warning:
          "Усиленный шумодав недоступен в этом браузере — используется стандартное шумоподавление.",
      };
    }
  }

  private async disposeInternal(): Promise<void> {
    const track = this.boundTrack;
    const proc = this.processor;
    this.boundTrack = null;
    this.processor = null;

    if (track && !track.isStopped && track.getProcessor() === proc) {
      try {
        await track.stopProcessor();
      } catch {
        // ignore
      }
    } else if (proc) {
      try {
        await proc.destroy();
      } catch {
        // ignore
      }
    }
  }
}
