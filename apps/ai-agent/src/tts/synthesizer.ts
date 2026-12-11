import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import {
  inferTtsEngineFromVoice,
  sanitizeTextForSpeech,
  SILERO_V5_VOICES,
  TERATTS_V2_VOICES,
  ttsEngineSchema,
  type AiAgentRuntimeConfigDTO,
  type TtsEngine,
} from "@lsm/shared";
import { getAgentSecret } from "../config-client.js";
import { reportTtsUsage, type AiUsageContext } from "../usage-tracker.js";

const execFileAsync = promisify(execFile);

export interface SynthesizeSpeechOptions {
  preferredFormat?: "mp3" | "wav";
  skipUsageTracking?: boolean;
  usageContext?: AiUsageContext;
}

export interface SynthesizedSpeech {
  ttsEngine: TtsEngine;
  audioBase64: string | null;
  audioMimeType: string | null;
  spokenText: string;
  latencyMs: number;
  voiceUsed?: string;
}

interface WorkerResponse {
  id?: string;
  ok?: boolean;
  engine?: string;
  voice?: string;
  audioBase64?: string;
  audioMimeType?: string;
  error?: string;
}

class PythonTtsWorkerClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private pending = new Map<
    string,
    {
      resolve: (res: WorkerResponse) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private disabledUntil = 0;

  private resolveScriptPath(): string {
    return path.resolve(import.meta.dirname, "../../scripts/tts_worker.py");
  }

  private ensureStarted(): boolean {
    if (Date.now() < this.disabledUntil) return false;
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return true;
    }

    const pythonBin = process.env.PLUSHKIN_PYTHON_BIN || "python3";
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
          const parsed = JSON.parse(line) as WorkerResponse;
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
          console.warn("[plushkin:tts-worker]", msg.slice(0, 260));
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
        // Avoid rapid respawn loop if python binary is missing locally
        this.disabledUntil = Date.now() + 30_000;
        handleClose(err.message);
      });

      child.on("exit", (code, signal) => {
        const reason = `tts_worker exited with code=${code ?? "null"} signal=${signal ?? "none"}`;
        console.warn(`[plushkin:tts-worker] ${reason}`);
        handleClose(reason);
      });

      return true;
    } catch {
      this.disabledUntil = Date.now() + 30_000;
      return false;
    }
  }

  public async request(
    payload: {
      engine: "teratts_v2" | "silero_v5" | "edge_neural" | "piper";
      text: string;
      voice?: string;
      speed: number;
      modelPath?: string;
      timeoutSec?: number;
      preferredFormat?: "mp3" | "wav";
    },
    timeoutMs: number,
  ): Promise<{ audioBase64: string; audioMimeType: string; voiceUsed?: string } | null> {
    if (!this.ensureStarted() || !this.child) return null;
    const id = randomBytes(6).toString("hex");

    return new Promise<{ audioBase64: string; audioMimeType: string; voiceUsed?: string } | null>(
      (resolve) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          console.warn(
            `[plushkin:tts-worker] ${payload.engine} timed out after ${timeoutMs}ms — restarting worker to unblock fallback`,
          );
          if (payload.engine === "teratts_v2" || payload.engine === "silero_v5") {
            try {
              this.child?.kill("SIGKILL");
            } catch {
              // ignore kill errors
            }
          }
          resolve(null);
        }, timeoutMs);

        this.pending.set(id, {
          timer,
          resolve: (res) => {
            if (res.ok && res.audioBase64 && res.audioMimeType) {
              resolve({
                audioBase64: res.audioBase64,
                audioMimeType: res.audioMimeType,
                voiceUsed: res.voice,
              });
            } else {
              if (res.error) {
                console.warn(`[plushkin:tts-worker] ${payload.engine} error: ${res.error}`);
              }
              resolve(null);
            }
          },
          reject: () => {
            resolve(null);
          },
        });

        try {
          this.child!.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
        } catch {
          clearTimeout(timer);
          this.pending.delete(id);
          resolve(null);
        }
      },
    );
  }
}

const ttsWorker = new PythonTtsWorkerClient();
let edgeNeuralCooldownUntil = 0;

export function resolveTeraTtsVoice(configuredVoice?: string | null): string {
  const raw = (configuredVoice || "").trim().toLowerCase();
  if ((TERATTS_V2_VOICES as readonly string[]).includes(raw)) {
    return raw;
  }
  if (
    raw.includes("ru_f") ||
    raw.includes("irina") ||
    raw.includes("svetlana") ||
    raw.includes("xenia") ||
    raw.includes("baya") ||
    raw.includes("kseniya") ||
    raw.includes("female")
  ) {
    return "ru_f1";
  }
  return "ru_m5";
}

