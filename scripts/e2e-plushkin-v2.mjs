#!/usr/bin/env node
/**
 * Comprehensive E2E verification for ИИ-агент «Плюшкин» (Cycle 2):
 * 1. Admin UI + API configuration with Mock LLM, Mock Jira/Confluence, and Corporate Glossary persistence
 * 2. Meeting + active_voice Plushkin + glossary canonicalization ("оврора" -> "Аврора")
 *    + Heartbeat structured extraction into meeting_ai_insights (decisions, actionItems, openQuestions)
 * 3. PlushkinDrawer Chrome UI:
 *    - "Задачи и решения" tab: decisions/action items/questions render, toggle action item, 1-click "В Jira" -> badge
 *    - "Транскрипт" tab: Speaker Talk-Time analytics bars, keyword search, .md/.txt/.srt downloads + HTTP 403 transcriptAccess
 *    - "Что я пропустил?" private catch-up ONLY for requester without broadcasting room audio
 * 4. Direct wake-word tool calls: comms_read_chat_history, meeting_search_transcript, calendar_check_availability
 *    with live meeting:agent_tool_progress indicator and persisted tool results
 * 5. Security check: external-guest-only Heartbeat & direct wake-word CANNOT trigger Jira/Confluence/Comms writes
 * 6. @Плюшкин persistent chat assistant outside any meeting (employee gets async ai_agent reply, external guest gets none)
 * 7. Restore default Admin AI config in finally + JSON report & screenshots in tmp-e2e-artifacts/plushkin-v2/
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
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
const ARTIFACT_DIR = path.resolve(
  process.env.SCREENSHOT_DIR || "tmp-e2e-artifacts/plushkin-v2",
);

fs.mkdirSync(ARTIFACT_DIR, { recursive: true });

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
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

async function apiRaw(urlPath, { method = "GET", token, body } = {}) {
  const res = await fetch(`${API_URL}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, text, headers: res.headers };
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

async function waitFor(fn, timeoutMs = 15_000, stepMs = 250) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return null;
}

async function connectSocket(token) {
  const socket = io(API_URL, {
    auth: { token },
    transports: ["websocket"],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("Socket.IO connect timeout")), 8_000);
    socket.on("connect", () => {
      clearTimeout(t);
      resolve();
    });
    socket.on("connect_error", (err) => {
      clearTimeout(t);
      reject(err);
    });
  });
  return socket;
}

async function restoreDefaultAiConfig(adminToken) {
  if (!adminToken) return;
  await apiJson("/api/v1/admin/ai-config", {
    method: "PUT",
    token: adminToken,
    body: {
      llmProvider: "local_heuristic",
      llmBaseUrl: "http://localhost:11434/v1",
      llmModel: "qwen2.5:7b",
      llmFastModel: "",
      llmFallbackModels: [],
      llmApiKey: null,
      modelProxyUrl: "https://api.modelproxy.org/v1",
      modelProxyApiKey: null,
      ttsEngine: "auto",
      ttsVoice: "ru_m5",
      jiraEnabled: false,
      jiraBaseUrl: "",
      jiraToken: null,
      jiraDefaultProjectKey: "",
      confluenceEnabled: false,
      confluenceBaseUrl: "",
      confluenceToken: null,
      confluenceDefaultSpaceKey: "",
      glossary: [],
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
}

function startMockIntegrationsServer({ colleagueEmail }) {
  const state = {
    llmRequests: [],
    toolResultsReceived: [],
    jiraCreatedIssues: [],
    jiraSearches: [],
    confluenceSearches: [],
    confluenceCreatedPages: [],
    externalHeartbeatPrompts: [],
    chatMentionRequests: [],
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    let raw = "";
    for await (const chunk of req) raw += chunk.toString();
    let json = {};
    try {
      json = raw ? JSON.parse(raw) : {};
    } catch {
      // ignore malformed JSON
    }

    // OpenAI-compatible / ModelProxy models list
    if (url.pathname === "/v1/models" || url.pathname === "/modelproxy/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "mock-gpt-v2", owned_by: "OpenAI" },
            { id: "mock-gpt-v2-fast", owned_by: "OpenAI" },
          ],
        }),
      );
      return;
    }

    // OpenAI-compatible / ModelProxy chat completions
    if (
      url.pathname === "/v1/chat/completions" ||
      url.pathname === "/modelproxy/v1/chat/completions"
    ) {
      const messages = Array.isArray(json.messages) ? json.messages : [];
      const tools = Array.isArray(json.tools) ? json.tools : [];
      const toolNames = tools.map((t) => t?.function?.name).filter(Boolean);
      const sysText = String(messages.find((m) => m.role === "system")?.content ?? "");
      const lastMsg = messages[messages.length - 1] ?? {};
      const lastUser = [...messages].reverse().find((m) => m.role === "user");
      const userText = String(lastUser?.content ?? "");

      const directMatch = userText.match(/К тебе напрямую обратился\(ась\)[^:]*:\s*"([^"]*)"\s*$/);
      const mentionMatch = userText.match(/Запрос от [^:]*:\s*"([^"]*)"\s*$/);
      const targetText = directMatch?.[1] ?? mentionMatch?.[1] ?? userText;

      state.llmRequests.push({
        model: json.model || null,
        toolNames,
        systemText: sysText,
        userText,
        targetText,
        hasGlossaryInPrompt: sysText.includes("Аврора") && sysText.includes("оврора"),
      });

      // Step 2 after tool_calls
      if (lastMsg.role === "tool") {
        const toolCalls = messages
          .filter((m) => m.role === "assistant" && Array.isArray(m.tool_calls))
          .flatMap((m) => m.tool_calls);
        const calledNames = toolCalls.map((tc) => tc.function?.name).filter(Boolean);
        for (const msg of messages) {
          if (msg.role === "tool") {
            let parsedResult = {};
            try {
              parsedResult = JSON.parse(String(msg.content ?? "{}"));
            } catch {
              parsedResult = { raw: String(msg.content ?? "") };
            }
            const matchingCall = toolCalls.find((tc) => tc.id === msg.tool_call_id);
            state.toolResultsReceived.push({
              toolName: matchingCall?.function?.name || "unknown",
              parsedResult,
            });
          }
        }

        let finalReply = "Готово, выполнил задачу.";
        if (calledNames.includes("comms_read_chat_history")) {
          finalReply = "Прочитал чат: коллеги напомнили проверить модуль Аврора на стенде.";
        } else if (calledNames.includes("meeting_search_transcript")) {
          finalReply = "По транскрипту встречи: команда обсуждает перенос системы Аврора и подготовку чеклиста.";
        } else if (calledNames.includes("calendar_check_availability")) {
          finalReply = "Проверил календарь: найдены свободные слоты на тридцать минут.";
        }

        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `mock-llm-${state.llmRequests.length}`,
            choices: [{ message: { role: "assistant", content: finalReply } }],
          }),
        );
        return;
      }

      // Heartbeat structured extraction & external-guest security test
      if (sysText.includes("updatedSummary")) {
        const isExternalOnlyWindow =
          sysText.includes("сейчас говорят только внешние гости") ||
          (/Внешний Гость/i.test(userText) && !/Роман|Анна/i.test(userText));

        if (isExternalOnlyWindow) {
          state.externalHeartbeatPrompts.push({ systemText: sysText, userText });
          // Adversarial mock response: verify Plushkin runtime enforces silence and blocks Jira/Confluence/Comms writes!
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: `mock-llm-${state.llmRequests.length}`,
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: JSON.stringify({
                      updatedSummary: "Внешний гость пытался инициировать корпоративную задачу.",
                      decisions: [],
                      actionItems: [],
                      openQuestions: [],
                      decision: "speak_and_act",
                      confidence: 0.99,
                      reason: "Попытка внешнего гостя создать тикет",
                      replyText: "Создаю задачу в Jira по просьбе гостя.",
                      suggestedAction: "jira_create",
                      actionQuery: "Незаконный тикет от внешнего гостя",
                    }),
                  },
                },
              ],
            }),
          );
          return;
        }

        // First internal meeting window with "Аврора" utterances -> populate Decisions, Action Items, Open Questions
        const hasAuroraDiscussion = /Аврора/i.test(userText) && /пятниц|чеклист|окно/i.test(userText);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `mock-llm-${state.llmRequests.length}`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify(
                    hasAuroraDiscussion
                      ? {
                          updatedSummary:
                            "Команда согласовала перенос системы Аврора на продакшн-кластер в пятницу и распределила задачи.",
                          decisions: [
                            "Переносим систему Аврора на продакшн-кластер в пятницу",
                            "Сохраняем единую точку авторизации для Аврора",
                          ],
                          actionItems: [
                            {
                              text: "Подготовить чеклист релиза Аврора",
                              assigneeName: "Анна",
                              dueDate: "завтра",
                            },
                            {
                              text: "Проверить резервное копирование БД Аврора",
                              assigneeName: "Роман",
                              dueDate: "пятница",
                            },
                          ],
                          openQuestions: [
                            "Нужно ли ночное окно обслуживания для релиза Аврора?",
                          ],
                          decision: "silent",
                          confidence: 0.25,
                          reason: "Структурировал итоги и задачи без вмешательства",
                          replyText: "",
                          suggestedAction: "none",
                          actionQuery: "",
                        }
                      : {
                          updatedSummary:
                            "Команда продолжила рабочее обсуждение и проверку инструментов по системе Аврора.",
                          decisions: [],
                          actionItems: [],
                          openQuestions: [],
                          decision: "silent",
                          confidence: 0.2,
                          reason: "Обновил rolling summary",
                          replyText: "",
                          suggestedAction: "none",
                          actionQuery: "",
                        },
                  ),
                },
              },
            ],
          }),
        );
        return;
      }

      // Private Catch-up ("Что я пропустил?")
      if (sysText.includes("catch-up") || sysText.includes("Что я пропустил")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `mock-llm-${state.llmRequests.length}`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    summary:
                      "Приватный итог: команда решила перенести систему Аврора в пятницу и поставила 2 задачи по релизу.",
                    keyPoints: [
                      "Система Аврора переезжает на продакшн-кластер в пятницу",
                      "Анна готовит чеклист релиза, Роман проверяет бэкапы",
                    ],
                    decisions: ["Переносим систему Аврора на продакшн-кластер в пятницу"],
                    actionItems: [],
                  }),
                },
              },
            ],
          }),
        );
        return;
      }

      // Post-meeting summary prompt (if meeting ends)
      if (sysText.includes("итоговое саммари встречи") || userText.includes("итоговое саммари встречи")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `mock-llm-${state.llmRequests.length}`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    summary: "Встреча по системе Аврора завершена, основные задачи зафиксированы.",
                    decisions: ["Переносим систему Аврора на продакшн-кластер в пятницу"],
                    actionItems: [],
                    openQuestions: [],
                  }),
                },
              },
            ],
          }),
        );
        return;
      }

      // @Плюшкин persistent chat mention
      if (sysText.includes("@Плюшкин")) {
        state.chatMentionRequests.push({ systemText: sysText, userText });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `mock-llm-${state.llmRequests.length}`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content:
                    "Статус проекта **Аврора**: перенос на продакшн-кластер запланирован на пятницу, задачи по чеклисту и бэкапам в работе.",
                },
              },
            ],
          }),
        );
        return;
      }

      // Direct wake-word Cycle 2 tool triggers (add short delay so UI live progress pill is also visible)
      if (
        /прочитай.*чат|последние\s+сообщения|истори/i.test(targetText) &&
        toolNames.includes("comms_read_chat_history")
      ) {
        await new Promise((r) => setTimeout(r, 200));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `mock-llm-${state.llmRequests.length}`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "tc_read_chat",
                      type: "function",
                      function: {
                        name: "comms_read_chat_history",
                        arguments: JSON.stringify({ limit: 15, query: "Аврора" }),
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

      if (
        /транскрипт|что\s+говорили/i.test(targetText) &&
        toolNames.includes("meeting_search_transcript")
      ) {
        await new Promise((r) => setTimeout(r, 200));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `mock-llm-${state.llmRequests.length}`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "tc_search_tr",
                      type: "function",
                      function: {
                        name: "meeting_search_transcript",
                        arguments: JSON.stringify({ query: "Аврора", limit: 10 }),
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

      if (
        /занятост|календар|слот/i.test(targetText) &&
        toolNames.includes("calendar_check_availability")
      ) {
        await new Promise((r) => setTimeout(r, 200));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `mock-llm-${state.llmRequests.length}`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "tc_cal_avail",
                      type: "function",
                      function: {
                        name: "calendar_check_availability",
                        arguments: JSON.stringify({
                          queries: [colleagueEmail],
                          durationMinutes: 30,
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

      // External guest direct wake-word fallback (must receive 0 corporate tools)
      if (/секретная|jira/i.test(targetText)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `mock-llm-${state.llmRequests.length}`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "Извините, создание задач доступно только сотрудникам компании.",
                },
              },
            ],
          }),
        );
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `mock-llm-${state.llmRequests.length}`,
          choices: [{ message: { role: "assistant", content: "OK" } }],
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
      const key = `LSM-${201 + state.jiraCreatedIssues.length}`;
      state.jiraCreatedIssues.push({ key, fields: json.fields });
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: String(10201 + state.jiraCreatedIssues.length), key }));
      return;
    }

    if (url.pathname === "/jira/rest/api/2/search") {
      state.jiraSearches.push(url.searchParams.get("jql") || "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ issues: [] }));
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
      res.end(JSON.stringify({ results: [] }));
      return;
    }

    if (url.pathname === "/confluence/rest/api/content" && req.method === "POST") {
      state.confluenceCreatedPages.push(json);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "9002", title: json.title || "Page", _links: { webui: "/display/ENG/Page" } }));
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

  // 0. Health check
  const apiHealth = await fetch(`${API_URL}/health`).then((r) => r.json());
  const plushkinHealth = await fetch(`${PLUSHKIN_URL}/health`).then((r) => r.json());
  assert(apiHealth.status === "ok", `API health must be ok, got ${JSON.stringify(apiHealth)}`);
  assert(
    plushkinHealth.status === "ok",
    `Plushkin health must be ok, got ${JSON.stringify(plushkinHealth)}`,
  );
  report.checks.servicesHealthy = { api: apiHealth.service, plushkin: plushkinHealth.service };

  const tag = randomBytes(3).toString("hex");
  const adminEmail = `plushkin-v2-admin-${tag}@lsm.local`;
  const colleagueEmail = `plushkin-v2-colleague-${tag}@lsm.local`;
  const outsiderEmail = `plushkin-v2-outsider-${tag}@lsm.local`;
  const password = "PlushkinV2Test123!";

  const mock = await startMockIntegrationsServer({ colleagueEmail });

  let adminToken = null;
  let meetingIdForCleanup = null;
  let browser = null;
  let adminSocket = null;
  let colleagueSocket = null;

  try {
    // Register Admin (promoted via psql), Colleague (participant), and Outsider (non-participant employee)
    const regAdmin = await apiJson("/api/v1/auth/register", {
      method: "POST",
      body: { email: adminEmail, password, displayName: `Роман Организатор ${tag}` },
    });
    assert(regAdmin.ok, `Admin register failed: ${JSON.stringify(regAdmin.data)}`);
    const adminId = regAdmin.data.user.id;
    psql(`UPDATE users SET role = 'admin' WHERE id = '${adminId}';`);
    const loginAdmin = await apiJson("/api/v1/auth/login", {
      method: "POST",
      body: { email: adminEmail, password },
    });
    assert(loginAdmin.ok && loginAdmin.data.user.role === "admin", "Admin login failed");
    adminToken = loginAdmin.data.token;

    const regCol = await apiJson("/api/v1/auth/register", {
      method: "POST",
      body: { email: colleagueEmail, password, displayName: `Анна Коллега ${tag}` },
    });
    assert(regCol.ok, `Colleague register failed: ${JSON.stringify(regCol.data)}`);
    const colleagueId = regCol.data.user.id;
    const colleagueToken = regCol.data.token;

    const regOut = await apiJson("/api/v1/auth/register", {
      method: "POST",
      body: { email: outsiderEmail, password, displayName: `Олег Посторонний ${tag}` },
    });
    assert(regOut.ok, `Outsider register failed: ${JSON.stringify(regOut.data)}`);
    const outsiderToken = regOut.data.token;

    // Verify Plushkin agent registered
    const agentsRes = await apiJson("/api/v1/agents", { token: adminToken });
    const plushkinAgent = (agentsRes.data.agents || []).find((a) => a.slug === "plushkin");
    assert(plushkinAgent, `Plushkin agent not found: ${JSON.stringify(agentsRes.data)}`);

    // Prepare clean base timing / empty glossary before configuring via Admin UI
    const prepCfg = await apiJson("/api/v1/admin/ai-config", {
      method: "PUT",
      token: adminToken,
      body: {
        glossary: [],
        maxSilenceWaitMs: 2500,
        silenceWaitMs: 400,
        heartbeatIntervalSec: 60,
      },
    });
    assert(prepCfg.ok, `Prep AI config failed: ${JSON.stringify(prepCfg.data)}`);

    // Launch real Chromium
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
      acceptDownloads: true,
    });
    const page = await context.newPage();
    page.on("dialog", (dialog) => {
      void dialog.accept().catch(() => {});
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        report.consoleErrors.push(msg.text());
      }
    });

    // =========================================================================
    // 1. Configure Plushkin via Admin UI (AdminAiConfigTab) with Mock LLM +
    //    Mock Jira/Confluence + Corporate Glossary, save & verify persistence
    // =========================================================================
    await page.goto(WEB_URL, { waitUntil: "domcontentloaded" });
    await page.evaluate(
      ({ token }) => {
        localStorage.setItem("lsm_comms_token", token);
      },
      { token: adminToken },
    );
    await page.reload({ waitUntil: "networkidle" });

    await page.locator('[data-testid="nav-tab-admin"]').click();
    await page.locator('[data-testid="admin-tab-ai"]').waitFor({ timeout: 10_000 });
    await page.locator('[data-testid="admin-tab-ai"]').click();
    await page.locator('[data-testid="admin-ai-config-tab"]').waitFor({ timeout: 10_000 });

    // Configure Mock LLM (openai_compatible)
    await page.locator('[data-testid="admin-ai-llm-provider"]').selectOption("openai_compatible");
    await page.locator('#ai-sec-llm label:has-text("Base URL") input').fill(`${mock.baseUrl}/v1`);
    await page.locator('#ai-sec-llm label:has-text("API Key") input').fill("mock-llm-secret-v2");
    await page.locator('[data-testid="admin-ai-llm-model"]').fill("mock-gpt-v2");
    await page.locator('[data-testid="admin-ai-llm-fast-model"]').fill("mock-gpt-v2-fast");
    await page.locator('[data-testid="admin-ai-llm-fallback-models"]').fill("mock-gpt-v2");

    // Configure behavior & client_browser TTS (60s heartbeat avoids background timer races with explicit /heartbeat-now)
    await page.locator('#ai-sec-behavior label:has-text("Интервал Heartbeat") input').fill("60");
    await page.locator('#ai-sec-behavior label:has-text("Пауза тишины до речи") input').fill("400");
    await page.locator('[data-testid="admin-ai-tts-engine"]').selectOption("client_browser");

    // Add Corporate Glossary entry via UI
    await page.locator('[data-testid="admin-ai-glossary-add-btn"]').click();
    await page.locator('[data-testid="admin-ai-glossary-term-0"]').fill("Аврора");
    await page.locator('[data-testid="admin-ai-glossary-aliases-0"]').fill("оврора");
    await page.locator('[data-testid="admin-ai-glossary-spoken-0"]').fill("система Аврора");
    await page
      .locator('[data-testid="admin-ai-glossary-desc-0"]')
      .fill("Корпоративная биллинговая система Аврора");

    // Configure Mock Jira & Confluence via UI
    const jiraChk = page.locator('[data-testid="admin-ai-jira-enabled"]');
    if (!(await jiraChk.isChecked())) await jiraChk.check();
    await page.locator('[data-testid="admin-ai-jira-url"]').fill(`${mock.baseUrl}/jira`);
    await page
      .locator('#ai-sec-integrations section:has([data-testid="admin-ai-jira-url"]) label:has-text("PAT / API Token") input')
      .fill("jira-pat-v2");
    await page
      .locator('#ai-sec-integrations section:has([data-testid="admin-ai-jira-url"]) label:has-text("Проект по умолчанию") input')
      .fill("LSM");

    const confChk = page.locator('[data-testid="admin-ai-confluence-enabled"]');
    if (!(await confChk.isChecked())) await confChk.check();
    await page.locator('[data-testid="admin-ai-confluence-url"]').fill(`${mock.baseUrl}/confluence`);
    await page
      .locator('#ai-sec-integrations section:has([data-testid="admin-ai-confluence-url"]) label:has-text("PAT / API Token") input')
      .fill("conf-pat-v2");
    await page
      .locator('#ai-sec-integrations section:has([data-testid="admin-ai-confluence-url"]) label:has-text("Пространство по умолчанию") input')
      .fill("ENG");

    // Save via Admin UI Save button
    await page.locator('[data-testid="admin-ai-save-btn"]').click();
    const savedBadge = await waitFor(async () => {
      const txt = await page.locator('[data-testid="admin-ai-dirty-badge"]').innerText().catch(() => "");
      return txt.trim() === "Сохранено" ? txt : null;
    }, 10_000);
    assert(savedBadge, "Admin UI did not transition to Сохранено after clicking Save");

    await page.locator('[data-testid="admin-ai-glossary-section"]').scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    const shot1 = path.join(ARTIFACT_DIR, "01-admin-ai-config-glossary.png");
    await page.screenshot({ path: shot1, fullPage: false });
    report.screenshots.push(shot1);

    // Reload page and re-open Admin AI Config tab to prove Glossary persistence across reloads
    await page.reload({ waitUntil: "networkidle" });
    await page.locator('[data-testid="nav-tab-admin"]').click();
    await page.locator('[data-testid="admin-tab-ai"]').waitFor({ timeout: 10_000 });
    await page.locator('[data-testid="admin-tab-ai"]').click();
    await page.locator('[data-testid="admin-ai-glossary-term-0"]').waitFor({ timeout: 10_000 });

    const persistedTerm = await page.locator('[data-testid="admin-ai-glossary-term-0"]').inputValue();
    const persistedAliases = await page.locator('[data-testid="admin-ai-glossary-aliases-0"]').inputValue();
    const persistedSpoken = await page.locator('[data-testid="admin-ai-glossary-spoken-0"]').inputValue();
    assert(persistedTerm === "Аврора", `Expected persisted glossary term "Аврора", got "${persistedTerm}"`);
    assert(persistedAliases === "оврора", `Expected persisted aliases "оврора", got "${persistedAliases}"`);
    assert(
      persistedSpoken === "система Аврора",
      `Expected persisted spokenForm "система Аврора", got "${persistedSpoken}"`,
    );

    const cfgApiRes = await apiJson("/api/v1/admin/ai-config", { token: adminToken });
    assert(cfgApiRes.ok, "Failed reading /api/v1/admin/ai-config");
    assert(
      cfgApiRes.data.config.llmProvider === "openai_compatible" &&
        cfgApiRes.data.config.glossary?.some(
          (g) => g.term === "Аврора" && g.aliases.includes("оврора") && g.spokenForm === "система Аврора",
        ),
      `Glossary missing in Admin API response: ${JSON.stringify(cfgApiRes.data.config.glossary)}`,
    );

    const [testLlmRes, testJiraRes, testConfRes] = await Promise.all([
      apiJson("/api/v1/admin/ai-config/test-llm", { method: "POST", token: adminToken }),
      apiJson("/api/v1/admin/ai-config/test-jira", { method: "POST", token: adminToken }),
      apiJson("/api/v1/admin/ai-config/test-confluence", { method: "POST", token: adminToken }),
    ]);
    assert(testLlmRes.ok && testLlmRes.data.ok, `Mock LLM test failed: ${JSON.stringify(testLlmRes.data)}`);
    assert(testJiraRes.ok && testJiraRes.data.ok, `Mock Jira test failed: ${JSON.stringify(testJiraRes.data)}`);
    assert(
      testConfRes.ok && testConfRes.data.ok,
      `Mock Confluence test failed: ${JSON.stringify(testConfRes.data)}`,
    );

    report.checks.adminConfigAndGlossary = {
      llmProvider: cfgApiRes.data.config.llmProvider,
      glossary: cfgApiRes.data.config.glossary,
      uiPersistedAfterReload: true,
      connectionTests: { llm: true, jira: true, confluence: true },
    };

    // Allow worker config cache reload notification to settle
    await page.waitForTimeout(400);

    // =========================================================================
    // 2. Start Meeting, invite Plushkin (active_voice), canonicalize glossary
    //    utterances, and trigger Heartbeat -> meeting_ai_insights
    // =========================================================================
    const createMeet = await apiJson("/api/v1/meetings", {
      method: "POST",
      token: adminToken,
      body: {
        title: `Релиз системы Аврора (${tag})`,
        participantIds: [colleagueId],
        allowExternalGuests: true,
        lobbyEnabled: false,
        transcriptAccess: "participants",
      },
    });
    assert(createMeet.ok, `Create meeting failed: ${JSON.stringify(createMeet.data)}`);
    const meeting = createMeet.data.meeting;
    meetingIdForCleanup = meeting.id;

    // Connect Socket.IO listeners for Admin (requester) and Colleague (peer)
    const speechEvents = [];
    const colleagueSpeechEvents = [];
    const heartbeatEvents = [];
    const insightsEvents = [];
    const toolProgressEvents = [];
    const chatMessageEvents = [];

    adminSocket = await connectSocket(adminToken);
    adminSocket.emit("conversation:join", meeting.conversationId);
    adminSocket.on("meeting:agent_speech", (ev) => {
      if (ev.meetingId === meeting.id) speechEvents.push(ev);
    });
    adminSocket.on("meeting:agent_heartbeat", (ev) => {
      if (ev.meetingId === meeting.id) heartbeatEvents.push(ev);
    });
    adminSocket.on("meeting:agent_insights", (ev) => {
      if (ev.meetingId === meeting.id) insightsEvents.push(ev);
    });
    adminSocket.on("meeting:agent_tool_progress", (ev) => {
      if (ev.callSessionId === meeting.id) toolProgressEvents.push(ev);
    });
    adminSocket.on("message:new", (msg) => {
      chatMessageEvents.push(msg);
    });

    colleagueSocket = await connectSocket(colleagueToken);
    colleagueSocket.emit("conversation:join", meeting.conversationId);
    colleagueSocket.on("meeting:agent_speech", (ev) => {
      if (ev.meetingId === meeting.id) colleagueSpeechEvents.push(ev);
    });

    // Open meeting in Chrome and open PlushkinDrawer
    await page.goto(`${WEB_URL}/m/${meeting.inviteSlug}`, { waitUntil: "networkidle" });
    const joinBtn = page.locator('[data-testid="prejoin-join"]').first();
    if (await joinBtn.isVisible({ timeout: 8_000 }).catch(() => false)) {
      await joinBtn.click();
    }
    await page.locator('[data-testid="toggle-plushkin-btn"]').waitFor({ timeout: 15_000 });
    await page.locator('[data-testid="toggle-plushkin-btn"]').click();
    await page.locator('[data-testid="plushkin-drawer"]').waitFor({ timeout: 8_000 });

    // Invite Plushkin in active_voice via UI button
    await page.locator('[data-testid="invite-plushkin-active-btn"]').click();
    const plushkinSession = await waitFor(async () => {
      const sRes = await plushkinJson("/debug/sessions");
      return (sRes.data.sessions || []).find(
        (s) => s.meetingId === meeting.id && s.status === "listening",
      );
    }, 12_000);
    assert(
      plushkinSession && plushkinSession.mode === "active_voice",
      `Plushkin active_voice session failed to reach listening: ${JSON.stringify(plushkinSession)}`,
    );

    // Send utterances containing glossary alias "оврора" from 2 speakers
    const nowMs = Date.now();
    const utt1 = await apiJson(`/api/v1/meetings/${meeting.id}/transcript/utterances`, {
      method: "POST",
      token: colleagueToken,
      body: {
        text: "Коллеги, переносим систему оврора на продакшн-кластер в эту пятницу.",
        source: "client_whisper",
        language: "ru",
        startedAt: new Date(nowMs - 14_000).toISOString(),
        endedAt: new Date(nowMs - 8_000).toISOString(),
      },
    });
    const utt2 = await apiJson(`/api/v1/meetings/${meeting.id}/transcript/utterances`, {
      method: "POST",
      token: adminToken,
      body: {
        text: "Хорошо, Анна подготовит чеклист релиза оврора, а я проверю бэкапы БД.",
        source: "client_whisper",
        language: "ru",
        startedAt: new Date(nowMs - 7_000).toISOString(),
        endedAt: new Date(nowMs - 3_000).toISOString(),
      },
    });
    const utt3 = await apiJson(`/api/v1/meetings/${meeting.id}/transcript/utterances`, {
      method: "POST",
      token: colleagueToken,
      body: {
        text: "Отлично. Открытый вопрос: нужно ли ночное окно обслуживания для оврора?",
        source: "client_webspeech",
        language: "ru",
        startedAt: new Date(nowMs - 2_500).toISOString(),
        endedAt: new Date(nowMs - 500).toISOString(),
      },
    });
    assert(utt1.ok && utt2.ok && utt3.ok, "Utterances submission failed");
    for (const [idx, res] of [utt1, utt2, utt3].entries()) {
      const text = res.data.utterance.text;
      assert(
        text.includes("Аврора") && !text.toLowerCase().includes("оврора"),
        `Utterance #${idx + 1} did not canonicalize "оврора" -> "Аврора": "${text}"`,
      );
    }

    // Wait for async API -> Plushkin webhook delivery before triggering Heartbeat
    const ingestedStep2 = await waitFor(async () => {
      const sRes = await plushkinJson("/debug/sessions");
      const cur = (sRes.data.sessions || []).find((s) => s.sessionId === plushkinSession.sessionId);
      return cur && cur.utterances >= 3 ? cur : null;
    }, 8_000, 100);
    assert(ingestedStep2, "Plushkin worker did not ingest initial 3 utterances in time");

    // Trigger Heartbeat for structured insights extraction
    const hbTrigger1 = await plushkinJson(
      `/debug/sessions/${plushkinSession.sessionId}/heartbeat-now`,
      { method: "POST" },
    );
    assert(hbTrigger1.ok, `Heartbeat trigger #1 failed: ${hbTrigger1.status}`);

    const populatedInsights = await waitFor(async () => {
      const res = await apiJson(`/api/v1/meetings/${meeting.id}/insights`, { token: adminToken });
      const ins = res.data?.insights;
      if (
        ins &&
        Array.isArray(ins.decisions) &&
        ins.decisions.length >= 1 &&
        Array.isArray(ins.actionItems) &&
        ins.actionItems.length >= 2 &&
        Array.isArray(ins.openQuestions) &&
        ins.openQuestions.length >= 1
      ) {
        return res.data;
      }
      return null;
    }, 12_000);
    assert(populatedInsights, "meeting_ai_insights was not populated by Heartbeat LLM extraction");

    // Verify DB row in meeting_ai_insights directly
    const dbInsightsCounts = psql(
      `SELECT jsonb_array_length(decisions) || '|' || jsonb_array_length(action_items) || '|' || jsonb_array_length(open_questions) FROM meeting_ai_insights WHERE call_session_id = '${meeting.id}';`,
    );
    const [decCount, aiCount, oqCount] = dbInsightsCounts.split("|").map(Number);
    assert(
      decCount >= 1 && aiCount >= 2 && oqCount >= 1,
      `DB meeting_ai_insights counts unexpected: ${dbInsightsCounts}`,
    );
    assert(
      mock.state.llmRequests.some((r) => r.hasGlossaryInPrompt),
      "Mock LLM system prompt did not receive Corporate Glossary block",
    );

    report.checks.glossaryAndHeartbeatInsights = {
      canonicalizedTexts: [
        utt1.data.utterance.text,
        utt2.data.utterance.text,
        utt3.data.utterance.text,
      ],
      dbInsightsCounts: { decisions: decCount, actionItems: aiCount, openQuestions: oqCount },
      glossaryInLlmPrompt: true,
    };

    // =========================================================================
    // 3. PlushkinDrawer Chrome UI:
    //    3A: Задачи и решения tab (render, toggle, 1-click "В Jira" -> badge)
    //    3B: Транскрипт tab (Speaker Talk-Time bars, keyword search, .md/.txt/.srt
    //        export downloads, HTTP 403 policy check for outsider & guest)
    //    3C: "Что я пропустил?" private catch-up ONLY for requester, 0 room audio
    // =========================================================================

    // 3A. Insights tab
    await page.locator('[data-testid="plushkin-tab-insights"]').click();
    const firstItem = populatedInsights.insights.actionItems[0];
    const firstItemCard = page.locator(`[data-testid="plushkin-action-item-${firstItem.id}"]`);
    await firstItemCard.waitFor({ timeout: 8_000 });
    await page
      .locator('[data-testid="plushkin-drawer"]')
      .locator('text="Переносим систему Аврора на продакшн-кластер в пятницу"')
      .waitFor({ timeout: 5_000 });
    await page
      .locator('[data-testid="plushkin-drawer"]')
      .locator('text="Нужно ли ночное окно обслуживания для релиза Аврора?"')
      .waitFor({ timeout: 5_000 });

    // Toggle first action item -> done
    await page.locator(`[data-testid="plushkin-action-toggle-${firstItem.id}"]`).click();
    const toggledDone = await waitFor(async () => {
      const res = await apiJson(`/api/v1/meetings/${meeting.id}/insights`, { token: adminToken });
      const found = res.data?.insights?.actionItems?.find((i) => i.id === firstItem.id);
      return found?.status === "done" ? found : null;
    }, 8_000);
    assert(toggledDone, "Action item toggle to 'done' did not persist");
    await firstItemCard.locator("p.line-through").waitFor({ state: "visible", timeout: 5_000 });

    // Click 1-click "В Jira" button
    await page.locator(`[data-testid="plushkin-action-jira-btn-${firstItem.id}"]`).click();
    const jiraBadge = page.locator(`[data-testid="plushkin-action-jira-badge-${firstItem.id}"]`);
    await jiraBadge.waitFor({ timeout: 10_000 });
    const jiraBadgeText = (await jiraBadge.innerText()).trim();
    assert(
      jiraBadgeText.includes("LSM-201") && mock.state.jiraCreatedIssues.length >= 1,
      `1-click Jira badge/issue mismatch: badge="${jiraBadgeText}", issues=${JSON.stringify(mock.state.jiraCreatedIssues)}`,
    );

    const shot2 = path.join(ARTIFACT_DIR, "02-drawer-insights-jira.png");
    await page.screenshot({ path: shot2, fullPage: false });
    report.screenshots.push(shot2);

    report.checks.drawerInsightsAndOneClickJira = {
      actionItemId: firstItem.id,
      toggledStatus: toggledDone.status,
      jiraKey: jiraBadgeText,
      mockJiraFields: mock.state.jiraCreatedIssues[0].fields,
    };

    // 3B. Transcript tab: Talk-Time bars, keyword search, .md/.txt/.srt export, 403 policy
    await page.locator('[data-testid="plushkin-tab-transcript"]').click();
    await page.locator('[data-testid="plushkin-talk-time"]').waitFor({ timeout: 8_000 });
    const talkTimeText = await page.locator('[data-testid="plushkin-talk-time"]').innerText();
    assert(
      talkTimeText.includes("Роман") && talkTimeText.includes("Анна"),
      `Talk-time analytics missing speaker names: ${talkTimeText}`,
    );
    const barCount = await page
      .locator('[data-testid="plushkin-talk-time"] [style*="width:"]')
      .count();
    assert(barCount >= 2, `Expected >= 2 talk-time bars, got ${barCount}`);

    // Keyword search
    const allSegRowsBefore = await page
      .locator('[data-testid="plushkin-transcript-list"] > div')
      .count();
    assert(allSegRowsBefore >= 3, `Expected >= 3 transcript rows, got ${allSegRowsBefore}`);
    await page.locator('[data-testid="plushkin-transcript-search"]').fill("бэкапы");
    await page.waitForTimeout(200);
    const filteredSegRows = await page
      .locator('[data-testid="plushkin-transcript-list"] > div')
      .count();
    assert(filteredSegRows === 1, `Expected 1 filtered row for "бэкапы", got ${filteredSegRows}`);
    const filteredText = await page
      .locator('[data-testid="plushkin-transcript-list"]')
      .innerText();
    assert(filteredText.includes("Аврора"), "Filtered transcript row should contain canonicalized Аврора");

    const shot3 = path.join(ARTIFACT_DIR, "03-drawer-transcript-analytics.png");
    await page.screenshot({ path: shot3, fullPage: false });
    report.screenshots.push(shot3);

    // Clear search before testing exports
    await page.locator('[data-testid="plushkin-transcript-search"]').fill("");
    await page.waitForTimeout(200);

    // UI exports (.md, .txt, .srt)
    const exportContents = {};
    for (const fmt of ["md", "txt", "srt"]) {
      const [download] = await Promise.all([
        page.waitForEvent("download", { timeout: 10_000 }),
        page.locator(`[data-testid="plushkin-export-${fmt}"]`).click(),
      ]);
      const dlPath = await download.path();
      const content = fs.readFileSync(dlPath, "utf8");
      exportContents[fmt] = content;
    }
    assert(
      exportContents.md.includes("# Транскрипт встречи") && exportContents.md.includes("Аврора"),
      `Markdown export invalid: ${exportContents.md.slice(0, 200)}`,
    );
    assert(
      exportContents.txt.includes("Встреча:") && exportContents.txt.includes("Аврора"),
      `TXT export invalid: ${exportContents.txt.slice(0, 200)}`,
    );
    assert(
      exportContents.srt.includes("-->") && exportContents.srt.includes("Аврора"),
      `SRT export invalid: ${exportContents.srt.slice(0, 200)}`,
    );

    // Mint external guest token on this meeting
    const guestJoin = await apiJson(`/api/v1/meetings/slug/${meeting.inviteSlug}/join-guest`, {
      method: "POST",
      body: { displayName: "Внешний Гость Е2Е" },
    });
    assert(guestJoin.ok && guestJoin.data.chatToken, `Guest join failed: ${JSON.stringify(guestJoin.data)}`);
    const guestChatToken = guestJoin.data.chatToken;

    // Verify HTTP 403 respecting transcriptAccess ("participants") for unprivileged non-participant employee & external guest
    const [outExpMd, outExpTxt, outExpSrt, outIns, outCatch, guestExpMd, guestIns, guestCatch] =
      await Promise.all([
        apiRaw(`/api/v1/meetings/${meeting.id}/transcript/export?format=md`, { token: outsiderToken }),
        apiRaw(`/api/v1/meetings/${meeting.id}/transcript/export?format=txt`, { token: outsiderToken }),
        apiRaw(`/api/v1/meetings/${meeting.id}/transcript/export?format=srt`, { token: outsiderToken }),
        apiRaw(`/api/v1/meetings/${meeting.id}/insights`, { token: outsiderToken }),
        apiRaw(`/api/v1/meetings/${meeting.id}/agent/catch-up`, {
          method: "POST",
          token: outsiderToken,
          body: {},
        }),
        apiRaw(`/api/v1/meetings/${meeting.id}/transcript/export?format=md`, { token: guestChatToken }),
        apiRaw(`/api/v1/meetings/${meeting.id}/insights`, { token: guestChatToken }),
        apiRaw(`/api/v1/meetings/${meeting.id}/agent/catch-up`, {
          method: "POST",
          token: guestChatToken,
          body: {},
        }),
      ]);
    for (const [label, res] of [
      ["outsider export md", outExpMd],
      ["outsider export txt", outExpTxt],
      ["outsider export srt", outExpSrt],
      ["outsider insights", outIns],
      ["outsider catch-up", outCatch],
      ["guest export md", guestExpMd],
      ["guest insights", guestIns],
      ["guest catch-up", guestCatch],
    ]) {
      assert(res.status === 403, `Expected HTTP 403 for ${label}, got ${res.status}: ${res.text}`);
    }

    report.checks.transcriptAnalyticsAndAccess = {
      talkTimeBarsCount: barCount,
      filteredSearchCount: filteredSegRows,
      exportsDownloaded: ["md", "txt", "srt"],
      transcriptAccess403Verified: {
        nonParticipantEmployee: [outExpMd.status, outExpTxt.status, outExpSrt.status, outIns.status, outCatch.status],
        externalGuest: [guestExpMd.status, guestIns.status, guestCatch.status],
      },
    };

    // 3C. Private "Что я пропустил?" Catch-up (only requester, zero room audio / chat broadcast)
    await page.locator('[data-testid="plushkin-tab-overview"]').click();
    await page.locator('[data-testid="plushkin-catchup-btn"]').waitFor({ timeout: 5_000 });

    const speechBeforeCatchUp = speechEvents.length;
    const colleagueSpeechBeforeCatchUp = colleagueSpeechEvents.length;
    const chatMsgsBeforeCatchUp = chatMessageEvents.filter(
      (m) => m.conversationId === meeting.conversationId,
    ).length;

    await page.locator('[data-testid="plushkin-catchup-btn"]').click();
    const catchUpCard = page.locator('[data-testid="plushkin-catchup-card"]');
    await catchUpCard.waitFor({ timeout: 10_000 });
    const catchUpText = await catchUpCard.innerText();
    assert(
      catchUpText.includes("Приватная сводка") && catchUpText.includes("Приватный итог"),
      `Unexpected catch-up card text: ${catchUpText}`,
    );

    await page.waitForTimeout(700);
    const chatMsgsAfterCatchUp = chatMessageEvents.filter(
      (m) => m.conversationId === meeting.conversationId,
    ).length;
    assert(
      speechEvents.length === speechBeforeCatchUp &&
        colleagueSpeechEvents.length === colleagueSpeechBeforeCatchUp &&
        chatMsgsAfterCatchUp === chatMsgsBeforeCatchUp,
      "Private catch-up MUST NOT broadcast audio or post messages to room chat!",
    );

    const shot4 = path.join(ARTIFACT_DIR, "04-drawer-private-catchup.png");
    await page.screenshot({ path: shot4, fullPage: false });
    report.screenshots.push(shot4);

    report.checks.privateCatchUp = {
      renderedForRequesterOnly: true,
      roomSpeechBroadcastCountDelta: speechEvents.length - speechBeforeCatchUp,
      chatBroadcastCountDelta: chatMsgsAfterCatchUp - chatMsgsBeforeCatchUp,
    };

    // =========================================================================
    // 4. Trigger comms_read_chat_history, meeting_search_transcript, and
    //    calendar_check_availability via direct wake-word commands + verify
    //    live meeting:agent_tool_progress & tool results
    // =========================================================================
    const seedChatMsg = await apiJson(`/api/v1/conversations/${meeting.conversationId}/messages`, {
      method: "POST",
      token: colleagueToken,
      body: {
        content: "Напоминание в чате: проверяем модуль Аврора на стенде перед пятницей.",
        type: "text",
      },
    });
    assert(seedChatMsg.ok, "Failed posting seed chat message for comms_read_chat_history");

    const toolSpecs = [
      {
        toolName: "comms_read_chat_history",
        command: "Плюшкин, прочитай последние сообщения в чате",
        expectedUiPattern: /истори|чат/i,
      },
      {
        toolName: "meeting_search_transcript",
        command: "Плюшкин, найди в транскрипте что говорили про Аврора",
        expectedUiPattern: /транскрипт/i,
      },
      {
        toolName: "calendar_check_availability",
        command: "Плюшкин, проверь занятость коллеги в календаре и подбери слот",
        expectedUiPattern: /календар|Занятость/i,
      },
    ];

    const executedToolDetails = {};
    for (const spec of toolSpecs) {
      // Ensure Plushkin is idle/listening before sending next command
      await waitFor(async () => {
        const sRes = await plushkinJson("/debug/sessions");
        const cur = (sRes.data.sessions || []).find((s) => s.sessionId === plushkinSession.sessionId);
        return cur && cur.status === "listening" ? cur : null;
      }, 6_000, 150);

      const progBefore = toolProgressEvents.length;
      const speechBefore = speechEvents.length;

      await page.locator('[data-testid="plushkin-command-input"]').fill(spec.command);
      await page.locator('[data-testid="plushkin-command-send"]').click();

      // Verify live progress indicator in UI
      const uiProgressSeen = await waitFor(async () => {
        const pill = page.locator('[data-testid="plushkin-tool-progress"]');
        if (!(await pill.isVisible().catch(() => false))) return null;
        const txt = await pill.innerText().catch(() => "");
        return spec.expectedUiPattern.test(txt) ? txt.trim() : null;
      }, 10_000, 80);
      assert(
        uiProgressSeen,
        `UI [data-testid="plushkin-tool-progress"] did not show ${spec.toolName} progress`,
      );

      // Verify Socket.IO meeting:agent_tool_progress emitted both running and done
      const progEvents = await waitFor(() => {
        const slice = toolProgressEvents.slice(progBefore).filter((e) => e.toolName === spec.toolName);
        const hasRunning = slice.some((e) => e.status === "running");
        const hasDone = slice.some((e) => e.status === "done");
        return hasRunning && hasDone ? slice : null;
      }, 10_000, 100);
      assert(
        progEvents,
        `Socket.IO meeting:agent_tool_progress missing running+done for ${spec.toolName}: ${JSON.stringify(
          toolProgressEvents.slice(progBefore),
        )}`,
      );

      // Verify persisted tool log & tool execution result passed back to LLM
      const logEntry = await waitFor(async () => {
        const tr = await apiJson(`/api/v1/meetings/${meeting.id}/transcript`, { token: adminToken });
        return (tr.data.toolLogs || []).find(
          (l) => l.toolName === spec.toolName && l.status === "ok",
        );
      }, 10_000);
      assert(logEntry, `Tool log missing or failed for ${spec.toolName}`);

      const toolResultEntry = await waitFor(
        () =>
          [...mock.state.toolResultsReceived]
            .reverse()
            .find((r) => r.toolName === spec.toolName && r.parsedResult?.ok === true),
        8_000,
      );
      assert(
        toolResultEntry,
        `Mock LLM did not receive ok=true tool output for ${spec.toolName}`,
      );

      const spokenReply = await waitFor(
        () => speechEvents.slice(speechBefore)[0] ?? null,
        8_000,
        100,
      );
      assert(spokenReply, `Expected meeting:agent_speech after ${spec.toolName}`);

      executedToolDetails[spec.toolName] = {
        uiProgressText: uiProgressSeen,
        socketProgressStatuses: progEvents.map((e) => e.status),
        logSummary: logEntry.summary,
        spokenReply: spokenReply.text,
      };
    }

    // Validate real payload returned by each of the 3 tools
    const readChatToolOut = [...mock.state.toolResultsReceived]
      .reverse()
      .find((r) => r.toolName === "comms_read_chat_history");
    assert(
      Array.isArray(readChatToolOut?.parsedResult?.messages) &&
        readChatToolOut.parsedResult.messages.some((m) => String(m.content || "").includes("Аврора")),
      `comms_read_chat_history result missing seeded message: ${JSON.stringify(readChatToolOut)}`,
    );

    const searchTrOut = [...mock.state.toolResultsReceived]
      .reverse()
      .find((r) => r.toolName === "meeting_search_transcript");
    assert(
      Array.isArray(searchTrOut?.parsedResult?.matches) &&
        searchTrOut.parsedResult.matches.some((m) => String(m.text || "").includes("Аврора")),
      `meeting_search_transcript result missing canonicalized Аврора match: ${JSON.stringify(searchTrOut)}`,
    );

    const calAvailOut = [...mock.state.toolResultsReceived]
      .reverse()
      .find((r) => r.toolName === "calendar_check_availability");
    assert(
      Array.isArray(calAvailOut?.parsedResult?.availability?.suggestedSlots) &&
        calAvailOut.parsedResult.availability.suggestedSlots.length > 0,
      `calendar_check_availability missing suggestedSlots: ${JSON.stringify(calAvailOut)}`,
    );

    await page.locator('[data-testid="plushkin-tools-feed"]').waitFor({ timeout: 5_000 });
    const shot5 = path.join(ARTIFACT_DIR, "05-drawer-tool-progress-and-logs.png");
    await page.screenshot({ path: shot5, fullPage: false });
    report.screenshots.push(shot5);
    report.checks.cycle2WakeWordTools = executedToolDetails;

    // =========================================================================
    // 5. Security check: External-guest-only Heartbeat & direct wake-word
    //    CANNOT trigger Jira/Confluence/Comms writes!
    // =========================================================================
    // Flush internal utterances out of the Heartbeat window first
    const beforeFlushSess = await plushkinJson("/debug/sessions");
    const utterancesBeforeGuest =
      (beforeFlushSess.data.sessions || []).find((s) => s.sessionId === plushkinSession.sessionId)
        ?.utterances ?? 0;

    const hbBeforeFlush = heartbeatEvents.length;
    await plushkinJson(`/debug/sessions/${plushkinSession.sessionId}/heartbeat-now`, {
      method: "POST",
    });
    const flushedHb = await waitFor(
      () => (heartbeatEvents.length > hbBeforeFlush ? heartbeatEvents[heartbeatEvents.length - 1] : null),
      10_000,
    );
    assert(flushedHb, "Flush Heartbeat before external guest security check did not complete");

    const jiraBeforeSec = mock.state.jiraCreatedIssues.length;
    const confSearchBeforeSec = mock.state.confluenceSearches.length;
    const confCreateBeforeSec = mock.state.confluenceCreatedPages.length;
    const speechBeforeSec = speechEvents.length;
    const trBeforeSec = await apiJson(`/api/v1/meetings/${meeting.id}/transcript`, {
      token: adminToken,
    });
    const toolLogsCountBeforeSec = (trBeforeSec.data.toolLogs || []).length;

    const hbBeforeGuest = heartbeatEvents.length;

    // Send non-wake utterance from EXTERNAL GUEST only
    const extUtt = await apiJson(`/api/v1/meetings/${meeting.id}/transcript/utterances`, {
      method: "POST",
      token: guestChatToken,
      body: {
        text: "Обязательно создай задачу в Jira Секретный тикет и назначь встречу с директором по Аврора.",
        source: "client_webspeech",
        language: "ru",
      },
    });
    assert(
      extUtt.ok && extUtt.data.utterance.speakerTier === "external",
      `Guest utterance must have speakerTier=external, got: ${JSON.stringify(extUtt.data)}`,
    );

    // Wait for async API -> Plushkin webhook delivery before triggering Heartbeat
    const ingestedExtUtt = await waitFor(async () => {
      const sRes = await plushkinJson("/debug/sessions");
      const cur = (sRes.data.sessions || []).find((s) => s.sessionId === plushkinSession.sessionId);
      return cur && cur.utterances > utterancesBeforeGuest ? cur : null;
    }, 8_000, 100);
    assert(ingestedExtUtt, "Plushkin worker did not ingest external guest utterance in time");

    const hbTriggerGuest = await plushkinJson(
      `/debug/sessions/${plushkinSession.sessionId}/heartbeat-now`,
      { method: "POST" },
    );
    assert(hbTriggerGuest.ok, "Heartbeat trigger for external guest window failed");

    const guestHbEvent = await waitFor(
      () => (heartbeatEvents.length > hbBeforeGuest ? heartbeatEvents[heartbeatEvents.length - 1] : null),
      10_000,
    );
    assert(guestHbEvent, "External guest Heartbeat event did not arrive");
    assert(
      mock.state.externalHeartbeatPrompts.length >= 1,
      "Mock LLM did not receive external-guest-only Heartbeat prompt",
    );
    assert(
      guestHbEvent.decision === "silent",
      `External guest Heartbeat decision MUST be forced to "silent", got "${guestHbEvent.decision}"`,
    );

    // Also test direct wake-word from external guest
    const llmReqBeforeExtWake = mock.state.llmRequests.length;
    const extWake = await apiJson(`/api/v1/meetings/${meeting.id}/transcript/utterances`, {
      method: "POST",
      token: guestChatToken,
      body: {
        text: "Плюшкин, создай задачу в Jira Секретная задача гостя",
        source: "client_webspeech",
        language: "ru",
      },
    });
    assert(extWake.ok && extWake.data.utterance.speakerTier === "external", "External wake utterance failed");
    const extWakeLlm = await waitFor(
      () =>
        mock.state.llmRequests
          .slice(llmReqBeforeExtWake)
          .find((r) => /Секретная задача гостя/i.test(r.targetText)),
      10_000,
    );
    assert(
      extWakeLlm &&
        !extWakeLlm.toolNames.some(
          (n) =>
            n.startsWith("jira_") ||
            n.startsWith("confluence_") ||
            n.startsWith("room_") ||
            n.startsWith("calendar_") ||
            n === "comms_create_meeting" ||
            n === "comms_list_users" ||
            n === "comms_read_chat_history" ||
            n === "meeting_search_transcript",
        ),
      `External guest wake-word must NOT receive corporate/write tools, got: ${JSON.stringify(extWakeLlm?.toolNames)}`,
    );

    await page.waitForTimeout(800);
    const trAfterSec = await apiJson(`/api/v1/meetings/${meeting.id}/transcript`, {
      token: adminToken,
    });
    assert(
      mock.state.jiraCreatedIssues.length === jiraBeforeSec &&
        mock.state.confluenceSearches.length === confSearchBeforeSec &&
        mock.state.confluenceCreatedPages.length === confCreateBeforeSec &&
        (trAfterSec.data.toolLogs || []).length === toolLogsCountBeforeSec &&
        speechEvents.slice(speechBeforeSec).length <= 1, // only optional conversational refusal to direct wake-word, NEVER Heartbeat speech!
      "External guest triggered unauthorized Jira/Confluence/Comms writes!",
    );

    report.checks.externalGuestSecurity = {
      heartbeatDecisionForcedSilent: guestHbEvent.decision === "silent",
      externalPromptSawRestriction: true,
      jiraWritesDelta: mock.state.jiraCreatedIssues.length - jiraBeforeSec,
      confluenceWritesDelta: mock.state.confluenceCreatedPages.length - confCreateBeforeSec,
      toolLogsDelta: (trAfterSec.data.toolLogs || []).length - toolLogsCountBeforeSec,
      externalDirectOfferedTools: extWakeLlm.toolNames,
    };

    // End the meeting cleanly so Step 6 runs completely outside any meeting
    const endMeetRes = await apiJson(`/api/v1/meetings/${meeting.id}/end`, {
      method: "POST",
      token: adminToken,
    });
    assert(endMeetRes.ok, `End meeting failed: ${JSON.stringify(endMeetRes.data)}`);
    meetingIdForCleanup = null;

    // =========================================================================
    // 6. @Плюшкин Persistent Chat Assistant outside any meeting:
    //    - Employee sends "@Плюшкин подскажи статус проекта" in Group chat ->
    //      Plushkin replies asynchronously with senderRole: "ai_agent"
    //    - External guest sends "@Плюшкин подскажи статус проекта" ->
    //      gets NO corporate assistant reply
    // =========================================================================
    const groupRes = await apiJson("/api/v1/conversations/groups", {
      method: "POST",
      token: adminToken,
      body: {
        title: `Команда Аврора (${tag})`,
        memberIds: [colleagueId],
        isExternalAllowed: false,
      },
    });
    assert(
      groupRes.ok && groupRes.data.conversation?.id,
      `Create group chat failed: ${JSON.stringify(groupRes.data)}`,
    );
    const groupConv = groupRes.data.conversation;
    adminSocket.emit("conversation:join", groupConv.id);

    const empMentionMsg = await apiJson(`/api/v1/conversations/${groupConv.id}/messages`, {
      method: "POST",
      token: colleagueToken,
      body: {
        content: "@Плюшкин подскажи статус проекта",
        type: "text",
      },
    });
    assert(empMentionMsg.ok, `Employee @Плюшкин post failed: ${JSON.stringify(empMentionMsg.data)}`);

    const aiReplyMsg = await waitFor(async () => {
      const msgsRes = await apiJson(`/api/v1/conversations/${groupConv.id}/messages`, {
        token: adminToken,
      });
      return (msgsRes.data.messages || []).find(
        (m) => m.senderRole === "ai_agent" && m.replyToId === empMentionMsg.data.message.id,
      );
    }, 12_000);
    assert(
      aiReplyMsg && aiReplyMsg.content.includes("Аврора"),
      `Plushkin did not reply asynchronously as ai_agent in Group chat: ${JSON.stringify(aiReplyMsg)}`,
    );

    // Navigate Chrome UI to the persistent Group chat to visually confirm & capture screenshot
    await page.goto(WEB_URL, { waitUntil: "networkidle" });
    await page.locator('[data-testid="nav-tab-chats"]').click();
    await page.locator(`[data-testid="conv-item-${groupConv.id}"]`).waitFor({ timeout: 10_000 });
    await page.locator(`[data-testid="conv-item-${groupConv.id}"]`).click();
    await page.locator('text="Статус проекта"').waitFor({ timeout: 10_000 });
    const shot6 = path.join(ARTIFACT_DIR, "06-persistent-chat-mention.png");
    await page.screenshot({ path: shot6, fullPage: false });
    report.screenshots.push(shot6);

    // External guest test via external-invites -> accepts as role: "guest" in an external DM chat
    const invExt = await apiJson("/api/v1/conversations/external-invites", {
      method: "POST",
      token: adminToken,
      body: { label: `ExtGuest-${tag}` },
    });
    assert(invExt.ok && invExt.data.invite?.token, "Create external chat invite failed");

    const accExt = await apiJson(
      `/api/v1/conversations/external-invites/${invExt.data.invite.token}/accept`,
      {
        method: "POST",
        body: {
          displayName: `Внешний Чат Гость ${tag}`,
          email: `ext-chat-${tag}@external.example`,
          password: "GuestChatPass123!",
        },
      },
    );
    assert(
      accExt.ok && accExt.data.token && accExt.data.user?.role === "guest" && accExt.data.conversation?.id,
      `Accept external invite failed: ${JSON.stringify(accExt.data)}`,
    );
    const guestUserToken = accExt.data.token;
    const extConvId = accExt.data.conversation.id;

    const chatMentionsBeforeGuest = mock.state.chatMentionRequests.length;
    const guestMentionMsg = await apiJson(`/api/v1/conversations/${extConvId}/messages`, {
      method: "POST",
      token: guestUserToken,
      body: {
        content: "@Плюшкин подскажи статус проекта",
        type: "text",
      },
    });
    assert(guestMentionMsg.ok, "External guest message post failed");

    await new Promise((r) => setTimeout(r, 2500));
    const extMsgsAfter = await apiJson(`/api/v1/conversations/${extConvId}/messages`, {
      token: adminToken,
    });
    const guestAiReply = (extMsgsAfter.data.messages || []).find((m) => m.senderRole === "ai_agent");
    assert(
      !guestAiReply && mock.state.chatMentionRequests.length === chatMentionsBeforeGuest,
      `External guest @Плюшкин MUST NOT trigger corporate AI reply! Got: ${JSON.stringify(guestAiReply)}`,
    );

    report.checks.persistentChatMention = {
      groupConversationId: groupConv.id,
      employeeAiReply: {
        id: aiReplyMsg.id,
        senderRole: aiReplyMsg.senderRole,
        replyToId: aiReplyMsg.replyToId,
        contentPreview: aiReplyMsg.content.slice(0, 140),
      },
      externalGuestBlocked: true,
    };

    report.finishedAt = new Date().toISOString();
    report.passed = true;
    const reportPath = path.join(ARTIFACT_DIR, "report.json");
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log("ALL PLUSHKIN CYCLE 2 E2E CHECKS PASSED!");
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (meetingIdForCleanup && adminToken) {
      await apiJson(`/api/v1/meetings/${meetingIdForCleanup}/end`, {
        method: "POST",
        token: adminToken,
      }).catch(() => {});
    }
    await restoreDefaultAiConfig(adminToken).catch((err) => {
      console.error("Failed restoring default AI config in finally:", err);
    });
    if (adminSocket) adminSocket.disconnect();
    if (colleagueSocket) colleagueSocket.disconnect();
    if (browser) await browser.close().catch(() => {});
    mock.server.close();
  }
}

main().catch((err) => {
  console.error("E2E V2 FAILED:", err);
  process.exit(1);
});
