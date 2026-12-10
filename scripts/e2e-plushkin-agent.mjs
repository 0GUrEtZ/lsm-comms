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
import path from "node:path";
import { chromium } from "playwright-core";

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

/**
 * Local mock server simulating Jira Server/DC, Confluence Server/DC, and ModelProxy
 * so every single tool call and LLM routing header is tested over real HTTP!
 */
function startMockIntegrationsServer() {
  const state = {
    modelProxyHeaders: null,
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
      state.modelProxyHeaders = {
        auth: req.headers.authorization || null,
        model: json.model || null,
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "mp-test-1",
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

    // Refresh Admin UI pool view, switch UI dropdown to modelproxy to visually verify clean 2-field setup!
    await page.locator('[data-testid="admin-ai-config-tab"] button:has-text("Обновить")').first().click();
    await page.waitForTimeout(500);
    await page.locator('[data-testid="admin-ai-llm-provider"]').selectOption("modelproxy");
    await page.locator('[data-testid="admin-ai-modelproxy-key"]').waitFor({ timeout: 5_000 });
    await page.locator('[data-testid="admin-ai-llm-provider"]').scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    const shot1 = path.join(SCREENSHOT_DIR, "01-admin-plushkin-config.png");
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

    // Invite Plushkin in ACTIVE mode via UI button!
    await page.locator('[data-testid="invite-plushkin-active-btn"]').click();
    await waitFor(async () => {
      const sessions = await fetch(`${PLUSHKIN_URL}/debug/sessions`).then((r) => r.json());
      return (sessions.sessions || []).find((s) => s.meetingId === meeting.id && s.status === "listening");
    }, 10_000);
    const activeSessions = await fetch(`${PLUSHKIN_URL}/debug/sessions`).then((r) => r.json());
    const plushkinSession = activeSessions.sessions.find((s) => s.meetingId === meeting.id);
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
    const hbTrigger = await fetch(
      `${PLUSHKIN_URL}/debug/sessions/${plushkinSession.sessionId}/heartbeat-now`,
      { method: "POST" },
    );
    assert(hbTrigger.ok, "Heartbeat trigger failed");

    const hbCard = await waitFor(
      () => page.locator('[data-testid="plushkin-heartbeat-card"]').isVisible().catch(() => false),
      10_000,
    );
    assert(hbCard, "Heartbeat card did not appear in Plushkin Drawer UI");
    await page.waitForTimeout(400);
    const shot2 = path.join(SCREENSHOT_DIR, "02-meeting-plushkin-drawer-active.png");
    await page.screenshot({ path: shot2, fullPage: false });
    report.screenshots.push(shot2);
    report.checks.heartbeatAndBargeIn = true;

    // 8. Live switch to Post-Processing mode + simulate recording.ready webhook!
    await page.locator('[data-testid="switch-mode-post-btn"]').click();
    await waitFor(async () => {
      const s = await fetch(`${PLUSHKIN_URL}/debug/sessions`).then((r) => r.json());
      const cur = (s.sessions || []).find((x) => x.sessionId === plushkinSession.sessionId);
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
