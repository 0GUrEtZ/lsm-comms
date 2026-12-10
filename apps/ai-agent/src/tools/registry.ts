import type { AgentToolProvider, AiAgentRuntimeConfigDTO } from "@lsm/shared";
import type { LlmToolDefinition } from "../llm/router.js";
import {
  commsCreateMeeting,
  commsListMeetings,
  commsListUsers,
  commsSendChatMessage,
  type CommsSessionContext,
} from "./comms.js";
import { confluenceCreatePage, confluenceSearch } from "./confluence.js";
import { jiraAddComment, jiraCreateIssue, jiraSearchIssues } from "./jira.js";

export function getEnabledToolDefinitions(cfg: AiAgentRuntimeConfigDTO): LlmToolDefinition[] {
  const tools: LlmToolDefinition[] = [
    {
      name: "comms_list_users",
      description: "Найти сотрудников компании в LSM.Comms по имени, email или тегу.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Имя, email или отдел для поиска" },
        },
      },
    },
    {
      name: "comms_list_meetings",
      description: "Получить список ближайших встреч в LSM.Comms.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "comms_create_meeting",
      description: "Создать (запланировать) новую встречу в LSM.Comms и вернуть ссылку на неё.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "Название встречи" },
          scheduledAt: {
            type: "string",
            description: "Дата и время начала в ISO-8601 (UTC)",
          },
          durationMinutes: { type: "number", description: "Длительность в минутах (по умолчанию 30)" },
          description: { type: "string", description: "Повестка или описание" },
          participantIds: {
            type: "array",
            items: { type: "string" },
            description: "UUID участников (опционально — если пусто, добавятся участники текущей встречи)",
          },
        },
        required: ["title"],
      },
    },
    {
      name: "comms_send_chat_message",
      description: "Отправить подробное текстовое сообщение, список или ссылку в персистентный чат встречи.",
      parameters: {
        type: "object",
        properties: {
          content: { type: "string", description: "Текст сообщения в Markdown" },
        },
        required: ["content"],
      },
    },
  ];

  // Always expose Jira/Confluence tools when enabled (or let local heuristic report clearly if not configured)
  if (cfg.jiraEnabled || cfg.llmProvider === "local_heuristic") {
    tools.push(
      {
        name: "jira_search_issues",
        description: "Поиск задач в Jira (по тексту или JQL).",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Поисковый запрос или JQL" },
            maxResults: { type: "number", description: "Максимум задач (1-10)" },
          },
          required: ["query"],
        },
      },
      {
        name: "jira_create_issue",
        description: "Создать новую задачу (тикет/баг) в Jira.",
        parameters: {
          type: "object",
          properties: {
            summary: { type: "string", description: "Заголовок задачи" },
            description: { type: "string", description: "Подробное описание задачи" },
            projectKey: { type: "string", description: "Ключ проекта (опционально, есть дефолт)" },
            issueType: { type: "string", description: "Тип задачи: Task, Bug, Story" },
          },
          required: ["summary"],
        },
      },
      {
        name: "jira_add_comment",
        description: "Добавить комментарий к существующей задаче Jira.",
        parameters: {
          type: "object",
          properties: {
            issueKey: { type: "string", description: "Ключ задачи, например DEV-123" },
            comment: { type: "string", description: "Текст комментария" },
          },
          required: ["issueKey", "comment"],
        },
      },
    );
  }

  if (cfg.confluenceEnabled || cfg.llmProvider === "local_heuristic") {
    tools.push(
      {
        name: "confluence_search",
        description: "Поиск по корпоративной документации в Confluence.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Ключевые слова для поиска по документации" },
            spaceKey: { type: "string", description: "Ключ пространства (опционально)" },
            limit: { type: "number", description: "Количество страниц (1-8)" },
          },
          required: ["query"],
        },
      },
      {
        name: "confluence_create_page",
        description: "Создать страницу или заметку в Confluence.",
        parameters: {
          type: "object",
          properties: {
            title: { type: "string", description: "Заголовок страницы" },
            content: { type: "string", description: "Содержимое страницы" },
            spaceKey: { type: "string", description: "Ключ пространства (опционально)" },
          },
          required: ["title", "content"],
        },
      },
    );
  }

  return tools;
}

