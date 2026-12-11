import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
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

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function generateTestPng(filePath, width = 320, height = 180) {
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const idx = rowStart + 1 + x * 4;
      const isCard = x >= 24 && x < width - 24 && y >= 24 && y < height - 24;
      const isAccent = x >= 44 && x < 140 && y >= 50 && y < 130;
      if (isAccent) {
        raw[idx] = 52;
        raw[idx + 1] = 211;
        raw[idx + 2] = 153;
        raw[idx + 3] = 255;
      } else if (isCard) {
        raw[idx] = 79;
        raw[idx + 1] = 70;
        raw[idx + 2] = 229;
        raw[idx + 3] = 255;
      } else {
        raw[idx] = 24;
        raw[idx + 1] = 24;
        raw[idx + 2] = 27;
        raw[idx + 3] = 255;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw);
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
  fs.writeFileSync(filePath, png);
  return filePath;
}

async function attachWebRTCProbe(page, enableSyntheticScreenShare = false) {
  await page.addInitScript((syntheticScreen) => {
    window.__lsmPeerConnections = [];
    const NativePC = window.RTCPeerConnection;
    window.RTCPeerConnection = function (...args) {
      const pc = new NativePC(...args);
      window.__lsmPeerConnections.push(pc);
      return pc;
    };
    window.RTCPeerConnection.prototype = NativePC.prototype;

    if (syntheticScreen) {
      const origMediaDevices = navigator.mediaDevices;
      origMediaDevices.getDisplayMedia = async () => {
        const canvas = document.createElement("canvas");
        canvas.width = 1280;
        canvas.height = 720;
        const ctx = canvas.getContext("2d");
        let tick = 0;
        const draw = () => {
          tick += 1;
          ctx.fillStyle = "#1e1b4b";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = "#4f46e5";
          ctx.fillRect(40, 40, 1200, 90);
          ctx.fillStyle = "#ffffff";
          ctx.font = "bold 42px sans-serif";
          ctx.fillText("LSM.COMMS — ДЕМОНСТРАЦИЯ ЭКРАНА (PHASE 1 E2E)", 70, 100);
          ctx.fillStyle = "#34d399";
          ctx.font = "bold 64px monospace";
          ctx.fillText(`FRAME #${tick}`, 70, 260);
          ctx.fillStyle = "#e4e4e7";
          ctx.font = "28px sans-serif";
          ctx.fillText("Pre-Join, Виртуальный фон, Лобби, S3-вложения и WebRTC!", 70, 340);
          ctx.fillStyle = "#f59e0b";
          ctx.fillRect(70 + ((tick * 18) % 900), 420, 160, 50);
        };
        draw();
        const timer = setInterval(draw, 100);
        const stream = canvas.captureStream(15);
        const [videoTrack] = stream.getVideoTracks();
        videoTrack.addEventListener("ended", () => clearInterval(timer));
        return stream;
      };
    }
  }, enableSyntheticScreenShare);
}

