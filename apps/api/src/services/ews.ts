import { createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type {
  AvailabilityBusyType,
  ExchangeAuthType,
  ExchangeCalendarAttendeeDTO,
  ExchangeContactDTO,
  ExchangeEmailAddressDTO,
  ExchangeMailAttachmentDTO,
  ExchangeMailFolder,
  ExchangeMailImportance,
  MeetingRecurrenceRule,
  WorkingHoursDTO,
} from "@lsm/shared";
import { validateOutboundUrl } from "./url-guard.js";

export interface EwsConnectionConfig {
  ewsUrl: string;
  username: string;
  password: string;
  authType: ExchangeAuthType;
  allowSelfSignedTls: boolean;
}

export interface EwsCalendarItemInput {
  subject: string;
  bodyHtml: string;
  startIso: string;
  endIso: string;
  location: string;
  attendeeEmails: string[];
  recurrence: MeetingRecurrenceRule | null;
}

export interface EwsCalendarEventItem {
  ewsItemId: string;
  ewsChangeKey: string | null;
  subject: string;
  bodyPreview: string | null;
  location: string | null;
  organizerName: string | null;
  organizerEmail: string | null;
  startAt: string;
  endAt: string;
  isAllDay: boolean;
  isRecurring: boolean;
  isCancelled: boolean;
  myResponseType: string | null;
  attendees: ExchangeCalendarAttendeeDTO[];
}

export interface EwsMailItem {
  ewsItemId: string;
  ewsChangeKey: string | null;
  conversationId: string | null;
  internetMessageId: string | null;
  inReplyTo: string | null;
  folder: ExchangeMailFolder;
  subject: string;
  fromName: string | null;
  fromEmail: string | null;
  toRecipients: ExchangeEmailAddressDTO[];
  ccRecipients: ExchangeEmailAddressDTO[];
  bccRecipients: ExchangeEmailAddressDTO[];
  bodyPreview: string | null;
  bodyText: string | null;
  bodyHtml: string | null;
  importance: ExchangeMailImportance;
  isRead: boolean;
  hasAttachments: boolean;
  attachments: ExchangeMailAttachmentDTO[];
  receivedAt: string;
}

export interface EwsMailFolderItem {
  ewsFolderId: string;
  ewsChangeKey: string | null;
  displayName: string;
  totalCount: number;
  unreadCount: number;
}

export interface EwsSendMailInput {
  to: string[];
  cc: string[];
  bcc?: string[];
  subject: string;
  body: string;
  isHtml: boolean;
  importance?: ExchangeMailImportance;
  inReplyTo?: string | null;
  saveAsDraft?: boolean;
}

// ---------------------------------------------------------------------------
// Pure-JS MD4 for NTLMv2 NT Hash (OpenSSL 3 in Node 22 disables MD4)
// ---------------------------------------------------------------------------

function rotl32(x: number, n: number): number {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

function md4(input: Buffer): Buffer {
  const bitLen = BigInt(input.length) * 8n;
  const padLen = (56 - ((input.length + 1) % 64) + 64) % 64;
  const padded = Buffer.alloc(input.length + 1 + padLen + 8);
  input.copy(padded, 0);
  padded[input.length] = 0x80;
  padded.writeBigUInt64LE(bitLen, padded.length - 8);

  let a = 0x67452301;
  let b = 0xefcdab89;
  let c = 0x98badcfe;
  let d = 0x10325476;

  const X = new Uint32Array(16);

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) {
      X[i] = padded.readUInt32LE(offset + i * 4);
    }

    const AA = a;
    const BB = b;
    const CC = c;
    const DD = d;

    const F = (x: number, y: number, z: number) => ((x & y) | (~x & z)) >>> 0;
    const G = (x: number, y: number, z: number) => ((x & y) | (x & z) | (y & z)) >>> 0;
    const H = (x: number, y: number, z: number) => (x ^ y ^ z) >>> 0;

    // Round 1
    const r1: Array<[number, number]> = [
      [0, 3], [1, 7], [2, 11], [3, 19],
      [4, 3], [5, 7], [6, 11], [7, 19],
      [8, 3], [9, 7], [10, 11], [11, 19],
      [12, 3], [13, 7], [14, 11], [15, 19],
    ];
    for (let i = 0; i < 16; i += 4) {
      a = rotl32((a + F(b, c, d) + X[r1[i]![0]]!) >>> 0, r1[i]![1]);
      d = rotl32((d + F(a, b, c) + X[r1[i + 1]![0]]!) >>> 0, r1[i + 1]![1]);
      c = rotl32((c + F(d, a, b) + X[r1[i + 2]![0]]!) >>> 0, r1[i + 2]![1]);
      b = rotl32((b + F(c, d, a) + X[r1[i + 3]![0]]!) >>> 0, r1[i + 3]![1]);
    }

    // Round 2
    const r2: Array<[number, number]> = [
      [0, 3], [4, 5], [8, 9], [12, 13],
      [1, 3], [5, 5], [9, 9], [13, 13],
      [2, 3], [6, 5], [10, 9], [14, 13],
      [3, 3], [7, 5], [11, 9], [15, 13],
    ];
    for (let i = 0; i < 16; i += 4) {
      a = rotl32((a + G(b, c, d) + X[r2[i]![0]]! + 0x5a827999) >>> 0, r2[i]![1]);
      d = rotl32((d + G(a, b, c) + X[r2[i + 1]![0]]! + 0x5a827999) >>> 0, r2[i + 1]![1]);
      c = rotl32((c + G(d, a, b) + X[r2[i + 2]![0]]! + 0x5a827999) >>> 0, r2[i + 2]![1]);
      b = rotl32((b + G(c, d, a) + X[r2[i + 3]![0]]! + 0x5a827999) >>> 0, r2[i + 3]![1]);
    }

    // Round 3
    const r3: Array<[number, number]> = [
      [0, 3], [8, 9], [4, 11], [12, 15],
      [2, 3], [10, 9], [6, 11], [14, 15],
      [1, 3], [9, 9], [5, 11], [13, 15],
      [3, 3], [11, 9], [7, 11], [15, 15],
    ];
    for (let i = 0; i < 16; i += 4) {
      a = rotl32((a + H(b, c, d) + X[r3[i]![0]]! + 0x6ed9eba1) >>> 0, r3[i]![1]);
      d = rotl32((d + H(a, b, c) + X[r3[i + 1]![0]]! + 0x6ed9eba1) >>> 0, r3[i + 1]![1]);
      c = rotl32((c + H(d, a, b) + X[r3[i + 2]![0]]! + 0x6ed9eba1) >>> 0, r3[i + 2]![1]);
      b = rotl32((b + H(c, d, a) + X[r3[i + 3]![0]]! + 0x6ed9eba1) >>> 0, r3[i + 3]![1]);
    }

    a = (a + AA) >>> 0;
    b = (b + BB) >>> 0;
    c = (c + CC) >>> 0;
    d = (d + DD) >>> 0;
  }

  const out = Buffer.alloc(16);
  out.writeUInt32LE(a, 0);
  out.writeUInt32LE(b, 4);
  out.writeUInt32LE(c, 8);
  out.writeUInt32LE(d, 12);
  return out;
}

// ---------------------------------------------------------------------------
// NTLMv2 Handshake Helpers (Type 1 -> Type 2 -> Type 3)
// ---------------------------------------------------------------------------

function splitDomainUser(rawUsername: string): { domain: string; user: string } {
  if (rawUsername.includes("\\")) {
    const idx = rawUsername.indexOf("\\");
    return {
      domain: rawUsername.slice(0, idx),
      user: rawUsername.slice(idx + 1),
    };
  }
  return { domain: "", user: rawUsername };
}

function createNtlmType1Message(domain: string): string {
  const flags = 0x00088205; // Unicode | OEM | RequestTarget | NTLM | ExtendedSessionSecurity
  const domainBuf = Buffer.from(domain, "ascii");
  const workstationBuf = Buffer.from("LSM-COMMS", "ascii");
  const headerLen = 32;
  const buf = Buffer.alloc(headerLen + domainBuf.length + workstationBuf.length);

  buf.write("NTLMSSP\0", 0, "ascii");
  buf.writeUInt32LE(1, 8); // Type 1
  buf.writeUInt32LE(flags, 12);

  // Domain security buffer
  buf.writeUInt16LE(domainBuf.length, 16);
  buf.writeUInt16LE(domainBuf.length, 18);
  buf.writeUInt32LE(headerLen, 20);

  // Workstation security buffer
  buf.writeUInt16LE(workstationBuf.length, 24);
  buf.writeUInt16LE(workstationBuf.length, 26);
  buf.writeUInt32LE(headerLen + domainBuf.length, 28);

  domainBuf.copy(buf, headerLen);
  workstationBuf.copy(buf, headerLen + domainBuf.length);

  return `NTLM ${buf.toString("base64")}`;
}

