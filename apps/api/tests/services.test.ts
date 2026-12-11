import assert from "node:assert/strict";
import dns from "node:dns/promises";
import http from "node:http";
import test, { after, mock } from "node:test";
import { db, pool } from "../src/db/index.js";
import {
  callSessions,
  exchangeAccounts,
  exchangeExternalEvents,
  meetingOccurrenceOverrides,
  meetingParticipants,
  users,
} from "../src/db/schema.js";
import { getCalendarAvailability } from "../src/services/availability.js";
import { encryptExchangePassword } from "../src/services/exchange-sync.js";
import {
  buildRruleString,
  generateCalendarFeedIcs,
  generateMeetingIcs,
} from "../src/services/ical.js";
import {
  extractUserIdFromIdentity,
  getOrganizerIdentitiesForMeeting,
  isProtectedMeetingTarget,
  resolveSpeakerTierForMeeting,
  verifyRequesterTierFromDb,
} from "../src/services/meeting-security.js";
import { validateOutboundUrl } from "../src/services/url-guard.js";

after(async () => {
  await pool.end().catch(() => {});
});

/**
 * Creates a lightweight Drizzle-compatible select query mock keyed by table object.
 */
function installDbSelectMock(
  resolver: (table: unknown, fields: Record<string, unknown> | undefined) => unknown[],
) {
  return mock.method(db, "select", (fields?: Record<string, unknown>) => ({
    from(table: unknown) {
      let rows = resolver(table, fields);
      const chain: Record<string, unknown> = {
        where() {
          return chain;
        },
        limit(n: number) {
          rows = rows.slice(0, n);
          return chain;
        },
        orderBy() {
          return chain;
        },
        then(onFulfilled: (val: unknown[]) => unknown, onRejected?: (err: unknown) => unknown) {
          return Promise.resolve(rows).then(onFulfilled, onRejected);
        },
      };
      return chain;
    },
  }) as unknown as typeof db.select);
}

test("url-guard: rejects SSRF targets, private IPs, non-http schemes and accepts valid public HTTPS URLs", async (t) => {
  const rejectedPublicUrls = [
    "http://127.0.0.1:4000/hook",
    "https://127.0.0.1/hook",
    "https://localhost/hook",
    "https://api.localhost/hook",
    "https://printer.local/hook",
    "https://169.254.169.254/latest/meta-data/",
    "http://169.254.169.254/latest/meta-data/",
    "https://10.0.0.1/internal",
    "https://192.168.1.1/admin",
    "https://172.16.0.5/api",
    "https://100.64.1.2/cgnat",
    "https://[::1]/loopback",
    "https://[::ffff:127.0.0.1]/mapped",
    "https://[::ffff:169.254.169.254]/mapped-meta",
    "https://metadata.google.internal/computeMetadata/v1/",
    "file:///etc/passwd",
    "ftp://files.example.com/archive.zip",
    "javascript:alert(1)",
    "http://93.184.216.34/no-tls",
    "not-a-url",
  ];

  for (const rawUrl of rejectedPublicUrls) {
    const res = await validateOutboundUrl(rawUrl, {
      requireHttps: true,
      allowPrivateNetwork: false,
    });
    assert.equal(res.ok, false, `Expected rejection for ${rawUrl}`);
  }

  // Private network webhook mode allows RFC1918/loopback HTTP, but STILL blocks cloud metadata / link-local
  assert.equal(
    (
      await validateOutboundUrl("http://10.0.0.1:8080/webhook", {
        requireHttps: false,
        allowPrivateNetwork: true,
      })
    ).ok,
    true,
  );
  assert.equal(
    (
      await validateOutboundUrl("http://127.0.0.1:4150/webhook", {
        requireHttps: false,
        allowPrivateNetwork: true,
      })
    ).ok,
    true,
  );
  assert.equal(
    (
      await validateOutboundUrl("http://169.254.169.254/latest/meta-data", {
        requireHttps: false,
        allowPrivateNetwork: true,
      })
    ).ok,
    false,
  );

  // Mock DNS lookup without hitting the real network
  const lookupMock = mock.method(
    dns,
    "lookup",
    async (hostname: string) => {
      if (hostname === "push.example.com") {
        return [{ address: "93.184.216.34", family: 4 }];
      }
      if (hostname === "rebind-v4.example.com") {
        return [{ address: "10.0.0.1", family: 4 }];
      }
      if (hostname === "rebind-v6.example.com") {
        return [{ address: "::1", family: 6 }];
      }
      throw new Error("ENOTFOUND");
    },
  );
  t.after(() => lookupMock.mock.restore());

  const valid = await validateOutboundUrl("https://push.example.com/v1/send?token=abc", {
    requireHttps: true,
    allowPrivateNetwork: false,
  });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.url.hostname, "push.example.com");
  }

  assert.equal(
    (
      await validateOutboundUrl("https://rebind-v4.example.com/hook", {
        requireHttps: true,
        allowPrivateNetwork: false,
      })
    ).ok,
    false,
  );
  assert.equal(
    (
      await validateOutboundUrl("https://rebind-v6.example.com/hook", {
        requireHttps: true,
        allowPrivateNetwork: false,
      })
    ).ok,
    false,
  );
  assert.equal(
    (
      await validateOutboundUrl("https://missing-dns.example.com/hook", {
        requireHttps: true,
        allowPrivateNetwork: false,
      })
    ).ok,
    false,
  );
});

