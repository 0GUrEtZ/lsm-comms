import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { chromium } from "playwright-core";

const WEB_URL = process.env.E2E_WEB_URL || "http://localhost:5173";
const API_BASE = process.env.E2E_API_URL || "http://127.0.0.1:4000";
const CHROME_PATH =
  process.env.E2E_CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const OUT_DIR = process.env.E2E_OUT_DIR || path.resolve(process.cwd(), "tmp-e2e-scheduling");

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

function extractAllBlocks(xml, localName) {
  const re = new RegExp(
    `<(?:[a-zA-Z0-9_-]+:)?${localName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${localName}>`,
    "g",
  );
  const out = [];
  let m;
  while ((m = re.exec(xml)) !== null) out.push(m[0]);
  return out;
}

function extractTag(xml, name) {
  const re = new RegExp(
    `<(?:[a-zA-Z0-9_-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${name}>`,
  );
  const m = re.exec(xml);
  return m ? m[1].trim() : null;
}

function getNextWeekdayDate() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + 1);
  while (d.getDay() === 0 || d.getDay() === 6) {
    d.setDate(d.getDate() + 1);
  }
  return d;
}

function toLocalDateStr(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function localTimeToUtcNoZ(baseDate, hour, minute = 0) {
  const dt = new Date(
    baseDate.getFullYear(),
    baseDate.getMonth(),
    baseDate.getDate(),
    hour,
    minute,
    0,
  );
  return dt.toISOString().slice(0, 19);
}

function buildMergedFreeBusyString(windowStartIso, busyRangesMs, intervalMinutes = 30, count = 48) {
  const startMs = Date.parse(windowStartIso.endsWith("Z") ? windowStartIso : `${windowStartIso}Z`);
  const stepMs = intervalMinutes * 60_000;
  let out = "";
  for (let i = 0; i < count; i++) {
    const s = startMs + i * stepMs;
    const e = s + stepMs;
    const hit = busyRangesMs.find((r) => r.startMs < e && r.endMs > s);
    out += hit ? hit.code : "0";
  }
  return out;
}

function startMockEwsAvailabilityServer({ targetDate, aliceEmail, bobEmail, carolEmail }) {
  const state = {
    calls: [],
    availabilityRequests: [],
    resolveNamesQueries: [],
    createdCalendarInvites: [],
  };

  let nextId = 1;

  const galDirectory = [
    {
      email: "d.sokolov@company.local",
      displayName: "Дмитрий Соколов",
      jobTitle: "Ведущий архитектор",
      department: "Архитектура",
      company: "ООО ЛСМ",
      mailboxType: "Mailbox",
    },
    {
      email: "room-402@company.local",
      displayName: "Переговорная 402",
      jobTitle: "Конференц-зал (12 мест)",
      department: "4 этаж",
      company: "ООО ЛСМ",
      mailboxType: "Mailbox",
    },
  ];

  const personalContacts = [
    {
      email: "elena@partner.org",
      displayName: "Елена Партнёр",
      jobTitle: "Руководитель проекта",
      department: "Подрядчик",
      company: "Партнёр Софт",
    },
  ];

  const carolStartMs = new Date(
    targetDate.getFullYear(),
    targetDate.getMonth(),
    targetDate.getDate(),
    13,
    0,
    0,
  ).getTime();
  const carolEndMs = new Date(
    targetDate.getFullYear(),
    targetDate.getMonth(),
    targetDate.getDate(),
    14,
    0,
    0,
  ).getTime();

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const authHeader = req.headers.authorization || "";
      if (!authHeader.startsWith("Basic ")) {
        res.writeHead(401, { "WWW-Authenticate": 'Basic realm="Exchange"' });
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
        state.calls.push("GetFolder");
        sendSoap(`
          <m:GetFolderResponse>
            <m:ResponseMessages>
              <m:GetFolderResponseMessage ResponseClass="Success">
                <m:Folders>
                  <t:CalendarFolder><t:DisplayName>Календарь Exchange</t:DisplayName></t:CalendarFolder>
                  <t:Folder><t:DisplayName>Входящие</t:DisplayName><t:UnreadCount>0</t:UnreadCount></t:Folder>
                </m:Folders>
              </m:GetFolderResponseMessage>
            </m:ResponseMessages>
          </m:GetFolderResponse>`);
        return;
      }

      if (rawBody.includes("GetUserAvailabilityRequest")) {
        // Guard against the real Exchange ErrorInvalidTimeZone bug:
        // require TimeZoneContext Id="UTC" header (or valid non-overlapping legacy TimeZone)
        const hasUtcHeader =
          rawBody.includes("TimeZoneContext") && rawBody.includes('Id="UTC"');
        const hasBadLegacyTz =
          rawBody.includes("<t:StandardTime>") &&
          rawBody.includes("<t:DaylightTime>") &&
          extractTag(extractAllBlocks(rawBody, "StandardTime")[0] || "", "Month") ===
            extractTag(extractAllBlocks(rawBody, "DaylightTime")[0] || "", "Month");
        if (!hasUtcHeader || hasBadLegacyTz) {
          res.writeHead(500, { "Content-Type": "text/xml; charset=utf-8" });
          res.end(
            `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><s:Fault><faultstring>The specified time zone isn't valid.</faultstring></s:Fault></s:Body></s:Envelope>`,
          );
          return;
        }

        const mailboxBlocks = extractAllBlocks(rawBody, "MailboxData");
        const requestedEmails = mailboxBlocks
          .map((b) => (extractTag(b, "Address") || "").toLowerCase())
          .filter(Boolean);
        const windowStart = extractTag(rawBody, "StartTime") || "";
        const interval = Number(extractTag(rawBody, "MergedFreeBusyIntervalInMinutes") || 30);

        state.calls.push("GetUserAvailability");
        state.availabilityRequests.push({ emails: requestedEmails, windowStart, interval });

        const workingHoursXml = `
          <t:WorkingHours>
            <t:WorkingPeriodArray>
              <t:WorkingPeriod>
                <t:DayOfWeek>Monday Tuesday Wednesday Thursday Friday</t:DayOfWeek>
                <t:StartTimeInMinutes>540</t:StartTimeInMinutes>
                <t:EndTimeInMinutes>1080</t:EndTimeInMinutes>
              </t:WorkingPeriod>
            </t:WorkingPeriodArray>
          </t:WorkingHours>`;

        const responsesXml = requestedEmails
          .map((email) => {
            if (email === aliceEmail.toLowerCase()) {
              return `
                <m:FreeBusyResponse>
                  <m:ResponseMessage ResponseClass="Success">
                    <m:ResponseCode>NoError</m:ResponseCode>
                  </m:ResponseMessage>
                  <m:FreeBusyView>
                    <t:FreeBusyViewType>DetailedMerged</t:FreeBusyViewType>
                    <t:CalendarEventArray>
                      <t:CalendarEvent>
                        <t:StartTime>${localTimeToUtcNoZ(targetDate, 10, 0)}</t:StartTime>
                        <t:EndTime>${localTimeToUtcNoZ(targetDate, 11, 0)}</t:EndTime>
                        <t:BusyType>Busy</t:BusyType>
                        <t:CalendarEventDetails>
                          <t:Subject>Ревью архитектуры (Outlook)</t:Subject>
                          <t:Location>Переговорная B</t:Location>
                          <t:IsPrivate>false</t:IsPrivate>
                        </t:CalendarEventDetails>
                      </t:CalendarEvent>
                    </t:CalendarEventArray>
                    ${workingHoursXml}
                  </m:FreeBusyView>
                </m:FreeBusyResponse>`;
            }

            if (email === bobEmail.toLowerCase()) {
              return `
                <m:FreeBusyResponse>
                  <m:ResponseMessage ResponseClass="Success">
                    <m:ResponseCode>NoError</m:ResponseCode>
                  </m:ResponseMessage>
                  <m:FreeBusyView>
                    <t:FreeBusyViewType>DetailedMerged</t:FreeBusyViewType>
                    <t:CalendarEventArray>
                      <t:CalendarEvent>
                        <t:StartTime>${localTimeToUtcNoZ(targetDate, 11, 0)}</t:StartTime>
                        <t:EndTime>${localTimeToUtcNoZ(targetDate, 13, 0)}</t:EndTime>
                        <t:BusyType>OOF</t:BusyType>
                        <t:CalendarEventDetails>
                          <t:Subject>Выезд к клиенту</t:Subject>
                          <t:Location>Внешний офис</t:Location>
                          <t:IsPrivate>false</t:IsPrivate>
                        </t:CalendarEventDetails>
                      </t:CalendarEvent>
                      <t:CalendarEvent>
                        <t:StartTime>${localTimeToUtcNoZ(targetDate, 14, 0)}</t:StartTime>
                        <t:EndTime>${localTimeToUtcNoZ(targetDate, 15, 0)}</t:EndTime>
                        <t:BusyType>Tentative</t:BusyType>
                        <t:CalendarEventDetails>
                          <t:Subject>Секретный медосмотр</t:Subject>
                          <t:Location>Клиника</t:Location>
                          <t:IsPrivate>true</t:IsPrivate>
                        </t:CalendarEventDetails>
                      </t:CalendarEvent>
                    </t:CalendarEventArray>
                    ${workingHoursXml}
                  </m:FreeBusyView>
                </m:FreeBusyResponse>`;
            }

            if (email === carolEmail.toLowerCase()) {
              // FreeBusy-only mailbox (no CalendarEventArray, only MergedFreeBusy string!)
              const merged = buildMergedFreeBusyString(
                windowStart,
                [{ startMs: carolStartMs, endMs: carolEndMs, code: "2" }],
                interval,
                48,
              );
              return `
                <m:FreeBusyResponse>
                  <m:ResponseMessage ResponseClass="Success">
                    <m:ResponseCode>NoError</m:ResponseCode>
                  </m:ResponseMessage>
                  <m:FreeBusyView>
                    <t:FreeBusyViewType>MergedOnly</t:FreeBusyViewType>
                    <t:MergedFreeBusy>${merged}</t:MergedFreeBusy>
                    ${workingHoursXml}
                  </m:FreeBusyView>
                </m:FreeBusyResponse>`;
            }

            if (email === "room-402@company.local") {
              return `
                <m:FreeBusyResponse>
                  <m:ResponseMessage ResponseClass="Success">
                    <m:ResponseCode>NoError</m:ResponseCode>
                  </m:ResponseMessage>
                  <m:FreeBusyView>
                    <t:FreeBusyViewType>DetailedMerged</t:FreeBusyViewType>
                    <t:CalendarEventArray>
                      <t:CalendarEvent>
                        <t:StartTime>${localTimeToUtcNoZ(targetDate, 10, 0)}</t:StartTime>
                        <t:EndTime>${localTimeToUtcNoZ(targetDate, 12, 0)}</t:EndTime>
                        <t:BusyType>Busy</t:BusyType>
                        <t:CalendarEventDetails>
                          <t:Subject>Бронь переговорной 402</t:Subject>
                          <t:Location>4 этаж</t:Location>
                          <t:IsPrivate>false</t:IsPrivate>
                        </t:CalendarEventDetails>
                      </t:CalendarEvent>
                    </t:CalendarEventArray>
                    ${workingHoursXml}
                  </m:FreeBusyView>
                </m:FreeBusyResponse>`;
            }

            if (email === "d.sokolov@company.local") {
              return `
                <m:FreeBusyResponse>
                  <m:ResponseMessage ResponseClass="Success">
                    <m:ResponseCode>NoError</m:ResponseCode>
                  </m:ResponseMessage>
                  <m:FreeBusyView>
                    <t:FreeBusyViewType>DetailedMerged</t:FreeBusyViewType>
                    <t:CalendarEventArray>
                      <t:CalendarEvent>
                        <t:StartTime>${localTimeToUtcNoZ(targetDate, 12, 0)}</t:StartTime>
                        <t:EndTime>${localTimeToUtcNoZ(targetDate, 13, 0)}</t:EndTime>
                        <t:BusyType>Busy</t:BusyType>
                        <t:CalendarEventDetails>
                          <t:Subject>Архсовет (только Outlook)</t:Subject>
                          <t:Location>Outlook</t:Location>
                          <t:IsPrivate>false</t:IsPrivate>
                        </t:CalendarEventDetails>
                      </t:CalendarEvent>
                    </t:CalendarEventArray>
                    ${workingHoursXml}
                  </m:FreeBusyView>
                </m:FreeBusyResponse>`;
            }

            return `
              <m:FreeBusyResponse>
                <m:ResponseMessage ResponseClass="Error">
                  <m:MessageText>Почтовый ящик не найден в каталоге Exchange</m:MessageText>
                  <m:ResponseCode>ErrorMailRecipientNotFound</m:ResponseCode>
                </m:ResponseMessage>
              </m:FreeBusyResponse>`;
          })
          .join("");

        sendSoap(`
          <m:GetUserAvailabilityResponse>
            <m:FreeBusyResponseArray>
              ${responsesXml}
            </m:FreeBusyResponseArray>
          </m:GetUserAvailabilityResponse>`);
        return;
      }

      if (rawBody.includes("ResolveNames")) {
        const q = (extractTag(rawBody, "UnresolvedEntry") || "").trim().toLowerCase();
        state.calls.push("ResolveNames");
        state.resolveNamesQueries.push(q);
        const matches = galDirectory.filter(
          (c) =>
            c.displayName.toLowerCase().includes(q) ||
            c.email.toLowerCase().includes(q) ||
            c.department.toLowerCase().includes(q) ||
            c.jobTitle.toLowerCase().includes(q),
        );
        if (matches.length === 0) {
          sendSoap(`
            <m:ResolveNamesResponse>
              <m:ResponseMessages>
                <m:ResolveNamesResponseMessage ResponseClass="Error">
                  <m:MessageText>No results were found.</m:MessageText>
                  <m:ResponseCode>ErrorNameResolutionNoResults</m:ResponseCode>
                </m:ResolveNamesResponseMessage>
              </m:ResponseMessages>
            </m:ResolveNamesResponse>`);
          return;
        }
        const resXml = matches
          .map(
            (c) => `
            <t:Resolution>
              <t:Mailbox>
                <t:Name>${escapeXml(c.displayName)}</t:Name>
                <t:EmailAddress>${escapeXml(c.email)}</t:EmailAddress>
                <t:RoutingType>SMTP</t:RoutingType>
                <t:MailboxType>${escapeXml(c.mailboxType)}</t:MailboxType>
              </t:Mailbox>
              <t:Contact>
                <t:DisplayName>${escapeXml(c.displayName)}</t:DisplayName>
                <t:CompanyName>${escapeXml(c.company)}</t:CompanyName>
                <t:Department>${escapeXml(c.department)}</t:Department>
                <t:JobTitle>${escapeXml(c.jobTitle)}</t:JobTitle>
              </t:Contact>
            </t:Resolution>`,
          )
          .join("");
        sendSoap(`
          <m:ResolveNamesResponse>
            <m:ResponseMessages>
              <m:ResolveNamesResponseMessage ResponseClass="${matches.length > 1 ? "Warning" : "Success"}">
                <m:ResponseCode>${matches.length > 1 ? "ErrorNameResolutionMultipleResults" : "NoError"}</m:ResponseCode>
                <m:ResolutionSet TotalItemsInView="${matches.length}" IncludesLastItemInRange="true">
                  ${resXml}
                </m:ResolutionSet>
              </m:ResolveNamesResponseMessage>
            </m:ResponseMessages>
          </m:ResolveNamesResponse>`);
        return;
      }

      if (rawBody.includes("FindItem") && rawBody.includes('Id="contacts"')) {
        state.calls.push("FindContacts");
        const itemsXml = personalContacts
          .map(
            (c) => `
            <t:Contact>
              <t:DisplayName>${escapeXml(c.displayName)}</t:DisplayName>
              <t:CompanyName>${escapeXml(c.company)}</t:CompanyName>
              <t:Department>${escapeXml(c.department)}</t:Department>
              <t:JobTitle>${escapeXml(c.jobTitle)}</t:JobTitle>
              <t:EmailAddresses>
                <t:Entry Key="EmailAddress1">SMTP:${escapeXml(c.email)}</t:Entry>
              </t:EmailAddresses>
            </t:Contact>`,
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
        state.calls.push("FindItem");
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

      if (rawBody.includes("FindFolder")) {
        state.calls.push("FindFolder");
        sendSoap(`
          <m:FindFolderResponse>
            <m:ResponseMessages>
              <m:FindFolderResponseMessage ResponseClass="Success">
                <m:RootFolder><t:Folders /></m:RootFolder>
              </m:FindFolderResponseMessage>
            </m:ResponseMessages>
          </m:FindFolderResponse>`);
        return;
      }

      if (rawBody.includes("CreateItem")) {
        state.calls.push("CreateItem");
        const id = `ews-sa-cal-${nextId++}`;
        const sendMode = /SendMeetingInvitations="([^"]+)"/.exec(rawBody)?.[1] || "";
        const attendeeBlocks = extractAllBlocks(rawBody, "Attendee");
        const attendeeEmails = attendeeBlocks
          .map((b) => (extractTag(b, "EmailAddress") || "").toLowerCase())
          .filter(Boolean);
        state.createdCalendarInvites.push({
          id,
          subject: extractTag(rawBody, "Subject") || "",
          sendMode,
          attendeeEmails,
        });
        sendSoap(`
          <m:CreateItemResponse>
            <m:ResponseMessages>
              <m:CreateItemResponseMessage ResponseClass="Success">
                <m:Items><t:CalendarItem><t:ItemId Id="${id}" ChangeKey="ck-${nextId}" /></t:CalendarItem></m:Items>
              </m:CreateItemResponseMessage>
            </m:ResponseMessages>
          </m:CreateItemResponse>`);
        return;
      }

      if (rawBody.includes("UpdateItem")) {
        state.calls.push("UpdateItem");
        sendSoap(`
          <m:UpdateItemResponse>
            <m:ResponseMessages>
              <m:UpdateItemResponseMessage ResponseClass="Success">
                <m:Items><t:CalendarItem><t:ItemId Id="ews-sa-cal-1" ChangeKey="ck-upd-${nextId++}" /></t:CalendarItem></m:Items>
              </m:UpdateItemResponseMessage>
            </m:ResponseMessages>
          </m:UpdateItemResponse>`);
        return;
      }

      res.writeHead(200, { "Content-Type": "text/xml; charset=utf-8" });
      res.end("<s:Envelope xmlns:s='http://schemas.xmlsoap.org/soap/envelope/'><s:Body /></s:Envelope>");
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

async function main() {
  const runTag = Date.now();
  const targetDate = getNextWeekdayDate();
  const targetDateStr = toLocalDateStr(targetDate);
  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  const aliceEmail = `alice_sa_${runTag}@company.local`;
  const bobEmail = `bob_sa_${runTag}@company.local`;
  const carolEmail = `carol_sa_${runTag}@company.local`;

  const ews = await startMockEwsAvailabilityServer({
    targetDate,
    aliceEmail,
    bobEmail,
    carolEmail,
  });

  const results = {
    startedAt: new Date().toISOString(),
    targetDateStr,
    browserTz,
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
    // 1. Register 3 employees via API
    const regAlice = await apiJson(`${API_BASE}/api/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: aliceEmail,
        password: "Password123!",
        displayName: "Алиса Организатор",
      }),
    });
    const regBob = await apiJson(`${API_BASE}/api/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: bobEmail,
        password: "Password123!",
        displayName: "Борис Инженер",
      }),
    });
    const regCarol = await apiJson(`${API_BASE}/api/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: carolEmail,
        password: "Password123!",
        displayName: "Карина Дизайнер",
      }),
    });
    assert(regAlice.status === 201 && regBob.status === 201 && regCarol.status === 201, "All 3 users must register");

    const aliceToken = regAlice.json.token;
    const bobToken = regBob.json.token;
    const bobId = regBob.json.user.id;
    const carolId = regCarol.json.user.id;

    // 2. Create a PRIVATE LSM.Comms meeting for Bob at 15:00-16:00 (Alice is NOT invited)
    const bobLsmStart = new Date(
      targetDate.getFullYear(),
      targetDate.getMonth(),
      targetDate.getDate(),
      15,
      0,
      0,
    );
    const bobMeetingRes = await apiJson(`${API_BASE}/api/v1/meetings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${bobToken}`,
      },
      body: JSON.stringify({
        title: "Конфиденциальный 1-на-1 Бориса",
        scheduledAt: bobLsmStart.toISOString(),
        durationMinutes: 60,
        timezone: browserTz,
        participantIds: [],
      }),
    });
    assert(bobMeetingRes.status === 201, `Bob meeting creation failed: ${bobMeetingRes.text}`);

    // 3. Connect Alice's Exchange account to Mock EWS server
    const connectRes = await apiJson(`${API_BASE}/api/v1/exchange/account`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${aliceToken}`,
      },
      body: JSON.stringify({
        ewsUrl: ews.url,
        email: aliceEmail,
        username: "CORP\\alice",
        password: "ExchangePass123!",
        authType: "basic",
        allowSelfSignedTls: true,
        syncCalendarEnabled: true,
        pushMeetingsEnabled: true,
        syncMailEnabled: false,
      }),
    });
    assert(connectRes.status === 200, `Exchange connect failed: ${connectRes.text}`);

    // 4. Direct API verification of POST /api/v1/calendar/availability
    const dayStart = new Date(
      targetDate.getFullYear(),
      targetDate.getMonth(),
      targetDate.getDate(),
      0,
      0,
      0,
    );
    const dayEnd = new Date(
      targetDate.getFullYear(),
      targetDate.getMonth(),
      targetDate.getDate() + 1,
      0,
      0,
      0,
    );
    const proposed11 = new Date(
      targetDate.getFullYear(),
      targetDate.getMonth(),
      targetDate.getDate(),
      11,
      0,
      0,
    );

    const availApi = await apiJson(`${API_BASE}/api/v1/calendar/availability`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${aliceToken}`,
      },
      body: JSON.stringify({
        from: dayStart.toISOString(),
        to: dayEnd.toISOString(),
        userIds: [bobId, carolId],
        emails: ["room-402@company.local", "ghost@external.org"],
        includeOrganizer: true,
        durationMinutes: 60,
        slotStepMinutes: 30,
        timezone: browserTz,
        proposedStartAt: proposed11.toISOString(),
        forceRefresh: true,
      }),
    });
    assert(availApi.status === 200, `Availability API failed: ${availApi.status} ${availApi.text}`);
    const avail = availApi.json;
    assert(avail.ewsUsed === true, "Expected ewsUsed=true");
    assert(avail.attendees.length === 5, `Expected 5 attendees, got ${avail.attendees.length}`);
    assert(
      avail.proposedSummary.conflictCount === 2,
      `Expected 2 conflicts at 11:00 (Bob OOF + room-402 Busy), got ${JSON.stringify(avail.proposedSummary)}`,
    );

    const bobAtt = avail.attendees.find((a) => a.userId === bobId);
    const carolAtt = avail.attendees.find((a) => a.userId === carolId);
    const roomAtt = avail.attendees.find((a) => a.email === "room-402@company.local");
    const ghostAtt = avail.attendees.find((a) => a.email === "ghost@external.org");

    assert(bobAtt.selectedSlotStatus === "oof", `Bob should be oof at 11:00, got ${bobAtt.selectedSlotStatus}`);
    const bobPrivateEws = bobAtt.blocks.find((b) => b.source === "exchange_ews" && b.busyType === "tentative");
    assert(
      bobPrivateEws && bobPrivateEws.isPrivate === true && bobPrivateEws.subject === null,
      `Bob's private EWS event must be redacted: ${JSON.stringify(bobPrivateEws)}`,
    );
    const bobPrivateLsm = bobAtt.blocks.find((b) => b.source === "lsm");
    assert(
      bobPrivateLsm && bobPrivateLsm.isPrivate === true && bobPrivateLsm.subject === null,
      `Bob's private LSM meeting must not leak title to Alice: ${JSON.stringify(bobPrivateLsm)}`,
    );
    assert(
      carolAtt.blocks.some((b) => b.source === "exchange_ews" && b.busyType === "busy"),
      `Carol's MergedFreeBusy-only fallback must decode Busy block: ${JSON.stringify(carolAtt.blocks)}`,
    );
    assert(roomAtt.selectedSlotStatus === "busy", `room-402 should be busy at 11:00`);
    assert(
      ghostAtt.selectedSlotStatus === "no_data" && Boolean(ghostAtt.ewsError),
      `ghost@external.org should gracefully return no_data with ewsError`,
    );
    assert(
      avail.suggestedSlots.some((s) => s.allFree && s.withinWorkingHours),
      "Suggested slots must find at least one 100% free working-hours slot",
    );

    results.checks.apiFreeBusyMergeAndPrivacy = {
      pass: true,
      ewsUsed: avail.ewsUsed,
      attendeeCount: avail.attendees.length,
      conflictsAt11: avail.proposedSummary.conflictCount,
      bobPrivateEwsRedacted: true,
      bobPrivateLsmRedacted: true,
      carolMergedFreeBusyDecoded: true,
      externalRoomChecked: true,
      unknownMailboxPartialErrorHandled: true,
      freeSuggestedSlotsCount: avail.suggestedSlots.filter((s) => s.allFree).length,
    };

    // 4b. Direct API verification of Exchange Address Book (GAL ResolveNames + Personal Contacts)
    const galRes = await apiJson(
      `${API_BASE}/api/v1/exchange/contacts?q=${encodeURIComponent("Соколов")}`,
      { headers: { authorization: `Bearer ${aliceToken}` } },
    );
    assert(
      galRes.status === 200 &&
        galRes.json.exchangeConnected === true &&
        galRes.json.contacts.some(
          (c) =>
            c.email === "d.sokolov@company.local" &&
            c.displayName === "Дмитрий Соколов" &&
            c.source === "exchange_gal",
        ),
      `GAL ResolveNames should return Dmitry Sokolov: ${galRes.text}`,
    );

    const personalContactsRes = await apiJson(`${API_BASE}/api/v1/exchange/contacts`, {
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    assert(
      personalContactsRes.status === 200 &&
        personalContactsRes.json.contacts.some(
          (c) => c.email === "elena@partner.org" && c.source === "exchange_contacts",
        ),
      `Personal Outlook contacts should return elena@partner.org: ${personalContactsRes.text}`,
    );

    results.checks.exchangeAddressBookApi = {
      pass: true,
      galResolvedSokolov: true,
      personalContactsLoaded: true,
    };

    // 5. Open Browser as Alice
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 920 } });
    const page = await ctx.newPage();
    page.on("console", (msg) => {
      if (msg.type() === "error") results.consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => results.consoleErrors.push(`PAGEERROR: ${err.message}`));

    await page.goto(WEB_URL, { waitUntil: "networkidle" });
    await page.getByPlaceholder("name@company.local").fill(aliceEmail);
    await page.getByTestId("auth-password").fill("Password123!");
    await page.getByRole("button", { name: "Войти" }).click();
    await page.waitForSelector('[data-testid="nav-tab-calendar"]', { timeout: 10_000 });

    await page.getByTestId("nav-tab-calendar").click();
    await page.waitForSelector('[data-testid="calendar-create-meeting-btn"]', { timeout: 8_000 });

    // 6. Test MeetingModal: Details tab live conflict strip + Outlook Scheduling Assistant tab
    await page.getByTestId("calendar-create-meeting-btn").click();
    await page.waitForSelector('[data-testid="meeting-modal"]', { timeout: 5_000 });

    const meetingTitle = `Квартальное планирование SA ${runTag % 10000}`;
    await page.getByTestId("meeting-modal-title").fill(meetingTitle);
    await page.getByTestId("meeting-modal-date").fill(targetDateStr);
    await page.getByTestId("meeting-modal-time").fill("11:00");
    await page.getByTestId(`meeting-modal-participant-${bobId}`).click();
    await page.getByTestId(`meeting-modal-participant-${carolId}`).click();

    // Add Outlook-only colleague (NOT registered in LSM.Comms!) via Exchange GAL autocomplete on Details tab!
    await page.getByTestId("meeting-modal-exchange-contact-input").fill("Соколов");
    await page.waitForSelector('[data-testid="exchange-contact-option-d.sokolov@company.local"]', {
      timeout: 8_000,
    });
    await page.getByTestId("exchange-contact-option-d.sokolov@company.local").click();
    await page.waitForSelector('[data-testid="meeting-modal-external-chip-d.sokolov@company.local"]', {
      timeout: 5_000,
    });

    // Wait for conflict badge on Details tab
    await page.waitForSelector('[data-testid="availability-status-strip"]', { timeout: 8_000 });
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="availability-status-strip"]');
        return el && el.textContent && el.textContent.includes("Конфликт в расписании");
      },
      { timeout: 8_000 },
    );

    await page.getByTestId("availability-status-strip").scrollIntoViewIfNeeded();
    const shot1 = path.join(OUT_DIR, "01-meeting-modal-conflict-strip.png");
    await page.screenshot({ path: shot1 });
    results.screenshots.push(shot1);

    // Jump into Scheduling Assistant tab — verify d.sokolov@company.local is already synced from Details tab!
    await page.getByTestId("open-scheduling-assistant-btn").click();
    await page.waitForSelector('[data-testid="scheduling-assistant"]', { timeout: 5_000 });
    await page.waitForSelector('[data-testid="sa-ews-live-badge"]', { timeout: 8_000 });
    await page.waitForSelector('[data-testid="sa-attendee-row-d.sokolov@company.local"]', {
      timeout: 8_000,
    });

    // Add external Exchange meeting room via Exchange GAL search ("Переговорн") inside Scheduling Assistant!
    await page.getByTestId("sa-external-email-input").fill("Переговорн");
    await page.waitForSelector('[data-testid="exchange-contact-option-room-402@company.local"]', {
      timeout: 8_000,
    });
    await page.getByTestId("exchange-contact-option-room-402@company.local").click();
    await page.waitForSelector('[data-testid="sa-attendee-row-room-402@company.local"]', {
      timeout: 8_000,
    });
    await page.waitForTimeout(400);

    const conflictSummaryText = await page.getByTestId("sa-selected-summary").textContent();
    assert(
      conflictSummaryText && conflictSummaryText.includes("Конфликт у 2 из 5"),
      `Expected "Конфликт у 2 из 5", got "${conflictSummaryText}"`,
    );

    const shot2 = path.join(OUT_DIR, "02-scheduling-assistant-conflict-grid.png");
    await page.screenshot({ path: shot2 });
    results.screenshots.push(shot2);

    // Click Auto-pick ("Автоподбор") -> picks a 100% free slot for ALL 5 (incl. Outlook-only Sokolov & room-402)
    await page.getByTestId("sa-find-free-btn").click();
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="sa-selected-summary"]');
        return el && el.textContent && el.textContent.includes("Все 5 участников свободны");
      },
      { timeout: 8_000 },
    );

    const pickedTime = await page.getByTestId("sa-time-input").inputValue();
    assert(pickedTime !== "11:00", `Auto-pick should move away from conflicting 11:00, got ${pickedTime}`);

    const shot3 = path.join(OUT_DIR, "03-scheduling-assistant-free-slot-picked.png");
    await page.screenshot({ path: shot3 });
    results.screenshots.push(shot3);

    // Submit meeting directly from Scheduling Assistant tab
    await page.getByTestId("meeting-modal-submit").click();
    await page.waitForSelector('[data-testid="meeting-modal"]', {
      state: "detached",
      timeout: 10_000,
    });

    // Verify Exchange CreateItem actually sent invites to BOTH Outlook-only addresses!
    const createdEwsInvite = ews.state.createdCalendarInvites.find(
      (c) => c.subject === meetingTitle,
    );
    assert(
      createdEwsInvite &&
        createdEwsInvite.sendMode === "SendToAllAndSaveCopy" &&
        createdEwsInvite.attendeeEmails.includes("d.sokolov@company.local") &&
        createdEwsInvite.attendeeEmails.includes("room-402@company.local"),
      `Exchange CreateItem must invite Outlook-only attendees: ${JSON.stringify(createdEwsInvite)}`,
    );

    results.checks.meetingModalSchedulingAssistant = {
      pass: true,
      conflictDetectedOnDetailsTab: true,
      sokolovAddedViaExchangeGalOnDetailsTab: true,
      roomAddedViaExchangeGalInAssistant: true,
      autoPickedFreeTime: pickedTime,
      meetingCreatedFromAssistant: true,
      ewsInvitedOutlookOnlyAttendees: createdEwsInvite.attendeeEmails,
    };

    // 7. Test Standalone Calendar "Помощник" view mode
    await page.getByTestId("calendar-view-assistant").click();
    await page.waitForSelector('[data-testid="scheduling-assistant"]', { timeout: 5_000 });
    await page.getByTestId("sa-date-input").fill(targetDateStr);
    await page.getByTestId("sa-add-participant-search").fill(bobEmail);
    await page.getByTestId(`sa-add-user-${bobId}`).click();
    await page.getByTestId("sa-add-participant-search").fill(carolEmail);
    await page.getByTestId(`sa-add-user-${carolId}`).click();

    await page.waitForSelector(`[data-testid="sa-attendee-row-${bobId}"]`, { timeout: 8_000 });
    await page.getByTestId("sa-slot-16:00").click();
    await page.waitForTimeout(400);

    const shot4 = path.join(OUT_DIR, "04-calendar-standalone-assistant.png");
    await page.screenshot({ path: shot4 });
    results.screenshots.push(shot4);

    // Click "Создать встречу" from standalone assistant -> verify MeetingModal opens prefilled!
    await page.getByTestId("sa-create-meeting-btn").click();
    await page.waitForSelector('[data-testid="meeting-modal"]', { timeout: 5_000 });
    const prefilledTime = await page.getByTestId("meeting-modal-time").inputValue();
    assert(prefilledTime === "16:00", `Expected prefilled time 16:00, got ${prefilledTime}`);
    await page.keyboard.press("Escape");
    await page.waitForSelector('[data-testid="meeting-modal"]', {
      state: "detached",
      timeout: 5_000,
    });

    results.checks.standaloneCalendarAssistant = {
      pass: true,
      timelineSlotClicked: "16:00",
      prefilledMeetingModalTime: prefilledTime,
    };

    // 8. Test Reschedule Modal live conflict check + quick free slot
    await page.getByTestId("calendar-view-agenda").click();
    const meetingsApi = await apiJson(`${API_BASE}/api/v1/meetings`, {
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    const createdMeeting = meetingsApi.json.meetings.find((m) => m.title === meetingTitle);
    assert(createdMeeting, "Created meeting must exist");
    assert(
      Array.isArray(createdMeeting.externalAttendeeEmails) &&
        createdMeeting.externalAttendeeEmails.includes("d.sokolov@company.local") &&
        createdMeeting.externalAttendeeEmails.includes("room-402@company.local"),
      `Created meeting must store externalAttendeeEmails: ${JSON.stringify(createdMeeting.externalAttendeeEmails)}`,
    );

    // Verify .ics export includes Outlook-only attendees as ATTENDEE lines
    const icsRes = await fetch(`${API_BASE}/api/v1/meetings/${createdMeeting.id}/ics`, {
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    const icsText = await icsRes.text();
    assert(
      icsRes.status === 200 &&
        icsText.includes("mailto:d.sokolov@company.local") &&
        icsText.includes("mailto:room-402@company.local"),
      "Single meeting .ics must contain ATTENDEE lines for Outlook-only emails",
    );

    const agendaItem = page.locator(`[data-testid="calendar-agenda-event-${createdMeeting.id}"]`).first();
    await agendaItem.waitFor({ state: "visible", timeout: 8_000 });
    await agendaItem.click();
    await page.waitForSelector('[data-testid="calendar-detail-external-attendee-d.sokolov@company.local"]', {
      timeout: 5_000,
    });
    await page.waitForSelector('[data-testid="calendar-detail-external-attendee-room-402@company.local"]', {
      timeout: 5_000,
    });
    await page.waitForSelector('[data-testid="calendar-detail-reschedule-btn"]', { timeout: 5_000 });
    await page.getByTestId("calendar-detail-reschedule-btn").click();
    await page.waitForSelector('[data-testid="calendar-reschedule-modal"]', { timeout: 5_000 });

    // Move reschedule time to 12:00 (conflict with Bob's OOF AND Outlook-only Dmitry Sokolov's 12:00-13:00 Busy!)
    await page.getByTestId("reschedule-time").fill("12:00");
    await page.waitForFunction(
      () => {
        const modal = document.querySelector('[data-testid="calendar-reschedule-modal"]');
        const strip = modal?.querySelector('[data-testid="availability-status-strip"]');
        return strip && strip.textContent && strip.textContent.includes("заняты 2 из 5");
      },
      { timeout: 8_000 },
    );

    const shot5 = path.join(OUT_DIR, "05-reschedule-conflict-helper.png");
    await page.screenshot({ path: shot5 });
    results.screenshots.push(shot5);

    // Click first quick free slot button inside Reschedule modal
    const quickSlotBtn = page
      .locator('[data-testid="calendar-reschedule-modal"] [data-testid^="quick-free-slot-"]')
      .first();
    await quickSlotBtn.waitFor({ state: "visible", timeout: 5_000 });
    await quickSlotBtn.click();
    await page.waitForFunction(
      () => {
        const modal = document.querySelector('[data-testid="calendar-reschedule-modal"]');
        const strip = modal?.querySelector('[data-testid="availability-status-strip"]');
        return strip && strip.textContent && strip.textContent.includes("Все участники свободны");
      },
      { timeout: 8_000 },
    );

    results.checks.rescheduleConflictHelper = {
      pass: true,
      conflictShownAt11: true,
      quickFreeSlotResolvedConflict: true,
    };

    assert(
      results.consoleErrors.length === 0,
      `Unexpected console errors: ${results.consoleErrors.join(" | ")}`,
    );

    results.ewsAvailabilityCallsCount = ews.state.availabilityRequests.length;
    results.allPassed = true;
    results.finishedAt = new Date().toISOString();
    console.log(JSON.stringify(results, null, 2));
  } finally {
    await browser.close().catch(() => {});
    ews.server.close();
  }
}

main().catch((err) => {
  console.error("E2E SCHEDULING ASSISTANT FAILED:", err);
  process.exit(1);
});
