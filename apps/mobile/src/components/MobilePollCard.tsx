import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { COLORS } from "../theme";
import type { PollDTO } from "../types";

interface MobilePollCardProps {
  poll: PollDTO;
  voting?: boolean;
  onVote: (optionId: string, currentlyVoted: boolean) => void;
}

export function MobilePollCard({ poll, voting = false, onVote }: MobilePollCardProps) {
  const isClosed = Boolean(poll.closedAt);
  const totalVotes = Math.max(0, poll.totalVotes || 0);

  return (
    <View style={styles.card}>
      <View style={styles.headerRow}>
        <Ionicons name="stats-chart" size={14} color={COLORS.primary} />
        <Text style={styles.badgeText}>
          {poll.isAnonymous ? "Анонимный опрос" : "Публичный опрос"}
          {poll.allowMultiple ? " · Несколько" : ""}
          {isClosed ? " · Закрыт" : ""}
        </Text>
      </View>

      <Text style={styles.question}>{poll.question}</Text>

      <View style={styles.optionsList}>
        {poll.options.map((opt) => {
          const pct = totalVotes > 0 ? Math.round((opt.voteCount / totalVotes) * 100) : 0;
          return (
            <Pressable
              key={opt.id}
              disabled={isClosed || voting}
              style={[styles.optionBtn, opt.votedByMe && styles.optionBtnVoted]}
              onPress={() => onVote(opt.id, opt.votedByMe)}
            >
              <View
                style={[
                  styles.progressFill,
                  opt.votedByMe ? styles.progressFillVoted : styles.progressFillOther,
                  { width: `${Math.max(0, Math.min(100, pct))}%` },
                ]}
              />
              <View style={styles.optionInner}>
                <Ionicons
                  name={
                    opt.votedByMe
                      ? poll.allowMultiple
                        ? "checkbox"
                        : "checkmark-circle"
                      : poll.allowMultiple
                        ? "square-outline"
                        : "ellipse-outline"
                  }
                  size={16}
                  color={opt.votedByMe ? "#7dd3fc" : COLORS.textMuted}
                />
                <Text style={styles.optionText}>{opt.text}</Text>
                <Text style={styles.optionStats}>
                  {pct}% ({opt.voteCount})
                </Text>
              </View>
            </Pressable>
          );
        })}
      </View>

      <View style={styles.footerRow}>
        <Text style={styles.totalText}>Всего голосов: {totalVotes}</Text>
        {voting && <ActivityIndicator size="small" color={COLORS.primary} />}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    minWidth: 220,
    maxWidth: 300,
    gap: 8,
    marginBottom: 4,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  badgeText: {
    color: COLORS.textMuted,
    fontSize: 11,
    fontWeight: "600",
  },
  question: {
    color: COLORS.text,
    fontSize: 14.5,
    fontWeight: "700",
    lineHeight: 19,
  },
  optionsList: {
    gap: 6,
  },
  optionBtn: {
    position: "relative",
    overflow: "hidden",
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.12)",
    backgroundColor: "rgba(0,0,0,0.22)",
  },
  optionBtnVoted: {
    borderColor: "rgba(56,189,248,0.65)",
  },
  progressFill: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
  },
  progressFillVoted: {
    backgroundColor: "rgba(51,144,236,0.34)",
  },
  progressFillOther: {
    backgroundColor: "rgba(255,255,255,0.08)",
  },
  optionInner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 9,
  },
  optionText: {
    flex: 1,
    color: COLORS.text,
    fontSize: 13,
    fontWeight: "500",
  },
  optionStats: {
    color: COLORS.textMuted,
    fontSize: 11,
    fontWeight: "600",
  },
  footerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  totalText: {
    color: COLORS.textMuted,
    fontSize: 11,
  },
});
