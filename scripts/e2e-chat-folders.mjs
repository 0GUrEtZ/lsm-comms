import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const WEB_URL = process.env.E2E_WEB_URL || "http://localhost:5173";
const CHROME_PATH =
  process.env.E2E_CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const OUT_DIR = process.env.E2E_OUT_DIR || path.resolve(process.cwd(), "tmp-e2e-artifacts");

fs.mkdirSync(OUT_DIR, { recursive: true });

function assert(cond, message) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

async function registerUser(page, { displayName, email, password }) {
  await page.goto(WEB_URL, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Регистрация" }).click();
  await page.getByPlaceholder("Имя и фамилия").fill(displayName);
  await page.getByPlaceholder("name@company.local").fill(email);
  await page.getByPlaceholder("Пароль (минимум 8 символов)").fill(password);
  await page.getByPlaceholder("Повторите пароль").fill(password);
  await page.getByRole("button", { name: "Создать аккаунт" }).click();
  await page.waitForSelector('[data-testid="nav-tab-chats"]', { timeout: 10_000 });
}

async function loginUser(page, { email, password }) {
  await page.goto(WEB_URL, { waitUntil: "networkidle" });
  await page.getByPlaceholder("name@company.local").fill(email);
  await page.getByPlaceholder("Пароль").fill(password);
  await page.getByRole("button", { name: "Войти", exact: true }).click();
  await page.waitForSelector('[data-testid="nav-tab-chats"]', { timeout: 10_000 });
}

async function main() {
  const results = {
    startedAt: new Date().toISOString(),
    checks: {},
    screenshots: [],
    consoleErrors: [],
  };

  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ["--no-sandbox"],
  });

  const runTag = Date.now().toString().slice(-6);
  const aliceEmail = `folders_alice_${runTag}@lsm.local`;
  const bobEmail = `folders_bob_${runTag}@lsm.local`;
  const password = "Password123!";

  try {
    const ctxAlice = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const ctxBob = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const ctxAliceSecondTab = await browser.newContext({ viewport: { width: 1360, height: 860 } });

    const pageAlice = await ctxAlice.newPage();
    const pageBob = await ctxBob.newPage();
    const pageAlice2 = await ctxAliceSecondTab.newPage();

    for (const [label, p] of [
      ["alice", pageAlice],
      ["bob", pageBob],
      ["alice2", pageAlice2],
    ]) {
      p.on("console", (msg) => {
        if (msg.type() === "error") {
          results.consoleErrors.push(`[${label}] ${msg.text()}`);
        }
      });
      p.on("pageerror", (err) => {
        results.consoleErrors.push(`[${label} pageerror] ${err.message}`);
      });
    }

    await registerUser(pageAlice, {
      displayName: `Алиса (${runTag})`,
      email: aliceEmail,
      password,
    });
    await registerUser(pageBob, {
      displayName: `Борис (${runTag})`,
      email: bobEmail,
      password,
    });
    await loginUser(pageAlice2, { email: aliceEmail, password });

    // -----------------------------------------------------------------------
    // 1. Verify unified Chats & Channels tab (no separate Channels nav tab)
    // -----------------------------------------------------------------------
    assert(
      (await pageAlice.locator('[data-testid="nav-tab-channels"]').count()) === 0,
      "Separate nav-tab-channels should be removed",
    );
    assert(
      (await pageAlice.locator('[data-testid="open-new-channel-btn"]').count()) === 1,
      "Channel creation button should be inside unified Chats tab",
    );
    assert(
      (await pageAlice.locator('[data-testid="open-discover-channels-btn"]').count()) === 1,
      "Channel catalog button should be inside unified Chats tab",
    );

    // Create DM with Bob
    await pageAlice.getByTestId("open-new-dm-btn").click();
    await pageAlice.waitForSelector('[data-testid="new-dm-modal"]', { timeout: 5_000 });
    await pageAlice
      .locator('[data-testid="new-dm-modal"] button', { hasText: bobEmail })
      .first()
      .click();
    await pageAlice.waitForSelector(`[data-testid^="conv-item-"]:has-text("Борис (${runTag})")`, {
      timeout: 8_000,
    });

    // Create Group
    const groupTitle = `Проект Альфа (${runTag})`;
    await pageAlice.getByTestId("open-new-group-btn").click();
    await pageAlice.waitForSelector('[data-testid="new-group-modal"]', { timeout: 5_000 });
    await pageAlice.getByTestId("conv-title-input").fill(groupTitle);
    await pageAlice
      .locator('[data-testid="new-group-modal"] label', { hasText: bobEmail })
      .locator('input[type="checkbox"]')
      .check();
    await pageAlice.getByTestId("conv-create-submit").click();
    await pageAlice.waitForSelector(`[data-testid^="conv-item-"]:has-text("${groupTitle}")`, {
      timeout: 8_000,
    });

    // Create Channel #1
    const channelTitle = `Новости (${runTag})`;
    await pageAlice.getByTestId("open-new-channel-btn").click();
    await pageAlice.waitForSelector('[data-testid="new-channel-modal"]', { timeout: 5_000 });
    await pageAlice.getByTestId("conv-title-input").fill(channelTitle);
    await pageAlice.getByTestId("conv-create-submit").click();
    await pageAlice.waitForSelector(`[data-testid^="conv-item-"]:has-text("${channelTitle}")`, {
      timeout: 8_000,
    });

    // All three (DM, Group, Channel) are visible together in "Все"
    const allCount = await pageAlice.locator('[data-testid^="conv-item-"]').count();
    assert(allCount >= 3, `Expected at least 3 conversations in unified list, got ${allCount}`);
    results.checks.unifiedChatsAndChannels = { pass: true, unifiedCount: allCount };

    // -----------------------------------------------------------------------
    // 2. Create manual folder ("Проекты") with Group + Channel
    // -----------------------------------------------------------------------
    await pageAlice.getByTestId("open-new-folder-btn").click();
    await pageAlice.waitForSelector('[data-testid="chat-folder-modal"]', { timeout: 5_000 });
    await pageAlice.getByTestId("folder-name-input").fill("Проекты");
    await pageAlice.getByTestId("folder-icon-briefcase").click();
    await pageAlice
      .locator('[data-testid^="folder-conv-option-"]', { hasText: groupTitle })
      .click();
    await pageAlice
      .locator('[data-testid^="folder-conv-option-"]', { hasText: channelTitle })
      .click();

    const modalShot = path.join(OUT_DIR, "folders-modal.png");
    await pageAlice.screenshot({ path: modalShot });
    results.screenshots.push(modalShot);

    await pageAlice.getByTestId("save-folder-btn").click();
    await pageAlice.waitForSelector('[data-testid="chat-folder-modal"]', {
      state: "detached",
      timeout: 5_000,
    });

    // Active folder is now "Проекты" and should show exactly 2 items (Group + Channel)
    await pageAlice.waitForSelector('[data-testid^="folder-tab-"]:has-text("Проекты")', {
      timeout: 5_000,
    });
    const projectsItemsCount = await pageAlice.locator('[data-testid^="conv-item-"]').count();
    assert(
      projectsItemsCount === 2,
      `Expected 2 items in "Проекты" folder, got ${projectsItemsCount}`,
    );
    assert(
      (await pageAlice.locator(`[data-testid^="conv-item-"]:has-text("Борис (${runTag})")`).count()) ===
        0,
      "DM should not appear in Проекты folder yet",
    );

    // Realtime sync check: Alice's second tab should receive "Проекты" via Socket.IO
    await pageAlice2.waitForSelector('[data-testid^="folder-tab-"]:has-text("Проекты")', {
      timeout: 8_000,
    });
    results.checks.manualFolderAndRealtimeSync = { pass: true, projectsItemsCount };

    // -----------------------------------------------------------------------
    // 3. Create auto-type folder ("Каналы") with includeTypes: ["channel"]
    // -----------------------------------------------------------------------
    await pageAlice.getByTestId("open-new-folder-btn").click();
    await pageAlice.waitForSelector('[data-testid="chat-folder-modal"]', { timeout: 5_000 });
    await pageAlice.getByTestId("folder-name-input").fill("Каналы");
    await pageAlice.getByTestId("folder-icon-megaphone").click();
    await pageAlice.getByTestId("folder-type-channel").click();
    await pageAlice.getByTestId("save-folder-btn").click();
    await pageAlice.waitForSelector('[data-testid="chat-folder-modal"]', {
      state: "detached",
      timeout: 5_000,
    });

    const channelsFolderCount1 = await pageAlice.locator('[data-testid^="conv-item-"]').count();
    assert(
      channelsFolderCount1 === 1,
      `Expected 1 channel in auto-type "Каналы" folder, got ${channelsFolderCount1}`,
    );

    // Create a second channel — it should auto-appear in "Каналы" folder
    const channel2Title = `Релизы (${runTag})`;
    await pageAlice.getByTestId("open-new-channel-btn").click();
    await pageAlice.waitForSelector('[data-testid="new-channel-modal"]', { timeout: 5_000 });
    await pageAlice.getByTestId("conv-title-input").fill(channel2Title);
    await pageAlice.getByTestId("conv-create-submit").click();
    await pageAlice.waitForSelector(`[data-testid^="conv-item-"]:has-text("${channel2Title}")`, {
      timeout: 8_000,
    });

    // Switch to "Каналы" folder and verify both channels are included automatically
    await pageAlice.locator('[data-testid^="folder-tab-"]', { hasText: "Каналы" }).click();
    const channelsFolderCount2 = await pageAlice.locator('[data-testid^="conv-item-"]').count();
    assert(
      channelsFolderCount2 === 2,
      `Expected 2 channels in auto-type "Каналы" folder, got ${channelsFolderCount2}`,
    );
    results.checks.autoTypeFolder = { pass: true, countAfterSecondChannel: channelsFolderCount2 };

    // -----------------------------------------------------------------------
    // 4. Quick assign DM to "Проекты" from chat header button
    // -----------------------------------------------------------------------
    await pageAlice.getByTestId("folder-tab-all").click();
    await pageAlice
      .locator('[data-testid^="conv-item-"]', { hasText: `Борис (${runTag})` })
      .first()
      .click();
    await pageAlice.getByTestId("conv-header-folders-btn").click();
    await pageAlice.waitForSelector('[data-testid="assign-folders-modal"]', { timeout: 5_000 });
    await pageAlice
      .locator('[data-testid^="assign-folder-item-"]', { hasText: "Проекты" })
      .click();
    await pageAlice.getByTestId("save-assign-folders-btn").click();
    await pageAlice.waitForSelector('[data-testid="assign-folders-modal"]', {
      state: "detached",
      timeout: 5_000,
    });

    await pageAlice.locator('[data-testid^="folder-tab-"]', { hasText: "Проекты" }).click();
    const projectsCountAfterAssign = await pageAlice.locator('[data-testid^="conv-item-"]').count();
    assert(
      projectsCountAfterAssign === 3,
      `Expected 3 items in "Проекты" after quick assign, got ${projectsCountAfterAssign}`,
    );

    const unifiedShot = path.join(OUT_DIR, "folders-unified-sidebar.png");
    await pageAlice.screenshot({ path: unifiedShot });
    results.screenshots.push(unifiedShot);
    results.checks.quickAssignFromHeader = { pass: true, projectsCountAfterAssign };

    // -----------------------------------------------------------------------
    // 5. Rename folder + verify persistence after full page reload
    // -----------------------------------------------------------------------
    const projectsTab = pageAlice.locator('[data-testid^="folder-tab-"]', { hasText: "Проекты" });
    const projectsTabTestId = await projectsTab.getAttribute("data-testid");
    const projectsFolderId = projectsTabTestId?.replace("folder-tab-", "");
    assert(Boolean(projectsFolderId), "Could not extract folder id");

    await pageAlice.getByTestId(`folder-edit-${projectsFolderId}`).click();
    await pageAlice.waitForSelector('[data-testid="chat-folder-modal"]', { timeout: 5_000 });
    await pageAlice.getByTestId("folder-name-input").fill("Важные");
    await pageAlice.getByTestId("save-folder-btn").click();
    await pageAlice.waitForSelector('[data-testid="chat-folder-modal"]', {
      state: "detached",
      timeout: 5_000,
    });
    await pageAlice.waitForSelector(`[data-testid="folder-tab-${projectsFolderId}"]:has-text("Важные")`, {
      timeout: 5_000,
    });

    // Reload and verify persistence from PostgreSQL
    await pageAlice.reload({ waitUntil: "networkidle" });
    await pageAlice.waitForSelector(`[data-testid="folder-tab-${projectsFolderId}"]:has-text("Важные")`, {
      timeout: 10_000,
    });
    results.checks.editAndPersistence = { pass: true, folderId: projectsFolderId };

    // -----------------------------------------------------------------------
    // 6. Security check: Bob cannot modify or delete Alice's folder
    // -----------------------------------------------------------------------
    const bobToken = await pageBob.evaluate(() => localStorage.getItem("lsm_comms_token"));
    const patchRes = await fetch(`${WEB_URL}/api/v1/chat-folders/${projectsFolderId}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${bobToken}`,
      },
      body: JSON.stringify({ name: "Hacked" }),
    });
    const patchText = await patchRes.text();
    assert(
      patchRes.status === 404,
      `Expected 404 when Bob patches Alice's folder, got ${patchRes.status}: ${patchText}`,
    );

    const delRes = await fetch(`${WEB_URL}/api/v1/chat-folders/${projectsFolderId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${bobToken}` },
    });
    assert(delRes.status === 404, `Expected 404 when Bob deletes Alice's folder, got ${delRes.status}`);
    results.checks.folderOwnershipIsolation = {
      pass: true,
      patchStatus: patchRes.status,
      deleteStatus: delRes.status,
    };

    // -----------------------------------------------------------------------
    // 7. Delete folder ("Важные") and verify conversations remain in "Все"
    // -----------------------------------------------------------------------
    await pageAlice.getByTestId(`folder-edit-${projectsFolderId}`).click();
    await pageAlice.waitForSelector('[data-testid="chat-folder-modal"]', { timeout: 5_000 });
    await pageAlice.getByTestId("delete-folder-btn").click();
    await pageAlice.getByTestId("confirm-delete-folder-btn").click();
    await pageAlice.waitForSelector('[data-testid="chat-folder-modal"]', {
      state: "detached",
      timeout: 5_000,
    });
    await pageAlice.waitForSelector(`[data-testid="folder-tab-${projectsFolderId}"]`, {
      state: "detached",
      timeout: 5_000,
    });

    const allCountAfterDelete = await pageAlice.locator('[data-testid^="conv-item-"]').count();
    assert(
      allCountAfterDelete >= 4,
      `Expected >= 4 conversations intact in "Все" after folder deletion, got ${allCountAfterDelete}`,
    );
    results.checks.deleteFolderKeepsChats = { pass: true, allCountAfterDelete };

    // -----------------------------------------------------------------------
    // 8. Pin chats + Reorder pinned chats + Persistence across reload
    // -----------------------------------------------------------------------
    const groupRow = pageAlice.locator('[data-testid^="conv-item-"]', { hasText: groupTitle }).first();
    const channelRow = pageAlice
      .locator('[data-testid^="conv-item-"]', { hasText: channelTitle })
      .first();
    const dmRow = pageAlice
      .locator('[data-testid^="conv-item-"]', { hasText: `Борис (${runTag})` })
      .first();

    const groupId = (await groupRow.getAttribute("data-testid"))?.replace("conv-item-", "");
    const channelId = (await channelRow.getAttribute("data-testid"))?.replace("conv-item-", "");
    const dmId = (await dmRow.getAttribute("data-testid"))?.replace("conv-item-", "");
    assert(Boolean(groupId && channelId && dmId), "Could not resolve conversation IDs");

    // Pin Group, Channel, and DM via chat header Pin button
    await groupRow.click();
    await pageAlice.getByTestId("conv-header-pin-btn").click();
    await pageAlice.waitForSelector(`[data-testid="conv-pinned-icon-${groupId}"]`, {
      timeout: 5_000,
    });

    await channelRow.click();
    await pageAlice.getByTestId("conv-header-pin-btn").click();
    await pageAlice.waitForSelector(`[data-testid="conv-pinned-icon-${channelId}"]`, {
      timeout: 5_000,
    });

    await dmRow.click();
    await pageAlice.getByTestId("conv-header-pin-btn").click();
    await pageAlice.waitForSelector(`[data-testid="conv-pinned-icon-${dmId}"]`, {
      timeout: 5_000,
    });

    // Enable pinned reorder mode and move DM up twice so it becomes #1
    await pageAlice.getByTestId("toggle-pin-reorder-btn").click();
    await pageAlice.getByTestId(`pin-move-up-${dmId}`).click();
    await pageAlice.waitForTimeout(250);
    await pageAlice.getByTestId(`pin-move-up-${dmId}`).click();
    await pageAlice.waitForTimeout(300);
    await pageAlice.getByTestId("toggle-pin-reorder-btn").click();

    const firstConvTestIdBeforeReload = await pageAlice
      .locator('[data-testid^="conv-item-"]')
      .first()
      .getAttribute("data-testid");
    assert(
      firstConvTestIdBeforeReload === `conv-item-${dmId}`,
      `Expected DM to be first pinned item, got ${firstConvTestIdBeforeReload}`,
    );

    // Reload and verify pinned order persisted in PostgreSQL
    await pageAlice.reload({ waitUntil: "networkidle" });
    await pageAlice.waitForSelector(`[data-testid="conv-pinned-icon-${dmId}"]`, {
      timeout: 10_000,
    });
    const firstConvTestIdAfterReload = await pageAlice
      .locator('[data-testid^="conv-item-"]')
      .first()
      .getAttribute("data-testid");
    assert(
      firstConvTestIdAfterReload === `conv-item-${dmId}`,
      `Expected pinned order to persist after reload, got ${firstConvTestIdAfterReload}`,
    );
    results.checks.pinAndReorderPersistence = {
      pass: true,
      firstPinnedId: dmId,
    };

    // -----------------------------------------------------------------------
    // 9. Unread badges (+1..+N) on group, nav tab, folder & in-app toast
    // -----------------------------------------------------------------------
    // Alice stays on DM while Bob sends 2 messages to the Group
    await pageAlice.getByTestId(`conv-item-${dmId}`).click();

    await pageBob.locator('[data-testid^="conv-item-"]', { hasText: groupTitle }).first().click();
    await pageBob.getByPlaceholder("Написать в чат...").fill("Первое новое сообщение в группе");
    await pageBob.getByPlaceholder("Написать в чат...").press("Enter");
    await pageBob.waitForTimeout(250);
    await pageBob.getByPlaceholder("Написать в чат...").fill("Второе новое сообщение в группе");
    await pageBob.getByPlaceholder("Написать в чат...").press("Enter");

    // Verify Alice sees toast + "+2" badge on group + "+2" badge on Chats nav tab
    await pageAlice.waitForSelector('[data-testid="message-notification-toast"]', {
      timeout: 8_000,
    });
    const groupUnreadBadge = pageAlice.getByTestId(`conv-unread-badge-${groupId}`);
    await groupUnreadBadge.waitFor({ timeout: 8_000 });
    await pageAlice.waitForFunction(
      (id) => {
        const el = document.querySelector(`[data-testid="conv-unread-badge-${id}"]`);
        return el && el.textContent?.trim() === "+2";
      },
      groupId,
      { timeout: 8_000 },
    );

    const navUnreadText = await pageAlice.getByTestId("nav-chats-unread-badge").textContent();
    assert(
      navUnreadText?.trim() === "+2",
      `Expected "+2" on Chats nav tab badge, got "${navUnreadText}"`,
    );

    const pinsUnreadShot = path.join(OUT_DIR, "folders-pins-unread.png");
    await pageAlice.screenshot({ path: pinsUnreadShot });
    results.screenshots.push(pinsUnreadShot);

    // Click the group to open it — unread badge should clear and stay cleared after reload
    await pageAlice.getByTestId(`conv-item-${groupId}`).click();
    await pageAlice.waitForSelector(`[data-testid="conv-unread-badge-${groupId}"]`, {
      state: "detached",
      timeout: 5_000,
    });
    await pageAlice.waitForTimeout(300);
    await pageAlice.reload({ waitUntil: "networkidle" });
    await pageAlice.waitForSelector(`[data-testid="conv-item-${groupId}"]`, { timeout: 10_000 });
    assert(
      (await pageAlice.locator(`[data-testid="conv-unread-badge-${groupId}"]`).count()) === 0,
      "Unread badge should stay cleared after reload",
    );
    results.checks.unreadBadgesAndNotifications = {
      pass: true,
      navUnreadText: navUnreadText?.trim(),
    };

    results.finishedAt = new Date().toISOString();
    results.passed = true;

    const outPath = path.join(OUT_DIR, "e2e-chat-folders-report.json");
    fs.writeFileSync(outPath, JSON.stringify(results, null, 2));
    console.log(JSON.stringify(results, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("E2E CHAT FOLDERS FAILED:", err);
  process.exit(1);
});
