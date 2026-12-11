#!/usr/bin/env node
/**
 * Automated Performance, Bundle, Network, UX, Keyboard & Visual Audit (LSM.Comms)
 *
 * Verifies:
 * 1. Performance & Bundle Metrics:
 *    - `apps/web/dist/assets/index-*.js` main initial JS chunk < 900 KB
 *    - HTTP API `Accept-Encoding: gzip` returns `content-encoding: gzip` on JSON > 1024 bytes
 *    - Attachment upload + `GET /api/v1/attachments/:id` returns `Cache-Control` with `immutable`
 *      and `ETag`, and conditional `If-None-Match` returns HTTP `304`
 * 2. UX & Keyboard Ergonomics:
 *    - CommandPalette via `Control+k` / `Meta+k` (`[data-testid="command-palette"]`), search, `Escape`
 *    - Dark <-> Light theme toggle via `[data-testid="toggle-theme-btn"]`, `<html data-theme="light">`,
 *      reload persistence
 *    - `Escape` closes an open `role="dialog"` modal
 *    - `PreJoinScreen` -> `MeetingRoom`: hotkey `m` toggles `[data-testid="toggle-mic"]` state,
 *      typing `"m"` inside in-call chat input does NOT toggle mic
 * 3. Visual Screenshots & Overflow Audit (`tmp-e2e-artifacts/overnight-visuals/`):
 *    - `desktop-dark-chat.png` (1440x900)
 *    - `desktop-light-chat.png` (1440x900)
 *    - `desktop-command-palette.png` (1440x900)
 *    - `desktop-meeting-plushkin.png` (1440x900)
 *    - `mobile-dark-chat.png` (390x844)
 *    - `mobile-light-chat.png` (390x844)
 *    - `document.documentElement.scrollWidth <= window.innerWidth + 1` & `consoleErrors === []`
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import zlib from "node:zlib";
import { chromium } from "playwright-core";

const WEB_URL = process.env.E2E_WEB_URL || "http://localhost:5173";
const API_BASE = process.env.E2E_API_URL || "http://127.0.0.1:4000";
const CHROME_PATH =
  process.env.E2E_CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const OUT_DIR = path.resolve(
  process.cwd(),
  process.env.E2E_VISUAL_OUT_DIR || "tmp-e2e-artifacts/overnight-visuals",
);
const MAX_INITIAL_CHUNK_BYTES = 900 * 1024; // 900 KiB

fs.mkdirSync(OUT_DIR, { recursive: true });

function assert(condition, message) {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

/**
 * Send a raw HTTP/HTTPS request without transparent decompression so wire headers
 * (`content-encoding`, `cache-control`, `etag`) and exact compressed byte lengths can be audited.
 */
