import type { AiAgentRuntimeConfigDTO } from "@lsm/shared";

async function confluenceFetch(
  cfg: AiAgentRuntimeConfigDTO,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const base = cfg.confluenceBaseUrl.replace(/\/+$/, "");
  const apiPrefix =
    cfg.confluenceDeployment === "cloud" && !base.endsWith("/wiki") ? "/wiki/rest/api" : "/rest/api";

  const headers: Record<string, string> = {
    accept: "application/json",
    ...(init.body ? { "content-type": "application/json" } : {}),
    ...(init.headers as Record<string, string> | undefined),
  };

  if (cfg.confluenceAuthType === "pat" && cfg.confluenceToken) {
    headers.authorization = `Bearer ${cfg.confluenceToken}`;
  } else if (cfg.confluenceEmailOrUsername && cfg.confluenceToken) {
    headers.authorization = `Basic ${Buffer.from(`${cfg.confluenceEmailOrUsername}:${cfg.confluenceToken}`).toString("base64")}`;
  }

  const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  if (cfg.confluenceAllowSelfSignedTls) {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  }
  try {
    return await fetch(`${base}${apiPrefix}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(15_000),
    });
  } finally {
    if (cfg.confluenceAllowSelfSignedTls) {
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    }
  }
}

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

export async function confluenceSearch(
  cfg: AiAgentRuntimeConfigDTO,
  args: { query: string; spaceKey?: string; limit?: number },
): Promise<{ ok: boolean; summary: string; url?: string; pages?: unknown[]; error?: string }> {
  if (!cfg.confluenceEnabled || !cfg.confluenceBaseUrl) {
    return {
      ok: false,
      summary: "Confluence не настроен в Админ-панели",
      error: "Интеграция с Confluence отключена или не задан Confluence Base URL",
    };
  }

  const q = (args.query || "").trim().replace(/"/g, '\\"');
  const space = (args.spaceKey || cfg.confluenceDefaultSpaceKey || "").trim();
  const spaceClause = space ? `space = "${space}" AND ` : "";
  const cql = `${spaceClause}type = page AND text ~ "${q}"`;
  const limit = Math.min(8, Math.max(1, Number(args.limit ?? 4)));

  const res = await confluenceFetch(
    cfg,
    `/content/search?cql=${encodeURIComponent(cql)}&limit=${limit}&expand=body.storage`,
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return {
      ok: false,
      summary: `Ошибка поиска Confluence (HTTP ${res.status})`,
      error: errText.slice(0, 200),
    };
  }

  const data = (await res.json()) as {
    results?: Array<{
      id: string;
      title: string;
      _links?: { webui?: string };
      body?: { storage?: { value?: string } };
    }>;
  };

  const base = cfg.confluenceBaseUrl.replace(/\/+$/, "");
  const webPrefix = cfg.confluenceDeployment === "cloud" && !base.endsWith("/wiki") ? "/wiki" : "";

  const pages = (data.results ?? []).map((p) => ({
    id: p.id,
    title: p.title,
    url: p._links?.webui ? `${base}${webPrefix}${p._links.webui}` : base,
    excerpt: stripHtml(p.body?.storage?.value ?? "").slice(0, 400),
  }));

  if (pages.length === 0) {
    return {
      ok: true,
      summary: `В Confluence по запросу «${args.query}» страниц не найдено.`,
      pages: [],
    };
  }

  const first = pages[0]!;
  return {
    ok: true,
    url: first.url,
    pages,
    summary: `Найдено в Confluence (${pages.length}): «${first.title}» — ${first.excerpt.slice(0, 180)}`,
  };
}

export async function confluenceCreatePage(
  cfg: AiAgentRuntimeConfigDTO,
  args: { title: string; content: string; spaceKey?: string },
): Promise<{ ok: boolean; summary: string; url?: string; error?: string }> {
  if (!cfg.confluenceEnabled || !cfg.confluenceBaseUrl) {
    return {
      ok: false,
      summary: "Confluence не настроен",
      error: "Интеграция с Confluence отключена",
    };
  }

  const spaceKey = (args.spaceKey || cfg.confluenceDefaultSpaceKey || "").trim();
  if (!spaceKey) {
    return {
      ok: false,
      summary: "Не указан Space Key Confluence",
      error: "Укажите spaceKey или настройте Confluence Default Space Key в Админ-панели",
    };
  }

  const safeHtml = args.content
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\n/g, "<br/>");

  const res = await confluenceFetch(cfg, "/content", {
    method: "POST",
    body: JSON.stringify({
      type: "page",
      title: args.title.trim().slice(0, 200),
      space: { key: spaceKey },
      body: {
        storage: {
          value: `<p>${safeHtml}</p>`,
          representation: "storage",
        },
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return {
      ok: false,
      summary: `Не удалось создать страницу Confluence (HTTP ${res.status})`,
      error: errText.slice(0, 220),
    };
  }

  const created = (await res.json()) as { id?: string; title?: string; _links?: { webui?: string } };
  const base = cfg.confluenceBaseUrl.replace(/\/+$/, "");
  const webPrefix = cfg.confluenceDeployment === "cloud" && !base.endsWith("/wiki") ? "/wiki" : "";
  const url = created._links?.webui ? `${base}${webPrefix}${created._links.webui}` : base;

  return {
    ok: true,
    url,
    summary: `Создана страница Confluence «${created.title ?? args.title}»`,
  };
}