async function collectWebRTCStats(page) {
  return page.evaluate(async () => {
    const pcs = window.__lsmPeerConnections || [];
    const summary = {
      peerConnectionCount: pcs.length,
      connectionStates: pcs.map((pc) => pc.connectionState),
      audioOutboundBytes: 0,
      audioInboundBytes: 0,
      videoOutboundBytes: 0,
      videoInboundBytes: 0,
      videoFramesDecoded: 0,
      videoFramesEncoded: 0,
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
        if (report.type === "outbound-rtp" && report.kind === "video") {
          summary.videoOutboundBytes += report.bytesSent || 0;
          summary.videoFramesEncoded += report.framesEncoded || 0;
        }
        if (report.type === "inbound-rtp" && report.kind === "video") {
          summary.videoInboundBytes += report.bytesReceived || 0;
          summary.videoFramesDecoded += report.framesDecoded || 0;
        }
      });
    }

    const videos = [...document.querySelectorAll("video")].map((v) => ({
      w: v.videoWidth,
      h: v.videoHeight,
      paused: v.paused,
      readyState: v.readyState,
      inScreenStage: Boolean(v.closest('[data-testid="screen-share-stage"]')),
    }));

    const audios = [...document.querySelectorAll("audio")].map((a) => ({
      paused: a.paused,
      muted: a.muted,
      readyState: a.readyState,
    }));

    const rtcStatus = document.querySelector('[data-testid="rtc-status"]')?.textContent?.trim() || null;
    const participantCount =
      document.querySelector('[data-testid="participant-count"]')?.textContent?.trim() || null;
    const screenStageVisible = Boolean(document.querySelector('[data-testid="screen-share-stage"]'));

    return {
      ...summary,
      videos,
      audios,
      rtcStatus,
      participantCount,
      screenStageVisible,
    };
  });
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

  const testUploadPng = generateTestPng(path.join(OUT_DIR, "test-upload.png"), 320, 180);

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
    const ctxHost = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      permissions: ["camera", "microphone", "clipboard-read", "clipboard-write"],
    });
    const ctxGuest = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      permissions: ["camera", "microphone"],
    });

    const pageHost = await ctxHost.newPage();
    const pageGuest = await ctxGuest.newPage();

    await attachWebRTCProbe(pageHost, true);
    await attachWebRTCProbe(pageGuest, false);

    for (const [who, page] of [
      ["HOST", pageHost],
      ["GUEST", pageGuest],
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

    // 1. Регистрация хоста и создание встречи с включенным Лобби
    const runTag = Date.now();
    const email = `verify_${runTag}@company.local`;
    const meetingTitle = `Проверка Phase 1 (${runTag})`;
    await pageHost.goto(WEB_URL, { waitUntil: "networkidle" });
    await pageHost.getByRole("button", { name: "Регистрация" }).click();
    await pageHost.getByPlaceholder("Имя и фамилия").fill("Роман (Хост)");
    await pageHost.getByPlaceholder("name@company.local").fill(email);
    await pageHost.getByPlaceholder("Пароль (минимум 8 символов)").fill("password123");
    await pageHost.getByPlaceholder("Повторите пароль").fill("password123");
    await pageHost.getByRole("button", { name: "Создать аккаунт" }).click();
    await pageHost.waitForSelector('[data-testid="nav-tab-meetings"]', { timeout: 10_000 });
    await pageHost.getByTestId("nav-tab-meetings").click();
    await pageHost.waitForSelector('[data-testid="instant-meeting-btn"]', { timeout: 8_000 });

    await pageHost.getByTestId("open-schedule-meeting-modal-btn").click();
    await pageHost.waitForSelector('[data-testid="meeting-modal"]', { timeout: 5_000 });
    await pageHost.getByTestId("meeting-modal-title").fill(meetingTitle);
    await pageHost.getByTestId("meeting-modal-lobby").check();
    await pageHost.getByTestId("meeting-modal-submit").click();
    await pageHost.waitForSelector(`text=${meetingTitle}`, { timeout: 8_000 });

    const createdCard = pageHost.locator("div.cursor-pointer", { hasText: meetingTitle }).first();
    const slugText = await createdCard.locator("text=/Код: [a-z0-9-]+/").textContent();
    const slug = slugText?.match(/Код:\s*([a-z0-9-]+)/)?.[1];
    assert(slug, "Could not extract invite slug");
    results.checks.meetingCreated = { pass: true, slug, lobbyEnabled: true };

    // 2. Host Pre-Join Studio (приватное превью, микрофон, выбор устройств, тест звука, blur & фон)
    await createdCard.getByRole("button", { name: "Войти в ВКС" }).click();
    await pageHost.waitForSelector('[data-testid="prejoin-screen"]', { timeout: 10_000 });

    const rtcCountBeforeJoin = await pageHost.locator('[data-testid="rtc-status"]').count();
    assert(rtcCountBeforeJoin === 0, "Host must NOT be connected to LiveKit while in Pre-Join");

    await pageHost.waitForFunction(
      () => {
        const v = document.querySelector('[data-testid="prejoin-video"]');
        return Boolean(v && v.videoWidth > 0 && v.videoHeight > 0 && !v.paused);
      },
      { timeout: 10_000 },
    );

    await pageHost.waitForSelector('[data-testid="prejoin-mic-meter"]');
    await pageHost.waitForSelector('[data-testid="prejoin-camera-select"]');
    await pageHost.waitForSelector('[data-testid="prejoin-mic-select"]');

    // Проверка тестового звука динамиков
    await pageHost.getByTestId("prejoin-test-speaker").click();
    await pageHost.waitForTimeout(300);

    // Тестируем размытие фона и пресет виртуального фона на Pre-Join
    await pageHost.getByTestId("bg-mode-blur").click();
    await pageHost.waitForTimeout(1500);
    await pageHost.getByTestId("bg-preset-studio-indigo").click();
    await pageHost.waitForTimeout(1500);

    const preJoinVideoDims = await pageHost.evaluate(() => {
      const v = document.querySelector('[data-testid="prejoin-video"]');
      return v ? { w: v.videoWidth, h: v.videoHeight, paused: v.paused } : null;
    });
    assert(
      preJoinVideoDims && preJoinVideoDims.w > 0 && preJoinVideoDims.h > 0 && !preJoinVideoDims.paused,
      `Pre-Join video stopped after background effect: ${JSON.stringify(preJoinVideoDims)}`,
    );

    const preJoinShot = path.join(OUT_DIR, "e2e-prejoin-studio.png");
    await pageHost.screenshot({ path: preJoinShot });
    results.screenshots.push(preJoinShot);
    results.checks.preJoinStudio = {
      pass: true,
      privateBeforeJoin: true,
      videoDims: preJoinVideoDims,
    };

    // Хост нажимает «Подключиться к встрече»
    await pageHost.getByTestId("prejoin-join").click();
    await pageHost.waitForSelector('[data-testid="rtc-status"]:has-text("Подключено")', {
      timeout: 15_000,
    });
    await pageHost.waitForSelector('[data-testid="participant-count"]:has-text("Участников: 1")', {
      timeout: 10_000,
    });
    await pageHost.waitForSelector('[data-testid="toggle-camera"]:has-text("Камера вкл")', {
      timeout: 10_000,
    });
    await pageHost.waitForSelector('[data-testid="in-call-mic-level"]', { timeout: 10_000 });
    results.checks.hostJoinedFromPreJoin = { pass: true };

    // 3. Гость открывает /m/:slug -> Pre-Join -> Комната ожидания (Лобби) -> Допуск хостом
    await pageGuest.goto(`${WEB_URL}/m/${slug}`, { waitUntil: "networkidle" });
    await pageGuest.waitForSelector('[data-testid="prejoin-screen"]', { timeout: 10_000 });
    await pageGuest.waitForFunction(
      () => {
        const v = document.querySelector('[data-testid="prejoin-video"]');
        return Boolean(v && v.videoWidth > 0 && v.videoHeight > 0 && !v.paused);
      },
      { timeout: 10_000 },
    );

    await pageGuest.getByTestId("prejoin-guest-name").fill("Анна");
    await pageGuest.getByTestId("prejoin-join").click();
    await pageGuest.waitForSelector('[data-testid="guest-waiting-room"]', { timeout: 10_000 });
    assert(
      (await pageGuest.locator('[data-testid="rtc-status"]').count()) === 0,
      "Guest must NOT connect to LiveKit while waiting in lobby",
    );

    // Хост видит запрос в лобби и допускает гостя
    await pageHost.waitForSelector('[data-testid="lobby-banner"]:has-text("Анна")', {
      timeout: 10_000,
    });
    await pageHost.getByTestId("lobby-admit-btn").first().click();

    await pageGuest.waitForSelector('[data-testid="rtc-status"]:has-text("Подключено")', {
      timeout: 15_000,
    });
    await pageHost.waitForSelector('[data-testid="participant-count"]:has-text("Участников: 2")', {
      timeout: 10_000,
    });
    await pageGuest.waitForSelector('[data-testid="participant-count"]:has-text("Участников: 2")', {
      timeout: 10_000,
    });
    await pageGuest.waitForSelector('[data-testid="toggle-camera"]:has-text("Камера вкл")', {
      timeout: 10_000,
    });
    results.checks.lobbyWaitingAndAdmit = { pass: true };
    results.checks.twoPeersConnectedWithoutDisconnect = { pass: true };

    // 4. Двусторонние камеры, режим докладчика, поднятая рука, окно эффектов и показ экрана
    await Promise.all([
      pageHost.waitForFunction(
        () => [...document.querySelectorAll("video")].filter((v) => v.videoWidth > 0 && v.videoHeight > 0).length >= 2,
        { timeout: 12_000 },
      ),
      pageGuest.waitForFunction(
        () => [...document.querySelectorAll("video")].filter((v) => v.videoWidth > 0 && v.videoHeight > 0).length >= 2,
        { timeout: 12_000 },
      ),
    ]);
    await pageHost.waitForTimeout(1000);
    const camStatsHost = await collectWebRTCStats(pageHost);
    const camStatsGuest = await collectWebRTCStats(pageGuest);
    assert(
      camStatsHost.videos.filter((v) => v.w > 0 && v.h > 0).length >= 2,
      `Host expected >=2 active camera videos, got ${JSON.stringify(camStatsHost.videos)}`,
    );
    assert(
      camStatsGuest.videos.filter((v) => v.w > 0 && v.h > 0).length >= 2,
      `Guest expected >=2 active camera videos, got ${JSON.stringify(camStatsGuest.videos)}`,
    );
    results.checks.camerasBidirectional = {
      pass: true,
      hostVideos: camStatsHost.videos.length,
      guestVideos: camStatsGuest.videos.length,
    };

    // Переключение сетка <-> докладчик через меню «Раскладка»
    await pageHost.getByTestId("layout-menu-btn").click();
    await pageHost.waitForSelector('[data-testid="layout-popover"]', { timeout: 5_000 });
    await pageHost.getByTestId("view-mode-speaker").click();
    await pageHost.waitForSelector('[data-testid="speaker-stage"]', { timeout: 5_000 });
    await pageHost.getByTestId("layout-menu-btn").click();
    await pageHost.getByTestId("view-mode-grid").click();

    // Шеврон настроек микрофона и переключения источников
    await pageHost.getByTestId("mic-settings-chevron").click();
    await pageHost.waitForSelector('[data-testid="mic-settings-popover"]', { timeout: 5_000 });
    await pageHost.waitForSelector('[data-testid="mic-device-list"]', { timeout: 5_000 });
    await pageHost.keyboard.press("Escape");
    await pageHost.waitForSelector('[data-testid="mic-settings-popover"]', {
      state: "detached",
      timeout: 5_000,
    });

    // Шеврон настроек камеры и переключения источников
    await pageHost.getByTestId("camera-settings-chevron").click();
    await pageHost.waitForSelector('[data-testid="camera-settings-popover"]', { timeout: 5_000 });
    await pageHost.waitForSelector('[data-testid="camera-device-list"]', { timeout: 5_000 });
    await pageHost.keyboard.press("Escape");
    await pageHost.waitForSelector('[data-testid="camera-settings-popover"]', {
      state: "detached",
      timeout: 5_000,
    });
    results.checks.deviceChevronPopovers = { pass: true };

    // Поднять руку у гостя
    await pageGuest.getByTestId("raise-hand-btn").click();
    await pageHost.waitForSelector('[data-testid="raised-hand-badge"]', { timeout: 8_000 });
    results.checks.viewModeAndRaiseHand = { pass: true };

    // Модалка настроек встречи, эффектов и устройств внутри звонка (включая тумблер лобби)
    await pageHost.getByTestId("open-media-settings").click();
    await pageHost.waitForSelector('[data-testid="media-effects-modal"]', { timeout: 5_000 });
    await pageHost.waitForSelector('[data-testid="toggle-lobby-btn"]', { timeout: 5_000 });
    await pageHost.getByTestId("modal-bg-mode-blur").click();
    await pageHost.waitForTimeout(800);
    await pageHost.keyboard.press("Escape");
    await pageHost.waitForSelector('[data-testid="media-effects-modal"]', {
      state: "detached",
      timeout: 5_000,
    });
    results.checks.inCallMediaModal = { pass: true };

    // Показ экрана хостом -> проверяем, что гость его видит
    await pageHost.getByTestId("toggle-screen").click();
    await pageHost.waitForSelector('[data-testid="screen-share-stage"]', { timeout: 10_000 });
    await pageGuest.waitForSelector('[data-testid="screen-share-stage"]', { timeout: 15_000 });
    await pageGuest.waitForTimeout(2500);

    // 5. Обогащенный персистентный чат (текст, ответ, S3 картинка + Lightbox, реакция, закреп, ИИ-агент)
    await pageHost.getByTestId("toggle-chat-btn").click();
    await pageGuest.getByTestId("toggle-chat-btn").click();
    await pageHost.getByPlaceholder("Написать в чат...").fill("Проверка чата от хоста");
    await pageHost.getByPlaceholder("Написать в чат...").press("Enter");
    await pageGuest.waitForSelector("text=Проверка чата от хоста", { timeout: 8_000 });

    await pageGuest.getByPlaceholder("Написать в чат...").fill("Вижу экран и слышу отлично!");
    await pageGuest.getByPlaceholder("Написать в чат...").press("Enter");
    await pageHost.waitForSelector("text=Вижу экран и слышу отлично!", { timeout: 8_000 });
    results.checks.realtimeChat = { pass: true };

    const guestMessageCardHost = pageHost
      .locator("[data-message-id]", {
        hasText: "Вижу экран и слышу отлично!",
      })
      .first();

    // Ответ на сообщение
    await guestMessageCardHost.getByTestId("reply-message-btn").click();
    await pageHost
      .getByPlaceholder("Написать в чат...")
      .fill("Отлично, тестируем ответы и вложения!");
    await pageHost.getByPlaceholder("Написать в чат...").press("Enter");
    await pageHost.waitForSelector("text=Отлично, тестируем ответы и вложения!", { timeout: 8_000 });
    await pageGuest.waitForSelector('[data-testid="reply-quote"]:has-text("Вижу экран и слышу отлично!")', {
      timeout: 8_000,
    });
    results.checks.chatReplies = { pass: true };

    // Загрузка изображения в SeaweedFS S3 и проверка Lightbox на госте
    await pageHost.getByTestId("chat-file-input").setInputFiles(testUploadPng);
    await pageHost.waitForSelector('[data-testid="attachment-composer-modal"]', { timeout: 5_000 });
    await pageHost.getByTestId("attachment-send-btn").click();
    await pageHost.waitForFunction(
      () => {
        const img = document.querySelector('[data-testid="chat-image-thumb"]');
        return Boolean(img && img.complete && img.naturalWidth > 0);
      },
      { timeout: 12_000 },
    );
    await pageGuest.waitForFunction(
      () => {
        const img = document.querySelector('[data-testid="chat-image-thumb"]');
        return Boolean(img && img.complete && img.naturalWidth > 0);
      },
      { timeout: 12_000 },
    );
    await pageGuest.getByTestId("chat-image-thumb").first().click();
    await pageGuest.waitForSelector('[data-testid="chat-lightbox"]', { timeout: 5_000 });
    await pageGuest.keyboard.press("Escape");
    await pageGuest.waitForSelector('[data-testid="chat-lightbox"]', {
      state: "detached",
      timeout: 5_000,
    });
    results.checks.chatS3ImageAndLightbox = { pass: true };

    // Реакция 👍 в реальном времени
    await guestMessageCardHost.getByTestId("react-picker-btn").click();
    await guestMessageCardHost.getByTestId("react-emoji-👍").click();
    await pageGuest.waitForSelector('[data-testid="reaction-pill"]:has-text("👍")', {
      timeout: 8_000,
    });
    results.checks.chatReactions = { pass: true };

    // Закрепление сообщения в реальном времени
    await guestMessageCardHost.getByTestId("pin-message-btn").click();
    await pageHost.waitForSelector('[data-testid="pin-scope-dialog"]', { timeout: 5_000 });
    await pageHost.getByTestId("pin-for-all-btn").click();
    await pageHost.waitForSelector('[data-testid="pinned-bar"]:has-text("Вижу экран и слышу отлично!")', {
      timeout: 8_000,
    });
    await pageGuest.waitForSelector('[data-testid="pinned-bar"]:has-text("Вижу экран и слышу отлично!")', {
      timeout: 8_000,
    });
    results.checks.chatPinnedMessages = { pass: true };

    // ИИ-агент через коннектор (выбираем эталонного mock-assistant в панели ИИ-агента)
    await pageHost.getByTestId("toggle-plushkin-btn").click();
    await pageHost.waitForSelector('[data-testid="plushkin-drawer"]', { timeout: 5_000 });
    const agentSelect = pageHost.getByTestId("plushkin-agent-select");
    if ((await agentSelect.count()) > 0) {
      const mockOptionVal = await agentSelect.evaluate((sel) => {
        const opt = Array.from(sel.options).find((o) =>
          o.textContent?.includes("(mock-assistant)"),
        );
        return opt?.value ?? null;
      });
      if (mockOptionVal) {
        await agentSelect.selectOption(mockOptionVal);
      }
    }
    await pageHost.getByTestId("invite-plushkin-post-btn").click();
    await pageGuest.waitForSelector("text=AI Agent Connector v1", { timeout: 10_000 });
    await pageHost.getByTestId("toggle-plushkin-btn").click();
    results.checks.aiAgentConnector = { pass: true };

    // 6. Финальная WebRTC RTP статистика + скриншоты комнат
    const finalHost = await collectWebRTCStats(pageHost);
    const finalGuest = await collectWebRTCStats(pageGuest);
    results.stats = { host: finalHost, guest: finalGuest };

    const guestScreenVideo = finalGuest.videos.find((v) => v.inScreenStage);
    assert(
      guestScreenVideo && guestScreenVideo.w > 0 && guestScreenVideo.h > 0 && !guestScreenVideo.paused,
      `Guest did not receive live screen share video: ${JSON.stringify(finalGuest.videos)}`,
    );
    results.checks.guestSeesScreenShare = {
      pass: true,
      resolution: `${guestScreenVideo.w}x${guestScreenVideo.h}`,
    };

    assert(
      finalHost.audioOutboundBytes > 0 && finalGuest.audioInboundBytes > 0,
      `Audio host->guest failed: hostOut=${finalHost.audioOutboundBytes}, guestIn=${finalGuest.audioInboundBytes}`,
    );
    assert(
      finalGuest.audioOutboundBytes > 0 && finalHost.audioInboundBytes > 0,
      `Audio guest->host failed: guestOut=${finalGuest.audioOutboundBytes}, hostIn=${finalHost.audioInboundBytes}`,
    );
    assert(
      finalGuest.audios.length > 0 && finalGuest.audios.every((a) => !a.paused && !a.muted),
      `Guest <audio> not playing: ${JSON.stringify(finalGuest.audios)}`,
    );
    results.checks.audioBidirectionalRTP = {
      pass: true,
      hostSentBytes: finalHost.audioOutboundBytes,
      guestReceivedBytes: finalGuest.audioInboundBytes,
      guestSentBytes: finalGuest.audioOutboundBytes,
      hostReceivedBytes: finalHost.audioInboundBytes,
    };

    const hostShot = path.join(OUT_DIR, "e2e-host-room.png");
    const guestShot = path.join(OUT_DIR, "e2e-guest-room.png");
    await pageHost.screenshot({ path: hostShot });
    await pageGuest.screenshot({ path: guestShot });
    results.screenshots.push(hostShot, guestShot);

    // 7. Проверка сохранения чата, S3-картинки, реакций, закрепа и вкладки записей на дашборде
    await pageHost.getByTestId("leave-meeting").click();
    await pageHost.waitForSelector('[data-testid="instant-meeting-btn"]', {
      timeout: 10_000,
    });
    await pageHost.waitForSelector("text=Вижу экран и слышу отлично!", { timeout: 8_000 });
    await pageHost.waitForSelector('[data-testid="pinned-bar"]', { timeout: 8_000 });
    await pageHost.waitForSelector('[data-testid="reaction-pill"]:has-text("👍")', {
      timeout: 8_000,
    });
    await pageHost.waitForFunction(
      () => {
        const img = document.querySelector('[data-testid="chat-image-thumb"]');
        return Boolean(img && img.complete && img.naturalWidth > 0);
      },
      { timeout: 8_000 },
    );
    await pageHost.waitForSelector("text=AI Agent Connector v1", { timeout: 8_000 });

    await pageHost.getByTestId("dashboard-recordings-tab").click();
    await pageHost.waitForSelector('[data-testid="recordings-panel"]', { timeout: 5_000 });
    results.checks.persistentRichChatAndRecordingsTab = { pass: true };

    assert(
      results.consoleErrors.length === 0,
      `Unexpected browser console errors: ${results.consoleErrors.join("; ")}`,
    );
    results.checks.zeroConsoleErrors = { pass: true };

    results.passed = true;
    const reportPath = path.join(OUT_DIR, "e2e-report.json");
    fs.writeFileSync(reportPath, JSON.stringify(results, null, 2));
    console.log(JSON.stringify(results, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("E2E FAILED:", err);
  process.exit(1);
});