function rawHttpRequest(targetUrl, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(targetUrl);
    const transport = url.protocol === "https:" ? https : http;
    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        agent: false,
        headers: {
          connection: "close",
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    req.setTimeout(15_000, () => {
      req.destroy(new Error(`HTTP timeout for ${method} ${targetUrl}`));
    });
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

async function apiJson(urlPath, { method = "GET", token, body } = {}) {
  const res = await rawHttpRequest(`${API_BASE}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "accept-encoding": "identity",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const text = res.body.toString("utf8");
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { status: res.status, ok: res.status >= 200 && res.status < 300, headers: res.headers, data };
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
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

/** Generate a valid crisp graphic PNG buffer for attachment upload and chat thumbnail preview. */
function generateCardPngBuffer(width = 320, height = 120) {
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  const pad = 12;
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const idx = rowStart + 1 + x * 4;
      const inInnerCard = x >= pad && x < width - pad && y >= pad && y < height - pad;
      const inBar1 = x >= 26 && x < Math.round(width * 0.42) && y >= Math.round(height * 0.23) && y < Math.round(height * 0.36);
      const inBar2 = x >= 26 && x < Math.round(width * 0.72) && y >= Math.round(height * 0.44) && y < Math.round(height * 0.57);
      const inBar3 = x >= 26 && x < Math.round(width * 0.56) && y >= Math.round(height * 0.65) && y < Math.round(height * 0.78);
      if (inBar1) {
        raw[idx] = 56;
        raw[idx + 1] = 189;
        raw[idx + 2] = 248;
        raw[idx + 3] = 255;
      } else if (inBar2) {
        raw[idx] = 52;
        raw[idx + 1] = 211;
        raw[idx + 2] = 153;
        raw[idx + 3] = 255;
      } else if (inBar3) {
        raw[idx] = 167;
        raw[idx + 1] = 139;
        raw[idx + 2] = 250;
        raw[idx + 3] = 255;
      } else if (inInnerCard) {
        raw[idx] = 30;
        raw[idx + 1] = 44;
        raw[idx + 2] = 58;
        raw[idx + 3] = 255;
      } else {
        raw[idx] = 19;
        raw[idx + 1] = 28;
        raw[idx + 2] = 38;
        raw[idx + 3] = 255;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function auditWebBundle() {
  const assetsDir = path.resolve(process.cwd(), "apps/web/dist/assets");
  const hasIndexChunk = () =>
    fs.existsSync(assetsDir) &&
    fs.readdirSync(assetsDir).some((name) => /^index-.*\.js$/.test(name));

  if (!hasIndexChunk()) {
    console.log("apps/web/dist/assets/index-*.js not found, building @lsm/web...");
    execFileSync("pnpm", ["--filter", "@lsm/web", "build"], { stdio: "inherit" });
  }

  assert(fs.existsSync(assetsDir), `Missing build output directory: ${assetsDir}`);
  const files = fs.readdirSync(assetsDir);
  const indexChunks = files.filter((name) => /^index-.*\.js$/.test(name));
  assert(indexChunks.length > 0, `No index-*.js found in ${assetsDir}`);

  const chunkStats = files
    .filter((name) => name.endsWith(".js"))
    .map((name) => {
      const sizeBytes = fs.statSync(path.join(assetsDir, name)).size;
      return {
        file: name,
        sizeBytes,
        sizeKiB: Number((sizeBytes / 1024).toFixed(2)),
        sizeKB: Number((sizeBytes / 1000).toFixed(2)),
      };
    })
    .sort((a, b) => b.sizeBytes - a.sizeBytes);

  const mainChunks = chunkStats.filter((c) => /^index-.*\.js$/.test(c.file));
  for (const mainChunk of mainChunks) {
    assert(
      mainChunk.sizeBytes < MAX_INITIAL_CHUNK_BYTES,
      `Main chunk ${mainChunk.file} is ${mainChunk.sizeKiB} KiB (${mainChunk.sizeBytes} B), expected < 900 KB`,
    );
  }

  return {
    assetsDir,
    mainChunks,
    topChunks: chunkStats.slice(0, 8),
  };
}

async function seedWorkspaceAndAuditNetwork(results) {
  const runTag = Date.now();
  const password = "AuditPass123!";

  const usersToRegister = [
    { displayName: "Алексей Смирнов", email: `perf_alexey_${runTag}@company.local`, password },
    { displayName: "Елена Волкова", email: `perf_elena_${runTag}@company.local`, password },
    { displayName: "Дмитрий Орлов", email: `perf_dmitry_${runTag}@company.local`, password },
  ];

  const registered = [];
  for (const u of usersToRegister) {
    const res = await apiJson("/api/v1/auth/register", { method: "POST", body: u });
    assert(res.ok && res.data.token && res.data.user?.id, `Register failed for ${u.email}: ${res.status}`);
    registered.push({ token: res.data.token, user: res.data.user });
  }

  const [host, elena, dmitry] = registered;

  // Create realistic DMs and a rich group chat with Markdown + PNG attachment + Poll
  const dmElena = await apiJson("/api/v1/conversations/dm", {
    method: "POST",
    token: host.token,
    body: { targetUserId: elena.user.id },
  });
  assert(dmElena.ok, `DM creation failed: ${dmElena.status}`);

  await apiJson(`/api/v1/conversations/${dmElena.data.conversation.id}/messages`, {
    method: "POST",
    token: elena.token,
    body: { content: "Привет! Подключаюсь к встрече с Плюшкиным через минуту." },
  });

  const dmDmitry = await apiJson("/api/v1/conversations/dm", {
    method: "POST",
    token: host.token,
    body: { targetUserId: dmitry.user.id },
  });
  assert(dmDmitry.ok, `DM2 creation failed: ${dmDmitry.status}`);

  await apiJson(`/api/v1/conversations/${dmDmitry.data.conversation.id}/messages`, {
    method: "POST",
    token: dmitry.token,
    body: { content: "LiveKit SFU и MinIO/SeaweedFS проверены — всё работает штатно." },
  });

  const groupRes = await apiJson("/api/v1/conversations/groups", {
    method: "POST",
    token: host.token,
    body: {
      title: "Архитектура & Релиз v2.4",
      description: "Координация релиза, оптимизация бандла и ИИ-ассистент",
      memberIds: [elena.user.id, dmitry.user.id],
    },
  });
  assert(groupRes.ok && groupRes.data.conversation?.id, `Group creation failed: ${groupRes.status}`);
  const groupConv = groupRes.data.conversation;

  const introMsg = await apiJson(`/api/v1/conversations/${groupConv.id}/messages`, {
    method: "POST",
    token: elena.token,
    body: {
      content:
        "Коллеги, проверили **gzip-сжатие API**, кэширование вложений и code-splitting веб-клиента. Поделитесь замерами 👇",
    },
  });
  assert(introMsg.ok, "Failed to post intro message");

  const markdownMsg = await apiJson(`/api/v1/conversations/${groupConv.id}/messages`, {
    method: "POST",
    token: host.token,
    body: {
      content: [
        "**Итоги оптимизации v2.4** — *initial bundle* < 900 KB, HTTP `gzip` + `ETag` **304**",
        "> `Cache-Control: private, max-age=31536000, immutable`",
        "```ts",
        "export const perfBudget = { maxInitialChunkKb: 900, gzipThresholdBytes: 1024 };",
        "```",
      ].join("\n"),
    },
  });
  assert(markdownMsg.ok && markdownMsg.data.message?.id, "Failed to post markdown message");

  // Upload a small PNG attachment to verify immutable Cache-Control, ETag, and 304 + visual preview
  const pngBuffer = generateCardPngBuffer(320, 120);
  const uploadForm = new FormData();
  uploadForm.append("caption", "Скриншот метрик производительности и квот S3");
  uploadForm.append("file", new Blob([pngBuffer], { type: "image/png" }), "perf-card.png");

  const uploadRes = await fetch(`${API_BASE}/api/v1/conversations/${groupConv.id}/attachments`, {
    method: "POST",
    headers: { authorization: `Bearer ${host.token}` },
    body: uploadForm,
  });
  assert(uploadRes.status === 201, `Attachment upload expected 201, got ${uploadRes.status}`);
  const uploadJson = await uploadRes.json();
  const attachmentId = uploadJson.attachment?.id;
  assert(attachmentId, "Uploaded attachment ID missing in response");

  // Audit GET /api/v1/attachments/:id headers (Cache-Control: immutable & ETag)
  const attGetRes = await rawHttpRequest(`${API_BASE}/api/v1/attachments/${attachmentId}`, {
    method: "GET",
    headers: { authorization: `Bearer ${host.token}` },
  });
  assert(attGetRes.status === 200, `Expected 200 on attachment GET, got ${attGetRes.status}`);
  const cacheControl = String(attGetRes.headers["cache-control"] || "");
  const etag = String(attGetRes.headers["etag"] || "");
  assert(
    cacheControl.toLowerCase().includes("immutable"),
    `Expected Cache-Control to include 'immutable', got '${cacheControl}'`,
  );
  assert(etag.length > 0, "Expected ETag header on attachment response");

  // Audit conditional If-None-Match -> 304
  const att304Res = await rawHttpRequest(`${API_BASE}/api/v1/attachments/${attachmentId}`, {
    method: "GET",
    headers: {
      authorization: `Bearer ${host.token}`,
      "if-none-match": etag,
    },
  });
  assert(
    att304Res.status === 304,
    `Expected 304 Not Modified for If-None-Match=${etag}, got ${att304Res.status}`,
  );
  assert(att304Res.body.length === 0, `Expected empty 304 body, got ${att304Res.body.length} bytes`);

  results.checks.attachmentCaching = {
    pass: true,
    attachmentId,
    cacheControl,
    etag,
    conditionalStatus: att304Res.status,
  };

  // Create a realistic poll & cast votes
  const pollRes = await apiJson(`/api/v1/conversations/${groupConv.id}/polls`, {
    method: "POST",
    token: host.token,
    body: {
      question: "Когда выкатываем обновление v2.4 в продакшен?",
      options: ["Сегодня в 19:00 МСК", "Завтра утром в 10:00", "После доп. прогона E2E"],
      allowMultiple: false,
      isAnonymous: false,
    },
  });
  assert(pollRes.ok && pollRes.data.poll?.id, `Poll creation failed: ${pollRes.status}`);
  const poll = pollRes.data.poll;
  await apiJson(`/api/v1/polls/${poll.id}/vote`, {
    method: "POST",
    token: host.token,
    body: { optionIds: [poll.options[0].id] },
  });
  await apiJson(`/api/v1/polls/${poll.id}/vote`, {
    method: "POST",
    token: elena.token,
    body: { optionIds: [poll.options[0].id] },
  });
  await apiJson(`/api/v1/polls/${poll.id}/vote`, {
    method: "POST",
    token: dmitry.token,
    body: { optionIds: [poll.options[1].id] },
  });

  // Audit HTTP API gzip compression on JSON response > 1024 bytes
  const gzipRes = await rawHttpRequest(
    `${API_BASE}/api/v1/conversations/${groupConv.id}/messages?limit=50`,
    {
      method: "GET",
      headers: {
        authorization: `Bearer ${host.token}`,
        "accept-encoding": "gzip",
      },
    },
  );
  assert(gzipRes.status === 200, `Expected 200 on gzip messages check, got ${gzipRes.status}`);
  const contentEncoding = String(gzipRes.headers["content-encoding"] || "").toLowerCase();
  assert(
    contentEncoding.includes("gzip"),
    `Expected content-encoding: gzip on JSON > 1024 bytes, got '${contentEncoding}'`,
  );
  const gunzipped = zlib.gunzipSync(gzipRes.body);
  const rawJsonBytes = gunzipped.length;
  assert(rawJsonBytes > 1024, `Expected uncompressed JSON > 1024 bytes, got ${rawJsonBytes}`);
  const parsedMessages = JSON.parse(gunzipped.toString("utf8"));
  assert(Array.isArray(parsedMessages.messages) && parsedMessages.messages.length >= 4, "Invalid messages JSON");

  results.checks.apiGzip = {
    pass: true,
    contentEncoding,
    compressedBytes: gzipRes.body.length,
    uncompressedBytes: rawJsonBytes,
    compressionRatioPct: Number(((1 - gzipRes.body.length / rawJsonBytes) * 100).toFixed(1)),
  };

  // Seed a scheduled meeting so CommandPalette & Meetings tab look realistic
  const meetingRes = await apiJson("/api/v1/meetings", {
    method: "POST",
    token: host.token,
    body: {
      title: "Синхронизация команды и ИИ-Плюшкин",
      description: "Демо UX/Perf улучшений и проверка голосового ассистента",
      lobbyEnabled: false,
      allowExternalGuests: true,
      participantIds: [elena.user.id, dmitry.user.id],
    },
  });
  assert(meetingRes.ok && meetingRes.data.meeting?.id, `Meeting creation failed: ${meetingRes.status}`);

  return {
    host,
    elena,
    dmitry,
    groupConv,
    meeting: meetingRes.data.meeting,
  };
}

