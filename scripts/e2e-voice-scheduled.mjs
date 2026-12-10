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
      "--no-sandbox",
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
    ],
  });

  try {
    const ctxAlice = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      permissions: ["microphone"],
    });
    const ctxBob = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      permissions: ["microphone"],
    });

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
    const aliceEmail = `voice_sched_alice_${runTag}@company.local`;
    const bobEmail = `voice_sched_bob_${runTag}@company.local`;

    await registerUser(pageAlice, {
      displayName: "Алиса Голос",
      email: aliceEmail,
      password: "Password123!",
    });
    await registerUser(pageBob, {
      displayName: "Борис Голос",
      email: bobEmail,
      password: "Password123!",
    });

    // Open DM between Alice and Bob
    await pageAlice.getByTestId("open-new-dm-btn").click();
    await pageAlice.waitForSelector('[data-testid="new-dm-modal"]', { timeout: 5_000 });
    await pageAlice.locator('[data-testid^="dm-user-"]', { hasText: bobEmail }).first().click();
    await pageAlice.waitForSelector('input[placeholder="Написать в чат..."]', { timeout: 5_000 });

    // Send initial message so Bob sees the DM
    await pageAlice.getByPlaceholder("Написать в чат...").fill("Привет! Тестируем голосовые и отложенные");
    await pageAlice.getByPlaceholder("Написать в чат...").press("Enter");
    await pageAlice.waitForSelector("text=Привет! Тестируем голосовые и отложенные", {
      timeout: 8_000,
    });

    // Bob opens the DM
    await pageBob.reload({ waitUntil: "networkidle" });
    await pageBob.waitForSelector('[data-testid="nav-tab-chats"]', { timeout: 10_000 });
    await pageBob.locator('[data-testid^="conv-item-"]', { hasText: "Алиса Голос" }).first().click();
    await pageBob.waitForSelector("text=Привет! Тестируем голосовые и отложенные", {
      timeout: 10_000,
    });

    // -----------------------------------------------------------------------
    // Check 1: Voice Message Recording, Cancel, Send, Realtime Delivery & Playback
    // -----------------------------------------------------------------------
    // 1a. Start and cancel recording -> must not send
    await pageAlice.getByTestId("voice-record-btn").click();
    await pageAlice.waitForSelector('[data-testid="voice-recording-bar"]', { timeout: 5_000 });
    await pageAlice.waitForTimeout(500);
    await pageAlice.getByTestId("voice-cancel-btn").click();
    await pageAlice.waitForSelector('[data-testid="voice-recording-bar"]', {
      state: "detached",
      timeout: 5_000,
    });
    const voiceCountAfterCancel = await pageAlice.locator('[data-testid="voice-message-player"]').count();
    assert(voiceCountAfterCancel === 0, "Cancelled voice recording must not send a message");

    // 1b. Record real audio for ~1.5s and send
    await pageAlice.getByTestId("voice-record-btn").click();
    await pageAlice.waitForSelector('[data-testid="voice-recording-bar"]', { timeout: 5_000 });
    await pageAlice.waitForTimeout(1500);

    const recordingShot = path.join(OUT_DIR, "voice-recording-bar.png");
    await pageAlice.screenshot({ path: recordingShot });
    results.screenshots.push(recordingShot);

    await pageAlice.getByTestId("voice-send-btn").click();
    await pageAlice.waitForSelector('[data-testid="voice-message-player"]', { timeout: 12_000 });
    await pageBob.waitForSelector('[data-testid="voice-message-player"]', { timeout: 12_000 });

    // 1c. Test playback & speed toggle on Bob
    await pageBob.getByTestId("voice-speed-btn").first().click();
    const speedLabel = await pageBob.getByTestId("voice-speed-btn").first().innerText();
    assert(speedLabel.trim() === "1.5x", `Expected speed 1.5x, got ${speedLabel}`);

    await pageBob.getByTestId("voice-play-btn").first().click();
    await pageBob.waitForTimeout(400);
    const audioReady = await pageBob.evaluate(() => {
      const audio = document.querySelector('[data-testid="voice-message-player"] audio');
      return audio ? { readyState: audio.readyState, src: audio.src, error: audio.error?.code ?? null } : null;
    });
    assert(audioReady && audioReady.error === null, `Audio playback error: ${JSON.stringify(audioReady)}`);

    results.checks.voiceRecordingAndPlayback = {
      pass: true,
      cancelWorked: true,
      speedToggledTo: speedLabel.trim(),
      audioReadyState: audioReady.readyState,
    };

    // -----------------------------------------------------------------------
    // Check 2: Scheduled Messages (Schedule via UI, Drawer, Send Now, Delete)
    // -----------------------------------------------------------------------
    // 2a. Schedule message #1 via UI
    await pageAlice.getByPlaceholder("Написать в чат...").fill("Отложенное #1 — удалим из очереди");
    await pageAlice.getByTestId("schedule-open-btn").click();
    await pageAlice.waitForSelector('[data-testid="schedule-message-modal"]', { timeout: 5_000 });

    const scheduleModalShot = path.join(OUT_DIR, "schedule-message-modal.png");
    await pageAlice.screenshot({ path: scheduleModalShot });
    results.screenshots.push(scheduleModalShot);

    await pageAlice.getByTestId("schedule-confirm-btn").click();
    await pageAlice.waitForSelector('[data-testid="schedule-message-modal"]', {
      state: "detached",
      timeout: 5_000,
    });
    await pageAlice.waitForSelector('[data-testid="scheduled-messages-btn"]:has-text("1")', {
      timeout: 5_000,
    });

    // 2b. Schedule message #2 via UI
    await pageAlice.getByPlaceholder("Написать в чат...").fill("Отложенное #2 — отправим сейчас");
    await pageAlice.getByTestId("schedule-open-btn").click();
    await pageAlice.waitForSelector('[data-testid="schedule-message-modal"]', { timeout: 5_000 });
    await pageAlice.getByTestId("schedule-confirm-btn").click();
    await pageAlice.waitForSelector('[data-testid="scheduled-messages-btn"]:has-text("2")', {
      timeout: 5_000,
    });

    // Bob must NOT see scheduled messages yet
    const bobHasScheduled1 = await pageBob.locator("text=Отложенное #1 — удалим из очереди").count();
    const bobHasScheduled2 = await pageBob.locator("text=Отложенное #2 — отправим сейчас").count();
    assert(bobHasScheduled1 === 0 && bobHasScheduled2 === 0, "Bob must not see pending scheduled messages");

    // Open Scheduled Messages Drawer
    await pageAlice.getByTestId("scheduled-messages-btn").click();
    await pageAlice.waitForSelector('[data-testid="scheduled-messages-drawer"]', { timeout: 5_000 });
    const drawerCount = await pageAlice.locator('[data-testid="scheduled-drawer-item"]').count();
    assert(drawerCount === 2, `Expected 2 scheduled items in drawer, got ${drawerCount}`);

    const drawerShot = path.join(OUT_DIR, "scheduled-messages-drawer.png");
    await pageAlice.screenshot({ path: drawerShot });
    results.screenshots.push(drawerShot);

    // Send #2 immediately via "Сейчас"
    const item2 = pageAlice.locator('[data-testid="scheduled-drawer-item"]', {
      hasText: "Отложенное #2 — отправим сейчас",
    });
    await item2.getByTestId("scheduled-send-now-btn").click();
    await pageBob.waitForSelector("text=Отложенное #2 — отправим сейчас", { timeout: 8_000 });

    // Delete #1 from drawer
    const item1 = pageAlice.locator('[data-testid="scheduled-drawer-item"]', {
      hasText: "Отложенное #1 — удалим из очереди",
    });
    await item1.getByTestId("scheduled-delete-btn").click();
    await pageAlice.waitForFunction(
      () => document.querySelectorAll('[data-testid="scheduled-drawer-item"]').length === 0,
      { timeout: 5_000 },
    );

    await pageAlice.keyboard.press("Escape");
    await pageAlice.waitForSelector('[data-testid="scheduled-messages-drawer"]', {
      state: "detached",
      timeout: 5_000,
    });

    // -----------------------------------------------------------------------
    // Check 3: Automatic Server-Side Timed Delivery
    // -----------------------------------------------------------------------
    await pageAlice.evaluate(async () => {
      const tok = localStorage.getItem("lsm_comms_token");
      const convRes = await fetch("/api/v1/conversations", {
        headers: { authorization: `Bearer ${tok}` },
      });
      const convData = await convRes.json();
      const dm = convData.conversations.find((c) => c.type === "dm");
      const targetIso = new Date(Date.now() + 3_500).toISOString();
      const createRes = await fetch(`/api/v1/conversations/${dm.id}/scheduled-messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tok}`,
        },
        body: JSON.stringify({
          content: "Автодоставка по расписанию сработала!",
          scheduledFor: targetIso,
        }),
      });
      if (!createRes.ok) {
        throw new Error(`Schedule API failed: ${createRes.status}`);
      }
    });

    await pageAlice.waitForSelector('[data-testid="scheduled-messages-btn"]:has-text("1")', {
      timeout: 5_000,
    });

    // Wait for automatic server dispatch (~3.5s + poller <= 2s)
    await pageBob.waitForSelector("text=Автодоставка по расписанию сработала!", { timeout: 10_000 });
    await pageAlice.waitForSelector("text=Автодоставка по расписанию сработала!", { timeout: 10_000 });
    await pageAlice.waitForSelector('[data-testid="scheduled-messages-btn"]', {
      state: "detached",
      timeout: 8_000,
    });

    const finalFeedShot = path.join(OUT_DIR, "voice-and-scheduled-feed.png");
    await pageBob.screenshot({ path: finalFeedShot });
    results.screenshots.push(finalFeedShot);

    results.checks.scheduledMessages = {
      pass: true,
      uiScheduleModal: true,
      sendNowDelivered: true,
      deleteCancelled: true,
      autoTimedDelivery: true,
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
  console.error("E2E VOICE & SCHEDULED FAILED:", err);
  process.exit(1);
});
