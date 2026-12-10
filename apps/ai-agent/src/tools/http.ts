import https from "node:https";

export async function fetchWithOptionalInsecureTls(
  url: string,
  init: RequestInit,
  allowSelfSignedTls: boolean,
): Promise<Response> {
  if (!allowSelfSignedTls || !url.startsWith("https://")) {
    return fetch(url, init);
  }
  if (init.signal?.aborted) {
    throw init.signal.reason instanceof Error
      ? init.signal.reason
      : new Error("Request aborted");
  }
  return new Promise<Response>((resolve, reject) => {
    const parsed = new URL(url);
    const reqHeaders: Record<string, string> = {};
    if (init.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => {
        reqHeaders[k] = v;
      });
    }
    const req = https.request(
      parsed,
      {
        method: init.method ?? "GET",
        headers: reqHeaders,
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("end", () => {
          const responseHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) responseHeaders.append(k, item);
            } else if (typeof v === "string") {
              responseHeaders.set(k, v);
            }
          }
          const status = res.statusCode ?? 500;
          const isNullBodyStatus = status === 204 || status === 205 || status === 304;
          resolve(
            new Response(isNullBodyStatus ? null : Buffer.concat(chunks), {
              status,
              statusText: res.statusMessage ?? "",
              headers: responseHeaders,
            }),
          );
        });
        res.on("error", reject);
      },
    );

    req.on("error", reject);

    const onAbort = () => {
      req.destroy(
        init.signal?.reason instanceof Error ? init.signal.reason : new Error("Request aborted"),
      );
    };
    if (init.signal) {
      init.signal.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => init.signal?.removeEventListener("abort", onAbort));
    }

    if (typeof init.body === "string" || init.body instanceof Uint8Array) {
      req.write(init.body);
    }
    req.end();
  });
}

export function escapeQueryString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function sanitizeKey(value: string): string {
  const trimmed = value.trim();
  return /^[A-Za-z0-9_-]+$/.test(trimmed) ? trimmed : "";
}
