import type { TtsEngine } from "./schemas.js";

export type LocalCatalogTtsEngine = "teratts_v2" | "silero_v5" | "piper" | "edge_neural";

export interface TtsVoicePreset {
  id: string;
  engine: LocalCatalogTtsEngine;
  label: string;
  shortLabel: string;
  gender: "male" | "female";
  sampleRateHz: number;
  licenseNote: string;
  recommended?: boolean;
}

export const TERATTS_V2_VOICES = ["ru_m5", "ru_m1", "ru_f1", "ru_f2"] as const;
export const SILERO_V5_VOICES = ["eugene", "aidar", "xenia", "baya", "kseniya"] as const;

export const TTS_VOICE_CATALOG: readonly TtsVoicePreset[] = [
  // TeraTTSv2 (44.1 kHz ONNX CPU, Open RAIL-M)
  {
    id: "ru_m5",
    engine: "teratts_v2",
    label: "Мужской — выразительный (TeraTTSv2, ru_m5)",
    shortLabel: "TeraTTSv2 · Мужской (ru_m5)",
    gender: "male",
    sampleRateHz: 44100,
    licenseNote: "Open RAIL-M (коммерч. OK с атрибуцией)",
    recommended: true,
  },
  {
    id: "ru_m1",
    engine: "teratts_v2",
    label: "Мужской — спокойный (TeraTTSv2, ru_m1)",
    shortLabel: "TeraTTSv2 · Мужской (ru_m1)",
    gender: "male",
    sampleRateHz: 44100,
    licenseNote: "Open RAIL-M (коммерч. OK с атрибуцией)",
  },
  {
    id: "ru_f1",
    engine: "teratts_v2",
    label: "Женский — мягкий (TeraTTSv2, ru_f1)",
    shortLabel: "TeraTTSv2 · Женский (ru_f1)",
    gender: "female",
    sampleRateHz: 44100,
    licenseNote: "Open RAIL-M (коммерч. OK с атрибуцией)",
    recommended: true,
  },
  {
    id: "ru_f2",
    engine: "teratts_v2",
    label: "Женский — яркий (TeraTTSv2, ru_f2)",
    shortLabel: "TeraTTSv2 · Женский (ru_f2)",
    gender: "female",
    sampleRateHz: 44100,
    licenseNote: "Open RAIL-M (коммерч. OK с атрибуцией)",
  },

  // Silero TTS v5 (48 kHz CPU ~100 ms, CC-BY-NC для v5_ru)
  {
    id: "eugene",
    engine: "silero_v5",
    label: "Мужской — Евгений (Silero v5, eugene)",
    shortLabel: "Silero v5 · Евгений",
    gender: "male",
    sampleRateHz: 48000,
    licenseNote: "CC-BY-NC (v5_ru, некоммерч.)",
    recommended: true,
  },
  {
    id: "aidar",
    engine: "silero_v5",
    label: "Мужской — Айдар (Silero v5, aidar)",
    shortLabel: "Silero v5 · Айдар",
    gender: "male",
    sampleRateHz: 48000,
    licenseNote: "CC-BY-NC (v5_ru, некоммерч.)",
  },
  {
    id: "xenia",
    engine: "silero_v5",
    label: "Женский — Ксения (Silero v5, xenia)",
    shortLabel: "Silero v5 · Ксения",
    gender: "female",
    sampleRateHz: 48000,
    licenseNote: "CC-BY-NC (v5_ru, некоммерч.)",
    recommended: true,
  },
  {
    id: "baya",
    engine: "silero_v5",
    label: "Женский — Бая (Silero v5, baya)",
    shortLabel: "Silero v5 · Бая",
    gender: "female",
    sampleRateHz: 48000,
    licenseNote: "CC-BY-NC (v5_ru, некоммерч.)",
  },
  {
    id: "kseniya",
    engine: "silero_v5",
    label: "Женский — Ксения 2 (Silero v5, kseniya)",
    shortLabel: "Silero v5 · Ксения 2",
    gender: "female",
    sampleRateHz: 48000,
    licenseNote: "CC-BY-NC (v5_ru, некоммерч.)",
  },

  // Piper TTS (22.05 kHz ONNX CPU, MIT)
  {
    id: "ru_RU-ruslan-medium",
    engine: "piper",
    label: "Мужской — Руслан (Piper ONNX)",
    shortLabel: "Piper · Руслан",
    gender: "male",
    sampleRateHz: 22050,
    licenseNote: "MIT / открытые веса",
  },
  {
    id: "ru_RU-dmitri-medium",
    engine: "piper",
    label: "Мужской — Дмитрий (Piper ONNX)",
    shortLabel: "Piper · Дмитрий",
    gender: "male",
    sampleRateHz: 22050,
    licenseNote: "MIT / открытые веса",
  },
  {
    id: "ru_RU-irina-medium",
    engine: "piper",
    label: "Женский — Ирина (Piper ONNX)",
    shortLabel: "Piper · Ирина",
    gender: "female",
    sampleRateHz: 22050,
    licenseNote: "MIT / открытые веса",
  },

  // Edge Neural TTS (cloud Microsoft)
  {
    id: "ru-RU-DmitryNeural",
    engine: "edge_neural",
    label: "Мужской — Дмитрий (Edge Neural, облако)",
    shortLabel: "Edge · Дмитрий",
    gender: "male",
    sampleRateHz: 24000,
    licenseNote: "Облачный сервис Microsoft",
  },
  {
    id: "ru-RU-SvetlanaNeural",
    engine: "edge_neural",
    label: "Женский — Светлана (Edge Neural, облако)",
    shortLabel: "Edge · Светлана",
    gender: "female",
    sampleRateHz: 24000,
    licenseNote: "Облачный сервис Microsoft",
  },
];

export function findTtsVoicePreset(voice?: string | null): TtsVoicePreset | undefined {
  const normalized = (voice || "").trim().toLowerCase();
  if (!normalized) return undefined;
  return TTS_VOICE_CATALOG.find((item) => item.id.toLowerCase() === normalized);
}

export function inferTtsEngineFromVoice(voice?: string | null): LocalCatalogTtsEngine | null {
  const raw = (voice || "").trim();
  if (!raw) return null;
  const preset = findTtsVoicePreset(raw);
  if (preset) return preset.engine;
  const lower = raw.toLowerCase();
  if (/^ru_(m|f)\d+$/i.test(lower)) return "teratts_v2";
  if ((SILERO_V5_VOICES as readonly string[]).includes(lower)) return "silero_v5";
  if (lower.startsWith("ru_ru-") || lower.endsWith(".onnx")) return "piper";
  if (/^[a-z]{2}-[a-z]{2}-.+neural$/i.test(raw)) return "edge_neural";
  return null;
}

export function getDefaultVoiceForEngine(engine: TtsEngine): string {
  switch (engine) {
    case "teratts_v2":
      return "ru_m5";
    case "silero_v5":
      return "eugene";
    case "piper":
      return "ru_RU-dmitri-medium";
    case "edge_neural":
      return "ru-RU-DmitryNeural";
    case "auto":
    default:
      return "ru_m5";
  }
}
