import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { chromium } from "playwright-core";

const WEB_URL = process.env.E2E_WEB_URL || "http://localhost:5173";
const API_BASE = process.env.E2E_API_URL || "http://127.0.0.1:4000";
const CHROME_PATH =
  process.env.E2E_CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const OUT_DIR = process.env.E2E_OUT_DIR || path.resolve(process.cwd(), "tmp-e2e-mail-client");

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

function startMockEwsServer(userEmail) {
  const now = Date.now();
  const state = {
    sentPayloads: [],
    createdFolders: [],
    movedItems: [],
    customFolders: [
      { id: "ews-folder-vip", changeKey: "fck-1", displayName: "Важные клиенты" },
    ],
    mailItems: [
      {
        id: "ews-msg-thread-1",
        changeKey: "ck-1",
        conversationId: "conv-budget-2027",
        internetMessageId: "<msg-1@company.local>",
        folder: "inbox",
        subject: "Обсуждение бюджета 2027",
        fromName: "Мария (Директор)",
        fromEmail: "director@company.local",
        to: [
          { name: "Тест Пользователь", email: userEmail },
          { name: "Отдел Продукта", email: "product@company.local" },
          { name: "Дизайн-команда", email: "design@company.local" },
        ],
        cc: [
          { name: "Финансовый директор", email: "cfo@company.local" },
          { name: "Юридический отдел", email: "legal@company.local" },
        ],
        bcc: [],
        importance: "High",
        bodyType: "HTML",
        body: `<html><body>
          <h2 style="color:#1d4ed8;margin:0 0 8px 0;">Бюджет на 2027 год</h2>
          <p>Коллеги, добрый день! Ниже предварительная таблица расходов:</p>
          <table border="1" cellpadding="6" style="border-collapse:collapse;width:100%;">
            <tr style="background:#f1f5f9;"><th>Направление</th><th>Сумма</th></tr>
            <tr><td>Инфраструктура ВКС</td><td><b>1 200 000 ₽</b></td></tr>
            <tr><td>ИИ-агенты</td><td><b>850 000 ₽</b></td></tr>
          </table>
          <p><img src="https://example.com/chart-2027.png" alt="График бюджета" /></p>
          <script>window.__XSS_EXECUTED = true;</script>
          <blockquote type="cite" class="gmail_quote">Предыдущее обсуждение бюджета за 2026 год.</blockquote>
        </body></html>`,
        attachments: [
          {
            id: "att-budget-xlsx",
            name: "Q1-Budget-2027.xlsx",
            contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            size: 45200,
            isInline: false,
          },
        ],
        isRead: false,
        receivedAt: new Date(now - 7200_000).toISOString(),
      },
      {
        id: "ews-msg-thread-2",
        changeKey: "ck-2",
        conversationId: "conv-budget-2027",
        internetMessageId: "<msg-2@company.local>",
        inReplyTo: "<msg-1@company.local>",
        folder: "sentitems",
        subject: "Re: Обсуждение бюджета 2027",
        fromName: "Тест Пользователь",
        fromEmail: userEmail,
        to: [{ name: "Мария (Директор)", email: "director@company.local" }],
        cc: [{ name: "Финансовый директор", email: "cfo@company.local" }],
        bcc: [],
        importance: "Normal",
        bodyType: "HTML",
        body: `<div><p>Мария, спасибо! Проверил цифры по ВКС — всё сходится.</p></div>`,
        attachments: [],
        isRead: true,
        receivedAt: new Date(now - 3600_000).toISOString(),
      },
      {
        id: "ews-msg-thread-3",
        changeKey: "ck-3",
        conversationId: "conv-budget-2027",
        internetMessageId: "<msg-3@company.local>",
        inReplyTo: "<msg-2@company.local>",
        folder: "inbox",
        subject: "Re: Обсуждение бюджета 2027",
        fromName: "Финансовый директор",
        fromEmail: "cfo@company.local",
        to: [
          { name: "Тест Пользователь", email: userEmail },
          { name: "Мария (Директор)", email: "director@company.local" },
          { name: "Отдел Продукта", email: "product@company.local" },
        ],
        cc: [
          { name: "Юридический отдел", email: "legal@company.local" },
          { name: "Дизайн-команда", email: "design@company.local" },
        ],
        bcc: [],
        importance: "High",
        bodyType: "HTML",
        body: `<div>
          <p>Отлично! Утверждаем финальную версию таблицы. <b>Прошу подтвердить до 18:00.</b></p>
          <p><img src="https://example.com/stamp.png" alt="Печать" /></p>
          <script>window.__XSS_EXECUTED = true;</script>
          <blockquote type="cite" class="gmail_quote">Исходное письмо от Марии о бюджете 2027...</blockquote>
        </div>`,
        attachments: [
          {
            id: "att-final-pdf",
            name: "Budget-Final.pdf",
            contentType: "application/pdf",
            size: 128400,
            isInline: false,
          },
        ],
        isRead: false,
        receivedAt: new Date(now - 1200_000).toISOString(),
      },
      {
        id: "ews-msg-other-1",
        changeKey: "ck-4",
        conversationId: "conv-devops-report",
        internetMessageId: "<msg-4@company.local>",
        folder: "inbox",
        subject: "Еженедельный отчёт DevOps",
        fromName: "DevOps Команда",
        fromEmail: "devops@company.local",
        to: [{ name: "Тест Пользователь", email: userEmail }],
        cc: [],
        bcc: [],
        importance: "Normal",
        bodyType: "Text",
        body: "Все сервисы работают стабильно.\nСсылка на мониторинг: https://status.company.local\n\n--- Исходное сообщение ---\nПредыдущий отчёт за прошлую неделю.",
        attachments: [],
        isRead: true,
        receivedAt: new Date(now - 9000_000).toISOString(),
      },
    ],
  };

  function renderMailXml(m) {
    const toXml = m.to
      .map(
        (r) =>
          `<t:Mailbox><t:Name>${escapeXml(r.name)}</t:Name><t:EmailAddress>${escapeXml(r.email)}</t:EmailAddress></t:Mailbox>`,
      )
      .join("");
    const ccXml = m.cc
      .map(
        (r) =>
          `<t:Mailbox><t:Name>${escapeXml(r.name)}</t:Name><t:EmailAddress>${escapeXml(r.email)}</t:EmailAddress></t:Mailbox>`,
      )
      .join("");
    const attXml =
      m.attachments.length > 0
        ? `<t:Attachments>${m.attachments
            .map(
              (a) => `<t:FileAttachment>
                <t:AttachmentId Id="${escapeXml(a.id)}" />
                <t:Name>${escapeXml(a.name)}</t:Name>
                <t:ContentType>${escapeXml(a.contentType)}</t:ContentType>
                <t:Size>${a.size}</t:Size>
                <t:IsInline>${a.isInline ? "true" : "false"}</t:IsInline>
              </t:FileAttachment>`,
            )
            .join("")}</t:Attachments>`
        : "";

    return `<t:Message>
      <t:ItemId Id="${escapeXml(m.id)}" ChangeKey="${escapeXml(m.changeKey)}" />
      <t:Subject>${escapeXml(m.subject)}</t:Subject>
      <t:Importance>${escapeXml(m.importance)}</t:Importance>
      <t:Body BodyType="${escapeXml(m.bodyType)}">${escapeXml(m.body)}</t:Body>
      <t:DateTimeReceived>${escapeXml(m.receivedAt)}</t:DateTimeReceived>
      <t:HasAttachments>${m.attachments.length > 0 ? "true" : "false"}</t:HasAttachments>
      ${attXml}
      <t:ConversationId Id="${escapeXml(m.conversationId)}" />
      <t:InternetMessageId>${escapeXml(m.internetMessageId)}</t:InternetMessageId>
      ${m.inReplyTo ? `<t:InReplyTo>${escapeXml(m.inReplyTo)}</t:InReplyTo>` : ""}
      <t:From><t:Mailbox><t:Name>${escapeXml(m.fromName)}</t:Name><t:EmailAddress>${escapeXml(m.fromEmail)}</t:EmailAddress></t:Mailbox></t:From>
      <t:ToRecipients>${toXml}</t:ToRecipients>
      ${ccXml ? `<t:CcRecipients>${ccXml}</t:CcRecipients>` : ""}
      <t:IsRead>${m.isRead ? "true" : "false"}</t:IsRead>
    </t:Message>`;
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const xml = Buffer.concat(chunks).toString("utf8");
      const soapAction = String(req.headers.soapaction || "");

      let responseBody = "";
      if (soapAction.includes("GetFolder")) {
        responseBody = `<m:GetFolderResponse><m:ResponseMessages>
          <m:GetFolderResponseMessage ResponseClass="Success"><m:Folders><t:CalendarFolder><t:DisplayName>Календарь</t:DisplayName></t:CalendarFolder></m:Folders></m:GetFolderResponseMessage>
          <m:GetFolderResponseMessage ResponseClass="Success"><m:Folders><t:Folder><t:DisplayName>Входящие</t:DisplayName><t:UnreadCount>2</t:UnreadCount></t:Folder></m:Folders></m:GetFolderResponseMessage>
        </m:ResponseMessages></m:GetFolderResponse>`;
      } else if (soapAction.includes("FindFolder")) {
        const folderXml = state.customFolders
          .map(
            (f) => `<t:Folder>
              <t:FolderId Id="${escapeXml(f.id)}" ChangeKey="${escapeXml(f.changeKey)}" />
              <t:DisplayName>${escapeXml(f.displayName)}</t:DisplayName>
              <t:TotalCount>0</t:TotalCount>
              <t:UnreadCount>0</t:UnreadCount>
            </t:Folder>`,
          )
          .join("");
        responseBody = `<m:FindFolderResponse><m:ResponseMessages><m:FindFolderResponseMessage ResponseClass="Success">
          <m:RootFolder><t:Folders>${folderXml}</t:Folders></m:RootFolder>
        </m:FindFolderResponseMessage></m:ResponseMessages></m:FindFolderResponse>`;
      } else if (soapAction.includes("CreateFolder")) {
        const name = extractTag(xml, "DisplayName") || "Новая папка";
        const id = `ews-folder-created-${state.createdFolders.length + 1}`;
        state.createdFolders.push({ id, name });
        state.customFolders.push({ id, changeKey: "ck-new", displayName: name });
        responseBody = `<m:CreateFolderResponse><m:ResponseMessages><m:CreateFolderResponseMessage ResponseClass="Success">
          <m:Folders><t:Folder><t:FolderId Id="${id}" ChangeKey="ck-new" /></t:Folder></m:Folders>
        </m:CreateFolderResponseMessage></m:ResponseMessages></m:CreateFolderResponse>`;
      } else if (soapAction.includes("FindItem")) {
        const distFolder = extractAttr(xml, "DistinguishedFolderId", "Id");
        const folderId = extractAttr(xml, "FolderId", "Id");
        const target = distFolder || (folderId ? `ews:${folderId}` : "inbox");
        const items = state.mailItems.filter((m) => m.folder === target);
        responseBody = `<m:FindItemResponse><m:ResponseMessages><m:FindItemResponseMessage ResponseClass="Success">
          <m:RootFolder><t:Items>${items.map(renderMailXml).join("")}</t:Items></m:RootFolder>
        </m:FindItemResponseMessage></m:ResponseMessages></m:FindItemResponse>`;
      } else if (soapAction.includes("GetItem")) {
        const id = extractAttr(xml, "ItemId", "Id");
        const found = state.mailItems.find((m) => m.id === id);
        responseBody = `<m:GetItemResponse><m:ResponseMessages><m:GetItemResponseMessage ResponseClass="Success">
          <m:Items>${found ? renderMailXml(found) : ""}</m:Items>
        </m:GetItemResponseMessage></m:ResponseMessages></m:GetItemResponse>`;
      } else if (soapAction.includes("UpdateItem")) {
        const id = extractAttr(xml, "ItemId", "Id");
        const isRead = extractTag(xml, "IsRead") === "true";
        const found = state.mailItems.find((m) => m.id === id);
        if (found) found.isRead = isRead;
        responseBody = `<m:UpdateItemResponse><m:ResponseMessages><m:UpdateItemResponseMessage ResponseClass="Success">
          <m:Items><t:Message><t:ItemId Id="${escapeXml(id || "")}" ChangeKey="ck-updated" /></t:Message></m:Items>
        </m:UpdateItemResponseMessage></m:ResponseMessages></m:UpdateItemResponse>`;
      } else if (soapAction.includes("MoveItem")) {
        const id = extractAttr(xml, "ItemId", "Id");
        const targetDist = extractAttr(xml, "DistinguishedFolderId", "Id");
        const targetCustom = extractAttr(xml, "FolderId", "Id");
        const nextFolder = targetDist || (targetCustom ? `ews:${targetCustom}` : "archive");
        state.movedItems.push({ id, nextFolder });
        const found = state.mailItems.find((m) => m.id === id);
        if (found) found.folder = nextFolder;
        responseBody = `<m:MoveItemResponse><m:ResponseMessages><m:MoveItemResponseMessage ResponseClass="Success">
          <m:Items><t:Message><t:ItemId Id="${escapeXml(id || "")}" ChangeKey="ck-moved" /></t:Message></m:Items>
        </m:MoveItemResponseMessage></m:ResponseMessages></m:MoveItemResponse>`;
      } else if (soapAction.includes("CreateItem")) {
        const subject = extractTag(xml, "Subject") || "";
        const body = extractTag(xml, "Body") || "";
        const newId = `ews-sent-${state.sentPayloads.length + 1}`;
        state.sentPayloads.push({ id: newId, subject, body, rawXml: xml });
        responseBody = `<m:CreateItemResponse><m:ResponseMessages><m:CreateItemResponseMessage ResponseClass="Success">
          <m:Items><t:Message><t:ItemId Id="${newId}" ChangeKey="ck-sent" /></t:Message></m:Items>
        </m:CreateItemResponseMessage></m:ResponseMessages></m:CreateItemResponse>`;
      } else {
        responseBody = `<m:GenericResponse />`;
      }

      const envelope = `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><soap:Body>${responseBody}</soap:Body></soap:Envelope>`;
      res.writeHead(200, { "Content-Type": "text/xml; charset=utf-8" });
      res.end(envelope);
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/EWS/Exchange.asmx`,
        state,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function run() {
  const suffix = Date.now().toString(36);
  const userEmail = `mailtest-${suffix}@company.local`;
  const colleagueEmail = `colleague-${suffix}@company.local`;
  const password = "TestPassword123!";

  // Register main user + a colleague in contacts directory
  const regMain = await apiJson(`${API_BASE}/api/v1/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: userEmail,
      password,
      displayName: "Тест Пользователь",
    }),
  });
  assert(regMain.status === 201, `Main user register failed: ${regMain.status} ${regMain.text}`);
  const token = regMain.json.token;

  const regColleague = await apiJson(`${API_BASE}/api/v1/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: colleagueEmail,
      password,
      displayName: "Иван Смирнов",
    }),
  });
  assert(regColleague.status === 201, `Colleague register failed: ${regColleague.status}`);

  const mockEws = await startMockEwsServer(userEmail);
  console.log("Mock EWS server listening at:", mockEws.url);

  try {
    // Connect Exchange account via API
    const connectRes = await apiJson(`${API_BASE}/api/v1/exchange/account`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        ewsUrl: mockEws.url,
        email: userEmail,
        username: userEmail,
        password: "ews-password",
        authType: "basic",
        allowSelfSignedTls: true,
        syncCalendarEnabled: false,
        pushMeetingsEnabled: false,
        syncMailEnabled: true,
      }),
    });
    assert(connectRes.status === 200, `Connect Exchange failed: ${connectRes.status} ${connectRes.text}`);

    const browser = await chromium.launch({
      executablePath: fs.existsSync(CHROME_PATH) ? CHROME_PATH : undefined,
      headless: true,
    });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    // Inject auth token & open app
    await page.goto(WEB_URL, { waitUntil: "domcontentloaded" });
    await page.evaluate((t) => {
      window.localStorage.setItem("lsm_comms_token", t);
    }, token);
    await page.reload({ waitUntil: "networkidle" });

    // Switch to Mail tab
    await page.locator('[data-testid="nav-tab-mail"]').click();
    await page.waitForSelector('[data-testid="mail-panel"]', { timeout: 10000 });

    // 1. Verify Folders (6 system folders + 1 custom synced from EWS)
    for (const sysId of ["inbox", "sentitems", "drafts", "archive", "junkemail", "deleteditems"]) {
      await page.waitForSelector(`[data-testid="mail-folder-${sysId}"]`, { timeout: 5000 });
    }
    console.log("✓ System folders rendered");

    // Create a custom folder
    await page.locator('[data-testid="mail-create-folder-btn"]').click();
    await page.locator('[data-testid="mail-new-folder-input"]').fill("Проекты 2027");
    await page.locator('[data-testid="mail-new-folder-submit"]').click();
    await page.waitForTimeout(500);
    assert(mockEws.state.createdFolders.some((f) => f.name === "Проекты 2027"), "Custom folder not created in EWS");
    console.log("✓ Custom folder created");

    // 2. Verify Conversation Thread Grouping in Sidebar
    const threadCountBadge = page.locator('[data-testid="mail-thread-count"]').first();
    await threadCountBadge.waitFor({ state: "visible", timeout: 5000 });
    const badgeText = await threadCountBadge.textContent();
    assert(badgeText?.trim() === "2", `Expected thread count 2 in inbox, got ${badgeText}`);

    // Click the grouped thread
    await page.locator('[data-thread-key="conv:conv-budget-2027"]').click();
    await page.waitForSelector('[data-testid="mail-reader"]', { timeout: 5000 });
    await page.waitForSelector('[data-testid="mail-reader-thread-badge"]', { timeout: 5000 });
    const readerBadge = await page.locator('[data-testid="mail-reader-thread-badge"]').textContent();
    assert(readerBadge?.includes("3"), `Expected 3 messages in conversation (Inbox+Sent), got ${readerBadge}`);
    console.log("✓ Conversation thread grouping verified (3 messages across Inbox & Sent)");

    // 3. Verify Full-Featured HTML Email Renderer
    const htmlIframe = page.locator('iframe[data-testid^="email-html-iframe-"]').last();
    await htmlIframe.waitFor({ state: "visible", timeout: 5000 });
    const frameHandle = await htmlIframe.elementHandle();
    const frame = await frameHandle.contentFrame();
    assert(frame, "HTML iframe contentFrame is null");
    const scriptCount = await frame.locator("script").count();
    assert(scriptCount === 0, "XSS <script> tag was not sanitized!");
    const boldCount = await frame.locator("b").count();
    assert(boldCount > 0, "Formatted HTML <b> tag not rendered inside iframe");

    // Verify blocked external images banner & unblock
    const blockedBanner = page.locator('[data-testid="email-blocked-images-banner"]').last();
    await blockedBanner.waitFor({ state: "visible", timeout: 5000 });
    await page.locator('[data-testid="email-load-images-btn"]').last().click();
    await page.waitForTimeout(300);

    // Verify attachments bar
    await page.locator('[data-testid="email-attachments-bar"]').last().waitFor({ state: "visible" });
    console.log("✓ HTML email renderer verified (sanitized iframe, external images toggle, attachments)");

    // 4. Verify Full Recipients Viewer
    const recipToggle = page.locator('[data-testid="mail-recipients-toggle-btn"]').last();
    await recipToggle.click();
    const recipDetails = page.locator('[data-testid="mail-recipients-details"]').last();
    await recipDetails.waitFor({ state: "visible", timeout: 5000 });
    const detailsText = await recipDetails.textContent();
    assert(detailsText?.includes("legal@company.local"), "CC recipient missing in details");
    assert(detailsText?.includes("product@company.local"), "To recipient missing in details");
    console.log("✓ Full recipients viewer verified (From, To, CC)");

    await page.screenshot({ path: path.join(OUT_DIR, "01-mail-thread-html-recipients.png") });

    // 5. Verify Mail & Reply Settings Modal
    await page.locator('[data-testid="mail-settings-btn"]').click();
    await page.waitForSelector('[data-testid="mail-settings-modal"]', { timeout: 5000 });
    await page.locator('[data-testid="mail-setting-default-reply"]').selectOption("reply_all");
    await page.locator('[data-testid="mail-setting-signature-enabled"]').check();
    await page.locator('[data-testid="mail-setting-signature-text"]').fill("С уважением,\nТест Пользователь");
    await page.screenshot({ path: path.join(OUT_DIR, "02-mail-settings-modal.png") });
    await page.locator('[data-testid="mail-settings-save-btn"]').click();
    await page.waitForSelector('[data-testid="mail-settings-modal"]', { state: "hidden", timeout: 5000 });
    console.log("✓ Mail & reply settings saved");

    // 6. Verify Reply All + Contact Picker
    await page.locator('[data-testid="mail-reply-all-btn"]').click();
    await page.waitForSelector('[data-testid="mail-compose-form"]', { timeout: 5000 });
    await page.waitForSelector('[data-testid="recipient-chip-cfo@company.local"]', { timeout: 5000 });
    await page.waitForSelector('[data-testid="recipient-chip-legal@company.local"]', { timeout: 5000 });

    // Add a colleague from Contacts Picker Modal
    await page.locator('[data-testid="mail-compose-to-contacts-btn"]').click();
    await page.waitForSelector('[data-testid="mail-contact-picker-modal"]', { timeout: 5000 });
    await page.locator(`[data-testid="contact-picker-row-${colleagueEmail}"]`).click();
    await page.screenshot({ path: path.join(OUT_DIR, "03-contact-picker-modal.png") });
    await page.locator('[data-testid="contact-picker-confirm-btn"]').click();
    await page.waitForSelector(`[data-testid="recipient-chip-${colleagueEmail}"]`, { timeout: 5000 });

    // Send the HTML Reply All
    await page.locator('[data-testid="mail-compose-body"]').fill("Подтверждаю бюджет, добавил Ивана в переписку!");
    await page.screenshot({ path: path.join(OUT_DIR, "04-compose-reply-all-contacts.png") });
    await page.locator('[data-testid="mail-compose-send-btn"]').click();
    await page.waitForSelector('[data-testid="mail-compose-form"]', { state: "hidden", timeout: 10000 });
    assert(mockEws.state.sentPayloads.length === 1, "Expected 1 sent email in mock EWS");
    assert(mockEws.state.sentPayloads[0].rawXml.includes(colleagueEmail), "Colleague email missing in EWS CreateItem");
    console.log("✓ Reply All + Contact Picker + HTML send verified");

    // 7. Verify Moving Message to Custom Folder
    const moveSelect = page.locator('[data-testid="mail-move-folder-select"]');
    const createdFolderId = `ews:${mockEws.state.createdFolders[0].id}`;
    await moveSelect.selectOption(createdFolderId);
    await page.waitForTimeout(500);
    assert(mockEws.state.movedItems.length === 1, "Expected 1 moved item in mock EWS");
    await page.locator(`[data-testid="mail-folder-${createdFolderId}"]`).click();
    await page.waitForTimeout(400);
    const movedItemsCount = await page.locator('[data-testid^="mail-item-"]').count();
    assert(movedItemsCount >= 1, "Moved email not visible in custom folder");
    console.log("✓ Move to custom folder verified");

    await browser.close();
    console.log("\nALL E2E MAIL CLIENT CHECKS PASSED!");
  } finally {
    await mockEws.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
