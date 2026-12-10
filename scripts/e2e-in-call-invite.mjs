import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const WEB_URL = process.env.E2E_WEB_URL || "http://localhost:5173";
const API_URL = process.env.E2E_API_URL || "http://localhost:4000";
const CHROME_PATH =
  process.env.E2E_CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const OUT_DIR = process.env.E2E_OUT_DIR || path.resolve(process.cwd(), "tmp-e2e-artifacts");

fs.mkdirSync(OUT_DIR, { recursive: true });

function assert(cond, message) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

async function attachWebRTCProbe(page) {
  await page.addInitScript(() => {
    window.__lsmPeerConnections = [];
    const NativePC = window.RTCPeerConnection;
    window.RTCPeerConnection = function (...args) {
      const pc = new NativePC(...args);
      window.__lsmPeerConnections.push(pc);
      return pc;
    };
    window.RTCPeerConnection.prototype = NativePC.prototype;
  });
}

async function collectAudioStats(page) {
  return page.evaluate(async () => {
    const pcs = window.__lsmPeerConnections || [];
    const summary = {
      peerConnectionCount: pcs.length,
      connectionStates: pcs.map((pc) => pc.connectionState),
      audioOutboundBytes: 0,
      audioInboundBytes: 0,
    };

    for (const pc of pcs) {
      if (pc.connectionState === "closed") continue;
      const stats = await pc.getStats();
      stats.forEach((report) => {
        if (report.type === "outbound-rtp" && report.kind === "audio") {
          summary.audioOutboundBytes += report.bytesSent || 0;
        }
        if (report.type === "inbound-rtp" && report.kind === "audio") {
          summary.audioInboundBytes += report.bytesReceived || 0;
        }
      });
    }
    return summary;
  });
}

