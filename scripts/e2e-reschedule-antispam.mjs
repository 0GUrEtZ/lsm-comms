import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { chromium } from "playwright-core";

const WEB_URL = process.env.E2E_WEB_URL || "http://localhost:5173";
const API_BASE = process.env.E2E_API_URL || "http://127.0.0.1:4000";
const CHROME_PATH =
  process.env.E2E_CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const OUT_DIR = process.env.E2E_OUT_DIR || path.resolve(process.cwd(), "tmp-e2e-reschedule");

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

function extractTag(xml, name) {
  const re = new RegExp(
    `<(?:[a-zA-Z0-9_-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${name}>`,
  );
  const m = re.exec(xml);
  return m ? m[1].trim() : null;
}

function extractAttr(xml, tag, attr) {
  const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tag}\\s+([^>]+?)\\/?>`);
  const m = re.exec(xml);
  if (!m) return null;
  const a = new RegExp(`${attr}="([^"]*)"`).exec(m[1]);
  return a ? a[1] : null;
}

function startMockEwsServer() {
  const state = {
    calls: [],
    nextId: 100,
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const authHeader = req.headers.authorization || "";
      if (!authHeader.startsWith("Basic ")) {
        res.writeHead(401, { "WWW-Authenticate": 'Basic realm="MockEWS"' });
        res.end();
        return;
      }

      const sendSoap = (innerXml) => {
        const xml = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types">
  <s:Body>${innerXml}</s:Body>
</s:Envelope>`;
        res.writeHead(200, { "Content-Type": "text/xml; charset=utf-8" });
        res.end(xml);
      };

      if (rawBody.includes("GetFolder")) {
        state.calls.push({ op: "GetFolder" });
        sendSoap(`
          <m:GetFolderResponse>
            <m:ResponseMessages>
              <m:GetFolderResponseMessage ResponseClass="Success">
                <m:Folders>
                  <t:CalendarFolder><t:DisplayName>Календарь</t:DisplayName></t:CalendarFolder>
                  <t:Folder><t:DisplayName>Входящие</t:DisplayName><t:UnreadCount>0</t:UnreadCount></t:Folder>
                </m:Folders>
              </m:GetFolderResponseMessage>
            </m:ResponseMessages>
          </m:GetFolderResponse>`);
        return;
      }

      if (rawBody.includes("FindItem")) {
        state.calls.push({ op: "FindItem" });
        sendSoap(`
          <m:FindItemResponse>
            <m:ResponseMessages>
              <m:FindItemResponseMessage ResponseClass="Success">
                <m:RootFolder><t:Items /></m:RootFolder>
              </m:FindItemResponseMessage>
            </m:ResponseMessages>
          </m:FindItemResponse>`);
        return;
      }

      if (rawBody.includes("CreateItem") && rawBody.includes("CalendarItem")) {
        const id = `ews-series-${++state.nextId}`;
        const sendMode = extractAttr(rawBody, "CreateItem", "SendMeetingInvitations");
        const subject = extractTag(rawBody, "Subject") || "";
        const hasRecurrence = rawBody.includes("<t:Recurrence>");
        state.calls.push({
          op: "CreateCalendarItem",
          id,
          sendMode,
          subject,
          hasRecurrence,
        });
        sendSoap(`
          <m:CreateItemResponse>
            <m:ResponseMessages>
              <m:CreateItemResponseMessage ResponseClass="Success">
                <m:Items><t:CalendarItem><t:ItemId Id="${id}" ChangeKey="ck-${state.nextId}" /></t:CalendarItem></m:Items>
              </m:CreateItemResponseMessage>
            </m:ResponseMessages>
          </m:CreateItemResponse>`);
        return;
      }

      if (rawBody.includes("UpdateItem")) {
        const sendMode = extractAttr(rawBody, "UpdateItem", "SendMeetingInvitationsOrCancellations");
        const isOccurrence = rawBody.includes("OccurrenceItemId");
        const recurringMasterId = extractAttr(rawBody, "OccurrenceItemId", "RecurringMasterId");
        const instanceIndex = extractAttr(rawBody, "OccurrenceItemId", "InstanceIndex");
        const itemId = extractAttr(rawBody, "ItemId", "Id");
        const subject = extractTag(rawBody, "Subject");
        const start = extractTag(rawBody, "Start");
        const end = extractTag(rawBody, "End");
        const attendeeMatches = rawBody.match(/<t:Attendee>/g) || [];
        const newCk = `ck-${++state.nextId}`;

        state.calls.push({
          op: isOccurrence ? "UpdateCalendarOccurrence" : "UpdateCalendarItem",
          sendMode,
          itemId: isOccurrence ? `${recurringMasterId}#${instanceIndex}` : itemId,
          recurringMasterId,
          instanceIndex,
          subject,
          start,
          end,
          attendeeCount: attendeeMatches.length,
        });

        sendSoap(`
          <m:UpdateItemResponse>
            <m:ResponseMessages>
              <m:UpdateItemResponseMessage ResponseClass="Success">
                <m:Items><t:CalendarItem><t:ItemId Id="${itemId || recurringMasterId}" ChangeKey="${newCk}" /></t:CalendarItem></m:Items>
              </m:UpdateItemResponseMessage>
            </m:ResponseMessages>
          </m:UpdateItemResponse>`);
        return;
      }

      if (rawBody.includes("DeleteItem")) {
        const sendMode = extractAttr(rawBody, "DeleteItem", "SendMeetingCancellations");
        const isOccurrence = rawBody.includes("OccurrenceItemId");
        const recurringMasterId = extractAttr(rawBody, "OccurrenceItemId", "RecurringMasterId");
        const instanceIndex = extractAttr(rawBody, "OccurrenceItemId", "InstanceIndex");
        const itemId = extractAttr(rawBody, "ItemId", "Id");

        state.calls.push({
          op: isOccurrence ? "DeleteCalendarOccurrence" : "DeleteCalendarItem",
          sendMode,
          itemId,
          recurringMasterId,
          instanceIndex,
        });

        sendSoap(`
          <m:DeleteItemResponse>
            <m:ResponseMessages>
              <m:DeleteItemResponseMessage ResponseClass="Success" />
            </m:ResponseMessages>
          </m:DeleteItemResponse>`);
        return;
      }

      sendSoap(`<m:GenericOk />`);
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/EWS/Exchange.asmx`,
        state,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function toLocalDateStr(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

async function run() {
  const mockEws = await startMockEwsServer();
  console.log(`Mock EWS started at ${mockEws.url}`);

  let browser = null;
  try {
    const suffix = Date.now().toString().slice(-6);
    const orgEmail = `org-resched-${suffix}@company.local`;
    const col1Email = `col1-resched-${suffix}@company.local`;
    const col2Email = `col2-resched-${suffix}@company.local`;

    const [orgReg, col1Reg, col2Reg] = await Promise.all([
      apiJson(`${API_BASE}/api/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: orgEmail,
          password: "Password123!",
          displayName: "Дмитрий (Организатор)",
        }),
      }),
      apiJson(`${API_BASE}/api/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: col1Email,
          password: "Password123!",
          displayName: "Елена (Участник 1)",
        }),
      }),
      apiJson(`${API_BASE}/api/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: col2Email,
          password: "Password123!",
          displayName: "Игорь (Участник 2)",
        }),
      }),
    ]);

    assert(orgReg.status === 201 && col1Reg.status === 201 && col2Reg.status === 201, "User registration failed");
    const orgToken = orgReg.json.token;
    const col1Id = col1Reg.json.user.id;
    const col2Id = col2Reg.json.user.id;
    const authHeaders = {
      authorization: `Bearer ${orgToken}`,
      "content-type": "application/json",
    };

    // Connect organizer to Mock Exchange EWS
    const connRes = await apiJson(`${API_BASE}/api/v1/exchange/account`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        ewsUrl: mockEws.url,
        email: orgEmail,
        username: orgEmail,
        password: "ExchangePass123!",
        authType: "basic",
        allowSelfSignedTls: true,
        syncCalendarEnabled: true,
        pushMeetingsEnabled: true,
        syncMailEnabled: false,
      }),
    });
    assert(
      connRes.status === 200 && connRes.json.account.status === "connected",
      `Exchange connect failed (${connRes.status}): ${connRes.text}`,
    );

    // 1. Create a 3-day recurring meeting starting tomorrow at 10:00 local time
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(10, 0, 0, 0);

    const createRes = await apiJson(`${API_BASE}/api/v1/meetings`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "Ежедневный синк команды",
        description: "Быстрая синхронизация по задачам спринта",
        scheduledAt: tomorrow.toISOString(),
        durationMinutes: 45,
        timezone: "Europe/Moscow",
        recurrence: {
          frequency: "daily",
          interval: 1,
          endType: "count",
          count: 3,
        },
        participantIds: [col1Id],
        allowExternalGuests: true,
        lobbyEnabled: true,
        recordingAccess: "participants",
        transcriptAccess: "participants",
        syncToExchange: true,
      }),
    });
    assert(createRes.status === 201, `Create meeting failed: ${createRes.text}`);
    const meeting = createRes.json.meeting;
    assert(meeting.exchangeSynced === true, "Meeting should be synced to Exchange");

    const createEwsCall = mockEws.state.calls.find((c) => c.op === "CreateCalendarItem");
    assert(createEwsCall && createEwsCall.hasRecurrence, "Expected CreateCalendarItem with recurrence");
    const masterEwsId = createEwsCall.id;

    // Count initial chat messages
    const msgsBefore = await apiJson(
      `${API_BASE}/api/v1/conversations/${meeting.conversationId}/messages`,
      { headers: authHeaders },
    );
    const initialMsgCount = msgsBefore.json.messages.length;

    // 2. ANTI-SPAM #1: Change ONLY internal LSM settings (recording/transcript access, lobby, external guests)
    const callsCountBeforePolicy = mockEws.state.calls.length;
    const policyPatch = await apiJson(`${API_BASE}/api/v1/meetings/${meeting.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        recordingAccess: "organizer_only",
        transcriptAccess: "organizer_only",
        allowExternalGuests: false,
        lobbyEnabled: false,
      }),
    });
    assert(policyPatch.status === 200, `Policy patch failed: ${policyPatch.text}`);
    assert(
      policyPatch.json.exchangeSync?.skipped === true &&
        policyPatch.json.exchangeSync?.sendMode === "SKIP",
      `Expected SKIP sendMode on internal policy edit, got ${JSON.stringify(policyPatch.json.exchangeSync)}`,
    );
    assert(
      mockEws.state.calls.length === callsCountBeforePolicy,
      "ANTI-SPAM FAILED: Exchange UpdateItem was called for internal-only LSM policy change!",
    );

    const msgsAfterPolicy = await apiJson(
      `${API_BASE}/api/v1/conversations/${meeting.conversationId}/messages`,
      { headers: authHeaders },
    );
    assert(
      msgsAfterPolicy.json.messages.length === initialMsgCount,
      "ANTI-SPAM FAILED: Chat system message posted on non-schedule edit!",
    );
    console.log("PASS [1/6]: Internal LSM policy edit -> 0 Exchange calls, 0 emails, 0 chat spam");

    // 3. ANTI-SPAM #2: Add colleague2 WITHOUT changing time or title -> SendToChangedAndSaveCopy
    const addPartPatch = await apiJson(`${API_BASE}/api/v1/meetings/${meeting.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        participantIds: [col1Id, col2Id],
      }),
    });
    assert(addPartPatch.status === 200, `Participant patch failed: ${addPartPatch.text}`);
    const lastEwsAfterPart = mockEws.state.calls[mockEws.state.calls.length - 1];
    assert(
      lastEwsAfterPart.op === "UpdateCalendarItem" &&
        lastEwsAfterPart.sendMode === "SendToChangedAndSaveCopy",
      `Expected SendToChangedAndSaveCopy when only attendees changed, got ${JSON.stringify(lastEwsAfterPart)}`,
    );
    const msgsAfterPart = await apiJson(
      `${API_BASE}/api/v1/conversations/${meeting.conversationId}/messages`,
      { headers: authHeaders },
    );
    assert(
      msgsAfterPart.json.messages.length === initialMsgCount,
      "ANTI-SPAM FAILED: Chat system message posted on participant add!",
    );
    console.log("PASS [2/6]: Participant-only change -> SendToChangedAndSaveCopy (no spam to existing attendees)");

    // 4. Launch browser UI to test visual single-occurrence reschedule & cancel
    browser = await chromium.launch({
      headless: true,
      executablePath: CHROME_PATH,
    });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    await page.goto(WEB_URL, { waitUntil: "networkidle" });
    await page.evaluate(
      ({ token }) => {
        localStorage.setItem("lsm_comms_token", token);
      },
      { token: orgToken },
    );
    await page.reload({ waitUntil: "networkidle" });

    // Open Calendar -> Mine scope -> Agenda view
    await page.getByTestId("nav-tab-calendar").click();
    await page.getByTestId("calendar-scope-mine").click();
    await page.getByTestId("calendar-view-agenda").click();
    await page.waitForSelector(`[data-testid="calendar-agenda-event-${meeting.id}"]`);

    const occCountBefore = await page
      .locator(`[data-testid="calendar-agenda-event-${meeting.id}"]`)
      .count();
    assert(occCountBefore === 3, `Expected 3 recurring occurrences in UI, got ${occCountBefore}`);

    // Select 2nd occurrence (index 1)
    const secondOcc = page.locator(
      `[data-testid="calendar-agenda-event-${meeting.id}"][data-occurrence-index="1"]`,
    );
    await secondOcc.click();
    await page.waitForSelector('[data-testid="calendar-event-detail"]');
    await page.screenshot({ path: path.join(OUT_DIR, "01-recurring-series-before.png") });

    // Click "Перенести"
    await page.getByTestId("calendar-detail-reschedule-btn").click();
    await page.waitForSelector('[data-testid="calendar-reschedule-modal"]');
    await page.screenshot({ path: path.join(OUT_DIR, "02-reschedule-modal-single.png") });

    // Move ONLY this 2nd occurrence to +2 days from tomorrow (so it's visually distinct) at 16:30, 90 min
    const movedDate = new Date(tomorrow.getTime());
    movedDate.setDate(movedDate.getDate() + 4);
    await page.getByTestId("reschedule-scope-single").click();
    await page.getByTestId("reschedule-date").fill(toLocalDateStr(movedDate));
    await page.getByTestId("reschedule-time").fill("16:30");
    await page.getByTestId("reschedule-duration").fill("90");
    await page.getByTestId("reschedule-title").fill("Ежедневный синк (перенесён на вечер)");
    await page.getByTestId("reschedule-notify-mode").selectOption("auto");
    await page.getByTestId("reschedule-submit-btn").click();

    await page.waitForSelector('[data-testid="calendar-reschedule-modal"]', { state: "detached" });

    // Verify Exchange received OccurrenceItemId update for InstanceIndex="2"
    const occUpdateCall = mockEws.state.calls.find((c) => c.op === "UpdateCalendarOccurrence");
    assert(
      occUpdateCall &&
        occUpdateCall.recurringMasterId === masterEwsId &&
        occUpdateCall.instanceIndex === "2" &&
        occUpdateCall.sendMode === "SendToAllAndSaveCopy",
      `Expected UpdateCalendarOccurrence for master=${masterEwsId} instance=2, got ${JSON.stringify(occUpdateCall)}`,
    );

    // Click moved occurrence in Agenda and verify "Перенесена" badge
    const movedOccCard = page.locator(
      `[data-testid="calendar-agenda-event-${meeting.id}"][data-occurrence-index="1"]`,
    );
    await movedOccCard.waitFor({ state: "visible" });
    const movedCardText = await movedOccCard.innerText();
    assert(
      movedCardText.includes("Ежедневный синк (перенесён на вечер)") &&
        movedCardText.includes("Перенесена"),
      `Moved occurrence card missing title or badge: ${movedCardText}`,
    );
    await movedOccCard.click();
    await page.waitForSelector('[data-testid="calendar-event-modified-badge"]');
    await page.screenshot({ path: path.join(OUT_DIR, "03-single-occurrence-moved.png") });

    // Verify occurrences 0 and 2 still have original title
    const firstCardText = await page
      .locator(`[data-testid="calendar-agenda-event-${meeting.id}"][data-occurrence-index="0"]`)
      .innerText();
    assert(
      firstCardText.includes("Ежедневный синк команды") && !firstCardText.includes("Перенесена"),
      `First occurrence should remain untouched: ${firstCardText}`,
    );

    // Verify .ics contains RECURRENCE-ID for moved occurrence
    const icsAfterMove = await apiJson(`${API_BASE}/api/v1/meetings/${meeting.id}/ics`, {
      headers: { authorization: `Bearer ${orgToken}` },
    });
    assert(icsAfterMove.status === 200, "ICS export failed");
    assert(
      icsAfterMove.text.includes("RRULE:") &&
        icsAfterMove.text.includes("RECURRENCE-ID:") &&
        icsAfterMove.text.includes("Ежедневный синк (перенесён на вечер)"),
      `ICS missing RECURRENCE-ID or override summary:\n${icsAfterMove.text}`,
    );
    console.log("PASS [3/6]: Single occurrence moved in UI, Calendar, EWS (OccurrenceItemId=2), and .ics (RECURRENCE-ID)");

    // 5. Silent reschedule (SendToNone) via UI
    await page.getByTestId("calendar-detail-reschedule-btn").click();
    await page.waitForSelector('[data-testid="calendar-reschedule-modal"]');
    await page.getByTestId("reschedule-time").fill("17:00");
    await page.getByTestId("reschedule-notify-mode").selectOption("none");
    await page.getByTestId("reschedule-submit-btn").click();
    await page.waitForSelector('[data-testid="calendar-reschedule-modal"]', { state: "detached" });

    const silentOccCall = mockEws.state.calls[mockEws.state.calls.length - 1];
    assert(
      silentOccCall.op === "UpdateCalendarOccurrence" && silentOccCall.sendMode === "SendToNone",
      `Expected silent UpdateCalendarOccurrence (SendToNone), got ${JSON.stringify(silentOccCall)}`,
    );
    console.log("PASS [4/6]: Silent single-occurrence reschedule -> SendToNone (0 emails)");

    // 6. Cancel ONLY 3rd occurrence (index 2) silently via UI -> EXDATE + DeleteCalendarOccurrence(SendToNone)
    const thirdOccCard = page.locator(
      `[data-testid="calendar-agenda-event-${meeting.id}"][data-occurrence-index="2"]`,
    );
    await thirdOccCard.click();
    await page.waitForSelector('[data-testid="calendar-detail-delete-btn"]');
    await page.getByTestId("calendar-detail-delete-btn").click();
    await page.waitForSelector('[data-testid="calendar-delete-single-occurrence-btn"]');
    await page.getByTestId("calendar-delete-silent-checkbox").check();
    await page.screenshot({ path: path.join(OUT_DIR, "04-delete-single-vs-series.png") });

    await page.getByTestId("calendar-delete-single-occurrence-btn").click();
    await page.waitForFunction(
      (mid) => document.querySelectorAll(`[data-testid="calendar-agenda-event-${mid}"]`).length === 2,
      meeting.id,
    );
    await page.screenshot({ path: path.join(OUT_DIR, "05-after-single-cancel.png") });

    const cancelOccCall = mockEws.state.calls[mockEws.state.calls.length - 1];
    assert(
      cancelOccCall.op === "DeleteCalendarOccurrence" &&
        cancelOccCall.recurringMasterId === masterEwsId &&
        cancelOccCall.instanceIndex === "3" &&
        cancelOccCall.sendMode === "SendToNone",
      `Expected DeleteCalendarOccurrence instance=3 SendToNone, got ${JSON.stringify(cancelOccCall)}`,
    );

    const icsAfterCancel = await apiJson(`${API_BASE}/api/v1/meetings/${meeting.id}/ics`, {
      headers: { authorization: `Bearer ${orgToken}` },
    });
    assert(
      icsAfterCancel.text.includes("EXDATE:") && icsAfterCancel.text.includes("RECURRENCE-ID:"),
      `ICS should contain both EXDATE and RECURRENCE-ID:\n${icsAfterCancel.text}`,
    );
    console.log("PASS [5/6]: Single occurrence silently cancelled in UI -> 2 occurrences remain, EWS DeleteCalendarOccurrence(InstanceIndex=3, SendToNone), .ics EXDATE");

    // 7. Silent full-series reschedule + silent full-series delete
    const shiftedSeries = new Date(tomorrow.getTime() + 2 * 3600_000);
    const seriesPatch = await apiJson(`${API_BASE}/api/v1/meetings/${meeting.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        scheduledAt: shiftedSeries.toISOString(),
        notifyAttendees: "none",
      }),
    });
    assert(seriesPatch.status === 200, "Series reschedule failed");
    const seriesUpdateCall = mockEws.state.calls[mockEws.state.calls.length - 1];
    assert(
      seriesUpdateCall.op === "UpdateCalendarItem" && seriesUpdateCall.sendMode === "SendToNone",
      `Expected silent series UpdateCalendarItem (SendToNone), got ${JSON.stringify(seriesUpdateCall)}`,
    );

    const seriesDelete = await apiJson(`${API_BASE}/api/v1/meetings/${meeting.id}?notify=none`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${orgToken}` },
    });
    assert(seriesDelete.status === 200, `Series delete failed (${seriesDelete.status}): ${seriesDelete.text}`);
    const seriesDeleteCall = mockEws.state.calls[mockEws.state.calls.length - 1];
    assert(
      seriesDeleteCall.op === "DeleteCalendarItem" && seriesDeleteCall.sendMode === "SendToNone",
      `Expected silent DeleteCalendarItem (SendToNone), got ${JSON.stringify(seriesDeleteCall)}`,
    );
    console.log("PASS [6/6]: Full-series silent reschedule & silent delete -> SendToNone");

    console.log("\nALL 6/6 RESCHEDULE & ANTI-SPAM E2E CHECKS PASSED!");
    console.log(`Screenshots saved in ${OUT_DIR}`);
  } finally {
    if (browser) await browser.close();
    await mockEws.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