function createNtlmType3Message(
  type2Base64: string,
  rawUsername: string,
  password: string,
): string {
  const type2 = Buffer.from(type2Base64, "base64");
  if (type2.length < 32 || type2.subarray(0, 8).toString("ascii") !== "NTLMSSP\0") {
    throw new Error("Некорректный NTLM Type 2 ответ от Exchange сервера");
  }

  const serverChallenge = type2.subarray(24, 32);
  let targetInfo = Buffer.alloc(0);
  if (type2.length >= 48) {
    const targetInfoLen = type2.readUInt16LE(40);
    const targetInfoOffset = type2.readUInt32LE(44);
    if (targetInfoLen > 0 && targetInfoOffset + targetInfoLen <= type2.length) {
      targetInfo = type2.subarray(targetInfoOffset, targetInfoOffset + targetInfoLen);
    }
  }

  const { domain, user } = splitDomainUser(rawUsername);
  const ntHash = md4(Buffer.from(password, "utf16le"));
  const ntlmv2Hash = createHmac("md5", ntHash)
    .update(Buffer.from(`${user.toUpperCase()}${domain}`, "utf16le"))
    .digest();

  const clientChallenge = randomBytes(8);
  // Windows FILETIME: 100-ns intervals since 1601-01-01
  const filetime = (BigInt(Date.now()) + 11_644_473_600_000n) * 10_000n;

  const blob = Buffer.alloc(28 + targetInfo.length + 4);
  blob.writeUInt32LE(0x00000101, 0); // RespType=1, HiRespType=1
  blob.writeUInt32LE(0, 4); // Reserved1
  blob.writeBigUInt64LE(filetime, 8);
  clientChallenge.copy(blob, 16);
  blob.writeUInt32LE(0, 24); // Reserved2
  targetInfo.copy(blob, 28);
  blob.writeUInt32LE(0, 28 + targetInfo.length); // Reserved3

  const ntProofStr = createHmac("md5", ntlmv2Hash)
    .update(Buffer.concat([serverChallenge, blob]))
    .digest();
  const ntChallengeResponse = Buffer.concat([ntProofStr, blob]);

  const lmProofStr = createHmac("md5", ntlmv2Hash)
    .update(Buffer.concat([serverChallenge, clientChallenge]))
    .digest();
  const lmChallengeResponse = Buffer.concat([lmProofStr, clientChallenge]);

  const domainBuf = Buffer.from(domain, "utf16le");
  const userBuf = Buffer.from(user, "utf16le");
  const hostBuf = Buffer.from("LSM-COMMS", "utf16le");
  const sessionKeyBuf = Buffer.alloc(0);

  const headerLen = 64;
  let offset = headerLen;

  const domainOffset = offset;
  offset += domainBuf.length;
  const userOffset = offset;
  offset += userBuf.length;
  const hostOffset = offset;
  offset += hostBuf.length;
  const lmOffset = offset;
  offset += lmChallengeResponse.length;
  const ntOffset = offset;
  offset += ntChallengeResponse.length;
  const sessionKeyOffset = offset;

  const msg = Buffer.alloc(offset);
  msg.write("NTLMSSP\0", 0, "ascii");
  msg.writeUInt32LE(3, 8); // Type 3

  // LM response
  msg.writeUInt16LE(lmChallengeResponse.length, 12);
  msg.writeUInt16LE(lmChallengeResponse.length, 14);
  msg.writeUInt32LE(lmOffset, 16);

  // NT response
  msg.writeUInt16LE(ntChallengeResponse.length, 20);
  msg.writeUInt16LE(ntChallengeResponse.length, 22);
  msg.writeUInt32LE(ntOffset, 24);

  // Domain
  msg.writeUInt16LE(domainBuf.length, 28);
  msg.writeUInt16LE(domainBuf.length, 30);
  msg.writeUInt32LE(domainOffset, 32);

  // User
  msg.writeUInt16LE(userBuf.length, 36);
  msg.writeUInt16LE(userBuf.length, 38);
  msg.writeUInt32LE(userOffset, 40);

  // Workstation
  msg.writeUInt16LE(hostBuf.length, 44);
  msg.writeUInt16LE(hostBuf.length, 46);
  msg.writeUInt32LE(hostOffset, 48);

  // Session key (empty)
  msg.writeUInt16LE(0, 52);
  msg.writeUInt16LE(0, 54);
  msg.writeUInt32LE(sessionKeyOffset, 56);

  // Flags
  msg.writeUInt32LE(0x00088205, 60);

  domainBuf.copy(msg, domainOffset);
  userBuf.copy(msg, userOffset);
  hostBuf.copy(msg, hostOffset);
  lmChallengeResponse.copy(msg, lmOffset);
  ntChallengeResponse.copy(msg, ntOffset);
  sessionKeyBuf.copy(msg, sessionKeyOffset);

  return `NTLM ${msg.toString("base64")}`;
}

// ---------------------------------------------------------------------------
// Low-level HTTP/HTTPS SOAP Transport (Basic + NTLMv2 over keep-alive)
// ---------------------------------------------------------------------------

