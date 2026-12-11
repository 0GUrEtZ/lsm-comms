import { useEffect, useMemo, useRef } from "react";
import {
  Animated,
  Easing,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  Vibration,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { getAvatarColor, getInitials, useAppTheme, type ThemePalette } from "../theme";
import type { IncomingCallPayload } from "../types";

interface IncomingCallOverlayProps {
  call: IncomingCallPayload | null;
  onAccept: (call: IncomingCallPayload) => void;
  onDecline: (call: IncomingCallPayload) => void;
}

export function IncomingCallOverlay({
  call,
  onAccept,
  onDecline,
}: IncomingCallOverlayProps) {
  const insets = useSafeAreaInsets();
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);

  const pulse1 = useRef(new Animated.Value(0)).current;
  const pulse2 = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (!call) {
      Vibration.cancel();
      return;
    }
    Vibration.vibrate([0, 700, 500, 700], true);
    return () => {
      Vibration.cancel();
    };
  }, [call]);

  useEffect(() => {
    if (!call) {
      pulse1.setValue(0);
      pulse2.setValue(0);
      return;
    }

    pulse1.setValue(0);
    pulse2.setValue(0);

    const createLoop = (val: Animated.Value) =>
      Animated.loop(
        Animated.timing(val, {
          toValue: 1,
          duration: 1800,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }),
      );

    const loop1 = createLoop(pulse1);
    const loop2 = createLoop(pulse2);
    loop1.start();

    const staggerTimer = setTimeout(() => {
      loop2.start();
    }, 900);

    return () => {
      clearTimeout(staggerTimer);
      loop1.stop();
      loop2.stop();
      pulse1.setValue(0);
      pulse2.setValue(0);
    };
  }, [call, pulse1, pulse2]);

  if (!call) return null;

  const avatarBg = getAvatarColor(call.callerName);

  const ring1Style = {
    transform: [
      {
        scale: pulse1.interpolate({
          inputRange: [0, 1],
          outputRange: [1, 1.58],
        }),
      },
    ],
    opacity: pulse1.interpolate({
      inputRange: [0, 0.2, 1],
      outputRange: [0.55, 0.42, 0],
    }),
  };

  const ring2Style = {
    transform: [
      {
        scale: pulse2.interpolate({
          inputRange: [0, 1],
          outputRange: [1, 1.58],
        }),
      },
    ],
    opacity: pulse2.interpolate({
      inputRange: [0, 0.2, 1],
      outputRange: [0.5, 0.36, 0],
    }),
  };

  return (
    <Modal visible animationType="fade" transparent={false} statusBarTranslucent>
      <View
        style={[
          styles.container,
          {
            paddingTop: Math.max(insets.top + 28, 56),
            paddingBottom: Math.max(insets.bottom + 32, 56),
          },
        ]}
      >
        <View style={styles.center}>
          <View style={styles.callBadge}>
            <Ionicons
              name={call.withVideo ? "videocam" : "call"}
              size={13}
              color="#a7f3d0"
            />
            <Text style={styles.callBadgeText}>
              {call.callKind === "meeting" ? "Приглашение в созвон" : "Входящий звонок"}
            </Text>
          </View>

          <View style={styles.avatarStage}>
            <Animated.View
              pointerEvents="none"
              style={[styles.haloRing, { borderColor: avatarBg, backgroundColor: `${avatarBg}24` }, ring1Style]}
            />
            <Animated.View
              pointerEvents="none"
              style={[styles.haloRing, { borderColor: avatarBg, backgroundColor: `${avatarBg}1c` }, ring2Style]}
            />
            <View style={[styles.avatar, { backgroundColor: avatarBg }]}>
              <Text style={styles.avatarText}>{getInitials(call.callerName)}</Text>
            </View>
          </View>

          <Text style={styles.caller}>{call.callerName}</Text>
          <Text style={styles.kind}>
            {call.callKind === "meeting"
              ? "Приглашение в созвон"
              : call.withVideo
                ? "Входящий видеозвонок"
                : "Входящий аудиозвонок"}{" "}
            · {call.conversationTitle}
          </Text>
        </View>

        <View style={styles.actions}>
          <Pressable
            testID="incoming-call-decline-btn"
            style={({ pressed }) => [styles.actionWrap, pressed && { opacity: 0.72 }]}
            onPress={() => onDecline(call)}
          >
            <View style={[styles.circleBtn, styles.declineBtn]}>
              <Ionicons
                name="call"
                size={28}
                color="#fff"
                style={{ transform: [{ rotate: "135deg" }] }}
              />
            </View>
            <Text style={styles.actionLabel}>Отклонить</Text>
          </Pressable>

          <Pressable
            testID="incoming-call-accept-btn"
            style={({ pressed }) => [styles.actionWrap, pressed && { opacity: 0.72 }]}
            onPress={() => onAccept(call)}
          >
            <View style={[styles.circleBtn, styles.acceptBtn]}>
              <Ionicons name={call.withVideo ? "videocam" : "call"} size={28} color="#fff" />
            </View>
            <Text style={styles.actionLabel}>Принять</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const createStyles = (colors: ThemePalette) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: colors.cinemaBg,
      justifyContent: "space-between",
      paddingHorizontal: 28,
    },
    center: { alignItems: "center", gap: 14, marginTop: 12 },
    callBadge: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      backgroundColor: "rgba(16, 185, 129, 0.16)",
      borderWidth: 1,
      borderColor: "rgba(52, 211, 153, 0.35)",
      borderRadius: 999,
      paddingHorizontal: 12,
      paddingVertical: 5,
    },
    callBadgeText: {
      color: "#a7f3d0",
      fontSize: 12,
      fontWeight: "600",
    },
    avatarStage: {
      width: 172,
      height: 172,
      alignItems: "center",
      justifyContent: "center",
      marginVertical: 8,
    },
    haloRing: {
      position: "absolute",
      width: 104,
      height: 104,
      borderRadius: 52,
      borderWidth: 2,
    },
    avatar: {
      width: 104,
      height: 104,
      borderRadius: 52,
      alignItems: "center",
      justifyContent: "center",
      borderWidth: 2,
      borderColor: "rgba(255, 255, 255, 0.24)",
    },
    avatarText: { color: "#fff", fontSize: 36, fontWeight: "700" },
    caller: { color: "#fff", fontSize: 26, fontWeight: "700", textAlign: "center" },
    kind: { color: "#94a3b8", fontSize: 14, textAlign: "center", lineHeight: 20 },
    actions: {
      flexDirection: "row",
      justifyContent: "space-evenly",
      alignItems: "flex-start",
      paddingHorizontal: 8,
    },
    actionWrap: {
      alignItems: "center",
      gap: 10,
      minWidth: 104,
    },
    circleBtn: {
      width: 72,
      height: 72,
      borderRadius: 36,
      alignItems: "center",
      justifyContent: "center",
      shadowColor: "#000",
      shadowOpacity: 0.35,
      shadowRadius: 8,
      shadowOffset: { width: 0, height: 4 },
      elevation: 6,
    },
    declineBtn: {
      backgroundColor: colors.danger,
    },
    acceptBtn: {
      backgroundColor: colors.success,
    },
    actionLabel: {
      color: "#fff",
      fontSize: 13,
      fontWeight: "600",
      textAlign: "center",
    },
  });
