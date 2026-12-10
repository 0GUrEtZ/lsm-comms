import { and, eq, gt, inArray, isNotNull, lt, or } from "drizzle-orm";
import {
  expandMeetingOccurrences,
  getZonedParts,
  normalizeTimezone,
  type AttendeeAvailabilityDTO,
  type AvailabilityBlockDTO,
  type AvailabilityBusyType,
  type CalendarAvailabilityQueryInput,
  type CalendarAvailabilityResponseDTO,
  type MeetingOccurrenceOverrideDTO,
  type SuggestedTimeSlotDTO,
  type WorkingHoursDTO,
} from "@lsm/shared";
import { db } from "../db/index.js";
import {
  callSessions,
  exchangeAccounts,
  exchangeExternalEvents,
  meetingOccurrenceOverrides,
  meetingParticipants,
  users,
} from "../db/schema.js";
import type { UserTokenPayload } from "./auth.js";
import { ewsGetUserAvailability, type EwsMailboxAvailability } from "./ews.js";
import { accountRowToEwsConfig } from "./exchange-sync.js";

const EWS_AVAILABILITY_CACHE_TTL_MS = 20_000;

interface CachedEwsAvailability {
  expiresAt: number;
  byEmail: Map<string, EwsMailboxAvailability>;
}

const ewsAvailabilityCache = new Map<string, CachedEwsAvailability>();

function pruneEwsCache(): void {
  const now = Date.now();
  for (const [k, v] of ewsAvailabilityCache.entries()) {
    if (v.expiresAt <= now) {
      ewsAvailabilityCache.delete(k);
    }
  }
}

const BUSY_SEVERITY: Record<AvailabilityBusyType, number> = {
  free: 0,
  working_elsewhere: 1,
  no_data: 2,
  tentative: 3,
  busy: 4,
  oof: 5,
};

function worseBusyType(a: AvailabilityBusyType, b: AvailabilityBusyType): AvailabilityBusyType {
  return BUSY_SEVERITY[b] > BUSY_SEVERITY[a] ? b : a;
}

function intervalsOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && aEnd > bStart;
}

function isNearDuplicateBlock(existing: AvailabilityBlockDTO[], startMs: number, endMs: number): boolean {
  return existing.some((b) => {
    const bStart = Date.parse(b.startAt);
    const bEnd = Date.parse(b.endAt);
    return Math.abs(bStart - startMs) <= 60_000 && Math.abs(bEnd - endMs) <= 60_000;
  });
}

function defaultWorkingHours(timezone: string): WorkingHoursDTO {
  return {
    daysOfWeek: [1, 2, 3, 4, 5],
    startMinutes: 9 * 60,
    endMinutes: 18 * 60,
    timezone,
  };
}

function evaluateAttendeeStatusForRange(
  attendee: {
    blocks: AvailabilityBlockDTO[];
    isExternalMailbox: boolean;
    ewsError: string | null;
    sourceFlags: { lsm: boolean; exchangeEws: boolean; exchangeCache: boolean };
  },
  rangeStartMs: number,
  rangeEndMs: number,
): AvailabilityBusyType {
  let worst: AvailabilityBusyType = "free";
  for (const block of attendee.blocks) {
    const bStart = Date.parse(block.startAt);
    const bEnd = Date.parse(block.endAt);
    if (!Number.isFinite(bStart) || !Number.isFinite(bEnd)) continue;
    if (intervalsOverlap(rangeStartMs, rangeEndMs, bStart, bEnd)) {
      worst = worseBusyType(worst, block.busyType);
    }
  }
  if (
    worst === "free" &&
    attendee.isExternalMailbox &&
    (!attendee.sourceFlags.exchangeEws || Boolean(attendee.ewsError))
  ) {
    return "no_data";
  }
  return worst;
}

