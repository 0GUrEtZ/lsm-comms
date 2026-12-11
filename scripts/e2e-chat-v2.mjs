#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const API_URL = (process.env.API_URL || process.env.E2E_API_URL || "http://localhost:4000").replace(
  /\/+$/,
  "",
);
const WEB_URL = (process.env.WEB_URL || process.env.E2E_WEB_URL || "http://localhost:5173").replace(
  /\/+$/,
  "",
);
const CHROME_PATH =
  process.env.CHROME_PATH ||
  process.env.E2E_CHROME_PATH ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const OUT_DIR =
  process.env.E2E_OUT_DIR || path.resolve(process.cwd(), "tmp-e2e-artifacts/chat-v2");

fs.mkdirSync(OUT_DIR, { recursive: true });

function assert(cond, message) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

async function apiJson(urlPath, { method = "GET", token, body } = {}) {
  const res = await fetch(`${API_URL}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

async function saveScreenshot(page, results, filename) {
  const fullPath = path.join(OUT_DIR, filename);
  await page.screenshot({ path: fullPath });
  results.screenshots.push(fullPath);
  return fullPath;
}

async function installXssProbe(context, who, results) {
  await context.addInitScript(() => {
    window.__xssTriggered = false;
    window.__xssPayloads = [];
    const trap = (kind) => (msg) => {
      window.__xssTriggered = true;
      window.__xssPayloads.push(`${kind}:${String(msg ?? "")}`);
    };
    window.alert = trap("alert");
    window.confirm = trap("confirm");
    window.prompt = trap("prompt");
  });

  context.on("page", (page) => {
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        results.consoleErrors.push(`[${who}] ${msg.text()}`);
      }
    });
    page.on("pageerror", (err) => {
      results.consoleErrors.push(`[${who} PAGEERROR] ${err.message}`);
    });
    page.on("dialog", async (dialog) => {
      results.xssDialogs.push(`[${who}] ${dialog.type()}: ${dialog.message()}`);
      await dialog.dismiss().catch(() => {});
    });
  });
}

async function waitForSocketConnected(page, timeout = 15_000) {
  await page.waitForSelector(
    '[data-testid="self-socket-status-dot"][title="Live-соединение активно"]',
    { timeout },
  );
}

async function registerUserViaUi(page, { displayName, email, password }) {
  await page.goto(WEB_URL, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Регистрация" }).click();
  await page.getByPlaceholder("Имя и фамилия").fill(displayName);
  await page.getByPlaceholder("name@company.local").fill(email);
  await page.getByPlaceholder("Пароль (минимум 8 символов)").fill(password);
  await page.getByPlaceholder("Повторите пароль").fill(password);
  await page.getByRole("button", { name: "Создать аккаунт" }).click();
  await page.waitForSelector('[data-testid="nav-tab-chats"]', { timeout: 15_000 });
  await waitForSocketConnected(page);

  const token = await page.evaluate(() => localStorage.getItem("lsm_comms_token"));
  assert(token, `Token missing after UI registration for ${email}`);
  const me = await apiJson("/api/v1/auth/me", { token });
  assert(me.ok && me.data?.user?.id, `GET /api/v1/auth/me failed for ${email}: ${me.status}`);
  return { token, user: me.data.user };
}

async function registerUserViaApiAndLoginUi(page, { displayName, email, password }) {
  const reg = await apiJson("/api/v1/auth/register", {
    method: "POST",
    body: { displayName, email, password },
  });
  assert(
    reg.ok && reg.data?.token && reg.data?.user?.id,
    `API registration failed for ${email}: ${reg.status} ${JSON.stringify(reg.data)}`,
  );

  await page.goto(WEB_URL, { waitUntil: "domcontentloaded" });
  await page.getByPlaceholder("name@company.local").fill(email);
  await page.getByTestId("auth-password").fill(password);
  await page.getByRole("button", { name: "Войти", exact: true }).click();
  await page.waitForSelector('[data-testid="nav-tab-chats"]', { timeout: 15_000 });
  await waitForSocketConnected(page);

  const token = await page.evaluate(() => localStorage.getItem("lsm_comms_token"));
  assert(token, `Token missing after UI login for ${email}`);
  return { token, user: reg.data.user };
}

async function openConversation(page, conversationId) {
  const item = page.getByTestId(`conv-item-${conversationId}`);
  await item.waitFor({ state: "visible", timeout: 10_000 });
  await item.click();
  await page.waitForSelector('[placeholder="Написать в чат..."]', { timeout: 10_000 });
}

async function sendTextViaUi(page, text) {
  const composer = page.getByPlaceholder("Написать в чат...");
  await composer.waitFor({ state: "visible", timeout: 10_000 });
  await composer.fill(text);
  const respPromise = page.waitForResponse(
    (res) =>
      res.request().method() === "POST" &&
      /\/api\/v1\/conversations\/[^/]+\/messages$/.test(new URL(res.url()).pathname),
    { timeout: 10_000 },
  );
  await composer.press("Enter");
  const resp = await respPromise;
  assert(resp.ok(), `POST message failed with status ${resp.status()}`);
  const payload = await resp.json();
  assert(payload?.message?.id, "Message response missing message.id");
  return payload.message;
}

async function openConvActionsMenu(page, conversationId) {
  const convItem = page.getByTestId(`conv-item-${conversationId}`);
  await convItem.waitFor({ state: "visible", timeout: 10_000 });
  await convItem.scrollIntoViewIfNeeded();
  await convItem.hover();
  const actionsBtn = page.getByTestId(`conv-actions-btn-${conversationId}`);
  await actionsBtn.click({ force: true });
  const menu = page.getByTestId(`conv-actions-menu-${conversationId}`);
  await menu.waitFor({ state: "visible", timeout: 5_000 });
  return menu;
}

async function main() {
  const startedAt = new Date().toISOString();
  const runTag = `${Date.now()}`;
  const results = {
    startedAt,
    apiUrl: API_URL,
    webUrl: WEB_URL,
    outDir: OUT_DIR,
    runTag,
    checks: {},
    metrics: {},
    issues: [],
    consoleErrors: [],
    xssDialogs: [],
    screenshots: [],
    overall: "FAIL",
  };

  // Preflight check for API reachability
  const providersRes = await apiJson("/api/v1/auth/providers").catch((err) => ({
    ok: false,
    status: 0,
    data: { error: err.message },
  }));
  assert(
    providersRes.ok,
    `API server at ${API_URL} is not reachable (/api/v1/auth/providers -> ${providersRes.status})`,
  );

  const browser = await chromium.launch({
    executablePath: fs.existsSync(CHROME_PATH) ? CHROME_PATH : undefined,
    headless: true,
    args: ["--no-sandbox"],
  });

  let ctxA = null;
  let ctxB = null;

  try {
    ctxA = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      permissions: ["clipboard-read", "clipboard-write"],
    });
    ctxB = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      permissions: ["clipboard-read", "clipboard-write"],
    });

    await installXssProbe(ctxA, "ALICE", results);
    await installXssProbe(ctxB, "BOB", results);

    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    const aliceCreds = {
      displayName: `Алиса V2 ${runTag.slice(-4)}`,
      email: `chat_v2_alice_${runTag}@company.local`,
      password: "Password123!",
    };
    const bobCreds = {
      displayName: `Борис V2 ${runTag.slice(-4)}`,
      email: `chat_v2_bob_${runTag}@company.local`,
      password: "Password123!",
    };

    // =========================================================================
    // 1. Register & log in User A & User B, create Group Chat + 1-on-1 DM
    // =========================================================================
    const alice = await registerUserViaUi(pageA, aliceCreds);
    const bob = await registerUserViaApiAndLoginUi(pageB, bobCreds);

    // 1a. Create Group Chat with Bob
    const groupTitle = `Группа E2E ${runTag.slice(-5)}`;
    await pageA.getByTestId("open-new-group-btn").click();
    const groupModal = pageA.getByTestId("new-group-modal");
    await groupModal.waitFor({ state: "visible", timeout: 8_000 });
    await groupModal.getByTestId("conv-title-input").fill(groupTitle);
    await groupModal
      .getByPlaceholder("Фильтр коллег по имени, email или тегу...")
      .fill(bobCreds.email);
    const bobOption = groupModal.locator("label", { hasText: bobCreds.email }).first();
    await bobOption.waitFor({ state: "visible", timeout: 8_000 });
    await bobOption.click();

    const createGroupRespPromise = pageA.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        new URL(res.url()).pathname === "/api/v1/conversations/groups",
      { timeout: 10_000 },
    );
    await groupModal.getByTestId("conv-create-submit").click();
    const createGroupResp = await createGroupRespPromise;
    assert(createGroupResp.ok(), `Create group failed: ${createGroupResp.status()}`);
    const groupPayload = await createGroupResp.json();
    const groupId = groupPayload?.conversation?.id;
    assert(groupId, "Group ID missing from create group response");
    await groupModal.waitFor({ state: "detached", timeout: 8_000 });

    // Bob opens Group Chat and verifies group messaging works
    await openConversation(pageB, groupId);
    const groupHelloText = `Привет в группе ${runTag}`;
    await sendTextViaUi(pageA, groupHelloText);
    await pageB
      .locator(`[data-message-id]`, { hasText: groupHelloText })
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });

    // 1b. Create 1-on-1 DM between Alice and Bob (Bob stays in Group Chat!)
    await pageA.getByTestId("open-new-dm-btn").click();
    const dmModal = pageA.getByTestId("new-dm-modal");
    await dmModal.waitFor({ state: "visible", timeout: 8_000 });
    await dmModal.getByPlaceholder("Поиск по имени, email или тегу...").fill(bobCreds.email);
    const dmUserBtn = dmModal.getByTestId(`dm-user-${bob.user.id}`);
    await dmUserBtn.waitFor({ state: "visible", timeout: 8_000 });

    const createDmRespPromise = pageA.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        new URL(res.url()).pathname === "/api/v1/conversations/dm",
      { timeout: 10_000 },
    );
    await dmUserBtn.click();
    const createDmResp = await createDmRespPromise;
    assert(createDmResp.ok(), `Create DM failed: ${createDmResp.status()}`);
    const dmPayload = await createDmResp.json();
    const dmId = dmPayload?.conversation?.id;
    assert(dmId, "DM ID missing from create DM response");
    await dmModal.waitFor({ state: "detached", timeout: 8_000 });

    // Ensure Bob receives the new DM in sidebar while staying inside groupId
    await pageB.getByTestId(`conv-item-${dmId}`).waitFor({ state: "visible", timeout: 10_000 });

    results.checks.authAndConversations = {
      pass: true,
      aliceId: alice.user.id,
      bobId: bob.user.id,
      groupId,
      dmId,
    };

    // =========================================================================
    // 2. Presence & Typing & Read Receipts (✓ -> ✓✓)
    // =========================================================================
    // Presence indicator on Alice's DM sidebar & header
    await pageA.getByTestId(`conv-presence-${dmId}`).waitFor({ state: "visible", timeout: 10_000 });
    await pageA.getByTestId("chat-header-presence-dot").waitFor({ state: "visible", timeout: 10_000 });
    const headerSubtitleInitial = await pageA.getByTestId("chat-header-subtitle").innerText();
    assert(
      headerSubtitleInitial.includes("В сети"),
      `Expected Alice header subtitle to show "В сети", got "${headerSubtitleInitial}"`,
    );

    // Bob is still in Group Chat -> Alice sends DM message -> single-check (✓)
    const receiptText = `Проверка статуса прочтения ${runTag}`;
    const receiptMsg = await sendTextViaUi(pageA, receiptText);
    const receiptRowA = pageA.locator(`[data-message-id="${receiptMsg.id}"]`);
    await receiptRowA.waitFor({ state: "visible", timeout: 8_000 });
    await receiptRowA.getByTestId("read-receipt-single").waitFor({ state: "visible", timeout: 5_000 });
    assert(
      (await receiptRowA.getByTestId("read-receipt-double").count()) === 0,
      "Read receipt must be single-check before Bob opens DM",
    );

    // Bob sees unread badge on DM in sidebar
    await pageB
      .getByTestId(`conv-unread-badge-${dmId}`)
      .waitFor({ state: "visible", timeout: 10_000 });

    // Bob opens DM and triggers mark-as-read -> Alice transitions from ✓ to ✓✓
    const readRespPromise = pageB.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        new URL(res.url()).pathname === `/api/v1/conversations/${dmId}/read`,
      { timeout: 10_000 },
    );
    await openConversation(pageB, dmId);
    const readResp = await readRespPromise;
    assert(readResp.ok(), `markConversationRead failed: ${readResp.status()}`);
    await pageB
      .locator(`[data-message-id="${receiptMsg.id}"]`)
      .waitFor({ state: "visible", timeout: 10_000 });
    await receiptRowA.getByTestId("read-receipt-double").waitFor({ state: "visible", timeout: 10_000 });

    // Live typing indicator: Bob types -> Alice sees "печатает..."
    const bobComposer = pageB.getByPlaceholder("Написать в чат...");
    await bobComposer.click();
    await bobComposer.pressSequentially("Печатаю тестовое сообщение", { delay: 25 });

    await pageA.waitForFunction(
      (convId) => {
        const sub = document.querySelector('[data-testid="chat-header-subtitle"]')?.textContent ?? "";
        const side = document.querySelector(`[data-testid="conv-typing-${convId}"]`)?.textContent ?? "";
        return sub.includes("печатает...") && side.includes("печатает...");
      },
      dmId,
      { timeout: 10_000 },
    );
    await saveScreenshot(pageA, results, "01-presence-typing-read.png");

    // Stop typing on Bob and confirm Alice clears typing state
    await bobComposer.fill("");
    await pageA.waitForFunction(
      () => {
        const sub = document.querySelector('[data-testid="chat-header-subtitle"]')?.textContent ?? "";
        return !sub.includes("печатает...");
      },
      { timeout: 10_000 },
    );

    results.checks.presenceTypingReadReceipts = {
      pass: true,
      presenceSubtitle: headerSubtitleInitial.trim(),
      singleCheckBeforeRead: true,
      doubleCheckAfterRead: true,
      typingIndicatorLive: true,
    };

    // =========================================================================
    // 3. Markdown & XSS Safety
    // =========================================================================
    const markdownPayload = [
      "**Жирный** `inline` and",
      "```ts",
      "const x = 1;",
      "```",
      "and <script>alert(1)</script> https://example.com",
    ].join("\n");

    const mdMsg = await sendTextViaUi(pageA, markdownPayload);
    const mdRowA = pageA.locator(`[data-message-id="${mdMsg.id}"]`);
    const mdRowB = pageB.locator(`[data-message-id="${mdMsg.id}"]`);
    await mdRowA.waitFor({ state: "visible", timeout: 10_000 });
    await mdRowB.waitFor({ state: "visible", timeout: 10_000 });

    for (const [who, row] of [
      ["Alice", mdRowA],
      ["Bob", mdRowB],
    ]) {
      const boldText = await row.locator("strong").first().innerText();
      assert(boldText === "Жирный", `${who}: expected bold "Жирный", got "${boldText}"`);

      const inlineCodeText = await row.locator("p code").first().innerText();
      assert(
        inlineCodeText === "inline",
        `${who}: expected inline code "inline", got "${inlineCodeText}"`,
      );

      const codeBlock = row.getByTestId("markdown-code-block");
      await codeBlock.waitFor({ state: "visible", timeout: 5_000 });
      const blockText = await codeBlock.locator("pre code").innerText();
      assert(
        blockText.trim() === "const x = 1;",
        `${who}: expected code block "const x = 1;", got "${blockText}"`,
      );
      await codeBlock.getByTestId("copy-code-btn").waitFor({ state: "visible", timeout: 5_000 });

      const link = row.locator('a[href="https://example.com"]').first();
      await link.waitFor({ state: "visible", timeout: 5_000 });
      const targetAttr = await link.getAttribute("target");
      assert(targetAttr === "_blank", `${who}: expected link target="_blank", got "${targetAttr}"`);

      const rowFullText = await row.innerText();
      assert(
        rowFullText.includes("<script>alert(1)</script>"),
        `${who}: expected escaped <script>alert(1)</script> text`,
      );
      assert(
        (await row.locator("script").count()) === 0,
        `${who}: <script> element must NOT exist in DOM`,
      );
    }

    // Verify copy-code-btn copies exact code text to clipboard
    await mdRowA.getByTestId("copy-code-btn").click();
    await mdRowA
      .getByTestId("copy-code-btn")
      .filter({ hasText: "Скопировано" })
      .waitFor({ state: "visible", timeout: 5_000 });
    const copiedClipboard = await pageA.evaluate(() => navigator.clipboard.readText());
    assert(
      copiedClipboard === "const x = 1;",
      `Expected clipboard to equal "const x = 1;", got "${copiedClipboard}"`,
    );

    const xssFlagA = await pageA.evaluate(() => window.__xssTriggered);
    const xssFlagB = await pageB.evaluate(() => window.__xssTriggered);
    assert(!xssFlagA && !xssFlagB, "XSS alert/confirm/prompt must never execute");
    assert(results.xssDialogs.length === 0, `Unexpected dialogs: ${results.xssDialogs.join(", ")}`);

    await saveScreenshot(pageA, results, "02-markdown-xss-safe.png");
    results.checks.markdownAndXssSafety = {
      pass: true,
      boldRendered: true,
      inlineCodeRendered: true,
      fencedCodeBlockAndCopyVerified: true,
      clickableLinkVerified: true,
      xssEscapedAndNotExecuted: true,
    };

    // =========================================================================
    // 4. Edit & Soft Delete (Real-time sync)
    // =========================================================================
    const originalEditText = `Сообщение для редактирования ${runTag}`;
    const updatedEditText = `Отредактированное сообщение ${runTag}`;
    const editMsg = await sendTextViaUi(pageA, originalEditText);

    const editRowA = pageA.locator(`[data-message-id="${editMsg.id}"]`);
    const editRowB = pageB.locator(`[data-message-id="${editMsg.id}"]`);
    await editRowA.waitFor({ state: "visible", timeout: 8_000 });
    await editRowB.waitFor({ state: "visible", timeout: 8_000 });

    await editRowA.scrollIntoViewIfNeeded();
    await editRowA.hover();
    await editRowA.getByTestId("edit-message-btn").click();
    await pageA.getByTestId("editing-banner").waitFor({ state: "visible", timeout: 5_000 });

    const aliceComposer = pageA.getByPlaceholder("Написать в чат...");
    await aliceComposer.fill(updatedEditText);
    const editRespPromise = pageA.waitForResponse(
      (res) =>
        res.request().method() === "PATCH" &&
        new URL(res.url()).pathname ===
          `/api/v1/conversations/${dmId}/messages/${editMsg.id}`,
      { timeout: 10_000 },
    );
    await aliceComposer.press("Enter");
    const editResp = await editRespPromise;
    assert(editResp.ok(), `Edit message failed: ${editResp.status()}`);

    for (const [who, row] of [
      ["Alice", editRowA],
      ["Bob", editRowB],
    ]) {
      await row.filter({ hasText: updatedEditText }).waitFor({ state: "visible", timeout: 10_000 });
      const badge = row.getByTestId("message-edited-badge");
      await badge.waitFor({ state: "visible", timeout: 8_000 });
      const badgeText = (await badge.innerText()).trim();
      assert(badgeText === "изменено", `${who}: expected edited badge "изменено", got "${badgeText}"`);
    }

    // Soft Delete
    const toDeleteText = `Сообщение для мягкого удаления ${runTag}`;
    const delMsg = await sendTextViaUi(pageA, toDeleteText);
    const delRowA = pageA.locator(`[data-message-id="${delMsg.id}"]`);
    const delRowB = pageB.locator(`[data-message-id="${delMsg.id}"]`);
    await delRowA.waitFor({ state: "visible", timeout: 8_000 });
    await delRowB.waitFor({ state: "visible", timeout: 8_000 });

    await delRowA.scrollIntoViewIfNeeded();
    await delRowA.hover();
    await delRowA.getByTestId("delete-message-btn").click();
    await pageA.getByTestId("delete-confirm-dialog").waitFor({ state: "visible", timeout: 5_000 });

    const delRespPromise = pageA.waitForResponse(
      (res) =>
        res.request().method() === "DELETE" &&
        new URL(res.url()).pathname ===
          `/api/v1/conversations/${dmId}/messages/${delMsg.id}`,
      { timeout: 10_000 },
    );
    await pageA.getByTestId("confirm-delete-message-btn").click();
    const delResp = await delRespPromise;
    assert(delResp.ok(), `Delete message failed: ${delResp.status()}`);
    await pageA
      .getByTestId("delete-confirm-dialog")
      .waitFor({ state: "detached", timeout: 5_000 });

    for (const [who, row] of [
      ["Alice", delRowA],
      ["Bob", delRowB],
    ]) {
      const placeholder = row.getByTestId("deleted-message-placeholder");
      await placeholder.waitFor({ state: "visible", timeout: 10_000 });
      const txt = await placeholder.innerText();
      assert(
        txt.includes("Сообщение удалено"),
        `${who}: expected "Сообщение удалено", got "${txt}"`,
      );
      assert(
        !txt.includes(toDeleteText),
        `${who}: deleted message content must not remain visible`,
      );
    }

    await saveScreenshot(pageA, results, "03-edit-and-soft-delete.png");
    results.checks.editAndSoftDelete = {
      pass: true,
      editSyncedToBothPeers: true,
      softDeleteSyncedToBothPeers: true,
    };

    // =========================================================================
    // 5. Interactive Poll (Create via chat-poll-btn + Vote sync across browsers)
    // =========================================================================
    const pollQuestion = `Выбор архитектуры ${runTag}`;
    await pageA.getByTestId("chat-poll-btn").click();
    const pollModal = pageA.getByTestId("create-poll-modal");
    await pollModal.waitFor({ state: "visible", timeout: 5_000 });

    await pollModal.getByTestId("poll-question-input").fill(pollQuestion);
    await pollModal.getByTestId("poll-option-input-0").fill("Вариант Альфа");
    await pollModal.getByTestId("poll-option-input-1").fill("Вариант Бета");
    await pollModal.getByTestId("poll-add-option-btn").click();
    await pollModal.getByTestId("poll-option-input-2").fill("Вариант Гамма");

    const createPollRespPromise = pageA.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        new URL(res.url()).pathname === `/api/v1/conversations/${dmId}/polls`,
      { timeout: 10_000 },
    );
    await pollModal.getByTestId("poll-submit-btn").click();
    const createPollResp = await createPollRespPromise;
    assert(createPollResp.ok(), `Create poll failed: ${createPollResp.status()}`);
    await pollModal.waitFor({ state: "detached", timeout: 5_000 });

    const pollCardA = pageA.getByTestId("poll-card").filter({ hasText: pollQuestion }).first();
    const pollCardB = pageB.getByTestId("poll-card").filter({ hasText: pollQuestion }).first();
    await pollCardA.waitFor({ state: "visible", timeout: 10_000 });
    await pollCardB.waitFor({ state: "visible", timeout: 10_000 });

    // Alice votes Option 1 ("Вариант Альфа")
    await pollCardA.locator('[data-testid^="poll-option-"]', { hasText: "Вариант Альфа" }).click();
    for (const card of [pollCardA, pollCardB]) {
      await card
        .locator("text=Всего голосов: 1")
        .waitFor({ state: "visible", timeout: 10_000 });
      await card
        .locator('[data-testid^="poll-option-"]', { hasText: "Вариант Альфа" })
        .filter({ hasText: "100%" })
        .waitFor({ state: "visible", timeout: 10_000 });
    }

    // Bob votes Option 2 ("Вариант Бета") -> 50% / 50% / 0%, Total: 2
    await pollCardB.locator('[data-testid^="poll-option-"]', { hasText: "Вариант Бета" }).click();
    for (const [who, card] of [
      ["Alice", pollCardA],
      ["Bob", pollCardB],
    ]) {
      await card
        .locator("text=Всего голосов: 2")
        .waitFor({ state: "visible", timeout: 10_000 });
      const alphaOpt = card.locator('[data-testid^="poll-option-"]', {
        hasText: "Вариант Альфа",
      });
      const betaOpt = card.locator('[data-testid^="poll-option-"]', {
        hasText: "Вариант Бета",
      });
      const gammaOpt = card.locator('[data-testid^="poll-option-"]', {
        hasText: "Вариант Гамма",
      });
      await alphaOpt.filter({ hasText: "50%" }).waitFor({ state: "visible", timeout: 8_000 });
      await betaOpt.filter({ hasText: "50%" }).waitFor({ state: "visible", timeout: 8_000 });
      const alphaText = await alphaOpt.innerText();
      const betaText = await betaOpt.innerText();
      const gammaText = await gammaOpt.innerText();
      assert(
        alphaText.includes("1") && alphaText.includes("50%"),
        `${who}: expected Alpha 1 / 50%, got "${alphaText}"`,
      );
      assert(
        betaText.includes("1") && betaText.includes("50%"),
        `${who}: expected Beta 1 / 50%, got "${betaText}"`,
      );
      assert(
        gammaText.includes("0") && gammaText.includes("0%"),
        `${who}: expected Gamma 0 / 0%, got "${gammaText}"`,
      );
    }

    await saveScreenshot(pageA, results, "04-interactive-poll.png");
    results.checks.interactivePoll = {
      pass: true,
      question: pollQuestion,
      totalVotesSynced: 2,
      percentagesVerified: ["50%", "50%", "0%"],
    };

    // =========================================================================
    // 6. Forwarding, Global Search, Jump-Around & Shared Media Drawer
    // =========================================================================
    // 6a. Upload a small text attachment so Shared Media "Файлы" & Global Search attachment filter have real content
    const attachmentName = `chat-v2-spec-${runTag}.txt`;
    const attachmentPath = path.join(OUT_DIR, attachmentName);
    fs.writeFileSync(attachmentPath, `LSM.Comms Chat v2 attachment test ${runTag}\n`, "utf8");

    await pageA.getByTestId("chat-file-input").setInputFiles(attachmentPath);
    await pageA.getByTestId("attachment-composer-modal").waitFor({ state: "visible", timeout: 5_000 });
    await pageA
      .getByTestId("attachment-caption-input")
      .fill(`Вложение спецификации ${runTag}`);
    await pageA.getByTestId("attachment-send-btn").click();
    await pageA
      .getByTestId("attachment-composer-modal")
      .waitFor({ state: "detached", timeout: 15_000 });
    await pageA
      .locator(`[data-message-id]`, { hasText: attachmentName })
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });

    // 6b. Send an anchor message in DM and forward it to Group Chat
    const anchorText = `Якорь пересылки и поиска ${runTag}`;
    const anchorMsg = await sendTextViaUi(pageA, anchorText);
    const anchorRowA = pageA.locator(`[data-message-id="${anchorMsg.id}"]`);
    await anchorRowA.waitFor({ state: "visible", timeout: 8_000 });

    await anchorRowA.scrollIntoViewIfNeeded();
    await anchorRowA.hover();
    await anchorRowA.getByTestId("forward-message-btn").click();

    const forwardModal = pageA.getByTestId("forward-modal");
    await forwardModal.waitFor({ state: "visible", timeout: 5_000 });
    await forwardModal.getByTestId(`forward-target-${groupId}`).click();
    const forwardRespPromise = pageA.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        new URL(res.url()).pathname ===
          `/api/v1/conversations/${dmId}/messages/forward`,
      { timeout: 10_000 },
    );
    await forwardModal.getByTestId("forward-submit-btn").click();
    const forwardResp = await forwardRespPromise;
    assert(forwardResp.ok(), `Forward failed: ${forwardResp.status()}`);
    await forwardModal.waitFor({ state: "detached", timeout: 5_000 });

    // Switch both Alice and Bob to Group Chat and verify "Переслано от" header
    await openConversation(pageA, groupId);
    await openConversation(pageB, groupId);

    for (const [who, page] of [
      ["Alice", pageA],
      ["Bob", pageB],
    ]) {
      const fwdRow = page
        .locator("[data-message-id]", { hasText: anchorText })
        .filter({ has: page.getByTestId("forwarded-from-header") })
        .first();
      await fwdRow.waitFor({ state: "visible", timeout: 10_000 });
      const fwdHeaderText = await fwdRow.getByTestId("forwarded-from-header").innerText();
      assert(
        fwdHeaderText.includes("Переслано от"),
        `${who}: expected "Переслано от", got "${fwdHeaderText}"`,
      );
    }
    await saveScreenshot(pageA, results, "05-forwarded-in-group.png");

    // 6c. Seed 105 filler messages into DM via API so anchorMsg falls outside initial limit=100 window
    for (let batchStart = 1; batchStart <= 105; batchStart += 15) {
      const batch = [];
      for (let i = batchStart; i < Math.min(batchStart + 15, 106); i += 1) {
        batch.push(
          apiJson(`/api/v1/conversations/${dmId}/messages`, {
            method: "POST",
            token: alice.token,
            body: { content: `Наполнитель истории #${i} (${runTag})` },
          }),
        );
      }
      const batchRes = await Promise.all(batch);
      for (const item of batchRes) {
        assert(item.ok, `Seeding filler message failed: ${item.status}`);
      }
    }

    // 6d. Global Search across chats + Jump-Around (/messages/around/:messageId)
    await pageA.getByTestId("global-search-btn").click();
    const globalSearchModal = pageA.getByTestId("global-search-modal");
    await globalSearchModal.waitFor({ state: "visible", timeout: 5_000 });

    // Verify attachment-only search filter finds uploaded file across chats
    await globalSearchModal.getByTestId("global-search-attachments-filter").click();
    await globalSearchModal.getByTestId("global-search-input").fill(attachmentName);
    await globalSearchModal
      .locator('[data-testid^="global-search-result-"]', { hasText: attachmentName })
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });

    // Turn off attachment filter and search for anchorText -> should match BOTH DM and Group Chat!
    await globalSearchModal.getByTestId("global-search-attachments-filter").click();
    await globalSearchModal.getByTestId("global-search-input").fill(anchorText);

    const dmSearchResult = globalSearchModal.getByTestId(`global-search-result-${anchorMsg.id}`);
    await dmSearchResult.waitFor({ state: "visible", timeout: 10_000 });
    const searchResultsCount = await globalSearchModal
      .locator('[data-testid^="global-search-result-"]')
      .count();
    assert(
      searchResultsCount >= 2,
      `Expected Global Search to find message across both DM and Group (>= 2 results), got ${searchResultsCount}`,
    );
    await saveScreenshot(pageA, results, "06-global-search.png");

    // Click the DM result -> triggers /messages/around/:anchorMsgId and highlights target message!
    const aroundRespPromise = pageA.waitForResponse(
      (res) =>
        res.request().method() === "GET" &&
        new URL(res.url()).pathname ===
          `/api/v1/conversations/${dmId}/messages/around/${anchorMsg.id}`,
      { timeout: 15_000 },
    );
    await dmSearchResult.click();
    const aroundResp = await aroundRespPromise;
    assert(aroundResp.ok(), `Jump-around API failed: ${aroundResp.status()}`);
    const aroundData = await aroundResp.json();
    const aroundIds = (aroundData?.messages ?? []).map((m) => m.id);
    const jumpAroundDuplicateIds = Array.from(
      new Set(aroundIds.filter((id, idx) => aroundIds.indexOf(id) !== idx)),
    );
    results.metrics.jumpAround = {
      totalMessages: aroundIds.length,
      duplicateIds: jumpAroundDuplicateIds,
      hasMoreOlder: Boolean(aroundData?.hasMoreOlder),
      hasMoreNewer: Boolean(aroundData?.hasMoreNewer),
    };
    await globalSearchModal.waitFor({ state: "detached", timeout: 5_000 });

    const jumpedAnchorRow = pageA.locator(`[data-message-id="${anchorMsg.id}"]`).first();
    await jumpedAnchorRow.waitFor({ state: "visible", timeout: 10_000 });
    await jumpedAnchorRow
      .locator(".ring-2.ring-sky-400")
      .first()
      .waitFor({ state: "visible", timeout: 5_000 });
    await pageA
      .getByTestId("chat-scroll-to-bottom-btn")
      .waitFor({ state: "visible", timeout: 5_000 });
    await pageA.waitForFunction(
      (msgId) => {
        const list = document.querySelector('[data-testid="chat-message-list"]');
        const row = document.querySelector(`[data-message-id="${msgId}"]`);
        if (!list || !row) return false;
        const lr = list.getBoundingClientRect();
        const rr = row.getBoundingClientRect();
        return rr.top >= lr.top - 4 && rr.bottom <= lr.bottom + 4;
      },
      anchorMsg.id,
      { timeout: 5_000 },
    );
    await pageA.waitForTimeout(150);
    await saveScreenshot(pageA, results, "07-jump-around-highlight.png");

    // Return to bottom of DM
    await pageA.getByTestId("chat-scroll-to-bottom-btn").click();
    await pageA
      .locator(`[data-message-id]`, { hasText: `Наполнитель истории #105 (${runTag})` })
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });

    // 6e. Shared Media / Files / Links Drawer
    await pageA.getByTestId("chat-shared-media-btn").click();
    const sharedDrawer = pageA.getByTestId("shared-media-drawer");
    await sharedDrawer.waitFor({ state: "visible", timeout: 5_000 });

    await sharedDrawer.getByTestId("shared-media-tab-files").click();
    await sharedDrawer
      .locator(`text=${attachmentName}`)
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });

    await sharedDrawer.getByTestId("shared-media-tab-links").click();
    await sharedDrawer
      .locator('a[href="https://example.com"]')
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });
    const linksTabClass = await sharedDrawer
      .getByTestId("shared-media-tab-links")
      .getAttribute("class");
    assert(
      linksTabClass?.includes("bg-[#3390ec]"),
      `Expected Links tab to be active (bg-[#3390ec]), got "${linksTabClass}"`,
    );
    await pageA.waitForTimeout(200);
    await saveScreenshot(pageA, results, "08-shared-media-drawer.png");

    await sharedDrawer.getByRole("button", { name: "Закрыть материалы" }).click();
    await sharedDrawer.waitFor({ state: "detached", timeout: 5_000 });

    if (jumpAroundDuplicateIds.length > 0) {
      results.issues.push(
        `GET /api/v1/conversations/${dmId}/messages/around/${anchorMsg.id} returned duplicate anchor message ID(s): ${jumpAroundDuplicateIds.join(", ")}`,
      );
    }

    results.checks.forwardSearchJumpAndSharedMedia = {
      pass: jumpAroundDuplicateIds.length === 0,
      forwardedToGroup: true,
      globalSearchResultCount: searchResultsCount,
      jumpAroundHttpStatus: aroundResp.status(),
      jumpAroundUniqueIds: jumpAroundDuplicateIds.length === 0,
      sharedMediaFilesVerified: true,
      sharedMediaLinksVerified: true,
    };

    // =========================================================================
    // 7. Persistent Draft across page.reload() + Per-Chat Mute / Mark Unread / Archive
    // =========================================================================
    const draftText = `Неотправленный черновик ${runTag}`;
    await pageA.getByPlaceholder("Написать в чат...").fill(draftText);

    const draftBadge = pageA.getByTestId(`conv-draft-${dmId}`);
    await draftBadge.waitFor({ state: "visible", timeout: 5_000 });
    const draftBadgeTextBefore = await draftBadge.innerText();
    assert(
      draftBadgeTextBefore.includes("Черновик:") && draftBadgeTextBefore.includes(draftText),
      `Expected sidebar draft badge to include "Черновик:" and draft text, got "${draftBadgeTextBefore}"`,
    );

    await pageA.reload({ waitUntil: "domcontentloaded" });
    await pageA.waitForSelector('[data-testid="nav-tab-chats"]', { timeout: 15_000 });
    await waitForSocketConnected(pageA);

    const draftBadgeAfter = pageA.getByTestId(`conv-draft-${dmId}`);
    await draftBadgeAfter.waitFor({ state: "visible", timeout: 10_000 });
    const draftBadgeTextAfter = await draftBadgeAfter.innerText();
    assert(
      draftBadgeTextAfter.includes("Черновик:") && draftBadgeTextAfter.includes(draftText),
      `Draft badge did not persist after reload: "${draftBadgeTextAfter}"`,
    );

    await openConversation(pageA, dmId);
    const restoredDraft = await pageA.getByPlaceholder("Написать в чат...").inputValue();
    assert(
      restoredDraft === draftText,
      `Expected composer draft after reload to be "${draftText}", got "${restoredDraft}"`,
    );
    await saveScreenshot(pageA, results, "09-persistent-draft-after-reload.png");

    // Clear draft cleanly and verify badge disappears
    await pageA.getByPlaceholder("Написать в чат...").fill("");
    await draftBadgeAfter.waitFor({ state: "detached", timeout: 5_000 });

    // Per-Chat Mute / Mark Unread / Archive on Group Chat (while DM stays active)
    // 7a. Mute ON -> verify icon -> Mute OFF
    await openConvActionsMenu(pageA, groupId);
    const muteOnResp = pageA.waitForResponse(
      (res) =>
        res.request().method() === "PATCH" &&
        new URL(res.url()).pathname === `/api/v1/conversations/${groupId}/preferences`,
      { timeout: 10_000 },
    );
    await pageA.getByTestId(`conv-mute-action-${groupId}`).click();
    assert((await muteOnResp).ok(), "Mute conversation request failed");
    await pageA
      .getByTestId(`conv-muted-icon-${groupId}`)
      .waitFor({ state: "visible", timeout: 8_000 });

    await openConvActionsMenu(pageA, groupId);
    const muteOffResp = pageA.waitForResponse(
      (res) =>
        res.request().method() === "PATCH" &&
        new URL(res.url()).pathname === `/api/v1/conversations/${groupId}/preferences`,
      { timeout: 10_000 },
    );
    await pageA.getByTestId(`conv-mute-action-${groupId}`).click();
    assert((await muteOffResp).ok(), "Unmute conversation request failed");
    await pageA
      .getByTestId(`conv-muted-icon-${groupId}`)
      .waitFor({ state: "detached", timeout: 8_000 });

    // 7b. Mark Unread ON -> verify dot + nav unread badge -> Mark Read
    await openConvActionsMenu(pageA, groupId);
    const markUnreadResp = pageA.waitForResponse(
      (res) =>
        res.request().method() === "PATCH" &&
        new URL(res.url()).pathname === `/api/v1/conversations/${groupId}/preferences`,
      { timeout: 10_000 },
    );
    await pageA.getByTestId(`conv-unread-action-${groupId}`).click();
    assert((await markUnreadResp).ok(), "Mark unread request failed");
    await pageA
      .getByTestId(`conv-marked-unread-${groupId}`)
      .waitFor({ state: "visible", timeout: 8_000 });
    await pageA.getByTestId("nav-chats-unread-badge").waitFor({ state: "visible", timeout: 8_000 });

    await openConvActionsMenu(pageA, groupId);
    const markReadResp = pageA.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        new URL(res.url()).pathname === `/api/v1/conversations/${groupId}/read`,
      { timeout: 10_000 },
    );
    await pageA.getByTestId(`conv-unread-action-${groupId}`).click();
    assert((await markReadResp).ok(), "Mark read request failed");
    await pageA
      .getByTestId(`conv-marked-unread-${groupId}`)
      .waitFor({ state: "detached", timeout: 8_000 });

    // 7c. Archive -> verify collapsed & expanded Archive section -> Unarchive
    await openConvActionsMenu(pageA, groupId);
    const archiveOnResp = pageA.waitForResponse(
      (res) =>
        res.request().method() === "PATCH" &&
        new URL(res.url()).pathname === `/api/v1/conversations/${groupId}/preferences`,
      { timeout: 10_000 },
    );
    await pageA.getByTestId(`conv-archive-action-${groupId}`).click();
    assert((await archiveOnResp).ok(), "Archive conversation request failed");

    const archiveToggle = pageA.getByTestId("archive-section-toggle");
    await archiveToggle.waitFor({ state: "visible", timeout: 8_000 });
    await pageA
      .getByTestId(`conv-item-${groupId}`)
      .waitFor({ state: "detached", timeout: 8_000 });

    // Expand Archive section and verify archived group appears inside it
    await archiveToggle.click();
    await pageA
      .getByTestId(`conv-item-${groupId}`)
      .waitFor({ state: "visible", timeout: 8_000 });
    await saveScreenshot(pageA, results, "10-archive-and-preferences.png");

    // Unarchive back to main list
    await openConvActionsMenu(pageA, groupId);
    const archiveOffResp = pageA.waitForResponse(
      (res) =>
        res.request().method() === "PATCH" &&
        new URL(res.url()).pathname === `/api/v1/conversations/${groupId}/preferences`,
      { timeout: 10_000 },
    );
    await pageA.getByTestId(`conv-archive-action-${groupId}`).click();
    assert((await archiveOffResp).ok(), "Unarchive conversation request failed");
    await archiveToggle.waitFor({ state: "detached", timeout: 8_000 });
    await pageA
      .getByTestId(`conv-item-${groupId}`)
      .waitFor({ state: "visible", timeout: 8_000 });

    results.checks.draftAndPerChatPreferences = {
      pass: true,
      draftPersistedAcrossReload: true,
      muteToggleVerified: true,
      markUnreadToggleVerified: true,
      archiveToggleVerified: true,
    };

    assert(
      jumpAroundDuplicateIds.length === 0,
      `Jump-around API returned duplicate message IDs: ${jumpAroundDuplicateIds.join(", ")}`,
    );
    assert(
      results.consoleErrors.length === 0,
      `Console errors detected: ${results.consoleErrors.join(" | ")}`,
    );

    results.finishedAt = new Date().toISOString();
    results.overall = "PASS";

    const summaryPath = path.join(OUT_DIR, "summary.json");
    fs.writeFileSync(summaryPath, JSON.stringify(results, null, 2), "utf8");
    console.log(JSON.stringify(results, null, 2));
  } catch (err) {
    results.finishedAt = new Date().toISOString();
    results.error = err instanceof Error ? err.stack || err.message : String(err);
    fs.writeFileSync(path.join(OUT_DIR, "summary.json"), JSON.stringify(results, null, 2), "utf8");
    throw err;
  } finally {
    await ctxA?.close().catch(() => {});
    await ctxB?.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error("E2E CHAT V2 FAILED:", err);
  process.exit(1);
});