function inferProvider(toolName: string): AgentToolProvider {
  if (toolName.startsWith("jira_")) return "jira";
  if (toolName.startsWith("confluence_")) return "confluence";
  return "comms";
}

async function reportToolLog(
  ctx: CommsSessionContext,
  payload: {
    toolName: string;
    provider: AgentToolProvider;
    status: "ok" | "error";
    summary: string;
    url?: string;
    input?: Record<string, unknown>;
    output?: Record<string, unknown>;
  },
): Promise<void> {
  try {
    await fetch(`${ctx.apiBaseUrl}/sessions/${ctx.sessionId}/tool-log`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ctx.bearerToken}`,
      },
      body: JSON.stringify({
        toolName: payload.toolName,
        provider: payload.provider,
        status: payload.status,
        summary: payload.summary,
        url: payload.url ?? null,
        input: payload.input ?? {},
        output: payload.output ?? {},
      }),
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    // Non-fatal
  }
}

export async function executeAgentTool(
  toolName: string,
  args: Record<string, unknown>,
  cfg: AiAgentRuntimeConfigDTO,
  ctx: CommsSessionContext,
): Promise<{ ok: boolean; summary: string; url?: string; error?: string; [k: string]: unknown }> {
  let result: { ok: boolean; summary: string; url?: string; error?: string; [k: string]: unknown };

  try {
    switch (toolName) {
      case "jira_search_issues":
        result = await jiraSearchIssues(cfg, {
          query: String(args.query ?? ""),
          maxResults: typeof args.maxResults === "number" ? args.maxResults : undefined,
        });
        break;
      case "jira_create_issue":
        result = await jiraCreateIssue(cfg, {
          summary: String(args.summary ?? "Задача со встречи"),
          description: typeof args.description === "string" ? args.description : undefined,
          projectKey: typeof args.projectKey === "string" ? args.projectKey : undefined,
          issueType: typeof args.issueType === "string" ? args.issueType : undefined,
        });
        break;
      case "jira_add_comment":
        result = await jiraAddComment(cfg, {
          issueKey: String(args.issueKey ?? ""),
          comment: String(args.comment ?? ""),
        });
        break;
      case "confluence_search":
        result = await confluenceSearch(cfg, {
          query: String(args.query ?? ""),
          spaceKey: typeof args.spaceKey === "string" ? args.spaceKey : undefined,
          limit: typeof args.limit === "number" ? args.limit : undefined,
        });
        break;
      case "confluence_create_page":
        result = await confluenceCreatePage(cfg, {
          title: String(args.title ?? "Заметка со встречи"),
          content: String(args.content ?? ""),
          spaceKey: typeof args.spaceKey === "string" ? args.spaceKey : undefined,
        });
        break;
      case "comms_list_users":
        result = await commsListUsers(ctx, {
          query: typeof args.query === "string" ? args.query : undefined,
        });
        break;
      case "comms_list_meetings":
        result = await commsListMeetings(ctx);
        break;
      case "comms_create_meeting":
        result = await commsCreateMeeting(ctx, {
          title: String(args.title ?? "Встреча"),
          scheduledAt: typeof args.scheduledAt === "string" ? args.scheduledAt : undefined,
          durationMinutes:
            typeof args.durationMinutes === "number" ? args.durationMinutes : undefined,
          description: typeof args.description === "string" ? args.description : undefined,
          participantIds: Array.isArray(args.participantIds)
            ? args.participantIds.map(String)
            : undefined,
        });
        break;
      case "comms_send_chat_message":
        result = await commsSendChatMessage(ctx, {
          content: String(args.content ?? ""),
        });
        break;
      default:
        result = { ok: false, summary: `Неизвестный инструмент: ${toolName}`, error: "Unknown tool" };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Tool execution failed";
    result = { ok: false, summary: `Ошибка инструмента ${toolName}: ${msg}`, error: msg };
  }

  await reportToolLog(ctx, {
    toolName,
    provider: inferProvider(toolName),
    status: result.ok ? "ok" : "error",
    summary: result.summary,
    url: result.url,
    input: args,
    output: { ok: result.ok, url: result.url ?? null, error: result.error ?? null },
  });

  return result;
}
