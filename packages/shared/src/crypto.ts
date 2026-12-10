import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

export const LSM_SIGNATURE_HEADER = "x-lsm-signature";

export function signWebhookPayload(rawBody: string, secret: string): string {
  const digest = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  return `sha256=${digest}`;
}

export function verifyWebhookSignature(
  rawBody: string,
  secret: string,
  signatureHeader: string | undefined,
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }
  const expected = signWebhookPayload(rawBody, secret);
  const a = Buffer.from(signatureHeader, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

function deriveAesKey(masterSecret: string): Buffer {
  return createHash("sha256").update(`lsm-comms:aes256gcm:${masterSecret}`, "utf8").digest();
}

export function encryptSecret(plaintext: string, masterSecret: string): string {
  const key = deriveAesKey(masterSecret);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    data: encrypted.toString("base64"),
  });
}

export function decryptSecret(payload: string, masterSecret: string): string {
  const parsed = JSON.parse(payload) as { v: number; iv: string; tag: string; data: string };
  if (
    !parsed ||
    parsed.v !== 1 ||
    typeof parsed.iv !== "string" ||
    !parsed.iv ||
    typeof parsed.tag !== "string" ||
    !parsed.tag ||
    typeof parsed.data !== "string"
  ) {
    throw new Error("Invalid encrypted secret format");
  }
  const key = deriveAesKey(masterSecret);
  const iv = Buffer.from(parsed.iv, "base64");
  const tag = Buffer.from(parsed.tag, "base64");
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error("Invalid encrypted secret IV or auth tag length");
  }
  const data = Buffer.from(parsed.data, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return decrypted.toString("utf8");
}