export function resolveSileroVoice(configuredVoice?: string | null): string {
  const raw = (configuredVoice || "").trim().toLowerCase();
  if ((SILERO_V5_VOICES as readonly string[]).includes(raw)) {
    return raw;
  }
  if (
    raw.includes("ru_f") ||
    raw.includes("irina") ||
    raw.includes("svetlana") ||
    raw.includes("female")
  ) {
    return "xenia";
  }
  return "eugene";
}

export function resolveEdgeVoice(configuredVoice?: string | null): string {
  const raw = (configuredVoice || "").trim();
  if (/^[a-z]{2}-[A-Z]{2}-.+Neural$/i.test(raw)) {
    return raw;
  }
  const lower = raw.toLowerCase();
  if (
    lower.includes("ru_f") ||
    lower.includes("irina") ||
    lower.includes("svetlana") ||
    lower.includes("xenia") ||
    lower.includes("baya") ||
    lower.includes("kseniya") ||
    lower.includes("female")
  ) {
    return "ru-RU-SvetlanaNeural";
  }
  return "ru-RU-DmitryNeural";
}

async function resolvePiperModelPath(cfg: AiAgentRuntimeConfigDTO): Promise<string | null> {
  const explicit = (cfg.piperModelPath || "").trim();
  if (explicit) {
    try {
      await fs.access(explicit);
      return explicit;
    } catch {
      // Fall through to models directory
    }
  }

  const modelsDir = (process.env.PLUSHKIN_PIPER_MODELS_DIR || "/opt/piper-models").trim();
  const voiceLower = (cfg.ttsVoice || "").toLowerCase();
  const preferFemale = voiceLower.includes("irina") || voiceLower.includes("svetlana");
  const candidates = preferFemale
    ? ["ru_RU-irina-medium.onnx", "ru_RU-dmitri-medium.onnx"]
    : ["ru_RU-dmitri-medium.onnx", "ru_RU-irina-medium.onnx"];

  if (voiceLower.startsWith("ru_ru-")) {
    candidates.unshift(`${cfg.ttsVoice.replace(/\.onnx$/i, "")}.onnx`);
  }

  for (const file of candidates) {
    const fullPath = path.join(modelsDir, file);
    try {
      await fs.access(fullPath);
      return fullPath;
    } catch {
      // Try next
    }
  }

  return null;
}

async function synthesizeWithEdgeNeural(
  cfg: AiAgentRuntimeConfigDTO,
  text: string,
  options?: { fastAutoMode?: boolean },
): Promise<{ audioBase64: string; audioMimeType: string; voiceUsed: string } | null> {
  const fastAuto = Boolean(options?.fastAutoMode);
  if (fastAuto && Date.now() < edgeNeuralCooldownUntil) {
    return null;
  }
  const voice = resolveEdgeVoice(cfg.ttsVoice);
  const timeoutSec = fastAuto ? 3.2 : 12.0;
  const timeoutMs = fastAuto ? 4_500 : 14_000;
  const res = await ttsWorker.request(
    {
      engine: "edge_neural",
      text,
      voice,
      speed: cfg.ttsSpeed || 1.0,
      timeoutSec,
    },
    timeoutMs,
  );
  if (!res) {
    if (fastAuto) {
      edgeNeuralCooldownUntil = Date.now() + 60_000;
    }
    return null;
  }
  edgeNeuralCooldownUntil = 0;
  return { ...res, voiceUsed: voice };
}

