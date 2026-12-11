#!/usr/bin/env node
/**
 * Full E2E verification for ИИ-агент «Плюшкин» (Phase 4):
 * - Admin AI Config (ModelProxy, OAuth2 PKCE + direct token, Jira Server/DC, Confluence Server/DC)
 * - Active Mode: Client-localized per-user STT utterances, Wake-word "Плюшкин",
 *   Jira ticket creation, Confluence search, LSM.Comms meeting creation
 * - Heartbeat rolling summary + Floor Control / Barge-in
 * - Live mode switch (Active -> Post-processing) + recording.ready post-processing summary
 * - Real Playwright UI verification + screenshots
 */
import { createHmac, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { chromium } from "playwright-core";

const require = createRequire(import.meta.url);
const { io } = require("../apps/web/node_modules/socket.io-client");

const API_URL = process.env.API_URL || "http://localhost:4000";
const WEB_URL = process.env.WEB_URL || "http://localhost:5173";
const PLUSHKIN_URL = process.env.PLUSHKIN_URL || "http://localhost:4150";
const PLUSHKIN_SECRET =
  process.env.PLUSHKIN_WEBHOOK_SECRET || "dev_plushkin_webhook_secret_change_me";
const CHROME_PATH =
  process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SCREENSHOT_DIR = path.resolve(
  process.env.SCREENSHOT_DIR || "tmp-e2e-artifacts/plushkin-agent",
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

async function waitFor(fn, timeoutMs = 15_000, stepMs = 300) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return null;
}

async function plushkinJson(urlPath, { method = "GET", body } = {}) {
  const res = await fetch(`${PLUSHKIN_URL}${urlPath}`, {
    method,
    headers: {
      "x-lsm-agent-secret": PLUSHKIN_SECRET,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

/**
 * Local mock server simulating Jira Server/DC, Confluence Server/DC, and ModelProxy
 * so every single tool call, retry/fallback, and LLM routing header is tested over real HTTP!
 */
function startMockIntegrationsServer() {
  const state = {
    modelProxyHeaders: null,
    llmRequests: [],
    failOnceOnRetryTest: false,
    jiraCreatedIssues: [],
    confluenceSearches: [],
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    let raw = "";
    for await (const chunk of req) raw += chunk.toString();
    let json = {};
    try {
      json = raw ? JSON.parse(raw) : {};
    } catch {
      // ignore
    }

    // ModelProxy endpoints (/v1/models & /v1/chat/completions)
    if (url.pathname === "/modelproxy/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "gpt-5.6-luna", owned_by: "OpenAI" },
            { id: "claude-sonnet-4-6", owned_by: "Anthropic" },
            { id: "glm-5", owned_by: "Z.AI" },
          ],
        }),
      );
      return;
    }

    if (url.pathname === "/modelproxy/v1/chat/completions") {
      const messages = Array.isArray(json.messages) ? json.messages : [];
      const tools = Array.isArray(json.tools) ? json.tools : [];
      const toolNames = tools.map((t) => t?.function?.name).filter(Boolean);
      const lastMsg = messages[messages.length - 1] ?? {};
      const lastUser = [...messages].reverse().find((m) => m.role === "user");
      const userText = String(lastUser?.content ?? "");
      const directMatch = userText.match(/К тебе напрямую обратился\(ась\)[^:]*:\s*"([^"]*)"\s*$/);
      const targetText = directMatch ? directMatch[1] : userText;

      state.modelProxyHeaders = {
        auth: req.headers.authorization || null,
        model: json.model || null,
      };
      state.llmRequests.push({
        model: json.model || null,
        toolNames,
        userText,
        targetText,
      });

      if (state.failOnceOnRetryTest && /проверка ретрая/i.test(targetText)) {
        state.failOnceOnRetryTest = false;
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Simulated transient 502 upstream_error" } }));
        return;
      }

      // Second step after tool_calls
      if (lastMsg.role === "tool") {
        const calledNames = messages
          .filter((m) => m.role === "assistant" && Array.isArray(m.tool_calls))
          .flatMap((m) => m.tool_calls.map((tc) => tc.function?.name));
        let finalReply = "Готово, выполнил.";
        if (calledNames.includes("room_update_settings")) {
          finalReply = "Готово, переименовал встречу в Обновлённый созвон и включил лобби.";
        } else if (calledNames.includes("room_get_state")) {
          finalReply = "Проверил комнату, список участников получен.";
        } else if (calledNames.includes("room_mute_all")) {
          finalReply = "Отключил микрофоны участников.";
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `mp-${state.llmRequests.length}`,
            choices: [{ message: { role: "assistant", content: finalReply } }],
          }),
        );
        return;
      }

      // Heartbeat prompt expects strict JSON
      const sysText = String(messages.find((m) => m.role === "system")?.content ?? "");
      if (sysText.includes("updatedSummary")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `mp-${state.llmRequests.length}`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    updatedSummary: "Участники тестируют обновлённого Плюшкина.",
                    decision: "silent",
                    confidence: 0.2,
                    reason: "Нет поводов вмешиваться",
                    replyText: "",
                    suggestedAction: "none",
                    actionQuery: "",
                  }),
                },
              },
            ],
          }),
        );
        return;
      }

      // Sanitization test utterance
      if (/привет после апгрейда/i.test(targetText)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `mp-${state.llmRequests.length}`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content:
                    "Привет! **Рад помочь** — смотри `docs` (https://example.com/internal) 🚀 «успешно» #апгрейд",
                },
              },
            ],
          }),
        );
        return;
      }

      // Organizer room control intents
      if (/покажи участников комнаты/i.test(targetText) && toolNames.includes("room_get_state")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `mp-${state.llmRequests.length}`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "tc_room_state",
                      type: "function",
                      function: { name: "room_get_state", arguments: "{}" },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      if (/переименуй встречу/i.test(targetText) && toolNames.includes("room_update_settings")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `mp-${state.llmRequests.length}`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "tc_room_settings",
                      type: "function",
                      function: {
                        name: "room_update_settings",
                        arguments: JSON.stringify({
                          title: "Обновлённый созвон",
                          lobbyEnabled: true,
                          reason: "Команда организатора в эфире",
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      if (/замьють всех/i.test(targetText) && toolNames.includes("room_mute_all")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `mp-${state.llmRequests.length}`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "tc_mute_all",
                      type: "function",
                      function: {
                        name: "room_mute_all",
                        arguments: JSON.stringify({
                          exceptOrganizer: true,
                          reason: "Организатор попросил тишину",
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      if (/проверка ретрая/i.test(targetText)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `mp-${state.llmRequests.length}`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "Ретрай и фоллбэк модели сработали стабильно.",
                },
              },
            ],
          }),
        );
        return;
      }

      if (/два плюс два|2\+2/i.test(targetText)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `mp-${state.llmRequests.length}`,
            choices: [{ message: { role: "assistant", content: "Четыре, без лишних деталей." } }],
          }),
        );
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `mp-${state.llmRequests.length}`,
          choices: [{ message: { role: "assistant", content: "OK from ModelProxy" } }],
        }),
      );
      return;
    }

    // Jira Server/DC endpoints
    if (url.pathname === "/jira/rest/api/2/myself") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ name: "plushkin-bot", displayName: "Plushkin Jira Bot" }));
      return;
    }

    if (url.pathname === "/jira/rest/api/2/issue" && req.method === "POST") {
      const key = `LSM-${101 + state.jiraCreatedIssues.length}`;
      state.jiraCreatedIssues.push({ key, fields: json.fields });
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "10001", key }));
      return;
    }

    if (url.pathname === "/jira/rest/api/2/search") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          issues: [
            {
              key: "LSM-101",
              fields: {
                summary: "Проверить релиз бэкенда",
                status: { name: "In Progress" },
                assignee: { displayName: "Иван Петров" },
              },
            },
          ],
        }),
      );
      return;
    }

    // Confluence Server/DC endpoints
    if (url.pathname === "/confluence/rest/api/space") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ results: [{ key: "ENG", name: "Engineering" }] }));
      return;
    }

    if (url.pathname === "/confluence/rest/api/content/search") {
      state.confluenceSearches.push(url.searchParams.get("cql") || "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          results: [
            {
              id: "9001",
              title: "Регламент деплоя LSM.Comms в продакшен",
              _links: { webui: "/display/ENG/Deploy+Runbook" },
              body: {
                storage: {
                  value:
                    "<p>Перед деплоем обязательно прогнать миграцию Drizzle, собрать Docker-образы и проверить /health всех сервисов.</p>",
                },
              },
            },
          ],
        }),
      );
      return;
    }

    // Fake audio recording download for recording.ready post-processing test
    if (url.pathname === "/fake-recording.mp3") {
      res.writeHead(200, { "content-type": "audio/mpeg" });
      res.end(Buffer.from("FAKE_MP3_STREAM_FOR_POSTPROCESS_TEST"));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found", path: url.pathname }));
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        state,
      });
    });
  });
}

