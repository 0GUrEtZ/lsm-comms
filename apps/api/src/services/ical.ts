import type {
  MeetingOccurrenceOverrideDTO,
  MeetingRecurrenceRule,
  MeetingRsvpStatus,
} from "@lsm/shared";

export interface IcsMeetingParticipant {
  displayName: string;
  email: string | null;
  role: "organizer" | "participant";
  rsvpStatus: MeetingRsvpStatus;
}

export interface IcsMeetingInput {
  id: string;
  title: string;
  description: string | null;
  inviteSlug: string;
  scheduledAt: Date | string | null;
  createdAt: Date | string;
  durationMinutes: number;
  recurrence: MeetingRecurrenceRule | null;
  overrides?: MeetingOccurrenceOverrideDTO[];
  participants: IcsMeetingParticipant[];
  externalAttendeeEmails?: string[];
}

const ICS_WEEKDAYS: Record<number, string> = {
  1: "MO",
  2: "TU",
  3: "WE",
  4: "TH",
  5: "FR",
  6: "SA",
  7: "SU",
};

function formatIcsUtc(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  const ss = String(date.getUTCSeconds()).padStart(2, "0");
  return `${y}${m}${d}T${hh}${mm}${ss}Z`;
}

function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\r\n/g, "\\n")
    .replace(/\r/g, "\\n")
    .replace(/\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

function escapeIcsParam(value: string): string {
  return value.replace(/["\r\n]/g, "").replace(/[;:]/g, " ").trim();
}

function foldIcsLine(line: string): string {
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length <= 75) return line;
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  let limit = 75;
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (currentBytes + chBytes > limit && current.length > 0) {
      chunks.push(current);
      current = ` ${ch}`;
      currentBytes = 1 + chBytes;
      limit = 75;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks.join("\r\n");
}

export function buildRruleString(rule: MeetingRecurrenceRule | null | undefined): string | null {
  if (!rule || rule.frequency === "none") return null;
  const parts: string[] = [];
  const interval = Math.max(1, Math.min(52, rule.interval || 1));

  switch (rule.frequency) {
    case "daily":
      parts.push("FREQ=DAILY");
      if (interval > 1) parts.push(`INTERVAL=${interval}`);
      break;
    case "weekdays":
      parts.push("FREQ=WEEKLY");
      parts.push("BYDAY=MO,TU,WE,TH,FR");
      break;
    case "weekly": {
      parts.push("FREQ=WEEKLY");
      if (interval > 1) parts.push(`INTERVAL=${interval}`);
      if (rule.byWeekday && rule.byWeekday.length > 0) {
        const days = Array.from(new Set(rule.byWeekday))
          .sort((a, b) => a - b)
          .map((d) => ICS_WEEKDAYS[d])
          .filter(Boolean);
        if (days.length > 0) {
          parts.push(`BYDAY=${days.join(",")}`);
        }
      }
      break;
    }
    case "monthly":
      parts.push("FREQ=MONTHLY");
      if (interval > 1) parts.push(`INTERVAL=${interval}`);
      break;
  }

  if (rule.endType === "count" && rule.count) {
    parts.push(`COUNT=${Math.max(1, Math.min(365, rule.count))}`);
  } else if (rule.endType === "until" && rule.until) {
    const untilDate = new Date(rule.until);
    if (Number.isFinite(untilDate.getTime())) {
      parts.push(`UNTIL=${formatIcsUtc(untilDate)}`);
    }
  }

  return parts.join(";");
}

function mapRsvpToPartstat(status: MeetingRsvpStatus): string {
  switch (status) {
    case "accepted":
      return "ACCEPTED";
    case "declined":
      return "DECLINED";
    case "tentative":
      return "TENTATIVE";
    default:
      return "NEEDS-ACTION";
  }
}

function buildVEventLines(meeting: IcsMeetingInput, webBaseUrl: string): string[] {
  const start = new Date(meeting.scheduledAt ?? meeting.createdAt);
  const durationMs = Math.max(5, meeting.durationMinutes || 60) * 60_000;
  const end = new Date(start.getTime() + durationMs);
  const joinUrl = `${webBaseUrl.replace(/\/$/, "")}/m/${meeting.inviteSlug}`;

  const descParts: string[] = [];
  if (meeting.description?.trim()) {
    descParts.push(meeting.description.trim());
  }
  descParts.push(`Ссылка для подключения в LSM.Comms: ${joinUrl}`);
  descParts.push(`Код комнаты: ${meeting.inviteSlug}`);

  const lines: string[] = [
    "BEGIN:VEVENT",
    `UID:lsm-meeting-${meeting.id}@lsm.comms`,
    `DTSTAMP:${formatIcsUtc(new Date())}`,
    `DTSTART:${formatIcsUtc(start)}`,
    `DTEND:${formatIcsUtc(end)}`,
    `SUMMARY:${escapeIcsText(meeting.title)}`,
    `DESCRIPTION:${escapeIcsText(descParts.join("\n\n"))}`,
    `LOCATION:${escapeIcsText(joinUrl)}`,
    `URL:${joinUrl}`,
    "STATUS:CONFIRMED",
  ];

  const rrule = meeting.scheduledAt ? buildRruleString(meeting.recurrence) : null;
  if (rrule) {
    lines.push(`RRULE:${rrule}`);
  }

  const overrides = meeting.overrides ?? [];
  const cancelledOverrides = overrides.filter((ov) => ov.isCancelled);
  for (const ov of cancelledOverrides) {
    const orig = new Date(ov.originalStartAt);
    if (Number.isFinite(orig.getTime())) {
      lines.push(`EXDATE:${formatIcsUtc(orig)}`);
    }
  }

  const organizer = meeting.participants.find((p) => p.role === "organizer" && p.email);
  if (organizer?.email) {
    lines.push(`ORGANIZER;CN="${escapeIcsParam(organizer.displayName)}":mailto:${organizer.email}`);
  }

  const seenAttendeeEmails = new Set<string>();
  if (organizer?.email) {
    seenAttendeeEmails.add(organizer.email.toLowerCase());
  }

  for (const p of meeting.participants) {
    if (!p.email || p.role === "organizer") continue;
    const lower = p.email.toLowerCase();
    if (seenAttendeeEmails.has(lower)) continue;
    seenAttendeeEmails.add(lower);
    lines.push(
      `ATTENDEE;CN="${escapeIcsParam(p.displayName)}";ROLE=REQ-PARTICIPANT;PARTSTAT=${mapRsvpToPartstat(p.rsvpStatus)}:mailto:${p.email}`,
    );
  }
  for (const extEmail of meeting.externalAttendeeEmails ?? []) {
    const clean = extEmail.trim().toLowerCase();
    if (!clean || seenAttendeeEmails.has(clean)) continue;
    seenAttendeeEmails.add(clean);
    lines.push(
      `ATTENDEE;CN="${escapeIcsParam(clean)}";ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION:mailto:${clean}`,
    );
  }

  lines.push("END:VEVENT");

  // RFC 5545 RECURRENCE-ID VEVENTs for moved/modified single occurrences
  for (const ov of overrides) {
    if (ov.isCancelled) continue;
    const orig = new Date(ov.originalStartAt);
    if (!Number.isFinite(orig.getTime())) continue;
    const effStart = ov.overrideStartAt ? new Date(ov.overrideStartAt) : orig;
    const effDurMs = Math.max(5, ov.overrideDurationMinutes ?? meeting.durationMinutes ?? 60) * 60_000;
    const effEnd = new Date(effStart.getTime() + effDurMs);
    const effTitle = ov.overrideTitle?.trim() || meeting.title;
    const effDescParts: string[] = [];
    const effDesc = ov.overrideDescription !== null ? ov.overrideDescription : meeting.description;
    if (effDesc?.trim()) effDescParts.push(effDesc.trim());
    effDescParts.push(`Ссылка для подключения в LSM.Comms: ${joinUrl}`);
    effDescParts.push(`Код комнаты: ${meeting.inviteSlug}`);

    lines.push(
      "BEGIN:VEVENT",
      `UID:lsm-meeting-${meeting.id}@lsm.comms`,
      `RECURRENCE-ID:${formatIcsUtc(orig)}`,
      `DTSTAMP:${formatIcsUtc(new Date())}`,
      `DTSTART:${formatIcsUtc(effStart)}`,
      `DTEND:${formatIcsUtc(effEnd)}`,
      `SUMMARY:${escapeIcsText(effTitle)}`,
      `DESCRIPTION:${escapeIcsText(effDescParts.join("\n\n"))}`,
      `LOCATION:${escapeIcsText(joinUrl)}`,
      `URL:${joinUrl}`,
      "STATUS:CONFIRMED",
    );
    if (organizer?.email) {
      lines.push(`ORGANIZER;CN="${escapeIcsParam(organizer.displayName)}":mailto:${organizer.email}`);
    }
    const seenOverrideEmails = new Set<string>();
    if (organizer?.email) {
      seenOverrideEmails.add(organizer.email.toLowerCase());
    }
    for (const p of meeting.participants) {
      if (!p.email || p.role === "organizer") continue;
      const lower = p.email.toLowerCase();
      if (seenOverrideEmails.has(lower)) continue;
      seenOverrideEmails.add(lower);
      lines.push(
        `ATTENDEE;CN="${escapeIcsParam(p.displayName)}";ROLE=REQ-PARTICIPANT;PARTSTAT=${mapRsvpToPartstat(p.rsvpStatus)}:mailto:${p.email}`,
      );
    }
    for (const extEmail of meeting.externalAttendeeEmails ?? []) {
      const clean = extEmail.trim().toLowerCase();
      if (!clean || seenOverrideEmails.has(clean)) continue;
      seenOverrideEmails.add(clean);
      lines.push(
        `ATTENDEE;CN="${escapeIcsParam(clean)}";ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION:mailto:${clean}`,
      );
    }
    lines.push("END:VEVENT");
  }

  return lines;
}

export function generateMeetingIcs(
  meeting: IcsMeetingInput,
  webBaseUrl: string,
  method: "PUBLISH" | "REQUEST" | "CANCEL" = "PUBLISH",
): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//LSM.Comms//Calendar//RU",
    "CALSCALE:GREGORIAN",
    `METHOD:${method}`,
    ...buildVEventLines(meeting, webBaseUrl),
    "END:VCALENDAR",
  ];
  return `${lines.map(foldIcsLine).join("\r\n")}\r\n`;
}

export function generateCalendarFeedIcs(
  meetings: IcsMeetingInput[],
  webBaseUrl: string,
  calendarName = "LSM.Comms — Встречи",
): string {
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//LSM.Comms//Calendar//RU",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeIcsText(calendarName)}`,
    "REFRESH-INTERVAL;VALUE=DURATION:PT15M",
    "X-PUBLISHED-TTL:PT15M",
  ];

  for (const m of meetings) {
    lines.push(...buildVEventLines(m, webBaseUrl));
  }

  lines.push("END:VCALENDAR");
  return `${lines.map(foldIcsLine).join("\r\n")}\r\n`;
}