interface RawHttpResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function sendHttpRequest(
  urlObj: URL,
  agent: http.Agent | https.Agent,
  headers: Record<string, string>,
  body: string,
  timeoutMs = 15_000,
): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const isHttps = urlObj.protocol === "https:";
    const mod = isHttps ? https : http;
    const bodyBuf = Buffer.from(body, "utf8");

    const req = mod.request(
      {
        protocol: urlObj.protocol,
        hostname: urlObj.hostname,
        port: urlObj.port || (isHttps ? 443 : 80),
        path: `${urlObj.pathname}${urlObj.search}`,
        method: "POST",
        agent,
        timeout: timeoutMs,
        headers: {
          "Content-Type": "text/xml; charset=utf-8",
          "Content-Length": String(bodyBuf.length),
          Connection: "keep-alive",
          ...headers,
        },
      },
      (res) => {
        const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let overflowed = false;
        res.on("data", (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            overflowed = true;
            req.destroy(new Error("Ответ Exchange EWS превысил допустимый размер (20 МБ)"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (overflowed) return;
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );

    req.on("timeout", () => {
      req.destroy(new Error("Таймаут подключения к Exchange EWS (15 сек)"));
    });
    req.on("error", (err) => reject(err));
    req.write(bodyBuf);
    req.end();
  });
}

function buildSoapEnvelope(bodyXml: string, extraHeaderXml = ""): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
               xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages"
               xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"
               xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Header>
    <t:RequestServerVersion Version="Exchange2013_SP1" />${extraHeaderXml ? `\n    ${extraHeaderXml}` : ""}
  </soap:Header>
  <soap:Body>
    ${bodyXml}
  </soap:Body>
</soap:Envelope>`;
}

function formatTransportError(err: unknown, hostname: string): Error {
  const e = err as { code?: string; message?: string };
  const code = e?.code || "";
  const msg = e?.message || String(err);

  if (code === "ENOTFOUND") {
    return new Error(
      `Сервер «${hostname}» не найден в DNS. Проверьте адрес сервера и подключение к корпоративному VPN.`,
    );
  }
  if (code === "ECONNREFUSED") {
    return new Error(
      `Сервер «${hostname}» отклонил подключение. Проверьте адрес, порт и корпоративный VPN.`,
    );
  }
  if (code === "ETIMEDOUT" || code === "ECONNRESET") {
    return new Error(
      `Нет ответа от сервера «${hostname}» (${code}). Возможно, требуется корпоративный VPN или доступ к EWS закрыт фаерволом.`,
    );
  }
  if (
    code === "SELF_SIGNED_CERT_IN_CHAIN" ||
    code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
    code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
    code === "CERT_HAS_EXPIRED" ||
    /certificate/i.test(msg)
  ) {
    return new Error(
      `Ошибка проверки SSL-сертификата (${code || msg}). Включите опцию «Доверять самоподписанному корпоративному SSL-сертификату».`,
    );
  }
  return err instanceof Error ? err : new Error(msg);
}

function getWwwAuthHeader(headers: http.IncomingHttpHeaders): string {
  const raw = headers["www-authenticate"];
  if (!raw) return "";
  return Array.isArray(raw) ? raw.join(", ") : raw;
}

async function performBasicSoap(
  urlObj: URL,
  agent: http.Agent | https.Agent,
  config: EwsConnectionConfig,
  soapAction: string,
  envelope: string,
): Promise<RawHttpResponse> {
  const token = Buffer.from(`${config.username}:${config.password}`, "utf8").toString("base64");
  return sendHttpRequest(
    urlObj,
    agent,
    {
      Authorization: `Basic ${token}`,
      SOAPAction: `"${soapAction}"`,
    },
    envelope,
  );
}

async function performNtlmSoap(
  urlObj: URL,
  agent: http.Agent | https.Agent,
  config: EwsConnectionConfig,
  soapAction: string,
  envelope: string,
): Promise<{ res: RawHttpResponse; noNtlmChallenge?: boolean; advertisedAuth?: string }> {
  const { domain } = splitDomainUser(config.username);
  const type1Header = createNtlmType1Message(domain);
  const challengeRes = await sendHttpRequest(
    urlObj,
    agent,
    {
      Authorization: type1Header,
      SOAPAction: `"${soapAction}"`,
    },
    "",
  );

  if (challengeRes.statusCode === 200 && challengeRes.body.includes("Envelope")) {
    return { res: challengeRes };
  }

  const advertisedAuth = getWwwAuthHeader(challengeRes.headers);
  const ntlmChallenge = advertisedAuth.match(/NTLM\s+([A-Za-z0-9+/=]+)/i)?.[1];

  if (!ntlmChallenge) {
    return { res: challengeRes, noNtlmChallenge: true, advertisedAuth };
  }

  const type3Header = createNtlmType3Message(ntlmChallenge, config.username, config.password);
  const res = await sendHttpRequest(
    urlObj,
    agent,
    {
      Authorization: type3Header,
      SOAPAction: `"${soapAction}"`,
    },
    envelope,
  );
  return { res, advertisedAuth };
}

async function callEwsSoap(
  config: EwsConnectionConfig,
  soapAction: string,
  bodyXml: string,
  options?: { allowPartialErrors?: boolean; allowAllErrors?: boolean; extraHeaderXml?: string },
): Promise<string> {
  const urlCheck = await validateOutboundUrl(config.ewsUrl, {
    requireHttps: false,
    allowPrivateNetwork: true,
  });
  if (!urlCheck.ok) {
    throw new Error(`Недопустимый EWS URL: ${urlCheck.error}`);
  }
  const urlObj = urlCheck.url;
  const isHttps = urlObj.protocol === "https:";
  const makeAgent = () =>
    isHttps
      ? new https.Agent({
          keepAlive: true,
          maxSockets: 1,
          rejectUnauthorized: !config.allowSelfSignedTls,
        })
      : new http.Agent({ keepAlive: true, maxSockets: 1 });

  const envelope = buildSoapEnvelope(bodyXml, options?.extraHeaderXml ?? "");
  let agent = makeAgent();

  try {
    let res: RawHttpResponse;
    let advertisedAuth = "";

    if (config.authType === "basic") {
      res = await performBasicSoap(urlObj, agent, config, soapAction, envelope);
      advertisedAuth = getWwwAuthHeader(res.headers);
    } else if (config.authType === "ntlm") {
      const ntlm = await performNtlmSoap(urlObj, agent, config, soapAction, envelope);
      res = ntlm.res;
      advertisedAuth = ntlm.advertisedAuth || getWwwAuthHeader(res.headers);
      if (ntlm.noNtlmChallenge && res.statusCode === 401) {
        const hint = advertisedAuth ? ` (сервер предлагает: ${advertisedAuth})` : "";
        throw new Error(
          `Exchange сервер не вернул NTLM challenge${hint}. Попробуйте режим «Авто» или «Basic Auth».`,
        );
      }
    } else {
      // "auto": сначала пробуем NTLM, при отказе и поддержке Basic — автоматически переходим на Basic
      const ntlm = await performNtlmSoap(urlObj, agent, config, soapAction, envelope);
      res = ntlm.res;
      advertisedAuth = ntlm.advertisedAuth || getWwwAuthHeader(res.headers);

      if (res.statusCode === 401 && (ntlm.noNtlmChallenge || /\bbasic\b/i.test(advertisedAuth))) {
        agent.destroy();
        agent = makeAgent();
        res = await performBasicSoap(urlObj, agent, config, soapAction, envelope);
        advertisedAuth = getWwwAuthHeader(res.headers) || advertisedAuth;
      }
    }

    if (res.statusCode >= 300 && res.statusCode < 400) {
      const loc = res.headers.location || "";
      throw new Error(
        `Exchange вернул редирект (HTTP ${res.statusCode}${loc ? ` → ${loc}` : ""}). Возможно, внешний доступ к EWS закрыт веб-формой входа или SSO.`,
      );
    }

    if (res.statusCode === 401) {
      const authHint = advertisedAuth ? ` [методы сервера: ${advertisedAuth}]` : "";
      throw new Error(
        `Ошибка авторизации Exchange (401): неверный логин, пароль или формат учётной записи (попробуйте user@domain.ru или DOMAIN\\user)${authHint}`,
      );
    }
    if (res.statusCode === 403) {
      throw new Error("Доступ к EWS запрещён политикой сервера Exchange (403)");
    }
    if (res.statusCode === 404) {
      throw new Error(
        `Точка входа EWS не найдена по адресу ${config.ewsUrl} (HTTP 404). Проверьте имя сервера.`,
      );
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      const fault = extractTagText(res.body, "faultstring") || extractTagText(res.body, "MessageText");
      throw new Error(fault || `Ошибка Exchange EWS: HTTP ${res.statusCode}`);
    }

    // Check EWS application-level ResponseClass="Error" on ResponseMessage tags only
    const hasEwsErrorTag = /<(?:[a-zA-Z0-9_-]+:)?\w*ResponseMessage\b[^>]*\bResponseClass="Error"/i.test(
      res.body,
    );
    const hasEwsSuccessTag = /<(?:[a-zA-Z0-9_-]+:)?\w*ResponseMessage\b[^>]*\bResponseClass="Success"/i.test(
      res.body,
    );
    if (
      hasEwsErrorTag &&
      !options?.allowAllErrors &&
      !(options?.allowPartialErrors && hasEwsSuccessTag)
    ) {
      const msg = extractTagText(res.body, "MessageText");
      const code = extractTagText(res.body, "ResponseCode");
      throw new Error(msg ? `Exchange EWS (${code || "Error"}): ${msg}` : "Ошибка Exchange EWS");
    }

    return res.body;
  } catch (err) {
    throw formatTransportError(err, urlObj.hostname);
  } finally {
    agent.destroy();
  }
}

// ---------------------------------------------------------------------------
// Minimal XML Helpers (Namespace-agnostic)
// ---------------------------------------------------------------------------

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function safeFromCodePoint(code: number, fallback: string): string {
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) {
    return fallback;
  }
  try {
    return String.fromCodePoint(code);
  } catch {
    return fallback;
  }
}

function safeIsoDate(raw: string | null | undefined, fallback?: Date): string {
  if (raw) {
    const d = new Date(raw);
    if (Number.isFinite(d.getTime())) {
      return d.toISOString();
    }
  }
  return (fallback ?? new Date()).toISOString();
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (match, hex: string) => safeFromCodePoint(parseInt(hex, 16), match))
    .replace(/&#([0-9]+);/g, (match, dec: string) => safeFromCodePoint(parseInt(dec, 10), match))
    .replace(/&amp;/g, "&");
}

function stripHtmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractBlocks(xml: string, localName: string): string[] {
  const re = new RegExp(
    `<(?:[a-zA-Z0-9_-]+:)?${localName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${localName}>`,
    "g",
  );
  const out: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    out.push(match[0]);
  }
  return out;
}

function extractTagText(xml: string, localName: string): string | null {
  const re = new RegExp(
    `<(?:[a-zA-Z0-9_-]+:)?${localName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${localName}>`,
  );
  const match = re.exec(xml);
  if (!match || match[1] === undefined) return null;
  return unescapeXml(match[1].trim());
}

function extractTagAttr(xml: string, localName: string, attrName: string): string | null {
  const tagRe = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${localName}\\s+([^>]+?)\\/?>`);
  const tagMatch = tagRe.exec(xml);
  if (!tagMatch || !tagMatch[1]) return null;
  const attrRe = new RegExp(`${attrName}="([^"]*)"`);
  const attrMatch = attrRe.exec(tagMatch[1]);
  return attrMatch && attrMatch[1] !== undefined ? unescapeXml(attrMatch[1]) : null;
}

function parseMailboxBlock(xml: string): ExchangeEmailAddressDTO | null {
  const email = extractTagText(xml, "EmailAddress");
  const name = extractTagText(xml, "Name");
  if (!email && !name) return null;
  return {
    name: name || email || "",
    email: email || "",
  };
}

// ---------------------------------------------------------------------------
// EWS Recurrence XML Serializer
// ---------------------------------------------------------------------------

const EWS_WEEKDAYS: Record<number, string> = {
  1: "Monday",
  2: "Tuesday",
  3: "Wednesday",
  4: "Thursday",
  5: "Friday",
  6: "Saturday",
  7: "Sunday",
};

function buildEwsRecurrenceXml(
  rule: MeetingRecurrenceRule | null | undefined,
  startIso: string,
): string {
  if (!rule || rule.frequency === "none") return "";
  const start = new Date(startIso);
  if (!Number.isFinite(start.getTime())) return "";

  const startDateOnly = start.toISOString().slice(0, 10);
  const interval = Math.max(1, Math.min(52, rule.interval || 1));

  let patternXml = "";
  if (rule.frequency === "daily") {
    patternXml = `<t:DailyRecurrence><t:Interval>${interval}</t:Interval></t:DailyRecurrence>`;
  } else if (rule.frequency === "weekdays") {
    patternXml = `<t:WeeklyRecurrence><t:Interval>1</t:Interval><t:DaysOfWeek>Monday Tuesday Wednesday Thursday Friday</t:DaysOfWeek></t:WeeklyRecurrence>`;
  } else if (rule.frequency === "weekly") {
    const dowList =
      rule.byWeekday && rule.byWeekday.length > 0
        ? Array.from(new Set(rule.byWeekday))
            .sort((a, b) => a - b)
            .map((d) => EWS_WEEKDAYS[d])
            .filter(Boolean)
        : [EWS_WEEKDAYS[start.getUTCDay() === 0 ? 7 : start.getUTCDay()] ?? "Monday"];
    patternXml = `<t:WeeklyRecurrence><t:Interval>${interval}</t:Interval><t:DaysOfWeek>${dowList.join(" ")}</t:DaysOfWeek></t:WeeklyRecurrence>`;
  } else if (rule.frequency === "monthly") {
    const dayOfMonth = start.getUTCDate();
    patternXml = `<t:AbsoluteMonthlyRecurrence><t:Interval>${interval}</t:Interval><t:DayOfMonth>${dayOfMonth}</t:DayOfMonth></t:AbsoluteMonthlyRecurrence>`;
  } else {
    return "";
  }

  let rangeXml = `<t:NoEndRecurrence><t:StartDate>${startDateOnly}</t:StartDate></t:NoEndRecurrence>`;
  if (rule.endType === "count" && rule.count) {
    rangeXml = `<t:NumberedRecurrence><t:StartDate>${startDateOnly}</t:StartDate><t:NumberOfOccurrences>${Math.max(1, Math.min(365, rule.count))}</t:NumberOfOccurrences></t:NumberedRecurrence>`;
  } else if (rule.endType === "until" && rule.until) {
    const untilDate = new Date(rule.until);
    if (Number.isFinite(untilDate.getTime())) {
      rangeXml = `<t:EndDateRecurrence><t:StartDate>${startDateOnly}</t:StartDate><t:EndDate>${untilDate.toISOString().slice(0, 10)}</t:EndDate></t:EndDateRecurrence>`;
    }
  }

  return `<t:Recurrence>${patternXml}${rangeXml}</t:Recurrence>`;
}

function buildAttendeesXml(emails: string[]): string {
  const unique = Array.from(new Set(emails.map((e) => e.trim()).filter(Boolean)));
  if (unique.length === 0) return "";
  const items = unique
    .map(
      (email) =>
        `<t:Attendee><t:Mailbox><t:EmailAddress>${escapeXml(email)}</t:EmailAddress></t:Mailbox></t:Attendee>`,
    )
    .join("");
  return `<t:RequiredAttendees>${items}</t:RequiredAttendees>`;
}

// ---------------------------------------------------------------------------
// Public EWS Operations
// ---------------------------------------------------------------------------

export async function testEwsConnection(
  config: EwsConnectionConfig,
): Promise<{ ok: true; calendarDisplayName: string; inboxUnreadCount: number }> {
  const body = `
    <m:GetFolder>
      <m:FolderShape>
        <t:BaseShape>Default</t:BaseShape>
      </m:FolderShape>
      <m:FolderIds>
        <t:DistinguishedFolderId Id="calendar" />
        <t:DistinguishedFolderId Id="inbox" />
      </m:FolderIds>
    </m:GetFolder>`;

  const xml = await callEwsSoap(
    config,
    "http://schemas.microsoft.com/exchange/services/2006/messages/GetFolder",
    body,
  );

  const calBlocks = extractBlocks(xml, "CalendarFolder");
  const folderBlocks = extractBlocks(xml, "Folder");
  const calendarDisplayName =
    (calBlocks[0] ? extractTagText(calBlocks[0], "DisplayName") : null) ?? "Календарь";
  const unreadRaw = folderBlocks[0] ? extractTagText(folderBlocks[0], "UnreadCount") : null;
  const inboxUnreadCount = unreadRaw ? Number(unreadRaw) || 0 : 0;

  return { ok: true, calendarDisplayName, inboxUnreadCount };
}

export async function ewsCreateCalendarItem(
  config: EwsConnectionConfig,
  input: EwsCalendarItemInput,
): Promise<{ itemId: string; changeKey: string | null }> {
  const hasAttendees = input.attendeeEmails.length > 0;
  const sendMode = hasAttendees ? "SendToAllAndSaveCopy" : "SendToNone";
  const recurrenceXml = buildEwsRecurrenceXml(input.recurrence, input.startIso);
  const attendeesXml = buildAttendeesXml(input.attendeeEmails);

  const body = `
    <m:CreateItem SendMeetingInvitations="${sendMode}">
      <m:SavedItemFolderId>
        <t:DistinguishedFolderId Id="calendar" />
      </m:SavedItemFolderId>
      <m:Items>
        <t:CalendarItem>
          <t:Subject>${escapeXml(input.subject)}</t:Subject>
          <t:Body BodyType="HTML">${escapeXml(input.bodyHtml)}</t:Body>
          <t:Start>${escapeXml(input.startIso)}</t:Start>
          <t:End>${escapeXml(input.endIso)}</t:End>
          <t:Location>${escapeXml(input.location)}</t:Location>
          ${attendeesXml}
          ${recurrenceXml}
        </t:CalendarItem>
      </m:Items>
    </m:CreateItem>`;

  const xml = await callEwsSoap(
    config,
    "http://schemas.microsoft.com/exchange/services/2006/messages/CreateItem",
    body,
  );

  const itemId = extractTagAttr(xml, "ItemId", "Id");
  const changeKey = extractTagAttr(xml, "ItemId", "ChangeKey");
  if (!itemId) {
    throw new Error("Exchange EWS не вернул ItemId созданной встречи");
  }
  return { itemId, changeKey };
}

export type EwsUpdateSendMode =
  | "SendToNone"
  | "SendToChangedAndSaveCopy"
  | "SendToAllAndSaveCopy";

export type EwsDeleteSendMode = "SendToNone" | "SendToAllAndSaveCopy";

export async function ewsUpdateCalendarItem(
  config: EwsConnectionConfig,
  itemId: string,
  changeKey: string | null,
  input: EwsCalendarItemInput,
  sendModeOverride?: EwsUpdateSendMode,
): Promise<{ itemId: string; changeKey: string | null }> {
  const hasAttendees = input.attendeeEmails.length > 0;
  const sendMode: EwsUpdateSendMode =
    sendModeOverride ?? (hasAttendees ? "SendToAllAndSaveCopy" : "SendToNone");
  const changeKeyAttr = changeKey ? ` ChangeKey="${escapeXml(changeKey)}"` : "";
  const recurrenceXml = buildEwsRecurrenceXml(input.recurrence, input.startIso);
  const attendeesXml = buildAttendeesXml(input.attendeeEmails);

  const updates: string[] = [
    `<t:SetItemField><t:FieldURI FieldURI="item:Subject" /><t:CalendarItem><t:Subject>${escapeXml(input.subject)}</t:Subject></t:CalendarItem></t:SetItemField>`,
    `<t:SetItemField><t:FieldURI FieldURI="item:Body" /><t:CalendarItem><t:Body BodyType="HTML">${escapeXml(input.bodyHtml)}</t:Body></t:CalendarItem></t:SetItemField>`,
    `<t:SetItemField><t:FieldURI FieldURI="calendar:Start" /><t:CalendarItem><t:Start>${escapeXml(input.startIso)}</t:Start></t:CalendarItem></t:SetItemField>`,
    `<t:SetItemField><t:FieldURI FieldURI="calendar:End" /><t:CalendarItem><t:End>${escapeXml(input.endIso)}</t:End></t:CalendarItem></t:SetItemField>`,
    `<t:SetItemField><t:FieldURI FieldURI="calendar:Location" /><t:CalendarItem><t:Location>${escapeXml(input.location)}</t:Location></t:CalendarItem></t:SetItemField>`,
  ];

  if (attendeesXml) {
    updates.push(
      `<t:SetItemField><t:FieldURI FieldURI="calendar:RequiredAttendees" /><t:CalendarItem>${attendeesXml}</t:CalendarItem></t:SetItemField>`,
    );
  } else {
    updates.push(
      `<t:DeleteItemField><t:FieldURI FieldURI="calendar:RequiredAttendees" /></t:DeleteItemField>`,
    );
  }
  if (recurrenceXml) {
    updates.push(
      `<t:SetItemField><t:FieldURI FieldURI="calendar:Recurrence" /><t:CalendarItem>${recurrenceXml}</t:CalendarItem></t:SetItemField>`,
    );
  }

  const body = `
    <m:UpdateItem ConflictResolution="AlwaysOverwrite" SendMeetingInvitationsOrCancellations="${sendMode}">
      <m:ItemChanges>
        <t:ItemChange>
          <t:ItemId Id="${escapeXml(itemId)}"${changeKeyAttr} />
          <t:Updates>${updates.join("")}</t:Updates>
        </t:ItemChange>
      </m:ItemChanges>
    </m:UpdateItem>`;

  const xml = await callEwsSoap(
    config,
    "http://schemas.microsoft.com/exchange/services/2006/messages/UpdateItem",
    body,
  );

  return {
    itemId: extractTagAttr(xml, "ItemId", "Id") ?? itemId,
    changeKey: extractTagAttr(xml, "ItemId", "ChangeKey") ?? changeKey,
  };
}

export async function ewsUpdateCalendarOccurrence(
  config: EwsConnectionConfig,
  recurringMasterId: string,
  instanceIndexOneBased: number,
  input: {
    subject?: string;
    bodyHtml?: string;
    startIso?: string;
    endIso?: string;
  },
  sendMode: EwsUpdateSendMode = "SendToAllAndSaveCopy",
): Promise<void> {
  const updates: string[] = [];
  if (input.subject !== undefined) {
    updates.push(
      `<t:SetItemField><t:FieldURI FieldURI="item:Subject" /><t:CalendarItem><t:Subject>${escapeXml(input.subject)}</t:Subject></t:CalendarItem></t:SetItemField>`,
    );
  }
  if (input.bodyHtml !== undefined) {
    updates.push(
      `<t:SetItemField><t:FieldURI FieldURI="item:Body" /><t:CalendarItem><t:Body BodyType="HTML">${escapeXml(input.bodyHtml)}</t:Body></t:CalendarItem></t:SetItemField>`,
    );
  }
  if (input.startIso !== undefined) {
    updates.push(
      `<t:SetItemField><t:FieldURI FieldURI="calendar:Start" /><t:CalendarItem><t:Start>${escapeXml(input.startIso)}</t:Start></t:CalendarItem></t:SetItemField>`,
    );
  }
  if (input.endIso !== undefined) {
    updates.push(
      `<t:SetItemField><t:FieldURI FieldURI="calendar:End" /><t:CalendarItem><t:End>${escapeXml(input.endIso)}</t:End></t:CalendarItem></t:SetItemField>`,
    );
  }
  if (updates.length === 0) return;

  const body = `
    <m:UpdateItem ConflictResolution="AlwaysOverwrite" SendMeetingInvitationsOrCancellations="${sendMode}">
      <m:ItemChanges>
        <t:ItemChange>
          <t:OccurrenceItemId RecurringMasterId="${escapeXml(recurringMasterId)}" InstanceIndex="${Math.max(1, instanceIndexOneBased)}" />
          <t:Updates>${updates.join("")}</t:Updates>
        </t:ItemChange>
      </m:ItemChanges>
    </m:UpdateItem>`;

  await callEwsSoap(
    config,
    "http://schemas.microsoft.com/exchange/services/2006/messages/UpdateItem",
    body,
  );
}

export async function ewsDeleteCalendarItem(
  config: EwsConnectionConfig,
  itemId: string,
  changeKey: string | null,
  sendMode: EwsDeleteSendMode = "SendToAllAndSaveCopy",
): Promise<void> {
  const changeKeyAttr = changeKey ? ` ChangeKey="${escapeXml(changeKey)}"` : "";
  const body = `
    <m:DeleteItem DeleteType="MoveToDeletedItems" SendMeetingCancellations="${sendMode}">
      <m:ItemIds>
        <t:ItemId Id="${escapeXml(itemId)}"${changeKeyAttr} />
      </m:ItemIds>
    </m:DeleteItem>`;

  await callEwsSoap(
    config,
    "http://schemas.microsoft.com/exchange/services/2006/messages/DeleteItem",
    body,
  );
}

export async function ewsDeleteCalendarOccurrence(
  config: EwsConnectionConfig,
  recurringMasterId: string,
  instanceIndexOneBased: number,
  sendMode: EwsDeleteSendMode = "SendToAllAndSaveCopy",
): Promise<void> {
  const body = `
    <m:DeleteItem DeleteType="MoveToDeletedItems" SendMeetingCancellations="${sendMode}">
      <m:ItemIds>
        <t:OccurrenceItemId RecurringMasterId="${escapeXml(recurringMasterId)}" InstanceIndex="${Math.max(1, instanceIndexOneBased)}" />
      </m:ItemIds>
    </m:DeleteItem>`;

  await callEwsSoap(
    config,
    "http://schemas.microsoft.com/exchange/services/2006/messages/DeleteItem",
    body,
  );
}

export async function ewsFindCalendarEvents(
  config: EwsConnectionConfig,
  startIso: string,
  endIso: string,
): Promise<EwsCalendarEventItem[]> {
  const body = `
    <m:FindItem Traversal="Shallow">
      <m:ItemShape>
        <t:BaseShape>AllProperties</t:BaseShape>
      </m:ItemShape>
      <m:CalendarView MaxEntriesReturned="200" StartDate="${escapeXml(startIso)}" EndDate="${escapeXml(endIso)}" />
      <m:ParentFolderIds>
        <t:DistinguishedFolderId Id="calendar" />
      </m:ParentFolderIds>
    </m:FindItem>`;

  const xml = await callEwsSoap(
    config,
    "http://schemas.microsoft.com/exchange/services/2006/messages/FindItem",
    body,
  );

  const blocks = extractBlocks(xml, "CalendarItem");
  const events: EwsCalendarEventItem[] = [];

  for (const block of blocks) {
    const ewsItemId = extractTagAttr(block, "ItemId", "Id");
    const startAt = extractTagText(block, "Start");
    const endAt = extractTagText(block, "End");
    if (!ewsItemId || !startAt || !endAt) continue;

    const ewsChangeKey = extractTagAttr(block, "ItemId", "ChangeKey");
    const subject = extractTagText(block, "Subject") || "(Без темы)";
    const rawBody = extractTagText(block, "Body");
    const bodyPreview = rawBody ? stripHtmlToText(rawBody).slice(0, 1500) : null;
    const location = extractTagText(block, "Location");

    const organizerBlock = extractBlocks(block, "Organizer")[0];
    const organizer = organizerBlock ? parseMailboxBlock(organizerBlock) : null;

    const attendees: ExchangeCalendarAttendeeDTO[] = [];
    for (const attBlock of extractBlocks(block, "Attendee")) {
      const mb = parseMailboxBlock(attBlock);
      if (!mb) continue;
      attendees.push({
        name: mb.name,
        email: mb.email,
        responseType: extractTagText(attBlock, "ResponseType") ?? undefined,
      });
    }

    events.push({
      ewsItemId,
      ewsChangeKey,
      subject,
      bodyPreview,
      location,
      organizerName: organizer?.name ?? null,
      organizerEmail: organizer?.email ?? null,
      startAt: safeIsoDate(startAt),
      endAt: safeIsoDate(endAt),
      isAllDay: extractTagText(block, "IsAllDayEvent") === "true",
      isRecurring: extractTagText(block, "IsRecurring") === "true",
      isCancelled: extractTagText(block, "IsCancelled") === "true",
      myResponseType: extractTagText(block, "MyResponseType"),
      attendees,
    });
  }

  return events;
}

const DISTINGUISHED_MAIL_FOLDERS = new Set([
  "inbox",
  "sentitems",
  "drafts",
  "deleteditems",
  "junkemail",
  "archive",
]);

function buildFolderIdXml(folderKey: string, ewsFolderId?: string | null): string {
  if (DISTINGUISHED_MAIL_FOLDERS.has(folderKey)) {
    return `<t:DistinguishedFolderId Id="${escapeXml(folderKey)}" />`;
  }
  const targetId = ewsFolderId || folderKey;
  return `<t:FolderId Id="${escapeXml(targetId)}" />`;
}

export async function ewsFindMailMessages(
  config: EwsConnectionConfig,
  folder: ExchangeMailFolder,
  limit = 40,
  ewsFolderId?: string | null,
): Promise<EwsMailItem[]> {
  const folderIdXml = buildFolderIdXml(folder, ewsFolderId);
  // Use EWS-spec compliant BaseShape="Default" in FindItem (avoids ErrorSchemaValidation on strict Exchange servers)
  const body = `
    <m:FindItem Traversal="Shallow">
      <m:ItemShape>
        <t:BaseShape>Default</t:BaseShape>
      </m:ItemShape>
      <m:IndexedPageItemView MaxEntriesReturned="${Math.min(100, Math.max(1, limit))}" Offset="0" BasePoint="Beginning" />
      <m:SortOrder>
        <t:FieldOrder Order="Descending">
          <t:FieldURI FieldURI="item:DateTimeReceived" />
        </t:FieldOrder>
      </m:SortOrder>
      <m:ParentFolderIds>
        ${folderIdXml}
      </m:ParentFolderIds>
    </m:FindItem>`;

  const xml = await callEwsSoap(
    config,
    "http://schemas.microsoft.com/exchange/services/2006/messages/FindItem",
    body,
  );

  const summaryItems = parseMailMessageBlocks(xml, folder);
  if (summaryItems.length === 0) return [];

  // Hydrate full HTML bodies, recipients (To/CC/BCC), ConversationId, and attachments via batched GetItem
  const hydratedById = new Map<string, EwsMailItem>();
  const batchSize = 25;
  for (let i = 0; i < summaryItems.length; i += batchSize) {
    const chunk = summaryItems.slice(i, i + batchSize);
    try {
      const fullItems = await ewsGetMailMessagesBatch(
        config,
        chunk.map((item) => item.ewsItemId),
        folder,
      );
      for (const full of fullItems) {
        hydratedById.set(full.ewsItemId, full);
      }
    } catch {
      // Fallback to FindItem summary if batch GetItem fails
    }
  }

  return summaryItems.map((summary) => hydratedById.get(summary.ewsItemId) ?? summary);
}

export async function ewsGetMailMessagesBatch(
  config: EwsConnectionConfig,
  itemIds: string[],
  folder: ExchangeMailFolder,
): Promise<EwsMailItem[]> {
  if (itemIds.length === 0) return [];
  const idsXml = itemIds.map((id) => `<t:ItemId Id="${escapeXml(id)}" />`).join("");
  const body = `
    <m:GetItem>
      <m:ItemShape>
        <t:BaseShape>AllProperties</t:BaseShape>
        <t:BodyType>Best</t:BodyType>
      </m:ItemShape>
      <m:ItemIds>
        ${idsXml}
      </m:ItemIds>
    </m:GetItem>`;

  const xml = await callEwsSoap(
    config,
    "http://schemas.microsoft.com/exchange/services/2006/messages/GetItem",
    body,
    { allowPartialErrors: true },
  );

  return parseMailMessageBlocks(xml, folder);
}

export async function ewsGetMailMessage(
  config: EwsConnectionConfig,
  itemId: string,
  folder: ExchangeMailFolder,
): Promise<EwsMailItem | null> {
  const body = `
    <m:GetItem>
      <m:ItemShape>
        <t:BaseShape>AllProperties</t:BaseShape>
        <t:BodyType>Best</t:BodyType>
      </m:ItemShape>
      <m:ItemIds>
        <t:ItemId Id="${escapeXml(itemId)}" />
      </m:ItemIds>
    </m:GetItem>`;

  const xml = await callEwsSoap(
    config,
    "http://schemas.microsoft.com/exchange/services/2006/messages/GetItem",
    body,
    { allowPartialErrors: true },
  );

  const items = parseMailMessageBlocks(xml, folder);
  return items[0] ?? null;
}

function parseMailImportance(raw: string | null): ExchangeMailImportance {
  const lower = (raw ?? "").toLowerCase();
  if (lower === "high") return "high";
  if (lower === "low") return "low";
  return "normal";
}

function parseMailMessageBlocks(xml: string, folder: ExchangeMailFolder): EwsMailItem[] {
  const blocks = extractBlocks(xml, "Message");
  const out: EwsMailItem[] = [];

  for (const block of blocks) {
    const ewsItemId = extractTagAttr(block, "ItemId", "Id");
    if (!ewsItemId) continue;

    const ewsChangeKey = extractTagAttr(block, "ItemId", "ChangeKey");
    const conversationId = extractTagAttr(block, "ConversationId", "Id");
    const internetMessageId = extractTagText(block, "InternetMessageId");
    const inReplyTo = extractTagText(block, "InReplyTo");
    const subject = extractTagText(block, "Subject") || "(Без темы)";
    const fromBlock = extractBlocks(block, "From")[0];
    const from = fromBlock ? parseMailboxBlock(fromBlock) : null;

    const toBlock = extractBlocks(block, "ToRecipients")[0];
    const toRecipients = toBlock
      ? extractBlocks(toBlock, "Mailbox")
          .map(parseMailboxBlock)
          .filter((x): x is ExchangeEmailAddressDTO => Boolean(x))
      : [];

    const ccBlock = extractBlocks(block, "CcRecipients")[0];
    const ccRecipients = ccBlock
      ? extractBlocks(ccBlock, "Mailbox")
          .map(parseMailboxBlock)
          .filter((x): x is ExchangeEmailAddressDTO => Boolean(x))
      : [];

    const bccBlock = extractBlocks(block, "BccRecipients")[0];
    const bccRecipients = bccBlock
      ? extractBlocks(bccBlock, "Mailbox")
          .map(parseMailboxBlock)
          .filter((x): x is ExchangeEmailAddressDTO => Boolean(x))
      : [];

    const attachmentsBlock = extractBlocks(block, "Attachments")[0];
    const attachments: ExchangeMailAttachmentDTO[] = attachmentsBlock
      ? extractBlocks(attachmentsBlock, "FileAttachment")
          .map((attXml): ExchangeMailAttachmentDTO | null => {
            const attachmentId = extractTagAttr(attXml, "AttachmentId", "Id");
            const name = extractTagText(attXml, "Name");
            if (!attachmentId && !name) return null;
            return {
              attachmentId: attachmentId || name || "attachment",
              name: name || "file",
              contentType: extractTagText(attXml, "ContentType") || "application/octet-stream",
              size: Number(extractTagText(attXml, "Size") || 0) || 0,
              isInline: extractTagText(attXml, "IsInline") === "true",
              contentId: extractTagText(attXml, "ContentId"),
            };
          })
          .filter((x): x is ExchangeMailAttachmentDTO => Boolean(x))
      : [];

    const rawBody = extractTagText(block, "Body");
    const bodyType = extractTagAttr(block, "Body", "BodyType");
    const looksLikeHtml = Boolean(
      rawBody && /<(?:html|body|div|p|table|br|span|a|img|h[1-6]|ul|ol|blockquote)\b/i.test(rawBody),
    );
    const isHtml = bodyType?.toLowerCase() === "html" || (!bodyType && looksLikeHtml);
    const bodyHtml = rawBody && isHtml ? rawBody : null;
    const bodyText = rawBody ? (isHtml ? stripHtmlToText(rawBody) : rawBody) : null;
    const bodyPreview = bodyText ? bodyText.slice(0, 240) : null;

    const receivedRaw =
      extractTagText(block, "DateTimeReceived") ??
      extractTagText(block, "DateTimeSent") ??
      extractTagText(block, "DateTimeCreated") ??
      new Date().toISOString();

    out.push({
      ewsItemId,
      ewsChangeKey,
      conversationId,
      internetMessageId,
      inReplyTo,
      folder,
      subject,
      fromName: from?.name ?? null,
      fromEmail: from?.email ?? null,
      toRecipients,
      ccRecipients,
      bccRecipients,
      bodyPreview,
      bodyText,
      bodyHtml,
      importance: parseMailImportance(extractTagText(block, "Importance")),
      isRead: extractTagText(block, "IsRead") === "true",
      hasAttachments: extractTagText(block, "HasAttachments") === "true" || attachments.length > 0,
      attachments,
      receivedAt: safeIsoDate(receivedRaw),
    });
  }

  return out;
}

export async function ewsMarkMailRead(
  config: EwsConnectionConfig,
  itemId: string,
  changeKey: string | null,
  isRead: boolean,
): Promise<{ changeKey: string | null }> {
  const changeKeyAttr = changeKey ? ` ChangeKey="${escapeXml(changeKey)}"` : "";
  const body = `
    <m:UpdateItem ConflictResolution="AlwaysOverwrite" MessageDisposition="SaveOnly">
      <m:ItemChanges>
        <t:ItemChange>
          <t:ItemId Id="${escapeXml(itemId)}"${changeKeyAttr} />
          <t:Updates>
            <t:SetItemField>
              <t:FieldURI FieldURI="message:IsRead" />
              <t:Message>
                <t:IsRead>${isRead ? "true" : "false"}</t:IsRead>
              </t:Message>
            </t:SetItemField>
          </t:Updates>
        </t:ItemChange>
      </m:ItemChanges>
    </m:UpdateItem>`;

  const xml = await callEwsSoap(
    config,
    "http://schemas.microsoft.com/exchange/services/2006/messages/UpdateItem",
    body,
  );
  return { changeKey: extractTagAttr(xml, "ItemId", "ChangeKey") ?? changeKey };
}

export async function ewsSendMail(
  config: EwsConnectionConfig,
  input: EwsSendMailInput,
): Promise<{ itemId: string | null }> {
  const toXml = input.to
    .map((email) => `<t:Mailbox><t:EmailAddress>${escapeXml(email)}</t:EmailAddress></t:Mailbox>`)
    .join("");
  const ccXml =
    input.cc.length > 0
      ? `<t:CcRecipients>${input.cc
          .map(
            (email) =>
              `<t:Mailbox><t:EmailAddress>${escapeXml(email)}</t:EmailAddress></t:Mailbox>`,
          )
          .join("")}</t:CcRecipients>`
      : "";
  const bccList = input.bcc ?? [];
  const bccXml =
    bccList.length > 0
      ? `<t:BccRecipients>${bccList
          .map(
            (email) =>
              `<t:Mailbox><t:EmailAddress>${escapeXml(email)}</t:EmailAddress></t:Mailbox>`,
          )
          .join("")}</t:BccRecipients>`
      : "";
  const importanceMap: Record<ExchangeMailImportance, string> = {
    low: "Low",
    normal: "Normal",
    high: "High",
  };
  const importanceXml = input.importance
    ? `<t:Importance>${importanceMap[input.importance]}</t:Importance>`
    : "";
  const inReplyToXml = input.inReplyTo
    ? `<t:InReplyTo>${escapeXml(input.inReplyTo)}</t:InReplyTo>`
    : "";
  const disposition = input.saveAsDraft ? "SaveOnly" : "SendAndSaveCopy";
  const targetFolder = input.saveAsDraft ? "drafts" : "sentitems";

  const body = `
    <m:CreateItem MessageDisposition="${disposition}">
      <m:SavedItemFolderId>
        <t:DistinguishedFolderId Id="${targetFolder}" />
      </m:SavedItemFolderId>
      <m:Items>
        <t:Message>
          <t:Subject>${escapeXml(input.subject)}</t:Subject>
          <t:Body BodyType="${input.isHtml ? "HTML" : "Text"}">${escapeXml(input.body)}</t:Body>
          ${importanceXml}
          ${inReplyToXml}
          <t:ToRecipients>${toXml}</t:ToRecipients>
          ${ccXml}
          ${bccXml}
        </t:Message>
      </m:Items>
    </m:CreateItem>`;

  const xml = await callEwsSoap(
    config,
    "http://schemas.microsoft.com/exchange/services/2006/messages/CreateItem",
    body,
  );

  return { itemId: extractTagAttr(xml, "ItemId", "Id") };
}

export async function ewsMoveMailItem(
  config: EwsConnectionConfig,
  itemId: string,
  changeKey: string | null,
  targetFolderKey: string,
  targetEwsFolderId?: string | null,
): Promise<{ itemId: string; changeKey: string | null }> {
  const changeKeyAttr = changeKey ? ` ChangeKey="${escapeXml(changeKey)}"` : "";
  const toFolderXml = buildFolderIdXml(targetFolderKey, targetEwsFolderId);
  const body = `
    <m:MoveItem>
      <m:ToFolderId>
        ${toFolderXml}
      </m:ToFolderId>
      <m:ItemIds>
        <t:ItemId Id="${escapeXml(itemId)}"${changeKeyAttr} />
      </m:ItemIds>
    </m:MoveItem>`;

  const xml = await callEwsSoap(
    config,
    "http://schemas.microsoft.com/exchange/services/2006/messages/MoveItem",
    body,
  );
  return {
    itemId: extractTagAttr(xml, "ItemId", "Id") ?? itemId,
    changeKey: extractTagAttr(xml, "ItemId", "ChangeKey") ?? changeKey,
  };
}

export async function ewsDeleteMailItem(
  config: EwsConnectionConfig,
  itemId: string,
  changeKey: string | null,
  hardDelete = false,
): Promise<void> {
  const changeKeyAttr = changeKey ? ` ChangeKey="${escapeXml(changeKey)}"` : "";
  const deleteType = hardDelete ? "HardDelete" : "MoveToDeletedItems";
  const body = `
    <m:DeleteItem DeleteType="${deleteType}">
      <m:ItemIds>
        <t:ItemId Id="${escapeXml(itemId)}"${changeKeyAttr} />
      </m:ItemIds>
    </m:DeleteItem>`;

  await callEwsSoap(
    config,
    "http://schemas.microsoft.com/exchange/services/2006/messages/DeleteItem",
    body,
  );
}

export async function ewsListMailFolders(
  config: EwsConnectionConfig,
): Promise<EwsMailFolderItem[]> {
  const body = `
    <m:FindFolder Traversal="Shallow">
      <m:FolderShape>
        <t:BaseShape>Default</t:BaseShape>
      </m:FolderShape>
      <m:ParentFolderIds>
        <t:DistinguishedFolderId Id="msgfolderroot" />
      </m:ParentFolderIds>
    </m:FindFolder>`;

  const xml = await callEwsSoap(
    config,
    "http://schemas.microsoft.com/exchange/services/2006/messages/FindFolder",
    body,
  );

  const blocks = extractBlocks(xml, "Folder");
  const out: EwsMailFolderItem[] = [];
  for (const block of blocks) {
    const ewsFolderId = extractTagAttr(block, "FolderId", "Id");
    const displayName = extractTagText(block, "DisplayName");
    if (!ewsFolderId || !displayName) continue;
    const folderClass = extractTagText(block, "FolderClass");
    // Skip non-mail Exchange internal folders (e.g. IPF.Configuration, IPF.Files, IPF.Appointment, etc.)
    if (folderClass && !folderClass.toLowerCase().startsWith("ipf.note")) {
      continue;
    }
    out.push({
      ewsFolderId,
      ewsChangeKey: extractTagAttr(block, "FolderId", "ChangeKey"),
      displayName,
      totalCount: Number(extractTagText(block, "TotalCount") || 0) || 0,
      unreadCount: Number(extractTagText(block, "UnreadCount") || 0) || 0,
    });
  }
  return out;
}

export async function ewsCreateMailFolder(
  config: EwsConnectionConfig,
  displayName: string,
): Promise<{ ewsFolderId: string | null; ewsChangeKey: string | null }> {
  const body = `
    <m:CreateFolder>
      <m:ParentFolderId>
        <t:DistinguishedFolderId Id="msgfolderroot" />
      </m:ParentFolderId>
      <m:Folders>
        <t:Folder>
          <t:DisplayName>${escapeXml(displayName)}</t:DisplayName>
        </t:Folder>
      </m:Folders>
    </m:CreateFolder>`;

  const xml = await callEwsSoap(
    config,
    "http://schemas.microsoft.com/exchange/services/2006/messages/CreateFolder",
    body,
  );
  return {
    ewsFolderId: extractTagAttr(xml, "FolderId", "Id"),
    ewsChangeKey: extractTagAttr(xml, "FolderId", "ChangeKey"),
  };
}

export async function ewsRenameMailFolder(
  config: EwsConnectionConfig,
  folderId: string,
  changeKey: string | null,
  displayName: string,
): Promise<{ ewsChangeKey: string | null }> {
  const changeKeyAttr = changeKey ? ` ChangeKey="${escapeXml(changeKey)}"` : "";
  const body = `
    <m:UpdateFolder>
      <m:FolderChanges>
        <t:FolderChange>
          <t:FolderId Id="${escapeXml(folderId)}"${changeKeyAttr} />
          <t:Updates>
            <t:SetFolderField>
              <t:FieldURI FieldURI="folder:DisplayName" />
              <t:Folder>
                <t:DisplayName>${escapeXml(displayName)}</t:DisplayName>
              </t:Folder>
            </t:SetFolderField>
          </t:Updates>
        </t:FolderChange>
      </m:FolderChanges>
    </m:UpdateFolder>`;

  const xml = await callEwsSoap(
    config,
    "http://schemas.microsoft.com/exchange/services/2006/messages/UpdateFolder",
    body,
  );
  return { ewsChangeKey: extractTagAttr(xml, "FolderId", "ChangeKey") ?? changeKey };
}

export async function ewsDeleteMailFolder(
  config: EwsConnectionConfig,
  folderId: string,
): Promise<void> {
  const body = `
    <m:DeleteFolder DeleteType="MoveToDeletedItems">
      <m:FolderIds>
        <t:FolderId Id="${escapeXml(folderId)}" />
      </m:FolderIds>
    </m:DeleteFolder>`;

  await callEwsSoap(
    config,
    "http://schemas.microsoft.com/exchange/services/2006/messages/DeleteFolder",
    body,
  );
}

// ---------------------------------------------------------------------------
// EWS Scheduling Assistant: GetUserAvailability (Free/Busy + WorkingHours)
// ---------------------------------------------------------------------------

export interface EwsAvailabilityEvent {
  startAt: string;
  endAt: string;
  busyType: AvailabilityBusyType;
  subject: string | null;
  location: string | null;
  isPrivate: boolean;
}

export interface EwsMailboxAvailability {
  email: string;
  ok: boolean;
  error: string | null;
  viewType: string | null;
  events: EwsAvailabilityEvent[];
  workingHours: WorkingHoursDTO | null;
}

function formatEwsUtcNoZ(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) {
    return new Date().toISOString().slice(0, 19);
  }
  return d.toISOString().slice(0, 19);
}

function parseEwsUtcDateTime(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
  const d = new Date(hasTz ? trimmed : `${trimmed}Z`);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function mapEwsBusyType(raw: string | null): AvailabilityBusyType {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "free") return "free";
  if (v === "tentative") return "tentative";
  if (v === "busy") return "busy";
  if (v === "oof") return "oof";
  if (v === "workingelsewhere") return "working_elsewhere";
  if (v === "nodata") return "no_data";
  return "busy";
}

function mapMergedCharToBusyType(ch: string): AvailabilityBusyType {
  switch (ch) {
    case "0":
      return "free";
    case "1":
      return "tentative";
    case "2":
      return "busy";
    case "3":
      return "oof";
    case "4":
      return "no_data";
    case "5":
      return "working_elsewhere";
    default:
      return "free";
  }
}

const EWS_DAY_NAME_TO_ISO: Record<string, number> = {
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
  sunday: 7,
};

function parseEwsWorkingHours(xmlBlock: string, fallbackTimezone: string): WorkingHoursDTO | null {
  const whBlock = extractBlocks(xmlBlock, "WorkingHours")[0];
  if (!whBlock) return null;
  const periodBlock = extractBlocks(whBlock, "WorkingPeriod")[0];
  if (!periodBlock) return null;

  const startMinRaw = Number(extractTagText(periodBlock, "StartTimeInMinutes"));
  const endMinRaw = Number(extractTagText(periodBlock, "EndTimeInMinutes"));
  if (!Number.isFinite(startMinRaw) || !Number.isFinite(endMinRaw) || endMinRaw <= startMinRaw) {
    return null;
  }

  const dowRaw = (extractTagText(periodBlock, "DayOfWeek") ?? "").toLowerCase();
  let daysOfWeek: number[] = [];
  if (dowRaw.includes("weekdays")) {
    daysOfWeek = [1, 2, 3, 4, 5];
  } else if (dowRaw.includes("alldays")) {
    daysOfWeek = [1, 2, 3, 4, 5, 6, 7];
  } else {
    for (const token of dowRaw.split(/\s+/)) {
      const iso = EWS_DAY_NAME_TO_ISO[token];
      if (iso) daysOfWeek.push(iso);
    }
  }
  if (daysOfWeek.length === 0) {
    daysOfWeek = [1, 2, 3, 4, 5];
  } else {
    daysOfWeek = Array.from(new Set(daysOfWeek)).sort((a, b) => a - b);
  }

  return {
    daysOfWeek,
    startMinutes: Math.max(0, Math.min(1440, Math.round(startMinRaw))),
    endMinutes: Math.max(0, Math.min(1440, Math.round(endMinRaw))),
    timezone: fallbackTimezone,
  };
}

function decodeMergedFreeBusy(
  merged: string,
  windowStartIso: string,
  windowEndIso: string,
  intervalMinutes: number,
): EwsAvailabilityEvent[] {
  const startMs = Date.parse(windowStartIso);
  const endMs = Date.parse(windowEndIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || intervalMinutes <= 0) {
    return [];
  }
  const stepMs = intervalMinutes * 60_000;
  const out: EwsAvailabilityEvent[] = [];

  let currentType: AvailabilityBusyType | null = null;
  let currentStartMs = 0;

  const flush = (blockEndMs: number) => {
    if (currentType && currentType !== "free" && blockEndMs > currentStartMs) {
      out.push({
        startAt: new Date(currentStartMs).toISOString(),
        endAt: new Date(Math.min(blockEndMs, endMs)).toISOString(),
        busyType: currentType,
        subject: null,
        location: null,
        isPrivate: false,
      });
    }
    currentType = null;
  };

  for (let i = 0; i < merged.length; i++) {
    const slotStartMs = startMs + i * stepMs;
    if (slotStartMs >= endMs) break;
    const ch = merged[i]!;
    const busyType = mapMergedCharToBusyType(ch);
    if (busyType === "free") {
      flush(slotStartMs);
    } else if (currentType === busyType) {
      // extend current contiguous block
    } else {
      flush(slotStartMs);
      currentType = busyType;
      currentStartMs = slotStartMs;
    }
  }
  flush(startMs + merged.length * stepMs);

  return out;
}

export async function ewsGetUserAvailability(
  config: EwsConnectionConfig,
  emails: string[],
  startIso: string,
  endIso: string,
  options?: { mergedIntervalMinutes?: number; fallbackTimezone?: string },
): Promise<EwsMailboxAvailability[]> {
  const uniqueEmails = Array.from(
    new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean)),
  ).slice(0, 60);

  if (uniqueEmails.length === 0) return [];

  const interval = Math.max(5, Math.min(60, options?.mergedIntervalMinutes ?? 30));
  const fallbackTimezone = options?.fallbackTimezone ?? "UTC";
  const startEws = formatEwsUtcNoZ(startIso);
  const endEws = formatEwsUtcNoZ(endIso);

  const mailboxDataXml = uniqueEmails
    .map(
      (email) => `
      <t:MailboxData>
        <t:Email>
          <t:Address>${escapeXml(email)}</t:Address>
        </t:Email>
        <t:AttendeeType>Required</t:AttendeeType>
        <t:ExcludeConflicts>false</t:ExcludeConflicts>
      </t:MailboxData>`,
    )
    .join("");

  const buildAvailabilityBody = (legacyTimeZoneXml: string): string => `
    <m:GetUserAvailabilityRequest>
      ${legacyTimeZoneXml}
      <m:MailboxDataArray>
        ${mailboxDataXml}
      </m:MailboxDataArray>
      <t:FreeBusyViewOptions>
        <t:TimeWindow>
          <t:StartTime>${escapeXml(startEws)}</t:StartTime>
          <t:EndTime>${escapeXml(endEws)}</t:EndTime>
        </t:TimeWindow>
        <t:MergedFreeBusyIntervalInMinutes>${interval}</t:MergedFreeBusyIntervalInMinutes>
        <t:RequestedView>DetailedMerged</t:RequestedView>
      </t:FreeBusyViewOptions>
    </m:GetUserAvailabilityRequest>`;

  const soapAction =
    "http://schemas.microsoft.com/exchange/services/2006/messages/GetUserAvailability";

  // Exchange 2010+/2013/2016/2019 official pattern (matches Microsoft EWS Managed API):
  // send <t:TimeZoneContext><t:TimeZoneDefinition Id="UTC" /></t:TimeZoneContext> in SOAP Header
  // and omit legacy <t:TimeZone>. Fall back to valid non-overlapping UTC <t:TimeZone> if needed.
  let xml: string;
  try {
    xml = await callEwsSoap(config, soapAction, buildAvailabilityBody(""), {
      allowPartialErrors: true,
      allowAllErrors: true,
      extraHeaderXml:
        '<t:TimeZoneContext><t:TimeZoneDefinition Id="UTC" /></t:TimeZoneContext>',
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/time\s*zone|schema|TimeZone/i.test(msg)) {
      throw err;
    }
    const legacyUtcTz = `
      <t:TimeZone>
        <t:Bias>0</t:Bias>
        <t:StandardTime>
          <t:Bias>0</t:Bias>
          <t:Time>02:00:00</t:Time>
          <t:DayOrder>5</t:DayOrder>
          <t:Month>10</t:Month>
          <t:DayOfWeek>Sunday</t:DayOfWeek>
        </t:StandardTime>
        <t:DaylightTime>
          <t:Bias>0</t:Bias>
          <t:Time>02:00:00</t:Time>
          <t:DayOrder>5</t:DayOrder>
          <t:Month>3</t:Month>
          <t:DayOfWeek>Sunday</t:DayOfWeek>
        </t:DaylightTime>
      </t:TimeZone>`;
    xml = await callEwsSoap(config, soapAction, buildAvailabilityBody(legacyUtcTz), {
      allowPartialErrors: true,
      allowAllErrors: true,
    });
  }

  const responseBlocks = extractBlocks(xml, "FreeBusyResponse");
  const results: EwsMailboxAvailability[] = [];

  for (let i = 0; i < uniqueEmails.length; i++) {
    const email = uniqueEmails[i]!;
    const block = responseBlocks[i];
    if (!block) {
      results.push({
        email,
        ok: false,
        error: "Exchange не вернул данные занятости для этого ящика",
        viewType: null,
        events: [],
        workingHours: null,
      });
      continue;
    }

    const respClass = extractTagAttr(block, "ResponseMessage", "ResponseClass");
    if (respClass && respClass.toLowerCase() === "error") {
      const msg = extractTagText(block, "MessageText") || extractTagText(block, "ResponseCode");
      results.push({
        email,
        ok: false,
        error: msg || "Нет доступа к календарю в Exchange",
        viewType: null,
        events: [],
        workingHours: null,
      });
      continue;
    }

    const viewType = extractTagText(block, "FreeBusyViewType");
    const workingHours = parseEwsWorkingHours(block, fallbackTimezone);

    const calEventBlocks = extractBlocks(block, "CalendarEvent");
    const events: EwsAvailabilityEvent[] = [];

    for (const evBlock of calEventBlocks) {
      const startParsed = parseEwsUtcDateTime(extractTagText(evBlock, "StartTime"));
      const endParsed = parseEwsUtcDateTime(extractTagText(evBlock, "EndTime"));
      if (!startParsed || !endParsed) continue;
      if (Date.parse(endParsed) <= Date.parse(startParsed)) continue;

      const busyType = mapEwsBusyType(extractTagText(evBlock, "BusyType"));
      if (busyType === "free") continue;

      const detailsBlock = extractBlocks(evBlock, "CalendarEventDetails")[0] ?? "";
      const isPrivate = extractTagText(detailsBlock, "IsPrivate") === "true";
      const subject = isPrivate ? null : extractTagText(detailsBlock, "Subject");
      const location = isPrivate ? null : extractTagText(detailsBlock, "Location");

      events.push({
        startAt: startParsed,
        endAt: endParsed,
        busyType,
        subject,
        location,
        isPrivate,
      });
    }

    // Fallback: if Detailed CalendarEventArray is empty (e.g. FreeBusy-only mailbox permissions),
    // decode MergedFreeBusy string so busy/tentative/oof blocks are still shown accurately.
    if (events.length === 0) {
      const merged = extractTagText(block, "MergedFreeBusy");
      if (merged && /[1-5]/.test(merged)) {
        events.push(...decodeMergedFreeBusy(merged, startIso, endIso, interval));
      }
    }

    results.push({
      email,
      ok: true,
      error: null,
      viewType,
      events,
      workingHours,
    });
  }

  return results;
}

