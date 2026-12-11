import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from "react";
import {
  createLocalAudioTrack,
  createLocalVideoTrack,
  VideoPresets,
  type LocalAudioTrack,
  type LocalVideoTrack,
} from "livekit-client";
import {
  AlertTriangle,
  ArrowLeft,
  AudioLines,
  Camera,
  CameraOff,
  Check,
  Loader2,
  Mic,
  MicOff,
  Shield,
  Sparkles,
  Upload,
  Video,
  Volume2,
} from "lucide-react";
import {
  DEFAULT_NOISE_SUPPRESSION,
  loadSavedMediaConfig,
  pickBrowserAudioOutput,
  playSpeakerTestTone,
  readImageFileAsDataUrl,
  saveMediaConfig,
  useAudioLevel,
  useBackgroundEffectManager,
  useMediaDevicesList,
  VIRTUAL_BACKGROUNDS,
  type BackgroundEffectConfig,
  type NoiseSuppressionConfig,
  type NoiseSuppressionMode,
  type PreJoinMediaConfig,
} from "../lib/mediaStudio";
import {
  buildAudioCaptureOptions,
  NoiseSuppressionManager,
} from "../lib/noiseSuppression";

export interface PreJoinScreenProps {
  meetingTitle: string;
  meetingSlug: string;
  lobbyEnabled?: boolean;
  isGuest: boolean;
  initialDisplayName?: string;
  initialConfig?: PreJoinMediaConfig;
  error?: string | null;
  joining?: boolean;
  onBack?: () => void;
  onJoin: (config: PreJoinMediaConfig, displayName?: string) => Promise<void> | void;
}

const MicLevelMeter = memo(function MicLevelMeter({
  track,
  enabled,
  permissionError,
}: {
  track: MediaStreamTrack | null | undefined;
  enabled: boolean;
  permissionError: string | null;
}) {
  const audioLevel = useAudioLevel(track, enabled);
  return (
    <div
      data-testid="prejoin-mic-meter"
      className="flex items-center justify-between gap-4 rounded-xl border border-white/[0.08] bg-[#0e1621]/75 px-4 py-3"
    >
      <div className="flex items-center gap-2.5 min-w-0">
        {enabled && !permissionError ? (
          <Mic
            className={`h-4 w-4 shrink-0 ${
              audioLevel.isSpeaking ? "text-emerald-400" : "text-slate-400"
            }`}
          />
        ) : (
          <MicOff className="h-4 w-4 shrink-0 text-slate-400" />
        )}
        <span
          className={`text-xs truncate ${
            permissionError
              ? "text-amber-300"
              : enabled
                ? "text-slate-200"
                : "text-slate-400"
          }`}
        >
          {permissionError
            ? permissionError
            : enabled
              ? "Говорите — уровень отслеживается"
              : "Микрофон выключен"}
        </span>
      </div>

      <div className="flex items-end gap-1 h-6 shrink-0" aria-hidden="true">
        {audioLevel.bars.map((val, idx) => {
          const pct = Math.max(14, Math.min(100, Math.round(val * 100)));
          const active = enabled && !permissionError && val > 0.08;
          return (
            <span
              key={idx}
              style={{ height: `${active ? pct : 14}%` }}
              className={`w-1.5 rounded-full transition-all duration-75 ${
                active
                  ? val > 0.65
                    ? "bg-amber-400"
                    : "bg-emerald-400"
                  : "bg-[#242f3d]"
              }`}
            />
          );
        })}
      </div>
    </div>
  );
});

