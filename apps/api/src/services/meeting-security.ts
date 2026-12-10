import { and, eq } from "drizzle-orm";
import type { SpeakerPrivilegeTier } from "@lsm/shared";
import { db } from "../db/index.js";
import { meetingParticipants, users } from "../db/schema.js";
import type { AnyAuthToken } from "./auth.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function extractUserIdFromIdentity(identity?: string | null): string | null {
  if (!identity) return null;
  if (identity.startsWith("user:")) {
    const raw = identity.slice(5).trim();
    return UUID_REGEX.test(raw) ? raw : null;
  }
  return UUID_REGEX.test(identity) ? identity : null;
}

/**
 * Authoritatively computes the speaker's privilege tier for a meeting from verified JWT + DB.
 */
export async function resolveSpeakerTierForMeeting(
  auth: AnyAuthToken,
  meeting: { id: string; createdById: string | null },
): Promise<SpeakerPrivilegeTier> {
  if (auth.kind === "guest") return "external";
  if (auth.kind === "connector") return "internal";
  if (auth.role === "guest") return "external";
  if (auth.role === "admin") return "organizer";
  if (meeting.createdById && meeting.createdById === auth.sub) return "organizer";

  const [participant] = await db
    .select({ role: meetingParticipants.role })
    .from(meetingParticipants)
    .where(
      and(
        eq(meetingParticipants.callSessionId, meeting.id),
        eq(meetingParticipants.userId, auth.sub),
      ),
    )
    .limit(1);

  if (participant?.role === "organizer") {
    return "organizer";
  }

  return "internal";
}

export interface VerifiedMeetingActor {
  tier: SpeakerPrivilegeTier;
  userId: string | null;
  identity: string | null;
  displayName: string;
}

/**
 * Verifies the requester's privilege tier directly against PostgreSQL (never trusting client/LLM tier claims).
 * Fails closed to "external" if identity/user cannot be verified as an unblocked internal user.
 */
export async function verifyRequesterTierFromDb(
  meeting: { id: string; createdById: string | null },
  input: {
    requesterUserId?: string | null;
    requesterIdentity?: string | null;
    requesterName?: string | null;
    requesterTier?: SpeakerPrivilegeTier;
  },
): Promise<VerifiedMeetingActor> {
  const fallbackName = input.requesterName?.trim() || "Участник";

  if (input.requesterIdentity?.startsWith("guest:")) {
    return {
      tier: "external",
      userId: null,
      identity: input.requesterIdentity,
      displayName: fallbackName,
    };
  }

  const candidateUserId =
    (input.requesterUserId && UUID_REGEX.test(input.requesterUserId)
      ? input.requesterUserId
      : null) ?? extractUserIdFromIdentity(input.requesterIdentity);

  if (!candidateUserId) {
    return {
      tier: "external",
      userId: null,
      identity: input.requesterIdentity ?? null,
      displayName: fallbackName,
    };
  }

  const [userRow] = await db
    .select({
      id: users.id,
      role: users.role,
      displayName: users.displayName,
      isBlocked: users.isBlocked,
    })
    .from(users)
    .where(eq(users.id, candidateUserId))
    .limit(1);

  if (!userRow || userRow.isBlocked || userRow.role === "guest") {
    return {
      tier: "external",
      userId: null,
      identity: input.requesterIdentity ?? null,
      displayName: userRow?.displayName ?? fallbackName,
    };
  }

  const identity = input.requesterIdentity || `user:${userRow.id}`;
  const displayName = userRow.displayName || fallbackName;

  if (userRow.role === "admin" || meeting.createdById === userRow.id) {
    return {
      tier: "organizer",
      userId: userRow.id,
      identity,
      displayName,
    };
  }

  if (!meeting.id || !UUID_REGEX.test(meeting.id)) {
    return {
      tier: "internal",
      userId: userRow.id,
      identity,
      displayName,
    };
  }

  const [participant] = await db
    .select({ role: meetingParticipants.role })
    .from(meetingParticipants)
    .where(
      and(
        eq(meetingParticipants.callSessionId, meeting.id),
        eq(meetingParticipants.userId, userRow.id),
      ),
    )
    .limit(1);

  const tier: SpeakerPrivilegeTier =
    participant?.role === "organizer" ? "organizer" : "internal";

  return {
    tier,
    userId: userRow.id,
    identity,
    displayName,
  };
}

/**
 * Checks whether targetIdentity belongs to a meeting organizer, admin, or AI agent
 * (cannot be muted/kicked/restricted by non-organizer internal employees).
 */
export async function isProtectedMeetingTarget(
  meeting: { id: string; createdById: string | null },
  targetIdentity: string,
): Promise<{ isProtected: boolean; isAgent: boolean }> {
  if (targetIdentity.startsWith("agent:")) {
    return { isProtected: true, isAgent: true };
  }

  const targetUserId = extractUserIdFromIdentity(targetIdentity);
  if (!targetUserId) {
    return { isProtected: false, isAgent: false };
  }

  if (meeting.createdById === targetUserId) {
    return { isProtected: true, isAgent: false };
  }

  const [[userRow], [participantRow]] = await Promise.all([
    db
      .select({ role: users.role })
      .from(users)
      .where(eq(users.id, targetUserId))
      .limit(1),
    db
      .select({ role: meetingParticipants.role })
      .from(meetingParticipants)
      .where(
        and(
          eq(meetingParticipants.callSessionId, meeting.id),
          eq(meetingParticipants.userId, targetUserId),
        ),
      )
      .limit(1),
  ]);

  const isProtected =
    userRow?.role === "admin" || participantRow?.role === "organizer";
  return { isProtected, isAgent: false };
}

/**
 * Returns LiveKit identities of organizer/admin users for mute-all protection.
 */
export async function getOrganizerIdentitiesForMeeting(
  meeting: { id: string; createdById: string | null },
  participantIdentities: string[],
): Promise<string[]> {
  const protectedIds = new Set<string>();
  if (meeting.createdById) {
    protectedIds.add(`user:${meeting.createdById}`);
  }

  const [orgRows, adminRows] = await Promise.all([
    db
      .select({ userId: meetingParticipants.userId })
      .from(meetingParticipants)
      .where(
        and(
          eq(meetingParticipants.callSessionId, meeting.id),
          eq(meetingParticipants.role, "organizer"),
        ),
      ),
    db.select({ id: users.id }).from(users).where(eq(users.role, "admin")),
  ]);

  for (const r of orgRows) protectedIds.add(`user:${r.userId}`);
  for (const a of adminRows) protectedIds.add(`user:${a.id}`);

  return participantIdentities.filter((id) => protectedIds.has(id));
}
