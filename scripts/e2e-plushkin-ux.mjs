#!/usr/bin/env node
/**
 * Automated UX & Layout Audit for Plushkin AI Agent (AdminAiConfigTab + PlushkinDrawer).
 * Checks:
 *  - Horizontal overflow (page, panel, sections, inputs, selects)
 *  - Squashed inputs (< 120px on desktop) or clipped elements
 *  - Row alignment stability (controls on the same grid row share baseline/top)
 *  - Text-editing layout stability (typing in inputs must NOT shift widths/positions of blocks or siblings!)
 *  - Provider / engine switching cleanliness (no overflow, no broken grids)
 *  - Responsive viewports (1440px, 1280px, 1024px, 768px, 390px)
 *  - PlushkinDrawer in MeetingRoom (header, controls, STT bar, long command text, badges)
 */
import { createHmac, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import net from "node:net";

function readDotEnv() {
  const envPath = path.resolve(process.cwd(), ".env");
  const out = {};
  if (!fs.existsSync(envPath)) return out;
  for (const raw of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

const DOT_ENV = readDotEnv();

function signDevLivekitJwt(identity, roomName) {
  const apiKey = process.env.LIVEKIT_API_KEY || DOT_ENV.LIVEKIT_API_KEY || "devkey";
  const apiSecret =
    process.env.LIVEKIT_API_SECRET ||
    DOT_ENV.LIVEKIT_API_SECRET ||
    "devsecret_change_me_in_production_32chars";
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const header = b64({ alg: "HS256", typ: "JWT" });
  const payload = b64({
    iss: apiKey,
    sub: identity,
    nbf: now - 10,
    exp: now + 3600,
    name: "UX Аудитор",
    video: { roomJoin: true, room: roomName, canPublish: true, canSubscribe: true },
  });
  const sig = createHmac("sha256", apiSecret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${sig}`;
}
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const API_URL = process.env.API_URL || "http://localhost:4000";
const WEB_URL = process.env.WEB_URL || "http://localhost:5173";
const CHROME_PATH =
  process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const OUT_DIR = path.resolve(process.env.OUT_DIR || "tmp-e2e-artifacts/plushkin-ux");
const PHASE = process.env.PHASE || "audit";

fs.mkdirSync(OUT_DIR, { recursive: true });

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

async function measureLayoutIssues(page, rootSelector, { isDesktop }) {
  return page.evaluate(
    ({ sel, desktop }) => {
      const root = document.querySelector(sel);
      if (!root) return { missingRoot: true, issues: [] };
      const issues = [];
      const rootRect = root.getBoundingClientRect();

      // 1. Horizontal overflow on root or its sections
      if (root.scrollWidth > root.clientWidth + 2) {
        issues.push({
          type: "horizontal_overflow",
          target: sel,
          detail: `scrollWidth=${root.scrollWidth} > clientWidth=${root.clientWidth}`,
        });
      }

      const sections = Array.from(root.querySelectorAll("section, [data-ux-card]"));
      for (const sec of sections) {
        const sr = sec.getBoundingClientRect();
        if (sr.width === 0 || sr.height === 0) continue;
        if (sec.scrollWidth > sec.clientWidth + 2) {
          issues.push({
            type: "section_overflow",
            target: sec.querySelector("h3,h4")?.textContent?.trim()?.slice(0, 50) || "section",
            detail: `scrollWidth=${sec.scrollWidth} > clientWidth=${sec.clientWidth}`,
          });
        }
        if (sr.right > rootRect.right + 3) {
          issues.push({
            type: "section_clipped_right",
            target: sec.querySelector("h3,h4")?.textContent?.trim()?.slice(0, 50) || "section",
            detail: `section.right=${Math.round(sr.right)} > root.right=${Math.round(rootRect.right)}`,
          });
        }
      }

      // 2. Check all visible inputs, selects, textareas for squashing, overflow, overlap
      const controls = Array.from(
        root.querySelectorAll("input:not([type=checkbox]):not([type=radio]):not([type=hidden]), select, textarea"),
      ).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
      });

      for (const el of controls) {
        const r = el.getBoundingClientRect();
        const label =
          el.getAttribute("data-testid") ||
          el.getAttribute("aria-label") ||
          el.closest("label")?.querySelector("span")?.textContent?.trim()?.slice(0, 45) ||
          el.getAttribute("placeholder")?.slice(0, 30) ||
          el.tagName;

        // Check if squashed too narrow on desktop
        if (desktop && el.tagName === "INPUT" && el.getAttribute("type") !== "number" && r.width < 130) {
          issues.push({
            type: "squashed_input",
            target: label,
            detail: `width=${Math.round(r.width)}px (< 130px)`,
          });
        }
        if (desktop && el.tagName === "SELECT" && r.width < 110) {
          issues.push({
            type: "squashed_select",
            target: label,
            detail: `width=${Math.round(r.width)}px (< 110px)`,
          });
        }

        // Check if control overflows its closest section or parent box
        const box = el.closest("section") || root;
        const br = box.getBoundingClientRect();
        if (r.right > br.right + 2) {
          issues.push({
            type: "control_overflows_card",
            target: label,
            detail: `control.right=${Math.round(r.right)} > card.right=${Math.round(br.right)}`,
          });
        }

        // Check if any OTHER visible control overlaps this control (catches cross-column grid spillover!)
        for (const other of controls) {
          if (other === el) continue;
          const or = other.getBoundingClientRect();
          const overlapX = Math.min(r.right, or.right) - Math.max(r.left, or.left);
          const overlapY = Math.min(r.bottom, or.bottom) - Math.max(r.top, or.top);
          if (overlapX > 2 && overlapY > 2) {
            const otherLabel =
              other.getAttribute("data-testid") ||
              other.getAttribute("aria-label") ||
              other.closest("label")?.querySelector("span")?.textContent?.trim()?.slice(0, 35) ||
              other.tagName;
            issues.push({
              type: "control_overlap",
              target: `${label} <-> ${otherLabel}`,
              detail: `controls overlap by ${Math.round(overlapX)}x${Math.round(overlapY)}px`,
            });
          }
        }

        // Check if a sibling inside the same flex container overlaps this control
        const parent = el.parentElement;
        if (parent && getComputedStyle(parent).display.includes("flex")) {
          for (const sib of Array.from(parent.children)) {
            if (sib === el) continue;
            const sr = sib.getBoundingClientRect();
            if (sr.width === 0 || sr.height === 0) continue;
            const overlapX = Math.min(r.right, sr.right) - Math.max(r.left, sr.left);
            const overlapY = Math.min(r.bottom, sr.bottom) - Math.max(r.top, sr.top);
            if (overlapX > 2 && overlapY > 2) {
              issues.push({
                type: "sibling_overlap",
                target: label,
                detail: `overlaps sibling by ${Math.round(overlapX)}x${Math.round(overlapY)}px`,
              });
            }
          }
        }
      }

      // 2b. Check visible buttons & badges for accidental overlaps with each other
      const interactiveEls = Array.from(
        root.querySelectorAll('button, [data-testid="admin-ai-dirty-badge"]'),
      ).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
      });
      for (let i = 0; i < interactiveEls.length; i++) {
        for (let j = i + 1; j < interactiveEls.length; j++) {
          const a = interactiveEls[i];
          const b = interactiveEls[j];
          if (a.contains(b) || b.contains(a)) continue;
          const ar = a.getBoundingClientRect();
          const br = b.getBoundingClientRect();
          const ox = Math.min(ar.right, br.right) - Math.max(ar.left, br.left);
          const oy = Math.min(ar.bottom, br.bottom) - Math.max(ar.top, br.top);
          if (ox > 2 && oy > 2) {
            issues.push({
              type: "button_or_badge_overlap",
              target: `${a.textContent?.trim()?.slice(0, 24)} <-> ${b.textContent?.trim()?.slice(0, 24)}`,
              detail: `overlap ${Math.round(ox)}x${Math.round(oy)}px`,
            });
          }
        }
      }

      // 3. Check grid row alignment: controls in the same multi-column CSS grid row should align at the same top (±4px)
      const grids = Array.from(root.querySelectorAll("div")).filter((el) => {
        const cs = getComputedStyle(el);
        if (cs.display !== "grid") return false;
        const cols = cs.gridTemplateColumns.split(" ").filter((x) => x && x !== "0px");
        return cols.length >= 2;
      });

      for (const grid of grids) {
        const directChildren = Array.from(grid.children).filter((c) => {
          const r = c.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        // Group children by their container top (same visual grid row)
        const rows = [];
        for (const ch of directChildren) {
          const r = ch.getBoundingClientRect();
          const ctrl = ch.querySelector("input:not([type=checkbox]), select, textarea");
          if (!ctrl) continue;
          const cr = ctrl.getBoundingClientRect();
          if (cr.width === 0 || cr.height === 0) continue;
          let row = rows.find((rowArr) => Math.abs(rowArr[0].boxTop - r.top) < 8);
          if (!row) {
            row = [];
            rows.push(row);
          }
          row.push({
            boxTop: r.top,
            ctrlTop: cr.top,
            ctrlHeight: cr.height,
            label:
              ch.querySelector("span")?.textContent?.trim()?.slice(0, 40) ||
              ctrl.getAttribute("data-testid") ||
              ctrl.tagName,
          });
        }
        for (const row of rows) {
          if (row.length < 2) continue;
          const tops = row.map((x) => x.ctrlTop);
          const diff = Math.max(...tops) - Math.min(...tops);
          if (diff > 5) {
            issues.push({
              type: "misaligned_grid_row",
              target: row.map((x) => x.label).join(" | "),
              detail: `control top delta=${Math.round(diff)}px`,
            });
          }
        }
      }

      return { missingRoot: false, issues };
    },
    { sel: rootSelector, desktop: isDesktop },
  );
}

async function testTextEditStability(page, rootSelector, inputSelector, testValues, name) {
  const loc = page.locator(inputSelector).first();
  if ((await loc.count()) === 0 || !(await loc.isVisible())) {
    return { name, skipped: true, shifts: [] };
  }

  const snapshotGeometry = () =>
    loc.evaluate((inp, rSel) => {
      const root = document.querySelector(rSel);
      if (!root || !inp) return null;
      const sec = inp.closest("section") || root;
      const ir = inp.getBoundingClientRect();
      const sr = sec.getBoundingClientRect();
      const parent = inp.parentElement;
      const siblings = parent
        ? Array.from(parent.children).map((c, idx) => {
            const r = c.getBoundingClientRect();
            return {
              idx,
              tag: c.tagName,
              x: Math.round(r.x),
              y: Math.round(r.y),
              w: Math.round(r.width),
              h: Math.round(r.height),
            };
          })
        : [];
      return {
        rootScrollW: root.scrollWidth,
        rootClientW: root.clientWidth,
        secW: Math.round(sr.width),
        secH: Math.round(sr.height),
        inpX: Math.round(ir.x),
        inpY: Math.round(ir.y),
        inpW: Math.round(ir.width),
        inpH: Math.round(ir.height),
        siblings,
      };
    }, rootSelector);

  const originalVal = await loc.inputValue();
  const base = await snapshotGeometry();
  const shifts = [];

  for (const val of testValues) {
    await loc.fill(val);
    await page.waitForTimeout(80);
    const after = await snapshotGeometry();
    if (!base || !after) continue;

    const diffs = [];
    if (Math.abs(after.inpW - base.inpW) > 3) {
      diffs.push(`input width jumped ${base.inpW}px -> ${after.inpW}px`);
    }
    if (Math.abs(after.inpX - base.inpX) > 3) {
      diffs.push(`input X jumped ${base.inpX}px -> ${after.inpX}px`);
    }
    if (Math.abs(after.secW - base.secW) > 3) {
      diffs.push(`section width jumped ${base.secW}px -> ${after.secW}px`);
    }
    if (Math.abs(after.secH - base.secH) > 3) {
      diffs.push(`section height jumped ${base.secH}px -> ${after.secH}px`);
    }
    if (after.rootScrollW > after.rootClientW + 2) {
      diffs.push(`horizontal overflow ${after.rootScrollW} > ${after.rootClientW}`);
    }
    for (let i = 0; i < Math.min(base.siblings.length, after.siblings.length); i++) {
      const b = base.siblings[i];
      const a = after.siblings[i];
      if (Math.abs(a.w - b.w) > 3 || Math.abs(a.x - b.x) > 3) {
        diffs.push(
          `sibling[${i} ${a.tag}] shifted: x ${b.x}->${a.x}, w ${b.w}->${a.w}`,
        );
      }
    }
    if (diffs.length > 0) {
      shifts.push({ value: val.slice(0, 40), diffs });
    }
  }

  // Restore original value
  await loc.fill(originalVal);
  await page.waitForTimeout(60);
  return { name, skipped: false, shifts };
}

async function installMockApiRoutes(page, mockLivekitUrl) {
  const mockUser = {
    id: "ux-admin-1",
    email: "ux-admin@lsm.local",
    displayName: "UX Аудитор",
    role: "admin",
    avatarColor: "#7c3aed",
    createdAt: new Date().toISOString(),
  };

  let mockConfig = {
    agentName: "Плюшкин",
    wakeWords: [
      "плюшкин",
      "плюшкина",
      "плюшкину",
      "плюшкиным",
      "плюшкине",
      "плюшка",
      "плюшки",
      "плюшке",
      "пюшкин",
      "клюшкин",
      "люшкин",
    ],
    heartbeatIntervalSec: 25,
    proactiveConfidenceThreshold: 0.78,
    silenceWaitMs: 1400,
    maxSilenceWaitMs: 9000,
    postProcessOnlyIfRecorded: true,
    systemPromptExtra: "Отвечай лаконично, фиксируй ответственных и сроки.",
    llmProvider: "modelproxy",
    llmBaseUrl: "http://localhost:11434/v1",
    llmModel: "gpt-5.6-luna",
    llmFastModel: "gpt-5.6-luna",
    llmFallbackModels: ["claude-haiku-4-5", "gpt-4o-mini"],
    llmTemperature: 0.3,
    openRouterSiteUrl: "https://lsm.local",
    openRouterAppName: "LSM.Comms Плюшкин",
    hasLlmApiKey: true,
    modelProxyUrl: "https://api.modelproxy.org/v1",
    modelProxyProfile: "default",
    modelProxyProviderHeader: "",
    hasModelProxyApiKey: true,
    oauthPreset: "openai_codex",
    oauthApiProtocol: "openai",
    oauthAuthorizeUrl: "https://auth.example.com/authorize",
    oauthTokenUrl: "https://auth.example.com/token",
    oauthApiBaseUrl: "https://api.example.com/v1",
    oauthClientId: "client-id",
    hasOauthClientSecret: true,
    oauthScopes: "openid profile",
    oauthConnected: true,
    oauthAccountLabel: "corp@lsm.local",
    clientSttDefault: "auto",
    clientWhisperModel: "base",
    serverSttEngine: "gigaam_onnx",
    serverSttUrl: "",
    hasServerSttApiKey: true,
    serverSttModel: "gigaam-v3-e2e-ctc",
    whisperCppBinPath: "whisper-cli",
    whisperCppModelPath: "",
    ttsEngine: "teratts_v2",
    piperBinPath: "piper",
    piperModelPath: "",
    ttsApiUrl: "",
    hasTtsApiKey: true,
    ttsModel: "gpt-4o-mini-tts",
    ttsVoice: "ru_m5",
    ttsSpeed: 1,
    jiraEnabled: true,
    jiraDeployment: "server_dc",
    jiraBaseUrl: "https://jira.company.local",
    jiraAuthType: "pat",
    jiraEmailOrUsername: "plushkin-bot",
    hasJiraToken: true,
    jiraDefaultProjectKey: "LSM",
    jiraDefaultIssueType: "Task",
    jiraAllowSelfSignedTls: true,
    confluenceEnabled: false,
    confluenceDeployment: "server_dc",
    confluenceBaseUrl: "https://confluence.company.local",
    confluenceAuthType: "pat",
    confluenceEmailOrUsername: "plushkin-bot",
    hasConfluenceToken: true,
    confluenceDefaultSpaceKey: "ENG",
    confluenceAllowSelfSignedTls: true,
    poolMode: "auto",
    poolMinWorkers: 1,
    poolMaxWorkers: 6,
    poolDesiredWorkers: 2,
    poolMaxSessionsPerWorker: 3,
    poolScaleUpUtilizationPct: 70,
    poolScaleDownIdleSec: 120,
    poolMaxConcurrentPostProcess: 2,
  };

  const mockPool = {
    available: true,
    activeWorkers: 2,
    minWorkers: 1,
    maxWorkers: 6,
    desiredWorkers: 2,
    totalActiveSessions: 3,
    totalCapacity: 6,
    utilizationPct: 50,
    scaleUpUtilizationPct: 70,
    totalMemoryRssMb: 412,
    activePostProcessJobs: 1,
    workers: [
      {
        workerId: "plushkin-1",
        status: "busy",
        pid: 4101,
        activeSessions: 2,
        maxSessions: 3,
        memoryRssMb: 224,
        idleSec: 0,
        meetings: [
          { sessionId: "s1", meetingId: "meet-001122", mode: "active_voice", status: "listening" },
          { sessionId: "s2", meetingId: "meet-334455", mode: "passive_notetaker", status: "listening" },
        ],
      },
      {
        workerId: "plushkin-2",
        status: "ready",
        pid: 4102,
        activeSessions: 1,
        maxSessions: 3,
        memoryRssMb: 188,
        idleSec: 12,
        meetings: [
          { sessionId: "s3", meetingId: "meet-667788", mode: "active_voice", status: "speaking" },
        ],
      },
    ],
    recentEvents: [
      {
        timestamp: new Date().toISOString(),
        fromWorkers: 1,
        toWorkers: 2,
        reason: "Загрузка 100% ≥ порога 70% (3/3 слотов)",
      },
    ],
  };

  const mockToolLogs = [
    {
      id: "tl-1",
      provider: "jira",
      toolName: "jira_create_issue",
      status: "ok",
      summary: "Создана задача LSM-402: Проверить релиз бэкенда и нагрузочные метрики после выката",
      url: "https://jira.company.local/browse/LSM-402",
      createdAt: new Date().toISOString(),
    },
    {
      id: "tl-2",
      provider: "room",
      toolName: "room_update_settings",
      status: "ok",
      summary: "Обновил настройки комнаты: включена запись и лобби ожидания",
      url: null,
      createdAt: new Date().toISOString(),
    },
  ];

  await page.route("**/api/v1/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    const json = (body, status = 200) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

    if (p === "/api/v1/auth/me") return json({ user: mockUser });
    if (p === "/api/v1/conversations") return json({ conversations: [] });
    if (p === "/api/v1/chat-folders") return json({ folders: [] });
    if (p === "/api/v1/users") return json({ users: [mockUser] });
    if (p === "/api/v1/meetings") return json({ meetings: [] });
    if (p === "/api/v1/agents") {
      return json({
        agents: [
          {
            id: "agent-plushkin",
            slug: "plushkin",
            displayName: "Плюшкин (ИИ-ассистент)",
            enabled: true,
          },
        ],
      });
    }
    if (p === "/api/v1/admin/overview") {
      return json({
        overview: {
          users: { total: 12, admins: 2, employees: 8, guests: 2, blocked: 0 },
          meetings: { total: 42, active: 3, recordingsCompleted: 6, recordingsTotal: 6 },
          storage: { totalBytes: 18_000_000, globalQuotaBytes: 25_000_000_000 },
          webhooks: { total: 24, delivered: 24, pending: 0, failed: 0 },
          settings: {
            globalStorageQuotaGb: 25,
            defaultUserQuotaMb: 2048,
            maxUploadSizeMb: 250,
            retentionDays: 90,
          },
        },
      });
    }
    if (p === "/api/v1/admin/users") {
      return json({
        users: [
          {
            ...mockUser,
            storageQuotaMb: null,
            effectiveQuotaMb: 2048,
            totalStorageBytes: 0,
            attachmentCount: 0,
            isBlocked: false,
            blockedReason: null,
            lastSeenAt: new Date().toISOString(),
          },
        ],
        total: 1,
      });
    }
    if (p.startsWith("/api/v1/admin/audit")) return json({ logs: [], total: 0 });
    if (p.startsWith("/api/v1/admin/webhooks")) return json({ deliveries: [] });
    if (p === "/api/v1/admin/agents") return json({ agents: [] });
    if (p === "/api/v1/admin/releases") return json({ releases: [] });
    if (p === "/api/v1/admin/settings") {
      return json({ settings: { globalStorageQuotaMb: 25600, defaultUserQuotaMb: 2048 } });
    }
    if (p === "/api/v1/admin/ai-config" && req.method() === "GET") {
      return json({
        config: mockConfig,
        oauthPresets: [
          {
            id: "openai_codex",
            label: "OpenAI (PKCE)",
            apiProtocol: "openai",
            authorizeUrl: "https://auth.openai.com/authorize",
            tokenUrl: "https://auth.openai.com/oauth/token",
            apiBaseUrl: "https://api.openai.com/v1",
            defaultScopes: "openid profile",
            defaultModel: "gpt-4o-mini",
          },
        ],
      });
    }
    if (p === "/api/v1/admin/ai-config" && req.method() === "PUT") {
      try {
        mockConfig = { ...mockConfig, ...JSON.parse(req.postData() || "{}") };
      } catch {
        // ignore
      }
      return json({ config: mockConfig });
    }
    if (p === "/api/v1/admin/ai-config/tool-logs") return json({ logs: mockToolLogs });
    if (p === "/api/v1/admin/ai-config/pool") return json({ pool: mockPool });
    if (p.startsWith("/api/v1/meetings/slug/") || p.startsWith("/api/v1/meetings/invite/")) {
      return json({
        meeting: {
          id: "meet-ux-1",
          title: "UX Audit Plushkin Drawer",
          inviteSlug: "ux-audit-room",
          conversationId: "conv-ux-1",
          lobbyEnabled: false,
          hostUserId: mockUser.id,
          status: "active",
          allowGuests: true,
        },
        role: "host",
      });
    }
    if (p === "/api/v1/meetings/meet-ux-1") {
      return json({
        meeting: {
          id: "meet-ux-1",
          title: "UX Audit Plushkin Drawer",
          inviteSlug: "ux-audit-room",
          conversationId: "conv-ux-1",
          lobbyEnabled: false,
          hostUserId: mockUser.id,
          status: "active",
        },
      });
    }
    if (p === "/api/v1/meetings/meet-ux-1/join" || p === "/api/v1/meetings/invite/ux-audit-room/join") {
      return json({
        meeting: {
          id: "meet-ux-1",
          title: "UX Audit Plushkin Drawer",
          description: null,
          inviteSlug: "ux-audit-room",
          conversationId: "conv-ux-1",
          livekitRoomName: "lsm-ux-audit-room",
          hostId: mockUser.id,
          hostName: mockUser.displayName,
          allowExternalGuests: true,
          lobbyEnabled: false,
          recordingMode: "manual",
          status: "active",
          scheduledAt: null,
          durationMinutes: 60,
          timezone: "UTC",
          createdAt: new Date().toISOString(),
          activeAgent: {
            sessionId: "sess-ux-1",
            agentId: "agent-plushkin",
            displayName: "Плюшкин (ИИ-ассистент)",
            mode: "active_voice",
            status: "speaking",
            detail: "Озвучиваю ответ по итогам встречи",
          },
        },
        livekit: {
          url: mockLivekitUrl,
          roomName: "lsm-ux-audit-room",
          token: signDevLivekitJwt(mockUser.id, "lsm-ux-audit-room"),
        },
        chatToken: "mock-chat-token",
        participant: {
          identity: mockUser.id,
          displayName: mockUser.displayName,
          isExternal: false,
        },
      });
    }
    if (p === "/api/v1/ai/client-settings") {
      return json({
        clientSttDefault: "auto",
        serverSttEngine: "gigaam_onnx",
        serverSttAvailable: true,
        ttsEngine: "teratts_v2",
        ttsVoice: "ru_m5",
        wakeWords: mockConfig.wakeWords,
      });
    }
    if (p === "/api/v1/meetings/meet-ux-1/recordings") return json({ recordings: [] });
    if (p === "/api/v1/meetings/meet-ux-1/lobby") return json({ requests: [] });
    if (p === "/api/v1/meetings/meet-ux-1/transcripts") return json({ transcripts: [] });
    if (p.includes("/meetings/meet-ux-1/stt-config") || p.includes("/ai-config/stt-client")) {
      return json({
        clientSttDefault: "auto",
        serverSttAvailable: true,
        ttsEngine: "teratts_v2",
        ttsVoice: "ru_m5",
        wakeWords: mockConfig.wakeWords,
      });
    }
    if (p.includes("/meetings/meet-ux-1/transcript")) {
      return json({
        segments: [
          {
            id: "seg-1",
            speakerName: "Роман (Организатор)",
            text: "Плюшкин, проверь статус задачи https://jira.company.local/browse/LSM-1234567890-super-long-slug-without-spaces",
            source: "server_stt",
            wakeWordDetected: true,
            startedAt: "2026-12-11T10:15:00.000Z",
          },
          {
            id: "seg-2",
            speakerName: "Анна (ОченьДлиннаяФамилияДляПроверкиВерстки)",
            text: "Отлично, зафиксируем дедлайн на пятницу и обновим документацию по деплою.",
            source: "server_stt",
            wakeWordDetected: false,
            startedAt: "2026-12-11T10:15:18.000Z",
          },
        ],
        latestHeartbeat: {
          tickNumber: 3,
          decision: "tool",
          confidence: 0.89,
          summary:
            "Участники обсудили релиз бэкенда, проверку нагрузочных метрик, создание задачи в Jira и обновление регламента деплоя в Confluence. Роман попросил Плюшкина проверить статус задачи и зафиксировать ответственных за каждый этап выката.",
          reason: "Обнаружен прямой запрос на создание задачи в Jira",
        },
        toolLogs: mockToolLogs,
      });
    }
    if (p.includes("/utterances")) {
      return json({ ok: true });
    }
    if (p.includes("/invites")) {
      return json({ invites: [] });
    }
    if (p.includes("/messages")) {
      return json({ messages: [], hasMore: false });
    }
    return json({ invites: [], messages: [], items: [], recordings: [], requests: [], agents: [] });
  });
}

async function main() {
  const tag = randomBytes(3).toString("hex");
  const email = `ux-audit-${tag}@lsm.local`;
  const password = "UxAuditPass123!";
  const report = {
    phase: PHASE,
    mode: "live",
    timestamp: new Date().toISOString(),
    viewports: {},
    textEditStability: [],
    providerSwitchIssues: {},
    drawerIssues: [],
    drawerTextEditStability: [],
    consoleErrors: [],
    screenshots: [],
    totalIssues: 0,
  };

  let adminId = null;
  let browser;
  let holdServer = null;
  try {
    let token = null;
    let useMockApi = process.env.MOCK_API === "1";

    if (!useMockApi) {
      const reg = await apiJson("/api/v1/auth/register", {
        method: "POST",
        body: { email, password, displayName: "UX Аудитор" },
      }).catch(() => ({ ok: false, data: { error: "unreachable" } }));
      if (!reg.ok) {
        useMockApi = true;
      } else {
        adminId = reg.data.user.id;
        try {
          psql(`UPDATE users SET role = 'admin' WHERE id = '${adminId}';`);
          const login = await apiJson("/api/v1/auth/login", {
            method: "POST",
            body: { email, password },
          });
          if (login.ok && login.data?.user?.role === "admin") {
            token = login.data.token;
          } else {
            useMockApi = true;
          }
        } catch {
          useMockApi = true;
        }
      }
    }

    if (useMockApi) {
      report.mode = "mock-api-on-live-vite";
      token = "mock-admin-jwt-token";
    }

    browser = await chromium.launch({
      executablePath: fs.existsSync(CHROME_PATH) ? CHROME_PATH : undefined,
      headless: true,
      args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--no-sandbox"],
    });

    const context = await browser.newContext({
      viewport: { width: 1440, height: 920 },
      permissions: ["microphone", "camera"],
    });
    const page = await context.newPage();
    if (useMockApi) {
      holdServer = net.createServer((socket) => {
        socket.on("error", () => {});
      });
      await new Promise((resolve) => holdServer.listen(0, "127.0.0.1", resolve));
      const { port } = holdServer.address();
      await installMockApiRoutes(page, `ws://127.0.0.1:${port}`);
    }
    page.on("pageerror", (err) => {
      report.consoleErrors.push(`pageerror: ${err.message}`);
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const txt = msg.text();
        if (useMockApi && /socket\.io|livekit|websocket|ECONNREFUSED|500/i.test(txt)) return;
        report.consoleErrors.push(txt);
      }
    });

    await page.goto(WEB_URL, { waitUntil: "domcontentloaded" });
    await page.evaluate((t) => localStorage.setItem("lsm_comms_token", t), token);
    await page.reload({ waitUntil: "domcontentloaded" });

    // Open Admin -> Plushkin tab
    try {
      await page.locator('[data-testid="nav-tab-admin"]').waitFor({ timeout: 10_000 });
    } catch (e) {
      await page.screenshot({ path: path.join(OUT_DIR, `${PHASE}-debug-login.png`) });
      const bodyText = await page.evaluate(() => document.body.innerText.slice(0, 400));
      throw new Error(`nav-tab-admin not found. url=${page.url()} text=${bodyText} console=${JSON.stringify(report.consoleErrors)}`);
    }
    await page.locator('[data-testid="nav-tab-admin"]').click();
    await page.locator('[data-testid="admin-tab-ai"]').waitFor({ timeout: 10_000 });
    await page.locator('[data-testid="admin-tab-ai"]').click();
    await page.locator('[data-testid="admin-ai-config-tab"]').waitFor({ timeout: 10_000 });
    await page.waitForTimeout(400);

    // 1. Capture desktop 1440px screenshots across the scrollable AdminAiConfigTab
    const shotTop = path.join(OUT_DIR, `${PHASE}-01-admin-top.png`);
    await page.screenshot({ path: shotTop });
    report.screenshots.push(shotTop);

    // Scroll to LLM & Voice/STT sections
    await page.locator('[data-testid="admin-ai-llm-provider"]').scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
    const shotMid = path.join(OUT_DIR, `${PHASE}-02-admin-llm-speech.png`);
    await page.screenshot({ path: shotMid });
    report.screenshots.push(shotMid);

    await page.locator('[data-testid="admin-ai-tts-voice"]').scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
    const shotSpeech = path.join(OUT_DIR, `${PHASE}-03-admin-speech-integrations.png`);
    await page.screenshot({ path: shotSpeech });
    report.screenshots.push(shotSpeech);

    // 2. Measure layout across viewports
    const viewports = [
      { name: "1440x920", width: 1440, height: 920, isDesktop: true },
      { name: "1280x800", width: 1280, height: 800, isDesktop: true },
      { name: "1024x768", width: 1024, height: 768, isDesktop: true },
      { name: "768x900", width: 768, height: 900, isDesktop: false },
      { name: "390x844", width: 390, height: 844, isDesktop: false },
    ];

    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(180);
      const res = await measureLayoutIssues(page, '[data-testid="admin-ai-config-tab"]', {
        isDesktop: vp.isDesktop,
      });
      report.viewports[vp.name] = res.issues;
      if (vp.name === "1280x800") {
        await page.locator('[data-testid="admin-ai-jira-url"]').scrollIntoViewIfNeeded();
        await page.waitForTimeout(100);
        const shot1280 = path.join(OUT_DIR, `${PHASE}-03b-admin-1280-integrations.png`);
        await page.screenshot({ path: shot1280 });
        report.screenshots.push(shot1280);
      }
      if (vp.name === "1024x768") {
        await page.locator('[data-testid="admin-ai-tts-voice"]').scrollIntoViewIfNeeded();
        await page.waitForTimeout(100);
        const shot1024 = path.join(OUT_DIR, `${PHASE}-04-admin-1024.png`);
        await page.screenshot({ path: shot1024 });
        report.screenshots.push(shot1024);
      }
      if (vp.name === "390x844") {
        await page.evaluate(() => {
          document.querySelector('[data-testid="admin-ai-config-tab"]')?.scrollIntoView({ block: "start" });
        });
        await page.waitForTimeout(100);
        const shotMobile = path.join(OUT_DIR, `${PHASE}-05-admin-390.png`);
        await page.screenshot({ path: shotMobile });
        report.screenshots.push(shotMobile);
      }
    }

    // Back to 1440x920 for text-editing stability checks
    await page.setViewportSize({ width: 1440, height: 920 });
    await page.waitForTimeout(150);

    // 3. Test text-editing layout stability (does editing text break/jump blocks?)
    const textTests = [
      {
        name: "ttsVoice (current/ru_m5 -> custom -> long -> preset)",
        sel: '[data-testid="admin-ai-tts-voice"]',
        values: [
          "ru_m5",
          "ru_m",
          "ru-RU-DmitryNeural",
          "ru-RU-DmitryNeura",
          "custom-very-long-voice-identifier-for-testing-overflow-behavior-1234567890",
          "",
          "ru_m5",
        ],
      },
      {
        name: "serverSttModel (preset -> custom -> long -> preset)",
        sel: '[data-testid="admin-ai-server-stt-model"]',
        values: [
          "gigaam-v3-e2e-ctc",
          "gigaam-v3-e2e-ct",
          "org/very-long-whisper-stt-model-identifier-v3-turbo-quantized-int8-extra",
          "",
          "gigaam-v3-e2e-ctc",
        ],
      },
      {
        name: "agentName (empty -> long 60-char name -> normal)",
        sel: '[data-testid="admin-ai-agent-name"]',
        values: [
          "",
          "СуперДлинноеИмяИИАгентаПлюшкинБезПробеловДляПроверкиВерстки1234567890",
          "Плюшкин",
        ],
      },
      {
        name: "wakeWords (short -> very long list)",
        sel: '[data-testid="admin-ai-wake-words"]',
        values: [
          "плюшкин",
          "плюшкин, плюшкина, плюшкину, плюшкиным, плюшкине, плюшка, плюшки, плюшке, пюшкин, клюшкин, люшкин, ассистент, бот",
        ],
      },
      {
        name: "jiraBaseUrl (long URL)",
        sel: '[data-testid="admin-ai-jira-url"]',
        values: [
          "https://jira-enterprise-internal-prod-cluster.corp.very-long-domain.example.com/jira",
          "",
        ],
      },
    ];

    // Also test agentName & wakeWords inputs by fallback selector if data-testid doesn't exist yet
    for (const t of textTests) {
      let selector = t.sel;
      if ((await page.locator(selector).count()) === 0 && t.name.startsWith("agentName")) {
        selector = 'label:has-text("Имя бота") input';
      }
      if ((await page.locator(selector).count()) === 0 && t.name.startsWith("wakeWords")) {
        selector = 'label:has-text("Ключевые слова") input, label:has-text("Ключевые слова") textarea';
      }
      const res = await testTextEditStability(
        page,
        '[data-testid="admin-ai-config-tab"]',
        selector,
        t.values,
        t.name,
      );
      report.textEditStability.push(res);
    }

    // Also test typing inside ModelProxy / OpenAI-compatible LLM fields
    const providerSelect = page.locator('[data-testid="admin-ai-llm-provider"]');
    const initialProvider = await providerSelect.inputValue();
    await providerSelect.selectOption("openai_compatible");
    await page.waitForTimeout(100);
    report.textEditStability.push(
      await testTextEditStability(
        page,
        '[data-testid="admin-ai-config-tab"]',
        '[data-testid="admin-ai-llm-fast-model"]',
        [
          "openai/very-long-model-name-with-provider-prefix-and-version-tag-2026-12-11",
          "",
        ],
        "llmFastModel (long string)",
      ),
    );

    // 4. Test switching every LLM provider & checking layout
    const providers = [
      "modelproxy",
      "openai_compatible",
      "openrouter",
      "oauth_subscription",
      "anthropic",
      "gemini",
      "local_heuristic",
    ];
    for (const p of providers) {
      await providerSelect.selectOption(p);
      await page.waitForTimeout(100);
      const res = await measureLayoutIssues(page, '[data-testid="admin-ai-config-tab"]', {
        isDesktop: true,
      });
      report.providerSwitchIssues[p] = res.issues;
    }
    await providerSelect.selectOption(initialProvider);

    // 5. Also check PlushkinDrawer inside an actual meeting!
    let meetingSlug = useMockApi ? "ux-audit-room" : null;
    if (!useMockApi) {
      const createMeeting = await apiJson("/api/v1/meetings", {
        method: "POST",
        token,
        body: { title: "UX Audit Plushkin Drawer", participantIds: [] },
      });
      if (!createMeeting.ok || !createMeeting.data?.meeting?.inviteSlug) {
        report.drawerIssues.push({
          type: "meeting_create_failed",
          target: "POST /api/v1/meetings",
          detail: `status=${createMeeting.status} body=${JSON.stringify(createMeeting.data).slice(0, 150)}`,
        });
      } else {
        meetingSlug = createMeeting.data.meeting.inviteSlug;
      }
    }
    if (meetingSlug) {
      await page.goto(`${WEB_URL}/m/${meetingSlug}`, { waitUntil: "domcontentloaded" });
      const joinBtn = page.locator('[data-testid="prejoin-join"]').first();
      if (await joinBtn.waitFor({ state: "visible", timeout: 10_000 }).then(() => true).catch(() => false)) {
        await joinBtn.click();
      }
      const togglePlushkin = page.locator('[data-testid="toggle-plushkin-btn"]');
      if (await togglePlushkin.waitFor({ state: "visible", timeout: 15_000 }).then(() => true).catch(() => false)) {
        await togglePlushkin.click();
        await page.locator('[data-testid="plushkin-drawer"]').waitFor({ state: "visible", timeout: 5000 });
        await page.waitForTimeout(300);

        const drawerAudit = await measureLayoutIssues(page, '[data-testid="plushkin-drawer"]', {
          isDesktop: true,
        });
        report.drawerIssues = drawerAudit.issues;

        // Test typing long text in Plushkin command input
        const drawerTextTest = await testTextEditStability(
          page,
          '[data-testid="plushkin-drawer"]',
          '[data-testid="plushkin-command-input"]',
          [
            "Плюшкин, проверь пожалуйста",
            "Плюшкин, это очень длинная команда без переносов чтобы проверить не ломается ли композер и панель: https://jira.company.local/browse/LSM-1234567890-super-long-slug-without-spaces",
            "",
          ],
          "plushkinDrawerCommandInput",
        );
        report.drawerTextEditStability.push(drawerTextTest);

        const shotDrawer = path.join(OUT_DIR, `${PHASE}-06-meeting-drawer.png`);
        await page.screenshot({ path: shotDrawer });
        report.screenshots.push(shotDrawer);

        // Also test Heartbeat expand/collapse toggle if visible
        const expandBtn = page.locator('[data-testid="plushkin-heartbeat-card"] button').first();
        if (await expandBtn.isVisible().catch(() => false)) {
          await expandBtn.click();
          await page.waitForTimeout(100);
          const expandedAudit = await measureLayoutIssues(page, '[data-testid="plushkin-drawer"]', {
            isDesktop: true,
          });
          report.drawerIssues.push(...expandedAudit.issues);
          await expandBtn.click();
        }
      } else {
        await page.screenshot({ path: path.join(OUT_DIR, `${PHASE}-debug-drawer.png`) });
        report.drawerIssues.push({
          type: "drawer_open_timeout",
          target: "toggle-plushkin-btn",
          detail: `url=${page.url()}`,
        });
      }
    }

    // Tally issues
    let total = 0;
    for (const list of Object.values(report.viewports)) total += list.length;
    for (const t of report.textEditStability) total += t.shifts.length;
    for (const list of Object.values(report.providerSwitchIssues)) total += list.length;
    total += report.drawerIssues.length;
    for (const t of report.drawerTextEditStability) total += t.shifts.length;
    report.totalIssues = total;

    const reportPath = path.join(OUT_DIR, `${PHASE}-report.json`);
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    if (total > 0 && process.env.STRICT === "1") {
      process.exitCode = 1;
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (holdServer) holdServer.close();
    if (adminId) {
      try {
        psql(`DELETE FROM users WHERE id = '${adminId}';`);
      } catch {
        // ignore cleanup errors
      }
    }
  }
}

main().catch((err) => {
  console.error("UX AUDIT ERROR:", err);
  process.exit(1);
});
