import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  applyGlossaryToTranscript,
  type AgentRecordingReadyWebhook,
  type AiAgentRuntimeConfigDTO,
  type TranscriptUtteranceDTO,
  type UpsertMeetingInsightsInput,
} from "@lsm/shared";
import {
  formatGlossaryForPrompt,
  getAgentSecret,
  getApiBaseUrl,
  getPlushkinConfig,
} from "../config-client.js";
import { runLlmCompletion } from "../llm/router.js";
import { transcribeMediaFile } from "./transcriber.js";

export interface GeneratedMeetingSummaryResult {
  markdown: string;
  insights: UpsertMeetingInsightsInput | null;
}

async function fetchExistingMeetingTranscript(meetingId: string): Promise<{
  title: string;
  segments: TranscriptUtteranceDTO[];
}> {
  try {
    const res = await fetch(
      `${getApiBaseUrl()}/api/v1/connector/meetings/${meetingId}/transcript`,
      {
        headers: { "x-lsm-agent-secret": getAgentSecret() },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!res.ok) return { title: "Встреча LSM.Comms", segments: [] };
    const data = (await res.json()) as {
      meeting?: { title?: string };
      segments?: TranscriptUtteranceDTO[];
    };
    return {
      title: data.meeting?.title || "Встреча LSM.Comms",
      segments: data.segments ?? [],
    };
  } catch {
    return { title: "Встреча LSM.Comms", segments: [] };
  }
}

export async function postSummaryToMeeting(input: {
  meetingId: string;
  content: string;
  transcriptText?: string;
  source: "recording_postprocess" | "transcript_summary";
}): Promise<void> {
  const res = await fetch(
    `${getApiBaseUrl()}/api/v1/connector/meetings/${input.meetingId}/summary`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-lsm-agent-secret": getAgentSecret(),
      },
      body: JSON.stringify({
        content: input.content,
        transcriptText: input.transcriptText,
        source: input.source,
      }),
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Failed to post summary HTTP ${res.status}: ${text.slice(0, 180)}`);
  }
}

export async function pushInsightsBySessionId(
  sessionId: string,
  insights: UpsertMeetingInsightsInput,
  bearerToken?: string | null,
): Promise<void> {
  try {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(bearerToken
        ? { authorization: `Bearer ${bearerToken}` }
        : { "x-lsm-agent-secret": getAgentSecret() }),
    };
    await fetch(
      `${getApiBaseUrl()}/api/v1/connector/sessions/${encodeURIComponent(sessionId)}/insights`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({
          summary: insights.summary.slice(0, 16_000),
          decisions: insights.decisions.slice(0, 100),
          actionItems: insights.actionItems.slice(0, 100),
          openQuestions: insights.openQuestions.slice(0, 100),
        }),
        signal: AbortSignal.timeout(10_000),
      },
    );
  } catch {
    // Non-fatal
  }
}

function normalizeStructuredInsights(raw: unknown): UpsertMeetingInsightsInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
  const decisions = Array.isArray(obj.decisions)
    ? obj.decisions.map((d) => String(d ?? "").trim()).filter(Boolean).slice(0, 100)
    : [];
  const openQuestions = Array.isArray(obj.openQuestions)
    ? obj.openQuestions.map((q) => String(q ?? "").trim()).filter(Boolean).slice(0, 100)
    : [];
  const actionItems = Array.isArray(obj.actionItems)
    ? obj.actionItems
        .map((item) => {
          if (typeof item === "string") {
            const text = item.trim();
            return text ? { text: text.slice(0, 1000), status: "open" as const } : null;
          }
          if (!item || typeof item !== "object") return null;
          const row = item as Record<string, unknown>;
          const text = typeof row.text === "string" ? row.text.trim() : "";
          if (!text) return null;
          const assigneeName =
            typeof row.assigneeName === "string" && row.assigneeName.trim()
              ? row.assigneeName.trim().slice(0, 160)
              : null;
          const dueDate =
            typeof row.dueDate === "string" && row.dueDate.trim()
              ? row.dueDate.trim().slice(0, 64)
              : null;
          return {
            ...(typeof row.id === "string" && row.id.trim() ? { id: row.id.trim().slice(0, 128) } : {}),
            text: text.slice(0, 1000),
            assigneeName,
            dueDate,
            status: row.status === "done" ? ("done" as const) : ("open" as const),
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null)
        .slice(0, 100)
    : [];

  if (!summary && decisions.length === 0 && actionItems.length === 0 && openQuestions.length === 0) {
    return null;
  }

  return { summary, decisions, actionItems, openQuestions };
}

function formatInsightsAsMarkdown(
  meetingTitle: string,
  insights: UpsertMeetingInsightsInput,
  agentName: string,
): string {
  const sections: string[] = [`### Итоговое саммари встречи «${meetingTitle}» (${agentName})`];

  if (insights.summary) {
    sections.push("", "**Резюме:**", insights.summary);
  }
  if (insights.decisions.length > 0) {
    sections.push(
      "",
      "**Принятые решения:**",
      ...insights.decisions.map((d) => `- ${d}`),
    );
  }
  if (insights.actionItems.length > 0) {
    sections.push(
      "",
      "**Задачи / Action Items:**",
      ...insights.actionItems.map((item) => {
        const meta = [
          item.assigneeName ? `ответственный: ${item.assigneeName}` : null,
          item.dueDate ? `срок: ${item.dueDate}` : null,
        ]
          .filter(Boolean)
          .join(", ");
        return meta ? `- [ ] ${item.text} _(${meta})_` : `- [ ] ${item.text}`;
      }),
    );
  }
  if (insights.openQuestions.length > 0) {
    sections.push(
      "",
      "**Открытые вопросы:**",
      ...insights.openQuestions.map((q) => `- ${q}`),
    );
  }

  return sections.join("\n");
}

export async function generateMeetingSummaryAndInsights(input: {
  cfg: AiAgentRuntimeConfigDTO;
  meetingId?: string;
  meetingTitle: string;
  clientSegments: TranscriptUtteranceDTO[];
  recordingTranscript: string | null;
  recordingMeta?: { mode: string; durationSec: number | null; sttEngine: string };
}): Promise<GeneratedMeetingSummaryResult> {
  const clientLines = input.clientSegments.map((s) => {
    const time = s.startedAt.slice(11, 19);
    const text = applyGlossaryToTranscript(s.text, input.cfg.glossary);
    return `[${time}] ${s.speakerName}: ${text}`;
  });

  const combinedParts: string[] = [];
  if (clientLines.length > 0) {
    combinedParts.push("=== Реплики участников (клиентская локальная транскрибация) ===");
    combinedParts.push(clientLines.join("\n"));
  }
  if (input.recordingTranscript) {
    combinedParts.push("=== Транскрипт записи встречи (серверный локальный STT) ===");
    combinedParts.push(applyGlossaryToTranscript(input.recordingTranscript, input.cfg.glossary));
  }

  const combinedText = combinedParts.join("\n\n").trim();

  if (!combinedText) {
    const dur = input.recordingMeta?.durationSec
      ? `${input.recordingMeta.durationSec} сек.`
      : "н/д";
    return {
      markdown: [
        `### Постобработка записи встречи «${input.meetingTitle}» (${input.cfg.agentName})`,
        `- Запись получена (${input.recordingMeta?.mode ?? "audio"}, длительность: ${dur}).`,
        `- Речевой транскрипт пуст: не накопились клиентские реплики и не настроен серверный локальный STT (\`whisper.cpp\` / локальный Whisper API).`,
        `- Настройте путь к модели \`whisper.cpp\` или URL локального Whisper-сервера в Админ-панели → «ИИ-агент Плюшкин».`,
      ].join("\n"),
      insights: null,
    };
  }

  const glossaryBlock = formatGlossaryForPrompt(input.cfg.glossary);
  const completion = await runLlmCompletion({
    config: input.cfg,
    jsonMode: true,
    maxTokens: 2000,
    timeoutMs: 45_000,
    usageContext: {
      operation: "post_process",
      callSessionId: input.meetingId,
    },
    messages: [
      {
        role: "system",
        content: [
          `Ты — корпоративный ИИ-ассистент ${input.cfg.agentName}.`,
          "Сформируй структурированное итоговое саммари встречи на русском языке строго в JSON без markdown-обёртки:",
          '{"summary":"Краткое резюме (2-4 предложения) и ключевые темы","decisions":["принятое решение"],"actionItems":[{"text":"формулировка задачи","assigneeName":"Имя или null","dueDate":"срок или null"}],"openQuestions":["открытый вопрос"]}',
          "Опирайся строго на факты из транскрипта, не выдумывай договорённостей.",
          glossaryBlock,
          input.cfg.systemPromptExtra || "",
        ]
          .filter(Boolean)
          .join("\n"),
      },
      {
        role: "user",
        content: `Сформируй структурированное итоговое саммари встречи «${input.meetingTitle}».\n\n${combinedText.slice(0, 24_000)}`,
      },
    ],
  });

  const metaFooter = input.recordingMeta
    ? `\n\n_Режим постобработки: запись ${input.recordingMeta.mode}, STT: ${input.recordingMeta.sttEngine}, клиентских реплик: ${input.clientSegments.length}, LLM: ${completion.providerUsed}/${completion.modelUsed}._`
    : `\n\n_Саммари по ${input.clientSegments.length} репликам участников (LLM: ${completion.providerUsed}/${completion.modelUsed})._`;

  let parsedInsights: UpsertMeetingInsightsInput | null = null;
  try {
    const cleaned = completion.content.replace(/^```json\s*|\s*```$/gi, "").trim();
    parsedInsights = normalizeStructuredInsights(JSON.parse(cleaned));
  } catch {
    parsedInsights = null;
  }

  if (parsedInsights) {
    const md = formatInsightsAsMarkdown(input.meetingTitle, parsedInsights, input.cfg.agentName);
    return {
      markdown: `${md}${metaFooter}`,
      insights: parsedInsights,
    };
  }

  return {
    markdown: `${completion.content}${metaFooter}`,
    insights: {
      summary: completion.content.trim().slice(0, 15_000),
      decisions: [],
      actionItems: [],
      openQuestions: [],
    },
  };
}

export async function generateMeetingSummaryFromText(input: {
  cfg: AiAgentRuntimeConfigDTO;
  meetingTitle: string;
  clientSegments: TranscriptUtteranceDTO[];
  recordingTranscript: string | null;
  recordingMeta?: { mode: string; durationSec: number | null; sttEngine: string };
}): Promise<string> {
  const result = await generateMeetingSummaryAndInsights(input);
  return result.markdown;
}

export async function processRecordingReadyWebhook(
  payload: AgentRecordingReadyWebhook,
  knownSessionId?: string | null,
): Promise<void> {
  const cfg = await getPlushkinConfig(true);
  const existing = await fetchExistingMeetingTranscript(payload.meetingId);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "plushkin-rec-"));
  let recordingTranscript: string | null = null;
  let sttEngine = "client_only";

  try {
    const ext = payload.s3Key.endsWith(".ogg")
      ? "ogg"
      : payload.mode === "audio_only" || payload.s3Key.endsWith(".mp3")
        ? "mp3"
        : "mp4";
    const mediaPath = path.join(tmpDir, `recording.${ext}`);

    const dlRes = await fetch(payload.downloadUrl, { signal: AbortSignal.timeout(120_000) });
    if (dlRes.ok && dlRes.body) {
      await pipeline(
        Readable.fromWeb(dlRes.body as unknown as import("node:stream/web").ReadableStream),
        createWriteStream(mediaPath),
      );
      const sttResult = await transcribeMediaFile(cfg, mediaPath, tmpDir);
      recordingTranscript = sttResult.text;
      sttEngine = sttResult.engineUsed;
    }
  } catch (err) {
    console.warn("[plushkin:postprocess] Recording download/STT error:", err);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  const { markdown, insights } = await generateMeetingSummaryAndInsights({
    cfg,
    meetingId: payload.meetingId,
    meetingTitle: existing.title,
    clientSegments: existing.segments,
    recordingTranscript,
    recordingMeta: {
      mode: payload.mode,
      durationSec: payload.durationSec,
      sttEngine,
    },
  });

  await postSummaryToMeeting({
    meetingId: payload.meetingId,
    content: markdown,
    transcriptText: recordingTranscript ?? undefined,
    source: "recording_postprocess",
  });

  if (knownSessionId && insights) {
    await pushInsightsBySessionId(knownSessionId, insights);
  }
}

