import type { AiAgentRuntimeConfigDTO } from "@lsm/shared";

async function jiraFetch(
  cfg: AiAgentRuntimeConfigDTO,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const base = cfg.jiraBaseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = {
    accept: "application/json",
    ...(init.body ? { "content-type": "application/json" } : {}),
    ...(init.headers as Record<string, string> | undefined),
  };

  if (cfg.jiraAuthType === "pat" && cfg.jiraToken) {
    headers.authorization = `Bearer ${cfg.jiraToken}`;
  } else if (cfg.jiraEmailOrUsername && cfg.jiraToken) {
    headers.authorization = `Basic ${Buffer.from(`${cfg.jiraEmailOrUsername}:${cfg.jiraToken}`).toString("base64")}`;
  }

  const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  if (cfg.jiraAllowSelfSignedTls) {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  }
  try {
    return await fetch(`${base}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(15_000),
    });
  } finally {
    if (cfg.jiraAllowSelfSignedTls) {
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    }
  }
}

function buildDescriptionField(cfg: AiAgentRuntimeConfigDTO, text: string): unknown {
  if (cfg.jiraDeployment === "cloud") {
    // Atlassian Document Format (ADF) for Jira Cloud API v3
    return {
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text }],
        },
      ],
    };
  }
  return text;
}

export async function jiraSearchIssues(
  cfg: AiAgentRuntimeConfigDTO,
  args: { query: string; maxResults?: number },
): Promise<{ ok: boolean; summary: string; url?: string; issues?: unknown[]; error?: string }> {
  if (!cfg.jiraEnabled || !cfg.jiraBaseUrl) {
    return {
      ok: false,
      summary: "Jira не настроена в Админ-панели",
      error: "Интеграция с Jira отключена или не задан Jira Base URL",
    };
  }

  const rawQuery = (args.query || "").trim();
  const isJql = /[=~<>]|ORDER BY/i.test(rawQuery);
  const projectPrefix = cfg.jiraDefaultProjectKey ? `project = "${cfg.jiraDefaultProjectKey}" AND ` : "";
  const escaped = rawQuery.replace(/"/g, '\\"');
  const jql = isJql
    ? rawQuery
    : rawQuery
      ? `${projectPrefix}(summary ~ "${escaped}" OR description ~ "${escaped}") ORDER BY updated DESC`
      : `${projectPrefix}ORDER BY updated DESC`;

  const maxResults = Math.min(10, Math.max(1, Number(args.maxResults ?? 5)));
  const apiPath =
    cfg.jiraDeployment === "cloud"
      ? `/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&maxResults=${maxResults}&fields=summary,status,assignee,priority`
      : `/rest/api/2/search?jql=${encodeURIComponent(jql)}&maxResults=${maxResults}&fields=summary,status,assignee,priority`;

  const res = await jiraFetch(cfg, apiPath);
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return { ok: false, summary: `Ошибка поиска Jira (HTTP ${res.status})`, error: errText.slice(0, 200) };
  }

  const data = (await res.json()) as {
    issues?: Array<{
      key: string;
      fields?: {
        summary?: string;
        status?: { name?: string };
        assignee?: { displayName?: string } | null;
      };
    }>;
  };

  const base = cfg.jiraBaseUrl.replace(/\/+$/, "");
  const issues = (data.issues ?? []).map((i) => ({
    key: i.key,
    summary: i.fields?.summary ?? "",
    status: i.fields?.status?.name ?? "",
    assignee: i.fields?.assignee?.displayName ?? "Не назначен",
    url: `${base}/browse/${i.key}`,
  }));

  if (issues.length === 0) {
    return { ok: true, summary: `В Jira по запросу «${rawQuery}» задач не найдено.`, issues: [] };
  }

  const shortList = issues
    .slice(0, 4)
    .map((i) => `${i.key} (${i.status}): ${i.summary}`)
    .join("; ");

  return {
    ok: true,
    summary: `Найдено задач в Jira: ${issues.length}. ${shortList}`,
    url: issues[0]?.url,
    issues,
  };
}

export async function jiraCreateIssue(
  cfg: AiAgentRuntimeConfigDTO,
  args: { summary: string; description?: string; projectKey?: string; issueType?: string },
): Promise<{ ok: boolean; summary: string; url?: string; key?: string; error?: string }> {
  if (!cfg.jiraEnabled || !cfg.jiraBaseUrl) {
    return {
      ok: false,
      summary: "Jira не настроена в Админ-панели",
      error: "Интеграция с Jira отключена или не задан Jira Base URL",
    };
  }

  const projectKey = (args.projectKey || cfg.jiraDefaultProjectKey || "").trim();
  if (!projectKey) {
    return {
      ok: false,
      summary: "Не указан ключ проекта Jira",
      error: "Укажите projectKey или настройте Jira Default Project Key в Админ-панели",
    };
  }

  const issueType = (args.issueType || cfg.jiraDefaultIssueType || "Task").trim();
  const apiVersion = cfg.jiraDeployment === "cloud" ? "3" : "2";
  const res = await jiraFetch(cfg, `/rest/api/${apiVersion}/issue`, {
    method: "POST",
    body: JSON.stringify({
      fields: {
        project: { key: projectKey },
        summary: args.summary.trim().slice(0, 200),
        description: buildDescriptionField(
          cfg,
          args.description || `Создано ИИ-агентом Плюшкин из встречи LSM.Comms.`,
        ),
        issuetype: { name: issueType },
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return {
      ok: false,
      summary: `Не удалось создать задачу в Jira (HTTP ${res.status})`,
      error: errText.slice(0, 240),
    };
  }

  const created = (await res.json()) as { id?: string; key?: string };
  const key = created.key ?? created.id ?? "ISSUE";
  const url = `${cfg.jiraBaseUrl.replace(/\/+$/, "")}/browse/${key}`;
  return {
    ok: true,
    key,
    url,
    summary: `Создана задача Jira ${key}: «${args.summary.trim()}»`,
  };
}

export async function jiraAddComment(
  cfg: AiAgentRuntimeConfigDTO,
  args: { issueKey: string; comment: string },
): Promise<{ ok: boolean; summary: string; url?: string; error?: string }> {
  if (!cfg.jiraEnabled || !cfg.jiraBaseUrl) {
    return {
      ok: false,
      summary: "Jira не настроена",
      error: "Интеграция с Jira отключена",
    };
  }

  const apiVersion = cfg.jiraDeployment === "cloud" ? "3" : "2";
  const res = await jiraFetch(
    cfg,
    `/rest/api/${apiVersion}/issue/${encodeURIComponent(args.issueKey)}/comment`,
    {
      method: "POST",
      body: JSON.stringify({
        body: buildDescriptionField(cfg, args.comment),
      }),
    },
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return { ok: false, summary: `Ошибка комментария Jira (HTTP ${res.status})`, error: errText.slice(0, 200) };
  }

  const url = `${cfg.jiraBaseUrl.replace(/\/+$/, "")}/browse/${args.issueKey}`;
  return {
    ok: true,
    url,
    summary: `Добавлен комментарий к задаче Jira ${args.issueKey}`,
  };
}
