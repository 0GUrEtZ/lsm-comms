import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import { applyGlossaryToTranscript, type AiAgentRuntimeConfigDTO } from "@lsm/shared";
import { getAgentSecret } from "../config-client.js";
import { reportSttUsage, type AiUsageContext } from "../usage-tracker.js";

const execFileAsync = promisify(execFile);

function estimateAudioDurationMs(audioBuf: Buffer, mimeType: string): number {
  if (audioBuf.length >= 44 && audioBuf.toString("ascii", 0, 4) === "RIFF") {
    const byteRate = audioBuf.readUInt32LE(28);
    if (byteRate > 0) {
      const dataBytes = Math.max(0, audioBuf.length - 44);
      return Math.max(200, Math.round((dataBytes / byteRate) * 1000));
    }
  }
  // Rough estimate for compressed audio (~8 KB/s for opus/webm/mp3 speech)
  const lower = mimeType.toLowerCase();
  const bytesPerSec = lower.includes("wav") ? 32_000 : 8_000;
  return Math.max(200, Math.round((audioBuf.length / bytesPerSec) * 1000));
}

export interface ServerSttResult {
  text: string | null;
  engineUsed: string;
  modelUsed: string;
  latencyMs: number;
  confidence: number | null;
  error?: string;
}

interface SttWorkerResponse {
  id?: string;
  ok?: boolean;
  engine?: string;
  model?: string;
  text?: string;
  threads?: number;
  latencyMs?: number;
  error?: string;
}

const MAX_CONCURRENCY = Math.max(
  1,
  Math.min(6, Number(process.env.PLUSHKIN_STT_MAX_CONCURRENCY ?? 2)),
);

const HALLUCINATION_PATTERNS = [
  /^\s*\[.*?\]\s*$/,
  /^\s*\(.*?\)\s*$/,
  /субтитры\s+(сделал|создавал|подготовил)/i,
  /редактор\s+субтитров/i,
  /продолжение\s+следует/i,
  /подписывайтесь\s+на\s+канал/i,
  /спасибо\s+за\s+просмотр/i,
  /^(угу|ага|мм+|эм+|хм+)[\s.!?,]*$/i,
];

/**
 * Cleans common Whisper/ASR silence hallucinations and technical bracket noise.
 */
export function cleanServerSttText(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/\[.*?\]|\(.*?\)/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (cleaned.length < 2) return null;
  if (/^[\p{P}\p{S}\s]+$/u.test(cleaned)) return null;

  for (const pattern of HALLUCINATION_PATTERNS) {
    if (pattern.test(cleaned)) return null;
  }

  return cleaned;
}

function cleanAndApplyGlossary(
  raw: string | null | undefined,
  cfg: AiAgentRuntimeConfigDTO,
): string | null {
  const cleaned = cleanServerSttText(raw);
  if (!cleaned) return null;
  if (!cfg.glossary || cfg.glossary.length === 0) return cleaned;
  const withGlossary = applyGlossaryToTranscript(cleaned, cfg.glossary).trim();
  return withGlossary.length >= 2 ? withGlossary : cleaned;
}

function shouldProxySttToSupervisor(): boolean {
  return Boolean(process.env.PLUSHKIN_WORKER_ID) && process.env.PLUSHKIN_STT_PROXY_SUPERVISOR !== "false";
}

class ConcurrencyLimiter {
  private active = 0;
  private queue: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  public async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => {
        this.queue.push(resolve);
      });
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

const sttLimiter = new ConcurrencyLimiter(MAX_CONCURRENCY);

class PythonSttWorkerClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private readonly serialLimiter = new ConcurrencyLimiter(1);
  private pending = new Map<
    string,
    {
      resolve: (res: SttWorkerResponse) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private disabledUntil = 0;

  private resolveScriptPath(): string {
    return path.resolve(import.meta.dirname, "../../scripts/stt_worker.py");
  }

  private ensureStarted(): boolean {
    if (shouldProxySttToSupervisor()) return false;
    if (Date.now() < this.disabledUntil) return false;
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return true;
    }

    const pythonBin = process.env.PLUSHKIN_STT_PYTHON_BIN || process.env.PLUSHKIN_PYTHON_BIN || "python3";
    const scriptPath = this.resolveScriptPath();

    try {
      const child = spawn(pythonBin, [scriptPath], {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          PYTHONUNBUFFERED: "1",
        },
      });
      this.child = child;
      child.stdin.on("error", () => {});

      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      this.rl = rl;

      rl.on("line", (line) => {
        if (!line.trim()) return;
        try {
          const parsed = JSON.parse(line) as SttWorkerResponse;
          if (!parsed.id) return;
          const entry = this.pending.get(parsed.id);
          if (!entry) return;
          clearTimeout(entry.timer);
          this.pending.delete(parsed.id);
          entry.resolve(parsed);
        } catch {
          // Ignore malformed stdout lines
        }
      });

      child.stderr.on("data", (d) => {
        const msg = d.toString().trim();
        if (msg) {
          console.warn("[plushkin:stt-worker]", msg.slice(0, 300));
        }
      });

      const handleClose = (reason: string) => {
        if (this.child === child) {
          this.child = null;
          this.rl?.close();
          this.rl = null;
        }
        for (const [id, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          this.pending.delete(id);
          entry.reject(new Error(reason));
        }
      };

      child.on("error", (err) => {
        this.disabledUntil = Date.now() + 30_000;
        handleClose(err.message);
      });

      child.on("exit", (code) => {
        handleClose(`stt_worker exited with code ${code ?? "null"}`);
      });

      return true;
    } catch {
      this.disabledUntil = Date.now() + 30_000;
      return false;
    }
  }

  public request(payload: Record<string, unknown>, timeoutMs: number): Promise<SttWorkerResponse> {
    return this.serialLimiter.run(async () => {
      if (!this.ensureStarted() || !this.child?.stdin.writable) {
        throw new Error("Python STT worker unavailable");
      }

      const id = randomBytes(6).toString("hex");
      return await new Promise<SttWorkerResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          console.warn(
            `[plushkin:stt-worker] action=${String(payload.action ?? "unknown")} timed out after ${timeoutMs}ms — restarting worker`,
          );
          try {
            this.child?.kill("SIGKILL");
          } catch {
            // ignore kill errors
          }
          reject(new Error(`Python STT worker timeout (${timeoutMs}ms)`));
        }, timeoutMs);
        timer.unref?.();

        this.pending.set(id, { resolve, reject, timer });
        try {
          this.child!.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
        } catch (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err instanceof Error ? err : new Error("Failed to write to STT worker"));
        }
      });
    });
  }
}

const gigaAmWorker = new PythonSttWorkerClient();
let warmupInFlight: Promise<void> | null = null;

/**
 * Non-blocking background pre-warm for local GigaAM ONNX STT worker so the very first
 * spoken utterance in a meeting transcribes in ~150-300ms instead of paying model load time.
 */
