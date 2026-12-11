import type {
  AgentToolProvider,
  AiAgentRuntimeConfigDTO,
  SpeakerPrivilegeTier,
} from "@lsm/shared";
import type { LlmToolDefinition } from "../llm/router.js";
import { calendarCheckAvailability, calendarListSchedule } from "./calendar.js";
import {
  commsCreateMeeting,
  commsListMeetings,
  commsListUsers,
  commsReadChatHistory,
  commsSendChatMessage,
  meetingSearchTranscript,
  type CommsSessionContext,
} from "./comms.js";
import { confluenceCreatePage, confluenceSearch } from "./confluence.js";
import { jiraAddComment, jiraCreateIssue, jiraSearchIssues } from "./jira.js";
import {
  roomCreatePoll,
  roomEndMeeting,
  roomGetState,
  roomInviteColleague,
  roomLobbyAction,
  roomModerate,
  roomRecording,
  roomUpdateSettings,
} from "./room.js";

export interface ToolFilterOptions {
  speakerTier?: SpeakerPrivilegeTier;
  isHeartbeat?: boolean;
  isChatMention?: boolean;
  hasMeetingSession?: boolean;
  canSearchTranscript?: boolean;
}

export function getEnabledToolDefinitions(
  cfg: AiAgentRuntimeConfigDTO,
  options: ToolFilterOptions = {},
): LlmToolDefinition[] {
  const tier = options.speakerTier ?? "internal";
  const isHeartbeat = Boolean(options.isHeartbeat);
  const isChatMention = Boolean(options.isChatMention);
  const hasMeetingSession = options.hasMeetingSession ?? !isChatMention;
  const canSearchTranscript = options.canSearchTranscript ?? true;

  const chatTool: LlmToolDefinition = {
    name: "comms_send_chat_message",
    description: "Отправить текстовое сообщение или ссылку в чат текущей встречи.",
    parameters: {
      type: "object",
      properties: {
        content: { type: "string", description: "Текст сообщения" },
      },
      required: ["content"],
    },
  };

  // External guests only get basic conversational replies + sending a message to the current meeting chat.
  if (tier === "external") {
    return isChatMention ? [] : [chatTool];
  }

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
          durationMinutes: {
            type: "number",
            description: "Длительность в минутах (по умолчанию 30)",
          },
          description: { type: "string", description: "Повестка или описание" },
          participantIds: {
            type: "array",
            items: { type: "string" },
            description:
              "UUID участников (опционально — если пусто, добавятся участники текущей встречи)",
          },
        },
        required: ["title"],
      },
    },
    {
      name: "comms_read_chat_history",
      description:
        "Прочитать последние сообщения из истории чата текущей беседы или встречи (опционально с фильтром по ключевому слову).",
      parameters: {
        type: "object",
        properties: {
          limit: { type: "number", description: "Сколько последних сообщений вернуть (1-50)" },
          query: { type: "string", description: "Поиск по тексту или имени автора (опционально)" },
        },
      },
    },
  ];

  if (!isChatMention) {
    tools.push(chatTool);
  }

  if (hasMeetingSession) {
    if (canSearchTranscript) {
      tools.push({
        name: "meeting_search_transcript",
        description:
          "Поиск по всему транскрипту текущей встречи (не только последние реплики) по ключевому слову или имени спикера.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Ключевое слово или фраза для поиска" },
            speaker: { type: "string", description: "Имя участника (опционально)" },
            limit: { type: "number", description: "Максимум реплик (1-30)" },
          },
        },
      });
    }
    tools.push(
      {
        name: "calendar_check_availability",
        description:
          "Проверить занятость сотрудников в календаре (LSM.Comms + Exchange) и подобрать свободные слоты для встречи.",
        parameters: {
          type: "object",
          properties: {
            queries: {
              type: "array",
              items: { type: "string" },
              description: "Имена или email коллег, чью занятость нужно проверить",
            },
            from: { type: "string", description: "Начало окна поиска в ISO-8601 (опционально)" },
            to: { type: "string", description: "Конец окна поиска в ISO-8601 (опционально)" },
            durationMinutes: { type: "number", description: "Длительность слота в минутах (30)" },
            proposedStartAt: {
              type: "string",
              description: "Конкретное время для проверки конфликтов (ISO-8601)",
            },
            timezone: { type: "string", description: "Часовой пояс, например Europe/Moscow" },
          },
        },
      },
      {
        name: "calendar_list_schedule",
        description:
          "Получить объединённое расписание инициатора (LSM.Comms + Exchange) за указанный период.",
        parameters: {
          type: "object",
          properties: {
            from: { type: "string", description: "Начало периода в ISO-8601 (опционально)" },
            to: { type: "string", description: "Конец периода в ISO-8601 (опционально)" },
            timezone: { type: "string", description: "Часовой пояс, например Europe/Moscow" },
            includeCancelled: { type: "boolean", description: "Включать отменённые события" },
          },
        },
      },
    );
  }

  if (!isChatMention) {
    tools.push({
      name: "room_get_state",
      description:
        "Получить актуальное состояние текущей комнаты: список участников, статусы микрофонов/камер, идёт ли запись, очередь в комнате ожидания.",
      parameters: { type: "object", properties: {} },
    });
  }

  if (!isHeartbeat && (!isChatMention || hasMeetingSession)) {
    tools.push({
      name: "room_create_poll",
      description: "Создать опрос / голосование в чате текущей встречи или беседы.",
      parameters: {
        type: "object",
        properties: {
          question: { type: "string", description: "Вопрос для голосования" },
          options: {
            type: "array",
            items: { type: "string" },
            description: "Варианты ответа (минимум 2)",
          },
          allowMultiple: { type: "boolean", description: "Разрешить несколько вариантов" },
          isAnonymous: { type: "boolean", description: "Анонимное голосование" },
        },
        required: ["question", "options"],
      },
    });
  }

  if (!isHeartbeat && !isChatMention) {
    tools.push(
      {
        name: "room_recording",
        description: "Запустить или остановить серверную запись текущей встречи.",
        parameters: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["start", "stop"], description: "start или stop" },
            mode: {
              type: "string",
              enum: ["audio_video", "audio_only"],
              description: "Режим записи (опционально)",
            },
            reason: { type: "string", description: "Контекстная причина действия" },
          },
          required: ["action"],
        },
      },
      {
        name: "room_mute_participant",
        description: "Выключить микрофон или камеру/демонстрацию конкретного участника.",
        parameters: {
          type: "object",
          properties: {
            targetName: { type: "string", description: "Имя участника" },
            targetIdentity: { type: "string", description: "LiveKit identity (если известен)" },
            kind: {
              type: "string",
              enum: ["audio", "video"],
              description: "Что выключить: audio (микрофон) или video (камера/экран)",
            },
            reason: { type: "string", description: "Контекстная причина" },
          },
          required: ["targetName"],
        },
      },
      {
        name: "room_mute_all",
        description: "Выключить микрофоны всем остальным участникам в комнате.",
        parameters: {
          type: "object",
          properties: {
            reason: { type: "string", description: "Контекстная причина" },
          },
        },
      },
      {
        name: "room_kick_participant",
        description: "Удалить (кикнуть) указанного участника из текущей встречи.",
        parameters: {
          type: "object",
          properties: {
            targetName: { type: "string", description: "Имя участника" },
            targetIdentity: { type: "string", description: "LiveKit identity (если известен)" },
            reason: { type: "string", description: "Причина удаления из комнаты" },
          },
          required: ["targetName", "reason"],
        },
      },
      {
        name: "room_participant_permissions",
        description: "Запретить или разрешить участнику публикацию микрофона и камеры в комнате.",
        parameters: {
          type: "object",
          properties: {
            targetName: { type: "string", description: "Имя участника" },
            targetIdentity: { type: "string", description: "LiveKit identity (если известен)" },
            canPublish: {
              type: "boolean",
              description: "true — разрешить слово/видео, false — запретить",
            },
            reason: { type: "string", description: "Контекстная причина" },
          },
          required: ["targetName", "canPublish"],
        },
      },
      {
        name: "room_lobby_action",
        description:
          "Управление комнатой ожидания (лобби): посмотреть очередь, впустить или отклонить гостя, впустить всех.",
        parameters: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["list", "admit", "reject", "admit_all"],
              description: "Действие в комнате ожидания",
            },
            guestName: { type: "string", description: "Имя гостя для admit/reject" },
            requestId: { type: "string", description: "UUID запроса в лобби" },
            reason: { type: "string", description: "Контекстная причина" },
          },
          required: ["action"],
        },
      },
      {
        name: "room_update_settings",
        description:
          "Изменить настройки текущей комнаты: переименовать встречу, включить/выключить комнату ожидания или допуск внешних гостей.",
        parameters: {
          type: "object",
          properties: {
            title: { type: "string", description: "Новое название встречи" },
            lobbyEnabled: { type: "boolean", description: "Включить/выключить комнату ожидания" },
            allowExternalGuests: { type: "boolean", description: "Разрешить/запретить гостей" },
            reason: { type: "string", description: "Контекстная причина" },
          },
        },
      },
      {
        name: "room_invite_colleague",
        description: "Позвать коллегу на текущий созвон (отправить входящий звонок-вызов).",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Имя или email коллеги" },
            userId: { type: "string", description: "UUID сотрудника (если известен)" },
            withVideo: { type: "boolean", description: "С видео (по умолчанию true)" },
            reason: { type: "string", description: "Контекстная причина" },
          },
        },
      },
    );

    if (tier === "organizer") {
      tools.push({
        name: "room_end_meeting",
        description:
          "Полностью завершить текущую встречу для всех участников (доступно только организатору).",
        parameters: {
          type: "object",
          properties: {
            reason: { type: "string", description: "Причина завершения встречи" },
          },
        },
      });
    }
  }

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
  if (toolName.startsWith("room_")) return "room";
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
    // Defense-in-depth privilege check before executing any tool
    if (ctx.requesterTier === "external" && toolName !== "comms_send_chat_message") {
      result = {
        ok: false,
        summary: "Внешним участникам доступны только базовые ответы и чат встречи",
        error: "Forbidden for external guest",
      };
    } else if (ctx.requesterTier === "internal" && toolName === "room_end_meeting") {
      result = {
        ok: false,
        summary: "Завершить встречу для всех может только организатор",
        error: "Forbidden for internal employee",
      };
    } else {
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
        case "comms_read_chat_history":
          result = await commsReadChatHistory(ctx, {
            limit: typeof args.limit === "number" ? args.limit : undefined,
            query: typeof args.query === "string" ? args.query : undefined,
          });
          break;
        case "meeting_search_transcript":
          result = await meetingSearchTranscript(ctx, {
            query: typeof args.query === "string" ? args.query : undefined,
            speaker: typeof args.speaker === "string" ? args.speaker : undefined,
            limit: typeof args.limit === "number" ? args.limit : undefined,
          });
          break;
        case "calendar_check_availability":
          result = await calendarCheckAvailability(ctx, {
            from: typeof args.from === "string" ? args.from : undefined,
            to: typeof args.to === "string" ? args.to : undefined,
            queries: Array.isArray(args.queries) ? args.queries.map(String) : undefined,
            userIds: Array.isArray(args.userIds) ? args.userIds.map(String) : undefined,
            emails: Array.isArray(args.emails) ? args.emails.map(String) : undefined,
            durationMinutes:
              typeof args.durationMinutes === "number" ? args.durationMinutes : undefined,
            slotStepMinutes:
              typeof args.slotStepMinutes === "number" ? args.slotStepMinutes : undefined,
            proposedStartAt:
              typeof args.proposedStartAt === "string" ? args.proposedStartAt : undefined,
            timezone: typeof args.timezone === "string" ? args.timezone : undefined,
            includeOrganizer:
              typeof args.includeOrganizer === "boolean" ? args.includeOrganizer : undefined,
          });
          break;
        case "calendar_list_schedule":
          result = await calendarListSchedule(ctx, {
            from: typeof args.from === "string" ? args.from : undefined,
            to: typeof args.to === "string" ? args.to : undefined,
            timezone: typeof args.timezone === "string" ? args.timezone : undefined,
            includeCancelled:
              typeof args.includeCancelled === "boolean" ? args.includeCancelled : undefined,
          });
          break;
        case "room_create_poll":
          result = await roomCreatePoll(ctx, {
            question: String(args.question ?? ""),
            options: Array.isArray(args.options) ? args.options.map(String) : [],
            allowMultiple:
              typeof args.allowMultiple === "boolean" ? args.allowMultiple : undefined,
            isAnonymous: typeof args.isAnonymous === "boolean" ? args.isAnonymous : undefined,
          });
          break;
        case "room_get_state":
          result = await roomGetState(ctx);
          break;
        case "room_recording":
          result = await roomRecording(ctx, {
            action: args.action === "stop" ? "stop" : "start",
            mode:
              args.mode === "audio_only" || args.mode === "audio_video" ? args.mode : undefined,
            reason: typeof args.reason === "string" ? args.reason : undefined,
          });
          break;
        case "room_mute_participant":
          result = await roomModerate(ctx, {
            action: args.kind === "video" ? "mute_video" : "mute_audio",
            targetIdentity:
              typeof args.targetIdentity === "string" ? args.targetIdentity : undefined,
            targetName: typeof args.targetName === "string" ? args.targetName : undefined,
            reason: typeof args.reason === "string" ? args.reason : undefined,
          });
          break;
        case "room_mute_all":
          result = await roomModerate(ctx, {
            action: "mute_all",
            reason: typeof args.reason === "string" ? args.reason : undefined,
          });
          break;
        case "room_kick_participant":
          result = await roomModerate(ctx, {
            action: "kick",
            targetIdentity:
              typeof args.targetIdentity === "string" ? args.targetIdentity : undefined,
            targetName: typeof args.targetName === "string" ? args.targetName : undefined,
            reason: typeof args.reason === "string" ? args.reason : undefined,
          });
          break;
        case "room_participant_permissions":
          result = await roomModerate(ctx, {
            action: args.canPublish === false ? "restrict_publish" : "allow_publish",
            targetIdentity:
              typeof args.targetIdentity === "string" ? args.targetIdentity : undefined,
            targetName: typeof args.targetName === "string" ? args.targetName : undefined,
            reason: typeof args.reason === "string" ? args.reason : undefined,
          });
          break;
        case "room_lobby_action":
          result = await roomLobbyAction(ctx, {
            action:
              args.action === "admit" ||
              args.action === "reject" ||
              args.action === "admit_all"
                ? args.action
                : "list",
            requestId: typeof args.requestId === "string" ? args.requestId : undefined,
            guestName: typeof args.guestName === "string" ? args.guestName : undefined,
            reason: typeof args.reason === "string" ? args.reason : undefined,
          });
          break;
        case "room_update_settings":
          result = await roomUpdateSettings(ctx, {
            title: typeof args.title === "string" ? args.title : undefined,
            lobbyEnabled:
              typeof args.lobbyEnabled === "boolean" ? args.lobbyEnabled : undefined,
            allowExternalGuests:
              typeof args.allowExternalGuests === "boolean"
                ? args.allowExternalGuests
                : undefined,
            reason: typeof args.reason === "string" ? args.reason : undefined,
          });
          break;
        case "room_invite_colleague":
          result = await roomInviteColleague(ctx, {
            userId: typeof args.userId === "string" ? args.userId : undefined,
            query: typeof args.query === "string" ? args.query : undefined,
            withVideo: typeof args.withVideo === "boolean" ? args.withVideo : undefined,
            reason: typeof args.reason === "string" ? args.reason : undefined,
          });
          break;
        case "room_end_meeting":
          result = await roomEndMeeting(ctx, {
            reason: typeof args.reason === "string" ? args.reason : undefined,
          });
          break;
        default:
          result = {
            ok: false,
            summary: `Неизвестный инструмент: ${toolName}`,
            error: "Unknown tool",
          };
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Tool execution failed";
    result = { ok: false, summary: `Ошибка инструмента ${toolName}: ${msg}`, error: msg };
  }

  if (ctx.sessionId && !ctx.sessionId.startsWith("chat-mention:")) {
    await reportToolLog(ctx, {
      toolName,
      provider: inferProvider(toolName),
      status: result.ok ? "ok" : "error",
      summary: result.summary,
      url: result.url,
      input: args,
      output: { ok: result.ok, url: result.url ?? null, error: result.error ?? null },
    });
  }

  return result;
}