async function synthesizeWithPiper(
  cfg: AiAgentRuntimeConfigDTO,
  text: string,
): Promise<{ audioBase64: string; audioMimeType: string; voiceUsed: string } | null> {
  const modelPath = await resolvePiperModelPath(cfg);
  if (!modelPath) return null;

  // 1. Prefer warm Python Piper worker (zero cold model load)
  const warmRes = await ttsWorker.request(
    {
      engine: "piper",
      text,
      modelPath,
      speed: cfg.ttsSpeed || 1.0,
    },
    10_000,
  );
  if (warmRes) {
    return { ...warmRes, voiceUsed: path.basename(modelPath, ".onnx") };
  }

  // 2. Fallback to standalone piper CLI binary if present
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "plushkin-tts-"));
  const outWav = path.join(tmpDir, "reply.wav");
  try {
    const lengthScale = cfg.ttsSpeed > 0 ? String((1 / cfg.ttsSpeed).toFixed(2)) : "1.0";
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        cfg.piperBinPath || "piper",
        ["--model", modelPath, "--length_scale", lengthScale, "--output_file", outWav],
        { stdio: ["pipe", "ignore", "pipe"] },
      );
      let stderr = "";
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish(new Error("piper timed out"));
      }, 15_000);
      child.stderr.on("data", (d) => {
        stderr += d.toString();
      });
      child.stdin.on("error", () => {});
      child.on("error", (err) => finish(err));
      child.on("close", (code) => {
        if (code === 0) finish();
        else finish(new Error(`piper exited ${code}: ${stderr.slice(0, 180)}`));
      });
      child.stdin.write(text);
      child.stdin.end();
    });

    const wavBuf = await fs.readFile(outWav);
    if (wavBuf.length < 100 || wavBuf.length > 2_800_000) {
      return null;
    }
    return {
      audioBase64: wavBuf.toString("base64"),
      audioMimeType: "audio/wav",
      voiceUsed: path.basename(modelPath, ".onnx"),
    };
  } catch {
    return null;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function synthesizeWithOpenAiTts(
  cfg: AiAgentRuntimeConfigDTO,
  text: string,
  preferredFormat: "mp3" | "wav" = "mp3",
): Promise<{ audioBase64: string; audioMimeType: string; voiceUsed: string } | null> {
  if (!cfg.ttsApiUrl) return null;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cfg.ttsApiKey) headers.authorization = `Bearer ${cfg.ttsApiKey}`;

  const base = cfg.ttsApiUrl.replace(/\/+$/, "");
  const url = base.endsWith("/audio/speech") ? base : `${base}/audio/speech`;
  const voice = cfg.ttsVoice || "alloy";
  const model = cfg.ttsModel || "gpt-4o-mini-tts";
  const formats: Array<"mp3" | "wav"> = preferredFormat === "wav" ? ["wav", "mp3"] : ["mp3"];

  for (const responseFormat of formats) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model,
          voice,
          input: text,
          speed: cfg.ttsSpeed || 1.0,
          response_format: responseFormat,
        }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) continue;

      const arr = Buffer.from(await res.arrayBuffer());
      if (arr.length < 100 || arr.length > 2_800_000) continue;
      const defaultMime = responseFormat === "wav" ? "audio/wav" : "audio/mpeg";
      const contentType = res.headers.get("content-type") || defaultMime;
      return {
        audioBase64: arr.toString("base64"),
        audioMimeType: contentType.split(";")[0] || defaultMime,
        voiceUsed: voice,
      };
    } catch {
      // try next format or return null
    }
  }
  return null;
}

