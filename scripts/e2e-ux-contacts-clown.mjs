import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const WEB_URL = process.env.E2E_WEB_URL || "http://localhost:5173";
const API_BASE = process.env.E2E_API_URL || "http://127.0.0.1:4000";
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

  const token = await page.evaluate(() => localStorage.getItem("lsm_comms_token"));
  const meRes = await fetch(`${API_BASE}/api/v1/auth/me`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const meJson = await meRes.json();
  return { token, user: meJson.user };
}

function promoteUserToAdminInDb(email) {
  const safeEmail = email.replace(/[^a-zA-Z0-9@._+-]/g, "");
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
      `UPDATE users SET role='admin' WHERE email='${safeEmail}';`,
    ],
    { stdio: "pipe" },
  );
}

async function main() {
  const results = {
    startedAt: new Date().toISOString(),
    webUrl: WEB_URL,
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
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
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
    const ctxAdmin = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      permissions: ["camera", "microphone"],
    });
    const ctxEmp = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      permissions: ["camera", "microphone"],
    });
    contexts.push(ctxAdmin, ctxEmp);

    const pageAdmin = await ctxAdmin.newPage();
    const pageEmp = await ctxEmp.newPage();
    trackErrors("ADMIN", pageAdmin);
    trackErrors("EMPLOYEE", pageEmp);

    const runTag = Date.now();
    const adminEmail = `admin_ux_${runTag}@company.local`;
    const empEmail = `colleague_ux_${runTag}@company.local`;

    const { user: initialAdmin } = await registerUser(pageAdmin, {
      displayName: "Роман (Админ)",
      email: adminEmail,
      password: "Password123!",
    });
    const { token: empToken, user: empUser } = await registerUser(pageEmp, {
      displayName: "Дмитрий (DevOps)",
      email: empEmail,
      password: "Password123!",
    });

    // Promote first test account in local dev DB so admin-only UI & API permissions are tested cleanly
    promoteUserToAdminInDb(adminEmail);
    await pageAdmin.reload({ waitUntil: "networkidle" });
    await pageAdmin.waitForSelector('[data-testid="nav-tab-contacts"]', { timeout: 10_000 });
    await pageAdmin.waitForSelector('header :text-is("Админ")', { timeout: 10_000 });

    // -----------------------------------------------------------------------
    // Scenario 1: Contacts Book, Admin-Only Tags, Tag Filtering & Telegram Chat
    // -----------------------------------------------------------------------
    await pageEmp.getByTestId("nav-tab-contacts").click();
    await pageEmp.waitForSelector('[data-testid="contacts-panel"]', { timeout: 8_000 });
    await pageEmp.waitForSelector(`[data-testid="contact-card-${initialAdmin.id}"]`, {
      timeout: 8_000,
    });
    const empEditBtnCount = await pageEmp.locator('[data-testid="edit-contact-tags-btn"]').count();
    assert(empEditBtnCount === 0, `Non-admin employee must not see edit tags buttons, saw ${empEditBtnCount}`);

    const nonAdminPatchRes = await fetch(`${API_BASE}/api/v1/users/${empUser.id}/tags`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${empToken}`,
      },
      body: JSON.stringify({ tags: ["Unauthorized"] }),
    });
    assert(
      nonAdminPatchRes.status === 403,
      `Expected 403 for non-admin tag edit, got ${nonAdminPatchRes.status}`,
    );

    await pageAdmin.getByTestId("nav-tab-contacts").click();
    await pageAdmin.waitForSelector('[data-testid="contacts-panel"]', { timeout: 8_000 });
    await pageAdmin.getByTestId("contacts-search").fill(empEmail);
    const empCardOnAdmin = pageAdmin.getByTestId(`contact-card-${empUser.id}`);
    await empCardOnAdmin.waitFor({ timeout: 8_000 });

    await empCardOnAdmin.getByTestId("edit-contact-tags-btn").click();
    await pageAdmin.waitForSelector('[data-testid="contact-tags-modal"]', { timeout: 5_000 });
    await pageAdmin.getByTestId("contact-tag-input").fill("DevOps");
    await pageAdmin.getByTestId("contact-tag-input").press("Enter");
    await pageAdmin.getByTestId("contact-tag-input").fill("Backend");
    await pageAdmin.getByTestId("contact-tag-input").press("Enter");
    await pageAdmin.getByTestId("save-contact-tags-btn").click();
    await pageAdmin.waitForSelector('[data-testid="contact-tags-modal"]', {
      state: "detached",
      timeout: 8_000,
    });

    await pageAdmin.getByTestId("contacts-search").fill("");
    await pageAdmin.waitForSelector('[data-testid="contacts-tag-filter-DevOps"]', { timeout: 8_000 });
    await pageAdmin.waitForFunction(
      () => document.querySelectorAll('[data-testid^="contact-card-"]').length >= 2,
      null,
      { timeout: 8_000 },
    );
    const unfilteredCardCount = await pageAdmin.locator('[data-testid^="contact-card-"]').count();
    await pageAdmin.getByTestId("contacts-tag-filter-DevOps").click();
    await pageAdmin.waitForFunction(
      (maxCards) => {
        const pill = document.querySelector('[data-testid="contacts-tag-filter-DevOps"]');
        const cards = document.querySelectorAll('[data-testid^="contact-card-"]');
        return Boolean(pill && pill.className.includes("3390ec") && cards.length >= 1 && cards.length < maxCards);
      },
      unfilteredCardCount,
      { timeout: 8_000 },
    );
    await empCardOnAdmin.waitFor({ timeout: 8_000 });
    await pageAdmin
      .locator(`[data-testid="contact-card-${empUser.id}"] [data-testid="contact-tag-pill"]`, {
        hasText: "DevOps",
      })
      .waitFor({ timeout: 5_000 });
    await pageAdmin
      .locator(`[data-testid="contact-card-${empUser.id}"] [data-testid="contact-tag-pill"]`, {
        hasText: "Backend",
      })
      .waitFor({ timeout: 5_000 });

    const contactsShot = path.join(OUT_DIR, "e2e-contacts-book.png");
    await pageAdmin.screenshot({ path: contactsShot });
    results.screenshots.push(contactsShot);
    results.checks.contactsBookAndAdminTags = {
      pass: true,
      nonAdminPatchStatus: nonAdminPatchRes.status,
      assignedTags: ["DevOps", "Backend"],
    };

    // Start DM directly from Contact Card & verify Telegram Bubbles + Frameless Sticker
    await empCardOnAdmin.getByTestId("contact-dm-btn").click();
    await pageAdmin.waitForSelector('[placeholder="Написать в чат..."]', { timeout: 8_000 });

    await pageAdmin
      .getByPlaceholder("Написать в чат...")
      .fill("Привет, Дмитрий! Тестируем новый Telegram-стиль чата.");
    await pageAdmin.getByPlaceholder("Написать в чат...").press("Enter");
    await pageAdmin.waitForSelector('[data-bubble-side="outgoing"]', { timeout: 8_000 });

    await pageAdmin.getByTestId("chat-media-picker-btn").click();
    await pageAdmin.waitForSelector('[data-testid="media-picker-popover"]', { timeout: 5_000 });
    await pageAdmin.getByTestId("picker-tab-stickers").click();
    await pageAdmin.locator('[data-testid^="sticker-item-"]').first().click();
    await pageAdmin.waitForFunction(
      () => {
        const img = document.querySelector('[data-testid="chat-sticker-img"]');
        return Boolean(img && img.complete && img.naturalWidth > 0);
      },
      { timeout: 8_000 },
    );

    await pageEmp.getByTestId("nav-tab-chats").click();
    const dmWithAdmin = pageEmp
      .locator('[data-testid^="conv-item-"]', { hasText: "Роман (Админ)" })
      .first();
    await dmWithAdmin.waitFor({ timeout: 10_000 });
    await dmWithAdmin.click();
    await pageEmp.waitForSelector("text=Привет, Дмитрий! Тестируем новый Telegram-стиль чата.", {
      timeout: 8_000,
    });
    await pageEmp
      .getByPlaceholder("Написать в чат...")
      .fill("Очень чисто выглядит — пузыри, даты и стикеры без рамок!");
    await pageEmp.getByPlaceholder("Написать в чат...").press("Enter");

    await pageAdmin.waitForSelector('[data-bubble-side="incoming"]', { timeout: 8_000 });
    const bubbleCheck = await pageAdmin.evaluate(() => ({
      outgoingCount: document.querySelectorAll('[data-bubble-side="outgoing"]').length,
      incomingCount: document.querySelectorAll('[data-bubble-side="incoming"]').length,
    }));
    assert(
      bubbleCheck.outgoingCount >= 2 && bubbleCheck.incomingCount >= 1,
      `Expected >=2 outgoing and >=1 incoming Telegram bubbles, got ${JSON.stringify(bubbleCheck)}`,
    );

    const telegramChatShot = path.join(OUT_DIR, "e2e-telegram-chat.png");
    await pageAdmin.screenshot({ path: telegramChatShot });
    results.screenshots.push(telegramChatShot);
    results.checks.telegramChatUx = { pass: true, ...bubbleCheck };

    // -----------------------------------------------------------------------
    // Scenario 2: Icon-First Call Studio, Toasts, Floating Reactions & 5+ Clown Mask
    // -----------------------------------------------------------------------
    const meetingTitle = `Ретро UX (${runTag})`;
    await pageAdmin.getByTestId("nav-tab-meetings").click();
    await pageAdmin.waitForSelector('[data-testid="instant-meeting-btn"]', {
      timeout: 8_000,
    });
    await pageAdmin.getByTestId("open-schedule-meeting-modal-btn").click();
    await pageAdmin.waitForSelector('[data-testid="meeting-modal"]', { timeout: 5_000 });
    await pageAdmin.getByTestId("meeting-modal-title").fill(meetingTitle);
    await pageAdmin.getByTestId("meeting-modal-submit").click();
    await pageAdmin.waitForSelector(`text=${meetingTitle}`, { timeout: 8_000 });

    const createdCard = pageAdmin.locator("div.cursor-pointer", { hasText: meetingTitle }).first();
    const slugText = await createdCard.locator("text=/Код: [a-z0-9-]+/").textContent();
    const slug = slugText?.match(/Код:\s*([a-z0-9-]+)/)?.[1];
    assert(slug, "Could not extract meeting slug");

    await createdCard.getByRole("button", { name: "Войти в ВКС" }).click();
    await pageAdmin.waitForSelector('[data-testid="prejoin-screen"]', { timeout: 10_000 });
    await pageAdmin.getByTestId("prejoin-join").click();
    await pageAdmin.waitForSelector('[data-testid="rtc-status"]:has-text("Подключено")', {
      timeout: 15_000,
    });
    await pageAdmin.waitForSelector('[data-testid="participant-count"]:has-text("Участников: 1")', {
      timeout: 10_000,
    });

    // Launch 4 more guest peers -> total 5 participants in room
    const guestPages = [];
    for (let i = 1; i <= 4; i += 1) {
      const ctx = await browser.newContext({
        viewport: { width: 1280, height: 720 },
        permissions: ["camera", "microphone"],
      });
      contexts.push(ctx);
      const guestPage = await ctx.newPage();
      trackErrors(`GUEST_${i}`, guestPage);
      await guestPage.goto(`${WEB_URL}/m/${slug}`, { waitUntil: "networkidle" });
      await guestPage.waitForSelector('[data-testid="prejoin-screen"]', { timeout: 10_000 });
      await guestPage.getByTestId("prejoin-guest-name").fill(`Участник ${i}`);
      await guestPage.getByTestId("prejoin-join").click();
      await guestPage.waitForSelector('[data-testid="rtc-status"]:has-text("Подключено")', {
        timeout: 20_000,
      });
      guestPages.push(guestPage);
    }

    await pageAdmin.waitForSelector('[data-testid="participant-count"]:has-text("Участников: 5")', {
      timeout: 25_000,
    });
    await pageAdmin.waitForSelector('[data-testid="call-toast-stack"]', { timeout: 8_000 });

    // Test regular floating reaction 🔥
    await guestPages[0].getByTestId("call-reactions-btn").click();
    await guestPages[0].waitForSelector('[data-testid="call-reactions-tray"]', { timeout: 5_000 });
    await guestPages[0].getByTestId("call-react-🔥").click();
    await pageAdmin.waitForSelector('[data-testid="floating-reaction"]:has-text("🔥")', {
      timeout: 8_000,
    });
    results.checks.floatingReactionFire = { pass: true };

    // Trigger 5+ Clown Mask Easter Egg: all 4 guests send 🤡 -> rendered on 5th participant (Admin)
    for (const gp of guestPages) {
      await gp.getByTestId("call-reactions-btn").click();
      await gp.waitForSelector('[data-testid="call-reactions-tray"]', { timeout: 5_000 });
      await gp.getByTestId("call-react-🤡").click();
      await pageAdmin.waitForTimeout(300);
    }

    const maskSelector = `[data-testid="clown-mask-overlay"][data-target-identity="user:${initialAdmin.id}"]`;
    try {
      await pageAdmin.waitForSelector(maskSelector, { timeout: 15_000 });
      await pageAdmin.waitForSelector('[data-testid="clown-mask-badge"]', { timeout: 10_000 });
      await pageAdmin.waitForSelector('[data-testid="call-toast"]:has-text("🤡")', { timeout: 10_000 });
    } catch (waitErr) {
      const diag = await pageAdmin.evaluate(() => ({
        participantCount: document.querySelector('[data-testid="participant-count"]')?.textContent,
        floatingReactions: [...document.querySelectorAll('[data-testid="floating-reaction"]')].map((e) => e.textContent),
        toasts: [...document.querySelectorAll('[data-testid="call-toast"]')].map((e) => e.textContent),
        overlays: [...document.querySelectorAll('[data-testid="clown-mask-overlay"]')].map((e) => {
          const r = e.getBoundingClientRect();
          const st = window.getComputedStyle(e);
          return {
            target: e.getAttribute("data-target-identity"),
            w: e.width,
            h: e.height,
            rect: { x: r.x, y: r.y, w: r.width, h: r.height },
            display: st.display,
            visibility: st.visibility,
            opacity: st.opacity,
          };
        }),
        badges: document.querySelectorAll('[data-testid="clown-mask-badge"]').length,
        tilesCount: document.querySelectorAll(".lk-participant-tile").length,
      }));
      console.error("CLOWN MASK DIAGNOSTIC:", JSON.stringify(diag, null, 2));
      throw waitErr;
    }

    // Let RAF draw several frames on canvas and verify real non-transparent mask pixels
    await pageAdmin.waitForTimeout(600);
    const canvasPixels = await pageAdmin.evaluate((sel) => {
      const canvas = document.querySelector(sel);
      if (!(canvas instanceof HTMLCanvasElement)) return { ok: false, reason: "no-canvas" };
      const ctx = canvas.getContext("2d");
      if (!ctx || canvas.width === 0 || canvas.height === 0) {
        return { ok: false, reason: "zero-size", w: canvas.width, h: canvas.height };
      }
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let nonTransparent = 0;
      for (let i = 3; i < data.length; i += 4) {
        if (data[i] > 10) nonTransparent += 1;
      }
      return {
        ok: nonTransparent > 500,
        nonTransparent,
        w: canvas.width,
        h: canvas.height,
        targetIdentity: canvas.getAttribute("data-target-identity"),
      };
    }, maskSelector);
    assert(
      canvasPixels.ok,
      `Expected clown mask canvas to draw pixels, got ${JSON.stringify(canvasPixels)}`,
    );

    // Send one extra floating reaction right before screenshot so both floating emoji and mask show clearly
    await guestPages[1].getByTestId("call-reactions-btn").click();
    await guestPages[1].waitForSelector('[data-testid="call-reactions-tray"]', { timeout: 5_000 });
    await guestPages[1].getByTestId("call-react-🎉").click();
    await pageAdmin.waitForSelector('[data-testid="floating-reaction"]:has-text("🎉")', {
      timeout: 5_000,
    });

    const clownShot = path.join(OUT_DIR, "e2e-call-clown-easter-egg.png");
    await pageAdmin.screenshot({ path: clownShot });
    results.screenshots.push(clownShot);
    results.checks.clownMaskEasterEgg5Peers = {
      pass: true,
      participantCount: 5,
      targetIdentity: `user:${initialAdmin.id}`,
      canvasNonTransparentPixels: canvasPixels.nonTransparent,
    };

    assert(
      results.consoleErrors.length === 0,
      `Unexpected browser console errors: ${results.consoleErrors.join("; ")}`,
    );
    results.checks.zeroConsoleErrors = { pass: true };

    results.passed = true;
    const reportPath = path.join(OUT_DIR, "e2e-ux-report.json");
    fs.writeFileSync(reportPath, JSON.stringify(results, null, 2));
    console.log(JSON.stringify(results, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("UX E2E FAILED:", err);
  process.exit(1);
});
