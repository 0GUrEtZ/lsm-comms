import { useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { COLORS, formatShortDateTime } from "../theme";
import type { CalendarEventDTO, MeetingSummary } from "../types";

interface MeetingsScreenProps {
  serverUrl: string;
  meetings: MeetingSummary[];
  calendarEvents: CalendarEventDTO[];
  refreshing: boolean;
  onRefresh: () => void;
  onStartInstantMeeting: (title?: string) => Promise<void>;
  onJoinMeeting: (meetingId: string) => Promise<void>;
  onOpenMeetingChat: (meeting: MeetingSummary) => void;
}

function getCalendarEventKey(ev: CalendarEventDTO, index: number): string {
  return (
    ev.occurrenceId ||
    ev.eventId ||
    `${ev.meetingId ?? ev.meeting?.id ?? "cal"}-${ev.startAt || index}-${index}`
  );
}

function getCalendarEventTitle(ev: CalendarEventDTO): string {
  return ev.effectiveTitle || ev.title || ev.meeting?.title || "Встреча";
}

function getCalendarEventDurationMinutes(ev: CalendarEventDTO): number {
  const raw =
    ev.effectiveDurationMinutes ?? ev.durationMinutes ?? ev.meeting?.durationMinutes;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw);
  }
  const startMs = Date.parse(ev.startAt);
  const endMs = Date.parse(ev.endAt);
  if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
    return Math.max(1, Math.round((endMs - startMs) / 60_000));
  }
  return 30;
}

function getCalendarEventStatus(
  ev: CalendarEventDTO,
): "ringing" | "active" | "ended" | "cancelled" {
  return ev.meeting?.status ?? ev.status ?? "active";
}

