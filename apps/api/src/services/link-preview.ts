import { and, eq, isNull } from "drizzle-orm";
import { extractUrlsFromText, type LinkPreviewDTO } from "@lsm/shared";
import { db } from "../db/index.js";
import { messages } from "../db/schema.js";
import { env } from "../env.js";
import { getSocketServer } from "../realtime/socket.js";
import { hydrateMessages } from "../routes/conversations.js";
import { validateOutboundUrl } from "./url-guard.js";

const LINK_PREVIEW_TIMEOUT_MS = 3_000;
const LINK_PREVIEW_MAX_BYTES = 256 * 1024;
const MAX_PREVIEW_URLS = 2;
const MAX_REDIRECTS = 3;

function safeOrigin(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    return new URL(rawUrl).origin.toLowerCase();
  } catch {
    return null;
  }
}

function isInternalOrSkippedUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return true;
  }

  const origin = parsed.origin.toLowerCase();
  const apiOrigin = safeOrigin(env.API_PUBLIC_URL);
  const webOrigin = safeOrigin(env.WEB_URL);
  const s3Origin = safeOrigin(env.S3_ENDPOINT);
  const s3PublicOrigin = safeOrigin(env.S3_PUBLIC_ENDPOINT);

  if (parsed.pathname.startsWith("/api/v1/attachments")) {
    return true;
  }
  if (apiOrigin && origin === apiOrigin) {
    return true;
  }
  if (webOrigin && origin === webOrigin && parsed.pathname.startsWith("/api/")) {
    return true;
  }
  if ((s3Origin && origin === s3Origin) || (s3PublicOrigin && origin === s3PublicOrigin)) {
    return true;
  }

  return false;
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d{1,6});/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]{1,6});/gi, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    });
}

function cleanTextField(raw: string | undefined, maxLen: number): string | null {
  if (!raw) return null;
  const decoded = decodeHtmlEntities(raw)
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!decoded) return null;
  return decoded.length > maxLen ? `${decoded.slice(0, maxLen - 1)}…` : decoded;
}

function extractMetaAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(tag)) !== null) {
    const key = match[1]!.toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[key] = val;
  }
  return attrs;
}

async function parseHtmlPreview(html: string, finalUrl: string): Promise<LinkPreviewDTO | null> {
  // Limit scanning to <head> if present to keep regex work minimal
  const headEndIdx = html.search(/<\/head>/i);
  const headHtml = headEndIdx !== -1 ? html.slice(0, headEndIdx + 7) : html;

  const metaValues = new Map<string, string>();
  const metaRe = /<meta\b[^>]*>/gi;
  let metaMatch: RegExpExecArray | null;
  while ((metaMatch = metaRe.exec(headHtml)) !== null) {
    const attrs = extractMetaAttributes(metaMatch[0]);
    const key = (attrs.property || attrs.name || "").trim().toLowerCase();
    const content = attrs.content?.trim();
    if (key && content && !metaValues.has(key)) {
      metaValues.set(key, content);
    }
  }

  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(headHtml);
  const rawTitle = metaValues.get("og:title") ?? metaValues.get("twitter:title") ?? titleMatch?.[1];
  const rawDesc =
    metaValues.get("og:description") ??
    metaValues.get("twitter:description") ??
    metaValues.get("description");
  const rawImage = metaValues.get("og:image") ?? metaValues.get("twitter:image");
  const rawSiteName = metaValues.get("og:site_name");

  const title = cleanTextField(rawTitle, 200);
  const description = cleanTextField(rawDesc, 400);
  const siteName = cleanTextField(rawSiteName, 100);

  let imageUrl: string | null = null;
  if (rawImage) {
    try {
      const decodedImg = decodeHtmlEntities(rawImage).trim();
      const resolved = new URL(decodedImg, finalUrl);
      if (resolved.protocol === "http:" || resolved.protocol === "https:") {
        const imgCheck = await validateOutboundUrl(resolved.toString(), {
          requireHttps: false,
          allowPrivateNetwork: false,
        });
        if (imgCheck.ok) {
          imageUrl = imgCheck.url.toString();
        }
      }
    } catch {
      imageUrl = null;
    }
  }

  let fallbackHostname = "";
  try {
    fallbackHostname = new URL(finalUrl).hostname;
  } catch {
    fallbackHostname = "";
  }

  if (!title && !description && !imageUrl) {
    return null;
  }

  return {
    url: finalUrl,
    title: title || siteName || fallbackHostname || finalUrl,
    ...(description ? { description } : {}),
    ...(imageUrl ? { imageUrl } : {}),
    ...(siteName ? { siteName } : {}),
  };
}

