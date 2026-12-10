import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { chromium } from "playwright-core";

const WEB_URL = process.env.E2E_WEB_URL || "http://localhost:5173";
const API_BASE = process.env.E2E_API_URL || "http://127.0.0.1:4000";
const CHROME_PATH =
  process.env.E2E_CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const OUT_DIR = process.env.E2E_OUT_DIR || path.resolve(process.cwd(), "tmp-e2e-exchange");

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

function escapeXml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function extractTag(xml, name) {
  const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${name}>`);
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

function buildFakeNtlmType2Base64() {
  // Minimal valid NTLM Type 2 Challenge packet (56 bytes)
  const buf = Buffer.alloc(56);
  buf.write("NTLMSSP\0", 0, "ascii");
  buf.writeUInt32LE(2, 8); // Type 2
  buf.writeUInt32LE(0x00088205, 20); // flags
  Buffer.from([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88]).copy(buf, 24); // server challenge
  return buf.toString("base64");
}

function startMockEwsServer() {
  const now = new Date();
  const today11 = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 11, 0, 0);
  const today12 = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0);
  const tomorrow15 = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 15, 0, 0);
  const tomorrow16 = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 16, 0, 0);

  const state = {
    ntlmHandshakesCompleted: 0,
    calls: [],
    calendarItems: [
      {
        id: "ews-cal-outlook-1",
        changeKey: "ck-1",
        subject: "Планерка в Outlook (Переговорная А)",
        body: "Еженедельный статус по проектам компании из корпоративного Outlook.",
        location: "Переговорная А, 4 этаж",
        organizerName: "Мария (Директор)",
        organizerEmail: "director@company.local",
        start: today11.toISOString(),
        end: today12.toISOString(),
        isRecurring: false,
      },
      {
        id: "ews-cal-outlook-2",
        changeKey: "ck-2",
        subject: "Согласование бюджета Q1",
        body: "Финальная сверка цифр перед квартальным отчетом.",
        location: "Кабинет 205",
        organizerName: "Финансовый отдел",
        organizerEmail: "finance@company.local",
        start: tomorrow15.toISOString(),
        end: tomorrow16.toISOString(),
        isRecurring: false,
      },
    ],
    mailItems: [
      {
        id: "ews-mail-inbox-1",
        changeKey: "mck-1",
        folder: "inbox",
        subject: "Обсуждение бюджета 2027",
        fromName: "Мария (Директор)",
        fromEmail: "director@company.local",
        to: [{ name: "Алексей", email: "alexey@company.local" }],
        body: "Добрый день! Просьба подготовить презентацию к завтрашней встрече и назначить созвон в LSM.Comms.",
        isRead: false,
        receivedAt: new Date(now.getTime() - 3600_000).toISOString(),
      },
      {
        id: "ews-mail-inbox-2",
        changeKey: "mck-2",
        folder: "inbox",
        subject: "Отчет по инфраструктуре LiveKit",
        fromName: "DevOps Команда",
        fromEmail: "devops@company.local",
        to: [{ name: "Алексей", email: "alexey@company.local" }],
        body: "Кластер LiveKit и SeaweedFS работают штатно, загрузка CPU < 15%.",
        isRead: true,
        receivedAt: new Date(now.getTime() - 7200_000).toISOString(),
      },
    ],
  };

  let nextIdCounter = 100;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const authHeader = req.headers.authorization || "";

      if (authHeader.startsWith("NTLM ")) {
        const tokenBuf = Buffer.from(authHeader.slice(5), "base64");
        const msgType = tokenBuf.length >= 12 ? tokenBuf.readUInt32LE(8) : 0;
        if (msgType === 1) {
          res.writeHead(401, {
            "WWW-Authenticate": `NTLM ${buildFakeNtlmType2Base64()}`,
            Connection: "keep-alive",
            "Content-Length": "0",
          });
          res.end();
          return;
        }
        if (msgType === 3) {
          state.ntlmHandshakesCompleted += 1;
        } else {
          res.writeHead(401);
          res.end();
          return;
        }
      } else if (authHeader.startsWith("Basic ")) {
        const decoded = Buffer.from(authHeader.slice(6), "base64").toString("utf8");
        if (!decoded.includes(":ExchangePass123!")) {
          res.writeHead(401);
          res.end();
          return;
        }
      } else {
        res.writeHead(401, { "WWW-Authenticate": "NTLM" });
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
        const unread = state.mailItems.filter((m) => m.folder === "inbox" && !m.isRead).length;
        sendSoap(`
          <m:GetFolderResponse>
            <m:ResponseMessages>
              <m:GetFolderResponseMessage ResponseClass="Success">
                <m:Folders>
                  <t:CalendarFolder><t:DisplayName>Календарь Exchange</t:DisplayName></t:CalendarFolder>
                  <t:Folder><t:DisplayName>Входящие</t:DisplayName><t:UnreadCount>${unread}</t:UnreadCount></t:Folder>
                </m:Folders>
              </m:GetFolderResponseMessage>
            </m:ResponseMessages>
          </m:GetFolderResponse>`);
        return;
      }

      if (rawBody.includes("FindItem") && rawBody.includes("CalendarView")) {
        state.calls.push({ op: "FindCalendarItems" });
        const itemsXml = state.calendarItems
          .map(
            (ev) => `
            <t:CalendarItem>
              <t:ItemId Id="${escapeXml(ev.id)}" ChangeKey="${escapeXml(ev.changeKey)}" />
              <t:Subject>${escapeXml(ev.subject)}</t:Subject>
              <t:Body BodyType="Text">${escapeXml(ev.body)}</t:Body>
              <t:Start>${escapeXml(ev.start)}</t:Start>
              <t:End>${escapeXml(ev.end)}</t:End>
              <t:Location>${escapeXml(ev.location)}</t:Location>
              <t:IsAllDayEvent>false</t:IsAllDayEvent>
              <t:IsRecurring>${ev.isRecurring ? "true" : "false"}</t:IsRecurring>
              <t:IsCancelled>false</t:IsCancelled>
              <t:MyResponseType>Accept</t:MyResponseType>
              <t:Organizer>
                <t:Mailbox>
                  <t:Name>${escapeXml(ev.organizerName)}</t:Name>
                  <t:EmailAddress>${escapeXml(ev.organizerEmail)}</t:EmailAddress>
                </t:Mailbox>
              </t:Organizer>
            </t:CalendarItem>`,
          )
          .join("");
        sendSoap(`
          <m:FindItemResponse>
            <m:ResponseMessages>
              <m:FindItemResponseMessage ResponseClass="Success">
                <m:RootFolder><t:Items>${itemsXml}</t:Items></m:RootFolder>
              </m:FindItemResponseMessage>
            </m:ResponseMessages>
          </m:FindItemResponse>`);
        return;
      }

      if (rawBody.includes("FindItem")) {
        const folder = rawBody.includes('Id="sentitems"') ? "sentitems" : "inbox";
        state.calls.push({ op: "FindMailItems", folder });
        const itemsXml = state.mailItems
          .filter((m) => m.folder === folder)
          .map(
            (m) => `
            <t:Message>
              <t:ItemId Id="${escapeXml(m.id)}" ChangeKey="${escapeXml(m.changeKey)}" />
              <t:Subject>${escapeXml(m.subject)}</t:Subject>
              <t:Body BodyType="Text">${escapeXml(m.body)}</t:Body>
              <t:DateTimeReceived>${escapeXml(m.receivedAt)}</t:DateTimeReceived>
              <t:HasAttachments>false</t:HasAttachments>
              <t:IsRead>${m.isRead ? "true" : "false"}</t:IsRead>
              <t:From><t:Mailbox><t:Name>${escapeXml(m.fromName)}</t:Name><t:EmailAddress>${escapeXml(m.fromEmail)}</t:EmailAddress></t:Mailbox></t:From>
              <t:ToRecipients>${m.to.map((r) => `<t:Mailbox><t:Name>${escapeXml(r.name)}</t:Name><t:EmailAddress>${escapeXml(r.email)}</t:EmailAddress></t:Mailbox>`).join("")}</t:ToRecipients>
            </t:Message>`,
          )
          .join("");
        sendSoap(`
          <m:FindItemResponse>
            <m:ResponseMessages>
              <m:FindItemResponseMessage ResponseClass="Success">
                <m:RootFolder><t:Items>${itemsXml}</t:Items></m:RootFolder>
              </m:FindItemResponseMessage>
            </m:ResponseMessages>
          </m:FindItemResponse>`);
        return;
      }

      if (rawBody.includes("GetItem")) {
        const itemId = extractAttr(rawBody, "ItemId", "Id");
        state.calls.push({ op: "GetItem", itemId });
        const m = state.mailItems.find((x) => x.id === itemId);
        const xml = m
          ? `<t:Message>
              <t:ItemId Id="${escapeXml(m.id)}" ChangeKey="${escapeXml(m.changeKey)}" />
              <t:Subject>${escapeXml(m.subject)}</t:Subject>
              <t:Body BodyType="Text">${escapeXml(m.body)}</t:Body>
              <t:DateTimeReceived>${escapeXml(m.receivedAt)}</t:DateTimeReceived>
              <t:IsRead>${m.isRead ? "true" : "false"}</t:IsRead>
              <t:From><t:Mailbox><t:Name>${escapeXml(m.fromName)}</t:Name><t:EmailAddress>${escapeXml(m.fromEmail)}</t:EmailAddress></t:Mailbox></t:From>
            </t:Message>`
          : "";
        sendSoap(`
          <m:GetItemResponse>
            <m:ResponseMessages>
              <m:GetItemResponseMessage ResponseClass="Success">
                <m:Items>${xml}</m:Items>
              </m:GetItemResponseMessage>
            </m:ResponseMessages>
          </m:GetItemResponse>`);
        return;
      }

      if (rawBody.includes("CreateItem") && rawBody.includes("CalendarItem")) {
        const id = `ews-created-cal-${++nextIdCounter}`;
        const subject = extractTag(rawBody, "Subject") || "";
        const start = extractTag(rawBody, "Start") || new Date().toISOString();
        const end = extractTag(rawBody, "End") || new Date().toISOString();
        const location = extractTag(rawBody, "Location") || "";
        const hasRecurrence = rawBody.includes("<t:Recurrence>");
        state.calls.push({ op: "CreateCalendarItem", id, subject, location, hasRecurrence });
        state.calendarItems.push({
          id,
          changeKey: `ck-${nextIdCounter}`,
          subject,
          body: extractTag(rawBody, "Body") || "",
          location,
          organizerName: "Алексей",
          organizerEmail: "alexey@company.local",
          start,
          end,
          isRecurring: hasRecurrence,
        });
        sendSoap(`
          <m:CreateItemResponse>
            <m:ResponseMessages>
              <m:CreateItemResponseMessage ResponseClass="Success">
                <m:Items><t:CalendarItem><t:ItemId Id="${id}" ChangeKey="ck-${nextIdCounter}" /></t:CalendarItem></m:Items>
              </m:CreateItemResponseMessage>
            </m:ResponseMessages>
          </m:CreateItemResponse>`);
        return;
      }

      if (rawBody.includes("CreateItem") && rawBody.includes("Message")) {
        const id = `ews-sent-mail-${++nextIdCounter}`;
        const subject = extractTag(rawBody, "Subject") || "";
        const bodyText = extractTag(rawBody, "Body") || "";
        const toEmail = extractTag(rawBody, "EmailAddress") || "";
        state.calls.push({ op: "SendMail", id, subject, toEmail });
        state.mailItems.push({
          id,
          changeKey: `mck-${nextIdCounter}`,
          folder: "sentitems",
          subject,
          fromName: "Алексей (Exchange)",
          fromEmail: "alexey@company.local",
          to: [{ name: toEmail, email: toEmail }],
          body: bodyText,
          isRead: true,
          receivedAt: new Date().toISOString(),
        });
        sendSoap(`
          <m:CreateItemResponse>
            <m:ResponseMessages>
              <m:CreateItemResponseMessage ResponseClass="Success">
                <m:Items><t:Message><t:ItemId Id="${id}" ChangeKey="mck-${nextIdCounter}" /></t:Message></m:Items>
              </m:CreateItemResponseMessage>
            </m:ResponseMessages>
          </m:CreateItemResponse>`);
        return;
      }

      if (rawBody.includes("UpdateItem")) {
        const id = extractAttr(rawBody, "ItemId", "Id");
        const isReadVal = extractTag(rawBody, "IsRead");
        if (isReadVal !== null) {
          state.calls.push({ op: "MarkMailRead", id, isRead: isReadVal === "true" });
          const mail = state.mailItems.find((x) => x.id === id);
          if (mail) mail.isRead = isReadVal === "true";
        } else {
          const subject = extractTag(rawBody, "Subject") || "";
          state.calls.push({ op: "UpdateCalendarItem", id, subject });
          const cal = state.calendarItems.find((x) => x.id === id);
          if (cal && subject) cal.subject = subject;
        }
        sendSoap(`
          <m:UpdateItemResponse>
            <m:ResponseMessages>
              <m:UpdateItemResponseMessage ResponseClass="Success">
                <m:Items><t:Item><t:ItemId Id="${escapeXml(id || "")}" ChangeKey="ck-updated-${++nextIdCounter}" /></t:Item></m:Items>
              </m:UpdateItemResponseMessage>
            </m:ResponseMessages>
          </m:UpdateItemResponse>`);
        return;
      }

      if (rawBody.includes("DeleteItem")) {
        const id = extractAttr(rawBody, "ItemId", "Id");
        state.calls.push({ op: "DeleteCalendarItem", id });
        state.calendarItems = state.calendarItems.filter((x) => x.id !== id);
        sendSoap(`
          <m:DeleteItemResponse>
            <m:ResponseMessages>
              <m:DeleteItemResponseMessage ResponseClass="Success" />
            </m:ResponseMessages>
          </m:DeleteItemResponse>`);
        return;
      }

      res.writeHead(400);
      res.end("Unknown EWS SOAP request");
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}/EWS/Exchange.asmx`,
        state,
      });
    });
  });
}

