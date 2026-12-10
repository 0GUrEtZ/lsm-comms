#!/usr/bin/env node
/**
 * LSM.Comms Phase 1A — API Security, Isolation, Range Streaming & Self-Hosted Assets Audit
 * Uses native Node 22+ fetch / FormData / File.
 */

const API_BASE = process.env.API_BASE || "http://127.0.0.1:4000";
const WEB_BASE = process.env.WEB_BASE || "http://localhost:5173";

// Valid 1x1 PNG (67 bytes)
const VALID_PNG_BYTES = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
    "0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

const results = [];

function record(name, pass, details = {}) {
  results.push({ name, pass: Boolean(pass), details });
}

async function jsonFetch(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function run() {
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const email = `sec-audit-${suffix}@lsm.local`;
  const password = "AuditPassword123!";

  // 0. Register temporary employee
  const reg = await jsonFetch(`${API_BASE}/api/v1/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email,
      password,
      displayName: "Security Auditor",
    }),
  });
  if (reg.status !== 201 || !reg.json?.token) {
    throw new Error(`Failed to register test employee: HTTP ${reg.status} ${reg.text}`);
  }
  const hostToken = reg.json.token;

  // Create Meeting A (lobby off) & Meeting B (lobby off initially)
  const createA = await jsonFetch(`${API_BASE}/api/v1/meetings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${hostToken}`,
    },
    body: JSON.stringify({ title: `Audit Meeting A ${suffix}`, lobbyEnabled: false }),
  });
  const createB = await jsonFetch(`${API_BASE}/api/v1/meetings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${hostToken}`,
    },
    body: JSON.stringify({ title: `Audit Meeting B ${suffix}`, lobbyEnabled: false }),
  });

  if (createA.status !== 201 || createB.status !== 201) {
    throw new Error(
      `Failed to create meetings: A=${createA.status}, B=${createB.status}`,
    );
  }

  const meetingA = createA.json.meeting;
  const meetingB = createB.json.meeting;

  // Upload an attachment into Meeting B as host so we can test cross-meeting attachment isolation
  const formB = new FormData();
  formB.append(
    "file",
    new File([VALID_PNG_BYTES], "secret-b.png", { type: "image/png" }),
  );
  formB.append("caption", "Confidential B attachment");
  const uploadB = await jsonFetch(
    `${API_BASE}/api/v1/conversations/${meetingB.conversationId}/attachments`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${hostToken}` },
      body: formB,
    },
  );
  if (uploadB.status !== 201 || !uploadB.json?.attachment?.id) {
    throw new Error(`Failed to upload attachment in B: HTTP ${uploadB.status} ${uploadB.text}`);
  }
  const attInB = uploadB.json.attachment.id;

  // Obtain Guest token for Meeting A
  const joinGuestA = await jsonFetch(
    `${API_BASE}/api/v1/meetings/slug/${meetingA.inviteSlug}/join-guest`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ displayName: "Guest Alpha" }),
    },
  );
  if (joinGuestA.status !== 200 || !joinGuestA.json?.chatToken) {
    throw new Error(`Failed to join Meeting A as guest: HTTP ${joinGuestA.status} ${joinGuestA.text}`);
  }
  const guestTokenA = joinGuestA.json.chatToken;

  // -------------------------------------------------------------------------
  // 1. Meeting guest isolation
  // -------------------------------------------------------------------------
  const getMsgB = await jsonFetch(
    `${API_BASE}/api/v1/conversations/${meetingB.conversationId}/messages`,
    { headers: { Authorization: `Bearer ${guestTokenA}` } },
  );
  record("guest_isolation.get_messages_other_meeting", getMsgB.status === 403, {
    expected: 403,
    actual: getMsgB.status,
  });

  const postMsgB = await jsonFetch(
    `${API_BASE}/api/v1/conversations/${meetingB.conversationId}/messages`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${guestTokenA}`,
      },
      body: JSON.stringify({ content: "Cross-meeting injection attempt" }),
    },
  );
  record("guest_isolation.post_messages_other_meeting", postMsgB.status === 403, {
    expected: 403,
    actual: postMsgB.status,
  });

  const getAttB = await jsonFetch(`${API_BASE}/api/v1/attachments/${attInB}`, {
    headers: { Authorization: `Bearer ${guestTokenA}` },
  });
  record("guest_isolation.get_attachment_other_meeting", getAttB.status === 403, {
    expected: 403,
    actual: getAttB.status,
  });

  // -------------------------------------------------------------------------
  // 2. Lobby token forgery & reject flow
  // -------------------------------------------------------------------------
  const enableLobbyB = await jsonFetch(`${API_BASE}/api/v1/meetings/${meetingB.id}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${hostToken}`,
    },
    body: JSON.stringify({ lobbyEnabled: true }),
  });
  record(
    "lobby.enable_on_meeting_b",
    enableLobbyB.status === 200 && enableLobbyB.json?.meeting?.lobbyEnabled === true,
    { status: enableLobbyB.status, lobbyEnabled: enableLobbyB.json?.meeting?.lobbyEnabled },
  );

  const guestReqB = await jsonFetch(
    `${API_BASE}/api/v1/meetings/slug/${meetingB.inviteSlug}/join-guest`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ displayName: "Lobby Guest" }),
    },
  );
  const reqId = guestReqB.json?.requestId;
  const waitingToken = guestReqB.json?.waitingToken;
  record(
    "lobby.guest_requests_join_202",
    guestReqB.status === 202 &&
      guestReqB.json?.waiting === true &&
      typeof reqId === "string" &&
      typeof waitingToken === "string",
    { status: guestReqB.status, waiting: guestReqB.json?.waiting, hasReqId: Boolean(reqId) },
  );

  const forgedStatus = await jsonFetch(
    `${API_BASE}/api/v1/meetings/slug/${meetingB.inviteSlug}/lobby/${reqId}/status?waitingToken=forged`,
  );
  record("lobby.forged_waiting_token_401", forgedStatus.status === 401, {
    expected: 401,
    actual: forgedStatus.status,
  });

  const rejectRes = await jsonFetch(
    `${API_BASE}/api/v1/meetings/${meetingB.id}/lobby/${reqId}/reject`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${hostToken}` },
    },
  );
  record(
    "lobby.host_rejects_request",
    rejectRes.status === 200 && rejectRes.json?.ok === true,
    { status: rejectRes.status, body: rejectRes.json },
  );

  const validStatusAfterReject = await jsonFetch(
    `${API_BASE}/api/v1/meetings/slug/${meetingB.inviteSlug}/lobby/${reqId}/status?waitingToken=${encodeURIComponent(waitingToken || "")}`,
  );
  record(
    "lobby.valid_token_sees_rejected",
    validStatusAfterReject.status === 200 && validStatusAfterReject.json?.status === "rejected",
    { status: validStatusAfterReject.status, body: validStatusAfterReject.json },
  );

  const lobbyListAfterReject = await jsonFetch(
    `${API_BASE}/api/v1/meetings/${meetingB.id}/lobby`,
    { headers: { Authorization: `Bearer ${hostToken}` } },
  );
  const stillPending = Array.isArray(lobbyListAfterReject.json?.requests)
    ? lobbyListAfterReject.json.requests.some((r) => r.id === reqId)
    : true;
  record(
    "lobby.rejected_request_removed_from_pending",
    lobbyListAfterReject.status === 200 && !stillPending,
    {
      status: lobbyListAfterReject.status,
      pendingCount: lobbyListAfterReject.json?.requests?.length,
      stillPending,
    },
  );

  // -------------------------------------------------------------------------
  // 3. HTTP Range streaming (206 / 416) & UTF-8 filenames + Recordings auth
  // -------------------------------------------------------------------------
  const utf8Filename = "скрин-теста.png";
  const formA = new FormData();
  formA.append(
    "file",
    new File([VALID_PNG_BYTES], utf8Filename, { type: "image/png" }),
  );
  const uploadUtf8 = await jsonFetch(
    `${API_BASE}/api/v1/conversations/${meetingA.conversationId}/attachments`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${hostToken}` },
      body: formA,
    },
  );
  const attIdUtf8 = uploadUtf8.json?.attachment?.id;
  record(
    "range_utf8.upload_russian_png",
    uploadUtf8.status === 201 &&
      typeof attIdUtf8 === "string" &&
      uploadUtf8.json?.attachment?.fileName === utf8Filename,
    {
      status: uploadUtf8.status,
      returnedFileName: uploadUtf8.json?.attachment?.fileName,
      sizeBytes: uploadUtf8.json?.attachment?.sizeBytes,
    },
  );

  const rangeRes = await fetch(`${API_BASE}/api/v1/attachments/${attIdUtf8}`, {
    headers: {
      Authorization: `Bearer ${hostToken}`,
      Range: "bytes=0-15",
    },
  });
  const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
  const contentRange = rangeRes.headers.get("content-range") || "";
  const contentDisposition = rangeRes.headers.get("content-disposition") || "";
  const rangeMatchesPrefix = /^bytes 0-15\//.test(contentRange);
  const bytesExact =
    rangeBuf.length === 16 && rangeBuf.equals(VALID_PNG_BYTES.subarray(0, 16));
  const hasUtf8Disposition = contentDisposition.includes(
    `filename*=UTF-8''${encodeURIComponent(utf8Filename)}`,
  );
  record(
    "range_utf8.partial_content_206_exact_16_bytes",
    rangeRes.status === 206 && rangeMatchesPrefix && bytesExact && hasUtf8Disposition,
    {
      status: rangeRes.status,
      contentRange,
      contentDisposition,
      byteLength: rangeBuf.length,
      bytesMatchPngHeader: bytesExact,
      hasUtf8Disposition,
    },
  );

  const rangeInvalidRes = await fetch(`${API_BASE}/api/v1/attachments/${attIdUtf8}`, {
    headers: {
      Authorization: `Bearer ${hostToken}`,
      Range: "bytes=9999999-",
    },
  });
  record("range_utf8.invalid_range_416", rangeInvalidRes.status === 416, {
    expected: 416,
    actual: rangeInvalidRes.status,
  });

  const recStreamGuest = await jsonFetch(
    `${API_BASE}/api/v1/recordings/00000000-0000-0000-0000-000000000000/stream`,
    { headers: { Authorization: `Bearer ${guestTokenA}` } },
  );
  record(
    "recordings.guest_denied_401_or_403",
    recStreamGuest.status === 401 || recStreamGuest.status === 403,
    { expected: "401 or 403", actual: recStreamGuest.status },
  );

  // -------------------------------------------------------------------------
  // 4. Guest reaction/pin restriction on meetings
  // -------------------------------------------------------------------------
  const hostMsgA = await jsonFetch(
    `${API_BASE}/api/v1/conversations/${meetingA.conversationId}/messages`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${hostToken}`,
      },
      body: JSON.stringify({ content: "Host message for reaction/pin test" }),
    },
  );
  const msgIdA = hostMsgA.json?.message?.id;

  const guestReact = await jsonFetch(
    `${API_BASE}/api/v1/conversations/${meetingA.conversationId}/messages/${msgIdA}/reactions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${guestTokenA}`,
      },
      body: JSON.stringify({ emoji: "👍" }),
    },
  );
  record("guest_restrictions.reaction_403", guestReact.status === 403, {
    expected: 403,
    actual: guestReact.status,
  });

  const guestPin = await jsonFetch(
    `${API_BASE}/api/v1/conversations/${meetingA.conversationId}/messages/${msgIdA}/pin`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${guestTokenA}`,
      },
      body: JSON.stringify({ pinned: true }),
    },
  );
  record("guest_restrictions.pin_403", guestPin.status === 403, {
    expected: 403,
    actual: guestPin.status,
  });

  // -------------------------------------------------------------------------
  // 5. Host moderation endpoint
  // -------------------------------------------------------------------------
  const modRes = await jsonFetch(`${API_BASE}/api/v1/meetings/${meetingA.id}/moderate`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${hostToken}`,
    },
    body: JSON.stringify({ action: "mute_all" }),
  });
  record(
    "moderation.host_mute_all_200",
    modRes.status === 200 && modRes.json?.ok === true,
    { status: modRes.status, body: modRes.json },
  );

  // -------------------------------------------------------------------------
  // 6. Self-hosted Pre-Join assets
  // -------------------------------------------------------------------------
  const assetPaths = [
    "/mediapipe/selfie_segmenter.tflite",
    "/mediapipe/blaze_face_short_range.tflite",
    "/mediapipe/wasm/vision_wasm_internal.wasm",
    "/backgrounds/studio-indigo.png",
  ];
  for (const assetPath of assetPaths) {
    const res = await fetch(`${WEB_BASE}${assetPath}`);
    const buf = await res.arrayBuffer();
    const contentType = res.headers.get("content-type") || "";
    const ok = res.status === 200 && buf.byteLength > 0;
    record(`assets.fetch_${assetPath.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_|_$/g, "")}`, ok, {
      url: `${WEB_BASE}${assetPath}`,
      status: res.status,
      contentType,
      byteLength: buf.byteLength,
    });
  }

  // -------------------------------------------------------------------------
  // 7. Phase 2A / Audit P0 hardening checks (SVG XSS, Cross-Employee IDOR, UUID params)
  // -------------------------------------------------------------------------
  const svgForm = new FormData();
  svgForm.append(
    "file",
    new File(['<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'], "xss.svg", {
      type: "image/svg+xml",
    }),
  );
  const svgUpload = await jsonFetch(
    `${API_BASE}/api/v1/conversations/${meetingA.conversationId}/attachments`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${hostToken}` },
      body: svgForm,
    },
  );
  const svgAtt = svgUpload.json?.attachment;
  const svgGet = await fetch(`${API_BASE}/api/v1/attachments/${svgAtt?.id}`, {
    headers: { Authorization: `Bearer ${hostToken}` },
  });
  const svgDisp = svgGet.headers.get("content-disposition") || "";
  const svgNosniff = svgGet.headers.get("x-content-type-options") || "";
  const svgCsp = svgGet.headers.get("content-security-policy") || "";
  const svgCache = svgGet.headers.get("cache-control") || "";
  record(
    "xss_defense.svg_forced_attachment_and_sandbox_csp",
    svgUpload.status === 201 &&
      svgAtt?.kind === "file" &&
      svgGet.status === 200 &&
      svgDisp.startsWith("attachment;") &&
      svgNosniff === "nosniff" &&
      svgCsp.includes("sandbox") &&
      svgCache.includes("no-store"),
    {
      kind: svgAtt?.kind,
      disposition: svgDisp,
      nosniff: svgNosniff,
      csp: svgCsp,
      cacheControl: svgCache,
    },
  );

  // Cross-employee IDOR check on meeting moderation & settings
  const emp2Email = `audit-emp2-${Date.now()}@lsm.local`;
  const emp2Reg = await jsonFetch(`${API_BASE}/api/v1/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: emp2Email,
      password: "Password123!",
      displayName: "Employee Two",
    }),
  });
  const emp2Token = emp2Reg.json?.token;
  const idorPatch = await jsonFetch(`${API_BASE}/api/v1/meetings/${meetingA.id}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${emp2Token}`,
    },
    body: JSON.stringify({ lobbyEnabled: true }),
  });
  const idorMod = await jsonFetch(`${API_BASE}/api/v1/meetings/${meetingA.id}/moderate`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${emp2Token}`,
    },
    body: JSON.stringify({ action: "mute_all" }),
  });
  record(
    "idor.non_host_employee_blocked_403",
    idorPatch.status === 403 && idorMod.status === 403,
    { patchStatus: idorPatch.status, moderateStatus: idorMod.status },
  );

  const invalidUuidRes = await jsonFetch(`${API_BASE}/api/v1/meetings/not-a-uuid/lobby`, {
    headers: { Authorization: `Bearer ${hostToken}` },
  });
  record("validation.invalid_uuid_returns_404_not_500", invalidUuidRes.status === 404, {
    expected: 404,
    actual: invalidUuidRes.status,
  });

  // Non-admin employee cannot edit contact tags (403)
  const nonAdminTagEdit = await jsonFetch(
    `${API_BASE}/api/v1/users/${emp2Reg.json?.user?.id}/tags`,
    {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${emp2Token}`,
      },
      body: JSON.stringify({ tags: ["Hacked"] }),
    },
  );
  record("contacts.non_admin_cannot_edit_tags_403", nonAdminTagEdit.status === 403, {
    expected: 403,
    actual: nonAdminTagEdit.status,
  });

  const passed = results.filter((r) => r.pass).length;
  const failed = results.filter((r) => !r.pass);

  console.log(
    JSON.stringify(
      {
        summary: {
          total: results.length,
          passed,
          failed: failed.length,
          allPassed: failed.length === 0,
        },
        checks: results,
      },
      null,
      2,
    ),
  );

  process.exit(failed.length === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error(
    JSON.stringify(
      {
        summary: { total: results.length, passed: results.filter((r) => r.pass).length, failed: 1, allPassed: false },
        error: err instanceof Error ? err.message : String(err),
        checks: results,
      },
      null,
      2,
    ),
  );
  process.exit(1);
});
