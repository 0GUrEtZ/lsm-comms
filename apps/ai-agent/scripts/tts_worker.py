#!/usr/bin/env python3
"""
Persistent JSONL TTS worker for Plushkin AI Agent.
Supports:
  - teratts_v2: 44.1 kHz ONNX CPU (Open RAIL-M, ru_m5/ru_m1/ru_f1/ru_f2)
  - silero_v5: 48 kHz PyTorch CPU (~100ms, CC-BY-NC v5_ru, eugene/aidar/xenia/baya/kseniya)
  - piper: 100% offline FOSS Piper ONNX voices kept warm in RAM (WAV in-memory)
  - edge_neural: natural Microsoft Edge Neural voices via edge-tts (MP3 in-memory)

Memory safety for low-RAM VDS:
  - TeraTTSv2 and Silero v5 are loaded exclusively (loading one unloads the other).
  - Idle watcher unloads heavy TTS models after PLUSHKIN_TTS_IDLE_UNLOAD_SEC of inactivity.
"""
import asyncio
import base64
import gc
import inspect
import io
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request
import wave
from pathlib import Path

os.environ.setdefault("HF_HUB_DISABLE_XET", "1")

TTS_THREADS = int(
    os.environ.get(
        "PLUSHKIN_TTS_THREADS",
        str(min(4, max(2, (os.cpu_count() or 4) // 2))),
    )
)
TTS_MODELS_DIR = Path(os.environ.get("PLUSHKIN_TTS_MODELS_DIR", "/opt/tts-models"))
TERATTS_DIR_ENV = os.environ.get("PLUSHKIN_TERATTS_DIR", "").strip()
TERATTS_RUACCENT_MODE = os.environ.get("PLUSHKIN_TERATTS_RUACCENT_MODE", "dictionary").strip() or "dictionary"
SILERO_MODEL_ENV = os.environ.get("PLUSHKIN_SILERO_MODEL", "").strip()
IDLE_UNLOAD_SEC = max(60, int(os.environ.get("PLUSHKIN_TTS_IDLE_UNLOAD_SEC", "900")))

TERATTS_VOICES = ("ru_m5", "ru_m1", "ru_f1", "ru_f2")
SILERO_VOICES = ("eugene", "aidar", "xenia", "baya", "kseniya")
SILERO_V5_URL = "https://models.silero.ai/models/tts/ru/v5_ru.pt"

_PIPER_VOICES = {}
_TERATTS_MODULE = None
_TERATTS_LOADED = None
_SILERO_MODEL = None
_LAST_HEAVY_USED_AT: float = 0.0
_SYNTH_LOCK: asyncio.Lock | None = None


def _get_lock() -> asyncio.Lock:
    global _SYNTH_LOCK
    if _SYNTH_LOCK is None:
        _SYNTH_LOCK = asyncio.Lock()
    return _SYNTH_LOCK


def _write_response(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _touch_heavy_timestamp() -> None:
    global _LAST_HEAVY_USED_AT
    _LAST_HEAVY_USED_AT = time.monotonic()


def _unload_silero() -> None:
    global _SILERO_MODEL
    if _SILERO_MODEL is not None:
        _SILERO_MODEL = None
        gc.collect()


def _unload_teratts() -> None:
    global _TERATTS_LOADED
    if _TERATTS_LOADED is not None:
        _TERATTS_LOADED = None
        if _TERATTS_MODULE is not None and hasattr(_TERATTS_MODULE, "clear_session_cache"):
            try:
                _TERATTS_MODULE.clear_session_cache()
            except Exception:
                pass
        gc.collect()


def _is_writable_dir(path: Path) -> bool:
    try:
        path.mkdir(parents=True, exist_ok=True)
        probe = path / ".write_probe"
        probe.write_text("ok", encoding="utf-8")
        probe.unlink(missing_ok=True)
        return True
    except Exception:
        return False


def _pcm_float_to_audio_bytes(
    waveform,
    sample_rate: int,
    speed: float = 1.0,
    apply_atempo: bool = False,
    preferred_format: str = "mp3",
) -> tuple[str, str]:
    import numpy as np

    arr = np.asarray(waveform, dtype=np.float32).reshape(-1)
    if arr.size == 0:
        raise RuntimeError("TTS engine returned empty audio waveform")

    pcm16 = (np.clip(arr, -1.0, 1.0) * 32767.0).astype("<i2")
    raw_pcm = pcm16.tobytes()

    want_wav = preferred_format == "wav"
    needs_atempo = apply_atempo and abs(speed - 1.0) > 0.03
    ffmpeg_bin = shutil.which("ffmpeg")

    if want_wav:
        if needs_atempo and ffmpeg_bin:
            sp = round(max(0.5, min(2.0, float(speed))), 3)
            cmd = [
                ffmpeg_bin,
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "s16le",
                "-ar",
                str(sample_rate),
                "-ac",
                "1",
                "-i",
                "pipe:0",
                "-filter:a",
                f"atempo={sp}",
                "-f",
                "wav",
                "pipe:1",
            ]
            proc = subprocess.run(cmd, input=raw_pcm, capture_output=True, timeout=15)
            if proc.returncode == 0 and len(proc.stdout) >= 128:
                return base64.b64encode(proc.stdout).decode("ascii"), "audio/wav"

        wav_io = io.BytesIO()
        with wave.open(wav_io, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(sample_rate)
            wf.writeframes(raw_pcm)
        raw_wav = wav_io.getvalue()
        return base64.b64encode(raw_wav).decode("ascii"), "audio/wav"

    if ffmpeg_bin:
        cmd = [
            ffmpeg_bin,
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "s16le",
            "-ar",
            str(sample_rate),
            "-ac",
            "1",
            "-i",
            "pipe:0",
        ]
        if needs_atempo:
            sp = round(max(0.5, min(2.0, float(speed))), 3)
            cmd.extend(["-filter:a", f"atempo={sp}"])
        cmd.extend(["-codec:a", "libmp3lame", "-b:a", "128k", "-f", "mp3", "pipe:1"])
        proc = subprocess.run(cmd, input=raw_pcm, capture_output=True, timeout=15)
        if proc.returncode == 0 and len(proc.stdout) >= 128:
            return base64.b64encode(proc.stdout).decode("ascii"), "audio/mpeg"

    # Fallback: in-memory PCM16 WAV when ffmpeg is absent
    wav_io = io.BytesIO()
    with wave.open(wav_io, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(raw_pcm)
    raw_wav = wav_io.getvalue()
    return base64.b64encode(raw_wav).decode("ascii"), "audio/wav"


def _has_teratts_files(path: Path) -> bool:
    return (
        path.is_dir()
        and (path / "teratts.py").is_file()
        and (path / "models" / "sampler_distilled_cfg3_8step.onnx").is_file()
    )


def _resolve_teratts_release() -> Path:
    if TERATTS_DIR_ENV:
        env_dir = Path(TERATTS_DIR_ENV)
        if _has_teratts_files(env_dir):
            return env_dir

    default_dir = TTS_MODELS_DIR / "teratts-v2"
    if _has_teratts_files(default_dir):
        return default_dir

    target_dir = default_dir if _is_writable_dir(default_dir.parent) else Path("/tmp/plushkin-tts-models/teratts-v2")
    if _has_teratts_files(target_dir):
        return target_dir

    from huggingface_hub import snapshot_download

    downloaded = Path(
        snapshot_download(
            "TeraSpace/TeraTTSv2",
            local_dir=str(target_dir),
            ignore_patterns=["models/sampler_teacher*", "examples/*", "*.mp3", "*.wav"],
        )
    )
    return downloaded


def _normalize_teratts_voice(voice: str | None) -> str:
    raw = (voice or "").strip().lower()
    if raw in TERATTS_VOICES:
        return raw
    if "ru_f" in raw or "irina" in raw or "svetlana" in raw or "xenia" in raw or "female" in raw:
        return "ru_f1"
    return "ru_m5"


def _prepare_teratts_text(text: str) -> str:
    cleaned = re.sub(r"\s*[—–]\s*", ", ", text)
    cleaned = cleaned.replace("%", " процентов")
    cleaned = cleaned.replace("<", " ").replace(">", " ")
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if not cleaned:
        cleaned = "Готово."
    return f"<ru>{cleaned}</ru>"


def _synth_teratts(
    text: str, voice: str | None, speed: float, preferred_format: str = "mp3"
) -> tuple[str, str, str]:
    global _TERATTS_MODULE, _TERATTS_LOADED
    _unload_silero()

    if _TERATTS_LOADED is None:
        release = _resolve_teratts_release()
        release_str = str(release)
        if release_str not in sys.path:
            sys.path.insert(0, release_str)
        if _TERATTS_MODULE is None:
            import teratts as teratts_mod  # type: ignore

            _TERATTS_MODULE = teratts_mod
        load_kwargs: dict[str, object] = {
            "provider": "CPUExecutionProvider",
            "threads": max(1, TTS_THREADS),
        }
        try:
            sig = inspect.signature(_TERATTS_MODULE.load_model)
            if "ruaccent_mode" in sig.parameters:
                load_kwargs["ruaccent_mode"] = TERATTS_RUACCENT_MODE
        except Exception:
            pass
        _TERATTS_LOADED = _TERATTS_MODULE.load_model(release, **load_kwargs)

    used_voice = _normalize_teratts_voice(voice)
    try:
        sp = float(speed)
    except (TypeError, ValueError):
        sp = 1.0
    sp = max(0.5, min(2.0, sp))
    duration_scale = round(max(0.55, min(1.8, 1.0 / sp)), 3)

    tagged_text = _prepare_teratts_text(text)
    wf = _TERATTS_MODULE.generate_speech(
        _TERATTS_LOADED,
        tagged_text,
        voice=used_voice,
        duration_scale=duration_scale,
    )
    _touch_heavy_timestamp()
    audio_b64, mime = _pcm_float_to_audio_bytes(wf, 44100, preferred_format=preferred_format)
    return audio_b64, mime, used_voice


def _resolve_silero_model_path() -> Path:
    if SILERO_MODEL_ENV:
        env_path = Path(SILERO_MODEL_ENV)
        if env_path.is_file() and env_path.stat().st_size > 10_000_000:
            return env_path

    default_path = TTS_MODELS_DIR / "silero" / "v5_ru.pt"
    if default_path.is_file() and default_path.stat().st_size > 10_000_000:
        return default_path

    target_dir = default_path.parent if _is_writable_dir(default_path.parent) else Path("/tmp/plushkin-tts-models/silero")
    target_dir.mkdir(parents=True, exist_ok=True)
    target_path = target_dir / "v5_ru.pt"
    if target_path.is_file() and target_path.stat().st_size > 10_000_000:
        return target_path

    tmp_path = target_path.with_suffix(".pt.tmp")
    urllib.request.urlretrieve(SILERO_V5_URL, str(tmp_path))
    os.replace(tmp_path, target_path)
    return target_path


def _normalize_silero_voice(voice: str | None) -> str:
    raw = (voice or "").strip().lower()
    if raw in SILERO_VOICES:
        return raw
    if "ru_f" in raw or "irina" in raw or "svetlana" in raw or "female" in raw:
        return "xenia"
    return "eugene"


def _synth_silero(
    text: str, voice: str | None, speed: float, preferred_format: str = "mp3"
) -> tuple[str, str, str]:
    global _SILERO_MODEL
    _unload_teratts()

    import torch

    if _SILERO_MODEL is None:
        torch.set_num_threads(max(1, TTS_THREADS))
        model_path = _resolve_silero_model_path()
        importer = torch.package.PackageImporter(str(model_path))
        model = importer.load_pickle("tts_models", "model")
        model.to(torch.device("cpu"))
        _SILERO_MODEL = model

    used_voice = _normalize_silero_voice(voice)
    try:
        sp = float(speed)
    except (TypeError, ValueError):
        sp = 1.0
    sp = max(0.5, min(2.0, sp))

    safe_text = re.sub(r"\s*[—–]\s*", ", ", text).strip() or "Готово."
    try:
        audio = _SILERO_MODEL.apply_tts(
            text=safe_text,
            speaker=used_voice,
            sample_rate=48000,
            put_accent=True,
            put_yo=True,
            put_stress_homo=True,
            put_yo_homo=True,
        )
    except (ValueError, TypeError):
        fallback_text = re.sub(r"[^0-9A-Za-zА-Яа-яЁё\s.,!?;:\-]+", " ", safe_text).strip() or "Готово."
        audio = _SILERO_MODEL.apply_tts(
            text=fallback_text,
            speaker=used_voice,
            sample_rate=48000,
            put_accent=True,
            put_yo=True,
        )

    _touch_heavy_timestamp()
    audio_b64, mime = _pcm_float_to_audio_bytes(
        audio.cpu().numpy(),
        48000,
        speed=sp,
        apply_atempo=True,
        preferred_format=preferred_format,
    )
    return audio_b64, mime, used_voice


def _format_edge_rate(speed: float) -> str:
    try:
        sp = float(speed)
    except (TypeError, ValueError):
        sp = 1.0
    sp = max(0.5, min(2.0, sp))
    pct = int(round((sp - 1.0) * 100))
    return f"+{pct}%" if pct >= 0 else f"{pct}%"


async def _synth_edge_neural(
    text: str, voice: str, speed: float, timeout_sec: float = 12.0
) -> tuple[str, str]:
    import edge_tts

    rate = _format_edge_rate(speed)
    safe_text = re.sub(r"\s*[—–]\s*", " - ", text).strip() or text
    comm = edge_tts.Communicate(safe_text, voice or "ru-RU-DmitryNeural", rate=rate)
    buf = io.BytesIO()

    async def _collect():
        async for chunk in comm.stream():
            if chunk.get("type") == "audio" and chunk.get("data"):
                buf.write(chunk["data"])

    try:
        t = max(1.5, min(20.0, float(timeout_sec)))
    except (TypeError, ValueError):
        t = 12.0

    await asyncio.wait_for(_collect(), timeout=t)
    raw = buf.getvalue()
    if len(raw) < 100:
        raise RuntimeError("edge-tts returned empty audio stream")
    return base64.b64encode(raw).decode("ascii"), "audio/mpeg"


def _load_piper_voice(model_path: str):
    cached = _PIPER_VOICES.get(model_path)
    if cached is not None:
        return cached
    try:
        from piper_tts import PiperVoice
    except ImportError:
        from piper import PiperVoice

    voice = PiperVoice.load(model_path)
    _PIPER_VOICES[model_path] = voice
    return voice


def _synth_piper(text: str, model_path: str, speed: float) -> tuple[str, str]:
    if not model_path or not os.path.exists(model_path):
        raise FileNotFoundError(f"Piper model not found: {model_path}")

    voice = _load_piper_voice(model_path)
    try:
        sp = float(speed)
    except (TypeError, ValueError):
        sp = 1.0
    sp = max(0.5, min(2.0, sp))
    length_scale = round(1.0 / sp, 3)

    wav_io = io.BytesIO()
    with wave.open(wav_io, "wb") as wav_file:
        if hasattr(voice, "synthesize_wav"):
            syn_cfg = None
            try:
                try:
                    from piper_tts.config import SynthesisConfig
                except ImportError:
                    from piper.config import SynthesisConfig

                syn_cfg = SynthesisConfig(length_scale=length_scale)
            except Exception:
                syn_cfg = None
            sig = inspect.signature(voice.synthesize_wav)
            if syn_cfg is not None and "syn_config" in sig.parameters:
                voice.synthesize_wav(text, wav_file, syn_config=syn_cfg)
            else:
                voice.synthesize_wav(text, wav_file)
        else:
            sig = inspect.signature(voice.synthesize)
            if "length_scale" in sig.parameters:
                voice.synthesize(text, wav_file, length_scale=length_scale)
            else:
                voice.synthesize(text, wav_file)

    raw = wav_io.getvalue()
    if len(raw) < 100:
        raise RuntimeError("piper returned empty WAV")
    return base64.b64encode(raw).decode("ascii"), "audio/wav"


async def _idle_unload_loop() -> None:
    while True:
        await asyncio.sleep(30.0)
        if (_TERATTS_LOADED is not None or _SILERO_MODEL is not None) and _LAST_HEAVY_USED_AT > 0:
            if time.monotonic() - _LAST_HEAVY_USED_AT >= IDLE_UNLOAD_SEC:
                lock = _get_lock()
                if not lock.locked():
                    async with lock:
                        if _LAST_HEAVY_USED_AT > 0 and time.monotonic() - _LAST_HEAVY_USED_AT >= IDLE_UNLOAD_SEC:
                            _unload_silero()
                            _unload_teratts()


async def _handle_request(req: dict) -> dict:
    req_id = req.get("id", "")
    engine = req.get("engine", "")
    text = (req.get("text") or "").strip()
    speed = req.get("speed", 1.0)
    preferred_format = "wav" if req.get("preferredFormat") == "wav" else "mp3"

    if not text:
        return {"id": req_id, "ok": False, "error": "empty text"}

    try:
        if engine == "teratts_v2":
            async with _get_lock():
                audio_b64, mime, used_voice = await asyncio.to_thread(
                    _synth_teratts, text, req.get("voice"), speed, preferred_format
                )
            return {
                "id": req_id,
                "ok": True,
                "engine": "teratts_v2",
                "voice": used_voice,
                "audioBase64": audio_b64,
                "audioMimeType": mime,
            }

        if engine == "silero_v5":
            async with _get_lock():
                audio_b64, mime, used_voice = await asyncio.to_thread(
                    _synth_silero, text, req.get("voice"), speed, preferred_format
                )
            return {
                "id": req_id,
                "ok": True,
                "engine": "silero_v5",
                "voice": used_voice,
                "audioBase64": audio_b64,
                "audioMimeType": mime,
            }

        if engine == "edge_neural":
            used_voice = req.get("voice") or "ru-RU-DmitryNeural"
            audio_b64, mime = await _synth_edge_neural(
                text,
                used_voice,
                speed,
                req.get("timeoutSec", 12.0),
            )
            return {
                "id": req_id,
                "ok": True,
                "engine": "edge_neural",
                "voice": used_voice,
                "audioBase64": audio_b64,
                "audioMimeType": mime,
            }

        if engine == "piper":
            model_path = req.get("modelPath") or ""
            async with _get_lock():
                audio_b64, mime = await asyncio.to_thread(_synth_piper, text, model_path, speed)
            return {
                "id": req_id,
                "ok": True,
                "engine": "piper",
                "voice": os.path.splitext(os.path.basename(model_path))[0],
                "audioBase64": audio_b64,
                "audioMimeType": mime,
            }

        return {"id": req_id, "ok": False, "error": f"unsupported engine: {engine}"}
    except Exception as exc:
        msg = str(exc).strip() or exc.__class__.__name__
        return {"id": req_id, "ok": False, "error": msg[:400]}


async def main() -> None:
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader()
    protocol = asyncio.StreamReaderProtocol(reader)
    await loop.connect_read_pipe(lambda: protocol, sys.stdin)

    idle_task = asyncio.create_task(_idle_unload_loop())

    # Pre-warm default Piper model in background if configured and present on disk
    default_piper = os.environ.get("PLUSHKIN_PIPER_MODEL", "").strip()
    if default_piper and os.path.exists(default_piper):
        try:
            await asyncio.to_thread(_load_piper_voice, default_piper)
        except Exception:
            pass

    try:
        while True:
            line = await reader.readline()
            if not line:
                break
            raw = line.decode("utf-8", errors="replace").strip()
            if not raw:
                continue
            try:
                req = json.loads(raw)
            except Exception:
                continue
            resp = await _handle_request(req)
            _write_response(resp)
    finally:
        idle_task.cancel()


if __name__ == "__main__":
    asyncio.run(main())
