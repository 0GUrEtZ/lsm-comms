import { useEffect, useState } from "react";
import {
  AudioLines,
  Camera,
  Check,
  Loader2,
  Mic,
  MicOff,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Volume2,
  X,
} from "lucide-react";
import {
  DEFAULT_NOISE_SUPPRESSION,
  pickBrowserAudioOutput,
  playSpeakerTestTone,
  saveMediaConfig,
  useMediaDevicesList,
  type AudioLevelState,
  type BackgroundEffectConfig,
  type NoiseSuppressionConfig,
  type NoiseSuppressionMode,
  type PreJoinMediaConfig,
} from "../lib/mediaStudio";

export type DevicePopoverKind = "mic" | "camera";

export interface DeviceSettingsPopoverProps {
  kind: DevicePopoverKind;
  open: boolean;
  onClose: () => void;
  config: PreJoinMediaConfig;
  onChangeConfig: (next: PreJoinMediaConfig) => void;
  micEnabled: boolean;
  micLevel: AudioLevelState;
  effectBusy?: boolean;
  noiseBusy?: boolean;
  noiseWarning?: string | null;
  micBusy?: boolean;
  onRestartMic?: () => void;
  onOpenFullSettings: () => void;
}

export function DeviceSettingsPopover({
  kind,
  open,
  onClose,
  config,
  onChangeConfig,
  micEnabled,
  micLevel,
  effectBusy = false,
  noiseBusy = false,
  noiseWarning = null,
  micBusy = false,
  onRestartMic,
  onOpenFullSettings,
}: DeviceSettingsPopoverProps) {
  const [speakerTesting, setSpeakerTesting] = useState(false);
  const [speakerError, setSpeakerError] = useState<string | null>(null);
  const [customOutputLabel, setCustomOutputLabel] = useState<string | null>(null);

  const {
    audioInputs,
    videoInputs,
    audioOutputs,
    supportsSelectAudioOutput,
    refresh: refreshDevices,
  } = useMediaDevicesList();

  useEffect(() => {
    if (!open) return;
    void refreshDevices();
  }, [open, refreshDevices]);

  if (!open) return null;

  const commitConfig = (next: PreJoinMediaConfig) => {
    saveMediaConfig(next);
    onChangeConfig(next);
  };

  const updateBackgroundEffect = (nextEffect: BackgroundEffectConfig) => {
    commitConfig({
      ...config,
      backgroundEffect: nextEffect,
    });
  };

  const activeNoise: NoiseSuppressionConfig = config.noiseSuppression ?? DEFAULT_NOISE_SUPPRESSION;

  const updateNoiseSuppression = (patch: Partial<NoiseSuppressionConfig>) => {
    commitConfig({
      ...config,
      noiseSuppression: {
        ...activeNoise,
        ...patch,
      },
    });
  };

  const handleTestSpeaker = async () => {
    if (speakerTesting) return;
    setSpeakerTesting(true);
    setSpeakerError(null);
    try {
      await playSpeakerTestTone(config.audioOutputDeviceId || undefined);
    } catch {
      setSpeakerError("Не удалось воспроизвести тестовый звук.");
    } finally {
      setSpeakerTesting(false);
    }
  };

  const handlePickBrowserAudioOutput = async () => {
    const picked = await pickBrowserAudioOutput();
    if (!picked) return;
    setCustomOutputLabel(picked.label);
    commitConfig({ ...config, audioOutputDeviceId: picked.deviceId });
    void refreshDevices();
  };

  const activeEffect = config.backgroundEffect;

  return (
    <div
      data-testid={kind === "mic" ? "mic-settings-popover" : "camera-settings-popover"}
      role="dialog"
      aria-label={kind === "mic" ? "Настройки микрофона" : "Настройки камеры"}
      className="animate-lsm-pop absolute bottom-full left-1/2 z-50 mb-3 w-80 max-w-[calc(100vw-2rem)] -translate-x-1/2 overflow-hidden rounded-2xl border border-white/10 bg-[#25272A]/98 text-zinc-100 shadow-2xl shadow-black/75 backdrop-blur-xl"
    >
      {/* Header */}
      <div className="flex items-center justify-between border-b border-white/[0.08] px-4 py-3">
        <div className="flex items-center gap-2 text-sm font-semibold text-white">
          {kind === "mic" ? (
            <Mic className="h-4 w-4 text-zinc-300" />
          ) : (
            <Camera className="h-4 w-4 text-zinc-300" />
          )}
          <span>{kind === "mic" ? "Настройки микрофона" : "Настройки камеры"}</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Закрыть"
          className="rounded-lg p-1 text-zinc-400 hover:bg-white/10 hover:text-white transition cursor-pointer"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Body */}
      <div className="lsm-scroll max-h-[60vh] overflow-y-auto p-3.5 space-y-4">
        {kind === "mic" ? (
          <>
            {/* Audio input sources */}
            <div className="space-y-1.5">
              <div className="px-1 text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                Микрофон
              </div>
              <div className="space-y-1" data-testid="mic-device-list">
                <button
                  type="button"
                  onClick={() => commitConfig({ ...config, audioInputDeviceId: "" })}
                  className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-xs transition cursor-pointer ${
                    config.audioInputDeviceId === ""
                      ? "bg-white/12 text-white font-medium"
                      : "text-zinc-300 hover:bg-white/[0.06]"
                  }`}
                >
                  <span className="truncate">По умолчанию (системный)</span>
                  {config.audioInputDeviceId === "" && (
                    <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                  )}
                </button>
                {audioInputs.map((device, idx) => {
                  const selected = config.audioInputDeviceId === device.deviceId;
                  return (
                    <button
                      key={device.deviceId || `mic-${idx}`}
                      type="button"
                      onClick={() =>
                        commitConfig({ ...config, audioInputDeviceId: device.deviceId })
                      }
                      className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-xs transition cursor-pointer ${
                        selected
                          ? "bg-white/12 text-white font-medium"
                          : "text-zinc-300 hover:bg-white/[0.06]"
                      }`}
                    >
                      <span className="truncate">{device.label || `Микрофон ${idx + 1}`}</span>
                      {selected && <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Live microphone level check */}
            <div className="rounded-xl border border-white/[0.07] bg-[#1C1D20] px-3 py-2.5 space-y-2">
              <div className="flex items-center justify-between text-[11px] text-zinc-400">
                <span className="inline-flex items-center gap-1.5">
                  {micEnabled ? (
                    <Mic className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <MicOff className="h-3.5 w-3.5 text-zinc-500" />
                  )}
                  Уровень сигнала
                </span>
                <span>{micEnabled ? "Активен" : "Микрофон выкл"}</span>
              </div>
              <div className="flex h-3 items-end gap-1">
                {micLevel.bars.slice(0, 12).map((val, i) => {
                  const active = micEnabled && val > 0.06;
                  const pct = active ? Math.max(18, Math.min(100, Math.round(val * 100))) : 14;
                  return (
                    <span
                      key={i}
                      style={{ height: `${pct}%` }}
                      className={`flex-1 rounded-full transition-all duration-75 ${
                        active ? "bg-emerald-400" : "bg-white/12"
                      }`}
                    />
                  );
                })}
              </div>
              {onRestartMic && (
                <button
                  type="button"
                  data-testid="restart-mic-btn"
                  disabled={micBusy}
                  onClick={() => onRestartMic()}
                  className="mt-1 flex w-full items-center justify-center gap-1.5 rounded-lg bg-white/[0.06] px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-white/12 disabled:opacity-40 transition cursor-pointer"
                >
                  <RefreshCw className={`h-3 w-3 ${micBusy ? "animate-spin" : ""}`} />
                  <span>{micBusy ? "Перезапуск микрофона..." : "Перезапустить микрофон"}</span>
                </button>
              )}
            </div>

            {/* Noise suppression controls */}
            <div
              data-testid="mic-noise-suppression-section"
              className="space-y-2 rounded-xl border border-white/[0.07] bg-[#1C1D20] p-3"
            >
              <div className="flex items-center justify-between text-xs text-zinc-300">
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <AudioLines className="h-3.5 w-3.5 text-emerald-400" />
                  Шумоподавление
                </span>
                {noiseBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
                ) : (
                  <span className="text-[10px] font-medium text-zinc-400">
                    {activeNoise.mode === "off"
                      ? "Выкл"
                      : activeNoise.mode === "standard"
                        ? "WebRTC"
                        : `RNNoise ${activeNoise.strength}%`}
                  </span>
                )}
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    { id: "off", label: "Выкл" },
                    { id: "standard", label: "Стандарт" },
                    { id: "enhanced", label: "Усиленный" },
                  ] as const satisfies readonly { id: NoiseSuppressionMode; label: string }[]
                ).map((item) => {
                  const selected = activeNoise.mode === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-testid={`mic-ns-${item.id}`}
                      onClick={() => updateNoiseSuppression({ mode: item.id })}
                      className={`rounded-lg px-2 py-1.5 text-[11px] font-medium transition cursor-pointer ${
                        selected
                          ? "bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-400/50"
                          : "bg-white/[0.05] text-zinc-300 hover:bg-white/10"
                      }`}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
              {activeNoise.mode === "enhanced" && (
                <div className="space-y-1 pt-0.5">
                  <div className="flex items-center justify-between text-[11px] text-zinc-400">
                    <span>Интенсивность фильтра</span>
                    <span className="font-mono text-emerald-300">{activeNoise.strength}%</span>
                  </div>
                  <input
                    type="range"
                    data-testid="mic-ns-strength"
                    aria-label="Интенсивность шумоподавления"
                    min={0}
                    max={100}
                    step={5}
                    value={activeNoise.strength}
                    onChange={(e) =>
                      updateNoiseSuppression({ strength: Number(e.target.value) })
                    }
                    className="h-1.5 w-full cursor-pointer appearance-none rounded-lg bg-white/12 accent-emerald-400"
                  />
                </div>
              )}
              <p className="text-[10px] leading-snug text-zinc-500">
                {activeNoise.mode === "off"
                  ? "Чистый звук без обработки — подходит для музыки и студийных микрофонов."
                  : activeNoise.mode === "standard"
                    ? "Встроенное шумоподавление WebRTC с минимальной нагрузкой."
                    : "Локальная нейросеть RNNoise (WASM): эффективно убирает гул, улицу, клавиатуру и фоновые голоса."}
              </p>
              {noiseWarning && (
                <p className="text-[11px] text-amber-300">{noiseWarning}</p>
              )}
            </div>

            {/* Audio output sources */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between px-1">
                <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                  Динамики
                </span>
                <button
                  type="button"
                  onClick={() => void handleTestSpeaker()}
                  disabled={speakerTesting}
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-medium text-sky-300 hover:bg-sky-500/15 disabled:opacity-50 transition cursor-pointer"
                >
                  <Volume2 className="h-3 w-3" />
                  {speakerTesting ? "Звук..." : "Проверить"}
                </button>
              </div>
              {audioOutputs.length > 0 ? (
                <div className="space-y-1">
                  <button
                    type="button"
                    onClick={() => commitConfig({ ...config, audioOutputDeviceId: "" })}
                    className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-xs transition cursor-pointer ${
                      config.audioOutputDeviceId === ""
                        ? "bg-white/12 text-white font-medium"
                        : "text-zinc-300 hover:bg-white/[0.06]"
                    }`}
                  >
                    <span className="truncate">По умолчанию (системные)</span>
                    {config.audioOutputDeviceId === "" && (
                      <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                    )}
                  </button>
                  {audioOutputs.map((device, idx) => {
                    const selected = config.audioOutputDeviceId === device.deviceId;
                    return (
                      <button
                        key={device.deviceId || `spk-${idx}`}
                        type="button"
                        onClick={() =>
                          commitConfig({ ...config, audioOutputDeviceId: device.deviceId })
                        }
                        className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-xs transition cursor-pointer ${
                          selected
                            ? "bg-white/12 text-white font-medium"
                            : "text-zinc-300 hover:bg-white/[0.06]"
                        }`}
                      >
                        <span className="truncate">{device.label || `Динамики ${idx + 1}`}</span>
                        {selected && <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />}
                      </button>
                    );
                  })}
                </div>
              ) : supportsSelectAudioOutput ? (
                <button
                  type="button"
                  onClick={() => void handlePickBrowserAudioOutput()}
                  className="flex w-full items-center justify-between rounded-xl border border-white/10 bg-[#1C1D20] px-3 py-2 text-xs text-zinc-200 hover:bg-white/10 transition cursor-pointer"
                >
                  <span className="truncate">
                    {customOutputLabel || "Выбрать динамики в браузере..."}
                  </span>
                </button>
              ) : (
                <div className="px-2.5 py-1.5 text-xs text-zinc-400">
                  Используется системный вывод звука
                </div>
              )}
              {speakerError && <p className="px-1 text-[11px] text-rose-400">{speakerError}</p>}
            </div>
          </>
        ) : (
          <>
            {/* Camera sources */}
            <div className="space-y-1.5">
              <div className="px-1 text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                Источник видео
              </div>
              <div className="space-y-1" data-testid="camera-device-list">
                <button
                  type="button"
                  onClick={() => commitConfig({ ...config, videoInputDeviceId: "" })}
                  className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-xs transition cursor-pointer ${
                    config.videoInputDeviceId === ""
                      ? "bg-white/12 text-white font-medium"
                      : "text-zinc-300 hover:bg-white/[0.06]"
                  }`}
                >
                  <span className="truncate">По умолчанию (системная)</span>
                  {config.videoInputDeviceId === "" && (
                    <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                  )}
                </button>
                {videoInputs.map((device, idx) => {
                  const selected = config.videoInputDeviceId === device.deviceId;
                  return (
                    <button
                      key={device.deviceId || `cam-${idx}`}
                      type="button"
                      onClick={() =>
                        commitConfig({ ...config, videoInputDeviceId: device.deviceId })
                      }
                      className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-xs transition cursor-pointer ${
                        selected
                          ? "bg-white/12 text-white font-medium"
                          : "text-zinc-300 hover:bg-white/[0.06]"
                      }`}
                    >
                      <span className="truncate">{device.label || `Камера ${idx + 1}`}</span>
                      {selected && <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Quick background effects */}
            <div className="space-y-2 rounded-xl border border-white/[0.07] bg-[#1C1D20] p-3">
              <div className="flex items-center justify-between text-xs text-zinc-300">
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <Sparkles className="h-3.5 w-3.5 text-sky-400" />
                  Фон и размытие
                </span>
                {effectBusy && <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400" />}
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    updateBackgroundEffect({
                      mode: "none",
                      blurRadius: activeEffect.blurRadius,
                      imageUrl: null,
                      presetId: null,
                    })
                  }
                  className={`rounded-lg px-2 py-1.5 text-[11px] font-medium transition cursor-pointer ${
                    activeEffect.mode === "none"
                      ? "bg-sky-500 text-white"
                      : "bg-white/[0.06] text-zinc-300 hover:bg-white/12"
                  }`}
                >
                  Нет
                </button>
                <button
                  type="button"
                  onClick={() =>
                    updateBackgroundEffect({
                      mode: "blur",
                      blurRadius: 10,
                      imageUrl: null,
                      presetId: null,
                    })
                  }
                  className={`rounded-lg px-2 py-1.5 text-[11px] font-medium transition cursor-pointer ${
                    activeEffect.mode === "blur" && activeEffect.blurRadius <= 14
                      ? "bg-sky-500 text-white"
                      : "bg-white/[0.06] text-zinc-300 hover:bg-white/12"
                  }`}
                >
                  Размытие
                </button>
                <button
                  type="button"
                  onClick={() =>
                    updateBackgroundEffect({
                      mode: "blur",
                      blurRadius: 20,
                      imageUrl: null,
                      presetId: null,
                    })
                  }
                  className={`rounded-lg px-2 py-1.5 text-[11px] font-medium transition cursor-pointer ${
                    activeEffect.mode === "blur" && activeEffect.blurRadius > 14
                      ? "bg-sky-500 text-white"
                      : "bg-white/[0.06] text-zinc-300 hover:bg-white/12"
                  }`}
                >
                  Сильное
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Footer */}
      <div className="border-t border-white/[0.08] p-2">
        <button
          type="button"
          data-testid={kind === "mic" ? "mic-open-full-settings" : "camera-open-full-settings"}
          onClick={() => {
            onClose();
            onOpenFullSettings();
          }}
          className="flex w-full items-center justify-center gap-2 rounded-xl px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10 transition cursor-pointer"
        >
          <SlidersHorizontal className="h-3.5 w-3.5 text-zinc-400" />
          <span>
            {kind === "mic" ? "Все настройки аудио и видео…" : "Виртуальные фоны и все настройки…"}
          </span>
        </button>
      </div>
    </div>
  );
}