test("meeting-security: 3-tier organizer/internal/external checks & protected target guards", async (t) => {
  const creatorId = "11111111-1111-4111-8111-111111111111";
  const adminId = "22222222-2222-4222-8222-222222222222";
  const coOrgId = "33333333-3333-4333-8333-333333333333";
  const employeeId = "44444444-4444-4444-8444-444444444444";
  const blockedId = "55555555-5555-4555-8555-555555555555";
  const guestUserId = "66666666-6666-4666-8666-666666666666";
  const meeting = {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    createdById: creatorId,
  };

  assert.equal(extractUserIdFromIdentity(`user:${creatorId}`), creatorId);
  assert.equal(extractUserIdFromIdentity(creatorId), creatorId);
  assert.equal(extractUserIdFromIdentity("guest:abc"), null);
  assert.equal(extractUserIdFromIdentity("agent:plushkin"), null);
  assert.equal(extractUserIdFromIdentity("user:not-a-uuid"), null);

  let nextUsersRows: unknown[] = [];
  let nextParticipantRows: unknown[] = [];
  const selectMock = installDbSelectMock((table) => {
    if (table === users) return nextUsersRows;
    if (table === meetingParticipants) return nextParticipantRows;
    return [];
  });
  t.after(() => selectMock.mock.restore());

  // resolveSpeakerTierForMeeting
  assert.equal(
    await resolveSpeakerTierForMeeting(
      { kind: "guest", sub: "g-1", meetingId: meeting.id, displayName: "Гость" },
      meeting,
    ),
    "external",
  );
  assert.equal(
    await resolveSpeakerTierForMeeting(
      { kind: "connector", sub: "agent-1", sessionId: "s-1", meetingId: meeting.id },
      meeting,
    ),
    "internal",
  );
  assert.equal(
    await resolveSpeakerTierForMeeting(
      { kind: "user", sub: creatorId, role: "employee", displayName: "Орг" },
      meeting,
    ),
    "organizer",
  );
  assert.equal(
    await resolveSpeakerTierForMeeting(
      { kind: "user", sub: adminId, role: "admin", displayName: "Админ" },
      meeting,
    ),
    "organizer",
  );

  nextParticipantRows = [{ role: "organizer" }];
  assert.equal(
    await resolveSpeakerTierForMeeting(
      { kind: "user", sub: coOrgId, role: "employee", displayName: "Со-орг" },
      meeting,
    ),
    "organizer",
  );

  nextParticipantRows = [{ role: "participant" }];
  assert.equal(
    await resolveSpeakerTierForMeeting(
      { kind: "user", sub: employeeId, role: "employee", displayName: "Сотрудник" },
      meeting,
    ),
    "internal",
  );

  // verifyRequesterTierFromDb fails closed on guest / blocked / unknown even when requesterTier is spoofed
  const guestVerified = await verifyRequesterTierFromDb(meeting, {
    requesterIdentity: "guest:123",
    requesterName: "Внешний",
    requesterTier: "organizer",
  });
  assert.equal(guestVerified.tier, "external");
  assert.equal(guestVerified.userId, null);

  nextUsersRows = [{ id: blockedId, role: "employee", displayName: "Blocked", isBlocked: true }];
  assert.equal(
    (
      await verifyRequesterTierFromDb(meeting, {
        requesterUserId: blockedId,
        requesterTier: "organizer",
      })
    ).tier,
    "external",
  );

  nextUsersRows = [{ id: guestUserId, role: "guest", displayName: "GuestUser", isBlocked: false }];
  assert.equal(
    (await verifyRequesterTierFromDb(meeting, { requesterUserId: guestUserId })).tier,
    "external",
  );

  nextUsersRows = [{ id: employeeId, role: "employee", displayName: "Иван", isBlocked: false }];
  nextParticipantRows = [{ role: "participant" }];
  const internalVerified = await verifyRequesterTierFromDb(meeting, {
    requesterIdentity: `user:${employeeId}`,
  });
  assert.equal(internalVerified.tier, "internal");
  assert.equal(internalVerified.userId, employeeId);

  nextUsersRows = [{ id: adminId, role: "admin", displayName: "Админ", isBlocked: false }];
  const adminVerified = await verifyRequesterTierFromDb(meeting, {
    requesterUserId: adminId,
  });
  assert.equal(adminVerified.tier, "organizer");

  // isProtectedMeetingTarget
  assert.deepEqual(await isProtectedMeetingTarget(meeting, "agent:plushkin"), {
    isProtected: true,
    isAgent: true,
  });
  assert.deepEqual(await isProtectedMeetingTarget(meeting, "guest:anon"), {
    isProtected: false,
    isAgent: false,
  });
  assert.deepEqual(await isProtectedMeetingTarget(meeting, `user:${creatorId}`), {
    isProtected: true,
    isAgent: false,
  });

  nextUsersRows = [{ role: "admin" }];
  nextParticipantRows = [];
  assert.deepEqual(await isProtectedMeetingTarget(meeting, `user:${adminId}`), {
    isProtected: true,
    isAgent: false,
  });

  nextUsersRows = [{ role: "employee" }];
  nextParticipantRows = [{ role: "organizer" }];
  assert.deepEqual(await isProtectedMeetingTarget(meeting, `user:${coOrgId}`), {
    isProtected: true,
    isAgent: false,
  });

  nextUsersRows = [{ role: "employee" }];
  nextParticipantRows = [{ role: "participant" }];
  assert.deepEqual(await isProtectedMeetingTarget(meeting, `user:${employeeId}`), {
    isProtected: false,
    isAgent: false,
  });

  // getOrganizerIdentitiesForMeeting
  nextParticipantRows = [{ userId: coOrgId }];
  nextUsersRows = [{ id: adminId }];
  const orgIds = await getOrganizerIdentitiesForMeeting(meeting, [
    `user:${creatorId}`,
    `user:${coOrgId}`,
    `user:${adminId}`,
    `user:${employeeId}`,
    "guest:999",
  ]);
  assert.deepEqual(orgIds, [`user:${creatorId}`, `user:${coOrgId}`, `user:${adminId}`]);
});

