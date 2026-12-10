import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const API_URL = process.env.E2E_API_URL || "http://localhost:4000";
const WEB_URL = process.env.E2E_WEB_URL || "http://localhost:5173";
const CHROME_PATH =
  process.env.E2E_CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const OUT_DIR = process.env.E2E_OUT_DIR || path.resolve(process.cwd(), "tmp-e2e-noise-suppression");

fs.mkdirSync(OUT_DIR, { recursive: true });

function assert(cond, message) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

async function apiJson(endpoint, { method = "GET", token, body } = {}) {
  const res = await fetch(`${API_URL}${endpoint}`, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { ok: res.ok, status: res.status, json };
}

async function attachProbes(page) {
  await page.addInitScript(() => {
    window.__lsmPeerConnections = [];
    const NativePC = window.RTCPeerConnection;
    window.RTCPeerConnection = function (...args) {
      const pc = new NativePC(...args);
      window.__lsmPeerConnections.push(pc);
      return pc;
    };
    window.RTCPeerConnection.prototype = NativePC.prototype;

    window.__lsmWorkletLog = { created: [], configMessages: [] };
    if (typeof window.AudioWorkletNode === "function") {
      const NativeAWN = window.AudioWorkletNode;
      window.AudioWorkletNode = function (context, name, options) {
        const node = new NativeAWN(context, name, options);
        window.__lsmWorkletLog.created.push({
          name,
          strength: options?.processorOptions?.strength ?? null,
        });
        const origPost = node.port.postMessage.bind(node.port);
        node.port.postMessage = (msg, ...rest) => {
          window.__lsmWorkletLog.configMessages.push(msg);
          return origPost(msg, ...rest);
        };
        return node;
      };
      window.AudioWorkletNode.prototype = NativeAWN.prototype;
    }
  });
}

async function collectAudioRtpStats(page) {
  return page.evaluate(async () => {
    const pcs = window.__lsmPeerConnections || [];
    let outboundBytes = 0;
    let inboundBytes = 0;
    let openPcs = 0;
    for (const pc of pcs) {
      if (pc.connectionState === "closed") continue;
      if (pc.connectionState === "connected") openPcs += 1;
      try {
        const stats = await pc.getStats();
        stats.forEach((report) => {
          if (report.type === "outbound-rtp" && report.kind === "audio") {
            outboundBytes += report.bytesSent || 0;
          }
          if (report.type === "inbound-rtp" && report.kind === "audio") {
            inboundBytes += report.bytesReceived || 0;
          }
        });
      } catch {
        // ignore
      }
    }
    return { openPcs, outboundBytes, inboundBytes };
  });
}

async function loginInBrowser(page, token) {
  await page.goto(WEB_URL, { waitUntil: "domcontentloaded" });
  await page.evaluate((t) => {
    localStorage.setItem("lsm_comms_token", t);
    localStorage.removeItem("lsm_comms_media_prefs");
  }, token);
  await page.reload({ waitUntil: "networkidle" });
}

async function main() {
  const report = {
    startedAt: new Date().toISOString(),
    checks: {},
    metrics: {},
    screenshots: [],
    consoleErrors: [],
  };

  const tag = Date.now().toString().slice(-6);
  const password = "Password123!";

  const aliceReg = await apiJson("/api/v1/auth/register", {
    method: "POST",
    body: { email: `ns_alice_${tag}@lsm.local`, password, displayName: `Алиса Шум ${tag}` },
  });
  assert(aliceReg.ok, `Register Alice failed: ${aliceReg.status}`);
  const aliceToken = aliceReg.json.token;

  const bobReg = await apiJson("/api/v1/auth/register", {
    method: "POST",
    body: { email: `ns_bob_${tag}@lsm.local`, password, displayName: `Боб Шум ${tag}` },
  });
  assert(bobReg.ok, `Register Bob failed: ${bobReg.status}`);
  const bobToken = bobReg.json.token;
  const bobId = bobReg.json.user.id;

  // Create a meeting for Alice
  const meetingRes = await apiJson("/api/v1/meetings", {
    method: "POST",
    token: aliceToken,
    body: { title: `Тест шумодава ${tag}` },
  });
  assert(meetingRes.ok, `Create meeting failed: ${meetingRes.status}`);
  const meetingSlug = meetingRes.json.meeting.inviteSlug;

  // Create DM between Alice & Bob for direct call test
  const dmRes = await apiJson("/api/v1/conversations/dm", {
    method: "POST",
    token: aliceToken,
    body: { targetUserId: bobId },
  });
  assert(dmRes.ok, `Create DM failed: ${dmRes.status}`);

  const browser = await chromium.launch({
    headless: true,
    executablePath: fs.existsSync(CHROME_PATH) ? CHROME_PATH : undefined,
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
      "--no-sandbox",
    ],
  });

  try {
    const aliceCtx = await browser.newContext({
      viewport: { width: 1366, height: 860 },
      permissions: ["microphone", "camera"],
    });
    const bobCtx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ["microphone", "camera"],
    });

    const alicePage = await aliceCtx.newPage();
    const bobPage = await bobCtx.newPage();

    alicePage.on("pageerror", (err) => report.consoleErrors.push(`alice pageerror: ${err.message}`));
    bobPage.on("pageerror", (err) => report.consoleErrors.push(`bob pageerror: ${err.message}`));
    alicePage.on("console", (msg) => {
      if (msg.type() === "error") report.consoleErrors.push(`alice console: ${msg.text()}`);
    });

    await attachProbes(alicePage);
    await attachProbes(bobPage);

    await loginInBrowser(alicePage, aliceToken);
    await loginInBrowser(bobPage, bobToken);

    // =========================================================================
    // 1. PRE-JOIN SCREEN: Noise Suppression Controls & Live DSP Preview
    // =========================================================================
    await alicePage.goto(`${WEB_URL}/m/${meetingSlug}`, { waitUntil: "networkidle" });
    await alicePage.getByTestId("prejoin-noise-suppression-section").waitFor({ timeout: 15_000 });

    // Switch to Enhanced and adjust strength to 80%
    await alicePage.getByTestId("prejoin-ns-enhanced").click();
    const prejoinSlider = alicePage.getByTestId("prejoin-ns-strength");
    await prejoinSlider.waitFor({ timeout: 5_000 });
    await prejoinSlider.fill("80");
    await alicePage.waitForTimeout(400);

    const shot1 = path.join(OUT_DIR, "01-prejoin-noise-suppression.png");
    await alicePage.screenshot({ path: shot1 });
    report.screenshots.push(shot1);
    report.checks.preJoinNoiseControls = true;

    // Join the meeting with enhanced (80%) selected
    await alicePage.getByTestId("prejoin-join").click();
    await alicePage.getByTestId("toggle-mic").waitFor({ timeout: 20_000 });
    await alicePage.waitForTimeout(2500);

    // =========================================================================
    // 2. MEETING ROOM: Mic Settings Popover + AudioWorklet + WebRTC RTP
    // =========================================================================
    await alicePage.getByTestId("mic-settings-chevron").click();
    await alicePage.getByTestId("mic-settings-popover").waitFor({ timeout: 5_000 });
    await alicePage.getByTestId("mic-noise-suppression-section").waitFor({ timeout: 5_000 });

    const popoverSlider = alicePage.getByTestId("mic-ns-strength");
    await popoverSlider.waitFor({ timeout: 5_000 });
    const carriedStrength = await popoverSlider.inputValue();
    assert(
      carriedStrength === "80",
      `Expected carried strength=80 from PreJoin, got ${carriedStrength}`,
    );
    report.checks.preJoinConfigCarriedToMeeting = true;

    const shot2 = path.join(OUT_DIR, "02-meeting-mic-popover-enhanced.png");
    await alicePage.screenshot({ path: shot2 });
    report.screenshots.push(shot2);

    // Verify RNNoise WASM AudioWorkletNode was instantiated
    const workletAfterJoin = await alicePage.evaluate(() => window.__lsmWorkletLog);
    assert(
      workletAfterJoin.created.some((w) => w.name === "@sapphi-red/web-noise-suppressor/rnnoise"),
      `Expected RNNoise AudioWorkletNode, got ${JSON.stringify(workletAfterJoin)}`,
    );
    report.checks.audioWorkletActiveInMeeting = true;

    // Live-adjust strength to 45% without tearing down audio (wet/dry GainNode mix)
    await popoverSlider.fill("45");
    await alicePage.waitForTimeout(400);
    const prefsAfterSlide = await alicePage.evaluate(() =>
      JSON.parse(localStorage.getItem("lsm_comms_media_prefs") || "{}"),
    );
    assert(
      prefsAfterSlide.noiseSuppression?.strength === 45,
      `Expected live strength update to 45, got ${JSON.stringify(prefsAfterSlide.noiseSuppression)}`,
    );
    report.checks.liveStrengthUpdateWithoutRestart = true;

    // Verify WebRTC outbound audio bytes are flowing while DSP processor is active
    const rtp1 = await collectAudioRtpStats(alicePage);
    await alicePage.waitForTimeout(1500);
    const rtp2 = await collectAudioRtpStats(alicePage);
    assert(
      rtp2.outboundBytes > rtp1.outboundBytes,
      `Expected outbound audio RTP bytes to grow under enhanced DSP: before=${rtp1.outboundBytes}, after=${rtp2.outboundBytes}`,
    );
    report.metrics.meetingOutboundAudioDeltaBytes = rtp2.outboundBytes - rtp1.outboundBytes;
    report.checks.webrtcAudioFlowsWithEnhancedDsp = true;

    // Switch modes: off -> standard -> enhanced and verify localStorage persistence
    await alicePage.getByTestId("mic-ns-off").click();
    await alicePage.waitForTimeout(300);
    let savedPrefs = await alicePage.evaluate(() =>
      JSON.parse(localStorage.getItem("lsm_comms_media_prefs") || "{}"),
    );
    assert(savedPrefs.noiseSuppression?.mode === "off", "Expected persisted mode=off");

    await alicePage.getByTestId("mic-ns-standard").click();
    await alicePage.waitForTimeout(300);
    savedPrefs = await alicePage.evaluate(() =>
      JSON.parse(localStorage.getItem("lsm_comms_media_prefs") || "{}"),
    );
    assert(savedPrefs.noiseSuppression?.mode === "standard", "Expected persisted mode=standard");

    await alicePage.getByTestId("mic-ns-enhanced").click();
    await alicePage.waitForTimeout(300);
    savedPrefs = await alicePage.evaluate(() =>
      JSON.parse(localStorage.getItem("lsm_comms_media_prefs") || "{}"),
    );
    assert(savedPrefs.noiseSuppression?.mode === "enhanced", "Expected persisted mode=enhanced");
    report.checks.modeSwitchingAndPersistence = true;

    // =========================================================================
    // 3. FULL MEDIA EFFECTS MODAL: Synced Noise Suppression Controls
    // =========================================================================
    await alicePage.getByRole("button", { name: /Все настройки/i }).click();
    await alicePage.getByTestId("modal-noise-suppression-section").waitFor({ timeout: 5_000 });
    const modalSlider = alicePage.getByTestId("modal-ns-strength");
    await modalSlider.waitFor({ timeout: 5_000 });
    await modalSlider.fill("75");
    await alicePage.waitForTimeout(300);

    const shot3 = path.join(OUT_DIR, "03-meeting-full-settings-modal.png");
    await alicePage.screenshot({ path: shot3 });
    report.screenshots.push(shot3);
    report.checks.fullModalNoiseControlsSynced = true;

    // Close modal and leave meeting
    await alicePage.keyboard.press("Escape");
    await alicePage.waitForTimeout(200);
    await alicePage.getByTestId("leave-meeting").click();
    await alicePage.waitForTimeout(800);

    // =========================================================================
    // 4. DIRECT 1-ON-1 CALL: Persisted Noise Suppression + Bidirectional RTP
    // =========================================================================
    await alicePage.goto(WEB_URL, { waitUntil: "networkidle" });
    await alicePage.getByText(`Боб Шум ${tag}`).first().click();
    await alicePage.getByTestId("direct-call-btn").waitFor({ timeout: 10_000 });
    await alicePage.getByTestId("direct-call-btn").click();

    // Bob accepts incoming call
    await bobPage.getByTestId("accept-call-btn").waitFor({ timeout: 15_000 });
    await bobPage.getByTestId("accept-call-btn").click();

    await alicePage.getByTestId("toggle-mic").waitFor({ timeout: 20_000 });
    await bobPage.getByTestId("toggle-mic").waitFor({ timeout: 20_000 });
    await alicePage.waitForTimeout(2500);

    // Open mic settings popover during direct call
    await alicePage.getByTestId("mic-settings-chevron").click();
    await alicePage.getByTestId("mic-settings-popover").waitFor({ timeout: 5_000 });
    const callSlider = alicePage.getByTestId("mic-ns-strength");
    await callSlider.waitFor({ timeout: 5_000 });
    const callStrength = await callSlider.inputValue();
    assert(
      callStrength === "75",
      `Expected persisted strength=75 in direct call, got ${callStrength}`,
    );

    const shot4 = path.join(OUT_DIR, "04-direct-call-mic-popover.png");
    await alicePage.screenshot({ path: shot4 });
    report.screenshots.push(shot4);

    // Confirm bidirectional audio RTP in direct call with enhanced noise suppression
    const callRtp1 = await collectAudioRtpStats(alicePage);
    await alicePage.waitForTimeout(1500);
    const callRtp2 = await collectAudioRtpStats(alicePage);
    assert(
      callRtp2.outboundBytes > callRtp1.outboundBytes && callRtp2.inboundBytes > callRtp1.inboundBytes,
      `Expected bidirectional audio RTP in direct call: before=${JSON.stringify(callRtp1)}, after=${JSON.stringify(callRtp2)}`,
    );
    report.metrics.directCallOutboundAudioDeltaBytes = callRtp2.outboundBytes - callRtp1.outboundBytes;
    report.metrics.directCallInboundAudioDeltaBytes = callRtp2.inboundBytes - callRtp1.inboundBytes;
    report.checks.directCallNoiseSuppressionAndRtp = true;

    // Cleanly hang up
    await alicePage.getByTestId("leave-meeting").click();
    await alicePage.waitForTimeout(500);

    report.finishedAt = new Date().toISOString();
    report.status = "PASSED";

    fs.writeFileSync(path.join(OUT_DIR, "report.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("E2E NOISE SUPPRESSION FAILED:", err);
  process.exit(1);
});
