#!/usr/bin/env node
/**
 * End-to-End verification for Server STT (Variant 1: Client VAD -> Server STT):
 * 1. Public client settings (serverSttAvailable, serverSttEngine, clientSttDefault)
 * 2. OpenAI-compatible Server STT API (test-stt, audio-chunk, multipart auth/model, hallucination filter)
 * 3. Local GigaAM v3/v2 ONNX int8 via stt_worker.py (real Russian 16kHz WAV + mobile M4A + silence filter)
 * 4. Socket.IO live broadcast (meeting:transcript_segment) + Plushkin wake-word reaction
 * 5. Playwright UI check of Admin Panel STT controls & Meeting Room PlushkinDrawer (no Whisper ONNX)
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

const require = createRequire(import.meta.url);
const { io } = require("../apps/web/node_modules/socket.io-client");

const API_URL = process.env.API_URL || "http://localhost:4000";
const WEB_URL = process.env.WEB_URL || "http://localhost:5173";
const PLUSHKIN_URL = process.env.PLUSHKIN_URL || "http://localhost:4150";
const TEST_GIGAAM = process.env.TEST_GIGAAM === "1";
const CHROME_PATH =
  process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SCREENSHOT_DIR = path.resolve(
  process.env.SCREENSHOT_DIR || "tmp-e2e-artifacts/server-stt",
);

fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

function psql(sql) {
  return (
    execFileSync(
      "docker",
      ["exec", "lsm-postgres", "psql", "-q", "-U", "lsm", "-d", "lsm_comms", "-t", "-A", "-c", sql],
      { encoding: "utf8" },
    )
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)[0] ?? ""
  );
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

function buildSilentWavBase64(durationSec = 0.6) {
  const sr = 16_000;
  const n = Math.floor(sr * durationSec);
  const dataSize = n * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf.toString("base64");
}

function generateRussianSpeechSamples() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lsm-stt-e2e-"));
  const aiffPath = path.join(tmpDir, "speech.aiff");
  const wavPath = path.join(tmpDir, "speech16k.wav");
  const m4aPath = path.join(tmpDir, "speech.m4a");

  try {
    const phrase = "Плюшкин, привет, проверь пожалуйста статус задачи в джире.";
    try {
      execFileSync("say", ["-v", "Milena", "-o", aiffPath, phrase], { timeout: 15_000 });
    } catch {
      execFileSync("say", ["-o", aiffPath, phrase], { timeout: 15_000 });
    }
    execFileSync(
      "ffmpeg",
      ["-y", "-i", aiffPath, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavPath],
      { stdio: "ignore", timeout: 15_000 },
    );
    execFileSync(
      "ffmpeg",
      ["-y", "-i", wavPath, "-c:a", "aac", "-b:a", "48k", m4aPath],
      { stdio: "ignore", timeout: 15_000 },
    );
    return {
      tmpDir,
      wavBase64: fs.readFileSync(wavPath).toString("base64"),
      m4aBase64: fs.readFileSync(m4aPath).toString("base64"),
      wavBytes: fs.statSync(wavPath).size,
      m4aBytes: fs.statSync(m4aPath).size,
    };
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

function startMockOpenAiSttServer() {
  const state = {
    requests: [],
    nextText: "Плюшкин, сколько будет два плюс два?",
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("latin1");
      if (req.url === "/v1/audio/transcriptions" && req.method === "POST") {
        const modelMatch = bodyStr.match(/name="model"\r\n\r\n([^\r\n]+)/);
        const langMatch = bodyStr.match(/name="language"\r\n\r\n([^\r\n]+)/);
        const fileMatch = bodyStr.match(/filename="([^"]+)"/);
        state.requests.push({
          auth: req.headers.authorization || "",
          model: modelMatch ? modelMatch[1] : "",
          language: langMatch ? langMatch[1] : "",
          filename: fileMatch ? fileMatch[1] : "",
          bytes: Buffer.concat(chunks).length,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: state.nextText }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        state,
      });
    });
  });
}

async function waitFor(fn, timeoutMs = 15_000, stepMs = 250) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return null;
}

async function main() {
  const report = {
    startedAt: new Date().toISOString(),
    checks: {},
    metrics: {},
    screenshots: [],
  };

  const apiHealth = await fetch(`${API_URL}/health`).then((r) => r.json());
  const agentHealth = await fetch(`${PLUSHKIN_URL}/health`).then((r) => r.json());
  assert(apiHealth.status === "ok", "API health failed");
  assert(agentHealth.status === "ok", "AI Agent health failed");
  report.checks.health = { api: apiHealth.status, aiAgent: agentHealth.status };

  const mockStt = await startMockOpenAiSttServer();
  const speech = generateRussianSpeechSamples();
  const silentWavBase64 = buildSilentWavBase64(0.6);

  let savedOriginalConfig = null;
  let adminToken = "";
  let browser = null;
  let socket = null;

  try {
    // 1. Register & promote admin user
    const tag = randomBytes(3).toString("hex");
    const email = `stt-admin-${tag}@lsm.local`;
    const password = "SttTestPassword123!";
    const reg = await apiJson("/api/v1/auth/register", {
      method: "POST",
      body: { email, password, displayName: "Роман (STT Тест)" },
    });
    assert(reg.ok, `Register failed: ${JSON.stringify(reg.data)}`);
    psql(`UPDATE users SET role = 'admin' WHERE id = '${reg.data.user.id}';`);

    const login = await apiJson("/api/v1/auth/login", {
      method: "POST",
      body: { email, password },
    });
    assert(login.ok && login.data.user.role === "admin", "Admin login failed");
    adminToken = login.data.token;

    // Backup current AI config to restore at the end
    const origCfgRes = await apiJson("/api/v1/admin/ai-config", { token: adminToken });
    assert(origCfgRes.ok, "Failed to read admin AI config");
    savedOriginalConfig = origCfgRes.data.config;

    // 2. Verify public client-settings endpoint
    const clientSettings = await apiJson("/api/v1/ai/client-settings");
    assert(clientSettings.ok, "GET /api/v1/ai/client-settings failed");
    assert(typeof clientSettings.data.serverSttAvailable === "boolean", "serverSttAvailable must be boolean");
    report.checks.clientSettings = {
      clientSttDefault: clientSettings.data.clientSttDefault,
      serverSttEngine: clientSettings.data.serverSttEngine,
      serverSttAvailable: clientSettings.data.serverSttAvailable,
    };

    // 3. Create meeting + invite Plushkin in active_voice
    const meetingRes = await apiJson("/api/v1/meetings", {
      method: "POST",
      token: adminToken,
      body: { title: `Server STT E2E (${tag})` },
    });
    assert(meetingRes.ok, `Create meeting failed: ${JSON.stringify(meetingRes.data)}`);
    const meetingId = meetingRes.data.meeting.id;
    const conversationId = meetingRes.data.meeting.conversationId;

    const agentsRes = await apiJson("/api/v1/agents", { token: adminToken });
    assert(agentsRes.ok && agentsRes.data.agents.length > 0, "No AI agents registered");
    const plushkin = agentsRes.data.agents.find((a) => a.slug === "plushkin") || agentsRes.data.agents[0];

    const inviteRes = await apiJson(`/api/v1/meetings/${meetingId}/agents/${plushkin.id}/invite`, {
      method: "POST",
      token: adminToken,
      body: { mode: "active_voice" },
    });
    assert(inviteRes.ok, `Invite Plushkin failed: ${JSON.stringify(inviteRes.data)}`);

    // Subscribe to Socket.IO room events
    const receivedSegments = [];
    const receivedSpeeches = [];
    socket = io(API_URL, { auth: { token: adminToken }, transports: ["websocket"] });
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("Socket connect timeout")), 8_000);
      socket.on("connect", () => {
        clearTimeout(t);
        socket.emit("conversation:join", conversationId);
        resolve();
      });
      socket.on("connect_error", (err) => {
        clearTimeout(t);
        reject(err);
      });
    });
    socket.on("meeting:transcript_segment", (seg) => {
      if (seg.meetingId === meetingId) receivedSegments.push(seg);
    });
    socket.on("meeting:agent_speech", (sp) => {
      if (sp.meetingId === meetingId) receivedSpeeches.push(sp);
    });

    // Wait briefly for Plushkin session to finish joining
    await new Promise((r) => setTimeout(r, 600));

    // 4. Test OpenAI-compatible Server STT API (test-stt + audio-chunk + hallucination filter)
    const putOpenAi = await apiJson("/api/v1/admin/ai-config", {
      method: "PUT",
      token: adminToken,
      body: {
        llmProvider: "local_heuristic",
        clientSttDefault: "auto",
        serverSttEngine: "openai_compatible",
        serverSttUrl: mockStt.baseUrl,
        serverSttApiKey: "stt-secret-key-xyz",
        serverSttModel: "Systran/faster-whisper-small",
        silenceWaitMs: 400,
        maxSilenceWaitMs: 2500,
      },
    });
    assert(putOpenAi.ok, `Update AI config (openai_compatible) failed: ${JSON.stringify(putOpenAi.data)}`);

    const testOpenAi = await apiJson("/api/v1/admin/ai-config/test-stt", {
      method: "POST",
      token: adminToken,
      body: {},
    });
    assert(testOpenAi.ok && testOpenAi.data.ok, `test-stt openai_compatible failed: ${JSON.stringify(testOpenAi.data)}`);
    assert(testOpenAi.data.engine === "openai_compatible", `Unexpected engine: ${testOpenAi.data.engine}`);
    assert(
      mockStt.state.requests.some(
        (r) =>
          r.auth === "Bearer stt-secret-key-xyz" &&
          r.model === "Systran/faster-whisper-small" &&
          r.language === "ru",
      ),
      `OpenAI STT request headers/fields mismatch: ${JSON.stringify(mockStt.state.requests)}`,
    );
    report.checks.openAiSttTest = {
      engine: testOpenAi.data.engine,
      model: testOpenAi.data.model,
      latencyMs: testOpenAi.data.latencyMs,
    };

    // 4a. Hallucination filter check
    mockStt.state.nextText = "Субтитры сделал DimaTorzok";
    const hallRes = await apiJson(`/api/v1/meetings/${meetingId}/transcript/audio-chunk`, {
      method: "POST",
      token: adminToken,
      body: {
        audioBase64: speech.wavBase64,
        mimeType: "audio/wav",
        language: "ru",
        source: "server_stt",
      },
    });
    assert(
      hallRes.status === 200 && hallRes.data.ignored === true && hallRes.data.utterance === null,
      `Hallucination was not filtered: ${JSON.stringify(hallRes)}`,
    );
    report.checks.hallucinationFiltered = true;

    // 4b. Valid wake-word phrase via OpenAI-compatible Server STT -> Socket.IO + Plushkin reply
    mockStt.state.nextText = "Плюшкин, расскажи статус нашей встречи";
    const chunkOpenAi = await apiJson(`/api/v1/meetings/${meetingId}/transcript/audio-chunk`, {
      method: "POST",
      token: adminToken,
      body: {
        audioBase64: speech.wavBase64,
        mimeType: "audio/wav",
        language: "ru",
        source: "server_stt",
      },
    });
    assert(chunkOpenAi.status === 201 && chunkOpenAi.data.utterance, `audio-chunk failed: ${JSON.stringify(chunkOpenAi)}`);
    assert(chunkOpenAi.data.utterance.source === "server_stt", "Expected source=server_stt");
    assert(chunkOpenAi.data.utterance.wakeWordDetected === true, "Expected wakeWordDetected=true");

    const gotSeg = await waitFor(() =>
      receivedSegments.find((s) => s.id === chunkOpenAi.data.utterance.id),
    );
    assert(Boolean(gotSeg), "Did not receive Socket.IO meeting:transcript_segment");

    const gotSpeech = await waitFor(() => receivedSpeeches.length > 0, 12_000);
    assert(Boolean(gotSpeech), "Plushkin did not reply to server-STT wake-word utterance");
    report.checks.openAiChunkE2E = {
      utteranceId: chunkOpenAi.data.utterance.id,
      text: chunkOpenAi.data.utterance.text,
      wakeWordDetected: chunkOpenAi.data.utterance.wakeWordDetected,
      socketDelivered: true,
      plushkinReplied: receivedSpeeches[0]?.text?.slice(0, 80) || true,
    };

    // 5. Real local GigaAM v3 ONNX int8 test (real Russian WAV + mobile M4A + silent WAV)
    if (TEST_GIGAAM) {
      const putGiga = await apiJson("/api/v1/admin/ai-config", {
        method: "PUT",
        token: adminToken,
        body: {
          serverSttEngine: "gigaam_onnx",
          serverSttModel: "gigaam-v3-e2e-ctc",
          serverSttUrl: "",
        },
      });
      assert(putGiga.ok, `Update AI config (gigaam_onnx) failed: ${JSON.stringify(putGiga.data)}`);

      const testGiga = await apiJson("/api/v1/admin/ai-config/test-stt", {
        method: "POST",
        token: adminToken,
        body: {},
      });
      assert(testGiga.ok && testGiga.data.ok, `test-stt gigaam_onnx failed: ${JSON.stringify(testGiga.data)}`);
      report.checks.gigaAmTest = {
        engine: testGiga.data.engine,
        model: testGiga.data.model,
        latencyMs: testGiga.data.latencyMs,
        detail: testGiga.data.detail,
      };

      // 5a. Real 16kHz PCM WAV (Web/Desktop client format)
      const gigaWav = await apiJson(`/api/v1/meetings/${meetingId}/transcript/audio-chunk`, {
        method: "POST",
        token: adminToken,
        body: {
          audioBase64: speech.wavBase64,
          mimeType: "audio/wav",
          language: "ru",
          source: "server_stt",
        },
      });
      assert(
        gigaWav.status === 201 && gigaWav.data.utterance?.text,
        `GigaAM WAV chunk failed: ${JSON.stringify(gigaWav)}`,
      );
      assert(gigaWav.data.engine === "gigaam_onnx", `Expected gigaam_onnx, got ${gigaWav.data.engine}`);
      assert(
        /плюшкин|пюшкин|пушкин/i.test(gigaWav.data.utterance.text),
        `GigaAM did not recognize wake word in Russian speech: "${gigaWav.data.utterance.text}"`,
      );
      assert(gigaWav.data.utterance.wakeWordDetected === true, "Expected wakeWordDetected=true from GigaAM");

      // 5b. Real mobile M4A/AAC (Mobile client format via ffmpeg pipe)
      const gigaM4a = await apiJson(`/api/v1/meetings/${meetingId}/transcript/audio-chunk`, {
        method: "POST",
        token: adminToken,
        body: {
          audioBase64: speech.m4aBase64,
          mimeType: "audio/m4a",
          language: "ru",
          source: "client_mobile",
        },
      });
      assert(
        gigaM4a.status === 201 && gigaM4a.data.utterance?.text,
        `GigaAM M4A chunk failed: ${JSON.stringify(gigaM4a)}`,
      );
      assert(gigaM4a.data.utterance.source === "client_mobile", "Expected source=client_mobile");

      // 5c. Silent WAV must be ignored (0 hallucinations)
      const gigaSilence = await apiJson(`/api/v1/meetings/${meetingId}/transcript/audio-chunk`, {
        method: "POST",
        token: adminToken,
        body: {
          audioBase64: silentWavBase64,
          mimeType: "audio/wav",
          language: "ru",
          source: "server_stt",
        },
      });
      assert(
        gigaSilence.status === 200 && gigaSilence.data.ignored === true,
        `GigaAM silence was not ignored: ${JSON.stringify(gigaSilence)}`,
      );

      report.checks.gigaAmRealAudio = {
        wavBytes: speech.wavBytes,
        wavText: gigaWav.data.utterance.text,
        wavLatencyMs: gigaWav.data.latencyMs,
        wavWakeDetected: gigaWav.data.utterance.wakeWordDetected,
        m4aBytes: speech.m4aBytes,
        m4aText: gigaM4a.data.utterance.text,
        m4aLatencyMs: gigaM4a.data.latencyMs,
        silenceIgnored: true,
      };
      report.metrics.gigaAmWavLatencyMs = gigaWav.data.latencyMs;
      report.metrics.gigaAmM4aLatencyMs = gigaM4a.data.latencyMs;
    }

    // 6. Playwright UI Verification (Admin Panel STT controls & Meeting Room PlushkinDrawer)
    if (WEB_URL && fs.existsSync(CHROME_PATH)) {
      browser = await chromium.launch({
        executablePath: CHROME_PATH,
        headless: true,
        args: [
          "--use-fake-ui-for-media-stream",
          "--use-fake-device-for-media-stream",
          "--autoplay-policy=no-user-gesture-required",
        ],
      });
      const context = await browser.newContext({ viewport: { width: 1366, height: 860 } });
      const page = await context.newPage();

      await page.goto(WEB_URL, { waitUntil: "domcontentloaded" });
      await page.evaluate(
        ({ token }) => {
          localStorage.setItem("lsm_comms_token", token);
        },
        { token: adminToken },
      );
      await page.reload({ waitUntil: "networkidle" });

      // 6a. Open Admin Panel -> AI Agent tab -> Verify Server STT controls & click Test STT
      await page.locator('[data-testid="nav-tab-admin"]').waitFor({ state: "visible", timeout: 10_000 });
      await page.locator('[data-testid="nav-tab-admin"]').click();
      await page.locator('[data-testid="admin-tab-ai"]').waitFor({ state: "visible", timeout: 10_000 });
      await page.locator('[data-testid="admin-tab-ai"]').click();
      await page.locator('[data-testid="admin-ai-config-tab"]').waitFor({ state: "visible", timeout: 10_000 });

      const sttSelect = page.locator('[data-testid="admin-ai-client-stt-default"]');
      await sttSelect.waitFor({ state: "visible", timeout: 8000 });
      const optionsText = await sttSelect.innerText();
      assert(!/Whisper ONNX/i.test(optionsText), `Legacy Whisper ONNX still in Admin UI: ${optionsText}`);
      assert(/Серверный STT/i.test(optionsText), `Server STT missing in Admin UI: ${optionsText}`);

      const testSttBtn = page.locator('[data-testid="admin-ai-test-stt-btn"]');
      await testSttBtn.scrollIntoViewIfNeeded();
      await testSttBtn.click();
      const resultBadge = page.locator('[data-testid="admin-ai-test-stt-result"]');
      await resultBadge.waitFor({ state: "visible", timeout: 45_000 });
      const badgeText = await resultBadge.innerText();

      const adminShot = path.join(SCREENSHOT_DIR, "01-admin-server-stt.png");
      await page.screenshot({ path: adminShot, fullPage: false });
      report.screenshots.push(adminShot);
      report.checks.uiAdminStt = {
        noLegacyWhisperOnnx: true,
        testSttBadge: badgeText.trim(),
      };

      // 6b. Join Meeting Room -> Open PlushkinDrawer -> Verify STT selector & server_stt transcript item
      await page.goto(`${WEB_URL}/m/${meetingRes.data.meeting.inviteSlug}`, {
        waitUntil: "networkidle",
      });
      const joinBtn = page.locator('[data-testid="prejoin-join"]').first();
      if (await joinBtn.isVisible({ timeout: 8_000 }).catch(() => false)) {
        await joinBtn.click();
      }

      await page.locator('[data-testid="toggle-plushkin-btn"]').waitFor({ timeout: 15_000 });
      await page.locator('[data-testid="toggle-plushkin-btn"]').click();
      await page.locator('[data-testid="plushkin-drawer"]').waitFor({ timeout: 8_000 });

      const drawerSelect = page.locator('[data-testid="client-stt-mode-select"]');
      const drawerOptions = await drawerSelect.innerText();
      assert(!/Whisper ONNX/i.test(drawerOptions), `Legacy Whisper ONNX still in Drawer: ${drawerOptions}`);
      assert(/Серверный STT/i.test(drawerOptions), `Server STT missing in Drawer: ${drawerOptions}`);

      const transcriptList = page.locator('[data-testid="plushkin-transcript-list"]');
      await transcriptList.waitFor({ state: "visible", timeout: 10_000 });
      const transcriptText = await transcriptList.innerText();
      assert(/Сервер STT/i.test(transcriptText), `Expected 'Сервер STT' badge in transcript: ${transcriptText}`);
      assert(/ПЛЮШКИН/i.test(transcriptText), `Expected 'ПЛЮШКИН' badge in transcript: ${transcriptText}`);

      const roomShot = path.join(SCREENSHOT_DIR, "02-meeting-drawer-server-stt.png");
      await page.screenshot({ path: roomShot, fullPage: false });
      report.screenshots.push(roomShot);
      report.checks.uiMeetingDrawer = {
        noLegacyWhisperOnnx: true,
        hasServerSttBadge: true,
        hasWakeWordBadge: true,
      };
    }

    report.finishedAt = new Date().toISOString();
    report.passed = true;
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (socket) socket.disconnect();
    mockStt.server.close();
    fs.rmSync(speech.tmpDir, { recursive: true, force: true });

    // Restore original AI config so local DB stays clean
    if (savedOriginalConfig && adminToken) {
      await apiJson("/api/v1/admin/ai-config", {
        method: "PUT",
        token: adminToken,
        body: {
          llmProvider: savedOriginalConfig.llmProvider,
          clientSttDefault: savedOriginalConfig.clientSttDefault,
          serverSttEngine: savedOriginalConfig.serverSttEngine,
          serverSttUrl: savedOriginalConfig.serverSttUrl,
          serverSttModel: savedOriginalConfig.serverSttModel,
          silenceWaitMs: savedOriginalConfig.silenceWaitMs,
          maxSilenceWaitMs: savedOriginalConfig.maxSilenceWaitMs,
        },
      }).catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error("E2E SERVER STT FAILED:", err);
  process.exit(1);
});
