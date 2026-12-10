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

async function generateHighResPng(page, filePath, width = 2400, height = 1600) {
  const base64 = await page.evaluate(
    ({ w, h }) => {
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      const grad = ctx.createLinearGradient(0, 0, w, h);
      grad.addColorStop(0, "#1d4ed8");
      grad.addColorStop(0.5, "#0ea5e9");
      grad.addColorStop(1, "#10b981");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);
      // Add deterministic noise/details so PNG is large and compression difference is clear
      for (let i = 0; i < 600; i += 1) {
        ctx.fillStyle = `rgba(${(i * 37) % 255}, ${(i * 73) % 255}, ${(i * 113) % 255}, 0.45)`;
        ctx.fillRect((i * 97) % w, (i * 53) % h, 40, 40);
      }
      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 96px sans-serif";
      ctx.fillText(`LSM.Comms ${w}x${h}`, 120, 220);
      return canvas.toDataURL("image/png").split(",")[1];
    },
    { w: width, h: height },
  );
  const buf = Buffer.from(base64, "base64");
  fs.writeFileSync(filePath, buf);
  return buf.length;
}

async function main() {
  const results = {
    startedAt: new Date().toISOString(),
    webUrl: WEB_URL,
    checks: {},
    metrics: {},
    consoleErrors: [],
    screenshots: [],
  };

  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ["--no-sandbox"],
  });

  try {
    const ctxAlice = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const ctxBob = await browser.newContext({ viewport: { width: 1440, height: 900 } });

    const pageAlice = await ctxAlice.newPage();
    const pageBob = await ctxBob.newPage();

    for (const [who, page] of [
      ["ALICE", pageAlice],
      ["BOB", pageBob],
    ]) {
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          results.consoleErrors.push(`[${who}] ${msg.text()}`);
        }
      });
      page.on("pageerror", (err) => {
        results.consoleErrors.push(`[${who} PAGEERROR] ${err.message}`);
      });
    }

    const runTag = Date.now();
    const aliceEmail = `chat_ux_alice_${runTag}@company.local`;
    const bobEmail = `chat_ux_bob_${runTag}@company.local`;

    await registerUser(pageAlice, {
      displayName: "Алиса UX",
      email: aliceEmail,
      password: "Password123!",
    });
    await registerUser(pageBob, {
      displayName: "Борис UX",
      email: bobEmail,
      password: "Password123!",
    });

    // Open DM between Alice and Bob
    await pageAlice.getByTestId("open-new-dm-btn").click();
    await pageAlice.waitForSelector('[data-testid="new-dm-modal"]', { timeout: 5_000 });
    await pageAlice.locator('[data-testid^="dm-user-"]', { hasText: bobEmail }).first().click();
    await pageAlice.waitForSelector('input[placeholder="Написать в чат..."]', { timeout: 5_000 });

    // Seed 24 messages via API from Alice's localStorage token so chat has real overflow
    const aliceAuth = await pageAlice.evaluate(() => ({
      token: localStorage.getItem("lsm_comms_token"),
    }));
    assert(aliceAuth.token, "Alice token must exist");

    // Send 1 message via UI first so conversation exists and Bob sees it
    await pageAlice.getByPlaceholder("Написать в чат...").fill("Сообщение #1 — старт переписки");
    await pageAlice.getByPlaceholder("Написать в чат...").press("Enter");
    await pageAlice.waitForSelector("text=Сообщение #1 — старт переписки", { timeout: 8_000 });

    // Fetch conversationId via API and add 23 more messages
    const convId = await pageAlice.evaluate(async (tok) => {
      const res = await fetch("/api/v1/conversations", {
        headers: { authorization: `Bearer ${tok}` },
      });
      const data = await res.json();
      const dm = data.conversations.find((c) => c.type === "dm");
      for (let i = 2; i <= 25; i += 1) {
        await fetch(`/api/v1/conversations/${dm.id}/messages`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${tok}`,
          },
          body: JSON.stringify({
            content: `История переписки #${i} — проверка автоскролла вниз при открытии чата`,
          }),
        });
      }
      return dm.id;
    }, aliceAuth.token);
    assert(convId, "Conversation ID must be found");

    // -----------------------------------------------------------------------
    // Check 1: Auto-scroll to bottom on chat open & reload + scroll-down btn
    // -----------------------------------------------------------------------
    await pageBob.reload({ waitUntil: "networkidle" });
    await pageBob.waitForSelector('[data-testid="nav-tab-chats"]', { timeout: 10_000 });
    await pageBob.locator('[data-testid^="conv-item-"]', { hasText: "Алиса UX" }).first().click();
    await pageBob.waitForSelector("text=История переписки #25", { timeout: 10_000 });
    await pageBob.waitForTimeout(300);

    const bobScrollMetrics = await pageBob.evaluate(() => {
      const list = document.querySelector('[data-testid="chat-message-list"]');
      return {
        scrollTop: list.scrollTop,
        scrollHeight: list.scrollHeight,
        clientHeight: list.clientHeight,
        distanceFromBottom: list.scrollHeight - list.scrollTop - list.clientHeight,
      };
    });
    results.metrics.scrollOnOpen = bobScrollMetrics;
    assert(
      bobScrollMetrics.scrollHeight > bobScrollMetrics.clientHeight + 200,
      `Message list must overflow to test auto-scroll (got ${JSON.stringify(bobScrollMetrics)})`,
    );
    assert(
      bobScrollMetrics.distanceFromBottom <= 16,
      `Chat must open scrolled to the very bottom (distanceFromBottom=${bobScrollMetrics.distanceFromBottom})`,
    );

    // Scroll up manually and verify floating scroll-to-bottom button works
    await pageBob.evaluate(() => {
      const list = document.querySelector('[data-testid="chat-message-list"]');
      list.scrollTop = 0;
      list.dispatchEvent(new Event("scroll"));
    });
    await pageBob.waitForSelector('[data-testid="chat-scroll-to-bottom-btn"]', { timeout: 5_000 });
    await pageBob.getByTestId("chat-scroll-to-bottom-btn").click();
    await pageBob.waitForFunction(
      () => {
        const list = document.querySelector('[data-testid="chat-message-list"]');
        return list && list.scrollHeight - list.scrollTop - list.clientHeight <= 20;
      },
      { timeout: 5_000 },
    );
    results.checks.autoScrollToBottomOnOpen = { pass: true };

    // -----------------------------------------------------------------------
    // Check 2: Multiple pins — Pin for everyone vs Pin for myself
    // -----------------------------------------------------------------------
    await pageAlice.reload({ waitUntil: "networkidle" });
    await pageAlice.waitForSelector('[data-testid="nav-tab-chats"]', { timeout: 10_000 });
    await pageAlice.locator('[data-testid^="conv-item-"]', { hasText: "Борис UX" }).first().click();
    await pageAlice.waitForSelector("text=История переписки #25", { timeout: 10_000 });

    // Pin #25 for everyone
    const msg25Alice = pageAlice.locator('[data-message-id]', { hasText: "История переписки #25" }).first();
    await msg25Alice.hover();
    await msg25Alice.getByTestId("pin-message-btn").click();
    await pageAlice.waitForSelector('[data-testid="pin-scope-dialog"]', { timeout: 5_000 });
    await pageAlice.getByTestId("pin-for-all-btn").click();

    await pageAlice.waitForSelector('[data-testid="pinned-bar"]:has-text("История переписки #25")', {
      timeout: 8_000,
    });
    await pageBob.waitForSelector('[data-testid="pinned-bar"]:has-text("История переписки #25")', {
      timeout: 8_000,
    });

    // Pin #24 ONLY for Alice (personal pin)
    const msg24Alice = pageAlice.locator('[data-message-id]', { hasText: "История переписки #24" }).first();
    await msg24Alice.hover();
    await msg24Alice.getByTestId("pin-message-btn").click();
    await pageAlice.waitForSelector('[data-testid="pin-scope-dialog"]', { timeout: 5_000 });
    await pageAlice.getByTestId("pin-for-self-btn").click();

    await pageAlice.waitForSelector('[data-testid="pinned-list-btn"]:has-text("2")', {
      timeout: 8_000,
    });
    await pageAlice.waitForSelector('[data-testid="pinned-bar"]:has-text("Для меня")', {
      timeout: 5_000,
    });

    // Bob must still see ONLY 1 pinned message (not Alice's personal pin)
    await pageBob.waitForTimeout(400);
    const bobPinCountText = await pageBob.getByTestId("pinned-list-btn").innerText();
    assert(
      bobPinCountText.trim() === "1",
      `Bob should see only 1 global pin, got "${bobPinCountText.trim()}"`,
    );

    // Pin #23 for everyone -> Alice has 3 pins, Bob has 2 pins
    const msg23Alice = pageAlice.locator('[data-message-id]', { hasText: "История переписки #23" }).first();
    await msg23Alice.hover();
    await msg23Alice.getByTestId("pin-message-btn").click();
    await pageAlice.waitForSelector('[data-testid="pin-scope-dialog"]', { timeout: 5_000 });
    await pageAlice.getByTestId("pin-for-all-btn").click();

    await pageAlice.waitForSelector('[data-testid="pinned-list-btn"]:has-text("3")', {
      timeout: 8_000,
    });
    await pageBob.waitForSelector('[data-testid="pinned-list-btn"]:has-text("2")', {
      timeout: 8_000,
    });

    // Open Pinned Messages Drawer on Alice and verify filters
    await pageAlice.getByTestId("pinned-list-btn").click();
    await pageAlice.waitForSelector('[data-testid="pinned-messages-drawer"]', { timeout: 5_000 });
    const allCount = await pageAlice.locator('[data-testid="pinned-drawer-item"]').count();
    assert(allCount === 3, `Expected 3 pinned items in All tab, got ${allCount}`);

    await pageAlice.getByTestId("pinned-filter-global").click();
    const globalCount = await pageAlice.locator('[data-testid="pinned-drawer-item"]').count();
    assert(globalCount === 2, `Expected 2 pinned items in Global tab, got ${globalCount}`);

    await pageAlice.getByTestId("pinned-filter-self").click();
    const selfCount = await pageAlice.locator('[data-testid="pinned-drawer-item"]').count();
    assert(selfCount === 1, `Expected 1 pinned item in Self tab, got ${selfCount}`);

    const pinsShot = path.join(OUT_DIR, "chat-ux-pins-drawer.png");
    await pageAlice.screenshot({ path: pinsShot });
    results.screenshots.push(pinsShot);

    await pageAlice.keyboard.press("Escape");
    await pageAlice.waitForSelector('[data-testid="pinned-messages-drawer"]', {
      state: "detached",
      timeout: 5_000,
    });

    results.checks.multiplePinsGlobalAndPersonal = {
      pass: true,
      aliceTotalPins: allCount,
      aliceGlobalPins: globalCount,
      alicePersonalPins: selfCount,
      bobVisiblePins: 2,
    };

    // -----------------------------------------------------------------------
    // Check 3 & 4: Telegram attachment composer (caption + Fast vs Full-res photo + multi-file)
    // -----------------------------------------------------------------------
    const highResPngPath = path.join(OUT_DIR, "test-2400x1600.png");
    const originalSizeBytes = await generateHighResPng(pageAlice, highResPngPath, 2400, 1600);
    results.metrics.originalHighResBytes = originalSizeBytes;

    // 3a. Fast (compressed) upload with pre-filled caption from main input
    await pageAlice.getByPlaceholder("Написать в чат...").fill("Быстрое фото со сжатием");
    await pageAlice.getByTestId("chat-file-input").setInputFiles(highResPngPath);
    await pageAlice.waitForSelector('[data-testid="attachment-composer-modal"]', { timeout: 5_000 });
    await pageAlice.waitForSelector('[data-testid="photo-quality-selector"]', { timeout: 5_000 });

    const prefilledCaption = await pageAlice.getByTestId("attachment-caption-input").inputValue();
    assert(
      prefilledCaption === "Быстрое фото со сжатием",
      `Caption should be pre-filled from composer input, got "${prefilledCaption}"`,
    );

    const composerShot = path.join(OUT_DIR, "chat-ux-attachment-composer.png");
    await pageAlice.screenshot({ path: composerShot });
    results.screenshots.push(composerShot);

    // Ensure "Быстро (сжатие)" is selected and send
    await pageAlice.getByTestId("photo-quality-fast").click();
    await pageAlice.getByTestId("attachment-send-btn").click();
    await pageAlice.waitForSelector('[data-testid="attachment-composer-modal"]', {
      state: "detached",
      timeout: 15_000,
    });
    await pageAlice.waitForSelector("text=Быстрое фото со сжатием", { timeout: 10_000 });
    await pageBob.waitForSelector("text=Быстрое фото со сжатием", { timeout: 10_000 });

    const fastPhotoDims = await pageAlice.evaluate(async () => {
      const msgEl = Array.from(document.querySelectorAll("[data-message-id]")).find((el) =>
        el.textContent?.includes("Быстрое фото со сжатием"),
      );
      const img = msgEl?.querySelector('[data-testid="chat-image-thumb"]');
      if (!img) return null;
      if (!img.complete) {
        await new Promise((r) => {
          img.onload = r;
        });
      }
      return { width: img.naturalWidth, height: img.naturalHeight };
    });
    results.metrics.fastPhotoDims = fastPhotoDims;
    assert(
      fastPhotoDims && fastPhotoDims.width === 1600 && fastPhotoDims.height <= 1100,
      `Fast upload photo should be downscaled to max 1600px, got ${JSON.stringify(fastPhotoDims)}`,
    );

    // 3b. Full-resolution upload with caption edited inside modal
    await pageAlice.getByTestId("chat-file-input").setInputFiles(highResPngPath);
    await pageAlice.waitForSelector('[data-testid="attachment-composer-modal"]', { timeout: 5_000 });
    await pageAlice.getByTestId("photo-quality-full").click();
    await pageAlice.getByTestId("attachment-caption-input").fill("Фото в полном разрешении 2400x1600");
    await pageAlice.getByTestId("attachment-send-btn").click();
    await pageAlice.waitForSelector('[data-testid="attachment-composer-modal"]', {
      state: "detached",
      timeout: 15_000,
    });
    await pageAlice.waitForSelector("text=Фото в полном разрешении 2400x1600", { timeout: 10_000 });

    const fullPhotoDims = await pageAlice.evaluate(async () => {
      const msgEl = Array.from(document.querySelectorAll("[data-message-id]")).find((el) =>
        el.textContent?.includes("Фото в полном разрешении 2400x1600"),
      );
      const img = msgEl?.querySelector('[data-testid="chat-image-thumb"]');
      if (!img) return null;
      if (!img.complete) {
        await new Promise((r) => {
          img.onload = r;
        });
      }
      return { width: img.naturalWidth, height: img.naturalHeight };
    });
    results.metrics.fullPhotoDims = fullPhotoDims;
    assert(
      fullPhotoDims && fullPhotoDims.width === 2400 && fullPhotoDims.height === 1600,
      `Full-res photo must preserve exact 2400x1600 dimensions, got ${JSON.stringify(fullPhotoDims)}`,
    );

    // 3c. Multi-file upload (2 files in ONE message with shared caption)
    const sampleDocPath = path.join(OUT_DIR, "spec-note.txt");
    fs.writeFileSync(sampleDocPath, "LSM.Comms multi-file attachment test\n", "utf8");

    await pageAlice.getByTestId("chat-file-input").setInputFiles([highResPngPath, sampleDocPath]);
    await pageAlice.waitForSelector('[data-testid="attachment-composer-modal"]', { timeout: 5_000 });
    const previewCount = await pageAlice.locator('[data-testid="attachment-preview-item"]').count();
    assert(previewCount === 2, `Expected 2 preview items in modal, got ${previewCount}`);

    await pageAlice.getByTestId("attachment-caption-input").fill("Два вложения с общей подписью");
    await pageAlice.getByTestId("attachment-send-btn").click();
    await pageAlice.waitForSelector('[data-testid="attachment-composer-modal"]', {
      state: "detached",
      timeout: 15_000,
    });
    await pageAlice.waitForSelector("text=Два вложения с общей подписью", { timeout: 10_000 });

    const multiMsgCheck = await pageAlice.evaluate(() => {
      const msgEl = Array.from(document.querySelectorAll("[data-message-id]")).find((el) =>
        el.textContent?.includes("Два вложения с общей подписью"),
      );
      if (!msgEl) return null;
      return {
        hasImage: Boolean(msgEl.querySelector('[data-testid="chat-image-thumb"]')),
        hasDocName: msgEl.textContent?.includes("spec-note.txt") ?? false,
      };
    });
    assert(
      multiMsgCheck && multiMsgCheck.hasImage && multiMsgCheck.hasDocName,
      `Single message must contain both image and document attachments: ${JSON.stringify(multiMsgCheck)}`,
    );

    const finalChatShot = path.join(OUT_DIR, "chat-ux-final-feed.png");
    await pageAlice.screenshot({ path: finalChatShot });
    results.screenshots.push(finalChatShot);

    results.checks.telegramAttachmentCaptionAndQuality = {
      pass: true,
      fastPhotoDims,
      fullPhotoDims,
      multiFileSingleMessage: true,
    };

    assert(
      results.consoleErrors.length === 0,
      `Console errors detected: ${results.consoleErrors.join(" | ")}`,
    );

    results.finishedAt = new Date().toISOString();
    results.overall = "PASS";
    console.log(JSON.stringify(results, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("E2E CHAT UX FAILED:", err);
  process.exit(1);
});