export function warmupServerStt(cfg: AiAgentRuntimeConfigDTO): Promise<void> {
  if (shouldProxySttToSupervisor()) {
    return Promise.resolve();
  }
  if (
    cfg.serverSttEngine === "none" ||
    cfg.serverSttEngine === "whisper_cpp" ||
    cfg.serverSttEngine === "openai_compatible" ||
    (cfg.serverSttEngine === "auto" && Boolean(cfg.serverSttUrl))
  ) {
    return Promise.resolve();
  }
  if (warmupInFlight) return warmupInFlight;

  warmupInFlight = gigaAmWorker
    .request(
      {
        action: "health",
        model: cfg.serverSttModel || "gigaam-v3-e2e-ctc",
      },
      60_000,
    )
    .then((res) => {
      if (res.ok) {
        console.info(
          `[plushkin:stt-warmup] GigaAM ONNX (${res.model || "gigaam-v3-e2e-ctc"}) ready in ${res.latencyMs ?? 0}ms`,
        );
      }
    })
    .catch((err) => {
      console.warn(
        `[plushkin:stt-warmup] skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    })
    .finally(() => {
      warmupInFlight = null;
    });

  return warmupInFlight;
}

function extensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("webm")) return "webm";
  if (lower.includes("ogg") || lower.includes("opus")) return "ogg";
  if (lower.includes("mp4") || lower.includes("m4a") || lower.includes("aac")) return "m4a";
  if (lower.includes("mpeg") || lower.includes("mp3")) return "mp3";
  return "wav";
}

function buildSilentWavBase64(durationSec = 0.5): string {
  const sampleRate = 16_000;
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);

  return buf.toString("base64");
}

async function transcribeWithOpenAiApiBuffer(
  cfg: AiAgentRuntimeConfigDTO,
  audioBuf: Buffer,
  mimeType: string,
  language: string,
  timeoutMs: number,
): Promise<{ text: string | null; modelUsed: string; error?: string }> {
  if (!cfg.serverSttUrl) {
    return { text: null, modelUsed: cfg.serverSttModel || "whisper-1", error: "serverSttUrl is empty" };
  }

  const ext = extensionForMime(mimeType);
  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array(audioBuf)], { type: mimeType || "audio/wav" }),
    `utterance.${ext}`,
  );
  const model = cfg.serverSttModel || "whisper-1";
  form.append("model", model);
  if (language) {
    form.append("language", language.slice(0, 2).toLowerCase());
  }

  const headers: Record<string, string> = {};
  if (cfg.serverSttApiKey) {
    headers.authorization = `Bearer ${cfg.serverSttApiKey}`;
  }

  const base = cfg.serverSttUrl.replace(/\/+$/, "");
  const url = base.endsWith("/audio/transcriptions") ? base : `${base}/audio/transcriptions`;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      return {
        text: null,
        modelUsed: model,
        error: `HTTP ${res.status}: ${errBody.slice(0, 180)}`,
      };
    }

    const contentType = res.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      const data = (await res.json()) as { text?: string };
      return { text: cleanAndApplyGlossary(data.text, cfg), modelUsed: model };
    }
    const plain = await res.text();
    return { text: cleanAndApplyGlossary(plain, cfg), modelUsed: model };
  } catch (err) {
    return {
      text: null,
      modelUsed: model,
      error: err instanceof Error ? err.message : "OpenAI-compatible STT request failed",
    };
  }
}

async function transcribeWithWhisperCppFile(
  cfg: AiAgentRuntimeConfigDTO,
  wavPath: string,
  language: string,
  timeoutMs: number,
): Promise<{ text: string | null; error?: string }> {
  if (!cfg.whisperCppModelPath) {
    return { text: null, error: "whisperCppModelPath is empty" };
  }
  try {
    await fs.access(cfg.whisperCppModelPath);
  } catch {
    return { text: null, error: `whisper.cpp model not found: ${cfg.whisperCppModelPath}` };
  }

  const outBase = `${wavPath}.out`;
  try {
    await execFileAsync(
      cfg.whisperCppBinPath || "whisper-cli",
      [
        "-m",
        cfg.whisperCppModelPath,
        "-f",
        wavPath,
        "-l",
        language.slice(0, 2).toLowerCase() || "ru",
        "-otxt",
        "-of",
        outBase,
      ],
      { timeout: timeoutMs },
    );
    const txt = await fs.readFile(`${outBase}.txt`, "utf8");
    return { text: cleanAndApplyGlossary(txt, cfg) };
  } catch (err) {
    return {
      text: null,
      error: err instanceof Error ? err.message : "whisper.cpp execution failed",
    };
  }
}

async function transcribeWithWhisperCppBuffer(
  cfg: AiAgentRuntimeConfigDTO,
  audioBuf: Buffer,
  mimeType: string,
  language: string,
): Promise<{ text: string | null; error?: string }> {
  if (!cfg.whisperCppModelPath) {
    return { text: null, error: "whisperCppModelPath is empty" };
  }
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "plushkin-stt-"));
  try {
    const ext = extensionForMime(mimeType);
    const inPath = path.join(tmpDir, `in.${ext}`);
    const wavPath = path.join(tmpDir, "audio16k.wav");
    await fs.writeFile(inPath, audioBuf);

    let targetPath = inPath;
    if (ext !== "wav") {
      try {
        await execFileAsync(
          "ffmpeg",
          ["-y", "-i", inPath, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavPath],
          { timeout: 25_000 },
        );
        targetPath = wavPath;
      } catch {
        targetPath = inPath;
      }
    }

    return await transcribeWithWhisperCppFile(cfg, targetPath, language, 45_000);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function transcribeChunkViaSupervisorProxy(
  cfg: AiAgentRuntimeConfigDTO,
  input: { audioBase64: string; mimeType: string; language: string },
  startedAt: number,
): Promise<{
  ok: boolean;
  text: string | null;
  modelUsed: string;
  latencyMs: number;
  error?: string;
}> {
  const port = Number(process.env.PLUSHKIN_PORT ?? 4150);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/stt/transcribe`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-lsm-agent-secret": getAgentSecret(),
      },
      body: JSON.stringify({
        audioBase64: input.audioBase64,
        mimeType: input.mimeType,
        language: input.language,
        engine: "gigaam_onnx",
        model: cfg.serverSttModel || "gigaam-v3-e2e-ctc",
        internalProxy: true,
      }),
      signal: AbortSignal.timeout(60_000),
    });
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean;
      text?: string | null;
      model?: string;
      latencyMs?: number;
      error?: string;
    } | null;
    if (!res.ok || !data?.ok) {
      return {
        ok: false,
        text: null,
        modelUsed: data?.model || cfg.serverSttModel || "gigaam-v3-e2e-ctc",
        latencyMs: data?.latencyMs ?? Date.now() - startedAt,
        error: data?.error || `Supervisor HTTP ${res.status}`,
      };
    }
    return {
      ok: true,
      text: cleanAndApplyGlossary(data.text, cfg),
      modelUsed: data.model || cfg.serverSttModel || "gigaam-v3-e2e-ctc",
      latencyMs: data.latencyMs ?? Date.now() - startedAt,
    };
  } catch (err) {
    return {
      ok: false,
      text: null,
      modelUsed: cfg.serverSttModel || "gigaam-v3-e2e-ctc",
      latencyMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : "STT supervisor proxy failed",
    };
  }
}