async function registerUser(page, { displayName, email, password }) {
  await page.goto(WEB_URL, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Регистрация" }).click();
  await page.getByPlaceholder("Имя и фамилия").fill(displayName);
  await page.getByPlaceholder("name@company.local").fill(email);
  await page.getByPlaceholder("Пароль (минимум 8 символов)").fill(password);
  await page.getByPlaceholder("Повторите пароль").fill(password);
  await page.getByRole("button", { name: "Создать аккаунт" }).click();
  await page.waitForSelector('[data-testid="nav-tab-chats"]', { timeout: 12_000 });
  const token = await page.evaluate(() => localStorage.getItem("lsm_comms_token"));
  const meRes = await fetch(`${API_URL}/api/v1/auth/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const meJson = await meRes.json();
  return { token, user: meJson.user };
}

async function waitForParticipantCount(page, expected, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = await page
      .locator('[data-testid="participant-count"]')
      .textContent()
      .catch(() => "");
    if (text && text.includes(String(expected))) {
      return;
    }
    await page.waitForTimeout(300);
  }
  const actual = await page
    .locator('[data-testid="participant-count"]')
    .textContent()
    .catch(() => "<missing>");
  throw new Error(`Expected participant count ${expected}, got "${actual}"`);
}

async function main() {
  const results = {
    startedAt: new Date().toISOString(),
    webUrl: WEB_URL,
    checks: {},
    consoleErrors: [],
    stats: {},
    screenshots: [],
  };

  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
      "--use-gl=angle",
      "--use-angle=swiftshader",
    ],
  });

  const ts = Date.now();
  const password = "TestPassword123!";

  try {
    const ctxAlice = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const ctxBob = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const ctxCharlie = await browser.newContext({ viewport: { width: 1360, height: 860 } });

    const pageAlice = await ctxAlice.newPage();
    const pageBob = await ctxBob.newPage();
    const pageCharlie = await ctxCharlie.newPage();

    for (const [label, p] of [
      ["Alice", pageAlice],
      ["Bob", pageBob],
      ["Charlie", pageCharlie],
    ]) {
      await attachWebRTCProbe(p);
      p.on("pageerror", (err) => {
        results.consoleErrors.push(`${label} pageerror: ${err.message}`);
      });
    }

    const alice = await registerUser(pageAlice, {
      displayName: `Алиса Созвон ${ts}`,
      email: `alice-incall-${ts}@company.local`,
      password,
    });
    const bob = await registerUser(pageBob, {
      displayName: `Боб Приглашённый ${ts}`,
      email: `bob-incall-${ts}@company.local`,
      password,
    });
    const charlie = await registerUser(pageCharlie, {
      displayName: `Чарли Третий ${ts}`,
      email: `charlie-incall-${ts}@company.local`,
      password,
    });
    results.checks.usersRegistered = true;

    // ------------------------------------------------------------------
    // 1. Alice creates & joins a VCS meeting, then calls Bob from inside
    // ------------------------------------------------------------------
    const meetingTitle = `Планерка ${ts}`;
    const createRes = await fetch(`${API_URL}/api/v1/meetings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.token}`,
      },
      body: JSON.stringify({ title: meetingTitle }),
    });
    assert(createRes.ok, `Failed to create meeting: ${createRes.status}`);
    const { meeting } = await createRes.json();

    await pageAlice.getByTestId("nav-tab-meetings").click();
    await pageAlice.waitForSelector(`text=${meetingTitle}`, { timeout: 10_000 });
    await pageAlice.getByText(meetingTitle).first().click();
    await pageAlice.getByRole("button", { name: /Войти/i }).first().click();
    await pageAlice.waitForSelector('[data-testid="prejoin-join"]', { timeout: 10_000 });
    await pageAlice.getByTestId("prejoin-join").click();
    await pageAlice.waitForSelector('[data-testid="invite-to-call-btn"]', { timeout: 15_000 });
    results.checks.aliceInMeeting = true;

    // Alice opens in-call invite modal and calls Bob
    await pageAlice.getByTestId("invite-to-call-btn").click();
    await pageAlice.waitForSelector('[data-testid="call-invite-modal"]', { timeout: 5_000 });
    await pageAlice.getByTestId("call-invite-search").fill(`Боб Приглашённый ${ts}`);
    const bobCallBtn = pageAlice.getByTestId(`call-invite-user-${bob.user.id}`);
    await bobCallBtn.waitFor({ state: "visible", timeout: 8_000 });
    await bobCallBtn.click();

    await pageAlice.waitForSelector(`[data-testid="ringing-invite-row-${bob.user.id}"]`, {
      timeout: 8_000,
    });
    const inviteModalShot = path.join(OUT_DIR, "e2e-in-call-invite-modal.png");
    await pageAlice.screenshot({ path: inviteModalShot });
    results.screenshots.push(inviteModalShot);

    // Bob receives incoming call modal with meeting invitation label
    await pageBob.waitForSelector('[data-testid="incoming-call-modal"]', { timeout: 10_000 });
    const modalText = await pageBob.getByTestId("incoming-call-modal").textContent();
    assert(
      modalText && modalText.includes("Приглашение в созвон") && modalText.includes(meetingTitle),
      `Unexpected incoming modal text for Bob: ${modalText}`,
    );
    const incomingShot = path.join(OUT_DIR, "e2e-in-call-incoming-modal.png");
    await pageBob.screenshot({ path: incomingShot });
    results.screenshots.push(incomingShot);

    // Verify /api/v1/calls/active also lists the ringing meeting invite for Bob
    const activeCallsRes = await fetch(`${API_URL}/api/v1/calls/active`, {
      headers: { Authorization: `Bearer ${bob.token}` },
    });
    const activeCallsJson = await activeCallsRes.json();
    const matchedActive = activeCallsJson.incomingCalls.find((c) => c.callId === meeting.id);
    assert(
      matchedActive && matchedActive.callKind === "meeting",
      `GET /api/v1/calls/active missing meeting invite: ${JSON.stringify(activeCallsJson)}`,
    );
    results.checks.activeCallsListsMeetingInvite = true;

    // Bob accepts the meeting call-in
    await pageBob.getByTestId("accept-call-btn").click();
    await pageBob.waitForSelector('[data-testid="participant-count"]', { timeout: 15_000 });
    await waitForParticipantCount(pageAlice, 2, 15_000);
    await waitForParticipantCount(pageBob, 2, 15_000);
    await pageAlice.getByTestId("close-call-invite-modal").click();

    // Wait briefly for WebRTC media flow & verify bidirectional audio bytes
    await pageAlice.waitForTimeout(2500);
    const aliceStats = await collectAudioStats(pageAlice);
    const bobStats = await collectAudioStats(pageBob);
    results.stats.meetingCallIn = { aliceStats, bobStats };
    assert(
      aliceStats.audioOutboundBytes > 0 && bobStats.audioInboundBytes > 0,
      `Audio Alice->Bob failed: ${JSON.stringify({ aliceStats, bobStats })}`,
    );
    assert(
      bobStats.audioOutboundBytes > 0 && aliceStats.audioInboundBytes > 0,
      `Audio Bob->Alice failed: ${JSON.stringify({ aliceStats, bobStats })}`,
    );
    results.checks.meetingCallInAcceptedWithWebRTC = true;

    const joinedShot = path.join(OUT_DIR, "e2e-in-call-joined.png");
    await pageAlice.screenshot({ path: joinedShot });
    results.screenshots.push(joinedShot);

    // Bob leaves -> Alice's meeting MUST remain active!
    await pageBob.getByTestId("leave-meeting").click();
    await pageBob.waitForSelector('[data-testid="nav-tab-chats"]', { timeout: 10_000 });
    await waitForParticipantCount(pageAlice, 1, 10_000);
    assert(
      await pageAlice.getByTestId("invite-to-call-btn").isVisible(),
      "Alice should still be in the meeting after Bob leaves",
    );
    results.checks.invitedParticipantLeaveKeepsMeetingAlive = true;

    // ------------------------------------------------------------------
    // 2. Decline & Cancel from inside active meeting
    // ------------------------------------------------------------------
    await pageAlice.getByTestId("invite-to-call-btn").click();
    await pageAlice.getByTestId("call-invite-search").fill(`Чарли Третий ${ts}`);
    const charlieCallBtn = pageAlice.getByTestId(`call-invite-user-${charlie.user.id}`);
    await charlieCallBtn.waitFor({ state: "visible", timeout: 8_000 });
    await charlieCallBtn.click();

    await pageCharlie.waitForSelector('[data-testid="incoming-call-modal"]', { timeout: 10_000 });
    await pageCharlie.getByTestId("decline-call-btn").click();
    await pageCharlie.waitForSelector('[data-testid="incoming-call-modal"]', {
      state: "detached",
      timeout: 8_000,
    });
    await pageAlice.waitForSelector("text=Отклонил(а) вызов", { timeout: 8_000 });
    assert(
      await pageAlice.getByTestId("call-invite-modal").isVisible(),
      "Alice's meeting should stay active after Charlie declines",
    );
    results.checks.declineDoesNotEndMeeting = true;

    // Call Charlie again and cancel from Alice's side
    await pageAlice.getByTestId(`call-invite-user-${charlie.user.id}`).click();
    await pageCharlie.waitForSelector('[data-testid="incoming-call-modal"]', { timeout: 10_000 });
    await pageAlice.getByTestId(`cancel-invite-${charlie.user.id}`).click();
    await pageCharlie.waitForSelector('[data-testid="incoming-call-modal"]', {
      state: "detached",
      timeout: 8_000,
    });
    results.checks.cancelStopsRingingForInvitee = true;

    await pageAlice.getByTestId("close-call-invite-modal").click();
    await pageAlice.getByTestId("leave-meeting").click();
    await pageAlice.waitForSelector('[data-testid="nav-tab-chats"]', { timeout: 10_000 });

    // ------------------------------------------------------------------
    // 3. Direct 1-on-1 call (Alice <-> Bob) -> add Charlie on the fly!
    // ------------------------------------------------------------------
    const dmRes = await fetch(`${API_URL}/api/v1/conversations/dm`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.token}`,
      },
      body: JSON.stringify({ targetUserId: bob.user.id }),
    });
    assert(dmRes.ok, `Failed to create DM: ${dmRes.status}`);

    await pageAlice.getByTestId("nav-tab-chats").click();
    await pageAlice.waitForSelector(`text=Боб Приглашённый ${ts}`, { timeout: 10_000 });
    await pageAlice.getByText(`Боб Приглашённый ${ts}`).first().click();
    await pageAlice.waitForSelector('[data-testid="direct-call-btn"]', { timeout: 8_000 });
    await pageAlice.getByTestId("direct-call-btn").click();

    await pageBob.waitForSelector('[data-testid="incoming-call-modal"]', { timeout: 10_000 });
    await pageBob.getByTestId("accept-call-btn").click();
    await waitForParticipantCount(pageAlice, 2, 15_000);
    await waitForParticipantCount(pageBob, 2, 15_000);

    // Alice invites Charlie into the active 1-on-1 direct call
    await pageAlice.getByTestId("invite-to-call-btn").click();
    await pageAlice.getByTestId("call-invite-search").fill(`Чарли Третий ${ts}`);
    const charlieDirectBtn = pageAlice.getByTestId(`call-invite-user-${charlie.user.id}`);
    await charlieDirectBtn.waitFor({ state: "visible", timeout: 8_000 });
    await charlieDirectBtn.click();

    await pageCharlie.waitForSelector('[data-testid="incoming-call-modal"]', { timeout: 10_000 });
    await pageCharlie.getByTestId("accept-call-btn").click();

    await waitForParticipantCount(pageAlice, 3, 15_000);
    await waitForParticipantCount(pageBob, 3, 15_000);
    await waitForParticipantCount(pageCharlie, 3, 15_000);
    await pageAlice.getByTestId("close-call-invite-modal").click();

    const threeWayShot = path.join(OUT_DIR, "e2e-in-call-three-way-direct.png");
    await pageAlice.screenshot({ path: threeWayShot });
    results.screenshots.push(threeWayShot);
    results.checks.directCallExpandedToThreeWay = true;

    // Charlie leaves -> Alice & Bob stay connected!
    await pageCharlie.getByTestId("leave-meeting").click();
    await pageCharlie.waitForSelector('[data-testid="nav-tab-chats"]', { timeout: 10_000 });
    await waitForParticipantCount(pageAlice, 2, 10_000);
    results.checks.thirdParticipantLeaveKeepsDirectCallAlive = true;

    // Clean up direct call
    await pageAlice.getByTestId("leave-meeting").click();

    results.finishedAt = new Date().toISOString();
    results.ok = results.consoleErrors.length === 0;
    console.log(JSON.stringify(results, null, 2));
    if (!results.ok) {
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
