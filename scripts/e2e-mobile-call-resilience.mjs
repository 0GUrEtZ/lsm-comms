#!/usr/bin/env node
/**
 * Comprehensive E2E verification for Mobile Web Call Resilience:
 * 1. API rejoin endpoints (direct call /rejoin + guest /rejoin-guest + 409 ended)
 * 2. Screen Wake Lock API acquisition, visibility release/re-acquire, and iOS PWA video fallback
 * 3. Stable LiveKit WebRTC connection (no 1-second reconnect storm) & live RTP audio flow
 * 4. Full network drop (offline -> online) & automatic reconnect with token refresh & mic preservation
 * 5. Stale saved audioInputDeviceId fallback + OS-killed mic track ("ended") auto-recovery + manual restart
 * 6. Remote call termination while offline -> clean exit on 409
 */
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const API_URL = process.env.API_URL || "http://localhost:4000";
const WEB_URL = process.env.WEB_URL || "http://localhost:5173";
const CHROME_PATH =
  process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const OUT_DIR =
  process.env.E2E_OUT_DIR || path.resolve(process.cwd(), "tmp/e2e-mobile-call-resilience");

fs.mkdirSync(OUT_DIR, { recursive: true });

function assert(cond, message) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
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

async function attachMobileProbes(page, options = {}) {
  await page.addInitScript((opts) => {
    // 1. Track RTCPeerConnections for real WebRTC stats
    window.__lsmPeerConnections = [];
    const NativePC = window.RTCPeerConnection;
    window.RTCPeerConnection = function (...args) {
      const pc = new NativePC(...args);
      window.__lsmPeerConnections.push(pc);
      return pc;
    };
    window.RTCPeerConnection.prototype = NativePC.prototype;

    // 2. Track LiveKit WebSockets so we can count connections & simulate drops cleanly
    window.__lsmLiveKitSockets = [];
    const NativeWS = window.WebSocket;
    window.WebSocket = function (url, protocols) {
      const ws = protocols !== undefined ? new NativeWS(url, protocols) : new NativeWS(url);
      if (typeof url === "string" && (url.includes("7880") || url.includes("/rtc"))) {
        window.__lsmLiveKitSockets.push({ url, ws, createdAt: Date.now() });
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

    // 3. Track getUserMedia audio tracks + optionally reject a stale deviceId
    window.__lsmAudioTracks = [];
    window.__lsmGumCalls = [];
    const origGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      window.__lsmGumCalls.push({ constraints, at: Date.now() });
      const audioConstraint = constraints?.audio;
      const requestedDeviceId =
        typeof audioConstraint === "object" && audioConstraint
          ? typeof audioConstraint.deviceId === "string"
            ? audioConstraint.deviceId
            : audioConstraint.deviceId?.exact || audioConstraint.deviceId?.ideal
          : null;

      if (opts.rejectDeviceId && requestedDeviceId === opts.rejectDeviceId) {
        const err = new Error("Requested audio device is disconnected");
        err.name = "OverconstrainedError";
        throw err;
      }

      const stream = await origGetUserMedia(constraints);
      for (const track of stream.getAudioTracks()) {
        window.__lsmAudioTracks.push(track);
      }
      return stream;
    };

    // 4. Controllable Wake Lock mock/spy (supports both native spy & rejection fallback test)
    window.__lsmWakeLockLog = {
      requests: 0,
      releases: 0,
      activeSentinels: 0,
      lastSentinel: null,
    };

    if (opts.failWakeLock) {
      Object.defineProperty(navigator, "wakeLock", {
        configurable: true,
        value: {
          request: async () => {
            window.__lsmWakeLockLog.requests += 1;
            const err = new Error("Wake Lock not allowed in this browser mode");
            err.name = "NotAllowedError";
            throw err;
          },
        },
      });
    } else {
      Object.defineProperty(navigator, "wakeLock", {
        configurable: true,
        value: {
          request: async () => {
            window.__lsmWakeLockLog.requests += 1;
            window.__lsmWakeLockLog.activeSentinels += 1;
            const target = new EventTarget();
            let released = false;
            const sentinel = {
              type: "screen",
              get released() {
                return released;
              },
              addEventListener: target.addEventListener.bind(target),
              removeEventListener: target.removeEventListener.bind(target),
              dispatchEvent: target.dispatchEvent.bind(target),
              release: async () => {
                if (released) return;
                released = true;
                window.__lsmWakeLockLog.releases += 1;
                window.__lsmWakeLockLog.activeSentinels = Math.max(
                  0,
                  window.__lsmWakeLockLog.activeSentinels - 1,
                );
                target.dispatchEvent(new Event("release"));
              },
            };
            window.__lsmWakeLockLog.lastSentinel = sentinel;
            return sentinel;
          },
        },
      });
    }

    // 5. Controllable document.visibilityState for simulating mobile backgrounding / screen lock
    let fakeVisibility = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => fakeVisibility,
    });
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => fakeVisibility !== "visible",
    });
    window.__lsmSetVisibility = async (state) => {
      fakeVisibility = state;
      if (state === "hidden" && window.__lsmWakeLockLog.lastSentinel && !window.__lsmWakeLockLog.lastSentinel.released) {
        await window.__lsmWakeLockLog.lastSentinel.release();
      }
      document.dispatchEvent(new Event("visibilitychange"));
      if (state === "visible") {
        window.dispatchEvent(new Event("pageshow"));
      }
    };
  }, options);
}