async function transcribeFileViaSupervisorProxy(
  cfg: AiAgentRuntimeConfigDTO,
  filePath: string,
  language = "ru",
): Promise<{ ok: boolean; text: string | null; error?: string }> {
  const port = Number(process.env.PLUSHKIN_PORT ?? 4150);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/stt/transcribe`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-lsm-agent-secret": getAgentSecret(),
      },
      body: JSON.stringify({
        filePath,
        language,
        engine: "gigaam_onnx",
        model: cfg.serverSttModel || "gigaam-v3-e2e-ctc",
        internalProxy: true,
      }),
      signal: AbortSignal.timeout(240_000),
    });
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean;
      text?: string | null;
      error?: string;
    } | null;
    if (!res.ok || !data?.ok) {
      return {
        ok: false,
        text: null,
        error: data?.error || `Supervisor HTTP ${res.status}`,
      };
    }
    return {
      ok: true,
      text: cleanAndApplyGlossary(data.text, cfg),
    };
  } catch (err) {
    return {
      ok: false,
      text: null,
      error: err instanceof Error ? err.message : "STT file supervisor proxy failed",
    };
  }
}

/**
 * Transcribes a prepared 16kHz audio file on the Pool Supervisor's single GigaAM worker.
 */
export async function transcribePreparedFileWithGigaAm(
  cfg: AiAgentRuntimeConfigDTO,
  filePath: string,
): Promise<ServerSttResult> {
  const startedAt = Date.now();
  const modelRequested = cfg.serverSttModel || "gigaam-v3-e2e-ctc";
  try {
    const res = await gigaAmWorker.request(
      {
        action: "transcribe_file",
        filePath,
        model: modelRequested,
      },
      240_000,
    );
    if (res.ok) {
      const cleaned = cleanAndApplyGlossary(res.text, cfg);
      return {
        text: cleaned,
        engineUsed: "gigaam_onnx",
        modelUsed: res.model || modelRequested,
        latencyMs: res.latencyMs ?? Date.now() - startedAt,
        confidence: cleaned ? 0.95 : null,
      };
    }
    return {
      text: null,
      engineUsed: "gigaam_onnx",
      modelUsed: modelRequested,
      latencyMs: res.latencyMs ?? Date.now() - startedAt,
      confidence: null,
      error: res.error || "worker failed",
    };
  } catch (err) {
    return {
      text: null,
      engineUsed: "gigaam_onnx",
      modelUsed: modelRequested,
      latencyMs: Date.now() - startedAt,
      confidence: null,
      error: err instanceof Error ? err.message : "unavailable",
    };
  }
}

/**
 * Transcribes a short real-time audio chunk sent from a client VAD controller (Web, Desktop, Mobile).
 */
export async function transcribeAudioChunk(
  cfg: AiAgentRuntimeConfigDTO,
  input: {
    audioBase64: string;
    mimeType?: string;
    language?: string;
    skipUsageTracking?: boolean;
    usageContext?: AiUsageContext;
  },
): Promise<ServerSttResult> {
  const audioBuf = Buffer.from(input.audioBase64, "base64");
  const mimeType = input.mimeType || "audio/wav";
  const result = await transcribeAudioChunkInner(cfg, input);
  if (!input.skipUsageTracking && result.engineUsed !== "disabled") {
    reportSttUsage({
      engine: result.engineUsed,
      model: result.modelUsed || cfg.serverSttModel || result.engineUsed,
      baseUrl: result.engineUsed === "openai_compatible" ? cfg.serverSttUrl : null,
      status: result.error ? "error" : "ok",
      audioDurationMs: estimateAudioDurationMs(audioBuf, mimeType),
      latencyMs: result.latencyMs,
      operation: "stt_realtime",
      errorMessage: result.error ?? null,
      context: input.usageContext,
    });
  }
  return result;
}

async function transcribeAudioChunkInner(
  cfg: AiAgentRuntimeConfigDTO,
  input: {
    audioBase64: string;
    mimeType?: string;
    language?: string;
  },
): Promise<ServerSttResult> {
  const startedAt = Date.now();
  const mimeType = input.mimeType || "audio/wav";
  const language = input.language || "ru";

  if (cfg.serverSttEngine === "none") {
    return {
      text: null,
      engineUsed: "disabled",
      modelUsed: "",
      latencyMs: Date.now() - startedAt,
      confidence: null,
      error: "Серверный STT отключён в настройках администратора",
    };
  }

  return sttLimiter.run(async () => {
    const audioBuf = Buffer.from(input.audioBase64, "base64");
    const errors: string[] = [];

    // 1. OpenAI-compatible STT API (faster-whisper-server, speaches, GPU node, Groq, OpenAI)
    if (
      cfg.serverSttEngine === "openai_compatible" ||
      (cfg.serverSttEngine === "auto" && Boolean(cfg.serverSttUrl))
    ) {
      const apiRes = await transcribeWithOpenAiApiBuffer(cfg, audioBuf, mimeType, language, 25_000);
      if (!apiRes.error) {
        return {
          text: apiRes.text,
          engineUsed: "openai_compatible",
          modelUsed: apiRes.modelUsed,
          latencyMs: Date.now() - startedAt,
          confidence: apiRes.text ? 0.94 : null,
        };
      }
      errors.push(`openai_compatible: ${apiRes.error}`);
      if (cfg.serverSttEngine === "openai_compatible") {
        return {
          text: null,
          engineUsed: "openai_compatible",
          modelUsed: apiRes.modelUsed,
          latencyMs: Date.now() - startedAt,
          confidence: null,
          error: apiRes.error,
        };
      }
    }

    // 2. Local self-hosted GigaAM v3/v2 ONNX int8 via persistent Python worker (fast on CPU)
    // Forked workers MUST proxy to the Pool Supervisor so at most ONE ~500 MiB stt_worker.py runs.
    if (cfg.serverSttEngine === "gigaam_onnx" || cfg.serverSttEngine === "auto") {
      if (shouldProxySttToSupervisor()) {
        const proxied = await transcribeChunkViaSupervisorProxy(
          cfg,
          { audioBase64: input.audioBase64, mimeType, language },
          startedAt,
        );
        if (proxied.ok) {
          return {
            text: proxied.text,
            engineUsed: "gigaam_onnx",
            modelUsed: proxied.modelUsed,
            latencyMs: proxied.latencyMs,
            confidence: proxied.text ? 0.95 : null,
          };
        }
        errors.push(`gigaam_onnx_proxy: ${proxied.error || "failed"}`);
      } else {
        try {
          const res = await gigaAmWorker.request(
            {
              action: "transcribe",
              audioBase64: input.audioBase64,
              mimeType,
              model: cfg.serverSttModel || "gigaam-v3-e2e-ctc",
            },
            60_000,
          );
          if (res.ok) {
            const cleaned = cleanAndApplyGlossary(res.text, cfg);
            return {
              text: cleaned,
              engineUsed: "gigaam_onnx",
              modelUsed: res.model || cfg.serverSttModel || "gigaam-v3-e2e-ctc",
              latencyMs: res.latencyMs ?? Date.now() - startedAt,
              confidence: cleaned ? 0.95 : null,
            };
          }
          errors.push(`gigaam_onnx: ${res.error || "worker failed"}`);
        } catch (err) {
          errors.push(`gigaam_onnx: ${err instanceof Error ? err.message : "unavailable"}`);
        }
      }
      if (cfg.serverSttEngine === "gigaam_onnx") {
        return {
          text: null,
          engineUsed: "gigaam_onnx",
          modelUsed: cfg.serverSttModel || "gigaam-v3-e2e-ctc",
          latencyMs: Date.now() - startedAt,
          confidence: null,
          error: errors.join("; "),
        };
      }
    }

    // 3. Local whisper.cpp CLI
    if (cfg.serverSttEngine === "whisper_cpp" || cfg.serverSttEngine === "auto") {
      const cppRes = await transcribeWithWhisperCppBuffer(cfg, audioBuf, mimeType, language);
      if (!cppRes.error) {
        return {
          text: cppRes.text,
          engineUsed: "whisper_cpp",
          modelUsed: path.basename(cfg.whisperCppModelPath || "whisper.cpp"),
          latencyMs: Date.now() - startedAt,
          confidence: cppRes.text ? 0.92 : null,
        };
      }
      errors.push(`whisper_cpp: ${cppRes.error}`);
    }

    return {
      text: null,
      engineUsed: "none_configured",
      modelUsed: "",
      latencyMs: Date.now() - startedAt,
      confidence: null,
      error: errors.join("; ") || "Серверный STT не настроен",
    };
  });
}

/**
 * Transcribes a full meeting recording media file (used during post-processing).
 */
export async function transcribeMediaFile(
  cfg: AiAgentRuntimeConfigDTO,
  mediaPath: string,
  tmpDir: string,
): Promise<{ text: string | null; engineUsed: string }> {
  if (cfg.serverSttEngine === "none") {
    return { text: null, engineUsed: "disabled" };
  }

  // Convert media to 16kHz mono WAV if ffmpeg is available
  const wavPath = path.join(tmpDir, "audio16k.wav");
  let preparedAudioPath = mediaPath;
  try {
    await execFileAsync(
      "ffmpeg",
      ["-y", "-i", mediaPath, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavPath],
      { timeout: 120_000 },
    );
    preparedAudioPath = wavPath;
  } catch {
    // Pass original file if ffmpeg is unavailable on minimal dev host
  }

  if (
    cfg.serverSttEngine === "openai_compatible" ||
    (cfg.serverSttEngine === "auto" && Boolean(cfg.serverSttUrl))
  ) {
    try {
      const audioBuf = await fs.readFile(preparedAudioPath);
      const ext = path.extname(preparedAudioPath).replace(".", "") || "wav";
      const mime =
        ext === "mp3"
          ? "audio/mpeg"
          : ext === "mp4"
            ? "video/mp4"
            : ext === "ogg"
              ? "audio/ogg"
              : "audio/wav";
      const res = await transcribeWithOpenAiApiBuffer(cfg, audioBuf, mime, "ru", 180_000);
      if (!res.error && res.text) {
        return { text: res.text, engineUsed: "openai_compatible" };
      }
    } catch {
      // Fall through to next engine in auto mode
    }
    if (cfg.serverSttEngine === "openai_compatible") {
      return { text: null, engineUsed: "openai_compatible" };
    }
  }

  if (cfg.serverSttEngine === "gigaam_onnx" || cfg.serverSttEngine === "auto") {
    if (shouldProxySttToSupervisor()) {
      const proxied = await transcribeFileViaSupervisorProxy(cfg, preparedAudioPath, "ru");
      if (proxied.ok && proxied.text) {
        return { text: proxied.text, engineUsed: "gigaam_onnx" };
      }
    } else {
      try {
        const res = await gigaAmWorker.request(
          {
            action: "transcribe_file",
            filePath: preparedAudioPath,
            model: cfg.serverSttModel || "gigaam-v3-e2e-ctc",
          },
          240_000,
        );
        if (res.ok && res.text) {
          return { text: cleanAndApplyGlossary(res.text, cfg), engineUsed: "gigaam_onnx" };
        }
      } catch {
        // Fall through
      }
    }
    if (cfg.serverSttEngine === "gigaam_onnx") {
      return { text: null, engineUsed: "gigaam_onnx" };
    }
  }

  if (cfg.serverSttEngine === "whisper_cpp" || cfg.serverSttEngine === "auto") {
    const cpp = await transcribeWithWhisperCppFile(cfg, preparedAudioPath, "ru", 180_000);
    if (cpp.text) {
      return { text: cpp.text, engineUsed: "whisper.cpp" };
    }
  }

  return { text: null, engineUsed: "none_configured" };
}

/**
 * Health check / admin test endpoint for server STT.
 */
export async function testServerStt(cfg: AiAgentRuntimeConfigDTO): Promise<{
  ok: boolean;
  engine: string;
  model: string;
  latencyMs: number;
  detail: string;
  error?: string;
}> {
  const startedAt = Date.now();
  if (cfg.serverSttEngine === "none") {
    return {
      ok: false,
      engine: "none",
      model: "",
      latencyMs: 0,
      detail: "Серверный STT отключён",
      error: "Выберите движок серверного STT (GigaAM ONNX, OpenAI-compatible API или whisper.cpp)",
    };
  }

  const probeWavB64 = buildSilentWavBase64(0.5);
  const errors: string[] = [];

  if (
    cfg.serverSttEngine === "openai_compatible" ||
    (cfg.serverSttEngine === "auto" && Boolean(cfg.serverSttUrl))
  ) {
    const res = await transcribeWithOpenAiApiBuffer(
      cfg,
      Buffer.from(probeWavB64, "base64"),
      "audio/wav",
      "ru",
      20_000,
    );
    if (!res.error) {
      return {
        ok: true,
        engine: "openai_compatible",
        model: res.modelUsed,
        latencyMs: Date.now() - startedAt,
        detail: `Подключение к OpenAI-compatible STT (${cfg.serverSttUrl}) успешно`,
      };
    }
    errors.push(`OpenAI STT API: ${res.error}`);
    if (cfg.serverSttEngine === "openai_compatible") {
      return {
        ok: false,
        engine: "openai_compatible",
        model: res.modelUsed,
        latencyMs: Date.now() - startedAt,
        detail: "Ошибка подключения к OpenAI-compatible STT API",
        error: res.error,
      };
    }
  }

  if (cfg.serverSttEngine === "gigaam_onnx" || cfg.serverSttEngine === "auto") {
    try {
      const res = await gigaAmWorker.request(
        {
          action: "health",
          model: cfg.serverSttModel || "gigaam-v3-e2e-ctc",
        },
        90_000,
      );
      if (res.ok) {
        return {
          ok: true,
          engine: "gigaam_onnx",
          model: res.model || cfg.serverSttModel || "gigaam-v3-e2e-ctc",
          latencyMs: res.latencyMs ?? Date.now() - startedAt,
          detail: `Локальный GigaAM ONNX готов (${res.threads ?? 2} CPU потока, int8)`,
        };
      }
      errors.push(`GigaAM ONNX: ${res.error || "worker error"}`);
    } catch (err) {
      errors.push(`GigaAM ONNX: ${err instanceof Error ? err.message : "недоступен"}`);
    }
    if (cfg.serverSttEngine === "gigaam_onnx") {
      return {
        ok: false,
        engine: "gigaam_onnx",
        model: cfg.serverSttModel || "gigaam-v3-e2e-ctc",
        latencyMs: Date.now() - startedAt,
        detail: "Локальный GigaAM ONNX недоступен (проверьте установку onnx-asr в venv)",
        error: errors.join("; "),
      };
    }
  }

  if (cfg.serverSttEngine === "whisper_cpp" || cfg.serverSttEngine === "auto") {
    const cpp = await transcribeWithWhisperCppBuffer(
      cfg,
      Buffer.from(probeWavB64, "base64"),
      "audio/wav",
      "ru",
    );
    if (!cpp.error) {
      return {
        ok: true,
        engine: "whisper_cpp",
        model: path.basename(cfg.whisperCppModelPath || "whisper.cpp"),
        latencyMs: Date.now() - startedAt,
        detail: `Локальный whisper.cpp CLI готов (${path.basename(cfg.whisperCppModelPath)})`,
      };
    }
    errors.push(`whisper.cpp: ${cpp.error}`);
  }

  return {
    ok: false,
    engine: cfg.serverSttEngine,
    model: cfg.serverSttModel || "",
    latencyMs: Date.now() - startedAt,
    detail: "Ни один серверный движок STT не доступен",
    error: errors.join("; "),
  };
}