async function checkNoOverflow(page, label, results) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    theme: document.documentElement.dataset.theme || null,
  }));
  assert(
    metrics.scrollWidth <= metrics.innerWidth + 1,
    `Horizontal overflow in '${label}': scrollWidth=${metrics.scrollWidth} > innerWidth+1=${metrics.innerWidth + 1}`,
  );
  results.overflowAudit[label] = {
    pass: true,
    ...metrics,
  };
  return metrics;
}

async function waitForChatVisualsReady(page) {
  await page.waitForSelector('[data-testid="markdown-code-block"]', { timeout: 10_000 });
  await page.waitForSelector('[data-testid="poll-card"]', { timeout: 10_000 });
  await page.waitForSelector('[data-testid="chat-image-thumb"]', { timeout: 10_000 });
  await page.waitForFunction(
    () => {
      const imgs = Array.from(document.querySelectorAll('img[data-testid="chat-image-thumb"]'));
      return imgs.length > 0 && imgs.every((img) => img.complete && img.naturalWidth > 0);
    },
    { timeout: 10_000 },
  );
  await page.evaluate(() => {
    const list = document.querySelector('[data-testid="chat-message-list"]');
    if (list) list.scrollTop = list.scrollHeight;
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  });
  await page.mouse.move(0, 0);
  await page.waitForTimeout(350);
}

