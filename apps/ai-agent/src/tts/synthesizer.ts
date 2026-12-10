import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AiAgentRuntimeConfigDTO, TtsEngine } from "@lsm/shared";

const execFileAsync = promisify(execFile);

export interface SynthesizedSpeech {
  ttsEngine: TtsEngine;
  audioBase64: string | null;
  audioMimeType: string | null;
}

function cleanTextForSpeech(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, " код в чате ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "ссылка в чате")
    .replace(/[*#_~>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 700);
}

async function synthesizeWithPiper(
  cfg: AiAgentRuntimeConfigDTO,
  text: string,
): Promise<SynthesizedSpeech | null> {
  if (!cfg.piperModelPath) return null;
  try {
    await fs.access(cfg.piperModelPath);
  } catch {
    return null;
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "plushkin-tts-"));
  const outWav = path.join(tmpDir, "reply.wav");
  try {
    const lengthScale = cfg.ttsSpeed > 0 ? String((1 / cfg.ttsSpeed).toFixed(2)) : "1.0";
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        cfg.piperBinPath || "piper",
        ["--model", cfg.piperModelPath, "--length_scale", lengthScale, "--output_file", outWav],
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
      }, 25_000);
      child.stderr.on("data", (d) => {
        stderr += d.toString();
      });
      child.stdin.on("error", () => {
        // Ignore EPIPE when piper exits before stdin closes
      });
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
      ttsEngine: "piper",
      audioBase64: wavBuf.toString("base64"),
      audioMimeType: "audio/wav",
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
): Promise<SynthesizedSpeech | null> {
  if (!cfg.ttsApiUrl) return null;
  try {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (cfg.ttsApiKey) headers.authorization = `Bearer ${cfg.ttsApiKey}`;

    const base = cfg.ttsApiUrl.replace(/\/+$/, "");
    const url = base.endsWith("/audio/speech") ? base : `${base}/audio/speech`;
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "tts-1",
        voice: cfg.ttsVoice || "alloy",
        input: text,
        speed: cfg.ttsSpeed || 1.0,
        response_format: "mp3",
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return null;

    const arr = Buffer.from(await res.arrayBuffer());
    if (arr.length < 100 || arr.length > 2_800_000) return null;
    const contentType = res.headers.get("content-type") || "audio/mpeg";
    return {
      ttsEngine: "openai_compatible",
      audioBase64: arr.toString("base64"),
      audioMimeType: contentType.split(";")[0] || "audio/mpeg",
    };
  } catch {
    return null;
  }
}

async function synthesizeWithSystemOs(text: string): Promise<SynthesizedSpeech | null> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "plushkin-os-tts-"));
  const outWav = path.join(tmpDir, "reply.wav");
  try {
    if (process.platform === "darwin") {
      const outAiff = path.join(tmpDir, "reply.aiff");
      await execFileAsync("say", ["-o", outAiff, text], { timeout: 15_000 });
      await execFileAsync(
        "afconvert",
        ["-f", "WAVE", "-d", "LEI16@22050", outAiff, outWav],
        { timeout: 15_000 },
      );
    } else if (process.platform === "linux") {
      await execFileAsync("espeak-ng", ["-v", "ru", "-w", outWav, text], { timeout: 15_000 });
    } else {
      return null;
    }

    const wavBuf = await fs.readFile(outWav);
    if (wavBuf.length < 100 || wavBuf.length > 2_800_000) return null;
    return {
      ttsEngine: "system_os",
      audioBase64: wavBuf.toString("base64"),
      audioMimeType: "audio/wav",
    };
  } catch {
    return null;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function synthesizeLocalSpeech(
  cfg: AiAgentRuntimeConfigDTO,
  rawText: string,
): Promise<SynthesizedSpeech> {
  const cleanText = cleanTextForSpeech(rawText);
  if (!cleanText || cfg.ttsEngine === "client_browser") {
    return { ttsEngine: "client_browser", audioBase64: null, audioMimeType: null };
  }

  if (cfg.ttsEngine === "piper" || cfg.ttsEngine === "auto") {
    const piper = await synthesizeWithPiper(cfg, cleanText);
    if (piper) return piper;
  }

  if (cfg.ttsEngine === "openai_compatible" || cfg.ttsEngine === "auto") {
    const api = await synthesizeWithOpenAiTts(cfg, cleanText);
    if (api) return api;
  }

  if (cfg.ttsEngine === "system_os") {
    const sys = await synthesizeWithSystemOs(cleanText);
    if (sys) return sys;
  }

  // Always gracefully fall back to client-side local speechSynthesis so voice works out of the box
  return {
    ttsEngine: "client_browser",
    audioBase64: null,
    audioMimeType: null,
  };
}
