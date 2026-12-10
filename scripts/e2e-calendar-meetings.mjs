import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const WEB_URL = process.env.E2E_WEB_URL || "http://localhost:5173";
const API_BASE = process.env.E2E_API_URL || "http://127.0.0.1:4000";
const CHROME_PATH =
  process.env.E2E_CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const OUT_DIR = process.env.E2E_OUT_DIR || path.resolve(process.cwd(), "tmp-e2e-calendar");

fs.mkdirSync(OUT_DIR, { recursive: true });

function assert(cond, message) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

async function registerUser(page, { displayName, email, password }) {
  await page.goto(WEB_URL, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Регистрация" }).click();
  await page.getByPlaceholder("Имя и фамилия").fill(displayName);
  await page.getByPlaceholder("name@company.local").fill(email);
  await page.getByPlaceholder("Пароль (минимум 8 символов)").fill(password);
  await page.getByPlaceholder("Повторите пароль").fill(password);
  await page.getByRole("button", { name: "Создать аккаунт" }).click();
  await page.waitForSelector('[data-testid="nav-tab-calendar"]', { timeout: 10_000 });

  const token = await page.evaluate(() => localStorage.getItem("lsm_comms_token"));
  const me = await apiJson(`${API_BASE}/api/v1/auth/me`, {
    headers: { authorization: `Bearer ${token}` },
  });
  return { token, user: me.json.user };
}

function insertAiSummaryMessageInDb(conversationId, content) {
  const safeConv = conversationId.replace(/[^a-f0-9-]/gi, "");
  const safeContent = content.replace(/'/g, "''");
  execFileSync(
    "docker",
    [
      "exec",
      "lsm-postgres",
      "psql",
      "-U",
      "lsm",
      "-d",
      "lsm_comms",
      "-c",
      `INSERT INTO messages (conversation_id, sender_name, sender_role, type, content) VALUES ('${safeConv}', 'ИИ-Секретарь', 'ai_agent', 'ai_summary', '${safeContent}');`,
    ],
    { stdio: "pipe" },
  );
}

function toLocalDateStr(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

async function main() {
  const results = {
    startedAt: new Date().toISOString(),
    webUrl: WEB_URL,
    apiBase: API_BASE,
    checks: {},
    consoleErrors: [],
    screenshots: [],
  };

  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
    ],
  });

  const contexts = [];
  const trackErrors = (who, page) => {
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        results.consoleErrors.push(`[${who}] ${msg.text()}`);
      }
    });
    page.on("pageerror", (err) => {
      results.consoleErrors.push(`[${who} PAGEERROR] ${err.message}`);
    });
  };

  try {
    const ctxOrg = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const ctxInv = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const ctxOther = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const ctxAnon = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    contexts.push(ctxOrg, ctxInv, ctxOther, ctxAnon);

    const pageOrg = await ctxOrg.newPage();
    const pageInv = await ctxInv.newPage();
    const pageOther = await ctxOther.newPage();
    const pageAnon = await ctxAnon.newPage();

    trackErrors("ORGANIZER", pageOrg);
    trackErrors("INVITED", pageInv);
    trackErrors("OTHER", pageOther);
    trackErrors("ANON", pageAnon);

    const runTag = Date.now();
    const org = await registerUser(pageOrg, {
      displayName: "Ольга (Организатор)",
      email: `org_cal_${runTag}@company.local`,
      password: "Password123!",
    });
    const inv = await registerUser(pageInv, {
      displayName: "Иван (Участник)",
      email: `inv_cal_${runTag}@company.local`,
      password: "Password123!",
    });
    const other = await registerUser(pageOther, {
      displayName: "Сергей (Коллега)",
      email: `other_cal_${runTag}@company.local`,
      password: "Password123!",
    });

    // Reload organizer so directoryUsers contains Ivan & Sergey
    await pageOrg.reload({ waitUntil: "networkidle" });
    await pageOrg.waitForSelector('[data-testid="nav-tab-calendar"]', { timeout: 10_000 });

    // -----------------------------------------------------------------------
    // 1. Open Calendar & create recurring scheduled meeting with full settings
    // -----------------------------------------------------------------------
    await pageOrg.getByTestId("nav-tab-calendar").click();
    await pageOrg.waitForSelector('[data-testid="calendar-panel"]', { timeout: 8_000 });
    await pageOrg.getByTestId("calendar-create-meeting-btn").click();
    await pageOrg.waitForSelector('[data-testid="meeting-modal"]', { timeout: 5_000 });

    const meetingTitle = `Архитектурный синк ${runTag % 10000}`;
    const meetingDesc =
      "Повестка:\n1. Планирование спринта\n2. Настройка LiveKit SFU\n3. Итоги и запись";

    // Pick today so occurrences land cleanly inside the current week & month views!
    const today = new Date();
    const todayDateStr = toLocalDateStr(today);

    await pageOrg.getByTestId("meeting-modal-title").fill(meetingTitle);
    await pageOrg.getByTestId("meeting-modal-description").fill(meetingDesc);
    await pageOrg.getByTestId("meeting-modal-date").fill(todayDateStr);
    await pageOrg.getByTestId("meeting-modal-time").fill("14:30");
    await pageOrg.getByTestId("meeting-modal-duration").fill("45");

    // Weekly recurrence on Mon, Wed, Fri, 6 occurrences
    await pageOrg.getByTestId("meeting-modal-recurrence-freq").selectOption("weekly");
    for (const dow of [1, 3, 5]) {
      const btn = pageOrg.getByTestId(`meeting-modal-weekday-${dow}`);
      const cls = (await btn.getAttribute("class")) || "";
      if (!cls.includes("bg-[#3390ec]")) {
        await btn.click();
      }
    }
    await pageOrg.getByTestId("meeting-modal-recurrence-end").selectOption("count");
    await pageOrg.getByTestId("meeting-modal-recurrence-count").fill("6");

    // Invite Ivan (do NOT invite Sergey)
    await pageOrg.getByTestId("meeting-modal-participants-search").fill("Иван");
    await pageOrg.getByTestId(`meeting-modal-participant-${inv.user.id}`).click();
    await pageOrg.getByTestId("meeting-modal-participants-search").fill("");

    // Disable external guests
    const allowExtCheckbox = pageOrg.getByTestId("meeting-modal-allow-external");
    if (await allowExtCheckbox.isChecked()) {
      await allowExtCheckbox.uncheck();
    }

    // Recording access: selected_users -> Ivan only
    await pageOrg.getByTestId("meeting-modal-recording-access").selectOption("selected_users");
    await pageOrg.getByTestId(`recording-access-user-${inv.user.id}`).click();

    // Transcript access: participants (Organizer + Ivan; Sergey denied)
    await pageOrg.getByTestId("meeting-modal-transcript-access").selectOption("participants");

    const modalShot = path.join(OUT_DIR, "01-meeting-modal.png");
    await pageOrg.screenshot({ path: modalShot });
    results.screenshots.push(modalShot);

    await pageOrg.getByTestId("meeting-modal-submit").click();
    await pageOrg.waitForSelector('[data-testid="meeting-modal"]', {
      state: "detached",
      timeout: 10_000,
    });

    // Fetch created meeting via API to inspect full payload
    const listRes = await apiJson(`${API_BASE}/api/v1/meetings`, {
      headers: { authorization: `Bearer ${org.token}` },
    });
    const created = listRes.json.meetings.find((m) => m.title === meetingTitle);
    assert(created, "Created scheduled meeting not found in /api/v1/meetings");
    assert(created.description === meetingDesc, "Meeting description mismatch");
    assert(created.durationMinutes === 45, `Expected duration 45, got ${created.durationMinutes}`);
    assert(created.allowExternalGuests === false, "Expected allowExternalGuests=false");
    assert(created.recordingAccess === "selected_users", "Expected recordingAccess=selected_users");
    assert(
      created.recordingAccessUserIds.includes(inv.user.id),
      "Expected Ivan in recordingAccessUserIds",
    );
    assert(created.transcriptAccess === "participants", "Expected transcriptAccess=participants");
    assert(
      created.recurrence?.frequency === "weekly" && created.recurrence?.count === 6,
      "Expected weekly recurrence with count=6",
    );
    assert(
      created.participants.some((p) => p.userId === inv.user.id && p.rsvpStatus === "pending"),
      "Expected Ivan as pending participant",
    );

    results.checks.createScheduledRecurringMeeting = {
      pass: true,
      meetingId: created.id,
      durationMinutes: created.durationMinutes,
      recurrence: created.recurrence,
      participantCount: created.participants.length,
      allowExternalGuests: created.allowExternalGuests,
      recordingAccess: created.recordingAccess,
      transcriptAccess: created.transcriptAccess,
    };

    // Verify Calendar API expands all 6 occurrences over a 60-day range
    const rangeFrom = new Date(today.getTime() - 2 * 86_400_000).toISOString();
    const rangeTo = new Date(today.getTime() + 60 * 86_400_000).toISOString();
    const calRes = await apiJson(
      `${API_BASE}/api/v1/calendar/events?from=${encodeURIComponent(rangeFrom)}&to=${encodeURIComponent(rangeTo)}&scope=all`,
      { headers: { authorization: `Bearer ${org.token}` } },
    );
    const expandedForMeeting = calRes.json.events.filter((e) => e.meetingId === created.id);
    assert(
      expandedForMeeting.length === 6,
      `Expected 6 expanded recurring occurrences, got ${expandedForMeeting.length}`,
    );
    results.checks.recurrenceExpansion = {
      pass: true,
      expandedOccurrencesCount: expandedForMeeting.length,
      dates: expandedForMeeting.map((e) => e.startAt),
    };

    // -----------------------------------------------------------------------
    // 2. Verify Month, Week, and Agenda views + Detail Panel in UI
    // -----------------------------------------------------------------------
    const eventChip = pageOrg.locator(`[data-testid="calendar-event-${created.id}"]`).first();
    await eventChip.waitFor({ state: "visible", timeout: 8_000 });
    await eventChip.click();
    await pageOrg.waitForSelector('[data-testid="calendar-event-detail"]', { timeout: 5_000 });

    const monthShot = path.join(OUT_DIR, "02-calendar-month.png");
    await pageOrg.screenshot({ path: monthShot });
    results.screenshots.push(monthShot);

    await pageOrg.getByTestId("calendar-view-week").click();
    await pageOrg.waitForSelector('[data-testid="calendar-week-grid"]', { timeout: 5_000 });
    await pageOrg.waitForTimeout(300);
    const weekShot = path.join(OUT_DIR, "03-calendar-week.png");
    await pageOrg.screenshot({ path: weekShot });
    results.screenshots.push(weekShot);

    await pageOrg.getByTestId("calendar-view-agenda").click();
    await pageOrg.waitForSelector(`[data-testid="calendar-agenda-event-${created.id}"]`, {
      timeout: 5_000,
    });
    const agendaShot = path.join(OUT_DIR, "04-calendar-agenda.png");
    await pageOrg.screenshot({ path: agendaShot });
    results.screenshots.push(agendaShot);

    results.checks.calendarViewsRendered = {
      pass: true,
      views: ["month", "week", "agenda"],
    };

    // -----------------------------------------------------------------------
    // 3. Invited Participant RSVP & Scope Filters
    // -----------------------------------------------------------------------
    await pageInv.getByTestId("nav-tab-calendar").click();
    await pageInv.waitForSelector('[data-testid="calendar-panel"]', { timeout: 8_000 });
    await pageInv.getByTestId("calendar-scope-mine").click();
    const invChip = pageInv.locator(`[data-testid="calendar-event-${created.id}"]`).first();
    await invChip.waitFor({ state: "visible", timeout: 8_000 });
    await invChip.click();
    await pageInv.waitForSelector('[data-testid="calendar-rsvp-accepted"]', { timeout: 5_000 });
    await pageInv.getByTestId("calendar-rsvp-accepted").click();
    await pageInv.waitForTimeout(400);

    const afterRsvp = await apiJson(`${API_BASE}/api/v1/meetings/${created.id}`, {
      headers: { authorization: `Bearer ${org.token}` },
    });
    const ivanRow = afterRsvp.json.meeting.participants.find((p) => p.userId === inv.user.id);
    assert(ivanRow?.rsvpStatus === "accepted", `Expected Ivan RSVP=accepted, got ${ivanRow?.rsvpStatus}`);

    // Uninvited Sergey should NOT see it in /api/v1/meetings, /api/v1/calendar/events (any scope),
    // GET /api/v1/meetings/:id (403), or GET /api/v1/meetings/:id/ics (403)
    const sergeyMeetings = await apiJson(`${API_BASE}/api/v1/meetings`, {
      headers: { authorization: `Bearer ${other.token}` },
    });
    assert(
      !sergeyMeetings.json.meetings.some((m) => m.id === created.id),
      "Uninvited employee must not see meeting in /api/v1/meetings",
    );
    const sergeyAll = await apiJson(
      `${API_BASE}/api/v1/calendar/events?from=${encodeURIComponent(rangeFrom)}&to=${encodeURIComponent(rangeTo)}&scope=all`,
      { headers: { authorization: `Bearer ${other.token}` } },
    );
    assert(
      !sergeyAll.json.events.some((e) => e.meetingId === created.id),
      "Uninvited employee must not see meeting in /api/v1/calendar/events even with scope=all",
    );
    const sergeyMine = await apiJson(
      `${API_BASE}/api/v1/calendar/events?from=${encodeURIComponent(rangeFrom)}&to=${encodeURIComponent(rangeTo)}&scope=mine`,
      { headers: { authorization: `Bearer ${other.token}` } },
    );
    assert(
      !sergeyMine.json.events.some((e) => e.meetingId === created.id),
      "Uninvited employee must not see meeting in scope=mine",
    );
    const sergeyDetail = await apiJson(`${API_BASE}/api/v1/meetings/${created.id}`, {
      headers: { authorization: `Bearer ${other.token}` },
    });
    assert(
      sergeyDetail.status === 403,
      `Uninvited employee GET /meetings/:id expected 403, got ${sergeyDetail.status}`,
    );
    const sergeyIcs = await fetch(`${API_BASE}/api/v1/meetings/${created.id}/ics`, {
      headers: { authorization: `Bearer ${other.token}` },
    });
    assert(
      sergeyIcs.status === 403,
      `Uninvited employee GET /meetings/:id/ics expected 403, got ${sergeyIcs.status}`,
    );

    results.checks.rsvpAndScopeFiltering = {
      pass: true,
      ivanRsvpStatus: ivanRow.rsvpStatus,
      excludedFromUninvitedMeetingsList: true,
      excludedFromUninvitedCalendarAllAndMine: true,
      uninvitedMeetingDetail403: sergeyDetail.status === 403,
      uninvitedMeetingIcs403: sergeyIcs.status === 403,
    };

    // -----------------------------------------------------------------------
    // 4. External Guests Disabled Enforcement (API 403 + UI Blocked Screen)
    // -----------------------------------------------------------------------
    const guestJoinBlocked = await apiJson(
      `${API_BASE}/api/v1/meetings/slug/${created.inviteSlug}/join-guest`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Внешний Гость" }),
      },
    );
    assert(
      guestJoinBlocked.status === 403,
      `Expected 403 for guest join when allowExternalGuests=false, got ${guestJoinBlocked.status}`,
    );

    await pageAnon.goto(`${WEB_URL}/m/${created.inviteSlug}`, { waitUntil: "networkidle" });
    await pageAnon.waitForSelector('[data-testid="guest-external-disabled-screen"]', {
      timeout: 8_000,
    });
    const blockedShot = path.join(OUT_DIR, "05-guest-external-blocked.png");
    await pageAnon.screenshot({ path: blockedShot });
    results.screenshots.push(blockedShot);

    results.checks.externalGuestsDisabledEnforced = {
      pass: true,
      apiStatus: guestJoinBlocked.status,
      uiBlockedScreenVisible: true,
    };

    // -----------------------------------------------------------------------
    // 5. Recording & Transcript Access Control Enforcement (API + Chat + UI)
    // -----------------------------------------------------------------------
    const secretTranscript = "Секретная расшифровка: бюджет Q1 утвержден.";
    insertAiSummaryMessageInDb(created.conversationId, secretTranscript);

    const orgRec = await apiJson(`${API_BASE}/api/v1/meetings/${created.id}/recordings`, {
      headers: { authorization: `Bearer ${org.token}` },
    });
    const invRec = await apiJson(`${API_BASE}/api/v1/meetings/${created.id}/recordings`, {
      headers: { authorization: `Bearer ${inv.token}` },
    });
    const otherRec = await apiJson(`${API_BASE}/api/v1/meetings/${created.id}/recordings`, {
      headers: { authorization: `Bearer ${other.token}` },
    });
    assert(orgRec.status === 200, `Organizer recording status expected 200, got ${orgRec.status}`);
    assert(invRec.status === 200, `Selected user Ivan recording status expected 200, got ${invRec.status}`);
    assert(otherRec.status === 403, `Uninvited Sergey recording status expected 403, got ${otherRec.status}`);

    const orgTr = await apiJson(`${API_BASE}/api/v1/meetings/${created.id}/transcripts`, {
      headers: { authorization: `Bearer ${org.token}` },
    });
    const invTr = await apiJson(`${API_BASE}/api/v1/meetings/${created.id}/transcripts`, {
      headers: { authorization: `Bearer ${inv.token}` },
    });
    const otherTr = await apiJson(`${API_BASE}/api/v1/meetings/${created.id}/transcripts`, {
      headers: { authorization: `Bearer ${other.token}` },
    });
    assert(
      orgTr.status === 200 && orgTr.json.transcripts.some((t) => t.content.includes("бюджет Q1")),
      "Organizer must read AI transcript",
    );
    assert(
      invTr.status === 200 && invTr.json.transcripts.some((t) => t.content.includes("бюджет Q1")),
      "Participant Ivan must read AI transcript",
    );
    assert(otherTr.status === 403, `Uninvited Sergey transcript expected 403, got ${otherTr.status}`);

    // Also ensure chat endpoint denies unauthorized Sergey (403) or filters out ai_summary!
    const otherMsgs = await apiJson(
      `${API_BASE}/api/v1/conversations/${created.conversationId}/messages`,
      { headers: { authorization: `Bearer ${other.token}` } },
    );
    assert(
      otherMsgs.status === 403 ||
        (otherMsgs.status === 200 &&
          !otherMsgs.json.messages.some((m) => m.type === "ai_summary")),
      `Unauthorized employee must not receive ai_summary messages via conversation chat API (got ${otherMsgs.status})`,
    );

    // Verify Calendar UI hides foreign meetings from uninvited Sergey (and no "All" scope button exists)
    await pageOther.getByTestId("nav-tab-calendar").click();
    await pageOther.waitForSelector('[data-testid="calendar-panel"]', { timeout: 8_000 });
    await pageOther.waitForTimeout(500);
    assert(
      (await pageOther.locator('[data-testid="calendar-scope-all"]').count()) === 0,
      'Calendar UI must not show "All" scope button',
    );
    assert(
      (await pageOther.locator(`[data-testid="calendar-event-${created.id}"]`).count()) === 0,
      "Uninvited Sergey must not see foreign meeting in Calendar UI",
    );
    const hiddenShot = path.join(OUT_DIR, "06-uninvited-calendar-isolated.png");
    await pageOther.screenshot({ path: hiddenShot });
    results.screenshots.push(hiddenShot);

    // Verify that once an employee participates in a meeting (joins via invite link),
    // the meeting becomes visible in their /api/v1/meetings and /api/v1/calendar/events,
    // while recordingAccess=selected_users (Ivan only) still blocks Sergey from recordings.
    const sergeyJoin = await apiJson(`${API_BASE}/api/v1/meetings/${created.id}/join`, {
      method: "POST",
      headers: { authorization: `Bearer ${other.token}` },
    });
    assert(
      sergeyJoin.status === 200,
      `Expected 200 when Sergey joins meeting by ID/link, got ${sergeyJoin.status}`,
    );
    const sergeyMeetingsAfterJoin = await apiJson(`${API_BASE}/api/v1/meetings`, {
      headers: { authorization: `Bearer ${other.token}` },
    });
    assert(
      sergeyMeetingsAfterJoin.json.meetings.some((m) => m.id === created.id),
      "Meeting must appear in /api/v1/meetings after Sergey participated in it",
    );
    const sergeyCalAfterJoin = await apiJson(
      `${API_BASE}/api/v1/calendar/events?from=${encodeURIComponent(rangeFrom)}&to=${encodeURIComponent(rangeTo)}&scope=mine`,
      { headers: { authorization: `Bearer ${other.token}` } },
    );
    assert(
      sergeyCalAfterJoin.json.events.some((e) => e.meetingId === created.id),
      "Meeting must appear in /api/v1/calendar/events after Sergey participated in it",
    );
    const sergeyRecAfterJoin = await apiJson(`${API_BASE}/api/v1/meetings/${created.id}/recordings`, {
      headers: { authorization: `Bearer ${other.token}` },
    });
    assert(
      sergeyRecAfterJoin.status === 403,
      `Sergey still must get 403 on recordings (selected_users=Ivan only), got ${sergeyRecAfterJoin.status}`,
    );

    // Non-organizer cannot edit or delete meeting (403)
    const invPatch = await apiJson(`${API_BASE}/api/v1/meetings/${created.id}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${inv.token}`,
      },
      body: JSON.stringify({ title: "Попытка переименовать" }),
    });
    const otherDel = await apiJson(`${API_BASE}/api/v1/meetings/${created.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${other.token}` },
    });
    assert(invPatch.status === 403, `Expected 403 for non-organizer PATCH, got ${invPatch.status}`);
    assert(otherDel.status === 403, `Expected 403 for non-organizer DELETE, got ${otherDel.status}`);

    results.checks.artifactAccessControlAndPermissions = {
      pass: true,
      recordings: { organizer: orgRec.status, selectedIvan: invRec.status, sergey: otherRec.status },
      transcripts: { organizer: orgTr.status, participantIvan: invTr.status, sergey: otherTr.status },
      chatAiSummaryRedactedForUnauthorized: true,
      nonOrganizerPatch403: invPatch.status === 403,
      nonOrganizerDelete403: otherDel.status === 403,
    };

    // -----------------------------------------------------------------------
    // 6. Edit Meeting (tighten recordingAccess to organizer_only, enable external+lobby) & Delete
    // -----------------------------------------------------------------------
    await pageOrg.getByTestId("calendar-detail-edit-btn").click();
    await pageOrg.waitForSelector('[data-testid="meeting-modal"]', { timeout: 5_000 });
    await pageOrg.getByTestId("meeting-modal-allow-external").check();
    await pageOrg.getByTestId("meeting-modal-lobby").check();
    await pageOrg.getByTestId("meeting-modal-recording-access").selectOption("organizer_only");
    await pageOrg.getByTestId("meeting-modal-submit").click();
    await pageOrg.waitForSelector('[data-testid="meeting-modal"]', {
      state: "detached",
      timeout: 10_000,
    });

    // Now even Ivan should get 403 for recordings, while guest join returns 202 (lobby)
    const invRecAfter = await apiJson(`${API_BASE}/api/v1/meetings/${created.id}/recordings`, {
      headers: { authorization: `Bearer ${inv.token}` },
    });
    assert(
      invRecAfter.status === 403,
      `Expected 403 for Ivan after recordingAccess=organizer_only, got ${invRecAfter.status}`,
    );
    const guestLobbyRes = await apiJson(
      `${API_BASE}/api/v1/meetings/slug/${created.inviteSlug}/join-guest`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Внешний Гость" }),
      },
    );
    assert(
      guestLobbyRes.status === 202 && guestLobbyRes.json?.waiting === true,
      `Expected 202 waiting room after enabling external+lobby, got ${guestLobbyRes.status}`,
    );

    // Delete meeting from Calendar Detail panel
    await pageOrg.getByTestId("calendar-detail-delete-btn").click();
    await pageOrg.getByTestId("calendar-detail-confirm-delete-btn").click();
    await pageOrg.waitForSelector('[data-testid="calendar-event-detail"]', {
      state: "detached",
      timeout: 8_000,
    });
    const afterDelete = await apiJson(`${API_BASE}/api/v1/meetings/${created.id}`, {
      headers: { authorization: `Bearer ${org.token}` },
    });
    assert(afterDelete.status === 404, `Expected 404 after delete, got ${afterDelete.status}`);

    results.checks.editAndDeleteLifecycle = {
      pass: true,
      ivanBlockedAfterOrganizerOnly: invRecAfter.status === 403,
      guestEnteredLobbyAfterEdit: guestLobbyRes.status === 202,
      deletedReturns404: afterDelete.status === 404,
    };

    assert(
      results.consoleErrors.length === 0,
      `Unexpected console/page errors: ${results.consoleErrors.join(" | ")}`,
    );

    results.allPassed = true;
    results.finishedAt = new Date().toISOString();
    console.log(JSON.stringify(results, null, 2));
  } finally {
    for (const ctx of contexts) {
      await ctx.close().catch(() => {});
    }
    await browser.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error("E2E CALENDAR VERIFICATION FAILED:", err);
  process.exit(1);
});
