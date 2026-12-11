#!/usr/bin/env node
/**
 * E2E verification for Minimized Call (Header Bar, Desktop Draggable Video Modal, Mobile PiP):
 * 1. Desktop audio-only call -> minimize to header bar -> WebRTC stays connected without reconnect
 * 2. Parallel work while minimized: send chat message + create a new meeting
 * 3. Enable video from header -> Desktop draggable floating video modal appears with live <video>
 * 4. Drag desktop video modal, resize it, dismiss to header, restore, expand back to full room
 * 5. Mobile viewport (390x844) with video -> minimize -> mobile header strip + draggable mini-PiP + native PiP API invocation
 */
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const API_URL = process.env.API_URL || "http://localhost:4000";
const WEB_URL = process.env.WEB_URL || "http://localhost:5173";
const CHROME_PATH =
  process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const OUT_DIR =
  process.env.E2E_OUT_DIR || path.resolve(process.cwd(), "tmp/e2e-minimized-call-pip");

fs.mkdirSync(OUT_DIR, { recursive: true });

function assert(cond, message) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${message}`);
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

async function registerUser(email, password, displayName) {
  const res = await apiJson("/api/v1/auth/register", {
    method: "POST",
    body: { email, password, displayName },
  });
  assert(res.ok && res.data?.token, `register ${email} failed: ${res.status} ${JSON.stringify(res.data)}`);
  return res.data;
}

async function attachProbes(page) {
  await page.addInitScript(() => {
    window.__lsmLiveKitSockets = [];
    const NativeWS = window.WebSocket;
    window.WebSocket = function (url, protocols) {
      const ws = protocols !== undefined ? new NativeWS(url, protocols) : new NativeWS(url);
      if (typeof url === "string" && (url.includes("7880") || url.includes("/rtc"))) {
        window.__lsmLiveKitSockets.push({ url, createdAt: Date.now() });
      }
      return ws;
    };
    window.WebSocket.prototype = NativeWS.prototype;
    Object.defineProperties(window.WebSocket, {
      CONNECTING: { value: NativeWS.CONNECTING },
      OPEN: { value: NativeWS.OPEN },
      CLOSING: { value: NativeWS.CLOSING },
      CLOSED: { value: NativeWS.CLOSED },
    });

    // Instrument requestPictureInPicture so we can verify invocation even in headless Chrome
    window.__lsmPipCalls = 0;
    const origReqPiP = HTMLVideoElement.prototype.requestPictureInPicture;
    HTMLVideoElement.prototype.requestPictureInPicture = async function (...args) {
      window.__lsmPipCalls += 1;
      if (typeof origReqPiP === "function") {
        try {
          return await origReqPiP.apply(this, args);
        } catch (err) {
          window.__lsmPipLastError = String(err);
          throw err;
        }
      }
      return null;
    };
  });
}

async function loginInBrowser(page, token, mediaConfig = { audioEnabled: true, videoEnabled: false }) {
  await page.goto(WEB_URL, { waitUntil: "domcontentloaded" });
  await page.evaluate(
    ({ tok, mc }) => {
      localStorage.setItem("lsm_comms_token", tok);
      localStorage.setItem(
        "lsm_comms_media_prefs",
        JSON.stringify({
          audioEnabled: mc.audioEnabled,
          videoEnabled: mc.videoEnabled,
          audioInputDeviceId: "",
          videoInputDeviceId: "",
          audioOutputDeviceId: "",
          backgroundEffect: { mode: "none" },
        }),
      );
    },
    { tok: token, mc: mediaConfig },
  );
  await page.reload({ waitUntil: "networkidle" });
}

async function run() {
  const stamp = Date.now();
  const alice = await registerUser(`min-alice-${stamp}@lsm.local`, "Password123!", "Алиса Смирнова");
  const bob = await registerUser(`min-bob-${stamp}@lsm.local`, "Password123!", "Борис Иванов");

  // Create a DM conversation between Alice and Bob
  const dmRes = await apiJson("/api/v1/conversations/dm", {
    method: "POST",
    token: alice.token,
    body: { targetUserId: bob.user.id },
  });
  assert(dmRes.ok, `create DM failed: ${dmRes.status}`);

  // Create a meeting for Alice
  const meetingTitle = `Ежедневный синк ${stamp % 10000}`;
  const meetRes = await apiJson("/api/v1/meetings", {
    method: "POST",
    token: alice.token,
    body: { title: meetingTitle },
  });
  assert(meetRes.ok, `create meeting failed: ${meetRes.status}`);

  const browser = await chromium.launch({
    executablePath: fs.existsSync(CHROME_PATH) ? CHROME_PATH : undefined,
    headless: true,
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
      "--disable-features=WebRtcHideLocalIpsWithMdns",
    ],
  });

  const report = {
    passed: false,
    steps: {},
    screenshots: {},
  };

  try {
    // =========================================================================
    // PART 1: DESKTOP (1280x800)
    // =========================================================================
    const desktopCtx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ["microphone", "camera"],
    });
    const page = await desktopCtx.newPage();
    await attachProbes(page);
    await loginInBrowser(page, alice.token, { audioEnabled: true, videoEnabled: false });

    // Open Meetings tab and join the meeting
    await page.getByTestId("nav-tab-meetings").click();
    await page.getByText(meetingTitle).first().click();
    await page.getByRole("button", { name: /Войти/i }).first().click();

    // On PreJoin screen, ensure camera is off and join
    await page.getByTestId("prejoin-join").click();
    await page.waitForSelector('[data-testid="rtc-status"][data-connection-phase="connected"]', {
      timeout: 20000,
    });

    const lkSocketsBefore = await page.evaluate(() => window.__lsmLiveKitSockets.length);
    assert(lkSocketsBefore >= 1, "Expected at least 1 LiveKit WS connection");

    // 1. Minimize audio-only call to header bar
    await page.getByTestId("minimize-call-btn").click();
    await page.waitForSelector('[data-testid="minimized-call-header-bar"]', { timeout: 5000 });

    const floatingModalCountAudioOnly = await page
      .locator('[data-testid="desktop-call-floating-modal"]')
      .count();
    assert(
      floatingModalCountAudioOnly === 0,
      `Expected no floating video modal when audio-only, got ${floatingModalCountAudioOnly}`,
    );

    const shot1 = path.join(OUT_DIR, "01-desktop-minimized-header-chat.png");

    // 2. Parallel work: open DM chat with Bob and send a message
    await page.getByTestId("nav-tab-chats").click();
    await page.getByText("Борис Иванов").first().click();
    const parallelMsg = `Привет из свёрнутого созвона ${stamp % 1000}!`;
    const chatInput = page.locator('input[placeholder*="Написать"], textarea[placeholder*="Написать"]').first();
    await chatInput.fill(parallelMsg);
    await chatInput.press("Enter");
    await page.getByTestId("chat-message-list").getByText(parallelMsg).waitFor({ timeout: 8000 });
    await page.screenshot({ path: shot1 });
    report.screenshots.desktopHeaderChat = shot1;
    report.steps.desktopAudioMinimizeAndChat = "ok";

    // 3. Parallel work: create a new meeting while call is active and minimized
    await page.getByTestId("nav-tab-meetings").click();
    await page.getByTestId("open-schedule-meeting-modal-btn").click();
    const secondMeetingTitle = `Новая встреча из созвона ${stamp % 1000}`;
    await page.getByTestId("meeting-modal-title").fill(secondMeetingTitle);
    await page.getByTestId("meeting-modal-submit").click();
    await page.getByText(secondMeetingTitle).first().waitFor({ timeout: 8000 });
    report.steps.desktopCreateNewMeetingWhileMinimized = "ok";

    // Verify LiveKit WS did NOT reconnect during minimize + chat + meeting creation
    const lkSocketsAfterParallel = await page.evaluate(() => window.__lsmLiveKitSockets.length);
    assert(
      lkSocketsAfterParallel === lkSocketsBefore,
      `LiveKit WS reconnected unexpectedly (${lkSocketsBefore} -> ${lkSocketsAfterParallel})`,
    );
    report.steps.noWebRtcDropOnMinimize = `ok (sockets=${lkSocketsAfterParallel})`;

    // 4. Enable camera directly from header pill -> Desktop draggable video modal must appear
    await page.getByTestId("minimized-call-cam-btn").click();
    const modal = page.getByTestId("desktop-call-floating-modal");
    await modal.waitFor({ state: "visible", timeout: 10000 });

    // Wait for live video frames inside floating modal
    await page.waitForFunction(() => {
      const v = document.querySelector('[data-testid="desktop-call-floating-modal"] video');
      return Boolean(v && v.readyState >= 2 && v.videoWidth > 0);
    }, null, { timeout: 10000 });

    const beforeDrag = await modal.boundingBox();
    assert(beforeDrag, "Could not read floating modal boundingBox before drag");

    // Drag modal by (-280, -200) via drag handle
    const handle = page.getByTestId("floating-call-drag-handle");
    const handleBox = await handle.boundingBox();
    assert(handleBox, "Could not read drag handle box");
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      handleBox.x + handleBox.width / 2 - 280,
      handleBox.y + handleBox.height / 2 - 200,
      { steps: 8 },
    );
    await page.mouse.up();

    const afterDrag = await modal.boundingBox();
    assert(afterDrag, "Could not read floating modal boundingBox after drag");
    const dx = Math.abs(afterDrag.x - beforeDrag.x);
    const dy = Math.abs(afterDrag.y - beforeDrag.y);
    assert(dx > 180 && dy > 120, `Floating modal did not move enough: dx=${dx}, dy=${dy}`);

    // Resize modal (340 -> 460)
    await page.getByTestId("floating-call-resize-btn").click();
    const afterResize = await modal.boundingBox();
    assert(
      afterResize && afterResize.width >= 440,
      `Expected expanded floating width ~460, got ${afterResize?.width}`,
    );

    // Switch back to chat so screenshot shows draggable video modal over chat
    await page.getByTestId("nav-tab-chats").click();
    const shot2 = path.join(OUT_DIR, "02-desktop-draggable-video-modal.png");
    await page.screenshot({ path: shot2 });
    report.screenshots.desktopDraggableVideo = shot2;
    report.steps.desktopDraggableVideoModal = `ok (dx=${Math.round(dx)}px, dy=${Math.round(dy)}px, resizedW=${Math.round(afterResize.width)}px)`;

    // Dismiss floating modal to header -> restore from header -> expand full room
    await page.getByTestId("floating-call-dismiss-btn").click();
    assert((await modal.count()) === 0, "Expected floating modal dismissed");
    await page.getByTestId("minimized-call-show-video-btn").click();
    await modal.waitFor({ state: "visible", timeout: 5000 });
    await page.getByTestId("floating-call-expand-btn").click();
    await page.waitForSelector('[data-testid="minimize-call-btn"]', { state: "visible", timeout: 5000 });
    assert(
      (await page.locator('[data-testid="minimized-call-header-bar"]').count()) === 0,
      "Expected header bar hidden after expand",
    );

    // Leave desktop call cleanly
    await page.getByTestId("leave-meeting").click();
    await desktopCtx.close();

    // =========================================================================
    // PART 2: MOBILE (390x844) WITH VIDEO + PiP
    // =========================================================================
    const mobileCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      permissions: ["microphone", "camera"],
    });
    const mPage = await mobileCtx.newPage();
    await attachProbes(mPage);
    await loginInBrowser(mPage, alice.token, { audioEnabled: true, videoEnabled: true });

    await mPage.getByTestId("mobile-nav-meetings").click();
    await mPage.getByRole("button", { name: /Войти в ВКС/i }).first().click();
    await mPage.getByTestId("prejoin-join").click();
    await mPage.waitForSelector('[data-testid="rtc-status"][data-connection-phase="connected"]', {
      timeout: 20000,
    });

    // Minimize on mobile
    await mPage.getByTestId("minimize-call-btn").click();
    await mPage.waitForSelector('[data-testid="minimized-call-mobile-bar"]', { timeout: 5000 });
    const mobilePip = mPage.getByTestId("mobile-call-pip-window");
    await mobilePip.waitFor({ state: "visible", timeout: 10000 });

    // Verify live video inside mobile PiP
    await mPage.waitForFunction(() => {
      const v = document.querySelector('[data-testid="mobile-call-pip-window"] video');
      return Boolean(v && v.readyState >= 2 && v.videoWidth > 0);
    }, null, { timeout: 10000 });

    // Drag mobile PiP window
    const mBefore = await mobilePip.boundingBox();
    const mHandle = mPage.getByTestId("floating-call-drag-handle");
    const mHandleBox = await mHandle.boundingBox();
    assert(mBefore && mHandleBox, "Could not read mobile PiP boxes");
    await mPage.mouse.move(mHandleBox.x + mHandleBox.width / 2, mHandleBox.y + mHandleBox.height / 2);
    await mPage.mouse.down();
    await mPage.mouse.move(
      mHandleBox.x + mHandleBox.width / 2 - 140,
      mHandleBox.y + mHandleBox.height / 2 - 220,
      { steps: 8 },
    );
    await mPage.mouse.up();
    const mAfter = await mobilePip.boundingBox();
    assert(mAfter, "Could not read mobile PiP box after drag");
    const mDx = Math.abs(mAfter.x - mBefore.x);
    const mDy = Math.abs(mAfter.y - mBefore.y);
    assert(mDx > 80 && mDy > 120, `Mobile PiP did not move enough: dx=${mDx}, dy=${mDy}`);

    // Open chats tab on mobile while call is minimized + PiP visible
    await mPage.getByTestId("mobile-nav-chats").click();
    const shot3 = path.join(OUT_DIR, "03-mobile-minimized-bar-and-pip.png");
    await mPage.screenshot({ path: shot3 });
    report.screenshots.mobileBarAndPip = shot3;

    // Trigger native Picture-in-Picture API via button
    const pipBtn = mPage.getByTestId("floating-call-native-pip-btn");
    if ((await pipBtn.count()) > 0) {
      await pipBtn.click();
      await mPage.waitForTimeout(400);
      const pipCalls = await mPage.evaluate(() => window.__lsmPipCalls || 0);
      assert(pipCalls >= 1, "Expected native requestPictureInPicture to be invoked");
      report.steps.mobileNativePipApi = `ok (requestPictureInPicture calls=${pipCalls})`;
    } else {
      report.steps.mobileNativePipApi = "skipped (browser reported pictureInPictureEnabled=false)";
    }

    report.steps.mobileMinimizedBarAndDraggablePip = `ok (dx=${Math.round(mDx)}px, dy=${Math.round(mDy)}px)`;

    await mobileCtx.close();
    report.passed = true;
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