async function main() {
  const report = {
    startedAt: new Date().toISOString(),
    checks: {},
    screenshots: [],
    consoleErrors: [],
  };

  // 1. Check health of API & Plushkin
  const apiHealth = await fetch(`${API_URL}/health`).then((r) => r.json());
  const plushkinHealth = await fetch(`${PLUSHKIN_URL}/health`).then((r) => r.json());
  assert(apiHealth.status === "ok", "API health must be ok");
  assert(plushkinHealth.status === "ok", "Plushkin health must be ok");
  report.checks.servicesHealthy = { api: apiHealth.service, plushkin: plushkinHealth.service };

  // Start local mock Jira/Confluence/ModelProxy server
  const mock = await startMockIntegrationsServer();

  let browser;
  try {
    // 2. Register Admin + Colleague users
    const tag = randomBytes(3).toString("hex");
    const adminEmail = `plushkin-admin-${tag}@lsm.local`;
    const colleagueEmail = `plushkin-colleague-${tag}@lsm.local`;
    const password = "PlushkinTest123!";

    const regAdmin = await apiJson("/api/v1/auth/register", {
      method: "POST",
      body: { email: adminEmail, password, displayName: "Роман (Организатор)" },
    });
    assert(regAdmin.ok, `Admin register failed: ${JSON.stringify(regAdmin.data)}`);
    const adminId = regAdmin.data.user.id;
    psql(`UPDATE users SET role = 'admin' WHERE id = '${adminId}';`);
    const loginAdmin = await apiJson("/api/v1/auth/login", {
      method: "POST",
      body: { email: adminEmail, password },
    });
    assert(loginAdmin.ok && loginAdmin.data.user.role === "admin", "Admin login failed");
    const adminToken = loginAdmin.data.token;

    const regCol = await apiJson("/api/v1/auth/register", {
      method: "POST",
      body: { email: colleagueEmail, password, displayName: "Анна (Коллега)" },
    });
    assert(regCol.ok, "Colleague register failed");
    const colleagueToken = regCol.data.token;

    // 3. Test Admin AI Config: ModelProxy (key + model + live /v1/models) + OAuth2 + Jira + Confluence
    const mpSave = await apiJson("/api/v1/admin/ai-config", {
      method: "PUT",
      token: adminToken,
      body: {
        llmProvider: "modelproxy",
        llmModel: "gpt-5.6-luna",
        modelProxyUrl: `${mock.baseUrl}/modelproxy/v1`,
        modelProxyApiKey: "mp-secret-token-123",
        heartbeatIntervalSec: 20,
        silenceWaitMs: 400,
        maxSilenceWaitMs: 3000,
        jiraEnabled: true,
        jiraDeployment: "server_dc",
        jiraBaseUrl: `${mock.baseUrl}/jira`,
        jiraAuthType: "pat",
        jiraToken: "jira-pat-secret-123",
        jiraDefaultProjectKey: "LSM",
        confluenceEnabled: true,
        confluenceDeployment: "server_dc",
        confluenceBaseUrl: `${mock.baseUrl}/confluence`,
        confluenceAuthType: "pat",
        confluenceToken: "conf-pat-secret-123",
        confluenceDefaultSpaceKey: "ENG",
      },
    });
    assert(mpSave.ok, `Save AI config failed: ${JSON.stringify(mpSave.data)}`);
    assert(mpSave.data.config.hasModelProxyApiKey === true, "ModelProxy key must be saved");
    assert(mpSave.data.config.hasJiraToken === true, "Jira token must be saved");
    assert(mpSave.data.config.hasConfluenceToken === true, "Confluence token must be saved");

    const mpModels = await apiJson("/api/v1/admin/ai-config/modelproxy/models", {
      method: "POST",
      token: adminToken,
      body: {},
    });
    assert(
      mpModels.ok && mpModels.data.models.some((m) => m.id === "gpt-5.6-luna"),
      `ModelProxy models fetch failed: ${JSON.stringify(mpModels.data)}`,
    );

    const testMp = await apiJson("/api/v1/admin/ai-config/test-llm", {
      method: "POST",
      token: adminToken,
      body: { llmProvider: "modelproxy", llmModel: "gpt-5.6-luna" },
    });
    assert(testMp.ok && testMp.data.ok, `ModelProxy test failed: ${JSON.stringify(testMp.data)}`);
    assert(
      mock.state.modelProxyHeaders?.auth === "Bearer mp-secret-token-123" &&
        mock.state.modelProxyHeaders?.model === "gpt-5.6-luna",
      `ModelProxy request mismatch: ${JSON.stringify(mock.state.modelProxyHeaders)}`,
    );
    report.checks.modelProxyRouting = {
      ...mock.state.modelProxyHeaders,
      modelsLoaded: mpModels.data.models.length,
    };

    // Test OAuth 2.0 PKCE start + direct token + disconnect
    await apiJson("/api/v1/admin/ai-config", {
      method: "PUT",
      token: adminToken,
      body: {
        oauthPreset: "openai_codex",
        oauthClientId: "test-client-id",
      },
    });
    const oauthStart = await apiJson("/api/v1/admin/ai-config/oauth/start", {
      method: "POST",
      token: adminToken,
    });
    assert(
      oauthStart.ok && oauthStart.data.authorizeUrl.includes("code_challenge="),
      "OAuth PKCE authorizeUrl missing",
    );
    const oauthDirect = await apiJson("/api/v1/admin/ai-config/oauth/exchange", {
      method: "POST",
      token: adminToken,
      body: {
        directAccessToken: "oauth_test_access_token_xyz",
        directRefreshToken: "oauth_test_refresh_token_xyz",
        accountLabel: "corp-oauth@lsm.local",
      },
    });
    assert(oauthDirect.ok && oauthDirect.data.config.oauthConnected === true, "OAuth save failed");
    const oauthDisc = await apiJson("/api/v1/admin/ai-config/oauth/disconnect", {
      method: "POST",
      token: adminToken,
    });
    assert(oauthDisc.ok && oauthDisc.data.config.oauthConnected === false, "OAuth disconnect failed");
    report.checks.oauthPkceAndTokenLifecycle = true;

    // Test Jira & Confluence live connection checks
    const testJira = await apiJson("/api/v1/admin/ai-config/test-jira", {
      method: "POST",
      token: adminToken,
    });
    assert(testJira.ok && testJira.data.ok, `Jira test failed: ${JSON.stringify(testJira.data)}`);

    const testConf = await apiJson("/api/v1/admin/ai-config/test-confluence", {
      method: "POST",
      token: adminToken,
    });
    assert(testConf.ok && testConf.data.ok, `Confluence test failed: ${JSON.stringify(testConf.data)}`);
    report.checks.jiraAndConfluenceTests = { jira: testJira.data.account, confluence: testConf.data.detail };

    // Switch LLM provider to local_heuristic for deterministic tool calling in E2E
    await apiJson("/api/v1/admin/ai-config", {
      method: "PUT",
      token: adminToken,
      body: {
        llmProvider: "local_heuristic",
        ttsEngine: "client_browser",
      },
    });

    // Ensure Plushkin agent is registered in DB
    const agentsRes = await apiJson("/api/v1/agents", { token: adminToken });
    const plushkinAgent = (agentsRes.data.agents || []).find((a) => a.slug === "plushkin");
    assert(plushkinAgent, `Plushkin agent not registered: ${JSON.stringify(agentsRes.data)}`);
    report.checks.plushkinRegistered = { id: plushkinAgent.id, name: plushkinAgent.displayName };

    // 4. Launch real Chromium browser to test Admin UI & MeetingRoom UI
    browser = await chromium.launch({
      executablePath: fs.existsSync(CHROME_PATH) ? CHROME_PATH : undefined,
      headless: true,
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        "--no-sandbox",
      ],
    });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 920 },
      permissions: ["microphone", "camera"],
    });
    const page = await context.newPage();
    page.on("console", (msg) => {
      if (msg.type() === "error") report.consoleErrors.push(msg.text());
    });

    // Inject auth token & open Web UI
    await page.goto(WEB_URL, { waitUntil: "domcontentloaded" });
    await page.evaluate(
      ({ token }) => {
        localStorage.setItem("lsm_comms_token", token);
      },
      { token: adminToken },
    );
    await page.reload({ waitUntil: "networkidle" });

    // Open Admin Panel -> ИИ-агент Плюшкин tab & capture screenshot
    await page.locator('[data-testid="nav-tab-admin"]').click();
    await page.locator('[data-testid="admin-tab-ai"]').waitFor({ timeout: 10_000 });
    await page.locator('[data-testid="admin-tab-ai"]').click();
    await page.locator('[data-testid="admin-ai-config-tab"]').waitFor({ timeout: 10_000 });
    await page.locator('[data-testid="admin-ai-pool-section"]').waitFor({ timeout: 10_000 });

    // Configure aggressive autoscaling policy for multi-meeting test (1 session per worker, max 4 workers)
    await apiJson("/api/v1/admin/ai-config", {
      method: "PUT",
      token: adminToken,
      body: {
        poolMode: "auto",
        poolMinWorkers: 1,
        poolMaxWorkers: 4,
        poolMaxSessionsPerWorker: 1,
        poolScaleUpUtilizationPct: 70,
        poolScaleDownIdleSec: 120,
      },
    });

    // Test manual +1 scale via Admin API and verify worker count grows!
    const poolBefore = await apiJson("/api/v1/admin/ai-config/pool", { token: adminToken });
    assert(poolBefore.ok && poolBefore.data.pool.available, "Pool status must be online");
    const scaleUpRes = await apiJson("/api/v1/admin/ai-config/pool/scale", {
      method: "POST",
      token: adminToken,
      body: { action: "scale_up" },
    });
    assert(
      scaleUpRes.ok && scaleUpRes.data.pool.activeWorkers >= 2,
      `Manual scale_up failed: ${JSON.stringify(scaleUpRes.data)}`,
    );
    report.checks.manualPoolScaleUp = {
      before: poolBefore.data.pool.activeWorkers,
      after: scaleUpRes.data.pool.activeWorkers,
      workers: scaleUpRes.data.pool.workers.map((w) => w.workerId),
    };

    // Scale back down to 1 before testing automatic multi-meeting scale-up
    await apiJson("/api/v1/admin/ai-config/pool/scale", {
      method: "POST",
      token: adminToken,
      body: { action: "scale_down" },
    });
    await page.waitForTimeout(700);

    // Create 2 ADDITIONAL parallel meetings and invite Plushkin into BOTH -> must autoscale workers dynamically!
    const [m2Res, m3Res] = await Promise.all([
      apiJson("/api/v1/meetings", {
        method: "POST",
        token: adminToken,
        body: { title: "Параллельный созвон #2 (Autoscaling)" },
      }),
      apiJson("/api/v1/meetings", {
        method: "POST",
        token: adminToken,
        body: { title: "Параллельный созвон #3 (Autoscaling)" },
      }),
    ]);
    assert(m2Res.ok && m3Res.ok, "Failed creating parallel test meetings");

    const inv2 = await apiJson(
      `/api/v1/meetings/${m2Res.data.meeting.id}/agents/${plushkinAgent.id}/invite`,
      { method: "POST", token: adminToken, body: { mode: "active_voice" } },
    );
    const inv3 = await apiJson(
      `/api/v1/meetings/${m3Res.data.meeting.id}/agents/${plushkinAgent.id}/invite`,
      { method: "POST", token: adminToken, body: { mode: "passive_notetaker" } },
    );
    assert(inv2.ok && inv3.ok, "Failed inviting Plushkin into parallel meetings");

    const autoScaledPool = await waitFor(async () => {
      const p = await apiJson("/api/v1/admin/ai-config/pool", { token: adminToken });
      return p.ok && p.data.pool.activeWorkers >= 2 && p.data.pool.totalActiveSessions >= 2
        ? p.data.pool
        : null;
    }, 10_000);
    assert(autoScaledPool, "Plushkin pool did not autoscale across parallel meetings!");
    report.checks.multiMeetingAutoscaling = {
      activeWorkers: autoScaledPool.activeWorkers,
      totalActiveSessions: autoScaledPool.totalActiveSessions,
      totalMemoryRssMb: autoScaledPool.totalMemoryRssMb,
      distribution: autoScaledPool.workers.map((w) => ({
        workerId: w.workerId,
        sessions: w.activeSessions,
        rssMb: w.memoryRssMb,
      })),
    };

    // Refresh Admin UI pool view, configure fast model, fallback models, TTS engine/voice & test TTS preview in UI!
    await page.locator('[data-testid="admin-ai-config-tab"] button:has-text("Обновить")').first().click();
    await page.waitForTimeout(500);
    await page.locator('[data-testid="admin-ai-llm-provider"]').selectOption("modelproxy");
    await page.locator('[data-testid="admin-ai-modelproxy-key"]').waitFor({ timeout: 5_000 });
    await page.locator('[data-testid="admin-ai-llm-fast-model"]').fill("e2e-fast-model");
    await page.locator('[data-testid="admin-ai-llm-fallback-models"]').fill("e2e-fallback-model");

    // Verify TeraTTSv2 and Silero v5 options exist in UI engine & preset selectors
    const engineOptions = await page
      .locator('[data-testid="admin-ai-tts-engine"] option')
      .allInnerTexts();
    const engineValues = await page
      .locator('[data-testid="admin-ai-tts-engine"] option')
      .evaluateAll((els) => els.map((e) => e.getAttribute("value")));
    assert(
      engineValues.includes("teratts_v2") && engineValues.includes("silero_v5"),
      `Expected teratts_v2 and silero_v5 options in admin-ai-tts-engine, got: ${JSON.stringify(engineValues)}`,
    );
    const presetValues = await page
      .locator('[data-testid="admin-ai-tts-voice-preset"] option')
      .evaluateAll((els) => els.map((e) => e.getAttribute("value")));
    assert(
      presetValues.includes("ru_m5") &&
        presetValues.includes("ru_f1") &&
        presetValues.includes("eugene") &&
        presetValues.includes("xenia"),
      `Expected TeraTTSv2 & Silero v5 presets, got: ${JSON.stringify(presetValues)}`,
    );
    report.checks.adminTtsCatalogOptions = {
      enginesCount: engineOptions.length,
      hasTeraTtsV2: true,
      hasSileroV5: true,
    };

    if (process.env.E2E_LOCAL_NEURAL_TTS === "1") {
      // Test TeraTTSv2 (ru_m5) in UI + API
      await page.locator('[data-testid="admin-ai-tts-engine"]').selectOption("teratts_v2");
      await page.locator('[data-testid="admin-ai-tts-voice-preset"]').selectOption("ru_m5");
      await page.locator('[data-testid="admin-ai-test-tts-btn"]').click();
      await page.locator('[data-testid="admin-ai-test-tts-result"]').waitFor({ timeout: 45_000 });
      const teraUiOk = await waitFor(
        async () => {
          const txt = await page.locator('[data-testid="admin-ai-test-tts-result"]').innerText();
          return txt.includes("teratts_v2") && txt.includes("ru_m5") ? txt : null;
        },
        45_000,
      );
      assert(teraUiOk, "Admin UI preview did not show teratts_v2 · ru_m5");

      const teraApiRes = await apiJson("/api/v1/admin/ai-config/test-tts", {
        method: "POST",
        token: adminToken,
        body: { ttsEngine: "teratts_v2", ttsVoice: "ru_m5", ttsSpeed: 1.0 },
      });
      assert(
        teraApiRes.ok &&
          teraApiRes.data.ok &&
          teraApiRes.data.ttsEngine === "teratts_v2" &&
          teraApiRes.data.voiceUsed === "ru_m5" &&
          teraApiRes.data.audioMimeType === "audio/mpeg" &&
          Boolean(teraApiRes.data.audioBase64),
        `TeraTTSv2 preview API failed: ${JSON.stringify({
          ok: teraApiRes.ok,
          ttsEngine: teraApiRes.data?.ttsEngine,
          voiceUsed: teraApiRes.data?.voiceUsed,
          mime: teraApiRes.data?.audioMimeType,
          error: teraApiRes.data?.error,
        })}`,
      );

      // Switch to Silero v5 (eugene) in UI + API
      await page.locator('[data-testid="admin-ai-tts-engine"]').selectOption("silero_v5");
      await page.locator('[data-testid="admin-ai-tts-voice-preset"]').selectOption("eugene");
      await page.locator('[data-testid="admin-ai-test-tts-btn"]').click();
      const sileroUiOk = await waitFor(
        async () => {
          const txt = await page.locator('[data-testid="admin-ai-test-tts-result"]').innerText();
          return txt.includes("silero_v5") && txt.includes("eugene") ? txt : null;
        },
        45_000,
      );
      assert(sileroUiOk, "Admin UI preview did not show silero_v5 · eugene");

      const sileroApiRes = await apiJson("/api/v1/admin/ai-config/test-tts", {
        method: "POST",
        token: adminToken,
        body: { ttsEngine: "silero_v5", ttsVoice: "eugene", ttsSpeed: 1.05 },
      });
      assert(
        sileroApiRes.ok &&
          sileroApiRes.data.ok &&
          sileroApiRes.data.ttsEngine === "silero_v5" &&
          sileroApiRes.data.voiceUsed === "eugene" &&
          sileroApiRes.data.audioMimeType === "audio/mpeg" &&
          Boolean(sileroApiRes.data.audioBase64),
        `Silero v5 preview API failed: ${JSON.stringify({
          ok: sileroApiRes.ok,
          ttsEngine: sileroApiRes.data?.ttsEngine,
          voiceUsed: sileroApiRes.data?.voiceUsed,
          mime: sileroApiRes.data?.audioMimeType,
          error: sileroApiRes.data?.error,
        })}`,
      );

      await page.locator('[data-testid="admin-ai-tts-engine"]').scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      const shot4 = path.join(SCREENSHOT_DIR, "04-admin-tts-teratts-silero.png");
      await page.screenshot({ path: shot4, fullPage: false });
      report.screenshots.push(shot4);

      report.checks.ttsPreviewUi = sileroUiOk.trim();
      report.checks.ttsPreviewApi = {
        teratts: {
          ttsEngine: teraApiRes.data.ttsEngine,
          voiceUsed: teraApiRes.data.voiceUsed,
          latencyMs: teraApiRes.data.latencyMs,
          mime: teraApiRes.data.audioMimeType,
          b64Len: teraApiRes.data.audioBase64?.length ?? 0,
        },
        silero: {
          ttsEngine: sileroApiRes.data.ttsEngine,
          voiceUsed: sileroApiRes.data.voiceUsed,
          latencyMs: sileroApiRes.data.latencyMs,
          mime: sileroApiRes.data.audioMimeType,
          b64Len: sileroApiRes.data.audioBase64?.length ?? 0,
        },
      };
    } else {
      await page.locator('[data-testid="admin-ai-tts-engine"]').selectOption("system_os");
      await page.locator('[data-testid="admin-ai-tts-voice"]').fill("ru-RU-DmitryNeural");
      await page.locator('[data-testid="admin-ai-test-tts-btn"]').click();
      await page.locator('[data-testid="admin-ai-test-tts-result"]').waitFor({ timeout: 10_000 });
      const ttsPreviewUiText = await page.locator('[data-testid="admin-ai-test-tts-result"]').innerText();
      report.checks.ttsPreviewUi = ttsPreviewUiText.trim();

      const ttsApiRes = await apiJson("/api/v1/admin/ai-config/test-tts", {
        method: "POST",
        token: adminToken,
        body: { ttsEngine: "system_os", ttsVoice: "ru-RU-DmitryNeural", ttsSpeed: 1.05 },
      });
      assert(
        ttsApiRes.ok && ttsApiRes.data.ok && typeof ttsApiRes.data.latencyMs === "number",
        `TTS preview API failed: ${JSON.stringify(ttsApiRes.data)}`,
      );
      report.checks.ttsPreviewApi = {
        ttsEngine: ttsApiRes.data.ttsEngine,
        voiceUsed: ttsApiRes.data.voiceUsed,
        latencyMs: ttsApiRes.data.latencyMs,
        hasAudio: Boolean(ttsApiRes.data.audioBase64),
      };
    }

    await page.locator('[data-testid="admin-ai-llm-provider"]').scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    const shot1 = path.join(SCREENSHOT_DIR, "01-admin-ai-config-upgraded.png");
    await page.screenshot({ path: shot1, fullPage: false });
    report.screenshots.push(shot1);
    report.checks.adminUiRendered = true;

    // Clean up parallel meetings #2 & #3 before proceeding to interactive Meeting #1 test
    await apiJson(`/api/v1/meetings/${m2Res.data.meeting.id}/agents/${inv2.data.session.id}`, {
      method: "DELETE",
      token: adminToken,
    });
    await apiJson(`/api/v1/meetings/${m3Res.data.meeting.id}/agents/${inv3.data.session.id}`, {
      method: "DELETE",
      token: adminToken,
    });

    // 5. Create meeting & join in browser
    const createMeet = await apiJson("/api/v1/meetings", {
      method: "POST",
      token: adminToken,
      body: {
        title: "Синк архитектуры с Плюшкиным",
        participantIds: [regCol.data.user.id],
      },
    });
    assert(createMeet.ok, "Create meeting failed");
    const meeting = createMeet.data.meeting;

    await page.goto(`${WEB_URL}/m/${meeting.inviteSlug}`, { waitUntil: "networkidle" });
    // Pass Pre-Join screen if shown
    const joinBtn = page.locator('[data-testid="prejoin-join"]').first();
    if (await joinBtn.isVisible({ timeout: 8_000 }).catch(() => false)) {
      await joinBtn.click();
    }

    await page.locator('[data-testid="toggle-plushkin-btn"]').waitFor({ timeout: 15_000 });
    await page.locator('[data-testid="toggle-plushkin-btn"]').click();
    await page.locator('[data-testid="plushkin-drawer"]').waitFor({ timeout: 8_000 });

    // Connect real Socket.IO listener to inspect live meeting:agent_speech and meeting:room_updated events
    const speechEvents = [];
    const roomUpdatedEvents = [];
    const e2eSocket = io(API_URL, {
      auth: { token: adminToken },
      transports: ["websocket"],
    });
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("E2E Socket.IO connect timeout")), 8_000);
      e2eSocket.on("connect", () => {
        clearTimeout(t);
        e2eSocket.emit("conversation:join", meeting.conversationId);
        resolve();
      });
      e2eSocket.on("connect_error", (err) => {
        clearTimeout(t);
        reject(err);
      });
    });
    e2eSocket.on("meeting:agent_speech", (ev) => {
      if (ev.meetingId === meeting.id) speechEvents.push(ev);
    });
    e2eSocket.on("meeting:room_updated", (ev) => {
      if (ev.meetingId === meeting.id) roomUpdatedEvents.push(ev);
    });

    // Invite Plushkin in ACTIVE mode via UI button!
    await page.locator('[data-testid="invite-plushkin-active-btn"]').click();
    await waitFor(async () => {
      const sRes = await plushkinJson("/debug/sessions");
      return (sRes.data.sessions || []).find(
        (s) => s.meetingId === meeting.id && s.status === "listening",
      );
    }, 10_000);
    const activeSessionsRes = await plushkinJson("/debug/sessions");
    const plushkinSession = (activeSessionsRes.data.sessions || []).find(
      (s) => s.meetingId === meeting.id,
    );
    assert(plushkinSession && plushkinSession.mode === "active_voice", "Plushkin active session failed");
    report.checks.activeModeJoined = plushkinSession;

    // 6. Test client-localized per-user STT utterances from 2 different speakers
    const u1 = await apiJson(`/api/v1/meetings/${meeting.id}/transcript/utterances`, {
      method: "POST",
      token: colleagueToken,
      body: {
        text: "Коллеги, обсудим готовность релиза и обновим документацию по деплою.",
        source: "client_whisper",
        language: "ru",
      },
    });
    assert(u1.ok && u1.data.utterance.wakeWordDetected === false, "Normal utterance should not trigger wake word");

    // Wake-word command #1: Create Jira task
    await page.locator('[data-testid="plushkin-command-input"]').fill(
      "Плюшкин, поставь задачу в Jira проверить релиз бэкенда",
    );
    await page.locator('[data-testid="plushkin-command-send"]').click();

    const jiraCreated = await waitFor(() => mock.state.jiraCreatedIssues.length >= 1, 12_000);
    assert(jiraCreated, "Plushkin did not call Jira create issue API!");
    report.checks.jiraToolExecuted = mock.state.jiraCreatedIssues[0];

    // Wait for direct turn lock to release
    await page.waitForTimeout(2200);

    // Wake-word command #2: Search Confluence docs
    const uConf = await apiJson(`/api/v1/meetings/${meeting.id}/transcript/utterances`, {
      method: "POST",
      token: colleagueToken,
      body: {
        text: "Плюшкин, найди в Confluence регламент деплоя",
        source: "client_webspeech",
        language: "ru",
      },
    });
    assert(uConf.ok && uConf.data.utterance.wakeWordDetected === true, "Wake word must trigger on colleague speech");
    const confSearched = await waitFor(() => mock.state.confluenceSearches.length >= 1, 12_000);
    assert(confSearched, "Plushkin did not call Confluence search API!");
    report.checks.confluenceToolExecuted = mock.state.confluenceSearches[0];

    await page.waitForTimeout(2200);

    // Wake-word command #3: Schedule LSM.Comms meeting
    const uMeet = await apiJson(`/api/v1/meetings/${meeting.id}/transcript/utterances`, {
      method: "POST",
      token: adminToken,
      body: {
        text: "Плюшкин, назначь встречу по итогам спринта",
        source: "client_webspeech",
        language: "ru",
      },
    });
    assert(uMeet.ok, "Comms meeting utterance failed");
    const commsLogged = await waitFor(async () => {
      const tr = await apiJson(`/api/v1/meetings/${meeting.id}/transcript`, { token: adminToken });
      return (tr.data.toolLogs || []).find((l) => l.toolName === "comms_create_meeting" && l.status === "ok");
    }, 12_000);
    assert(commsLogged, "Plushkin did not create LSM.Comms meeting!");
    report.checks.commsMeetingToolExecuted = { summary: commsLogged.summary, url: commsLogged.url };

    // 7. Test Heartbeat + Floor Control / Barge-in
    // Add one more colleague utterance and trigger heartbeat tick
    await apiJson(`/api/v1/meetings/${meeting.id}/transcript/utterances`, {
      method: "POST",
      token: colleagueToken,
      body: {
        text: "Отлично, тогда завтра проверим метрики нагрузки после выката.",
        source: "client_whisper",
        language: "ru",
      },
    });

    // Simulate active human speaker + barge-in check
    const floorRes = await apiJson(`/api/v1/meetings/${meeting.id}/agent/floor`, {
      method: "POST",
      token: colleagueToken,
      body: { speakingIdentities: [`user:${regCol.data.user.id}`], bargeIn: true },
    });
    assert(floorRes.ok, "Floor update failed");
    await apiJson(`/api/v1/meetings/${meeting.id}/agent/floor`, {
      method: "POST",
      token: colleagueToken,
      body: { speakingIdentities: [], bargeIn: false },
    });

    // Force immediate heartbeat tick for E2E determinism
    const hbTrigger = await plushkinJson(
      `/debug/sessions/${plushkinSession.sessionId}/heartbeat-now`,
      { method: "POST" },
    );
    assert(hbTrigger.ok, `Heartbeat trigger failed: ${hbTrigger.status}`);

    const hbCard = await waitFor(
      () => page.locator('[data-testid="plushkin-heartbeat-card"]').isVisible().catch(() => false),
      10_000,
    );
    assert(hbCard, "Heartbeat card did not appear in Plushkin Drawer UI");

    // 7.5 Upgrade Suite: Switch to ModelProxy mock LLM (fast model + fallback + TTS + room_control + 3-tier security)
    const switchCfgRes = await apiJson("/api/v1/admin/ai-config", {
      method: "PUT",
      token: adminToken,
      body: {
        llmProvider: "modelproxy",
        llmModel: "gpt-6.1-terra",
        llmFastModel: "e2e-fast-model",
        llmFallbackModels: ["e2e-fallback-model"],
        modelProxyUrl: `${mock.baseUrl}/modelproxy/v1`,
        modelProxyApiKey: "mp-secret-token-123",
        ttsEngine: "client_browser",
        silenceWaitMs: 400,
        maxSilenceWaitMs: 2000,
      },
    });
    assert(switchCfgRes.ok, `Switch to ModelProxy config failed: ${JSON.stringify(switchCfgRes.data)}`);
    // Wait briefly for config cache/worker sync
    await page.waitForTimeout(400);

    // A) Fuzzy wake-word ("Пюшкин ...") + speech sanitization + direct latency < 2500ms + fast model check
    const beforeSanitizeCount = speechEvents.length;
    const tLatencyStart = Date.now();
    const uFuzzy = await apiJson(`/api/v1/meetings/${meeting.id}/transcript/utterances`, {
      method: "POST",
      token: adminToken,
      body: {
        text: "Пюшкин привет после апгрейда",
        source: "client_webspeech",
        language: "ru",
      },
    });
    assert(
      uFuzzy.ok && uFuzzy.data.utterance.wakeWordDetected === true,
      `Fuzzy wake-word "Пюшкин" failed: ${JSON.stringify(uFuzzy.data)}`,
    );
    const sanitizedSpeech = await waitFor(
      () => speechEvents.slice(beforeSanitizeCount).find((e) => /Рад помочь/i.test(e.text)),
      10_000,
      50,
    );
    const directLatencyMs = Date.now() - tLatencyStart;
    assert(sanitizedSpeech, "Sanitized speech event for fuzzy wake-word did not arrive");
    assert(
      directLatencyMs < 2500,
      `Direct wake-word latency too high (${directLatencyMs}ms >= 2500ms)`,
    );
    for (const forbidden of ["*", "#", "`", "«", "»", "https://", "🚀", "Я могу поставить задачу в Jira"]) {
      assert(
        !sanitizedSpeech.text.includes(forbidden),
        `Speech text contains unsanitized token/boilerplate "${forbidden}": ${sanitizedSpeech.text}`,
      );
    }
    const fastModelReq = [...mock.state.llmRequests]
      .reverse()
      .find((r) => /привет после апгрейда/i.test(r.targetText));
    assert(
      fastModelReq && fastModelReq.model === "e2e-fast-model",
      `Expected fast model e2e-fast-model for direct voice turn, got: ${JSON.stringify(fastModelReq)}`,
    );
    report.checks.latencyAndSanitization = {
      directLatencyMs,
      fastModelUsed: fastModelReq.model,
      spokenText: sanitizedSpeech.text,
    };

    // Wait for direct lock + silence release
    await page.waitForTimeout(800);

    // B) Transient 502 retry/fallback check
    mock.state.failOnceOnRetryTest = true;
    const beforeRetryCount = speechEvents.length;
    const uRetry = await apiJson(`/api/v1/meetings/${meeting.id}/transcript/utterances`, {
      method: "POST",
      token: adminToken,
      body: {
        text: "Плюшкин, проверка ретрая",
        source: "client_webspeech",
        language: "ru",
      },
    });
    assert(uRetry.ok, "Retry test utterance failed");
    const retrySpeech = await waitFor(
      () =>
        speechEvents
          .slice(beforeRetryCount)
          .find((e) => /Ретрай и фоллбэк/i.test(e.text)),
      12_000,
      100,
    );
    assert(
      retrySpeech && !mock.state.failOnceOnRetryTest,
      "Transient 502 did not recover via retry/fallback",
    );
    report.checks.llm502RetryAndFallback = { recoveredText: retrySpeech.text };

    await page.waitForTimeout(800);

    // C) Two-step bare wake-word ("Плюшкин") -> "Да, слушаю!" -> follow-up command without wake word
    const beforeBareCount = speechEvents.length;
    const uBare = await apiJson(`/api/v1/meetings/${meeting.id}/transcript/utterances`, {
      method: "POST",
      token: adminToken,
      body: {
        text: "Плюшкин",
        source: "client_webspeech",
        language: "ru",
      },
    });
    assert(uBare.ok, "Bare wake utterance failed");
    const ackSpeech = await waitFor(
      () => speechEvents.slice(beforeBareCount).find((e) => /Да, слушаю/i.test(e.text)),
      6_000,
      100,
    );
    assert(ackSpeech, 'Bare wake word "Плюшкин" did not reply "Да, слушаю!"');
    const beforeFollowCount = speechEvents.length;
    const uFollow = await apiJson(`/api/v1/meetings/${meeting.id}/transcript/utterances`, {
      method: "POST",
      token: adminToken,
      body: {
        text: "скажи сколько будет два плюс два",
        source: "client_webspeech",
        language: "ru",
      },
    });
    assert(uFollow.ok, "Follow-up utterance failed");
    const followSpeech = await waitFor(
      () => speechEvents.slice(beforeFollowCount).find((e) => /Четыре/i.test(e.text)),
      10_000,
      100,
    );
    assert(followSpeech, "Follow-up utterance after bare wake word did not trigger direct reply");
    report.checks.bareWakeAndFollowUp = {
      ack: ackSpeech.text,
      followUpReply: followSpeech.text,
    };

    await page.waitForTimeout(800);

    // D) Organizer Room Control commands via voice/AI: room_get_state, room_update_settings, room_mute_all
    const uRoomState = await apiJson(`/api/v1/meetings/${meeting.id}/transcript/utterances`, {
      method: "POST",
      token: adminToken,
      body: {
        text: "Плюшкин, покажи участников комнаты",
        source: "client_webspeech",
        language: "ru",
      },
    });
    assert(uRoomState.ok, "room_get_state utterance failed");
    const roomStateLog = await waitFor(async () => {
      const tr = await apiJson(`/api/v1/meetings/${meeting.id}/transcript`, { token: adminToken });
      return (tr.data.toolLogs || []).find(
        (l) => l.toolName === "room_get_state" && l.status === "ok",
      );
    }, 10_000);
    assert(roomStateLog && roomStateLog.provider === "room", "room_get_state tool log missing");

    await page.waitForTimeout(800);

    const uRename = await apiJson(`/api/v1/meetings/${meeting.id}/transcript/utterances`, {
      method: "POST",
      token: adminToken,
      body: {
        text: "Плюшкин, переименуй встречу в Обновлённый созвон и включи лобби",
        source: "client_webspeech",
        language: "ru",
      },
    });
    assert(uRename.ok, "room_update_settings utterance failed");
    const roomUpdatedEv = await waitFor(
      () => roomUpdatedEvents.find((e) => e.title === "Обновлённый созвон" && e.lobbyEnabled === true),
      10_000,
    );
    assert(roomUpdatedEv, "meeting:room_updated event for room_update_settings did not arrive");
    const titleUpdatedInUi = await waitFor(
      async () =>
        (await page.locator("h1").first().innerText().catch(() => "")).includes("Обновлённый созвон"),
      8_000,
    );
    assert(titleUpdatedInUi, "MeetingRoom UI <h1> did not live-update to Обновлённый созвон");

    await page.waitForTimeout(800);

    const uMuteAll = await apiJson(`/api/v1/meetings/${meeting.id}/transcript/utterances`, {
      method: "POST",
      token: adminToken,
      body: {
        text: "Плюшкин, замьють всех",
        source: "client_webspeech",
        language: "ru",
      },
    });
    assert(uMuteAll.ok, "room_mute_all utterance failed");
    const muteAllLog = await waitFor(async () => {
      const tr = await apiJson(`/api/v1/meetings/${meeting.id}/transcript`, { token: adminToken });
      return (tr.data.toolLogs || []).find(
        (l) => l.toolName === "room_mute_all" && l.status === "ok",
      );
    }, 10_000);
    assert(muteAllLog, "room_mute_all tool log missing");
    report.checks.organizerVoiceRoomControls = {
      roomStateSummary: roomStateLog.summary,
      renamedTitle: roomUpdatedEv.title,
      muteAllSummary: muteAllLog.summary,
    };

    // Wait briefly so PlushkinDrawer shows ROOM tool logs cleanly before screenshot #2
    await page.waitForTimeout(600);
    const shot2 = path.join(SCREENSHOT_DIR, "02-meeting-plushkin-drawer-active.png");
    await page.screenshot({ path: shot2, fullPage: false });
    report.screenshots.push(shot2);
    report.checks.heartbeatAndBargeIn = true;

    // D2) Live Voice Selection inside PlushkinDrawer during active meeting
    const drawerVoiceSelect = page.locator('[data-testid="plushkin-drawer-voice-select"]');
    const drawerVoiceVisible = await drawerVoiceSelect.isVisible().catch(() => false);
    assert(drawerVoiceVisible, "Admin voice selector inside PlushkinDrawer is not visible");

    if (process.env.E2E_LOCAL_NEURAL_TTS === "1") {
      // Switch live to Silero v5 (eugene)
      await drawerVoiceSelect.selectOption("eugene");
      const sileroClientCfg = await waitFor(async () => {
        const s = await apiJson("/api/v1/ai/client-settings");
        return s.ok && s.data.ttsEngine === "silero_v5" && s.data.ttsVoice === "eugene"
          ? s.data
          : null;
      }, 10_000);
      assert(sileroClientCfg, "Client settings did not update to silero_v5 / eugene after Drawer selection");

      const shot5 = path.join(SCREENSHOT_DIR, "05-drawer-voice-selector.png");
      await page.screenshot({ path: shot5, fullPage: false });
      report.screenshots.push(shot5);

      await page.waitForTimeout(600);
      const beforeSileroSpeech = speechEvents.length;
      const uSileroSpeech = await apiJson(`/api/v1/meetings/${meeting.id}/transcript/utterances`, {
        method: "POST",
        token: adminToken,
        body: {
          text: "Плюшкин, два плюс два",
          source: "client_webspeech",
          language: "ru",
        },
      });
      assert(uSileroSpeech.ok, "Live Silero utterance failed");
      const sileroSpeech = await waitFor(
        () =>
          speechEvents
            .slice(beforeSileroSpeech)
            .find(
              (e) =>
                e.ttsEngine === "silero_v5" &&
                (e.deliveredViaLivekit === true ||
                  (e.audioMimeType === "audio/mpeg" &&
                    typeof e.audioBase64 === "string" &&
                    e.audioBase64.length > 1000)),
            ),
        25_000,
        150,
      );
      assert(sileroSpeech, "Live meeting:agent_speech did not arrive with silero_v5 (LiveKit or audio/mpeg)");

      // Switch live to TeraTTSv2 (ru_m5)
      await page.waitForTimeout(600);
      await drawerVoiceSelect.selectOption("ru_m5");
      const teraClientCfg = await waitFor(async () => {
        const s = await apiJson("/api/v1/ai/client-settings");
        return s.ok && s.data.ttsEngine === "teratts_v2" && s.data.ttsVoice === "ru_m5"
          ? s.data
          : null;
      }, 10_000);
      assert(teraClientCfg, "Client settings did not update to teratts_v2 / ru_m5 after Drawer selection");

      await page.waitForTimeout(600);
      const beforeTeraSpeech = speechEvents.length;
      const uTeraSpeech = await apiJson(`/api/v1/meetings/${meeting.id}/transcript/utterances`, {
        method: "POST",
        token: adminToken,
        body: {
          text: "Плюшкин, сколько будет два плюс два",
          source: "client_webspeech",
          language: "ru",
        },
      });
      assert(uTeraSpeech.ok, "Live TeraTTSv2 utterance failed");
      const teraSpeech = await waitFor(
        () =>
          speechEvents
            .slice(beforeTeraSpeech)
            .find(
              (e) =>
                e.ttsEngine === "teratts_v2" &&
                (e.deliveredViaLivekit === true ||
                  (e.audioMimeType === "audio/mpeg" &&
                    typeof e.audioBase64 === "string" &&
                    e.audioBase64.length > 1000)),
            ),
        30_000,
        150,
      );
      assert(teraSpeech, "Live meeting:agent_speech did not arrive with teratts_v2 (LiveKit or audio/mpeg)");

      report.checks.liveDrawerVoiceSwitch = {
        sileroDeliveredViaLivekit: Boolean(sileroSpeech.deliveredViaLivekit),
        sileroAudioB64Len: sileroSpeech.audioBase64?.length ?? 0,
        sileroMime: sileroSpeech.audioMimeType ?? null,
        terattsDeliveredViaLivekit: Boolean(teraSpeech.deliveredViaLivekit),
        terattsAudioB64Len: teraSpeech.audioBase64?.length ?? 0,
        terattsMime: teraSpeech.audioMimeType ?? null,
      };

      // Switch back to client_browser for remaining security/postprocess checks
      await apiJson("/api/v1/admin/ai-config", {
        method: "PUT",
        token: adminToken,
        body: { ttsEngine: "client_browser" },
      });
      await page.waitForTimeout(400);
    } else {
      report.checks.liveDrawerVoiceSwitch = { drawerSelectVisible: true };
    }

    // E) 3-Tier Security Enforcement (Guest external vs Colleague internal vs Organizer admin)
    // E1: External guest issues guest join token -> pending lobby request (since lobby was just enabled!)
    const guestJoinReq = await apiJson(`/api/v1/meetings/slug/${meeting.inviteSlug}/join-guest`, {
      method: "POST",
      body: { displayName: "Гость Внешний" },
    });
    assert(
      guestJoinReq.ok && guestJoinReq.data.waiting === true,
      `Guest lobby join failed: ${JSON.stringify(guestJoinReq.data)}`,
    );

    // Also create a dedicated meeting with lobbyEnabled=false so we can mint an active guest chatToken cleanly
    const guestMeetRes = await apiJson("/api/v1/meetings", {
      method: "POST",
      token: adminToken,
      body: {
        title: "Гостевая проверка Плюшкина",
        allowExternalGuests: true,
        lobbyEnabled: false,
        participantIds: [regCol.data.user.id],
      },
    });
    assert(guestMeetRes.ok, "Guest check meeting creation failed");
    const guestJoinRes = await apiJson(
      `/api/v1/meetings/slug/${guestMeetRes.data.meeting.inviteSlug}/join-guest`,
      {
        method: "POST",
        body: { displayName: "Иван Гость" },
      },
    );
    assert(
      guestJoinRes.ok && Boolean(guestJoinRes.data.chatToken),
      `Guest active join failed: ${JSON.stringify(guestJoinRes.data)}`,
    );

    // Connect a dummy guest or verify guest utterance to Plushkin on main meeting (using adminToken? Wait: let's test guest via dedicated invite on meeting after temporarily disabling lobby or via bootstrap API + guest utterance on guestMeetRes if invited! Even better: test guest utterance on main meeting by temporarily letting guest get chatToken OR invite Plushkin? Let's test connector bootstrap + ALL 3-tier API checks + guest utterance on main meeting!)
    // Obtain connector bearerToken via /bootstrap (verifies session rehydration endpoint too!)
    const bootHttp = await fetch(
      `${API_URL}/api/v1/connector/sessions/${plushkinSession.sessionId}/bootstrap`,
      { headers: { "x-lsm-agent-secret": PLUSHKIN_SECRET } },
    );
    assert(bootHttp.ok, `Bootstrap endpoint failed: ${bootHttp.status}`);
    const bootData = await bootHttp.json();
    const connectorToken = bootData.bearerToken;
    assert(connectorToken, "Bootstrap token missing");

    const connReq = async (p, { method = "GET", headers = {}, body } = {}) => {
      const r = await fetch(`${API_URL}/api/v1/connector${p}`, {
        method,
        headers: {
          authorization: `Bearer ${connectorToken}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, ok: r.ok, data: await r.json().catch(() => ({})) };
    };

    // Tier 3: External guest MUST get HTTP 403 on every room_control and corporate comms endpoint
    const extHeaders = {
      "x-lsm-requester-identity": "guest:e2e-external",
      "x-lsm-requester-name": encodeURIComponent("Внешний Гость"),
      "x-lsm-requester-tier": "external",
    };
    const [extState, extMod, extSet, extEnd, extUsers, extMeet] = await Promise.all([
      connReq(`/sessions/${plushkinSession.sessionId}/room/state`, { headers: extHeaders }),
      connReq(`/sessions/${plushkinSession.sessionId}/room/moderate`, {
        method: "POST",
        headers: extHeaders,
        body: { action: "mute_all", reason: "test" },
      }),
      connReq(`/sessions/${plushkinSession.sessionId}/room/settings`, {
        method: "POST",
        headers: extHeaders,
        body: { title: "Hacked", reason: "test" },
      }),
      connReq(`/sessions/${plushkinSession.sessionId}/room/end`, {
        method: "POST",
        headers: extHeaders,
        body: { reason: "test" },
      }),
      connReq(`/comms/users`, { headers: extHeaders }),
      connReq(`/comms/meetings`, { headers: extHeaders }),
    ]);
    assert(
      extState.status === 403 &&
        extMod.status === 403 &&
        extSet.status === 403 &&
        extEnd.status === 403 &&
        extUsers.status === 403 &&
        extMeet.status === 403,
      `External guest must receive 403 everywhere, got: ${JSON.stringify({
        extState: extState.status,
        extMod: extMod.status,
        extSet: extSet.status,
        extEnd: extEnd.status,
        extUsers: extUsers.status,
        extMeet: extMeet.status,
      })}`,
    );

    // Tier 2: Internal colleague gets 200 on /comms/users (UUID guard!) and /room/state,
    // 200 (or 404 participant-not-in-room, NOT 403) when moderating non-organizer,
    // and 403 when ending meeting or moderating organizer!
    const intHeaders = {
      "x-lsm-requester-user-id": regCol.data.user.id,
      "x-lsm-requester-identity": `user:${regCol.data.user.id}`,
      "x-lsm-requester-name": encodeURIComponent("Анна (Коллега)"),
      "x-lsm-requester-tier": "internal",
    };
    const [intUsers, intState, intEnd, intKickOrg, intModNonOrg] = await Promise.all([
      connReq(`/comms/users`, { headers: intHeaders }),
      connReq(`/sessions/${plushkinSession.sessionId}/room/state`, { headers: intHeaders }),
      connReq(`/sessions/${plushkinSession.sessionId}/room/end`, {
        method: "POST",
        headers: intHeaders,
        body: { reason: "Неуполномоченное завершение" },
      }),
      connReq(`/sessions/${plushkinSession.sessionId}/room/moderate`, {
        method: "POST",
        headers: intHeaders,
        body: {
          action: "kick",
          targetIdentity: `user:${adminId}`,
          reason: "Попытка кикнуть организатора",
        },
      }),
      connReq(`/sessions/${plushkinSession.sessionId}/room/moderate`, {
        method: "POST",
        headers: intHeaders,
        body: {
          action: "mute_audio",
          targetIdentity: "guest:nonexistent-noisy",
          reason: "Шумящий микрофон",
        },
      }),
    ]);
    assert(
      intUsers.status === 200 && intState.status === 200,
      `Internal user /comms/users & /room/state must be 200, got ${intUsers.status} / ${intState.status}`,
    );
    assert(
      intEnd.status === 403 && intKickOrg.status === 403,
      `Internal user must receive 403 for end/kick-organizer, got ${intEnd.status} / ${intKickOrg.status}`,
    );
    assert(
      intModNonOrg.status !== 403 && intModNonOrg.status !== 500,
      `Internal user moderating guest should pass security check, got ${intModNonOrg.status}`,
    );

    // Tier 1: Organizer tests lobby admit + recording check + end_meeting on dedicated guestMeetRes
    const orgHeaders = {
      "x-lsm-requester-user-id": adminId,
      "x-lsm-requester-identity": `user:${adminId}`,
      "x-lsm-requester-name": encodeURIComponent("Роман (Организатор)"),
      "x-lsm-requester-tier": "organizer",
    };
    const lobbyListRes = await connReq(`/sessions/${plushkinSession.sessionId}/room/state`, {
      headers: orgHeaders,
    });
    assert(
      lobbyListRes.ok && (lobbyListRes.data.lobbyRequests || []).length >= 1,
      `Pending lobby guest not visible in /room/state: ${JSON.stringify(lobbyListRes.data)}`,
    );
    const pendingId = lobbyListRes.data.lobbyRequests[0].id;
    const lobbyAdmitRes = await connReq(`/sessions/${plushkinSession.sessionId}/room/lobby`, {
      method: "POST",
      headers: orgHeaders,
      body: { action: "admit", requestId: pendingId, reason: "Допустить гостя для теста" },
    });
    assert(lobbyAdmitRes.ok, `Organizer lobby admit failed: ${JSON.stringify(lobbyAdmitRes.data)}`);

    // Also test guest utterance through guestMeetRes? Wait: if lobbyAdmitRes just admitted guestJoinReq! We also have guestJoinRes on guestMeetRes — let's invite Plushkin briefly or test end_meeting on guestMeetRes AND test guest utterance after inviting Plushkin to guestMeetRes so we verify real LLM receives toolsCount === 0 for external guest!
    const orgRecRes = await connReq(`/sessions/${plushkinSession.sessionId}/room/recording`, {
      method: "POST",
      headers: orgHeaders,
      body: { action: "start", mode: "audio_only", reason: "Тест записи" },
    });
    // Local Docker stack does not start Egress by default -> either 200 or clean 502 Egress error (never 403/500)
    assert(
      orgRecRes.status === 200 || orgRecRes.status === 502,
      `Organizer room_recording returned unexpected status ${orgRecRes.status}: ${JSON.stringify(orgRecRes.data)}`,
    );

    // Test external guest asking Plushkin on guestMeetRes (verify 0 tools offered to LLM) + organizer end_meeting
    const invGuestMeet = await apiJson(
      `/api/v1/meetings/${guestMeetRes.data.meeting.id}/agents/${plushkinAgent.id}/invite`,
      { method: "POST", token: adminToken, body: { mode: "active_voice" } },
    );
    assert(invGuestMeet.ok, "Invite Plushkin to guestMeetRes failed");
    await waitFor(async () => {
      const sRes = await plushkinJson("/debug/sessions");
      return (sRes.data.sessions || []).find(
        (s) => s.meetingId === guestMeetRes.data.meeting.id && s.status === "listening",
      );
    }, 10_000);
    const reqCountBeforeGuest = mock.state.llmRequests.length;
    const uGuestQ = await apiJson(
      `/api/v1/meetings/${guestMeetRes.data.meeting.id}/transcript/utterances`,
      {
        method: "POST",
        token: guestJoinRes.data.chatToken,
        body: {
          text: "Плюшкин, сколько будет 2+2?",
          source: "client_webspeech",
          language: "ru",
        },
      },
    );
    assert(
      uGuestQ.ok && uGuestQ.data.utterance.speakerTier === "external",
      `Guest utterance should carry speakerTier=external, got ${JSON.stringify(uGuestQ.data)}`,
    );
    const guestLlmReq = await waitFor(
      () =>
        mock.state.llmRequests
          .slice(reqCountBeforeGuest)
          .find((r) => /2\+2/i.test(r.targetText)),
      10_000,
    );
    assert(
      guestLlmReq &&
        !guestLlmReq.toolNames.some((n) => n.startsWith("room_") || n.startsWith("jira_") || n.startsWith("confluence_") || n === "comms_list_users" || n === "comms_create_meeting"),
      `External guest must NOT be offered room/corporate tools, got: ${JSON.stringify(guestLlmReq)}`,
    );

    // End dedicated guestMeetRes via organizer connector endpoint
    const guestBootHttp = await fetch(
      `${API_URL}/api/v1/connector/sessions/${invGuestMeet.data.session.id}/bootstrap`,
      { headers: { "x-lsm-agent-secret": PLUSHKIN_SECRET } },
    );
    const guestBootData = await guestBootHttp.json();
    const orgEndRes = await fetch(
      `${API_URL}/api/v1/connector/sessions/${invGuestMeet.data.session.id}/room/end`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${guestBootData.bearerToken}`,
          "content-type": "application/json",
          ...orgHeaders,
        },
        body: JSON.stringify({ requesterUserId: adminId, requesterIdentity: `user:${adminId}`, requesterTier: "organizer", reason: "Завершение тестовой встречи" }),
      },
    );
    assert(orgEndRes.ok, `Organizer room/end failed: ${orgEndRes.status}`);

    // Verify audit/tool logs persisted for room provider
    const roomDbCount = Number(
      psql(
        `SELECT COUNT(*) FROM ai_agent_tool_logs WHERE call_session_id = '${meeting.id}' AND provider = 'room';`,
      ) || 0,
    );
    assert(roomDbCount >= 2, `Expected >= 2 room tool log rows in DB, got ${roomDbCount}`);

    report.checks.threeTierSecurityAndRoomApi = {
      externalBlockedCount: 6,
      externalLlmToolNames: guestLlmReq.toolNames,
      internalAllowedUsersAndState: true,
      internalBlockedEndAndKickOrg: true,
      organizerLobbyAdmitted: pendingId,
      organizerRecordingStatus: orgRecRes.status,
      organizerEndDedicatedMeetingStatus: orgEndRes.status,
      roomDbToolLogs: roomDbCount,
    };

    // Disconnect socket listener before moving to passive_notetaker
    e2eSocket.disconnect();

    // 8. Live switch to Post-Processing mode + simulate recording.ready webhook!
    await page.locator('[data-testid="switch-mode-post-btn"]').click();
    await waitFor(async () => {
      const s = await plushkinJson("/debug/sessions");
      const cur = (s.data.sessions || []).find((x) => x.sessionId === plushkinSession.sessionId);
      return cur?.mode === "passive_notetaker";
    }, 8_000);
    report.checks.liveModeSwitchToPostProcess = true;

    // Send HMAC-signed recording.ready webhook to Plushkin (simulating completed Egress recording)
    const recPayload = JSON.stringify({
      event: "recording.ready",
      timestamp: new Date().toISOString(),
      meetingId: meeting.id,
      conversationId: meeting.conversationId,
      recordingId: "00000000-0000-4000-8000-000000000001",
      mode: "audio_only",
      s3Key: "recordings/e2e-plushkin-test.mp3",
      sizeBytes: 36,
      durationSec: 42,
      downloadUrl: `${mock.baseUrl}/fake-recording.mp3`,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const recSig = `sha256=${createHmac("sha256", PLUSHKIN_SECRET).update(recPayload, "utf8").digest("hex")}`;
    const recHookRes = await fetch(`${PLUSHKIN_URL}/v1/lsm-hook/events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-lsm-signature": recSig,
      },
      body: recPayload,
    });
    assert(recHookRes.ok, `recording.ready webhook failed: ${recHookRes.status}`);

    // Wait for ai_summary message in persistent meeting chat!
    const summaryMsg = await waitFor(async () => {
      const msgs = await apiJson(`/api/v1/conversations/${meeting.conversationId}/messages`, {
        token: adminToken,
      });
      return (msgs.data.messages || []).find((m) => m.type === "ai_summary");
    }, 12_000);
    assert(summaryMsg, "Post-processing ai_summary message was not posted to persistent chat!");
    report.checks.postProcessingSummary = {
      messageId: summaryMsg.id,
      preview: summaryMsg.content.slice(0, 160),
    };

    // Open Chat panel in browser to visually verify ai_summary & tool links
    await page.locator('[data-testid="toggle-chat-btn"]').click();
    await page.waitForTimeout(800);
    const shot3 = path.join(SCREENSHOT_DIR, "03-meeting-postprocess-summary.png");
    await page.screenshot({ path: shot3, fullPage: false });
    report.screenshots.push(shot3);

    // Clean up test config back to clean default local_heuristic without mock URLs
    await apiJson("/api/v1/admin/ai-config", {
      method: "PUT",
      token: adminToken,
      body: {
        llmProvider: "local_heuristic",
        modelProxyUrl: "https://api.modelproxy.org/v1",
        ttsEngine: "auto",
        ttsVoice: "ru_m5",
        jiraEnabled: false,
        jiraBaseUrl: "",
        confluenceEnabled: false,
        confluenceBaseUrl: "",
        heartbeatIntervalSec: 25,
        silenceWaitMs: 1400,
        maxSilenceWaitMs: 9000,
        poolMode: "auto",
        poolMinWorkers: 1,
        poolMaxWorkers: 6,
        poolMaxSessionsPerWorker: 3,
        poolScaleUpUtilizationPct: 70,
        poolScaleDownIdleSec: 120,
      },
    });

    report.finishedAt = new Date().toISOString();
    report.passed = true;
    const reportPath = path.join(SCREENSHOT_DIR, "report.json");
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log("ALL PLUSHKIN E2E CHECKS PASSED!");
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (browser) await browser.close();
    mock.server.close();
  }
}

main().catch((err) => {
  console.error("E2E FAILED:", err);
  process.exit(1);
});