function isWithinWorkingHours(
  slotStartMs: number,
  slotEndMs: number,
  workingHoursList: WorkingHoursDTO[],
  timezone: string,
): boolean {
  const startDate = new Date(slotStartMs);
  const endDate = new Date(slotEndMs - 1000); // inclusive end minute
  const sp = getZonedParts(startDate, timezone);
  const ep = getZonedParts(endDate, timezone);
  const startMin = sp.hour * 60 + sp.minute;
  const endMin = ep.hour * 60 + ep.minute + 1;

  // Must stay on the same calendar day in the target timezone
  if (sp.year !== ep.year || sp.month !== ep.month || sp.day !== ep.day) {
    return false;
  }

  const utcDow = new Date(Date.UTC(sp.year, sp.month - 1, sp.day)).getUTCDay();
  const isoWeekday = utcDow === 0 ? 7 : utcDow;

  for (const wh of workingHoursList) {
    if (!wh.daysOfWeek.includes(isoWeekday)) {
      return false;
    }
    if (startMin < wh.startMinutes || endMin > wh.endMinutes) {
      return false;
    }
  }
  return true;
}

function computeSuggestedSlots(params: {
  attendees: AttendeeAvailabilityDTO[];
  fromMs: number;
  toMs: number;
  durationMinutes: number;
  slotStepMinutes: number;
  timezone: string;
  proposedStartMs: number | null;
}): SuggestedTimeSlotDTO[] {
  const { attendees, fromMs, toMs, durationMinutes, slotStepMinutes, timezone, proposedStartMs } =
    params;
  if (attendees.length === 0) return [];

  const durationMs = durationMinutes * 60_000;
  const stepMs = slotStepMinutes * 60_000;
  const nowMs = Date.now();
  const workingHoursList = attendees.map((a) => a.workingHours);

  // Align start cursor to step boundary
  const alignedStartMs = Math.ceil(fromMs / stepMs) * stepMs;
  const candidates: SuggestedTimeSlotDTO[] = [];

  for (let startMs = alignedStartMs; startMs + durationMs <= toMs; startMs += stepMs) {
    const endMs = startMs + durationMs;
    const withinWh = isWithinWorkingHours(startMs, endMs, workingHoursList, timezone);
    const sp = getZonedParts(new Date(startMs), timezone);

    // Avoid suggesting middle-of-the-night slots (00:00..06:59 or >= 22:00) unless nothing else exists
    if (!withinWh && (sp.hour < 7 || sp.hour >= 22)) {
      continue;
    }

    const conflictAttendees: SuggestedTimeSlotDTO["conflictAttendees"] = [];
    let hardConflicts = 0;
    let softConflicts = 0;
    let noDataCount = 0;

    for (const att of attendees) {
      const status = evaluateAttendeeStatusForRange(att, startMs, endMs);
      if (status === "busy" || status === "oof") {
        hardConflicts += 1;
        conflictAttendees.push({ key: att.key, displayName: att.displayName, busyType: status });
      } else if (status === "tentative") {
        softConflicts += 1;
        conflictAttendees.push({ key: att.key, displayName: att.displayName, busyType: status });
      } else if (status === "no_data") {
        noDataCount += 1;
      }
    }

    const availableCount = attendees.length - hardConflicts - softConflicts;
    const allFree = hardConflicts === 0 && softConflicts === 0;

    let score = 0;
    if (allFree) score += 1000;
    score -= hardConflicts * 300;
    score -= softConflicts * 120;
    score -= noDataCount * 20;
    if (withinWh) score += 250;

    // Prefer slots in the future (with 5-min grace)
    if (startMs < nowMs - 5 * 60_000) {
      score -= 400;
    }

    // Prefer round hours slightly over :15/:30
    if (sp.minute === 0) score += 12;
    else if (sp.minute === 30) score += 6;

    // Slight proximity bonus to proposedStartMs (if user is looking around a specific time)
    if (proposedStartMs !== null) {
      const diffHours = Math.abs(startMs - proposedStartMs) / 3_600_000;
      score += Math.max(0, 40 - diffHours * 6);
    } else if (sp.hour >= 10 && sp.hour <= 16) {
      score += 15;
    }

    candidates.push({
      startAt: new Date(startMs).toISOString(),
      endAt: new Date(endMs).toISOString(),
      availableCount,
      totalCount: attendees.length,
      conflictAttendees,
      allFree,
      withinWorkingHours: withinWh,
      score: Math.round(score),
    });
  }

  // Sort by quality score descending, then chronologically ascending
  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return Date.parse(a.startAt) - Date.parse(b.startAt);
  });

  // Pick top 12, then order chronologically among all-free slots or keep best-first
  const top = candidates.slice(0, 12);
  top.sort((a, b) => {
    if (a.allFree !== b.allFree) return a.allFree ? -1 : 1;
    if (a.withinWorkingHours !== b.withinWorkingHours) return a.withinWorkingHours ? -1 : 1;
    if (a.conflictAttendees.length !== b.conflictAttendees.length) {
      return a.conflictAttendees.length - b.conflictAttendees.length;
    }
    return Date.parse(a.startAt) - Date.parse(b.startAt);
  });

  return top;
}

