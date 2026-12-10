import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type {
  AgentRecordingReadyWebhook,
  AiAgentRuntimeConfigDTO,
  TranscriptUtteranceDTO,
} from "@lsm/shared";
import { getAgentSecret, getApiBaseUrl, getPlushkinConfig } from "../config-client.js";
import { runLlmCompletion } from "../llm/router.js";
import { transcribeMediaFile } from "./transcriber.js";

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

export async function generateMeetingSummaryFromText(input: {
  cfg: AiAgentRuntimeConfigDTO;
  meetingTitle: string;
  clientSegments: TranscriptUtteranceDTO[];
  recordingTranscript: string | null;
  recordingMeta?: { mode: string; durationSec: number | null; sttEngine: string };
}): Promise<string> {
  const clientLines = input.clientSegments.map((s) => {
    const time = s.startedAt.slice(11, 19);
    return `[${time}] ${s.speakerName}: ${s.text}`;
  });

  const combinedParts: string[] = [];
  if (clientLines.length > 0) {
    combinedParts.push("=== Реплики участников (клиентская локальная транскрибация) ===");
    combinedParts.push(clientLines.join("\n"));
  }
  if (input.recordingTranscript) {
    combinedParts.push("=== Транскрипт записи встречи (серверный локальный STT) ===");
    combinedParts.push(input.recordingTranscript);
  }

  const combinedText = combinedParts.join("\n\n").trim();

  if (!combinedText) {
    const dur = input.recordingMeta?.durationSec
      ? `${input.recordingMeta.durationSec} сек.`
      : "н/д";
    return [
      `### Постобработка записи встречи «${input.meetingTitle}» (${input.cfg.agentName})`,
      `- Запись получена (${input.recordingMeta?.mode ?? "audio"}, длительность: ${dur}).`,
      `- Речевой транскрипт пуст: не накопились клиентские реплики и не настроен серверный локальный STT (\`whisper.cpp\` / локальный Whisper API).`,
      `- Настройте путь к модели \`whisper.cpp\` или URL локального Whisper-сервера в Админ-панели → «ИИ-агент Плюшкин».`,
    ].join("\n");
  }

  const completion = await runLlmCompletion({
    config: input.cfg,
    maxTokens: 1800,
    timeoutMs: 45_000,
    messages: [
      {
        role: "system",
        content: [
          `Ты — корпоративный ИИ-ассистент ${input.cfg.agentName}.`,
          "Сформируй чёткое, структурированное итоговое саммари встречи на русском языке в Markdown.",
          "Структура: 1) Краткое резюме (2-3 предложения), 2) Ключевые обсуждённые темы, 3) Принятые решения, 4) Задачи / Action Items (кто — что — срок, если упоминалось), 5) Открытые вопросы.",
          "Опирайся строго на факты из транскрипта, не выдумывай договорённостей.",
          input.cfg.systemPromptExtra || "",
        ]
          .filter(Boolean)
          .join("\n"),
      },
      {
        role: "user",
        content: `Сформируй итоговое саммари встречи «${input.meetingTitle}».\n\n${combinedText.slice(0, 24_000)}`,
      },
    ],
  });

  const metaFooter = input.recordingMeta
    ? `\n\n_Режим постобработки: запись ${input.recordingMeta.mode}, STT: ${input.recordingMeta.sttEngine}, клиентских реплик: ${input.clientSegments.length}, LLM: ${completion.providerUsed}/${completion.modelUsed}._`
    : `\n\n_Саммари по ${input.clientSegments.length} репликам участников (LLM: ${completion.providerUsed}/${completion.modelUsed})._`;

  return `${completion.content}${metaFooter}`;
}

export async function processRecordingReadyWebhook(
  payload: AgentRecordingReadyWebhook,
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

  const summary = await generateMeetingSummaryFromText({
    cfg,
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
    content: summary,
    transcriptText: recordingTranscript ?? undefined,
    source: "recording_postprocess",
  });
}

export async function processCallEndedSummaryIfApplicable(input: {
  meetingId: string;
  meetingTitle: string;
  recordingCount: number;
  wasActiveMode: boolean;
}): Promise<void> {
  const cfg = await getPlushkinConfig();

  // Если была включена запись — дождёмся recording.ready, чтобы сделать полную постобработку записи!
  if (input.recordingCount > 0) {
    return;
  }

  // В режиме постобработки, если запись не включалась и включён флаг postProcessOnlyIfRecorded — не генерируем лишнее саммари.
  if (!input.wasActiveMode && cfg.postProcessOnlyIfRecorded) {
    return;
  }

  const existing = await fetchExistingMeetingTranscript(input.meetingId);
  if (existing.segments.length === 0) {
    return;
  }

  const summary = await generateMeetingSummaryFromText({
    cfg,
    meetingTitle: input.meetingTitle || existing.title,
    clientSegments: existing.segments,
    recordingTranscript: null,
  });

  await postSummaryToMeeting({
    meetingId: input.meetingId,
    content: summary,
    source: "transcript_summary",
  });
}