// ---------------------------------------------------------------------------
// EWS Address Book / Global Address List (ResolveNames) & Personal Contacts
// ---------------------------------------------------------------------------

function extractBestSmtpEmail(mailboxBlock: string, contactBlock: string): string | null {
  const cleanEmail = (raw: string | null): string | null => {
    if (!raw) return null;
    const stripped = raw.trim().replace(/^smtp:/i, "").trim();
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(stripped) ? stripped.toLowerCase() : null;
  };

  const fromMailbox = cleanEmail(extractTagText(mailboxBlock, "EmailAddress"));
  if (fromMailbox) return fromMailbox;

  if (contactBlock) {
    const entryBlocks = extractBlocks(contactBlock, "Entry");
    for (const eb of entryBlocks) {
      const candidate = cleanEmail(extractTagText(eb, "Entry"));
      if (candidate) return candidate;
    }
  }
  return null;
}

export async function ewsResolveNames(
  config: EwsConnectionConfig,
  query: string,
  limit = 25,
): Promise<ExchangeContactDTO[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const body = `
    <m:ResolveNames ReturnFullContactData="true" SearchScope="ActiveDirectoryContacts">
      <m:UnresolvedEntry>${escapeXml(trimmed)}</m:UnresolvedEntry>
    </m:ResolveNames>`;

  const xml = await callEwsSoap(
    config,
    "http://schemas.microsoft.com/exchange/services/2006/messages/ResolveNames",
    body,
    { allowPartialErrors: true, allowAllErrors: true },
  );

  const responseCode = extractTagText(xml, "ResponseCode");
  if (responseCode === "ErrorNameResolutionNoResults") {
    return [];
  }

  const resolutions = extractBlocks(xml, "Resolution");
  const seen = new Set<string>();
  const out: ExchangeContactDTO[] = [];

  for (const resBlock of resolutions) {
    const mailboxBlock = extractBlocks(resBlock, "Mailbox")[0] ?? "";
    const contactBlock = extractBlocks(resBlock, "Contact")[0] ?? "";

    const email = extractBestSmtpEmail(mailboxBlock, contactBlock);
    if (!email || seen.has(email)) continue;
    seen.add(email);

    const mailboxName = extractTagText(mailboxBlock, "Name");
    const contactDisplayName = contactBlock
      ? extractTagText(contactBlock, "DisplayName") ||
        [extractTagText(contactBlock, "GivenName"), extractTagText(contactBlock, "Surname")]
          .filter(Boolean)
          .join(" ")
          .trim() ||
        null
      : null;

    const mailboxType = extractTagText(mailboxBlock, "MailboxType");
    const source: ExchangeContactDTO["source"] =
      mailboxType?.toLowerCase() === "contact" ? "exchange_contacts" : "exchange_gal";

    out.push({
      email,
      displayName: contactDisplayName || mailboxName || email,
      jobTitle: contactBlock ? extractTagText(contactBlock, "JobTitle") : null,
      department: contactBlock ? extractTagText(contactBlock, "Department") : null,
      company: contactBlock ? extractTagText(contactBlock, "CompanyName") : null,
      mailboxType,
      source,
    });

    if (out.length >= limit) break;
  }

  return out;
}