async function main() {
  const results = {
    startedAt: new Date().toISOString(),
    webUrl: WEB_URL,
    apiBase: API_BASE,
    outDir: OUT_DIR,
    bundleAudit: null,
    checks: {},
    overflowAudit: {},
    screenshots: [],
    consoleErrors: [],
  };

  // 1. Bundle metrics check
  results.bundleAudit = auditWebBundle();
  results.checks.bundleSize = {
    pass: true,
    mainChunk: results.bundleAudit.mainChunks[0],
  };

  // 2. Seed realistic data + check API gzip + check attachment cache headers & 304
  const seeded = await seedWorkspaceAndAuditNetwork(results);

  const browser = await chromium.launch({
    executablePath: fs.existsSync(CHROME_PATH) ? CHROME_PATH : undefined,
    headless: true,
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--no-sandbox",
    ],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      permissions: ["camera", "microphone"],
    });
    const page = await context.newPage();

    page.on("console", (msg) => {
      if (msg.type() === "error") {
        results.consoleErrors.push(msg.text());
      }
    });
    page.on("pageerror", (err) => {
      results.consoleErrors.push(`PAGEERROR: ${err.message}`);
    });

    // Authenticate into host session on dark theme
    await page.goto(WEB_URL, { waitUntil: "domcontentloaded" });
    await page.evaluate((tok) => {
      localStorage.setItem("lsm_comms_token", tok);
      localStorage.setItem("lsm_theme", "dark");
    }, seeded.host.token);
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="nav-tab-chats"]', { timeout: 10_000 });

    // Open rich group chat (Markdown + Attachment + Poll)
    const convSelector = `[data-testid="conv-item-${seeded.groupConv.id}"]`;
    await page.waitForSelector(convSelector, { timeout: 10_000 });
    await page.locator(convSelector).click();
    await waitForChatVisualsReady(page);

    // Screenshot 1: desktop-dark-chat.png (1440x900)
    await checkNoOverflow(page, "desktop-dark-chat", results);
    const desktopDarkPath = path.join(OUT_DIR, "desktop-dark-chat.png");
    await page.screenshot({ path: desktopDarkPath });
    results.screenshots.push(desktopDarkPath);

    // 3. UX Check: CommandPalette via Control+k / Meta+k, search chat/action, close via Escape
    const openShortcut = process.platform === "darwin" ? "Meta+k" : "Control+k";
    await page.keyboard.press(openShortcut);
    let paletteOpenedViaPrimary = await page
      .locator('[data-testid="command-palette"]')
      .isVisible()
      .catch(() => false);
    if (!paletteOpenedViaPrimary) {
      await page.keyboard.press("Control+k");
    }
    await page.waitForSelector('[data-testid="command-palette"]', { timeout: 5_000 });
    const paletteInput = page.getByTestId("command-palette-input");
    await paletteInput.waitFor({ state: "visible", timeout: 5_000 });

    // Search for an action ("тема")
    await paletteInput.fill("тема");
    await page.waitForSelector('[data-testid="command-palette-item-action-toggle-theme"]', {
      timeout: 5_000,
    });

    // Search for our populated chat ("Архитектура") and capture desktop-command-palette.png
    await paletteInput.fill("Архитектура");
    await page.waitForSelector(`[data-testid="command-palette-item-chat-${seeded.groupConv.id}"]`, {
      timeout: 5_000,
    });
    await page.waitForTimeout(200);
    await checkNoOverflow(page, "desktop-command-palette", results);
    const paletteShotPath = path.join(OUT_DIR, "desktop-command-palette.png");
    await page.screenshot({ path: paletteShotPath });
    results.screenshots.push(paletteShotPath);

    // Close CommandPalette via Escape
    await page.keyboard.press("Escape");
    await page.locator('[data-testid="command-palette"]').waitFor({ state: "detached", timeout: 5_000 });

    // Also explicitly verify Control+k works (if Meta+k was used above)
    let metaKOpened = openShortcut === "Meta+k" && paletteOpenedViaPrimary;
    let ctrlKOpened = openShortcut === "Control+k" || !paletteOpenedViaPrimary;
    if (openShortcut === "Meta+k") {
      await page.keyboard.press("Control+k");
      await page.waitForSelector('[data-testid="command-palette"]', { timeout: 5_000 });
      ctrlKOpened = true;
      await page.keyboard.press("Escape");
      await page.locator('[data-testid="command-palette"]').waitFor({ state: "detached", timeout: 5_000 });
    }
    results.checks.commandPalette = {
      pass: true,
      metaKOpened,
      ctrlKOpened,
    };

    // 4. UX Check: Escape closes an open modal (role="dialog")
    await page.getByTestId("open-new-dm-btn").click();
    const dialogModal = page.locator('[data-testid="new-dm-modal"][role="dialog"]');
    await dialogModal.waitFor({ state: "visible", timeout: 5_000 });
    await checkNoOverflow(page, "desktop-modal-dialog", results);
    await page.keyboard.press("Escape");
    await dialogModal.waitFor({ state: "detached", timeout: 5_000 });
    results.checks.escapeClosesDialog = { pass: true };

    // 5. UX Check: Theme Toggle Dark <-> Light via toggle-theme-btn & persistence across reload
    const initialTheme = await page.evaluate(() => document.documentElement.dataset.theme);
    assert(initialTheme === "dark", `Expected initial data-theme='dark', got '${initialTheme}'`);

    await page.getByTestId("toggle-theme-btn").click();
    await page.waitForFunction(
      () => document.documentElement.dataset.theme === "light",
      { timeout: 5_000 },
    );

    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="nav-tab-chats"]', { timeout: 10_000 });
    const persistedTheme = await page.evaluate(() => ({
      domTheme: document.documentElement.dataset.theme,
      storageTheme: localStorage.getItem("lsm_theme"),
    }));
    assert(
      persistedTheme.domTheme === "light" && persistedTheme.storageTheme === "light",
      `Expected light theme to persist after reload, got ${JSON.stringify(persistedTheme)}`,
    );
    results.checks.themePersistence = { pass: true, ...persistedTheme };

    // Open rich group chat again in Light theme & capture desktop-light-chat.png (1440x900)
    await page.locator(convSelector).click();
    await waitForChatVisualsReady(page);
    await checkNoOverflow(page, "desktop-light-chat", results);
    const desktopLightPath = path.join(OUT_DIR, "desktop-light-chat.png");
    await page.screenshot({ path: desktopLightPath });
    results.screenshots.push(desktopLightPath);

    // 6. Mobile Visual & Overflow Audit (390x844, Light + Dark)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await waitForChatVisualsReady(page);
    await checkNoOverflow(page, "mobile-light-chat", results);
    const mobileLightPath = path.join(OUT_DIR, "mobile-light-chat.png");
    await page.screenshot({ path: mobileLightPath });
    results.screenshots.push(mobileLightPath);

    // Toggle back to Dark theme on mobile & capture mobile-dark-chat.png
    await page.getByTestId("toggle-theme-btn").click();
    await page.waitForFunction(
      () => document.documentElement.dataset.theme === "dark",
      { timeout: 5_000 },
    );
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    await checkNoOverflow(page, "mobile-dark-chat", results);
    const mobileDarkPath = path.join(OUT_DIR, "mobile-dark-chat.png");
    await page.screenshot({ path: mobileDarkPath });
    results.screenshots.push(mobileDarkPath);

    // Also audit mobile sidebar list view for overflow (non-screenshot extra check)
    await page.getByTestId("mobile-chat-back-btn").click();
    await page.waitForSelector(convSelector, { timeout: 5_000 });
    await checkNoOverflow(page, "mobile-dark-chat-list", results);

    // 7. MeetingRoom (PreJoin -> MeetingRoom): `m` hotkey & in-call chat guard + Plushkin visual
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(200);
    await page.getByTestId("nav-tab-meetings").click();
    await page.waitForSelector(`text=${seeded.meeting.title}`, { timeout: 10_000 });
    await page.getByRole("button", { name: "Войти в ВКС" }).first().click();

    await page.waitForSelector('[data-testid="prejoin-screen"]', { timeout: 10_000 });
    await checkNoOverflow(page, "desktop-prejoin", results);
    await page.getByTestId("prejoin-join").click();

    const micBtn = page.locator('[data-lk-theme="default"] [data-testid="toggle-mic"]');
    await micBtn.waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForSelector(
      '[data-lk-theme="default"] [data-testid="rtc-status"][data-connection-phase="connected"]',
      { timeout: 15_000 },
    );
    await page.waitForFunction(
      () => {
        const btn = document.querySelector('[data-lk-theme="default"] [data-testid="toggle-mic"]');
        return Boolean(btn && !btn.hasAttribute("disabled"));
      },
      { timeout: 15_000 },
    );
    await checkNoOverflow(page, "desktop-meeting-room", results);

    // Ensure focus is NOT in an input/textarea before pressing hotkey 'm'
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    });
    const initialMicState = await micBtn.getAttribute("data-active");
    assert(
      initialMicState === "true" || initialMicState === "false",
      `Expected toggle-mic data-active to be boolean string, got '${initialMicState}'`,
    );
    const toggledMicState = initialMicState === "true" ? "false" : "true";

    await page.keyboard.press("m");
    await page.waitForFunction(
      (expected) => {
        const btn = document.querySelector('[data-lk-theme="default"] [data-testid="toggle-mic"]');
        return Boolean(btn && btn.getAttribute("data-active") === expected && !btn.hasAttribute("disabled"));
      },
      toggledMicState,
      { timeout: 10_000 },
    );

    // Toggle back via 'm'
    await page.keyboard.press("m");
    await page.waitForFunction(
      (expected) => {
        const btn = document.querySelector('[data-lk-theme="default"] [data-testid="toggle-mic"]');
        return Boolean(btn && btn.getAttribute("data-active") === expected && !btn.hasAttribute("disabled"));
      },
      initialMicState,
      { timeout: 10_000 },
    );

    // Open in-call chat panel and type "m" inside the chat input — mic MUST NOT toggle!
    await page.locator('[data-lk-theme="default"] [data-testid="toggle-chat-btn"]').click();
    const inCallChatInput = page.locator(
      '[data-lk-theme="default"] textarea[placeholder="Написать в чат..."]',
    );
    await inCallChatInput.waitFor({ state: "visible", timeout: 8_000 });
    await inCallChatInput.click();
    await inCallChatInput.pressSequentially("mmm test mic guard", { delay: 25 });
    const typedValue = await inCallChatInput.inputValue();
    assert(typedValue.includes("mmm"), `Expected in-call chat input to receive 'mmm', got '${typedValue}'`);
    await page.waitForTimeout(450);
    const micStateAfterTypingM = await micBtn.getAttribute("data-active");
    assert(
      micStateAfterTypingM === initialMicState,
      `Typing 'm' in in-call chat toggled mic from '${initialMicState}' to '${micStateAfterTypingM}'`,
    );

    results.checks.meetingMicHotkeyAndChatGuard = {
      pass: true,
      initialMicState,
      toggledMicState,
      micStateAfterTypingM,
    };

    // Open Plushkin drawer, invite Plushkin & seed realistic utterances for desktop-meeting-plushkin.png
    await page.locator('[data-lk-theme="default"] [data-testid="toggle-plushkin-btn"]').click();
    await page.waitForSelector('[data-testid="plushkin-drawer"]', { timeout: 8_000 });

    const inviteActiveBtn = page.getByTestId("invite-plushkin-active-btn");
    if (await inviteActiveBtn.isVisible().catch(() => false)) {
      await inviteActiveBtn.click();
      await page
        .waitForFunction(
          () => {
            const badge = document.querySelector('[data-testid="plushkin-status-badge"]');
            return Boolean(badge && !/Отключён/i.test(badge.textContent || ""));
          },
          { timeout: 10_000 },
        )
        .catch(() => {});
    }

    // Seed two realistic non-wake-word utterances so transcript list & speaker talk-time look rich
    await apiJson(`/api/v1/meetings/${seeded.meeting.id}/transcript/utterances`, {
      method: "POST",
      token: seeded.host.token,
      body: {
        text: "Начальный JS-бандл сжат до 519 KiB, gzip на API и ETag-кэш вложений подтверждены.",
        source: "server_stt",
        language: "ru",
        isFinal: true,
        confidence: 0.96,
      },
    });
    await apiJson(`/api/v1/meetings/${seeded.meeting.id}/transcript/utterances`, {
      method: "POST",
      token: seeded.elena.token,
      body: {
        text: "Отлично! Светлая и тёмная темы без горизонтального переполнения на desktop и mobile.",
        source: "server_stt",
        language: "ru",
        isFinal: true,
        confidence: 0.94,
      },
    });

    await page.waitForSelector('[data-testid="plushkin-transcript-list"]', { timeout: 8_000 });
    await page.waitForTimeout(450);
    await checkNoOverflow(page, "desktop-meeting-plushkin", results);
    const meetingPlushkinPath = path.join(OUT_DIR, "desktop-meeting-plushkin.png");
    await page.screenshot({ path: meetingPlushkinPath });
    results.screenshots.push(meetingPlushkinPath);

    // Leave meeting cleanly
    await page.locator('[data-lk-theme="default"] [data-testid="leave-meeting"]').click();
    await page.waitForSelector('[data-lk-theme="default"]', { state: "detached", timeout: 8_000 });
  } finally {
    await browser.close();
  }

  assert(
    results.consoleErrors.length === 0,
    `Console errors detected: ${JSON.stringify(results.consoleErrors)}`,
  );

  results.finishedAt = new Date().toISOString();
  const reportPath = path.join(OUT_DIR, "audit-report.json");
  fs.writeFileSync(reportPath, `${JSON.stringify(results, null, 2)}\n`);
  console.log(JSON.stringify(results, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
