#!/usr/bin/env node
/**
 * E2E verification for Admin Panel (Users/RBAC/Blocking/Quotas/Audit)
 * and Post-meeting AI Agent Webhooks (call.ended, recording.ready, retries, signed download).
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { chromium } from "playwright-core";

const require = createRequire(import.meta.url);
const { SignJWT } = require("./../apps/api/node_modules/jose");
const { PutObjectCommand, S3Client } = require("./../apps/api/node_modules/@aws-sdk/client-s3");

const API_URL = process.env.API_URL || "http://localhost:4000";
const WEB_URL = process.env.WEB_URL || "http://localhost:5173";
const AGENT_URL = process.env.AGENT_URL || "http://localhost:4100";
const CHROME_PATH =
  process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SCREENSHOT_DIR =
  process.env.SCREENSHOT_DIR ||
  path.resolve(
    process.env.ARTIFACT_DIR || "tmp-e2e-artifacts/admin-webhooks",
  );

fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

// Read minimal .env values for LiveKit webhook signing & SeaweedFS upload
const envText = fs.existsSync(".env") ? fs.readFileSync(".env", "utf8") : "";
function readEnv(key, fallback) {
  const m = envText.match(new RegExp(`^${key}=(.*)$`, "m"));
  return (process.env[key] ?? (m ? m[1].trim() : fallback)).replace(/^["']|["']$/g, "");
}

const LIVEKIT_API_KEY = readEnv("LIVEKIT_API_KEY", "devkey");
const LIVEKIT_API_SECRET = readEnv("LIVEKIT_API_SECRET", "devsecret_change_me_in_production_32chars");
const S3_ENDPOINT = readEnv("S3_ENDPOINT", "http://localhost:8333");
const S3_BUCKET = readEnv("S3_BUCKET", "lsm-comms");
const S3_ACCESS_KEY = readEnv("S3_ACCESS_KEY", "lsm_minio");
const S3_SECRET_KEY = readEnv("S3_SECRET_KEY", "lsm_minio_secret_change_me");

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

function psql(sql) {
  return execFileSync(
    "docker",
    ["exec", "lsm-postgres", "psql", "-q", "-U", "lsm", "-d", "lsm_comms", "-t", "-A", "-c", sql],
    { encoding: "utf8" },
  )
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)[0] ?? "";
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

async function signLivekitWebhook(rawBody) {
  const sha256 = createHash("sha256").update(rawBody).digest("base64");
  const key = new TextEncoder().encode(LIVEKIT_API_SECRET);
  return new SignJWT({ sha256 })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(LIVEKIT_API_KEY)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(key);
}

async function main() {
  const report = {
    startedAt: new Date().toISOString(),
    checks: {},
    screenshots: [],
    consoleErrors: [],
  };

  const tag = Date.now().toString().slice(-6);
  const adminEmail = `admin.e2e.${tag}@lsm.local`;
  const empEmail = `emp.e2e.${tag}@lsm.local`;
  const password = "StrongPassword123!";

  // 1. Register two users & promote the first to admin in DB
  const regAdmin = await apiJson("/api/v1/auth/register", {
    method: "POST",
    body: { email: adminEmail, password, displayName: `Админ E2E ${tag}` },
  });
  assert(regAdmin.ok, `Register admin failed: ${regAdmin.status} ${JSON.stringify(regAdmin.data)}`);
  const adminId = regAdmin.data.user.id;
  psql(`UPDATE users SET role = 'admin' WHERE id = '${adminId}';`);

  // Re-login to get fresh admin token
  const loginAdmin = await apiJson("/api/v1/auth/login", {
    method: "POST",
    body: { email: adminEmail, password },
  });
  assert(loginAdmin.ok && loginAdmin.data.user.role === "admin", "Admin login failed");
  const adminToken = loginAdmin.data.token;

  const regEmp = await apiJson("/api/v1/auth/register", {
    method: "POST",
    body: { email: empEmail, password, displayName: `Сотрудник E2E ${tag}` },
  });
  assert(regEmp.ok, `Register employee failed: ${regEmp.status}`);
  const empId = regEmp.data.user.id;
  let empToken = regEmp.data.token;

  // 2. RBAC check: employee must receive 403 on /api/v1/admin/*
  const rbacRes = await apiJson("/api/v1/admin/overview", { token: empToken });
  assert(rbacRes.status === 403, `Expected 403 for employee on admin overview, got ${rbacRes.status}`);
  report.checks.rbac = { employeeDenied403: true };

  // 3. Self-block guard
  const selfBlock = await apiJson(`/api/v1/admin/users/${adminId}`, {
    method: "PATCH",
    token: adminToken,
    body: { isBlocked: true },
  });
  assert(selfBlock.status === 400, `Self-block must return 400, got ${selfBlock.status}`);
  report.checks.selfBlockGuard = { rejected400: true };

  // 4. Role change + Block / Instant JWT invalidation / Unblock
  const promoteRes = await apiJson(`/api/v1/admin/users/${empId}`, {
    method: "PATCH",
    token: adminToken,
    body: { role: "admin" },
  });
  assert(promoteRes.ok && promoteRes.data.user.role === "admin", "Role promote failed");

  // Live role should immediately apply on existing JWT!
  const empNowAdminRes = await apiJson("/api/v1/admin/overview", { token: empToken });
  assert(empNowAdminRes.ok, `Expected live promoted role to allow admin access, got ${empNowAdminRes.status}`);

  const demoteRes = await apiJson(`/api/v1/admin/users/${empId}`, {
    method: "PATCH",
    token: adminToken,
    body: { role: "employee" },
  });
  assert(demoteRes.ok && demoteRes.data.user.role === "employee", "Role demote failed");

  const blockRes = await apiJson(`/api/v1/admin/users/${empId}`, {
    method: "PATCH",
    token: adminToken,
    body: { isBlocked: true, blockedReason: "Проверка E2E блокировки" },
  });
  assert(blockRes.ok && blockRes.data.user.isBlocked === true, "Block user failed");

  // Existing JWT must be rejected immediately (401)
  const blockedMe = await apiJson("/api/v1/auth/me", { token: empToken });
  assert(blockedMe.status === 401, `Blocked user JWT must get 401, got ${blockedMe.status}`);

  // Fresh login must be rejected with 403 + reason
  const blockedLogin = await apiJson("/api/v1/auth/login", {
    method: "POST",
    body: { email: empEmail, password },
  });
  assert(
    blockedLogin.status === 403 &&
      String(blockedLogin.data.error || "").includes("Проверка E2E блокировки"),
    `Blocked user login must get 403 with reason, got ${blockedLogin.status} ${JSON.stringify(blockedLogin.data)}`,
  );

  // Unblock and verify access restored
  const unblockRes = await apiJson(`/api/v1/admin/users/${empId}`, {
    method: "PATCH",
    token: adminToken,
    body: { isBlocked: false },
  });
  assert(unblockRes.ok && unblockRes.data.user.isBlocked === false, "Unblock failed");
  const unblockedLogin = await apiJson("/api/v1/auth/login", {
    method: "POST",
    body: { email: empEmail, password },
  });
  assert(unblockedLogin.ok, "Unblocked user login failed");
  empToken = unblockedLogin.data.token;
  report.checks.userManagement = {
    liveRolePromotion: true,
    blockInvalidatesJwt: true,
    blockDeniesLogin403: true,
    unblockRestoresLogin: true,
  };

  // 5. Quotas & Recording Policy enforcement
  const prevSettingsRes = await apiJson("/api/v1/admin/settings", { token: adminToken });
  assert(prevSettingsRes.ok, "Get admin settings failed");
  const prevSettings = prevSettingsRes.data.settings;

  const setTightQuota = await apiJson("/api/v1/admin/settings", {
    method: "PATCH",
    token: adminToken,
    body: { maxAttachmentMb: 1, allowAudioVideoRecording: false },
  });
  assert(
    setTightQuota.ok &&
      setTightQuota.data.settings.maxAttachmentMb === 1 &&
      setTightQuota.data.settings.allowAudioVideoRecording === false,
    "Updating system settings failed",
  );

  // Create DM and try uploading a 1.5 MiB file -> must fail with 413
  const dmRes = await apiJson("/api/v1/conversations/dm", {
    method: "POST",
    token: empToken,
    body: { targetUserId: adminId },
  });
  assert(dmRes.ok, `DM create failed: ${dmRes.status}`);
  const dmId = dmRes.data.conversation.id;

  const bigBuf = Buffer.alloc(1.5 * 1024 * 1024, 0x41);
  const form = new FormData();
  form.append("file", new Blob([bigBuf], { type: "application/octet-stream" }), "oversize.bin");
  const uploadRes = await fetch(`${API_URL}/api/v1/conversations/${dmId}/attachments`, {
    method: "POST",
    headers: { authorization: `Bearer ${empToken}` },
    body: form,
  });
  assert(uploadRes.status === 413, `Expected 413 for >1MB file under 1MB quota, got ${uploadRes.status}`);

  // Create meeting and verify audio_video recording is blocked (403)
  const meetRes = await apiJson("/api/v1/meetings", {
    method: "POST",
    token: adminToken,
    body: { title: `Встреча E2E Webhooks ${tag}` },
  });
  assert(meetRes.ok, `Create meeting failed: ${meetRes.status}`);
  const meeting = meetRes.data.meeting;

  const blockedRecRes = await apiJson(`/api/v1/meetings/${meeting.id}/recording/start`, {
    method: "POST",
    token: adminToken,
    body: { mode: "audio_video" },
  });
  assert(
    blockedRecRes.status === 403,
    `Expected 403 when allowAudioVideoRecording=false, got ${blockedRecRes.status}`,
  );

  // Restore original settings
  await apiJson("/api/v1/admin/settings", {
    method: "PATCH",
    token: adminToken,
    body: {
      maxAttachmentMb: prevSettings.maxAttachmentMb,
      defaultUserStorageQuotaMb: prevSettings.defaultUserStorageQuotaMb,
      globalStorageQuotaGb: prevSettings.globalStorageQuotaGb,
      allowAudioVideoRecording: prevSettings.allowAudioVideoRecording,
      maxRecordingDurationMinutes: prevSettings.maxRecordingDurationMinutes,
    },
  });
  report.checks.quotasAndPolicies = {
    attachmentOverQuota413: true,
    audioVideoRecordingDisabled403: true,
    settingsRestored: true,
  };

  // 6. Post-meeting webhooks: invite mock-assistant, simulate 1 failure -> verify auto retry on call.ended
  const agentsRes = await apiJson("/api/v1/agents", { token: adminToken });
  assert(agentsRes.ok && agentsRes.data.agents.length > 0, "No registered mock AI agent found");
  const mockAgent =
    agentsRes.data.agents.find((a) => a.slug === "mock-assistant") || agentsRes.data.agents[0];

  const inviteRes = await apiJson(`/api/v1/meetings/${meeting.id}/agents/${mockAgent.id}/invite`, {
    method: "POST",
    token: adminToken,
    body: { mode: "passive_notetaker" },
  });
  assert(inviteRes.ok, `Invite mock agent failed: ${inviteRes.status} ${JSON.stringify(inviteRes.data)}`);

  // Simulate 1 transient 503 on mock agent /events to prove retry queue works!
  const failNextRes = await fetch(`${AGENT_URL}/debug/fail-next`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ count: 1 }),
  });
  assert(failNextRes.ok, "Failed to arm simulated failure on mock-ai-agent");

  const endRes = await apiJson(`/api/v1/meetings/${meeting.id}/end`, {
    method: "POST",
    token: adminToken,
  });
  assert(endRes.ok && endRes.data.status === "ended", `End meeting failed: ${endRes.status}`);

  // Immediately after end, call.ended delivery should be pending (attempts=1, HTTP 503)
  const whAfterEnd = await apiJson("/api/v1/admin/webhooks?event=call.ended", { token: adminToken });
  const callEndedDeliveryInitial = whAfterEnd.data.deliveries.find(
    (d) => d.callSessionId === meeting.id && d.event === "call.ended",
  );
  assert(callEndedDeliveryInitial, "call.ended delivery row not found");
  assert(
    callEndedDeliveryInitial.status === "pending" && callEndedDeliveryInitial.attempts === 1,
    `Expected pending with 1 attempt after 503, got ${JSON.stringify(callEndedDeliveryInitial)}`,
  );

  // Wait up to 8s for background retry dispatcher to deliver call.ended
  let callEndedDelivered = null;
  for (let i = 0; i < 16; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const whPoll = await apiJson("/api/v1/admin/webhooks?event=call.ended", { token: adminToken });
    const row = whPoll.data.deliveries.find((d) => d.id === callEndedDeliveryInitial.id);
    if (row && row.status === "delivered") {
      callEndedDelivered = row;
      break;
    }
  }
  assert(
    callEndedDelivered && callEndedDelivered.attempts >= 2,
    `Expected call.ended auto-retry delivery within 8s, last state: ${JSON.stringify(callEndedDelivered)}`,
  );

  // 7. recording.ready webhook via signed LiveKit egress_ended + signed download URL verification
  const s3 = new S3Client({
    endpoint: S3_ENDPOINT,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: S3_ACCESS_KEY, secretAccessKey: S3_SECRET_KEY },
  });
  const testAudioBytes = Buffer.from(`ID3-LSM-E2E-RECORDING-${tag}-PAYLOAD-${"X".repeat(2048)}`);
  const recS3Key = `recordings/${meeting.id}/e2e-${tag}.mp3`;
  await s3.send(
    new PutObjectCommand({
      Bucket: S3_BUCKET,
      Key: recS3Key,
      Body: testAudioBytes,
      ContentType: "audio/mpeg",
    }),
  );

  const fakeEgressId = `EG_E2E_${tag}`;
  const insertedRecId = psql(
    `INSERT INTO recordings (call_session_id, egress_id, mode, status, s3_key, started_by_id) VALUES ('${meeting.id}', '${fakeEgressId}', 'audio_only', 'active', '${recS3Key}', '${adminId}') RETURNING id;`,
  );
  assert(insertedRecId.length > 10, `Failed to insert test recording row: ${insertedRecId}`);

  const lkPayload = JSON.stringify({
    event: "egress_ended",
    egressInfo: {
      egressId: fakeEgressId,
      status: 3, // EGRESS_COMPLETE
    },
  });
  const lkJwt = await signLivekitWebhook(lkPayload);
  const lkHookRes = await fetch(`${API_URL}/api/v1/webhooks/livekit`, {
    method: "POST",
    headers: {
      "content-type": "application/webhook+json",
      authorization: lkJwt,
    },
    body: lkPayload,
  });
  assert(lkHookRes.ok, `LiveKit egress_ended webhook failed: ${lkHookRes.status}`);

  // Poll mock-ai-agent /debug/events for both call.ended and recording.ready
  let receivedCallEnded = null;
  let receivedRecordingReady = null;
  for (let i = 0; i < 12; i++) {
    const evRes = await fetch(`${AGENT_URL}/debug/events`);
    const evData = await evRes.json();
    receivedCallEnded = evData.events.find(
      (e) => e.event === "call.ended" && e.payload.meetingId === meeting.id,
    );
    receivedRecordingReady = evData.events.find(
      (e) => e.event === "recording.ready" && e.payload.recordingId === insertedRecId,
    );
    if (receivedCallEnded && receivedRecordingReady) break;
    await new Promise((r) => setTimeout(r, 400));
  }
  assert(receivedCallEnded, "mock-ai-agent did not receive call.ended");
  assert(receivedRecordingReady, "mock-ai-agent did not receive recording.ready");
  assert(
    typeof receivedRecordingReady.payload.downloadUrl === "string" &&
      receivedRecordingReady.payload.downloadUrl.includes(`/api/v1/connector/recordings/${insertedRecId}/download`),
    "recording.ready downloadUrl missing or malformed",
  );

  // Download recording via signed URL from webhook payload & verify exact bytes
  const dlRes = await fetch(receivedRecordingReady.payload.downloadUrl);
  assert(dlRes.ok, `Signed recording download failed: HTTP ${dlRes.status}`);
  const downloadedBuf = Buffer.from(await dlRes.arrayBuffer());
  assert(
    downloadedBuf.equals(testAudioBytes),
    `Downloaded recording bytes mismatch (${downloadedBuf.length} vs ${testAudioBytes.length})`,
  );

  // Tampered download token must fail with 401
  const badDlRes = await fetch(
    `${API_URL}/api/v1/connector/recordings/${insertedRecId}/download?token=invalid.jwt.token`,
  );
  assert(badDlRes.status === 401, `Tampered download token must get 401, got ${badDlRes.status}`);

  report.checks.postMeetingWebhooks = {
    callEndedAutoRetryDelivered: true,
    callEndedAttempts: callEndedDelivered.attempts,
    recordingReadyDelivered: true,
    signedDownloadBytesVerified: downloadedBuf.length,
    tamperedTokenRejected401: true,
  };

  // 8. Browser UI verification (Playwright) — Admin Panel tabs & screenshots
  const browser = await chromium.launch({
    executablePath: fs.existsSync(CHROME_PATH) ? CHROME_PATH : undefined,
    headless: true,
  });

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.on("console", (msg) => {
      if (msg.type() === "error") report.consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      report.consoleErrors.push(err.message);
    });

    await page.goto(WEB_URL, { waitUntil: "networkidle" });
    await page.evaluate((tok) => {
      localStorage.setItem("lsm_comms_token", tok);
    }, adminToken);
    await page.reload({ waitUntil: "networkidle" });

    // Open Admin Panel via header button
    await page.getByTestId("nav-tab-admin").waitFor({ state: "visible", timeout: 15000 });
    await page.getByTestId("nav-tab-admin").click();
    await page.getByTestId("admin-panel").waitFor({ state: "visible", timeout: 10000 });
    await page.getByTestId(`admin-user-row-${empId}`).waitFor({ state: "visible", timeout: 10000 });

    const shotUsers = path.join(SCREENSHOT_DIR, "01-admin-users.png");
    await page.screenshot({ path: shotUsers });
    report.screenshots.push(shotUsers);

    // Tab: Quotas & Policies
    await page.getByTestId("admin-tab-quotas").click();
    await page.getByTestId("admin-setting-max-attachment-mb").waitFor({ state: "visible" });
    const shotQuotas = path.join(SCREENSHOT_DIR, "02-admin-quotas.png");
    await page.screenshot({ path: shotQuotas });
    report.screenshots.push(shotQuotas);

    // Tab: Audit Logs
    await page.getByTestId("admin-tab-audit").click();
    await page.waitForSelector("text=admin.user_blocked", { timeout: 10000 });
    const shotAudit = path.join(SCREENSHOT_DIR, "03-admin-audit.png");
    await page.screenshot({ path: shotAudit });
    report.screenshots.push(shotAudit);

    // Tab: AI Agents & Webhooks
    await page.getByTestId("admin-tab-webhooks").click();
    await page.waitForSelector("text=call.ended", { timeout: 10000 });
    await page.waitForSelector("text=recording.ready", { timeout: 10000 });
    const shotWebhooks = path.join(SCREENSHOT_DIR, "04-admin-webhooks.png");
    await page.screenshot({ path: shotWebhooks });
    report.screenshots.push(shotWebhooks);

    // Verify employee does NOT see Admin button
    await page.evaluate((tok) => {
      localStorage.setItem("lsm_comms_token", tok);
    }, empToken);
    await page.reload({ waitUntil: "networkidle" });
    await page.getByTestId("nav-tab-chats").waitFor({ state: "visible", timeout: 10000 });
    const adminBtnCount = await page.getByTestId("nav-tab-admin").count();
    assert(adminBtnCount === 0, `Employee must not see admin button, found ${adminBtnCount}`);

    report.checks.uiVerification = {
      adminUsersTabOk: true,
      adminQuotasTabOk: true,
      adminAuditTabShowsEvents: true,
      adminWebhooksTabShowsPostMeetingEvents: true,
      employeeAdminButtonHidden: true,
    };
  } finally {
    await browser.close();
  }

  report.finishedAt = new Date().toISOString();
  report.ok = report.consoleErrors.length === 0;
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