export async function processCallEndedSummaryIfApplicable(input: {
  meetingId: string;
  meetingTitle: string;
  recordingCount: number;
  wasActiveMode: boolean;
  knownSessionId?: string | null;
}): Promise<boolean> {
  const cfg = await getPlushkinConfig();

  // Если была включена запись — дождёмся recording.ready, чтобы сделать полную постобработку записи!
  if (input.recordingCount > 0) {
    return false;
  }

  // В режиме постобработки, если запись не включалась и включён флаг postProcessOnlyIfRecorded — не генерируем лишнее саммари.
  if (!input.wasActiveMode && cfg.postProcessOnlyIfRecorded) {
    return false;
  }

  const existing = await fetchExistingMeetingTranscript(input.meetingId);
  if (existing.segments.length === 0) {
    return false;
  }

  const { markdown, insights } = await generateMeetingSummaryAndInsights({
    cfg,
    meetingId: input.meetingId,
    meetingTitle: input.meetingTitle || existing.title,
    clientSegments: existing.segments,
    recordingTranscript: null,
  });

  await postSummaryToMeeting({
    meetingId: input.meetingId,
    content: markdown,
    source: "transcript_summary",
  });

  if (input.knownSessionId && insights) {
    await pushInsightsBySessionId(input.knownSessionId, insights);
  }
  return true;
}