async function readHtmlHeadCapped(response: Response, maxBytes: number): Promise<string> {
  const body = response.body;
  if (!body) return "";

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let accumulated = "";

  try {
    while (totalBytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;

      const remaining = maxBytes - totalBytes;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      totalBytes += slice.byteLength;
      accumulated += decoder.decode(slice, { stream: true });

      if (/<\/head>/i.test(accumulated)) {
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  accumulated += decoder.decode();
  return accumulated;
}

async function fetchSingleLinkPreview(targetUrl: string): Promise<LinkPreviewDTO | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), LINK_PREVIEW_TIMEOUT_MS);
  timeout.unref?.();

  try {
    let currentUrl = targetUrl;
    let response: Response | null = null;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const check = await validateOutboundUrl(currentUrl, {
        requireHttps: false,
        allowPrivateNetwork: false,
      });
      if (!check.ok) {
        return null;
      }

      response = await fetch(check.url.toString(), {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "user-agent": "LSM-Comms-LinkPreview/1.0 (+https://lsm.comms.local)",
          accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
        },
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => {});
        if (!location || hop === MAX_REDIRECTS) {
          return null;
        }
        try {
          currentUrl = new URL(location, check.url).toString();
        } catch {
          return null;
        }
        continue;
      }

      break;
    }

    if (!response || !response.ok) {
      await response?.body?.cancel().catch(() => {});
      return null;
    }

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
      await response.body?.cancel().catch(() => {});
      return null;
    }

    const html = await readHtmlHeadCapped(response, LINK_PREVIEW_MAX_BYTES);
    const preview = await parseHtmlPreview(html, currentUrl);
    if (!preview) return null;

    // Preserve the originally posted URL as preview.url so clients match message text URLs directly
    return {
      ...preview,
      url: targetUrl,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Extracts up to 2 external HTTP/HTTPS URLs from message content, ignoring internal API/S3 links.
 */
export function extractPreviewCandidateUrls(content: string): string[] {
  const allUrls = extractUrlsFromText(content);
  const candidates: string[] = [];
  for (const url of allUrls) {
    if (isInternalOrSkippedUrl(url)) continue;
    candidates.push(url);
    if (candidates.length >= MAX_PREVIEW_URLS) break;
  }
  return candidates;
}

/**
 * Asynchronously fetches SSRF-validated link previews for a message and emits `message:updated`.
 * Safe to invoke fire-and-forget; never throws.
 */
export function scheduleLinkPreviewUnfurl(params: {
  messageId: string;
  conversationId: string;
  content: string;
}): void {
  const candidateUrls = extractPreviewCandidateUrls(params.content);
  if (candidateUrls.length === 0) {
    return;
  }

  void (async () => {
    try {
      const results = await Promise.all(candidateUrls.map((url) => fetchSingleLinkPreview(url)));
      const previews = results.filter((item): item is LinkPreviewDTO => item !== null);
      if (previews.length === 0) {
        return;
      }

      // Ensure message was not deleted or edited to different text while fetching
      const [updated] = await db
        .update(messages)
        .set({ linkPreviews: previews })
        .where(
          and(
            eq(messages.id, params.messageId),
            eq(messages.conversationId, params.conversationId),
            isNull(messages.deletedAt),
            eq(messages.content, params.content),
          ),
        )
        .returning();

      if (!updated) {
        return;
      }

      const [dto] = await hydrateMessages([updated], null);
      if (dto) {
        getSocketServer()?.to(`conversation:${params.conversationId}`).emit("message:updated", dto);
      }
    } catch {
      // Link previews are best-effort and must never crash background execution
    }
  })();
}