async function synthesizeWithSystemOs(
  text: string,
): Promise<{ audioBase64: string; audioMimeType: string; voiceUsed: string } | null> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "plushkin-os-tts-"));
  const outWav = path.join(tmpDir, "reply.wav");
  try {
    if (process.platform === "darwin") {
      const outAiff = path.join(tmpDir, "reply.aiff");
      await execFileAsync("say", ["-o", outAiff, text], { timeout: 12_000 });
      await execFileAsync(
        "afconvert",
        ["-f", "WAVE", "-d", "LEI16@22050", outAiff, outWav],
        { timeout: 12_000 },
      );
    } else if (process.platform === "linux") {
      await execFileAsync("espeak-ng", ["-v", "ru", "-w", outWav, text], { timeout: 12_000 });
    } else {
      return null;
    }

    const wavBuf = await fs.readFile(outWav);
    if (wavBuf.length < 100 || wavBuf.length > 2_800_000) return null;
    return {
      audioBase64: wavBuf.toString("base64"),
      audioMimeType: "audio/wav",
      voiceUsed: process.platform === "darwin" ? "macos-say" : "espeak-ng",
    };
  } catch {
    return null;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function synthesizeWithTeraTts(
  cfg: AiAgentRuntimeConfigDTO,
  text: string,
  preferredFormat: "mp3" | "wav" = "mp3",
): Promise<{ audioBase64: string; audioMimeType: string; voiceUsed: string } | null> {
  const voice = resolveTeraTtsVoice(cfg.ttsVoice);
  const res = await ttsWorker.request(
    {
      engine: "teratts_v2",
      text,
      voice,
      speed: cfg.ttsSpeed || 1.0,
      preferredFormat,
    },
    24_000,
  );
  if (!res) return null;
  return {
    audioBase64: res.audioBase64,
    audioMimeType: res.audioMimeType,
    voiceUsed: res.voiceUsed || voice,
  };
}

async function synthesizeWithSilero(
  cfg: AiAgentRuntimeConfigDTO,
  text: string,
  preferredFormat: "mp3" | "wav" = "mp3",
): Promise<{ audioBase64: string; audioMimeType: string; voiceUsed: string } | null> {
  const voice = resolveSileroVoice(cfg.ttsVoice);
  const res = await ttsWorker.request(
    {
      engine: "silero_v5",
      text,
      voice,
      speed: cfg.ttsSpeed || 1.0,
      preferredFormat,
    },
    16_000,
  );
  if (!res) return null;
  return {
    audioBase64: res.audioBase64,
    audioMimeType: res.audioMimeType,
    voiceUsed: res.voiceUsed || voice,
  };
}

async function synthesizeViaSupervisorProxy(
  cfg: AiAgentRuntimeConfigDTO,
  cleanText: string,
  startedAt: number,
  preferredFormat: "mp3" | "wav" = "mp3",
): Promise<SynthesizedSpeech | null> {
  const port = Number(process.env.PLUSHKIN_PORT ?? 4150);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/tts/preview`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-lsm-agent-secret": getAgentSecret(),
      },
      body: JSON.stringify({
        ttsEngine: cfg.ttsEngine,
        ttsVoice: cfg.ttsVoice,
        ttsSpeed: cfg.ttsSpeed,
        ttsApiUrl: cfg.ttsApiUrl,
        ttsModel: cfg.ttsModel,
        piperModelPath: cfg.piperModelPath,
        text: cleanText,
        preferredFormat,
        internalProxy: true,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      console.warn(`[plushkin:tts-proxy] supervisor returned HTTP ${res.status}`);
      return null;
    }
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean;
      ttsEngine?: string;
      voiceUsed?: string;
      voice?: string;
      audioBase64?: string | null;
      audioMimeType?: string | null;
      spokenText?: string;
      text?: string;
    } | null;
    if (!data?.ok) return null;
    const parsedEngine = ttsEngineSchema.safeParse(data.ttsEngine);
    return {
      ttsEngine: parsedEngine.success ? parsedEngine.data : "client_browser",
      audioBase64: data.audioBase64 ?? null,
      audioMimeType: data.audioMimeType ?? null,
      spokenText: data.spokenText ?? data.text ?? cleanText,
      latencyMs: Date.now() - startedAt,
      voiceUsed: data.voiceUsed ?? data.voice,
    };
  } catch (err) {
    console.warn(
      `[plushkin:tts-proxy] supervisor proxy failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

export async function synthesizeLocalSpeech(
  cfg: AiAgentRuntimeConfigDTO,
  rawText: string,
  options?: SynthesizeSpeechOptions,
): Promise<SynthesizedSpeech> {
  const result = await synthesizeLocalSpeechInner(cfg, rawText, options);
  if (!options?.skipUsageTracking && result.spokenText) {
    reportTtsUsage({
      engine: result.ttsEngine,
      model:
        result.ttsEngine === "openai_compatible"
          ? cfg.ttsModel || "gpt-4o-mini-tts"
          : result.voiceUsed || cfg.ttsVoice || result.ttsEngine,
      baseUrl: result.ttsEngine === "openai_compatible" ? cfg.ttsApiUrl : null,
      status: "ok",
      charactersCount: result.spokenText.length,
      latencyMs: result.latencyMs,
      context: options?.usageContext,
    });
  }
  return result;
}

async function synthesizeLocalSpeechInner(
  cfg: AiAgentRuntimeConfigDTO,
  rawText: string,
  options?: SynthesizeSpeechOptions,
): Promise<SynthesizedSpeech> {
  const startedAt = Date.now();
  const preferredFormat = options?.preferredFormat === "wav" ? "wav" : "mp3";
  const cleanText = sanitizeTextForSpeech(rawText, cfg.glossary);
  if (!cleanText || cfg.ttsEngine === "client_browser") {
    return {
      ttsEngine: "client_browser",
      audioBase64: null,
      audioMimeType: null,
      spokenText: cleanText,
      latencyMs: Date.now() - startedAt,
    };
  }

  // Forked pool workers MUST ONLY delegate heavy Python synthesis to the supervisor process
  // so at most ONE Python tts_worker stays resident in RAM (never spawn duplicate ~800 MiB workers!).
  if (process.env.PLUSHKIN_WORKER_ID && process.env.PLUSHKIN_TTS_PROXY_SUPERVISOR !== "false") {
    const proxied = await synthesizeViaSupervisorProxy(cfg, cleanText, startedAt, preferredFormat);
    if (proxied) return proxied;

    // Lightweight HTTP fallback only (zero local Python/PyTorch RAM)
    if (cfg.ttsApiUrl) {
      const api = await synthesizeWithOpenAiTts(cfg, cleanText, preferredFormat);
      if (api) {
        return {
          ttsEngine: "openai_compatible",
          audioBase64: api.audioBase64,
          audioMimeType: api.audioMimeType,
          spokenText: cleanText,
          latencyMs: Date.now() - startedAt,
          voiceUsed: api.voiceUsed,
        };
      }
    }

    return {
      ttsEngine: "client_browser",
      audioBase64: null,
      audioMimeType: null,
      spokenText: cleanText,
      latencyMs: Date.now() - startedAt,
    };
  }

  const tryTeraTts = async (): Promise<SynthesizedSpeech | null> => {
    const tera = await synthesizeWithTeraTts(cfg, cleanText, preferredFormat);
    if (!tera) return null;
    return {
      ttsEngine: "teratts_v2",
      audioBase64: tera.audioBase64,
      audioMimeType: tera.audioMimeType,
      spokenText: cleanText,
      latencyMs: Date.now() - startedAt,
      voiceUsed: tera.voiceUsed,
    };
  };

  const trySilero = async (): Promise<SynthesizedSpeech | null> => {
    const silero = await synthesizeWithSilero(cfg, cleanText, preferredFormat);
    if (!silero) return null;
    return {
      ttsEngine: "silero_v5",
      audioBase64: silero.audioBase64,
      audioMimeType: silero.audioMimeType,
      spokenText: cleanText,
      latencyMs: Date.now() - startedAt,
      voiceUsed: silero.voiceUsed,
    };
  };

  const tryOpenAi = async (): Promise<SynthesizedSpeech | null> => {
    const api = await synthesizeWithOpenAiTts(cfg, cleanText, preferredFormat);
    if (!api) return null;
    return {
      ttsEngine: "openai_compatible",
      audioBase64: api.audioBase64,
      audioMimeType: api.audioMimeType,
      spokenText: cleanText,
      latencyMs: Date.now() - startedAt,
      voiceUsed: api.voiceUsed,
    };
  };

  const tryEdge = async (fastAutoMode = false): Promise<SynthesizedSpeech | null> => {
    const edge = await synthesizeWithEdgeNeural(cfg, cleanText, { fastAutoMode });
    if (!edge) return null;
    return {
      ttsEngine: "edge_neural",
      audioBase64: edge.audioBase64,
      audioMimeType: edge.audioMimeType,
      spokenText: cleanText,
      latencyMs: Date.now() - startedAt,
      voiceUsed: edge.voiceUsed,
    };
  };

  const tryPiper = async (): Promise<SynthesizedSpeech | null> => {
    const piper = await synthesizeWithPiper(cfg, cleanText);
    if (!piper) return null;
    return {
      ttsEngine: "piper",
      audioBase64: piper.audioBase64,
      audioMimeType: piper.audioMimeType,
      spokenText: cleanText,
      latencyMs: Date.now() - startedAt,
      voiceUsed: piper.voiceUsed,
    };
  };

  if (cfg.ttsEngine === "teratts_v2") {
    const primary = await tryTeraTts();
    if (primary) return primary;
    console.warn(
      `[plushkin:tts] Requested engine=teratts_v2 (voice=${cfg.ttsVoice}) failed; falling back to silero_v5/piper`,
    );
    const res = (await trySilero()) ?? (await tryPiper());
    if (res) return res;
  } else if (cfg.ttsEngine === "silero_v5") {
    const primary = await trySilero();
    if (primary) return primary;
    console.warn(
      `[plushkin:tts] Requested engine=silero_v5 (voice=${cfg.ttsVoice}) failed; falling back to teratts_v2/piper`,
    );
    const res = (await tryTeraTts()) ?? (await tryPiper());
    if (res) return res;
  } else if (cfg.ttsEngine === "openai_compatible") {
    const res =
      (await tryOpenAi()) ?? (await tryTeraTts()) ?? (await trySilero()) ?? (await tryPiper());
    if (res) return res;
  } else if (cfg.ttsEngine === "edge_neural") {
    const res = (await tryEdge()) ?? (await tryTeraTts()) ?? (await tryPiper());
    if (res) return res;
  } else if (cfg.ttsEngine === "piper") {
    const res = await tryPiper();
    if (res) return res;
  } else if (cfg.ttsEngine === "system_os") {
    const sys = await synthesizeWithSystemOs(cleanText);
    if (sys) {
      return {
        ttsEngine: "system_os",
        audioBase64: sys.audioBase64,
        audioMimeType: sys.audioMimeType,
        spokenText: cleanText,
        latencyMs: Date.now() - startedAt,
        voiceUsed: sys.voiceUsed,
      };
    }
  } else {
    // "auto": Custom TTS API -> inferred voice engine (TeraTTSv2 / Silero v5 / Piper / Edge) -> safe fallbacks
    if (cfg.ttsApiUrl) {
      const api = await tryOpenAi();
      if (api) return api;
    }
    const inferred = inferTtsEngineFromVoice(cfg.ttsVoice);
    if (inferred === "silero_v5") {
      const res =
        (await trySilero()) ?? (await tryTeraTts()) ?? (await tryPiper()) ?? (await tryEdge(true));
      if (res) return res;
    } else if (inferred === "piper") {
      const res = (await tryPiper()) ?? (await tryTeraTts()) ?? (await trySilero());
      if (res) return res;
    } else if (inferred === "edge_neural") {
      const res =
        (await tryEdge(true)) ?? (await tryTeraTts()) ?? (await trySilero()) ?? (await tryPiper());
      if (res) return res;
    } else {
      const res =
        (await tryTeraTts()) ?? (await trySilero()) ?? (await tryPiper()) ?? (await tryEdge(true));
      if (res) return res;
    }
  }

  return {
    ttsEngine: "client_browser",
    audioBase64: null,
    audioMimeType: null,
    spokenText: cleanText,
    latencyMs: Date.now() - startedAt,
  };
}

let ttsWarmupInFlight: Promise<void> | null = null;
let lastWarmedEngine: "teratts_v2" | "silero_v5" | null = null;
let lastWarmedAt = 0;

/**
 * Pre-warm the active local neural TTS engine in the supervisor process so the
 * first spoken reply in an active_voice meeting avoids cold model load latency.
 */
export function warmupLocalTts(cfg: AiAgentRuntimeConfigDTO): Promise<void> {
  if (process.env.PLUSHKIN_WORKER_ID) {
    return Promise.resolve();
  }

  let targetEngine: "teratts_v2" | "silero_v5" | null = null;
  if (cfg.ttsEngine === "teratts_v2") {
    targetEngine = "teratts_v2";
  } else if (cfg.ttsEngine === "silero_v5") {
    targetEngine = "silero_v5";
  } else if (cfg.ttsEngine === "auto" && !cfg.ttsApiUrl) {
    const inferred = inferTtsEngineFromVoice(cfg.ttsVoice);
    if (inferred === "silero_v5") {
      targetEngine = "silero_v5";
    } else if (inferred === "teratts_v2" || inferred === null) {
      targetEngine = "teratts_v2";
    }
  }

  if (!targetEngine) {
    return Promise.resolve();
  }
  if (ttsWarmupInFlight) {
    return ttsWarmupInFlight;
  }
  if (lastWarmedEngine === targetEngine && Date.now() - lastWarmedAt < 60_000) {
    return Promise.resolve();
  }

  const startedAt = Date.now();
  ttsWarmupInFlight = (async () => {
    try {
      const res =
        targetEngine === "teratts_v2"
          ? await synthesizeWithTeraTts(cfg, "Привет.", "wav")
          : await synthesizeWithSilero(cfg, "Привет.", "wav");
      if (res) {
        lastWarmedEngine = targetEngine;
        lastWarmedAt = Date.now();
        console.info(
          `[plushkin:tts-warmup] ${targetEngine} (${res.voiceUsed}) ready in ${Date.now() - startedAt}ms`,
        );
      } else {
        console.warn(`[plushkin:tts-warmup] ${targetEngine} warmup returned empty result`);
      }
    } catch (err) {
      console.warn(
        `[plushkin:tts-warmup] ${targetEngine} warmup failed:`,
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      ttsWarmupInFlight = null;
    }
  })();

  return ttsWarmupInFlight;
}