export async function ewsFindPersonalContacts(
  config: EwsConnectionConfig,
  limit = 100,
): Promise<ExchangeContactDTO[]> {
  const body = `
    <m:FindItem Traversal="Shallow">
      <m:ItemShape>
        <t:BaseShape>AllProperties</t:BaseShape>
      </m:ItemShape>
      <m:IndexedPageItemView MaxEntriesReturned="${Math.min(200, Math.max(1, limit))}" Offset="0" BasePoint="Beginning" />
      <m:ParentFolderIds>
        <t:DistinguishedFolderId Id="contacts" />
      </m:ParentFolderIds>
    </m:FindItem>`;

  const xml = await callEwsSoap(
    config,
    "http://schemas.microsoft.com/exchange/services/2006/messages/FindItem",
    body,
    { allowPartialErrors: true },
  );

  const contactBlocks = extractBlocks(xml, "Contact");
  const seen = new Set<string>();
  const out: ExchangeContactDTO[] = [];

  for (const block of contactBlocks) {
    const email = extractBestSmtpEmail("", block);
    if (!email || seen.has(email)) continue;
    seen.add(email);

    const displayName =
      extractTagText(block, "DisplayName") ||
      extractTagText(block, "FileAs") ||
      [extractTagText(block, "GivenName"), extractTagText(block, "Surname")]
        .filter(Boolean)
        .join(" ")
        .trim() ||
      email;

    out.push({
      email,
      displayName,
      jobTitle: extractTagText(block, "JobTitle"),
      department: extractTagText(block, "Department"),
      company: extractTagText(block, "CompanyName"),
      mailboxType: "Contact",
      source: "exchange_contacts",
    });
  }

  return out;
}