test("availability: Free/Busy slot merging, near-duplicate dedup & IsPrivate masking", async (t) => {
  const viewerId = "10000000-0000-4000-8000-000000000001";
  const colleagueId = "20000000-0000-4000-8000-000000000002";
  const meetingOwnedId = "30000000-0000-4000-8000-000000000003";
  const meetingSecretId = "40000000-0000-4000-8000-000000000004";

  // Start a local loopback mock EWS SOAP server so zero external traffic occurs
  const ewsServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const xml = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">
  <s:Body>
    <GetUserAvailabilityResponse xmlns="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types">
      <FreeBusyResponseArray>
        <FreeBusyResponse>
          <ResponseMessage ResponseClass="Success"><ResponseCode>NoError</ResponseCode></ResponseMessage>
          <FreeBusyView>
            <FreeBusyViewType>DetailedMerged</FreeBusyViewType>
            <CalendarEventArray>
              <CalendarEvent>
                <StartTime>2026-06-15T09:00:00Z</StartTime>
                <EndTime>2026-06-15T10:00:00Z</EndTime>
                <BusyType>Busy</BusyType>
                <CalendarEventDetails>
                  <Subject>Duplicate LSM Sync</Subject>
                  <Location>LSM</Location>
                  <IsPrivate>false</IsPrivate>
                </CalendarEventDetails>
              </CalendarEvent>
              <CalendarEvent>
                <StartTime>2026-06-15T11:00:00Z</StartTime>
                <EndTime>2026-06-15T12:00:00Z</EndTime>
                <BusyType>OOF</BusyType>
                <CalendarEventDetails>
                  <Subject>Secret Doctor Visit</Subject>
                  <Location>Clinic 5</Location>
                  <IsPrivate>true</IsPrivate>
                </CalendarEventDetails>
              </CalendarEvent>
            </CalendarEventArray>
          </FreeBusyView>
        </FreeBusyResponse>
        <FreeBusyResponse>
          <ResponseMessage ResponseClass="Success"><ResponseCode>NoError</ResponseCode></ResponseMessage>
          <FreeBusyView>
            <FreeBusyViewType>DetailedMerged</FreeBusyViewType>
            <CalendarEventArray>
              <CalendarEvent>
                <StartTime>2026-06-15T13:00:00Z</StartTime>
                <EndTime>2026-06-15T14:00:00Z</EndTime>
                <BusyType>Busy</BusyType>
                <CalendarEventDetails>
                  <Subject>Confidential Salary Review</Subject>
                  <Location>Room 42</Location>
                  <IsPrivate>true</IsPrivate>
                </CalendarEventDetails>
              </CalendarEvent>
            </CalendarEventArray>
          </FreeBusyView>
        </FreeBusyResponse>
      </FreeBusyResponseArray>
    </GetUserAvailabilityResponse>
  </s:Body>
</s:Envelope>`;
      res.writeHead(200, { "content-type": "text/xml; charset=utf-8" });
      res.end(xml);
    });
  });

  await new Promise<void>((resolve) => ewsServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => ewsServer.close(() => resolve())));
  const addr = ewsServer.address() as { port: number };
  const ewsUrl = `http://127.0.0.1:${addr.port}/EWS/Exchange.asmx`;

  const encryptedPass = encryptExchangePassword("mock-pass");
  const selectMock = installDbSelectMock((table, fields) => {
    if (table === users) {
      return [
        { id: viewerId, displayName: "Роман", email: "roman@lsm.local", role: "employee" },
        { id: colleagueId, displayName: "Анна", email: "anna@lsm.local", role: "employee" },
      ];
    }
    if (table === exchangeAccounts) {
      // Notice: only return exchangeAccounts on the full account lookup (not email lookup)
      if (fields && "userId" in fields && !("ewsUrl" in fields)) {
        return [];
      }
      return [
        {
          id: "ex-1",
          userId: viewerId,
          ewsUrl,
          email: "roman@lsm.local",
          username: "roman",
          encryptedPassword: encryptedPass,
          authType: "basic",
          allowSelfSignedTls: true,
          status: "connected",
        },
      ];
    }
    if (table === meetingParticipants) {
      if (fields && !("userId" in fields)) {
        // viewerParticipantRows: viewer only participates in meetingOwnedId, NOT meetingSecretId
        return [{ callSessionId: meetingOwnedId }];
      }
      return [
        { callSessionId: meetingOwnedId, userId: viewerId, role: "organizer", rsvpStatus: "accepted" },
        { callSessionId: meetingSecretId, userId: colleagueId, role: "participant", rsvpStatus: "tentative" },
      ];
    }
    if (table === callSessions) {
      return [
        {
          id: meetingOwnedId,
          kind: "meeting",
          title: "Планёрка LSM",
          scheduledAt: new Date("2026-06-15T09:00:00.000Z"),
          createdAt: new Date("2026-06-10T09:00:00.000Z"),
          durationMinutes: 60,
          timezone: "UTC",
          recurrence: null,
          createdById: viewerId,
        },
        {
          id: meetingSecretId,
          kind: "meeting",
          title: "Приватное 1-на-1 Анны",
          scheduledAt: new Date("2026-06-15T10:00:00.000Z"),
          createdAt: new Date("2026-06-10T09:00:00.000Z"),
          durationMinutes: 60,
          timezone: "UTC",
          recurrence: null,
          createdById: colleagueId,
        },
      ];
    }
    if (table === meetingOccurrenceOverrides) {
      return [];
    }
    if (table === exchangeExternalEvents) {
      return [];
    }
    return [];
  });
  t.after(() => selectMock.mock.restore());

  const result = await getCalendarAvailability(
    { kind: "user", sub: viewerId, role: "employee", displayName: "Роман" },
    {
      from: "2026-06-15T08:00:00.000Z",
      to: "2026-06-15T18:00:00.000Z",
      userIds: [colleagueId],
      emails: ["external.partner@other.com"],
      durationMinutes: 60,
      slotStepMinutes: 30,
      proposedStartAt: "2026-06-15T11:00:00.000Z",
      timezone: "UTC",
      includeOrganizer: true,
      forceRefresh: true,
    },
  );

  assert.equal(result.exchangeConnected, true);
  assert.equal(result.ewsUsed, true);
  assert.equal(result.attendees.length, 3);

  const viewerAtt = result.attendees.find((a) => a.userId === viewerId)!;
  const colleagueAtt = result.attendees.find((a) => a.userId === colleagueId)!;
  const externalAtt = result.attendees.find((a) => a.isExternalMailbox)!;

  // Near-duplicate EWS block at 09:00 must be deduplicated against existing LSM block
  const blocksAt9 = viewerAtt.blocks.filter((b) => b.startAt === "2026-06-15T09:00:00.000Z");
  assert.equal(blocksAt9.length, 1);
  assert.equal(blocksAt9[0]?.source, "lsm");
  assert.equal(blocksAt9[0]?.subject, "Планёрка LSM");

  // IsPrivate=true from Exchange EWS must mask subject and location
  const privateEwsBlock = viewerAtt.blocks.find((b) => b.source === "exchange_ews");
  assert.ok(privateEwsBlock);
  assert.equal(privateEwsBlock.isPrivate, true);
  assert.equal(privateEwsBlock.busyType, "oof");
  assert.equal(privateEwsBlock.subject, null);
  assert.equal(privateEwsBlock.location, null);

  // Colleague's private LSM meeting must mask title from non-participating viewer
  const colleagueLsmBlock = colleagueAtt.blocks.find((b) => b.source === "lsm");
  assert.ok(colleagueLsmBlock);
  assert.equal(colleagueLsmBlock.isPrivate, true);
  assert.equal(colleagueLsmBlock.subject, null);

  // Colleague's IsPrivate EWS block also masked
  const colleagueEwsBlock = colleagueAtt.blocks.find((b) => b.source === "exchange_ews");
  assert.ok(colleagueEwsBlock);
  assert.equal(colleagueEwsBlock.isPrivate, true);
  assert.equal(colleagueEwsBlock.subject, null);

  // External mailbox without Exchange data gets no_data at proposed slot
  assert.equal(externalAtt.selectedSlotStatus, "no_data");
  assert.equal(viewerAtt.selectedSlotStatus, "oof");
  assert.equal(result.proposedSummary?.conflictCount, 1);
  assert.equal(result.proposedSummary?.noDataCount, 1);

  // Suggested slots must include free working-hour windows (e.g. 14:00..17:00)
  assert.ok(result.suggestedSlots.length > 0);
  assert.equal(result.suggestedSlots[0]?.allFree, true);
  assert.equal(result.suggestedSlots[0]?.withinWorkingHours, true);

  // Invalid date range throws
  await assert.rejects(() =>
    getCalendarAvailability(
      { kind: "user", sub: viewerId, role: "employee", displayName: "Роман" },
      {
        from: "2026-06-15T18:00:00.000Z",
        to: "2026-06-15T08:00:00.000Z",
        userIds: [],
        emails: [],
        durationMinutes: 30,
        slotStepMinutes: 30,
        timezone: "UTC",
        includeOrganizer: true,
        forceRefresh: false,
      },
    ),
  );
});