function toLocalDateStr(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

async function main() {
  const ews = await startMockEwsServer();
  const results = {
    startedAt: new Date().toISOString(),
    mockEwsUrl: ews.url,
    checks: {},
    consoleErrors: [],
    screenshots: [],
  };

  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });

  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    page.on("console", (msg) => {
      if (msg.type() === "error") results.consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => results.consoleErrors.push(`PAGEERROR: ${err.message}`));

    // 1. Register user
    const runTag = Date.now();
    const userEmail = `alexey_ews_${runTag}@company.local`;
    await page.goto(WEB_URL, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Регистрация" }).click();
    await page.getByPlaceholder("Имя и фамилия").fill("Алексей (Exchange)");
    await page.getByPlaceholder("name@company.local").fill(userEmail);
    await page.getByPlaceholder("Пароль (минимум 8 символов)").fill("Password123!");
    await page.getByPlaceholder("Повторите пароль").fill("Password123!");
    await page.getByRole("button", { name: "Создать аккаунт" }).click();
    await page.waitForSelector('[data-testid="nav-tab-calendar"]', { timeout: 10_000 });
    const token = await page.evaluate(() => localStorage.getItem("lsm_comms_token"));

    // 2. Open Calendar -> Outlook / Exchange modal -> test ICS/webcal feed + rotation
    await page.getByTestId("nav-tab-calendar").click();
    await page.waitForSelector('[data-testid="calendar-exchange-settings-btn"]', { timeout: 8_000 });
    await page.getByTestId("calendar-exchange-settings-btn").click();
    await page.waitForSelector('[data-testid="exchange-settings-modal"]', { timeout: 5_000 });

    await page.getByTestId("exchange-tab-ics").click();
    await page.waitForSelector('[data-testid="calendar-feed-https-input"]', { timeout: 5_000 });
    const initialFeedUrl = await page.getByTestId("calendar-feed-https-input").inputValue();
    const webcalUrl = await page.getByTestId("calendar-feed-webcal-input").inputValue();
    assert(webcalUrl.startsWith("webcal://"), `Expected webcal:// URL, got ${webcalUrl}`);

    const feedShot = path.join(OUT_DIR, "01-ics-feed-tab.png");
    await page.screenshot({ path: feedShot });
    results.screenshots.push(feedShot);

    const feedRes1 = await fetch(initialFeedUrl);
    const feedBody1 = await feedRes1.text();
    assert(
      feedRes1.status === 200 &&
        feedBody1.includes("BEGIN:VCALENDAR") &&
        feedBody1.includes("X-WR-CALNAME:"),
      "Initial .ics feed must return valid VCALENDAR",
    );

    // Rotate feed token and confirm old token is revoked (404)
    await page.getByTestId("calendar-feed-rotate-btn").click();
    await page.waitForTimeout(400);
    const rotatedFeedUrl = await page.getByTestId("calendar-feed-https-input").inputValue();
    assert(rotatedFeedUrl !== initialFeedUrl, "Rotated feed URL must change");
    const oldFeedRes = await fetch(initialFeedUrl);
    const newFeedRes = await fetch(rotatedFeedUrl);
    assert(oldFeedRes.status === 404, `Revoked feed token should return 404, got ${oldFeedRes.status}`);
    assert(newFeedRes.status === 200, `New feed token should return 200, got ${newFeedRes.status}`);

    results.checks.icsWebcalFeedAndRotation = {
      pass: true,
      webcalStartsWithProtocol: true,
      revokedOldToken404: true,
      newToken200: true,
    };

    // 3. Connect On-Premise Exchange (EWS + NTLM handshake!)
    await page.getByTestId("exchange-tab-ews").click();
    await page.getByTestId("exchange-ews-url").fill(ews.url);
    await page.getByTestId("exchange-email").fill(userEmail);
    await page.getByTestId("exchange-username").fill("CORP\\alexey");
    await page.getByTestId("exchange-password").fill("ExchangePass123!");
    await page.getByTestId("exchange-auth-type").selectOption("ntlm");

    await page.getByTestId("exchange-test-btn").click();
    await page.waitForSelector('[data-testid="exchange-modal-status"]', { timeout: 8_000 });
    const testMsg = await page.getByTestId("exchange-modal-status").textContent();
    assert(testMsg && testMsg.includes("Календарь Exchange"), `Unexpected test status: ${testMsg}`);

    const ewsModalShot = path.join(OUT_DIR, "02-exchange-connect-modal.png");
    await page.screenshot({ path: ewsModalShot });
    results.screenshots.push(ewsModalShot);

    await page.getByTestId("exchange-save-btn").click();
    await page.waitForTimeout(700);
    await page.keyboard.press("Escape");
    await page.waitForSelector('[data-testid="exchange-settings-modal"]', {
      state: "detached",
      timeout: 5_000,
    });

    // Verify encrypted password in Postgres (NOT plaintext!) and never returned by API
    const accApi = await apiJson(`${API_BASE}/api/v1/exchange/account`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert(accApi.status === 200 && accApi.json.account?.status === "connected", "Account must be connected");
    assert(
      !JSON.stringify(accApi.json).includes("ExchangePass123!") &&
        !("encryptedPassword" in accApi.json.account),
      "Exchange password must never leak via API",
    );

    const dbEncryptedVal = execFileSync(
      "docker",
      [
        "exec",
        "lsm-postgres",
        "psql",
        "-U",
        "lsm",
        "-d",
        "lsm_comms",
        "-t",
        "-A",
        "-c",
        `SELECT encrypted_password FROM exchange_accounts WHERE email='${userEmail}';`,
      ],
      { encoding: "utf8" },
    ).trim();
    assert(
      dbEncryptedVal.includes('"iv"') &&
        dbEncryptedVal.includes('"tag"') &&
        !dbEncryptedVal.includes("ExchangePass123!"),
      "Password must be stored encrypted with AES-256-GCM in Postgres",
    );

    results.checks.exchangeConnectNtlmAndEncryption = {
      pass: true,
      ntlmHandshakesCompleted: ews.state.ntlmHandshakesCompleted,
      encryptedAtRestAes256Gcm: true,
      passwordNeverLeakedInApi: true,
    };

    // 4. Verify Outlook external events appear in Calendar + click external event detail
    const extChip = page.locator('[data-testid^="calendar-external-event-"]').first();
    await extChip.waitFor({ state: "visible", timeout: 8_000 });
    await extChip.click();
    await page.waitForSelector('[data-testid="calendar-external-event-detail"]', { timeout: 5_000 });

    // 5. Create scheduled recurring meeting in LSM.Comms -> automatically pushed to Exchange EWS!
    await page.getByTestId("calendar-create-meeting-btn").click();
    await page.waitForSelector('[data-testid="meeting-modal"]', { timeout: 5_000 });
    const lsmTitle = `Еженедельный синк Exchange ${runTag % 10000}`;
    await page.getByTestId("meeting-modal-title").fill(lsmTitle);
    await page.getByTestId("meeting-modal-description").fill("Синхронизируемся с Outlook по EWS");
    await page.getByTestId("meeting-modal-date").fill(toLocalDateStr(new Date()));
    await page.getByTestId("meeting-modal-time").fill("16:00");
    await page.getByTestId("meeting-modal-recurrence-freq").selectOption("weekly");
    await page.getByTestId("meeting-modal-recurrence-end").selectOption("count");
    await page.getByTestId("meeting-modal-recurrence-count").fill("4");
    assert(
      await page.getByTestId("meeting-modal-sync-exchange").isChecked(),
      "syncToExchange should be checked by default when Exchange is connected",
    );
    await page.getByTestId("meeting-modal-submit").click();
    await page.waitForSelector('[data-testid="meeting-modal"]', {
      state: "detached",
      timeout: 10_000,
    });

    const createEwsCall = ews.state.calls.find(
      (c) => c.op === "CreateCalendarItem" && c.subject === lsmTitle,
    );
    assert(createEwsCall, "Mock EWS must receive CreateCalendarItem for new LSM meeting");
    assert(createEwsCall.hasRecurrence, "CreateCalendarItem must include <t:Recurrence>");
    assert(createEwsCall.location.includes("/m/"), "CreateCalendarItem location must include /m/ join link");

    // Click created LSM meeting -> check "В Exchange" badge + test single-meeting .ics download
    const meetingsApi = await apiJson(`${API_BASE}/api/v1/meetings`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const createdMeeting = meetingsApi.json.meetings.find((m) => m.title === lsmTitle);
    assert(createdMeeting && createdMeeting.exchangeSynced === true, "Meeting must report exchangeSynced=true");

    const lsmChip = page.locator(`[data-testid="calendar-event-${createdMeeting.id}"]`).first();
    await lsmChip.waitFor({ state: "visible", timeout: 8_000 });
    await lsmChip.click();
    await page.waitForSelector('[data-testid="calendar-detail-exchange-synced-badge"]', {
      timeout: 5_000,
    });

    const calCombinedShot = path.join(OUT_DIR, "03-calendar-with-outlook-and-lsm.png");
    await page.screenshot({ path: calCombinedShot });
    results.screenshots.push(calCombinedShot);

    // Verify single-meeting .ics download
    const singleIcsRes = await fetch(`${API_BASE}/api/v1/meetings/${createdMeeting.id}/ics`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const singleIcsText = await singleIcsRes.text();
    assert(
      singleIcsRes.status === 200 &&
        singleIcsText.includes("BEGIN:VEVENT") &&
        singleIcsText.includes("RRULE:FREQ=WEEKLY") &&
        singleIcsText.includes(`/m/${createdMeeting.inviteSlug}`),
      "Single meeting .ics must contain VEVENT, RRULE, and join URL",
    );

    // Trigger manual Exchange calendar sync and confirm pushed LSM meeting is DEDUPLICATED!
    const syncCalRes = await apiJson(`${API_BASE}/api/v1/exchange/sync-calendar`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    assert(
      syncCalRes.status === 200 &&
        syncCalRes.json.importedCount === 2 &&
        syncCalRes.json.skippedDuplicates >= 1,
      `Expected 2 Outlook events & >=1 skipped duplicate, got ${JSON.stringify(syncCalRes.json)}`,
    );

    // Edit meeting -> Exchange UpdateItem; Delete meeting -> Exchange DeleteItem
    await apiJson(`${API_BASE}/api/v1/meetings/${createdMeeting.id}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ title: `${lsmTitle} (Обновлено)` }),
    });
    assert(
      ews.state.calls.some((c) => c.op === "UpdateCalendarItem" && c.subject.includes("(Обновлено)")),
      "Mock EWS must receive UpdateCalendarItem on meeting edit",
    );

    await apiJson(`${API_BASE}/api/v1/meetings/${createdMeeting.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    assert(
      ews.state.calls.some((c) => c.op === "DeleteCalendarItem" && c.id === createEwsCall.id),
      "Mock EWS must receive DeleteCalendarItem on meeting delete",
    );

    results.checks.bidirectionalCalendarSync = {
      pass: true,
      pushedToExchangeWithRecurrence: true,
      singleMeetingIcsValid: true,
      deduplicatedOnPull: syncCalRes.json,
      updatedInExchange: true,
      cancelledInExchange: true,
    };

    // 6. Mail Tab: Read Inbox -> Mark Read in EWS -> Schedule Meeting from Mail -> Send Email!
    await page.getByTestId("nav-tab-mail").click();
    await page.waitForSelector('[data-testid="mail-panel"]', { timeout: 8_000 });
    const firstMailItem = page.locator('[data-testid^="mail-item-"]').first();
    await firstMailItem.waitFor({ state: "visible", timeout: 8_000 });
    await firstMailItem.click();
    await page.waitForSelector('[data-testid="mail-reader"]', { timeout: 5_000 });
    await page.waitForTimeout(400);

    assert(
      ews.state.calls.some((c) => c.op === "MarkMailRead" && c.isRead === true),
      "Reading an unread email must call EWS UpdateItem (IsRead=true)",
    );

    const mailReaderShot = path.join(OUT_DIR, "04-mail-inbox-reader.png");
    await page.screenshot({ path: mailReaderShot });
    results.screenshots.push(mailReaderShot);

    // Test "Назначить встречу" shortcut from email
    await page.getByTestId("mail-schedule-meeting-btn").click();
    await page.waitForSelector('[data-testid="meeting-modal"]', { timeout: 5_000 });
    const prefilledTitle = await page.getByTestId("meeting-modal-title").inputValue();
    assert(
      prefilledTitle.includes("Обсуждение бюджета 2027"),
      `Expected meeting title prefilled from email subject, got "${prefilledTitle}"`,
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector('[data-testid="meeting-modal"]', {
      state: "detached",
      timeout: 5_000,
    });

    // Compose & send email via Exchange EWS
    await page.getByTestId("mail-compose-btn").click();
    await page.waitForSelector('[data-testid="mail-compose-form"]', { timeout: 5_000 });
    await page.getByTestId("mail-compose-to").fill("director@company.local");
    await page.getByTestId("mail-compose-subject").fill("Re: Презентация готова");
    await page.getByTestId("mail-compose-body").fill("Мария, презентацию подготовил, встреча в календаре.");
    await page.getByTestId("mail-compose-send-btn").click();
    await page.waitForSelector('[data-testid="mail-compose-form"]', {
      state: "detached",
      timeout: 8_000,
    });

    assert(
      ews.state.calls.some(
        (c) =>
          c.op === "SendMail" &&
          c.toEmail === "director@company.local" &&
          c.subject === "Re: Презентация готова",
      ),
      "Mock EWS must receive SendMail CreateItem",
    );

    await page.getByTestId("mail-folder-sentitems").click();
    await page.waitForSelector('text="Re: Презентация готова"', { timeout: 8_000 });
    await page.locator('[data-testid^="mail-item-"]').first().click();
    await page.waitForSelector('[data-testid="mail-reader"]', { timeout: 5_000 });
    const mailSentShot = path.join(OUT_DIR, "05-mail-sent.png");
    await page.screenshot({ path: mailSentShot });
    results.screenshots.push(mailSentShot);

    results.checks.exchangeMailReadAndSend = {
      pass: true,
      markedReadInEws: true,
      scheduleMeetingFromMailPrefilled: true,
      sentViaEwsAndCachedInSentItems: true,
    };

    assert(
      results.consoleErrors.length === 0,
      `Unexpected console errors: ${results.consoleErrors.join(" | ")}`,
    );

    results.allPassed = true;
    results.finishedAt = new Date().toISOString();
    console.log(JSON.stringify(results, null, 2));
  } finally {
    await browser.close().catch(() => {});
    ews.server.close();
  }
}

main().catch((err) => {
  console.error("E2E EXCHANGE OUTLOOK FAILED:", err);
  process.exit(1);
});