async function collectWebRTCStats(page) {
  return page.evaluate(async () => {
    const pcs = window.__lsmPeerConnections || [];
    const summary = {
      peerConnectionCount: pcs.length,
      openPeerConnections: 0,
      audioOutboundBytes: 0,
      audioInboundBytes: 0,
      videoOutboundBytes: 0,
      videoInboundBytes: 0,
    };
    for (const pc of pcs) {
      if (pc.connectionState === "closed") continue;
      if (pc.connectionState === "connected") summary.openPeerConnections += 1;
      try {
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
          }
          if (report.type === "inbound-rtp" && report.kind === "video") {
            summary.videoInboundBytes += report.bytesReceived || 0;
          }
        });
      } catch {
        // ignore closed pc
      }
    }
    return summary;
  });
}

async function loginInBrowser(page, token) {
  await page.goto(WEB_URL, { waitUntil: "domcontentloaded" });
  await page.evaluate((t) => {
    localStorage.setItem("lsm_comms_token", t);
  }, token);
  await page.reload({ waitUntil: "networkidle" });
}

async function main() {
  const report = {
    startedAt: new Date().toISOString(),
    checks: {},
    screenshots: [],
    consoleErrors: [],
  };

  // =========================================================================
  // 1. API CONTRACT TESTS: /calls/:callId/rejoin & /meetings/:id/rejoin-guest
  // =========================================================================
  const tag = Date.now().toString().slice(-6);
  const password = "Password123!";
  const aliceReg = await apiJson("/api/v1/auth/register", {
    method: "POST",
    body: { email: `mob_alice_${tag}@lsm.local`, password, displayName: `Алиса Моб ${tag}` },
  });
  assert(aliceReg.ok, `Register Alice failed: ${aliceReg.status}`);
  const aliceToken = aliceReg.data.token;

  const bobReg = await apiJson("/api/v1/auth/register", {
    method: "POST",
    body: { email: `mob_bob_${tag}@lsm.local`, password, displayName: `Боб Моб ${tag}` },
  });
  assert(bobReg.ok, `Register Bob failed: ${bobReg.status}`);
  const bobToken = bobReg.data.token;
  const bobUser = bobReg.data.user;

  const carolReg = await apiJson("/api/v1/auth/register", {
    method: "POST",
    body: { email: `mob_carol_${tag}@lsm.local`, password, displayName: `Карол ${tag}` },
  });
  assert(carolReg.ok, `Register Carol failed: ${carolReg.status}`);
  const carolToken = carolReg.data.token;

  // Create DM & start direct call
  const dmRes = await apiJson("/api/v1/conversations/dm", {
    method: "POST",
    token: aliceToken,
    body: { targetUserId: bobUser.id },
  });
  assert(dmRes.ok, `Create DM failed: ${dmRes.status}`);
  const dmId = dmRes.data.conversation.id;

  const callStart = await apiJson(`/api/v1/conversations/${dmId}/call`, {
    method: "POST",
    token: aliceToken,
    body: { withVideo: false },
  });
  assert(callStart.status === 201, `Start call failed: ${callStart.status}`);
  const testCallId = callStart.data.call.callId;

  // Rejoin while ringing -> 200, keeps status=ringing, returns fresh token
  const rejoinRinging = await apiJson(`/api/v1/calls/${testCallId}/rejoin`, {
    method: "POST",
    token: aliceToken,
  });
  assert(rejoinRinging.status === 200, `Rejoin ringing expected 200, got ${rejoinRinging.status}`);
  assert(rejoinRinging.data.status === "ringing", "Rejoin must not mutate ringing -> active");
  assert(Boolean(rejoinRinging.data.session?.livekit?.token), "Rejoin must issue LiveKit token");

  // Non-member cannot rejoin -> 403
  const rejoinForbidden = await apiJson(`/api/v1/calls/${testCallId}/rejoin`, {
    method: "POST",
    token: carolToken,
  });
  assert(rejoinForbidden.status === 403, `Non-member rejoin expected 403, got ${rejoinForbidden.status}`);

  // End call -> rejoin must return 409
  const endRes = await apiJson(`/api/v1/calls/${testCallId}/end`, {
    method: "POST",
    token: aliceToken,
  });
  assert(endRes.ok, `End call failed: ${endRes.status}`);
  const rejoinEnded = await apiJson(`/api/v1/calls/${testCallId}/rejoin`, {
    method: "POST",
    token: aliceToken,
  });
  assert(rejoinEnded.status === 409, `Ended call rejoin expected 409, got ${rejoinEnded.status}`);

  // Guest rejoin with lobbyEnabled=true
  const lobbyMeetingRes = await apiJson("/api/v1/meetings", {
    method: "POST",
    token: aliceToken,
    body: { title: `Lobby Reconnect ${tag}`, lobbyEnabled: true, allowExternalGuests: true },
  });
  assert(lobbyMeetingRes.ok, `Create lobby meeting failed: ${lobbyMeetingRes.status}`);
  const lobbyMeeting = lobbyMeetingRes.data.meeting;

  const guestJoinRes = await apiJson(`/api/v1/meetings/slug/${lobbyMeeting.inviteSlug}/join-guest`, {
    method: "POST",
    body: { displayName: "Внешний Гость" },
  });
  assert(guestJoinRes.status === 202 && guestJoinRes.data.waiting === true, "Guest must wait in lobby");

  const admitRes = await apiJson(
    `/api/v1/meetings/${lobbyMeeting.id}/lobby/${guestJoinRes.data.requestId}/admit`,
    { method: "POST", token: aliceToken },
  );
  assert(admitRes.ok, `Admit guest failed: ${admitRes.status}`);

  const statusRes = await apiJson(
    `/api/v1/meetings/slug/${lobbyMeeting.inviteSlug}/lobby/${guestJoinRes.data.requestId}/status?waitingToken=${encodeURIComponent(guestJoinRes.data.waitingToken)}`,
  );
  assert(statusRes.ok && statusRes.data.status === "admitted", "Guest must be admitted");
  const guestSession = statusRes.data.session;

  const guestRejoinRes = await apiJson(`/api/v1/meetings/${lobbyMeeting.id}/rejoin-guest`, {
    method: "POST",
    token: guestSession.chatToken,
  });
  assert(guestRejoinRes.status === 200, `Guest rejoin expected 200, got ${guestRejoinRes.status}`);
  assert(
    guestRejoinRes.data.participant.identity === guestSession.participant.identity,
    "Guest rejoin must preserve guest identity without hitting lobby",
  );
  assert(Boolean(guestRejoinRes.data.livekit.token), "Guest rejoin must return fresh LiveKit token");

  // End meeting -> guest rejoin must return 409
  await apiJson(`/api/v1/meetings/${lobbyMeeting.id}/end`, { method: "POST", token: aliceToken });
  const guestRejoinEnded = await apiJson(`/api/v1/meetings/${lobbyMeeting.id}/rejoin-guest`, {
    method: "POST",
    token: guestSession.chatToken,
  });
  assert(
    guestRejoinEnded.status === 409,
    `Ended meeting guest rejoin expected 409, got ${guestRejoinEnded.status}`,
  );

  report.checks.apiRejoinEndpoints = {
    directCallRejoinRingingOk: true,
    directCallRejoinForbidden403: true,
    directCallRejoinEnded409: true,
    guestRejoinPreservesIdentityBypassingLobby: true,
    guestRejoinEnded409: true,
  };

  // =========================================================================
  // 2. BROWSER E2E: MOBILE WAKE LOCK + RECONNECT + MIC RECOVERY
  // =========================================================================
  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
      "--no-sandbox",
    ],
  });

  try {
    // Alice = Mobile iPhone 14 viewport (390x844)
    const aliceCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      permissions: ["microphone", "camera"],
    });
    const alicePage = await aliceCtx.newPage();
    alicePage.on("console", (msg) => {
      if (msg.type() === "error") report.consoleErrors.push(`alice: ${msg.text()}`);
    });
    alicePage.on("pageerror", (err) => {
      report.consoleErrors.push(`alice pageerror: ${err.message}`);
    });
    await attachMobileProbes(alicePage, { rejectDeviceId: "stale-airpods-999" });

    // Bob = Desktop viewport
    const bobCtx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ["microphone", "camera"],
    });
    const bobPage = await bobCtx.newPage();
    bobPage.on("console", (msg) => {
      if (msg.type() === "error") report.consoleErrors.push(`bob: ${msg.text()}`);
    });
    await attachMobileProbes(bobPage);

    // Pre-seed stale audioInputDeviceId on Alice to verify automatic stale device fallback!
    await alicePage.goto(WEB_URL, { waitUntil: "domcontentloaded" });
    await alicePage.evaluate(
      ({ t }) => {
        localStorage.setItem("lsm_comms_token", t);
        localStorage.setItem(
          "lsm_comms_media_prefs",
          JSON.stringify({
            audioEnabled: true,
            videoEnabled: false,
            audioInputDeviceId: "stale-airpods-999",
            videoInputDeviceId: "",
            audioOutputDeviceId: "",
            backgroundEffect: { mode: "none", blurRadius: 10, imageUrl: null, presetId: null },
          }),
        );
      },
      { t: aliceToken },
    );
    await alicePage.reload({ waitUntil: "networkidle" });
    await loginInBrowser(bobPage, bobToken);

    // Track network requests to /rejoin on Alice
    const rejoinRequests = [];
    alicePage.on("response", (res) => {
      if (res.url().includes("/rejoin")) {
        rejoinRequests.push({ url: res.url(), status: res.status(), at: Date.now() });
      }
    });

    // Alice opens DM with Bob and starts a direct call
    await alicePage.locator("button", { hasText: `Боб Моб ${tag}` }).first().click();
    await alicePage.getByTestId("direct-call-btn").click();

    // Wait for Alice to connect in MeetingRoom
    await alicePage.locator('[data-testid="rtc-status"][title="Подключено"]').waitFor({ timeout: 20_000 });

    // Bob accepts incoming call
    await bobPage.getByTestId("incoming-call-modal").waitFor({ timeout: 15_000 });
    await bobPage.getByTestId("accept-call-btn").click();
    await bobPage.locator('[data-testid="rtc-status"][title="Подключено"]').waitFor({ timeout: 20_000 });

    // Wait for both participants to see 2 participants
    await alicePage.waitForFunction(
      () => document.querySelector('[data-testid="participant-count"]')?.textContent?.includes("2"),
      { timeout: 15_000 },
    );

    // --- CHECK A: Stale audioInputDeviceId automatically fell back & mic is ON and live ---
    await alicePage.waitForFunction(
      () => document.querySelector('[data-testid="toggle-mic"]')?.getAttribute("data-active") === "true",
      { timeout: 10_000 },
    );
    const savedPrefsAfterJoin = await alicePage.evaluate(() =>
      JSON.parse(localStorage.getItem("lsm_comms_media_prefs") || "{}"),
    );
    assert(
      savedPrefsAfterJoin.audioInputDeviceId === "",
      `Expected stale audioInputDeviceId to be cleared, got: ${savedPrefsAfterJoin.audioInputDeviceId}`,
    );

    // --- CHECK B: Screen Wake Lock active + survives visibilitychange (hidden -> visible) ---
    const wakeBefore = await alicePage.evaluate(() => {
      const el = document.querySelector('[data-testid="wake-lock-status"]');
      return {
        activeAttr: el?.getAttribute("data-wake-lock-active"),
        modeAttr: el?.getAttribute("data-wake-lock-mode"),
        log: {
          requests: window.__lsmWakeLockLog.requests,
          releases: window.__lsmWakeLockLog.releases,
          activeSentinels: window.__lsmWakeLockLog.activeSentinels,
        },
      };
    });
    assert(wakeBefore.activeAttr === "true" && wakeBefore.modeAttr === "native", `Expected active native wake lock, got ${JSON.stringify(wakeBefore)}`);
    assert(wakeBefore.log.activeSentinels === 1, "Expected 1 active wake lock sentinel");

    // Simulate mobile screen lock / app switch -> return to foreground
    await alicePage.evaluate(() => window.__lsmSetVisibility("hidden"));
    await sleep(300);
    await alicePage.evaluate(() => window.__lsmSetVisibility("visible"));
    await sleep(600);

    const wakeAfterVis = await alicePage.evaluate(() => {
      const el = document.querySelector('[data-testid="wake-lock-status"]');
      return {
        activeAttr: el?.getAttribute("data-wake-lock-active"),
        log: {
          requests: window.__lsmWakeLockLog.requests,
          releases: window.__lsmWakeLockLog.releases,
          activeSentinels: window.__lsmWakeLockLog.activeSentinels,
        },
      };
    });
    assert(wakeAfterVis.activeAttr === "true", "Wake lock must re-acquire after visibilitychange");
    assert(
      wakeAfterVis.log.requests >= wakeBefore.log.requests + 1 && wakeAfterVis.log.activeSentinels === 1,
      `Expected wake lock re-acquisition, got ${JSON.stringify(wakeAfterVis)}`,
    );

    // --- CHECK C: Stability check (wait 4s, verify NO 1-second connect storm & live RTP bytes) ---
    const wsCountT0 = await alicePage.evaluate(() => window.__lsmLiveKitSockets.length);
    await sleep(4000);
    const wsCountT1 = await alicePage.evaluate(() => window.__lsmLiveKitSockets.length);
    assert(
      wsCountT1 === wsCountT0,
      `Expected zero extra LiveKit WS connects during stable call (t0=${wsCountT0}, t1=${wsCountT1})`,
    );
    const statsBeforeDrop = await collectWebRTCStats(alicePage);
    assert(
      statsBeforeDrop.audioOutboundBytes > 0 && statsBeforeDrop.audioInboundBytes > 0,
      `Expected active bidirectional RTP audio before drop, got ${JSON.stringify(statsBeforeDrop)}`,
    );

    const shotConnected = path.join(OUT_DIR, "01-mobile-call-connected.png");
    await alicePage.screenshot({ path: shotConnected });
    report.screenshots.push(shotConnected);

    // Verify critical mobile call buttons (mic, cam, leave) fit fully inside 390px viewport
    const mobileButtonsCheck = await alicePage.evaluate(() => {
      const vw = window.innerWidth;
      const ids = ["toggle-mic", "toggle-camera", "leave-meeting", "more-menu-btn"];
      return ids.map((id) => {
        const el = document.querySelector(`[data-testid="${id}"]`);
        const rect = el ? el.getBoundingClientRect() : null;
        return {
          id,
          inViewport: Boolean(rect && rect.left >= 0 && rect.right <= vw + 1 && rect.width > 0),
          left: rect ? Math.round(rect.left) : -1,
          right: rect ? Math.round(rect.right) : -1,
          vw,
        };
      });
    });
    for (const btn of mobileButtonsCheck) {
      assert(btn.inViewport, `Mobile control ${btn.id} clipped out of viewport: ${JSON.stringify(btn)}`);
    }

    report.checks.wakeLockNativeAndStability = {
      staleDeviceCleared: true,
      wakeLockRequestsBefore: wakeBefore.log.requests,
      wakeLockRequestsAfterVisibilityRestore: wakeAfterVis.log.requests,
      wsConnectionsDuring4sCall: wsCountT1 - wsCountT0,
      mobileControlsFitIn390px: mobileButtonsCheck,
      statsBeforeDrop,
    };

    // --- CHECK D: OS kills microphone track ("ended") -> automatic mic recovery + live track ---
    const tracksBeforeKill = await alicePage.evaluate(() => window.__lsmAudioTracks.length);
    await alicePage.evaluate(() => {
      const liveTracks = window.__lsmAudioTracks.filter((t) => t.readyState === "live");
      for (const t of liveTracks) {
        t.stop();
        t.dispatchEvent(new Event("ended"));
      }
    });

    // Wait for automatic mic recovery to acquire a brand new live audio track
    await alicePage.waitForFunction(
      (prevCount) => {
        const tracks = window.__lsmAudioTracks || [];
        return (
          tracks.length > prevCount &&
          tracks.some((t) => t.readyState === "live") &&
          document.querySelector('[data-testid="toggle-mic"]')?.getAttribute("data-active") === "true"
        );
      },
      tracksBeforeKill,
      { timeout: 12_000 },
    );

    // Also test manual mic off -> on toggle AND "Перезапустить микрофон" button in popover
    await alicePage.getByTestId("toggle-mic").click();
    await alicePage.waitForFunction(
      () => document.querySelector('[data-testid="toggle-mic"]')?.getAttribute("data-active") === "false",
      { timeout: 8_000 },
    );
    await alicePage.getByTestId("toggle-mic").click();
    await alicePage.waitForFunction(
      () => document.querySelector('[data-testid="toggle-mic"]')?.getAttribute("data-active") === "true",
      { timeout: 8_000 },
    );

    const tracksBeforeManualRestart = await alicePage.evaluate(() => window.__lsmAudioTracks.length);
    await alicePage.getByTestId("mic-settings-chevron").click();
    await alicePage.getByTestId("restart-mic-btn").click();
    await alicePage.waitForFunction(
      (prevCount) =>
        (window.__lsmAudioTracks || []).length > prevCount &&
        (window.__lsmAudioTracks || []).some((t) => t.readyState === "live") &&
        document.querySelector('[data-testid="toggle-mic"]')?.getAttribute("data-active") === "true",
      tracksBeforeManualRestart,
      { timeout: 10_000 },
    );
    await alicePage.keyboard.press("Escape");

    report.checks.micAutoAndManualRecovery = {
      autoRecoveredAfterOsTrackEnded: true,
      manualMuteUnmuteOk: true,
      popoverRestartMicOk: true,
      totalAudioTracksCreated: await alicePage.evaluate(() => window.__lsmAudioTracks.length),
    };

    // --- CHECK E: Full network drop (offline -> online) & automatic reconnect + token refresh ---
    const aliceCdp = await aliceCtx.newCDPSession(alicePage);
    await aliceCdp.send("Network.enable");
    await aliceCdp.send("Network.emulateNetworkConditions", {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    });
    // Close active LiveKit WebSocket to simulate instant cellular/Wi-Fi handoff drop
    await alicePage.evaluate(() => {
      window.dispatchEvent(new Event("offline"));
      for (const entry of window.__lsmLiveKitSockets || []) {
        try {
          entry.ws.close(1006, "network drop");
        } catch {
          try {
            entry.ws.close();
          } catch {}
        }
      }
    });

    // Expect reconnect banner to appear!
    await alicePage.getByTestId("reconnect-banner").waitFor({ timeout: 15_000 });
    const bannerTextWhileOffline = await alicePage.getByTestId("reconnect-banner").textContent();
    const shotReconnecting = path.join(OUT_DIR, "02-mobile-call-reconnecting.png");
    await alicePage.screenshot({ path: shotReconnecting });
    report.screenshots.push(shotReconnecting);

    // Wait briefly offline, then bring network back online
    await sleep(1500);
    await aliceCdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
    await alicePage.evaluate(() => {
      window.dispatchEvent(new Event("online"));
    });

    // Wait for automatic reconnect to succeed & participants=2 & mic STILL ON with live track!
    await alicePage.locator('[data-testid="rtc-status"][title="Подключено"]').waitFor({ timeout: 25_000 });
    await alicePage.waitForFunction(
      () =>
        document.querySelector('[data-testid="participant-count"]')?.textContent?.includes("2") &&
        document.querySelector('[data-testid="toggle-mic"]')?.getAttribute("data-active") === "true" &&
        (window.__lsmAudioTracks || []).some((t) => t.readyState === "live"),
      { timeout: 20_000 },
    );

    // Confirm RTP audio flows again after reconnect!
    const statsRightAfter = await collectWebRTCStats(alicePage);
    await sleep(2500);
    const statsLaterAfter = await collectWebRTCStats(alicePage);
    assert(
      statsLaterAfter.audioOutboundBytes > statsRightAfter.audioOutboundBytes,
      `Expected outbound audio bytes to keep flowing after reconnect (${statsRightAfter.audioOutboundBytes} -> ${statsLaterAfter.audioOutboundBytes})`,
    );

    const shotReconnected = path.join(OUT_DIR, "03-mobile-call-reconnected.png");
    await alicePage.screenshot({ path: shotReconnected });
    report.screenshots.push(shotReconnected);

    report.checks.networkDropAutoReconnect = {
      bannerShownWhileOffline: bannerTextWhileOffline?.trim() || "",
      reconnectedAutomatically: true,
      micPreservedAndLiveAfterReconnect: true,
      rejoinRequestsObserved: rejoinRequests.length,
      audioOutboundBeforeTick: statsRightAfter.audioOutboundBytes,
      audioOutboundAfterTick: statsLaterAfter.audioOutboundBytes,
    };

    // --- CHECK E2: Mobile OS tab reload (iOS Safari jetsam) -> automatic call session recovery ---
    const rejoinCountBeforeReload = rejoinRequests.length;
    await alicePage.reload({ waitUntil: "domcontentloaded" });
    await alicePage.locator('[data-testid="rtc-status"][title="Подключено"]').waitFor({ timeout: 25_000 });
    await alicePage.waitForFunction(
      () =>
        document.querySelector('[data-testid="participant-count"]')?.textContent?.includes("2") &&
        document.querySelector('[data-testid="toggle-mic"]')?.getAttribute("data-active") === "true" &&
        document.querySelector('[data-testid="wake-lock-status"]')?.getAttribute("data-wake-lock-active") === "true" &&
        (window.__lsmAudioTracks || []).some((t) => t.readyState === "live"),
      { timeout: 20_000 },
    );
    await sleep(2000);
    const statsAfterReload = await collectWebRTCStats(alicePage);
    assert(
      statsAfterReload.audioOutboundBytes > 0 && statsAfterReload.audioInboundBytes > 0,
      `Expected live bidirectional RTP audio after mobile tab reload, got ${JSON.stringify(statsAfterReload)}`,
    );
    assert(
      rejoinRequests.length > rejoinCountBeforeReload,
      "Expected POST /api/v1/calls/:callId/rejoin during tab-reload call recovery",
    );
    report.checks.mobileTabReloadCallRecovery = {
      recoveredAutomaticallyAfterPageReload: true,
      wakeLockRestored: true,
      micRestoredLive: true,
      statsAfterReload,
    };

    // --- CHECK F: Remote hangup while Alice is offline -> clean exit on return (409) ---
    await aliceCdp.send("Network.emulateNetworkConditions", {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    });
    await alicePage.evaluate(() => {
      window.dispatchEvent(new Event("offline"));
      for (const entry of window.__lsmLiveKitSockets || []) {
        try {
          entry.ws.close();
        } catch {}
      }
    });
    await alicePage.getByTestId("reconnect-banner").waitFor({ timeout: 15_000 });

    // Bob leaves/ends the direct call while Alice is offline
    await bobPage.getByTestId("leave-meeting").click();
    await sleep(800);

    // Alice comes back online -> should cleanly exit the call instead of looping forever!
    await aliceCdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
    await alicePage.evaluate(() => {
      window.dispatchEvent(new Event("online"));
    });
    await alicePage.getByTestId("leave-meeting").waitFor({ state: "detached", timeout: 20_000 });
    report.checks.remoteEndWhileOfflineCleanExit = true;

    await aliceCtx.close();
    await bobCtx.close();

    // =========================================================================
    // 3. FALLBACK WAKE LOCK TEST (iOS PWA / rejected navigator.wakeLock)
    // =========================================================================
    const fallbackCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      permissions: ["microphone", "camera"],
    });
    const fallbackPage = await fallbackCtx.newPage();
    await attachMobileProbes(fallbackPage, { failWakeLock: true });
    await loginInBrowser(fallbackPage, aliceToken);

    // Create & join a quick meeting
    const meetingRes = await apiJson("/api/v1/meetings", {
      method: "POST",
      token: aliceToken,
      body: { title: `WakeFallback ${tag}`, lobbyEnabled: false },
    });
    assert(meetingRes.ok, "Create fallback test meeting failed");

    // Start instant meeting via UI or join meeting
    await fallbackPage.goto(`${WEB_URL}/m/${meetingRes.data.meeting.inviteSlug}`, {
      waitUntil: "networkidle",
    });
    await fallbackPage.getByTestId("prejoin-join").click();
    await fallbackPage.locator('[data-testid="rtc-status"][title="Подключено"]').waitFor({ timeout: 20_000 });

    // Tap screen once to simulate user gesture if needed, then check fallback video is playing
    await fallbackPage.mouse.click(100, 100);
    await fallbackPage.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="wake-lock-status"]');
        const video = document.querySelector('[data-testid="wake-lock-video-fallback"]');
        return (
          el?.getAttribute("data-wake-lock-active") === "true" &&
          el?.getAttribute("data-wake-lock-mode") === "video-fallback" &&
          Boolean(video) &&
          !video.paused
        );
      },
      { timeout: 10_000 },
    );

    // Leave meeting -> fallback video must be cleaned up!
    await fallbackPage.getByTestId("leave-meeting").click();
    await fallbackPage.waitForFunction(
      () => !document.querySelector('[data-testid="wake-lock-video-fallback"]'),
      { timeout: 8_000 },
    );

    report.checks.wakeLockVideoFallback = {
      fallbackActivatedOnNativeRejection: true,
      fallbackVideoPlaying: true,
      fallbackCleanedUpOnLeave: true,
    };

    await fallbackCtx.close();
  } finally {
    await browser.close();
  }

  report.finishedAt = new Date().toISOString();
  const reportPath = path.join(OUT_DIR, "report.json");
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log("E2E MOBILE CALL RESILIENCE PASSED!");
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error("E2E MOBILE CALL RESILIENCE FAILED:", err);
  process.exit(1);
});