export function MeetingsScreen({
  serverUrl,
  meetings,
  calendarEvents,
  refreshing,
  onRefresh,
  onStartInstantMeeting,
  onJoinMeeting,
  onOpenMeetingChat,
}: MeetingsScreenProps) {
  const [customTitle, setCustomTitle] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [startingInstant, setStartingInstant] = useState(false);

  const handleInstant = async () => {
    setStartingInstant(true);
    try {
      await onStartInstantMeeting(customTitle.trim() || undefined);
      setCustomTitle("");
    } finally {
      setStartingInstant(false);
    }
  };

  const handleJoin = async (id: string) => {
    setBusyId(id);
    try {
      await onJoinMeeting(id);
    } finally {
      setBusyId(null);
    }
  };

  const handleShare = async (meeting: MeetingSummary) => {
    const url = `${serverUrl.replace(/\/+$/, "")}/m/${meeting.inviteSlug}`;
    try {
      await Share.share({
        message: `Присоединяйтесь к встрече «${meeting.title}» в LSM.Comms: ${url}`,
        url,
      });
    } catch {
      // Ignore user cancel
    }
  };

  const upcomingEvents = calendarEvents.slice(0, 5);

  return (
    <View style={styles.container}>
      <View style={styles.topCard}>
        <TextInput
          testID="meetings-title-input"
          style={styles.input}
          placeholder="Название новой встречи (необязательно)"
          placeholderTextColor={COLORS.textDim}
          value={customTitle}
          onChangeText={setCustomTitle}
        />
        <Pressable
          testID="meetings-instant-btn"
          style={[styles.instantBtn, startingInstant && { opacity: 0.6 }]}
          disabled={startingInstant}
          onPress={() => void handleInstant()}
        >
          {startingInstant ? (
            <ActivityIndicator color="#fff" size="small" />
          ) : (
            <>
              <Ionicons name="videocam" size={18} color="#fff" />
              <Text style={styles.instantBtnText}>Встреча сейчас</Text>
            </>
          )}
        </Pressable>
      </View>

      <FlatList
        data={meetings}
        keyExtractor={(m) => m.id}
        refreshing={refreshing}
        onRefresh={onRefresh}
        contentContainerStyle={styles.listContent}
        ListHeaderComponent={
          upcomingEvents.length > 0 ? (
            <View style={styles.calSection}>
              <Text style={styles.sectionTitle}>Ближайшие события календаря</Text>
              {upcomingEvents.map((ev, index) => {
                const eventKey = getCalendarEventKey(ev, index);
                const eventTitle = getCalendarEventTitle(ev);
                const durationMinutes = getCalendarEventDurationMinutes(ev);
                const status = getCalendarEventStatus(ev);
                const meetingId = ev.meetingId ?? ev.meeting?.id ?? null;
                const statusLabel =
                  status === "ended"
                    ? " · Завершена"
                    : status === "cancelled"
                      ? " · Отменена"
                      : "";

                return (
                  <View key={eventKey} style={styles.calRow}>
                    <Ionicons name="calendar-outline" size={16} color={COLORS.primary} />
                    <View style={{ flex: 1 }}>
                      <Text style={styles.calTitle} numberOfLines={1}>
                        {eventTitle}
                      </Text>
                      <Text style={styles.calTime}>
                        {formatShortDateTime(ev.startAt)} · {durationMinutes} мин{statusLabel}
                      </Text>
                    </View>
                    {meetingId && status !== "ended" && status !== "cancelled" && (
                      <Pressable
                        style={styles.calJoinBtn}
                        onPress={() => void handleJoin(meetingId)}
                      >
                        <Text style={styles.calJoinText}>Войти</Text>
                      </Pressable>
                    )}
                  </View>
                );
              })}
            </View>
          ) : null
        }
        ListEmptyComponent={
          <View style={styles.emptyBox}>
            <Ionicons name="videocam-outline" size={38} color={COLORS.textDim} />
            <Text style={styles.emptyText}>Встреч пока нет. Нажмите «Встреча сейчас».</Text>
          </View>
        }
        renderItem={({ item }) => {
          const isEnded = item.status === "ended";
          const isBusy = busyId === item.id;
          return (
            <View style={styles.card}>
              <View style={styles.cardTop}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.cardTitle} numberOfLines={1}>
                    {item.title}
                  </Text>
                  <Text style={styles.cardSub}>
                    Код: {item.inviteSlug}
                    {item.scheduledAt ? ` · ${formatShortDateTime(item.scheduledAt)}` : ""}
                  </Text>
                </View>
                <View style={[styles.statusPill, isEnded && styles.statusPillEnded]}>
                  <Text style={[styles.statusText, isEnded && styles.statusTextEnded]}>
                    {isEnded ? "Завершена" : "Активна"}
                  </Text>
                </View>
              </View>

              <View style={styles.cardActions}>
                {!isEnded && (
                  <Pressable
                    testID={`meeting-join-${item.id}`}
                    style={[styles.joinBtn, isBusy && { opacity: 0.6 }]}
                    disabled={isBusy}
                    onPress={() => void handleJoin(item.id)}
                  >
                    <Ionicons name="videocam" size={15} color="#fff" />
                    <Text style={styles.joinBtnText}>
                      {isBusy ? "Вход..." : "Войти"}
                    </Text>
                  </Pressable>
                )}
                <Pressable
                  style={styles.secondaryBtn}
                  onPress={() => onOpenMeetingChat(item)}
                >
                  <Ionicons name="chatbubble-outline" size={15} color={COLORS.text} />
                  <Text style={styles.secondaryBtnText}>Чат</Text>
                </Pressable>
                <Pressable
                  style={styles.secondaryBtn}
                  onPress={() => void handleShare(item)}
                >
                  <Ionicons name="share-outline" size={15} color={COLORS.text} />
                  <Text style={styles.secondaryBtnText}>Ссылка</Text>
                </Pressable>
              </View>
            </View>
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bg },
  topCard: {
    padding: 12,
    backgroundColor: COLORS.surface,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.surfaceBorder,
    gap: 8,
  },
  input: {
    backgroundColor: COLORS.surfaceAlt,
    color: COLORS.text,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 13,
  },
  instantBtn: {
    backgroundColor: COLORS.primary,
    borderRadius: 10,
    paddingVertical: 11,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  instantBtnText: { color: "#fff", fontWeight: "700", fontSize: 14 },
  listContent: { padding: 12, gap: 10 },
  calSection: {
    backgroundColor: COLORS.surface,
    borderRadius: 14,
    padding: 12,
    marginBottom: 8,
    borderWidth: 1,
    borderColor: COLORS.surfaceBorder,
    gap: 8,
  },
  sectionTitle: { color: COLORS.textMuted, fontSize: 12, fontWeight: "600" },
  calRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  calTitle: { color: COLORS.text, fontSize: 13, fontWeight: "600" },
  calTime: { color: COLORS.textMuted, fontSize: 11 },
  calJoinBtn: {
    backgroundColor: COLORS.primary,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  calJoinText: { color: "#fff", fontSize: 11, fontWeight: "600" },
  card: {
    backgroundColor: COLORS.surface,
    borderRadius: 14,
    padding: 13,
    borderWidth: 1,
    borderColor: COLORS.surfaceBorder,
    gap: 10,
  },
  cardTop: { flexDirection: "row", alignItems: "center", gap: 8 },
  cardTitle: { color: COLORS.text, fontSize: 15, fontWeight: "700" },
  cardSub: { color: COLORS.textMuted, fontSize: 11, marginTop: 2 },
  statusPill: {
    backgroundColor: "rgba(16,185,129,0.16)",
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  statusPillEnded: { backgroundColor: "rgba(148,163,184,0.16)" },
  statusText: { color: "#6ee7b7", fontSize: 10, fontWeight: "600" },
  statusTextEnded: { color: COLORS.textMuted },
  cardActions: { flexDirection: "row", gap: 8 },
  joinBtn: {
    flex: 1,
    backgroundColor: COLORS.primary,
    borderRadius: 9,
    paddingVertical: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  joinBtnText: { color: "#fff", fontSize: 13, fontWeight: "600" },
  secondaryBtn: {
    backgroundColor: COLORS.surfaceAlt,
    borderRadius: 9,
    paddingHorizontal: 12,
    paddingVertical: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  secondaryBtnText: { color: COLORS.text, fontSize: 12, fontWeight: "500" },
  emptyBox: { alignItems: "center", paddingTop: 60, gap: 10 },
  emptyText: { color: COLORS.textMuted, fontSize: 13 },
});