export function PreJoinScreen({
  meetingTitle,
  meetingSlug,
  lobbyEnabled = false,
  isGuest,
  initialDisplayName = "",
  initialConfig,
  error,
  joining = false,
  onBack,
  onJoin,
}: PreJoinScreenProps) {
  const [config, setConfig] = useState<PreJoinMediaConfig>(() =>
    initialConfig ? { ...initialConfig } : loadSavedMediaConfig(),
  );
  const [displayName, setDisplayName] = useState(initialDisplayName);
  const [localError, setLocalError] = useState<string | null>(null);
  const [videoPermissionError, setVideoPermissionError] = useState<string | null>(null);
  const [audioPermissionError, setAudioPermissionError] = useState<string | null>(null);
  const [effectWarning, setEffectWarning] = useState<string | null>(null);
  const [effectBusy, setEffectBusy] = useState(false);
  const [noiseWarning, setNoiseWarning] = useState<string | null>(null);
  const [noiseBusy, setNoiseBusy] = useState(false);
  const [processedMicTrack, setProcessedMicTrack] = useState<MediaStreamTrack | null>(null);
  const [speakerTesting, setSpeakerTesting] = useState(false);
  const [customOutputLabel, setCustomOutputLabel] = useState<string | null>(null);
  const [customBgPreview, setCustomBgPreview] = useState<string | null>(() =>
    config.backgroundEffect.mode === "image" &&
    config.backgroundEffect.presetId === "custom" &&
    config.backgroundEffect.imageUrl
      ? config.backgroundEffect.imageUrl
      : null,
  );
  const [submitting, setSubmitting] = useState(false);
  const [releasedForJoin, setReleasedForJoin] = useState(false);

  const [videoTrack, setVideoTrack] = useState<LocalVideoTrack | null>(null);
  const [audioTrack, setAudioTrack] = useState<LocalAudioTrack | null>(null);

  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const videoTrackRef = useRef<LocalVideoTrack | null>(null);
  const audioTrackRef = useRef<LocalAudioTrack | null>(null);
  const videoLifecycleRef = useRef<Promise<void>>(Promise.resolve());
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const effectSeqRef = useRef(0);
  const noiseSeqRef = useRef(0);
  const noiseManagerRef = useRef<NoiseSuppressionManager | null>(null);
  if (!noiseManagerRef.current) {
    noiseManagerRef.current = new NoiseSuppressionManager();
  }

  const bgManager = useBackgroundEffectManager();
  const {
    audioInputs,
    videoInputs,
    audioOutputs,
    supportsSelectAudioOutput,
    refresh: refreshDevices,
  } = useMediaDevicesList();

  useEffect(() => {
    saveMediaConfig(config);
  }, [config]);

  const stopVideoPreviewTrack = useCallback(
    async (trackToStop?: LocalVideoTrack | null) => {
      const target = trackToStop ?? videoTrackRef.current;
      if (!target) return;
      if (videoTrackRef.current === target) {
        videoTrackRef.current = null;
        setVideoTrack(null);
      }
      try {
        await target.stopProcessor();
      } catch {
        // ignore
      }
      try {
        target.detach();
      } catch {
        // ignore
      }
      try {
        target.stop();
      } catch {
        // ignore
      }
    },
    [],
  );

  const stopAudioPreviewTrack = useCallback((trackToStop?: LocalAudioTrack | null) => {
    const target = trackToStop ?? audioTrackRef.current;
    if (!target) return;
    if (audioTrackRef.current === target) {
      audioTrackRef.current = null;
      setAudioTrack(null);
    }
    try {
      void target.stopProcessor().catch(() => {});
    } catch {
      // ignore
    }
    try {
      target.detach();
    } catch {
      // ignore
    }
    try {
      target.stop();
    } catch {
      // ignore
    }
  }, []);

  const releasedRef = useRef(false);

  const releaseAllPreviewTracks = useCallback(async () => {
    releasedRef.current = true;
    await videoLifecycleRef.current.catch(() => undefined);
    await bgManager.dispose();
    await noiseManagerRef.current?.dispose().catch(() => undefined);
    await stopVideoPreviewTrack();
    stopAudioPreviewTrack();
  }, [bgManager, stopAudioPreviewTrack, stopVideoPreviewTrack]);

  // Acquire & manage local video track strictly for private preview (serialized for Firefox/Zen)
  useEffect(() => {
    if (releasedForJoin || !config.videoEnabled) {
      setVideoPermissionError(null);
      videoLifecycleRef.current = videoLifecycleRef.current
        .then(() => stopVideoPreviewTrack())
        .catch(() => undefined);
      return;
    }

    let cancelled = false;
    let createdTrack: LocalVideoTrack | null = null;

    const startVideo = async () => {
      setVideoPermissionError(null);
      // Wait for any previous track teardown to finish so Firefox/Zen never hits NotReadableError
      await videoLifecycleRef.current;
      if (cancelled) return;
      try {
        let track: LocalVideoTrack;
        try {
          track = await createLocalVideoTrack({
            deviceId: config.videoInputDeviceId || undefined,
            resolution: VideoPresets.h720.resolution,
          });
        } catch (err) {
          if (
            config.videoInputDeviceId &&
            err instanceof Error &&
            err.name !== "NotAllowedError"
          ) {
            setConfig((prev) => ({ ...prev, videoInputDeviceId: "" }));
            track = await createLocalVideoTrack({
              resolution: VideoPresets.h720.resolution,
            });
          } else {
            throw err;
          }
        }
        if (cancelled || releasedRef.current) {
          try {
            track.stop();
          } catch {
            // ignore
          }
          return;
        }
        createdTrack = track;
        videoTrackRef.current = track;
        setVideoTrack(track);
        void refreshDevices();
      } catch (err) {
        if (cancelled) return;
        const msg =
          err instanceof Error && err.name === "NotAllowedError"
            ? "Доступ к камере запрещён. Разрешите доступ в настройках браузера."
            : err instanceof Error && err.name === "NotFoundError"
              ? "Камера не найдена. Вы можете подключиться без видео."
              : "Не удалось включить камеру для предпросмотра.";
        setVideoPermissionError(msg);
        setVideoTrack(null);
      }
    };

    const runPromise = startVideo();
    videoLifecycleRef.current = runPromise.catch(() => undefined);

    return () => {
      cancelled = true;
      videoLifecycleRef.current = videoLifecycleRef.current
        .then(() => stopVideoPreviewTrack(createdTrack ?? videoTrackRef.current))
        .catch(() => undefined);
    };
  }, [
    config.videoEnabled,
    config.videoInputDeviceId,
    releasedForJoin,
    refreshDevices,
    stopVideoPreviewTrack,
  ]);

  // Acquire & manage local audio track strictly for mic level preview
  useEffect(() => {
    if (releasedForJoin || !config.audioEnabled) {
      setAudioPermissionError(null);
      stopAudioPreviewTrack();
      return;
    }

    let cancelled = false;
    let createdTrack: LocalAudioTrack | null = null;

    const startAudio = async () => {
      setAudioPermissionError(null);
      try {
        let track: LocalAudioTrack;
        try {
          track = await createLocalAudioTrack(
            buildAudioCaptureOptions(
              config.noiseSuppression ?? DEFAULT_NOISE_SUPPRESSION,
              config.audioInputDeviceId || undefined,
            ),
          );
        } catch (err) {
          if (
            config.audioInputDeviceId &&
            err instanceof Error &&
            err.name !== "NotAllowedError"
          ) {
            setConfig((prev) => ({ ...prev, audioInputDeviceId: "" }));
            track = await createLocalAudioTrack(
              buildAudioCaptureOptions(config.noiseSuppression ?? DEFAULT_NOISE_SUPPRESSION),
            );
          } else {
            throw err;
          }
        }
        if (cancelled || releasedRef.current) {
          track.stop();
          return;
        }
        createdTrack = track;
        audioTrackRef.current = track;
        setAudioTrack(track);
        void refreshDevices();
      } catch (err) {
        if (cancelled) return;
        const msg =
          err instanceof Error && err.name === "NotAllowedError"
            ? "Доступ к микрофону запрещён. Разрешите доступ в браузере."
            : err instanceof Error && err.name === "NotFoundError"
              ? "Микрофон не найден."
              : "Не удалось получить доступ к микрофону.";
        setAudioPermissionError(msg);
        setAudioTrack(null);
      }
    };

    void startAudio();

    return () => {
      cancelled = true;
      if (createdTrack) {
        stopAudioPreviewTrack(createdTrack);
      }
    };
  }, [
    config.audioEnabled,
    config.audioInputDeviceId,
    releasedForJoin,
    refreshDevices,
    stopAudioPreviewTrack,
  ]);

  // Apply noise suppression live to preview audio track
  useEffect(() => {
    const manager = noiseManagerRef.current;
    if (!manager) return;
    if (!audioTrack || !config.audioEnabled || releasedForJoin) {
      setNoiseBusy(false);
      setProcessedMicTrack(null);
      void manager.dispose();
      return;
    }

    const seq = ++noiseSeqRef.current;
    let cancelled = false;
    const nsCfg = config.noiseSuppression ?? DEFAULT_NOISE_SUPPRESSION;

    const run = async () => {
      if (nsCfg.mode === "enhanced") {
        setNoiseBusy(true);
      }
      const res = await manager.apply(audioTrack, nsCfg);
      if (cancelled || seq !== noiseSeqRef.current) return;
      setNoiseWarning(res.warning);
      setProcessedMicTrack(audioTrack.getProcessor()?.processedTrack ?? audioTrack.mediaStreamTrack);
      setNoiseBusy(false);
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [audioTrack, config.audioEnabled, config.noiseSuppression, releasedForJoin]);

  useEffect(() => {
    return () => {
      void noiseManagerRef.current?.dispose();
    };
  }, []);

  // Attach local video track to preview <video> element (updates automatically when processor swaps stream)
  useEffect(() => {
    const el = videoElRef.current;
    if (!el || !videoTrack || !config.videoEnabled) {
      return;
    }
    videoTrack.attach(el);
    return () => {
      videoTrack.detach(el);
    };
  }, [videoTrack, config.videoEnabled]);

  // Apply background blur / virtual background to local preview video track
  useEffect(() => {
    if (!videoTrack || !config.videoEnabled || releasedForJoin) {
      setEffectBusy(false);
      return;
    }

    const seq = ++effectSeqRef.current;
    let cancelled = false;

    const run = async () => {
      if (config.backgroundEffect.mode !== "none") {
        setEffectBusy(true);
      }
      const res = await bgManager.apply(videoTrack, config.backgroundEffect);
      if (cancelled || seq !== effectSeqRef.current) return;
      setEffectWarning(res.warning);
      setEffectBusy(false);
    };

    void run();

    return () => {
      cancelled = true;
    };
  }, [videoTrack, config.videoEnabled, config.backgroundEffect, releasedForJoin, bgManager]);

  // Ensure complete hardware cleanup on unmount
  useEffect(() => {
    releasedRef.current = false;
    return () => {
      void releaseAllPreviewTracks();
    };
  }, [releaseAllPreviewTracks]);

  const updateBackgroundEffect = (next: BackgroundEffectConfig) => {
    setEffectWarning(null);
    setConfig((prev) => ({ ...prev, backgroundEffect: next }));
  };

  const handleUploadBackground = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setEffectWarning("Выберите файл изображения (PNG, JPG, WebP).");
      return;
    }
    try {
      setEffectBusy(true);
      const dataUrl = await readImageFileAsDataUrl(file);
      setCustomBgPreview(dataUrl);
      updateBackgroundEffect({
        mode: "image",
        blurRadius: config.backgroundEffect.blurRadius,
        imageUrl: dataUrl,
        presetId: "custom",
      });
    } catch (err) {
      setEffectBusy(false);
      setEffectWarning(
        err instanceof Error ? err.message : "Не удалось загрузить пользовательский фон.",
      );
    }
  };

  const handleTestSpeaker = async () => {
    if (speakerTesting) return;
    setSpeakerTesting(true);
    setLocalError(null);
    try {
      await playSpeakerTestTone(config.audioOutputDeviceId || undefined);
    } catch {
      setLocalError("Не удалось воспроизвести тестовый сигнал. Проверьте громкость и динамики.");
    } finally {
      setSpeakerTesting(false);
    }
  };

  const handlePickBrowserAudioOutput = async () => {
    const picked = await pickBrowserAudioOutput();
    if (!picked) return;
    setCustomOutputLabel(picked.label);
    setConfig((prev) => ({ ...prev, audioOutputDeviceId: picked.deviceId }));
    void refreshDevices();
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting || joining) return;

    const trimmedName = displayName.trim();
    if (isGuest && !trimmedName) {
      setLocalError("Введите ваше имя, чтобы подключиться к встрече.");
      return;
    }

    setLocalError(null);
    setSubmitting(true);
    setReleasedForJoin(true);

    try {
      saveMediaConfig(config);
      // CRITICAL: stop and detach local preview tracks BEFORE opening MeetingRoom
      await releaseAllPreviewTracks();
      await onJoin(config, isGuest ? trimmedName : undefined);
    } catch (err) {
      releasedRef.current = false;
      setReleasedForJoin(false);
      setLocalError(
        err instanceof Error ? err.message : "Не удалось подключиться к встрече.",
      );
    } finally {
      setSubmitting(false);
    }
  };

  const busy = submitting || joining;
  const activeEffect = config.backgroundEffect;
  const displayError = error || localError;
  const avatarInitial = (displayName.trim() || meetingTitle.trim() || "U")
    .slice(0, 1)
    .toUpperCase();

  return (
    <div
      data-testid="prejoin-screen"
      className="min-h-screen w-full bg-[#0e1621] text-slate-100 flex items-center justify-center px-4 py-8"
    >
      <div className="w-full max-w-5xl rounded-2xl border border-white/[0.08] bg-[#17212b]/95 p-6 md:p-8 shadow-2xl">
        {/* Top bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
          <div className="flex items-center gap-3">
            {onBack && (
              <button
                type="button"
                onClick={async () => {
                  await releaseAllPreviewTracks();
                  onBack();
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#242f3d] px-3 py-1.5 text-sm text-slate-200 hover:bg-[#2c394a] transition cursor-pointer"
              >
                <ArrowLeft className="h-4 w-4" />
                Назад
              </button>
            )}
            <span className="inline-flex items-center gap-2 rounded-full border border-sky-500/30 bg-sky-500/10 px-3 py-1 text-xs font-medium text-sky-300">
              <span className="h-2 w-2 rounded-full bg-emerald-400" />
              Только для вас • камера еще не транслируется
            </span>
          </div>

          <div className="flex items-center gap-2">
            {lobbyEnabled && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-xs font-medium text-amber-300">
                <Shield className="h-3.5 w-3.5" />
                Включена комната ожидания
              </span>
            )}
            <span className="rounded-lg border border-white/[0.08] bg-[#0e1621] px-2.5 py-1 font-mono text-xs text-slate-400">
              {meetingSlug}
            </span>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left column: video preview, mic meter, background effects */}
          <div className="lg:col-span-7 space-y-4">
            {/* 16:9 Local Video Preview */}
            <div className="lsm-cinema-dark relative aspect-video w-full overflow-hidden rounded-xl border border-white/10 bg-[#0b1119]">
              {config.videoEnabled && !videoPermissionError ? (
                <video
                  ref={videoElRef}
                  autoPlay
                  playsInline
                  muted
                  data-testid="prejoin-video"
                  className="h-full w-full object-cover scale-x-[-1]"
                />
              ) : (
                <div className="flex h-full w-full flex-col items-center justify-center gap-3 px-6 text-center">
                  <div className="flex h-20 w-20 items-center justify-center rounded-full bg-[#1b2735] border border-white/15 text-2xl font-semibold text-slate-200">
                    {config.videoEnabled ? (
                      <CameraOff className="h-8 w-8 text-slate-400" />
                    ) : (
                      avatarInitial
                    )}
                  </div>
                  <p className="text-sm text-slate-400">
                    {videoPermissionError || "Камера выключена"}
                  </p>
                </div>
              )}

              {effectBusy && config.videoEnabled && (
                <div className="absolute top-3 left-3 inline-flex items-center gap-2 rounded-full bg-[#0b1119]/85 border border-white/15 px-3 py-1 text-xs text-slate-200 backdrop-blur">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400" />
                  Применяем фон...
                </div>
              )}

              {/* Floating bottom mic/camera toggles */}
              <div className="absolute bottom-4 left-1/2 -translate-x-1/2 flex items-center gap-3">
                <button
                  type="button"
                  data-testid="prejoin-toggle-mic"
                  onClick={() =>
                    setConfig((prev) => ({ ...prev, audioEnabled: !prev.audioEnabled }))
                  }
                  title={config.audioEnabled ? "Выключить микрофон" : "Включить микрофон"}
                  className={`flex h-12 w-12 items-center justify-center rounded-full border shadow-lg transition cursor-pointer ${
                    config.audioEnabled
                      ? "border-white/15 bg-[#17212b]/90 text-slate-100 hover:bg-[#242f3d]"
                      : "border-rose-500/60 bg-rose-600 text-white hover:bg-rose-500"
                  }`}
                >
                  {config.audioEnabled ? (
                    <Mic className="h-5 w-5" />
                  ) : (
                    <MicOff className="h-5 w-5" />
                  )}
                </button>
                <button
                  type="button"
                  data-testid="prejoin-toggle-camera"
                  onClick={() =>
                    setConfig((prev) => ({ ...prev, videoEnabled: !prev.videoEnabled }))
                  }
                  title={config.videoEnabled ? "Выключить камеру" : "Включить камеру"}
                  className={`flex h-12 w-12 items-center justify-center rounded-full border shadow-lg transition cursor-pointer ${
                    config.videoEnabled
                      ? "border-white/15 bg-[#17212b]/90 text-slate-100 hover:bg-[#242f3d]"
                      : "border-rose-500/60 bg-rose-600 text-white hover:bg-rose-500"
                  }`}
                >
                  {config.videoEnabled ? (
                    <Camera className="h-5 w-5" />
                  ) : (
                    <CameraOff className="h-5 w-5" />
                  )}
                </button>
              </div>
            </div>

            {/* Microphone Level Visualizer */}
            <MicLevelMeter
              track={processedMicTrack ?? audioTrack?.mediaStreamTrack}
              enabled={config.audioEnabled}
              permissionError={audioPermissionError}
            />

            {/* Background Effects Panel */}
            <div
              data-testid="prejoin-bg-panel"
              className="rounded-xl border border-white/[0.08] bg-[#0e1621]/75 p-4 space-y-3"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-medium text-slate-200">
                  <Sparkles className="h-4 w-4 text-sky-400" />
                  Фон и размытие
                </div>
                {effectBusy && (
                  <span className="inline-flex items-center gap-1.5 text-xs text-sky-300">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Загрузка эффекта...
                  </span>
                )}
              </div>

              {/* Mode chips */}
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="bg-mode-none"
                  onClick={() =>
                    updateBackgroundEffect({
                      mode: "none",
                      blurRadius: activeEffect.blurRadius,
                      imageUrl: null,
                      presetId: null,
                    })
                  }
                  className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
                    activeEffect.mode === "none"
                      ? "border-[#3390ec] bg-[#3390ec] text-white"
                      : "border-white/10 bg-[#242f3d] text-slate-300 hover:bg-[#2c394a]"
                  }`}
                >
                  Без эффекта
                </button>
                <button
                  type="button"
                  data-testid="bg-mode-blur"
                  onClick={() =>
                    updateBackgroundEffect({
                      mode: "blur",
                      blurRadius: 10,
                      imageUrl: null,
                      presetId: null,
                    })
                  }
                  className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
                    activeEffect.mode === "blur" && activeEffect.blurRadius <= 14
                      ? "border-[#3390ec] bg-[#3390ec] text-white"
                      : "border-white/10 bg-[#242f3d] text-slate-300 hover:bg-[#2c394a]"
                  }`}
                >
                  Размытие
                </button>
                <button
                  type="button"
                  data-testid="bg-mode-blur-strong"
                  onClick={() =>
                    updateBackgroundEffect({
                      mode: "blur",
                      blurRadius: 20,
                      imageUrl: null,
                      presetId: null,
                    })
                  }
                  className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
                    activeEffect.mode === "blur" && activeEffect.blurRadius > 14
                      ? "border-[#3390ec] bg-[#3390ec] text-white"
                      : "border-white/10 bg-[#242f3d] text-slate-300 hover:bg-[#2c394a]"
                  }`}
                >
                  Сильное
                </button>

                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
                    activeEffect.mode === "image" && activeEffect.presetId === "custom"
                      ? "border-[#3390ec] bg-[#3390ec] text-white"
                      : "border-white/10 bg-[#242f3d] text-slate-300 hover:bg-[#2c394a]"
                  }`}
                >
                  <Upload className="h-3.5 w-3.5" />
                  Своё фото
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  data-testid="bg-upload-input"
                  onChange={handleUploadBackground}
                  className="hidden"
                />
              </div>

              {/* Preset thumbnails */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                {VIRTUAL_BACKGROUNDS.map((bg) => {
                  const selected =
                    activeEffect.mode === "image" &&
                    (activeEffect.presetId === bg.id || activeEffect.imageUrl === bg.url);
                  return (
                    <button
                      key={bg.id}
                      type="button"
                      data-testid={`bg-preset-${bg.id}`}
                      onClick={() =>
                        updateBackgroundEffect({
                          mode: "image",
                          blurRadius: activeEffect.blurRadius,
                          imageUrl: bg.url,
                          presetId: bg.id,
                        })
                      }
                      className={`group relative overflow-hidden rounded-lg border text-left transition cursor-pointer ${
                        selected
                          ? "border-[#3390ec] ring-2 ring-sky-500/40"
                          : "border-white/10 hover:border-white/25"
                      }`}
                    >
                      <img
                        src={bg.url}
                        alt={bg.label}
                        className="aspect-video w-full object-cover"
                      />
                      <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/40 to-transparent px-2 py-1">
                        <span className="block truncate text-[11px] font-medium text-slate-100">
                          {bg.label}
                        </span>
                      </div>
                      {selected && (
                        <span className="absolute top-1.5 right-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-[#3390ec] text-white shadow">
                          <Check className="h-3 w-3" />
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              {customBgPreview && (
                <div className="flex items-center gap-2.5 pt-1">
                  <button
                    type="button"
                    onClick={() =>
                      updateBackgroundEffect({
                        mode: "image",
                        blurRadius: activeEffect.blurRadius,
                        imageUrl: customBgPreview,
                        presetId: "custom",
                      })
                    }
                    className={`relative h-10 w-16 overflow-hidden rounded-md border transition cursor-pointer ${
                      activeEffect.mode === "image" && activeEffect.presetId === "custom"
                        ? "border-[#3390ec] ring-2 ring-sky-500/40"
                        : "border-white/10"
                    }`}
                  >
                    <img
                      src={customBgPreview}
                      alt="Пользовательский фон"
                      className="h-full w-full object-cover"
                    />
                  </button>
                  <span className="text-xs text-slate-400">Загружен свой фон</span>
                </div>
              )}

              {effectWarning && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400 mt-0.5" />
                  <span>{effectWarning}</span>
                </div>
              )}
            </div>
          </div>

          {/* Right column: meeting info, guest name, device selectors, join CTA */}
          <form onSubmit={handleSubmit} className="lg:col-span-5 space-y-5">
            <div>
              <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-sky-400 mb-1">
                <Video className="h-3.5 w-3.5" />
                Подготовка к встрече
              </div>
              <h1 className="text-2xl font-semibold text-white break-words">
                {meetingTitle}
              </h1>
            </div>

            {isGuest && (
              <div className="space-y-1.5">
                <label
                  htmlFor="prejoin-guest-name"
                  className="block text-xs font-medium text-slate-300"
                >
                  Ваше имя во встрече
                </label>
                <input
                  id="prejoin-guest-name"
                  type="text"
                  required
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Ваше имя (например, Анна Иванова)"
                  data-testid="prejoin-guest-name"
                  className="w-full rounded-xl border border-white/10 bg-[#0e1621] px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-400 focus:border-sky-500 focus:outline-none"
                />
              </div>
            )}

            {/* Devices */}
            <div
              data-testid="prejoin-devices"
              className="space-y-3.5 rounded-xl border border-white/[0.08] bg-[#0e1621]/75 p-4"
            >
              {/* Camera selector */}
              <div className="space-y-1">
                <label
                  htmlFor="prejoin-camera-select"
                  className="flex items-center gap-1.5 text-xs font-medium text-slate-400"
                >
                  <Camera className="h-3.5 w-3.5" />
                  Камера
                </label>
                <select
                  id="prejoin-camera-select"
                  data-testid="prejoin-camera-select"
                  value={config.videoInputDeviceId}
                  onChange={(e) =>
                    setConfig((prev) => ({ ...prev, videoInputDeviceId: e.target.value }))
                  }
                  className="w-full rounded-lg border border-white/10 bg-[#242f3d] px-3 py-2 text-sm text-slate-100 focus:border-sky-500 focus:outline-none"
                >
                  <option value="">По умолчанию</option>
                  {videoInputs.map((dev, idx) => (
                    <option key={dev.deviceId || `cam-${idx}`} value={dev.deviceId}>
                      {dev.label || `Камера ${idx + 1}`}
                    </option>
                  ))}
                </select>
              </div>

              {/* Microphone selector */}
              <div className="space-y-1">
                <label
                  htmlFor="prejoin-mic-select"
                  className="flex items-center gap-1.5 text-xs font-medium text-slate-400"
                >
                  <Mic className="h-3.5 w-3.5" />
                  Микрофон
                </label>
                <select
                  id="prejoin-mic-select"
                  data-testid="prejoin-mic-select"
                  value={config.audioInputDeviceId}
                  onChange={(e) =>
                    setConfig((prev) => ({ ...prev, audioInputDeviceId: e.target.value }))
                  }
                  className="w-full rounded-lg border border-white/10 bg-[#242f3d] px-3 py-2 text-sm text-slate-100 focus:border-sky-500 focus:outline-none"
                >
                  <option value="">По умолчанию</option>
                  {audioInputs.map((dev, idx) => (
                    <option key={dev.deviceId || `mic-${idx}`} value={dev.deviceId}>
                      {dev.label || `Микрофон ${idx + 1}`}
                    </option>
                  ))}
                </select>
              </div>

              {/* Noise suppression */}
              <div
                data-testid="prejoin-noise-suppression-section"
                className="space-y-2 rounded-lg border border-white/[0.08] bg-[#17212b]/80 p-3"
              >
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-xs font-medium text-slate-300">
                    <AudioLines className="h-3.5 w-3.5 text-emerald-400" />
                    Шумоподавление
                  </span>
                  {noiseBusy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
                  ) : (
                    <span className="text-[11px] text-slate-400">
                      {(config.noiseSuppression?.mode ?? "standard") === "off"
                        ? "Выкл"
                        : (config.noiseSuppression?.mode ?? "standard") === "standard"
                          ? "Стандарт"
                          : `RNNoise (${config.noiseSuppression?.strength ?? 85}%)`}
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
                    const activeNs: NoiseSuppressionConfig =
                      config.noiseSuppression ?? DEFAULT_NOISE_SUPPRESSION;
                    const selected = activeNs.mode === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        data-testid={`prejoin-ns-${item.id}`}
                        onClick={() =>
                          setConfig((prev) => ({
                            ...prev,
                            noiseSuppression: {
                              ...(prev.noiseSuppression ?? DEFAULT_NOISE_SUPPRESSION),
                              mode: item.id,
                            },
                          }))
                        }
                        className={`rounded-lg px-2 py-1.5 text-xs font-medium transition cursor-pointer ${
                          selected
                            ? "bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-400/50"
                            : "bg-[#242f3d] text-slate-300 hover:bg-[#2c394a]"
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
                {(config.noiseSuppression?.mode ?? "standard") === "enhanced" && (
                  <div className="space-y-1 pt-0.5">
                    <div className="flex items-center justify-between text-[11px] text-slate-400">
                      <span>Интенсивность</span>
                      <span className="font-mono text-emerald-300">
                        {config.noiseSuppression?.strength ?? 65}%
                      </span>
                    </div>
                    <input
                      type="range"
                      data-testid="prejoin-ns-strength"
                      aria-label="Интенсивность шумоподавления"
                      min={0}
                      max={100}
                      step={5}
                      value={config.noiseSuppression?.strength ?? 65}
                      onChange={(e) => {
                        const strength = Number(e.target.value);
                        setConfig((prev) => ({
                          ...prev,
                          noiseSuppression: {
                            ...(prev.noiseSuppression ?? DEFAULT_NOISE_SUPPRESSION),
                            strength,
                          },
                        }));
                      }}
                      className="h-1.5 w-full cursor-pointer appearance-none rounded-lg bg-[#242f3d] accent-emerald-400"
                    />
                  </div>
                )}
                {noiseWarning && <p className="text-[11px] text-amber-300">{noiseWarning}</p>}
              </div>

              {/* Audio output selector + test tone */}
              <div className="space-y-1.5">
                <label
                  htmlFor="prejoin-speaker-select"
                  className="flex items-center gap-1.5 text-xs font-medium text-slate-400"
                >
                  <Volume2 className="h-3.5 w-3.5" />
                  Динамики
                </label>

                {audioOutputs.length > 0 ? (
                  <select
                    id="prejoin-speaker-select"
                    data-testid="prejoin-speaker-select"
                    value={config.audioOutputDeviceId}
                    onChange={(e) =>
                      setConfig((prev) => ({
                        ...prev,
                        audioOutputDeviceId: e.target.value,
                      }))
                    }
                    className="w-full rounded-lg border border-white/10 bg-[#242f3d] px-3 py-2 text-sm text-slate-100 focus:border-sky-500 focus:outline-none"
                  >
                    <option value="">Системный выход по умолчанию</option>
                    {audioOutputs.map((dev, idx) => (
                      <option key={dev.deviceId || `spk-${idx}`} value={dev.deviceId}>
                        {dev.label || `Динамики ${idx + 1}`}
                      </option>
                    ))}
                  </select>
                ) : !supportsSelectAudioOutput ? (
                  <p className="rounded-lg border border-white/[0.08] bg-[#17212b]/80 px-3 py-2 text-xs text-slate-400">
                    Динамики: системный выход по умолчанию
                  </p>
                ) : null}

                {supportsSelectAudioOutput && (
                  <button
                    type="button"
                    onClick={() => void handlePickBrowserAudioOutput()}
                    className="w-full rounded-lg border border-white/10 bg-[#242f3d] px-3 py-2 text-left text-xs text-slate-200 hover:bg-[#2c394a] transition cursor-pointer"
                  >
                    {customOutputLabel ? `Выход (браузер): ${customOutputLabel}` : "Выбрать устройство вывода..."}
                  </button>
                )}

                <button
                  type="button"
                  data-testid="prejoin-test-speaker"
                  onClick={() => void handleTestSpeaker()}
                  disabled={speakerTesting}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#242f3d] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-[#2c394a] disabled:opacity-60 transition cursor-pointer"
                >
                  <Volume2 className="h-3.5 w-3.5 text-sky-400" />
                  {speakerTesting ? "Воспроизведение..." : "Проверить звук"}
                </button>
              </div>
            </div>

            {displayError && (
              <div className="flex items-start gap-2 rounded-xl border border-red-500/40 bg-red-500/10 px-3.5 py-2.5 text-sm text-red-200">
                <AlertTriangle className="h-4 w-4 shrink-0 text-red-400 mt-0.5" />
                <span>{displayError}</span>
              </div>
            )}

            <button
              type="submit"
              data-testid="prejoin-join"
              disabled={busy}
              className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-[#3390ec] px-5 py-3 text-sm font-semibold text-white shadow-lg shadow-[#3390ec]/25 hover:bg-[#2b82da] disabled:opacity-60 transition cursor-pointer"
            >
              {busy && <Loader2 className="h-4 w-4 animate-spin" />}
              {busy ? "Подключение..." : "Подключиться к встрече"}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
