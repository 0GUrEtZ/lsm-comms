import { useEffect } from "react";
import { Modal, Pressable, StyleSheet, Text, Vibration, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { COLORS, getAvatarColor, getInitials } from "../theme";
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

  if (!call) return null;

  return (
    <Modal visible animationType="fade" transparent={false}>
      <View style={styles.container}>
        <View style={styles.center}>
          <View
            style={[styles.avatar, { backgroundColor: getAvatarColor(call.callerName) }]}
          >
            <Text style={styles.avatarText}>{getInitials(call.callerName)}</Text>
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
            style={[styles.actionBtn, styles.declineBtn]}
            onPress={() => onDecline(call)}
          >
            <Ionicons
              name="call"
              size={28}
              color="#fff"
              style={{ transform: [{ rotate: "135deg" }] }}
            />
            <Text style={styles.actionLabel}>Отклонить</Text>
          </Pressable>

          <Pressable
            testID="incoming-call-accept-btn"
            style={[styles.actionBtn, styles.acceptBtn]}
            onPress={() => onAccept(call)}
          >
            <Ionicons name={call.withVideo ? "videocam" : "call"} size={28} color="#fff" />
            <Text style={styles.actionLabel}>Принять</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: "#0b131e",
    justifyContent: "space-between",
    paddingVertical: 80,
    paddingHorizontal: 32,
  },
  center: { alignItems: "center", gap: 14, marginTop: 40 },
  avatar: {
    width: 104,
    height: 104,
    borderRadius: 52,
    alignItems: "center",
    justifyContent: "center",
  },
  avatarText: { color: "#fff", fontSize: 36, fontWeight: "700" },
  caller: { color: "#fff", fontSize: 26, fontWeight: "700", textAlign: "center" },
  kind: { color: COLORS.textMuted, fontSize: 14, textAlign: "center" },
  actions: { flexDirection: "row", justifyContent: "space-around" },
  actionBtn: { alignItems: "center", gap: 8 },
  declineBtn: {
    backgroundColor: COLORS.danger,
    width: 72,
    height: 72,
    borderRadius: 36,
    justifyContent: "center",
  },
  acceptBtn: {
    backgroundColor: COLORS.success,
    width: 72,
    height: 72,
    borderRadius: 36,
    justifyContent: "center",
  },
  actionLabel: { color: "#fff", fontSize: 12, fontWeight: "600", marginTop: 4 },
});