export async function getCalendarAvailability(
  viewer: UserTokenPayload,
  input: CalendarAvailabilityQueryInput,
): Promise<CalendarAvailabilityResponseDTO> {
  const fromDate = new Date(input.from);
  const toDate = new Date(input.to);
  const fromMs = fromDate.getTime();
  const toMs = toDate.getTime();

  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) {
    throw new Error("Некорректный диапазон дат для проверки занятости");
  }

  // Clamp span to max 7 days to protect EWS and DB performance
  const maxSpanMs = 7 * 86_400_000;
  const clampedToMs = Math.min(toMs, fromMs + maxSpanMs);
  const clampedToDate = new Date(clampedToMs);
  const timezone = normalizeTimezone(input.timezone);

  // 1. Resolve target internal users & external Exchange emails
  const requestedUserIds = new Set<string>();
  if (input.includeOrganizer) {
    requestedUserIds.add(viewer.sub);
  }
  for (const uid of input.userIds) {
    requestedUserIds.add(uid);
  }

  const normalizedExtraEmails = Array.from(
    new Set(input.emails.map((e) => e.trim().toLowerCase()).filter(Boolean)),
  );

  // Resolve users by IDs and by matching extra emails
  const [usersById, usersByEmail, exchangeAccountsByEmail] = await Promise.all([
    requestedUserIds.size > 0
      ? db
          .select({
            id: users.id,
            displayName: users.displayName,
            email: users.email,
            role: users.role,
          })
          .from(users)
          .where(
            and(
              inArray(users.id, Array.from(requestedUserIds)),
              inArray(users.role, ["admin", "employee"]),
            ),
          )
      : Promise.resolve([]),
    normalizedExtraEmails.length > 0
      ? db
          .select({
            id: users.id,
            displayName: users.displayName,
            email: users.email,
            role: users.role,
          })
          .from(users)
          .where(
            and(
              inArray(users.email, normalizedExtraEmails),
              inArray(users.role, ["admin", "employee"]),
            ),
          )
      : Promise.resolve([]),
    normalizedExtraEmails.length > 0
      ? db
          .select({
            userId: exchangeAccounts.userId,
            email: exchangeAccounts.email,
          })
          .from(exchangeAccounts)
          .where(inArray(exchangeAccounts.email, normalizedExtraEmails))
      : Promise.resolve([]),
  ]);

  // Also load any users discovered via exchangeAccountsByEmail
  const userMap = new Map<
    string,
    { id: string; displayName: string; email: string | null; role: string }
  >();
  for (const u of [...usersById, ...usersByEmail]) {
    userMap.set(u.id, u);
  }

  const missingExchangeUserIds = exchangeAccountsByEmail
    .map((a) => a.userId)
    .filter((id) => !userMap.has(id));
  if (missingExchangeUserIds.length > 0) {
    const extraUsers = await db
      .select({
        id: users.id,
        displayName: users.displayName,
        email: users.email,
        role: users.role,
      })
      .from(users)
      .where(
        and(
          inArray(users.id, missingExchangeUserIds),
          inArray(users.role, ["admin", "employee"]),
        ),
      );
    for (const u of extraUsers) {
      userMap.set(u.id, u);
    }
  }

  const allTargetUserIds = Array.from(userMap.keys());
  // Ensure organizer is always first if included
  allTargetUserIds.sort((a, b) => {
    if (a === viewer.sub) return -1;
    if (b === viewer.sub) return 1;
    const ua = userMap.get(a)?.displayName ?? "";
    const ub = userMap.get(b)?.displayName ?? "";
    return ua.localeCompare(ub, "ru");
  });

  // Load Exchange accounts for all target users (including viewer) so we know each user's Exchange email
  const lookupAccountUserIds = Array.from(new Set([viewer.sub, ...allTargetUserIds]));
  const exchangeAccountRows =
    lookupAccountUserIds.length > 0
      ? await db
          .select()
          .from(exchangeAccounts)
          .where(inArray(exchangeAccounts.userId, lookupAccountUserIds))
      : [];

  const exchangeAccountByUserId = new Map(exchangeAccountRows.map((a) => [a.userId, a]));
  const viewerExchangeAccount = exchangeAccountByUserId.get(viewer.sub) ?? null;
  const exchangeConnected = Boolean(
    viewerExchangeAccount && viewerExchangeAccount.status !== "disconnected",
  );

  // Build ordered attendee roster
  interface AttendeeWorkItem {
    key: string;
    userId: string | null;
    email: string | null;
    ewsLookupEmail: string | null;
    displayName: string;
    isOrganizer: boolean;
    isExternalMailbox: boolean;
    sourceFlags: { lsm: boolean; exchangeEws: boolean; exchangeCache: boolean };
    ewsError: string | null;
    workingHours: WorkingHoursDTO;
    blocks: AvailabilityBlockDTO[];
  }

  const roster: AttendeeWorkItem[] = [];
  const coveredEmails = new Set<string>();

  for (const uid of allTargetUserIds) {
    const u = userMap.get(uid);
    if (!u) continue;
    const acc = exchangeAccountByUserId.get(uid);
    const ewsEmail = (acc?.email || u.email || "").trim().toLowerCase() || null;
    const userEmailLower = u.email?.trim().toLowerCase() || null;
    if (ewsEmail) coveredEmails.add(ewsEmail);
    if (userEmailLower) coveredEmails.add(userEmailLower);

    roster.push({
      key: `user:${u.id}`,
      userId: u.id,
      email: ewsEmail || userEmailLower,
      ewsLookupEmail: ewsEmail,
      displayName: u.displayName,
      isOrganizer: u.id === viewer.sub,
      isExternalMailbox: false,
      sourceFlags: { lsm: true, exchangeEws: false, exchangeCache: false },
      ewsError: null,
      workingHours: defaultWorkingHours(timezone),
      blocks: [],
    });
  }

  for (const email of normalizedExtraEmails) {
    if (coveredEmails.has(email)) continue;
    coveredEmails.add(email);
    roster.push({
      key: `email:${email}`,
      userId: null,
      email,
      ewsLookupEmail: email,
      displayName: email,
      isOrganizer: false,
      isExternalMailbox: true,
      sourceFlags: { lsm: false, exchangeEws: false, exchangeCache: false },
      ewsError: exchangeConnected ? null : "Подключите Exchange / Outlook для проверки внешних ящиков",
      workingHours: defaultWorkingHours(timezone),
      blocks: [],
    });
  }

  const rosterByUserId = new Map(
    roster.filter((r) => r.userId).map((r) => [r.userId!, r]),
  );

  // 2. Source 1: LSM.Comms internal scheduled meetings + recurrences + overrides
  if (allTargetUserIds.length > 0) {
    const participantLinks = await db
      .select({
        callSessionId: meetingParticipants.callSessionId,
        userId: meetingParticipants.userId,
        role: meetingParticipants.role,
        rsvpStatus: meetingParticipants.rsvpStatus,
      })
      .from(meetingParticipants)
      .where(inArray(meetingParticipants.userId, allTargetUserIds));

    const meetingIdsFromParticipants = Array.from(
      new Set(participantLinks.map((p) => p.callSessionId)),
    );

    const meetingWhereClause =
      meetingIdsFromParticipants.length > 0
        ? and(
            eq(callSessions.kind, "meeting"),
            isNotNull(callSessions.scheduledAt),
            or(
              inArray(callSessions.createdById, allTargetUserIds),
              inArray(callSessions.id, meetingIdsFromParticipants),
            ),
          )
        : and(
            eq(callSessions.kind, "meeting"),
            isNotNull(callSessions.scheduledAt),
            inArray(callSessions.createdById, allTargetUserIds),
          );

    const meetingRows = await db.select().from(callSessions).where(meetingWhereClause);
    const meetingIds = meetingRows.map((m) => m.id);

    const [allMeetingOverrides, viewerParticipantRows] = await Promise.all([
      meetingIds.length > 0
        ? db
            .select()
            .from(meetingOccurrenceOverrides)
            .where(inArray(meetingOccurrenceOverrides.callSessionId, meetingIds))
        : Promise.resolve([]),
      meetingIds.length > 0
        ? db
            .select({ callSessionId: meetingParticipants.callSessionId })
            .from(meetingParticipants)
            .where(
              and(
                eq(meetingParticipants.userId, viewer.sub),
                inArray(meetingParticipants.callSessionId, meetingIds),
              ),
            )
        : Promise.resolve([]),
    ]);

    const viewerParticipatingMeetingIds = new Set(
      viewerParticipantRows.map((r) => r.callSessionId),
    );

    const overridesByMeeting = new Map<string, MeetingOccurrenceOverrideDTO[]>();
    for (const ov of allMeetingOverrides) {
      const list = overridesByMeeting.get(ov.callSessionId) ?? [];
      list.push({
        id: ov.id,
        callSessionId: ov.callSessionId,
        originalStartAt: ov.originalStartAt.toISOString(),
        occurrenceIndex: ov.occurrenceIndex,
        isCancelled: ov.isCancelled,
        overrideStartAt: ov.overrideStartAt ? ov.overrideStartAt.toISOString() : null,
        overrideDurationMinutes: ov.overrideDurationMinutes ?? null,
        overrideTitle: ov.overrideTitle ?? null,
        overrideDescription: ov.overrideDescription ?? null,
      });
      overridesByMeeting.set(ov.callSessionId, list);
    }

    // Map (meetingId -> userId -> { role, rsvpStatus })
    const partByMeeting = new Map<
      string,
      Map<string, { role: string; rsvpStatus: string }>
    >();
    for (const pl of participantLinks) {
      let map = partByMeeting.get(pl.callSessionId);
      if (!map) {
        map = new Map();
        partByMeeting.set(pl.callSessionId, map);
      }
      map.set(pl.userId, { role: pl.role, rsvpStatus: pl.rsvpStatus });
    }

    const excludeMeetingId = input.excludeMeetingId ?? null;
    const excludeOccurrenceMs = input.excludeOccurrenceStartAt
      ? Date.parse(input.excludeOccurrenceStartAt)
      : null;

    for (const meeting of meetingRows) {
      if (excludeMeetingId && meeting.id === excludeMeetingId && excludeOccurrenceMs === null) {
        continue;
      }

      const occurrences = expandMeetingOccurrences({
        meetingId: meeting.id,
        scheduledAt: meeting.scheduledAt ? meeting.scheduledAt.toISOString() : null,
        createdAt: meeting.createdAt.toISOString(),
        durationMinutes: meeting.durationMinutes,
        timezone: meeting.timezone,
        recurrence: meeting.recurrence ?? null,
        overrides: overridesByMeeting.get(meeting.id),
        rangeStart: fromDate,
        rangeEnd: clampedToDate,
        includeUnscheduled: false,
      });

      if (occurrences.length === 0) continue;

      const viewerCanSeeTitle =
        viewer.role === "admin" ||
        meeting.createdById === viewer.sub ||
        viewerParticipatingMeetingIds.has(meeting.id);

      const pMap = partByMeeting.get(meeting.id);

      for (const occ of occurrences) {
        if (
          excludeMeetingId &&
          meeting.id === excludeMeetingId &&
          excludeOccurrenceMs !== null &&
          Math.abs(Date.parse(occ.originalStartAt) - excludeOccurrenceMs) <= 60_000
        ) {
          continue;
        }

        const occStartMs = Date.parse(occ.startAt);
        const occEndMs = Date.parse(occ.endAt);
        if (!intervalsOverlap(fromMs, clampedToMs, occStartMs, occEndMs)) continue;

        const effectiveTitle = occ.overrideTitle ?? meeting.title;

        // Assign block to every target user participating in this meeting
        const involvedUsers = new Set<string>();
        if (meeting.createdById && rosterByUserId.has(meeting.createdById)) {
          involvedUsers.add(meeting.createdById);
        }
        if (pMap) {
          for (const uid of pMap.keys()) {
            if (rosterByUserId.has(uid)) involvedUsers.add(uid);
          }
        }

        for (const uid of involvedUsers) {
          const item = rosterByUserId.get(uid);
          if (!item) continue;
          const pInfo = pMap?.get(uid);
          if (pInfo?.rsvpStatus === "declined") continue;

          const isOwner = meeting.createdById === uid || pInfo?.role === "organizer";
          const busyType: AvailabilityBusyType =
            isOwner || pInfo?.rsvpStatus === "accepted" ? "busy" : "tentative";

          item.blocks.push({
            startAt: occ.startAt,
            endAt: occ.endAt,
            busyType,
            source: "lsm",
            subject: viewerCanSeeTitle ? effectiveTitle : null,
            location: "LSM.Comms ВКС",
            isPrivate: !viewerCanSeeTitle,
            meetingId: meeting.id,
          });
        }
      }
    }
  }

  // 3. Source 2: Live Exchange EWS GetUserAvailability (if viewer connected Exchange)
  let ewsUsed = false;
  let ewsWarning: string | null = null;
  const ewsResultByEmail = new Map<string, EwsMailboxAvailability>();

  if (exchangeConnected && viewerExchangeAccount) {
    const ewsEmails = Array.from(
      new Set(roster.map((r) => r.ewsLookupEmail).filter((e): e is string => Boolean(e))),
    );

    if (ewsEmails.length > 0) {
      const cacheKey = `${viewer.sub}|${fromDate.toISOString()}|${clampedToDate.toISOString()}|${input.slotStepMinutes}|${ewsEmails.join(",")}`;
      pruneEwsCache();
      const cached = !input.forceRefresh ? ewsAvailabilityCache.get(cacheKey) : undefined;

      if (cached && cached.expiresAt > Date.now()) {
        ewsUsed = true;
        for (const [email, res] of cached.byEmail.entries()) {
          ewsResultByEmail.set(email, res);
        }
      } else {
        try {
          const config = accountRowToEwsConfig(viewerExchangeAccount);
          const ewsResults = await ewsGetUserAvailability(
            config,
            ewsEmails,
            fromDate.toISOString(),
            clampedToDate.toISOString(),
            {
              mergedIntervalMinutes: input.slotStepMinutes,
              fallbackTimezone: timezone,
            },
          );
          ewsUsed = true;
          const freshMap = new Map<string, EwsMailboxAvailability>();
          for (const res of ewsResults) {
            ewsResultByEmail.set(res.email.toLowerCase(), res);
            freshMap.set(res.email.toLowerCase(), res);
          }
          ewsAvailabilityCache.set(cacheKey, {
            expiresAt: Date.now() + EWS_AVAILABILITY_CACHE_TTL_MS,
            byEmail: freshMap,
          });
        } catch (err) {
          ewsWarning =
            err instanceof Error
              ? err.message
              : "Не удалось получить данные Free/Busy из Exchange EWS";
        }
      }
    }
  }

  for (const item of roster) {
    if (!item.ewsLookupEmail) continue;
    const ewsRes = ewsResultByEmail.get(item.ewsLookupEmail);
    if (!ewsRes) continue;

    item.sourceFlags.exchangeEws = true;
    if (!ewsRes.ok) {
      item.ewsError = ewsRes.error;
      continue;
    }
    item.ewsError = null;
    if (ewsRes.workingHours) {
      item.workingHours = ewsRes.workingHours;
    }

    for (const ev of ewsRes.events) {
      const sMs = Date.parse(ev.startAt);
      const eMs = Date.parse(ev.endAt);
      if (!intervalsOverlap(fromMs, clampedToMs, sMs, eMs)) continue;
      // Avoid duplicating LSM meetings already pushed to Exchange
      if (isNearDuplicateBlock(item.blocks, sMs, eMs)) continue;

      item.blocks.push({
        startAt: ev.startAt,
        endAt: ev.endAt,
        busyType: ev.busyType,
        source: "exchange_ews",
        subject: ev.isPrivate ? null : ev.subject,
        location: ev.isPrivate ? null : ev.location,
        isPrivate: ev.isPrivate,
        meetingId: null,
      });
    }
  }

  // 4. Source 3: Cached Exchange external events fallback for LSM users without live EWS data
  const usersNeedingCacheFallback = roster
    .filter((r) => r.userId && (!r.sourceFlags.exchangeEws || Boolean(r.ewsError)))
    .map((r) => r.userId!);

  if (usersNeedingCacheFallback.length > 0) {
    const extRows = await db
      .select()
      .from(exchangeExternalEvents)
      .where(
        and(
          inArray(exchangeExternalEvents.userId, usersNeedingCacheFallback),
          eq(exchangeExternalEvents.isCancelled, false),
          lt(exchangeExternalEvents.startAt, clampedToDate),
          gt(exchangeExternalEvents.endAt, fromDate),
        ),
      );

    for (const ev of extRows) {
      const item = rosterByUserId.get(ev.userId);
      if (!item) continue;
      item.sourceFlags.exchangeCache = true;
      const sMs = ev.startAt.getTime();
      const eMs = ev.endAt.getTime();
      if (isNearDuplicateBlock(item.blocks, sMs, eMs)) continue;

      const canSeeTitle = viewer.role === "admin" || ev.userId === viewer.sub;
      const busyType: AvailabilityBusyType =
        ev.myResponseType?.toLowerCase() === "tentative" ? "tentative" : "busy";

      item.blocks.push({
        startAt: ev.startAt.toISOString(),
        endAt: ev.endAt.toISOString(),
        busyType,
        source: "exchange_cache",
        subject: canSeeTitle ? ev.subject : null,
        location: canSeeTitle ? ev.location : null,
        isPrivate: !canSeeTitle,
        meetingId: null,
      });
    }
  }

  // Sort blocks chronologically for each attendee
  for (const item of roster) {
    item.blocks.sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
  }

  // 5. Evaluate proposed time slot conflicts
  const proposedStartMs = input.proposedStartAt ? Date.parse(input.proposedStartAt) : null;
  const proposedEndMs =
    proposedStartMs !== null && Number.isFinite(proposedStartMs)
      ? proposedStartMs + input.durationMinutes * 60_000
      : null;

  const attendees: AttendeeAvailabilityDTO[] = roster.map((item) => {
    const selectedSlotStatus: AvailabilityBusyType =
      proposedStartMs !== null && proposedEndMs !== null
        ? evaluateAttendeeStatusForRange(item, proposedStartMs, proposedEndMs)
        : "free";

    return {
      key: item.key,
      userId: item.userId,
      email: item.email,
      displayName: item.displayName,
      isOrganizer: item.isOrganizer,
      isExternalMailbox: item.isExternalMailbox,
      sourceFlags: item.sourceFlags,
      ewsError: item.ewsError,
      workingHours: item.workingHours,
      blocks: item.blocks,
      selectedSlotStatus,
    };
  });

  let proposedSummary: CalendarAvailabilityResponseDTO["proposedSummary"] = null;
  if (proposedStartMs !== null && proposedEndMs !== null) {
    let freeCount = 0;
    let conflictCount = 0;
    let tentativeCount = 0;
    let noDataCount = 0;

    for (const att of attendees) {
      if (att.selectedSlotStatus === "busy" || att.selectedSlotStatus === "oof") {
        conflictCount += 1;
      } else if (att.selectedSlotStatus === "tentative") {
        tentativeCount += 1;
      } else if (att.selectedSlotStatus === "no_data") {
        noDataCount += 1;
      } else {
        freeCount += 1;
      }
    }

    proposedSummary = {
      startAt: new Date(proposedStartMs).toISOString(),
      endAt: new Date(proposedEndMs).toISOString(),
      allFree: conflictCount === 0 && tentativeCount === 0,
      freeCount,
      conflictCount,
      tentativeCount,
      noDataCount,
      totalCount: attendees.length,
    };
  }

  // 6. Compute suggested free time slots
  const suggestedSlots = computeSuggestedSlots({
    attendees,
    fromMs,
    toMs: clampedToMs,
    durationMinutes: input.durationMinutes,
    slotStepMinutes: input.slotStepMinutes,
    timezone,
    proposedStartMs: proposedStartMs !== null && Number.isFinite(proposedStartMs) ? proposedStartMs : null,
  });

  return {
    from: fromDate.toISOString(),
    to: clampedToDate.toISOString(),
    timezone,
    exchangeConnected,
    ewsUsed,
    ewsWarning,
    fetchedAt: new Date().toISOString(),
    attendees,
    suggestedSlots,
    proposedSummary,
  };
}
