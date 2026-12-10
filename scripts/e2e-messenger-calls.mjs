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

async function attachWebRTCProbe(page) {
  await page.addInitScript(() => {
    window.__lsmPeerConnections = [];
    const NativePC = window.RTCPeerConnection;
    window.RTCPeerConnection = function (...args) {
      const pc = new NativePC(...args);
      window.__lsmPeerConnections.push(pc);
      return pc;
    };
    window.RTCPeerConnection.prototype = NativePC.prototype;
  });
}

async function collectAudioStats(page) {
  return page.evaluate(async () => {
    const pcs = window.__lsmPeerConnections || [];
    const summary = {
      peerConnectionCount: pcs.length,
      connectionStates: pcs.map((pc) => pc.connectionState),
      audioOutboundBytes: 0,
      audioInboundBytes: 0,
    };

    for (const pc of pcs) {
      if (pc.connectionState === "closed") continue;
      const stats = await pc.getStats();
      stats.forEach((report) => {
        if (report.type === "outbound-rtp" && report.kind === "audio") {
          summary.audioOutboundBytes += report.bytesSent || 0;
        }
        if (report.type === "inbound-rtp" && report.kind === "audio") {
          summary.audioInboundBytes += report.bytesReceived || 0;
        }
      });
    }
    return summary;
  });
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
    stats: {},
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

  try {
    const ctxAlice = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      permissions: ["camera", "microphone", "clipboard-read", "clipboard-write"],
    });
    const ctxBob = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      permissions: ["camera", "microphone"],
    });
    const ctxElena = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });

    const pageAlice = await ctxAlice.newPage();
    const pageBob = await ctxBob.newPage();
    const pageElena = await ctxElena.newPage();

    await attachWebRTCProbe(pageAlice);
    await attachWebRTCProbe(pageBob);

    for (const [who, page] of [
      ["ALICE", pageAlice],
      ["BOB", pageBob],
      ["ELENA", pageElena],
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
    const aliceEmail = `alice_${runTag}@company.local`;
    const bobEmail = `bob_${runTag}@company.local`;
    await registerUser(pageAlice, {
      displayName: "Алиса",
      email: aliceEmail,
      password: "Password123!",
    });
    await registerUser(pageBob, {
      displayName: "Борис",
      email: bobEmail,
      password: "Password123!",
    });

    // -----------------------------------------------------------------------
    // Scenario 1: Internal 1-on-1 DM + Text + Sticker + GIF + In-Chat Search
    // -----------------------------------------------------------------------
    await pageAlice.getByTestId("open-new-dm-btn").click();
    await pageAlice.waitForSelector('[data-testid="new-dm-modal"]', { timeout: 5_000 });
    await pageAlice.locator('[data-testid^="dm-user-"]', { hasText: bobEmail }).first().click();
    await pageAlice.waitForSelector('input[placeholder="Написать в чат..."]', { timeout: 5_000 });

    await pageAlice.getByPlaceholder("Написать в чат...").fill("Привет, Борис! Проверяю мессенджер");
    await pageAlice.getByPlaceholder("Написать в чат...").press("Enter");
    await pageAlice.waitForSelector("text=Привет, Борис! Проверяю мессенджер", { timeout: 8_000 });

    // Отправка стикера
    await pageAlice.getByTestId("chat-media-picker-btn").click();
    await pageAlice.waitForSelector('[data-testid="media-picker-popover"]', { timeout: 5_000 });
    await pageAlice.getByTestId("picker-tab-stickers").click();
    await pageAlice.locator('[data-testid^="sticker-item-"]').first().click();
    await pageAlice.waitForFunction(
      () => {
        const img = document.querySelector('[data-testid="chat-sticker-img"]');
        return Boolean(img && img.complete && img.naturalWidth > 0);
      },
      { timeout: 8_000 },
    );

    // Отправка анимированного GIF
    await pageAlice.getByTestId("chat-media-picker-btn").click();
    await pageAlice.waitForSelector('[data-testid="media-picker-popover"]', { timeout: 5_000 });
    await pageAlice.getByTestId("picker-tab-gifs").click();
    await pageAlice.locator('[data-testid^="gif-item-"]').first().click();
    await pageAlice.waitForFunction(
      () => {
        const img = document.querySelector('[data-testid="chat-gif-img"]');
        return Boolean(img && img.complete && img.naturalWidth > 0);
      },
      { timeout: 8_000 },
    );

    // Борис открывает чат с Алисой и видит текст, стикер, GIF и поиск
    const bobDmItem = pageBob.locator('[data-testid^="conv-item-"]', { hasText: "Алиса" }).first();
    await bobDmItem.waitFor({ timeout: 10_000 });
    await bobDmItem.click();

    await pageBob.waitForSelector("text=Привет, Борис! Проверяю мессенджер", { timeout: 8_000 });
    await pageBob.waitForFunction(
      () => {
        const s = document.querySelector('[data-testid="chat-sticker-img"]');
        const g = document.querySelector('[data-testid="chat-gif-img"]');
        return Boolean(s && s.complete && s.naturalWidth > 0 && g && g.complete && g.naturalWidth > 0);
      },
      { timeout: 8_000 },
    );

    const messengerShot = path.join(OUT_DIR, "e2e-messenger-chat.png");
    await pageAlice.screenshot({ path: messengerShot });
    results.screenshots.push(messengerShot);

    // Поиск по чату
    await pageBob.getByTestId("chat-search-toggle").click();
    await pageBob.getByTestId("chat-search-input").fill("Проверяю мессенджер");
    await pageBob.waitForSelector("text=Привет, Борис! Проверяю мессенджер", { timeout: 5_000 });
    await pageBob.getByTestId("chat-search-input").fill("");
    await pageBob.getByTestId("chat-search-toggle").click();
    results.checks.dmStickersGifsSearch = { pass: true };

    // -----------------------------------------------------------------------
    // Scenario 2: External 1-on-1 Invite & Strict Guest Isolation
    // -----------------------------------------------------------------------
    await pageAlice.getByTestId("open-external-invite-btn").click();
    await pageAlice.waitForSelector('[data-testid="external-invite-modal"]', { timeout: 5_000 });
    await pageAlice.getByTestId("create-external-invite-btn").click();
    await pageAlice.waitForSelector('[data-testid="external-invite-url"]', { timeout: 5_000 });
    const inviteUrl = await pageAlice.getByTestId("external-invite-url").inputValue();
    assert(inviteUrl.includes("/chat-invite/"), `Unexpected invite URL: ${inviteUrl}`);
    await pageAlice.keyboard.press("Escape");

    await pageElena.goto(inviteUrl, { waitUntil: "networkidle" });
    await pageElena.waitForSelector('[data-testid="external-invite-accept-screen"]', {
      timeout: 10_000,
    });
    await pageElena.getByTestId("invite-display-name").fill("Елена (Клиент)");
    await pageElena.getByTestId("invite-email").fill(`elena_${runTag}@client.example`);
    await pageElena.getByTestId("invite-password").fill("Password123!");
    await pageElena.getByTestId("invite-confirm-password").fill("Password123!");
    await pageElena.getByTestId("invite-accept-submit").click();

    await pageElena.waitForSelector("text=Внешний аккаунт", { timeout: 10_000 });
    assert(
      (await pageElena.locator('[data-testid="open-new-channel-btn"]').count()) === 0,
      "External guest must NOT see channel creation button",
    );
    assert(
      (await pageElena.locator('[data-testid="open-discover-channels-btn"]').count()) === 0,
      "External guest must NOT see channel catalog button",
    );
    assert(
      (await pageElena.locator('[data-testid="nav-tab-meetings"]').count()) === 0,
      "External guest must NOT see Meetings tab",
    );

    const elenaToken = await pageElena.evaluate(() => localStorage.getItem("lsm_comms_token"));
    const dirRes = await fetch(`${WEB_URL}/api/v1/users`, {
      headers: { authorization: `Bearer ${elenaToken}` },
    });
    const directoryStatus = dirRes.status;
    assert(directoryStatus === 403, `Expected 403 for guest directory lookup, got ${directoryStatus}`);

    await pageElena.getByPlaceholder("Написать в чат...").fill("Добрый день от внешнего клиента!");
    await pageElena.getByPlaceholder("Написать в чат...").press("Enter");

    const aliceExternalDm = pageAlice
      .locator('[data-testid^="conv-item-"]', { hasText: "Елена (Клиент)" })
      .first();
    await aliceExternalDm.waitFor({ timeout: 10_000 });
    await aliceExternalDm.click();
    await pageAlice.waitForSelector("text=Добрый день от внешнего клиента!", { timeout: 8_000 });
    results.checks.externalDmAndIsolation = { pass: true, directoryStatus };

    // -----------------------------------------------------------------------
    // Scenario 3: Group Chat + @Mention Autocomplete + Members Modal
    // -----------------------------------------------------------------------
    const groupTitle = `Команда (${runTag})`;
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

    await pageAlice.getByPlaceholder("Написать в чат...").fill("@all проверьте релиз @Б");
    await pageAlice.waitForSelector('[data-testid="mention-option-Борис"]', { timeout: 5_000 });
    await pageAlice.getByTestId("mention-option-Борис").click();
    await pageAlice.getByPlaceholder("Написать в чат...").press("Enter");

    await pageBob
      .locator('[data-testid^="conv-item-"]', { hasText: groupTitle })
      .first()
      .click();
    await pageBob.waitForSelector("text=@all проверьте релиз @Борис", { timeout: 8_000 });

    await pageAlice.getByTestId("open-members-btn").click();
    await pageAlice.waitForSelector('[data-testid="members-modal"]:has-text("Борис")', {
      timeout: 5_000,
    });
    await pageAlice.keyboard.press("Escape");
    results.checks.groupMentionsAndMembers = { pass: true };

    // -----------------------------------------------------------------------
    // Scenario 4: Broadcast Public Channel (Read-Only Subscribers + Reactions)
    // -----------------------------------------------------------------------
    const channelTitle = `Анонсы (${runTag})`;
    await pageAlice.getByTestId("open-new-channel-btn").click();
    await pageAlice.waitForSelector('[data-testid="new-channel-modal"]', { timeout: 5_000 });
    await pageAlice.getByTestId("conv-title-input").fill(channelTitle);
    assert(
      await pageAlice.getByTestId("channel-broadcast-checkbox").isChecked(),
      "Broadcast should default checked",
    );
    assert(
      await pageAlice.getByTestId("channel-public-checkbox").isChecked(),
      "Public should default checked",
    );
    await pageAlice.getByTestId("conv-create-submit").click();
    await pageAlice.waitForSelector(`[data-testid^="conv-item-"]:has-text("${channelTitle}")`, {
      timeout: 8_000,
    });

    await pageBob.getByTestId("open-discover-channels-btn").click();
    await pageBob.waitForSelector('[data-testid="discover-channels-modal"]', { timeout: 5_000 });
    const discoverRow = pageBob
      .locator('[data-testid="discover-channels-modal"] div', { hasText: channelTitle })
      .filter({ has: pageBob.getByTestId("join-channel-btn") })
      .last();
    await discoverRow.getByTestId("join-channel-btn").click();

    await pageBob.waitForSelector('[data-testid="chat-readonly-notice"]', { timeout: 8_000 });
    assert(
      (await pageBob.locator('input[placeholder="Написать в чат..."]').count()) === 0,
      "Broadcast channel subscriber must NOT see composer",
    );

    const bobChannelTestId = await pageBob
      .locator('[data-testid^="conv-item-"]', { hasText: channelTitle })
      .first()
      .getAttribute("data-testid");
    const channelId = bobChannelTestId?.replace("conv-item-", "");
    assert(channelId, "Could not resolve joined channelId");

    const bobToken = await pageBob.evaluate(() => localStorage.getItem("lsm_comms_token"));
    const broadcastRes = await fetch(`${WEB_URL}/api/v1/conversations/${channelId}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${bobToken}`,
      },
      body: JSON.stringify({ content: "Unauthorized subscriber post" }),
    });
    const broadcastPostStatus = broadcastRes.status;
    assert(
      broadcastPostStatus === 403,
      `Expected 403 when subscriber posts to broadcast channel, got ${broadcastPostStatus}`,
    );

    await pageAlice
      .getByPlaceholder("Написать в чат...")
      .fill("Важный анонс: переходим на LSM.Comms!");
    await pageAlice.getByPlaceholder("Написать в чат...").press("Enter");
    await pageBob.waitForSelector("text=Важный анонс: переходим на LSM.Comms!", { timeout: 8_000 });

    const channelMsgOnBob = pageBob
      .locator("[data-message-id]", { hasText: "Важный анонс: переходим на LSM.Comms!" })
      .first();
    await channelMsgOnBob.getByTestId("react-picker-btn").click();
    await channelMsgOnBob.getByTestId("react-emoji-🔥").click();
    await pageAlice.waitForSelector('[data-testid="reaction-pill"]:has-text("🔥")', {
      timeout: 8_000,
    });

    const broadcastShot = path.join(OUT_DIR, "e2e-broadcast-channel.png");
    await pageBob.screenshot({ path: broadcastShot });
    results.screenshots.push(broadcastShot);
    results.checks.broadcastChannelAndReactions = { pass: true, broadcastPostStatus };

    // -----------------------------------------------------------------------
    // Scenario 5: Direct Call with Real Ringing -> Accept -> Audio RTP -> Call Log
    // -----------------------------------------------------------------------
    await pageAlice.getByTestId("nav-tab-chats").click();
    await pageAlice.locator('[data-testid^="conv-item-"]', { hasText: "Борис" }).first().click();
    await pageAlice.waitForSelector('[data-testid="direct-call-btn"]', { timeout: 5_000 });
    await pageAlice.getByTestId("direct-call-btn").click();

    // Борис (на вкладке Каналы!) получает входящий вызов
    await pageBob.waitForSelector('[data-testid="incoming-call-modal"]:has-text("Алиса")', {
      timeout: 10_000,
    });
    const incomingShot = path.join(OUT_DIR, "e2e-incoming-call.png");
    await pageBob.screenshot({ path: incomingShot });
    results.screenshots.push(incomingShot);

    await pageBob.getByTestId("accept-call-btn").click();

    await pageAlice.waitForSelector('[data-testid="rtc-status"]:has-text("Подключено")', {
      timeout: 15_000,
    });
    await pageBob.waitForSelector('[data-testid="rtc-status"]:has-text("Подключено")', {
      timeout: 15_000,
    });
    await pageAlice.waitForSelector('[data-testid="participant-count"]:has-text("Участников: 2")', {
      timeout: 10_000,
    });
    await pageBob.waitForSelector('[data-testid="participant-count"]:has-text("Участников: 2")', {
      timeout: 10_000,
    });

    await pageAlice.waitForTimeout(2500);
    const aliceStats = await collectAudioStats(pageAlice);
    const bobStats = await collectAudioStats(pageBob);
    results.stats = { alice: aliceStats, bob: bobStats };

    assert(
      aliceStats.audioOutboundBytes > 0 && bobStats.audioInboundBytes > 0,
      `Direct call audio Alice->Bob failed: ${JSON.stringify({ aliceStats, bobStats })}`,
    );
    assert(
      bobStats.audioOutboundBytes > 0 && aliceStats.audioInboundBytes > 0,
      `Direct call audio Bob->Alice failed: ${JSON.stringify({ aliceStats, bobStats })}`,
    );

    // Завершаем звонок и проверяем запись call_log в ленте DM
    await pageAlice.getByTestId("leave-meeting").click();
    await pageAlice.waitForSelector('[data-testid="chat-call-log"]', { timeout: 10_000 });
    results.checks.directCallRingingAndRtp = {
      pass: true,
      aliceSentBytes: aliceStats.audioOutboundBytes,
      bobReceivedBytes: bobStats.audioInboundBytes,
      bobSentBytes: bobStats.audioOutboundBytes,
      aliceReceivedBytes: aliceStats.audioInboundBytes,
    };

    assert(
      results.consoleErrors.length === 0,
      `Unexpected browser console errors: ${results.consoleErrors.join("; ")}`,
    );
    results.checks.zeroConsoleErrors = { pass: true };

    results.passed = true;
    const reportPath = path.join(OUT_DIR, "e2e-messenger-report.json");
    fs.writeFileSync(reportPath, JSON.stringify(results, null, 2));
    console.log(JSON.stringify(results, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("MESSENGER E2E FAILED:", err);
  process.exit(1);
});
