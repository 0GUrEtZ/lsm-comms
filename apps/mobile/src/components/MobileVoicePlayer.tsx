import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { setAudioModeAsync, useAudioPlayer, useAudioPlayerStatus } from "expo-audio";
import { Ionicons } from "@expo/vector-icons";
import { formatDurationClock } from "../chatUtils";
import { useAppTheme, type ThemePalette } from "../theme";

const DEFAULT_WAVEFORM = [
  24, 42, 68, 52, 34, 78, 92, 60, 44, 30, 56, 84, 72, 48, 36, 66, 88, 54, 40, 28, 62, 76, 50, 38,
  64, 46, 32, 22,
];

let activePauseFn: (() => void) | null = null;

export function pauseActiveMobileVoicePlayer(): void {
  if (activePauseFn) {
    try {
      activePauseFn();
    } catch {
      // ignore
    }
    activePauseFn = null;
  }
}

interface MobileVoicePlayerProps {
  src: string;
  durationSec?: number | null;
  waveform?: number[] | null;
  isOutgoing?: boolean;
}

export function MobileVoicePlayer({
  src,
  durationSec,
  waveform,
  isOutgoing = false,
}: MobileVoicePlayerProps) {
  const { colors, isDark } = useAppTheme();
  const styles = useMemo(() => createStyles(colors, isDark), [colors, isDark]);
  const [activated, setActivated] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<1 | 1.5 | 2>(1);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const pendingPlayRef = useRef(false);
  const pendingSeekSecRef = useRef<number | null>(null);

  const player = useAudioPlayer(activated ? src : null, {
    updateInterval: 150,
    keepAudioSessionActive: false,
  });
  const status = useAudioPlayerStatus(player);

  const bars = useMemo(() => {
    if (waveform && waveform.length >= 6) {
      return waveform.slice(0, 28);
    }
    return DEFAULT_WAVEFORM;
  }, [waveform]);

  const effectiveDuration =
    status.duration > 0 ? status.duration : durationSec && durationSec > 0 ? durationSec : 0;
  const currentTime = Math.max(0, status.currentTime || 0);
  const playing = Boolean(status.playing);
  const buffering = activated && Boolean(status.isBuffering) && !playing;

  useEffect(() => {
    if (!activated) return;

    const pauseThis = () => {
      try {
        player.pause();
      } catch {
        // ignore
      }
    };

    if (pendingPlayRef.current) {
      pendingPlayRef.current = false;
      if (activePauseFn && activePauseFn !== pauseThis) {
        activePauseFn();
      }
      activePauseFn = pauseThis;
      try {
        player.shouldCorrectPitch = true;
        player.setPlaybackRate(playbackRate);
        player.play();
      } catch (err) {
        setPlaybackError(err instanceof Error ? err.message : "Ошибка воспроизведения");
      }
    }

    return () => {
      if (activePauseFn === pauseThis) {
        activePauseFn = null;
      }
    };
  }, [activated, player, playbackRate]);

  useEffect(() => {
    if (!activated || !status.isLoaded) return;
    if (pendingSeekSecRef.current !== null) {
      const target = pendingSeekSecRef.current;
      pendingSeekSecRef.current = null;
      void player.seekTo(target).catch(() => {});
    }
  }, [activated, status.isLoaded, player]);

  useEffect(() => {
    if (!activated || !status.didJustFinish) return;
    try {
      player.pause();
      void player.seekTo(0).catch(() => {});
    } catch {
      // ignore
    }
  }, [activated, status.didJustFinish, player]);

  useEffect(() => {
    if (status.error) {
      setPlaybackError("Не удалось воспроизвести");
    } else if (status.playing) {
      setPlaybackError(null);
    }
  }, [status.error, status.playing]);

  const handleTogglePlay = async () => {
    setPlaybackError(null);
    if (playing) {
      try {
        player.pause();
      } catch {
        // ignore
      }
      return;
    }

    try {
      await setAudioModeAsync({
        allowsRecording: false,
        playsInSilentMode: true,
        shouldRouteThroughEarpiece: false,
      });
    } catch {
      // non-fatal
    }

    if (!activated) {
      pendingPlayRef.current = true;
      setActivated(true);
      return;
    }

    const pauseThis = () => {
      try {
        player.pause();
      } catch {
        // ignore
      }
    };
    if (activePauseFn && activePauseFn !== pauseThis) {
      activePauseFn();
    }
    activePauseFn = pauseThis;

    try {
      if (effectiveDuration > 0 && currentTime >= effectiveDuration - 0.15) {
        await player.seekTo(0).catch(() => {});
      }
      player.shouldCorrectPitch = true;
      player.setPlaybackRate(playbackRate);
      player.play();
    } catch (err) {
      setPlaybackError(err instanceof Error ? err.message : "Ошибка аудио");
    }
  };

  const handleCycleSpeed = () => {
    const nextRate: 1 | 1.5 | 2 = playbackRate === 1 ? 1.5 : playbackRate === 1.5 ? 2 : 1;
    setPlaybackRate(nextRate);
    if (activated) {
      try {
        player.shouldCorrectPitch = true;
        player.setPlaybackRate(nextRate);
      } catch {
        // ignore
      }
    }
  };

  const handleSeekByBar = (barIndex: number) => {
    if (effectiveDuration <= 0) return;
    const ratio = barIndex / bars.length;
    const targetSec = Math.max(0, Math.min(effectiveDuration, ratio * effectiveDuration));
    if (!activated) {
      pendingSeekSecRef.current = targetSec;
      pendingPlayRef.current = true;
      setActivated(true);
      return;
    }
    void player.seekTo(targetSec).catch(() => {});
  };

  const progress = effectiveDuration > 0 ? Math.min(1, currentTime / effectiveDuration) : 0;
  const activeBars = Math.round(progress * bars.length);

  return (
    <View style={styles.container}>
      <Pressable
        hitSlop={8}
        style={({ pressed }) => [
          styles.playBtn,
          isOutgoing ? styles.playBtnOutgoing : styles.playBtnIncoming,
          pressed && { opacity: 0.72 },
        ]}
        onPress={() => void handleTogglePlay()}
      >
        {buffering ? (
          <ActivityIndicator size="small" color={isOutgoing ? colors.outgoingBubble : "#fff"} />
        ) : (
          <Ionicons
            name={playing ? "pause" : "play"}
            size={18}
            color={isOutgoing ? colors.outgoingBubble : "#fff"}
            style={!playing ? { marginLeft: 2 } : undefined}
          />
        )}
      </Pressable>

      <View style={styles.waveColumn}>
        <View style={styles.waveRow}>
          {bars.map((amp, idx) => {
            const heightPct = Math.max(18, Math.min(100, amp));
            const isPlayed = idx < activeBars;
            return (
              <Pressable
                key={idx}
                style={styles.waveBarHit}
                onPress={() => handleSeekByBar(idx)}
              >
                <View
                  style={[
                    styles.waveBar,
                    { height: `${heightPct}%` },
                    isPlayed
                      ? isOutgoing
                        ? styles.waveBarPlayedOutgoing
                        : styles.waveBarPlayedIncoming
                      : isOutgoing
                        ? styles.waveBarIdleOutgoing
                        : styles.waveBarIdleIncoming,
                  ]}
                />
              </Pressable>
            );
          })}
        </View>

        <View style={styles.footerRow}>
          <Text style={[styles.durationText, isOutgoing && styles.durationTextOutgoing]}>
            {playbackError
              ? playbackError
              : playing || currentTime > 0
                ? `${formatDurationClock(currentTime)} / ${formatDurationClock(effectiveDuration)}`
                : formatDurationClock(effectiveDuration)}
          </Text>
          <Pressable
            hitSlop={8}
            style={({ pressed }) => [
              styles.speedBtn,
              isOutgoing && styles.speedBtnOutgoing,
              pressed && { opacity: 0.72 },
            ]}
            onPress={handleCycleSpeed}
          >
            <Text style={[styles.speedText, isOutgoing && styles.speedTextOutgoing]}>
              {playbackRate}x
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const createStyles = (colors: ThemePalette, isDark: boolean) =>
  StyleSheet.create({
    container: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      minWidth: 210,
      maxWidth: 280,
      paddingVertical: 2,
      marginBottom: 4,
    },
    playBtn: {
      width: 38,
      height: 38,
      borderRadius: 19,
      alignItems: "center",
      justifyContent: "center",
    },
    playBtnOutgoing: {
      backgroundColor: "#ffffff",
    },
    playBtnIncoming: {
      backgroundColor: colors.primary,
    },
    waveColumn: {
      flex: 1,
      minWidth: 0,
      gap: 4,
    },
    waveRow: {
      flexDirection: "row",
      alignItems: "flex-end",
      height: 24,
      gap: 2,
    },
    waveBarHit: {
      flex: 1,
      height: "100%",
      justifyContent: "flex-end",
    },
    waveBar: {
      width: "100%",
      borderRadius: 999,
    },
    waveBarPlayedOutgoing: {
      backgroundColor: "#ffffff",
    },
    waveBarPlayedIncoming: {
      backgroundColor: colors.primary,
    },
    waveBarIdleOutgoing: {
      backgroundColor: "rgba(255,255,255,0.38)",
    },
    waveBarIdleIncoming: {
      backgroundColor: isDark ? "rgba(148,163,184,0.45)" : "rgba(100,116,139,0.35)",
    },
    footerRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
    },
    durationText: {
      fontSize: 10,
      color: colors.textMuted,
    },
    durationTextOutgoing: {
      color: colors.outgoingTextMuted,
    },
    speedBtn: {
      borderRadius: 999,
      paddingHorizontal: 6,
      paddingVertical: 2,
      backgroundColor: colors.chipBg,
    },
    speedBtnOutgoing: {
      backgroundColor: "rgba(255,255,255,0.18)",
    },
    speedText: {
      color: colors.text,
      fontSize: 10,
      fontWeight: "700",
    },
    speedTextOutgoing: {
      color: "#ffffff",
    },
  });
