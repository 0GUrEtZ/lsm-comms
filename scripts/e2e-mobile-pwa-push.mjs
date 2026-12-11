#!/usr/bin/env node
/**
 * E2E verification for Mobile PWA + Web Push (VAPID) + Mobile Responsive UI.
 * Runs against the live local API (http://localhost:4000) and Web (http://localhost:5173).
 */
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const API_URL = process.env.API_URL || "http://localhost:4000";
const WEB_URL = process.env.WEB_URL || "http://localhost:5173";
const CHROME_PATH =
  process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SCREENSHOT_DIR =
  process.env.SCREENSHOT_DIR || path.resolve("tmp/e2e-mobile-pwa-screenshots");

fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

async function apiJson(urlPath, { method = "GET", token, body } = {}) {
  const res = await fetch(`${API_URL}${urlPath}`, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

async function main() {
  const report = {
    startedAt: new Date().toISOString(),
    checks: {},
    screenshots: [],
    consoleErrors: [],
  };

  // 1. Check VAPID public key endpoint
  const vapidRes = await apiJson("/api/v1/push/vapid-public-key");
  assert(vapidRes.ok, `GET /api/v1/push/vapid-public-key failed: ${vapidRes.status}`);
  assert(vapidRes.data.enabled === true, "VAPID must be enabled");
  assert(
    typeof vapidRes.data.publicKey === "string" && vapidRes.data.publicKey.length > 40,
    "VAPID publicKey must be a valid base64url key",
  );
  report.checks.vapidConfig = { enabled: true, keyPrefix: vapidRes.data.publicKey.slice(0, 14) };

  // 2. Check PWA static assets on live Web server
  const manifestRes = await fetch(`${WEB_URL}/manifest.webmanifest`);
  assert(manifestRes.ok, `manifest.webmanifest HTTP ${manifestRes.status}`);
  const manifest = await manifestRes.json();
  assert(manifest.display === "standalone", "manifest display must be standalone");
  assert(Array.isArray(manifest.icons) && manifest.icons.length >= 2, "manifest icons required");

  for (const iconPath of ["/icon-192.png", "/icon-512.png", "/apple-touch-icon.png"]) {
    const iconRes = await fetch(`${WEB_URL}${iconPath}`);
    assert(iconRes.ok, `${iconPath} HTTP ${iconRes.status}`);
    assert(
      (iconRes.headers.get("content-type") || "").includes("image/png"),
      `${iconPath} must be image/png`,
    );
  }

  const swRes = await fetch(`${WEB_URL}/sw.js`);
  assert(swRes.ok, `sw.js HTTP ${swRes.status}`);
  const swText = await swRes.text();
  assert(swText.includes("incoming_call") && swText.includes("call_ended"), "sw.js call handlers");
  assert(swText.includes("notificationclick"), "sw.js notificationclick handler");
  report.checks.pwaAssets = { manifestName: manifest.name, iconsOk: true, swOk: true };

  // 3. Register two users & test Push Subscriptions CRUD + Preferences
  const tag = Date.now().toString().slice(-6);
  const password = "Password123!";
  const aliceEmail = `pwa_alice_${tag}@lsm.local`;
  const bobEmail = `pwa_bob_${tag}@lsm.local`;

  const aliceReg = await apiJson("/api/v1/auth/register", {
    method: "POST",
    body: { email: aliceEmail, password, displayName: `Алиса PWA ${tag}` },
  });
  assert(aliceReg.ok, `register Alice failed: ${aliceReg.status}`);
  const aliceToken = aliceReg.data.token;

  const bobReg = await apiJson("/api/v1/auth/register", {
    method: "POST",
    body: { email: bobEmail, password, displayName: `Боб PWA ${tag}` },
  });
  assert(bobReg.ok, `register Bob failed: ${bobReg.status}`);
  const bobToken = bobReg.data.token;
  const bobUser = bobReg.data.user;

  // Create push subscription for Alice
  const fakeEndpoint = `https://example.com/sub/${tag}`;
  const subCreate = await apiJson("/api/v1/push/subscriptions", {
    method: "POST",
    token: aliceToken,
    body: {
      endpoint: fakeEndpoint,
      keys: {
        p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
        auth: "tBHItJI5svbpez7KI4CCXg",
      },
      deviceLabel: "iPhone 15 • Safari PWA",
      notifyMessages: true,
      notifyCalls: true,
      notifyMail: true,
      privacyHideContent: false,
    },
  });
  assert(subCreate.status === 201, `create push sub expected 201, got ${subCreate.status}`);
  const subId = subCreate.data.subscription.id;

  // List subscriptions
  const subList = await apiJson("/api/v1/push/subscriptions", { token: aliceToken });
  assert(subList.ok && subList.data.subscriptions.length === 1, "list push subs must return 1 item");

  // Patch preferences
  const subPatch = await apiJson(`/api/v1/push/subscriptions/${subId}`, {
    method: "PATCH",
    token: aliceToken,
    body: { privacyHideContent: true, notifyMail: false },
  });
  assert(subPatch.ok, `patch push sub failed: ${subPatch.status}`);
  assert(subPatch.data.subscription.privacyHideContent === true, "privacyHideContent must be true");
  assert(subPatch.data.subscription.notifyMail === false, "notifyMail must be false");

  // Trigger test push (example.com returns 405 on POST so delivery fails cleanly without removing subscription)
  const testPush = await apiJson("/api/v1/push/test", { method: "POST", token: aliceToken });
  assert(testPush.ok && testPush.data.result.attempted === 1, "test push attempted=1");

  // Create DM between Alice and Bob and send a message (exercises message push path)
  const dmRes = await apiJson("/api/v1/conversations/dm", {
    method: "POST",
    token: aliceToken,
    body: { targetUserId: bobUser.id },
  });
  assert(dmRes.ok, `create DM failed: ${dmRes.status}`);
  const dmId = dmRes.data.conversation.id;

  const msgRes = await apiJson(`/api/v1/conversations/${dmId}/messages`, {
    method: "POST",
    token: bobToken,
    body: { type: "text", content: "Привет с мобильного теста!" },
  });
  assert(msgRes.ok, `send DM message failed: ${msgRes.status}`);

  // Start & cancel direct call (exercises call push pulse + call_ended push cleanup)
  const callStart = await apiJson(`/api/v1/conversations/${dmId}/call`, {
    method: "POST",
    token: bobToken,
    body: { withVideo: false },
  });
  assert(callStart.ok, `start call failed: ${callStart.status}`);
  const callId = callStart.data.call.callId;

  const callEnd = await apiJson(`/api/v1/calls/${callId}/end`, {
    method: "POST",
    token: bobToken,
  });
  assert(callEnd.ok, `end call failed: ${callEnd.status}`);

  report.checks.pushApiCrudAndTriggers = {
    createdSubId: subId,
    patchedPrivacy: true,
    testPushAttempted: testPush.data.result.attempted,
    dmPushTriggered: true,
    callPushAndEndTriggered: true,
  };

  // 4. Mobile Browser Verification (390x844 viewport)
  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ["--no-sandbox"],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const page = await context.newPage();
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        report.consoleErrors.push(msg.text());
      }
    });
    page.on("pageerror", (err) => {
      report.consoleErrors.push(err.message);
    });

    // Inject token and open app
    await page.goto(WEB_URL, { waitUntil: "networkidle" });
    await page.evaluate((tok) => {
      localStorage.setItem("lsm_comms_token", tok);
    }, aliceToken);
    await page.reload({ waitUntil: "networkidle" });

    // Wait for mobile bottom nav and chat list
    const bottomNav = page.getByTestId("mobile-bottom-nav");
    await bottomNav.waitFor({ state: "visible", timeout: 10000 });

    // Check Service Worker registration
    const swRegistered = await page.evaluate(async () => {
      if (!("serviceWorker" in navigator)) return false;
      const reg = await navigator.serviceWorker.ready;
      return Boolean(reg && reg.active);
    });
    assert(swRegistered, "Service Worker must be active in browser");

    // Check no horizontal overflow on chat list
    const listOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    assert(!listOverflow, "Mobile chat list must not have horizontal overflow");

    const shotList = path.join(SCREENSHOT_DIR, "01-mobile-chat-list.png");
    await page.screenshot({ path: shotList });
    report.screenshots.push(shotList);

    // Open Notification / PWA Settings Modal
    await page.getByTestId("open-push-settings-btn").click();
    const modal = page.getByTestId("notification-settings-modal");
    await modal.waitFor({ state: "visible", timeout: 5000 });
    await page.getByTestId(`push-device-${subId}`).waitFor({ state: "visible", timeout: 5000 });

    const shotModal = path.join(SCREENSHOT_DIR, "02-mobile-push-modal.png");
    await page.screenshot({ path: shotModal });
    report.screenshots.push(shotModal);

    // Close modal
    await page.getByLabel("Закрыть настройки уведомлений").click();
    await modal.waitFor({ state: "hidden", timeout: 5000 });

    // Click DM item -> should open mobile chat detail and hide bottom nav
    await page.getByTestId(`conv-item-${dmId}`).click();
    const backBtn = page.getByTestId("mobile-chat-back-btn");
    await backBtn.waitFor({ state: "visible", timeout: 5000 });
    await bottomNav.waitFor({ state: "hidden", timeout: 5000 });

    const chatOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    assert(!chatOverflow, "Mobile chat view must not have horizontal overflow");

    const shotChat = path.join(SCREENSHOT_DIR, "03-mobile-chat-open.png");
    await page.screenshot({ path: shotChat });
    report.screenshots.push(shotChat);

    // Click Back -> should return to chat list and restore bottom nav
    await backBtn.click();
    await bottomNav.waitFor({ state: "visible", timeout: 5000 });

    // Test bottom nav switching to Contacts & Meetings
    await page.getByTestId("mobile-nav-contacts").click();
    await page.waitForTimeout(400);
    await page.getByTestId("mobile-nav-meetings").click();
    await page.waitForTimeout(400);

    // Test deep-link /?openChat=<dmId>
    await page.goto(`${WEB_URL}/?openChat=${dmId}`, { waitUntil: "networkidle" });
    await page.getByTestId("mobile-chat-back-btn").waitFor({ state: "visible", timeout: 8000 });

    // Clean up push subscription via API
    const delRes = await apiJson("/api/v1/push/subscriptions", {
      method: "DELETE",
      token: aliceToken,
      body: { id: subId },
    });
    assert(delRes.ok, "delete push sub failed");
    const subListAfter = await apiJson("/api/v1/push/subscriptions", { token: aliceToken });
    assert(subListAfter.data.subscriptions.length === 0, "push subs must be empty after delete");

    report.checks.mobileUiAndSw = {
      swRegistered,
      noHorizontalOverflow: true,
      bottomNavToggle: true,
      mobileMasterDetailBack: true,
      pushSettingsModalDeviceVisible: true,
      deepLinkOpenChat: true,
      cleanupDeleted: true,
    };
  } finally {
    await browser.close();
  }

  report.finishedAt = new Date().toISOString();
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