test("ical: RFC 5545 generation, escaping, folding, RRULE, EXDATE & RECURRENCE-ID", () => {
  assert.equal(buildRruleString(null), null);
  assert.equal(buildRruleString({ frequency: "none", interval: 1, endType: "never" }), null);
  assert.equal(
    buildRruleString({ frequency: "daily", interval: 2, endType: "count", count: 5 }),
    "FREQ=DAILY;INTERVAL=2;COUNT=5",
  );
  assert.equal(
    buildRruleString({ frequency: "weekdays", interval: 1, endType: "never" }),
    "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
  );
  assert.equal(
    buildRruleString({
      frequency: "weekly",
      interval: 1,
      byWeekday: [5, 1, 3, 1],
      endType: "until",
      until: "2026-07-01T12:00:00.000Z",
    }),
    "FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=20260701T120000Z",
  );

  const ics = generateMeetingIcs(
    {
      id: "mtg-rfc-1",
      title: "Синк; команда, бэк\\фронт",
      description: "Строка 1\nСтрока 2; запятая, слэш \\ конец",
      inviteSlug: "sync-team",
      scheduledAt: "2026-06-01T09:00:00.000Z",
      createdAt: "2026-05-25T09:00:00.000Z",
      durationMinutes: 45,
      recurrence: {
        frequency: "weekly",
        interval: 1,
        byWeekday: [1, 3],
        endType: "count",
        count: 4,
      },
      overrides: [
        {
          id: "ov-ex",
          callSessionId: "mtg-rfc-1",
          originalStartAt: "2026-06-03T09:00:00.000Z",
          occurrenceIndex: 1,
          isCancelled: true,
          overrideStartAt: null,
          overrideDurationMinutes: null,
          overrideTitle: null,
          overrideDescription: null,
        },
        {
          id: "ov-mv",
          callSessionId: "mtg-rfc-1",
          originalStartAt: "2026-06-08T09:00:00.000Z",
          occurrenceIndex: 2,
          isCancelled: false,
          overrideStartAt: "2026-06-08T15:00:00.000Z",
          overrideDurationMinutes: 60,
          overrideTitle: "Перенесённый; синк",
          overrideDescription: null,
        },
      ],
      participants: [
        {
          displayName: 'Иван "Орг"; Главный',
          email: "org@lsm.local",
          role: "organizer",
          rsvpStatus: "accepted",
        },
        {
          displayName: "Мария",
          email: "maria@lsm.local",
          role: "participant",
          rsvpStatus: "tentative",
        },
      ],
      externalAttendeeEmails: ["guest@ext.com", "maria@lsm.local"],
    },
    "https://meet.lsm.local/",
    "REQUEST",
  );

  assert.ok(ics.includes("\r\n"), "ICS must use CRLF line endings");
  assert.ok(ics.endsWith("\r\n"));

  // Unfold RFC 5545 folded lines before verifying logical properties
  const unfolded = ics.replace(/\r\n /g, "");
  assert.ok(unfolded.includes("BEGIN:VCALENDAR"));
  assert.ok(unfolded.includes("METHOD:REQUEST"));
  assert.ok(unfolded.includes("SUMMARY:Синк\\; команда\\, бэк\\\\фронт"));
  assert.ok(unfolded.includes("DESCRIPTION:Строка 1\\nСтрока 2\\; запятая\\, слэш \\\\ конец"));
  assert.ok(unfolded.includes("RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4"));
  assert.ok(unfolded.includes("EXDATE:20260603T090000Z"));
  assert.ok(unfolded.includes("RECURRENCE-ID:20260608T090000Z"));
  assert.ok(unfolded.includes("SUMMARY:Перенесённый\\; синк"));
  assert.ok(unfolded.includes('ORGANIZER;CN="Иван Орг  Главный":mailto:org@lsm.local'));
  assert.ok(unfolded.includes("PARTSTAT=TENTATIVE:mailto:maria@lsm.local"));
  assert.ok(unfolded.includes("PARTSTAT=NEEDS-ACTION:mailto:guest@ext.com"));

  // Verify no raw unfolded line exceeds 75 UTF-8 bytes
  for (const rawLine of ics.split("\r\n")) {
    assert.ok(Buffer.byteLength(rawLine, "utf8") <= 75, `Line exceeds 75 octets: ${rawLine}`);
  }

  // Feed generator wraps multiple VEVENTs
  const feed = generateCalendarFeedIcs(
    [
      {
        id: "m1",
        title: "Встреча 1",
        description: null,
        inviteSlug: "m1",
        scheduledAt: "2026-06-01T10:00:00.000Z",
        createdAt: "2026-06-01T09:00:00.000Z",
        durationMinutes: 30,
        recurrence: null,
        participants: [],
      },
      {
        id: "m2",
        title: "Встреча 2",
        description: null,
        inviteSlug: "m2",
        scheduledAt: "2026-06-02T10:00:00.000Z",
        createdAt: "2026-06-01T09:00:00.000Z",
        durationMinutes: 30,
        recurrence: null,
        participants: [],
      },
    ],
    "https://meet.lsm.local",
  );
  assert.equal(feed.match(/BEGIN:VEVENT/g)?.length, 2);
  assert.ok(feed.includes("REFRESH-INTERVAL;VALUE=DURATION:PT15M"));
});
