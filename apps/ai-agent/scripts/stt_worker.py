#!/usr/bin/env python3
"""
Persistent JSONL Server STT worker for Plushkin AI Agent.
Optimized for average CPU servers (4-8 vCPU AVX2, no GPU):
  - GigaAM v3/v2 ONNX int8 via `onnx-asr` (~400-500 MiB RAM, ~0.2-0.4s per 5s phrase)
  - Direct in-memory 16kHz PCM WAV decoding (zero ffmpeg overhead for client VAD chunks)
  - Automatic ffmpeg transcoding for compressed mobile chunks (m4a/webm/ogg/mp3)
  - Automatic idle model unloading to keep RAM low when no meetings are active
"""
import base64
import gc
import io
import json
import os
import select
import subprocess
import sys
import time
import wave

import numpy as np

os.environ.setdefault("HF_HUB_DISABLE_XET", "1")

DEFAULT_MODEL = os.environ.get("PLUSHKIN_GIGAAM_MODEL", "gigaam-v3-e2e-ctc")
FALLBACK_MODEL = "gigaam-v2-ctc"
CACHE_DIR = os.environ.get("PLUSHKIN_STT_CACHE_DIR", "")
IDLE_UNLOAD_SEC = max(60, int(os.environ.get("PLUSHKIN_STT_IDLE_UNLOAD_SEC", "600")))
STT_THREADS = int(
    os.environ.get(
        "PLUSHKIN_STT_THREADS",
        str(min(4, max(2, (os.cpu_count() or 4) // 2))),
    )
)
CHUNK_WINDOW_SEC = 24.0
SAMPLE_RATE = 16000

_MODEL_CACHE: dict[str, tuple[object, str]] = {}
_LAST_USED_AT: float = 0.0


def _write_response(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _resolve_gigaam_model_name(requested: str | None) -> str:
    raw = (requested or "").strip()
    if not raw:
        return DEFAULT_MODEL
    lower = raw.lower()
    if lower in ("whisper-1", "auto", "default", "gigaam", "gigaam-v3"):
        return DEFAULT_MODEL
    if lower.startswith(("gigaam-", "nemo-", "vosk-", "alphacep/", "onnx-")):
        return raw
    return DEFAULT_MODEL


def _unload_idle_models() -> None:
    global _LAST_USED_AT
    if not _MODEL_CACHE or _LAST_USED_AT <= 0:
        return
    if time.monotonic() - _LAST_USED_AT >= IDLE_UNLOAD_SEC:
        _MODEL_CACHE.clear()
        gc.collect()
        _LAST_USED_AT = 0.0


def _load_onnx_asr_model(requested_model: str | None):
    global _LAST_USED_AT
    model_name = _resolve_gigaam_model_name(requested_model)
    cached = _MODEL_CACHE.get(model_name)
    if cached is not None:
        _LAST_USED_AT = time.monotonic()
        return cached

    import onnx_asr
    import onnxruntime as ort

    so = ort.SessionOptions()
    so.intra_op_num_threads = max(1, STT_THREADS)
    so.inter_op_num_threads = 1
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

    if CACHE_DIR:
        os.makedirs(CACHE_DIR, exist_ok=True)
        os.environ.setdefault("HF_HOME", CACHE_DIR)

    # Clear older cached models before loading a different one to keep RAM bounded
    if _MODEL_CACHE:
        _MODEL_CACHE.clear()
        gc.collect()

    candidates = [model_name]
    if model_name != FALLBACK_MODEL:
        candidates.append(FALLBACK_MODEL)

    # Prefer local offline cache first if hub/ directory already has cached models,
    # avoiding multi-second HuggingFace Hub ETag network checks on every cold load.
    has_local_hub = False
    if CACHE_DIR:
        hub_dir = os.path.join(CACHE_DIR, "hub")
        if os.path.isdir(hub_dir):
            try:
                has_local_hub = any(name.startswith("models--") for name in os.listdir(hub_dir))
            except Exception:
                has_local_hub = False

    offline_passes = (True, False) if has_local_hub else (False,)
    prev_offline = os.environ.get("HF_HUB_OFFLINE")
    last_err: Exception | None = None

    try:
        for offline_mode in offline_passes:
            if offline_mode:
                os.environ["HF_HUB_OFFLINE"] = "1"
            elif prev_offline is None:
                os.environ.pop("HF_HUB_OFFLINE", None)
            else:
                os.environ["HF_HUB_OFFLINE"] = prev_offline

            for cand in candidates:
                for quant in ("int8", None):
                    try:
                        kwargs: dict[str, object] = {
                            "providers": ["CPUExecutionProvider"],
                            "sess_options": so,
                        }
                        if quant is not None:
                            kwargs["quantization"] = quant
                        model = onnx_asr.load_model(cand, **kwargs)
                        _MODEL_CACHE[model_name] = (model, cand)
                        _LAST_USED_AT = time.monotonic()
                        return model, cand
                    except TypeError:
                        # Older onnx-asr versions may not accept sess_options or quantization
                        try:
                            if quant is not None:
                                model = onnx_asr.load_model(cand, quantization=quant)
                            else:
                                model = onnx_asr.load_model(cand)
                            _MODEL_CACHE[model_name] = (model, cand)
                            _LAST_USED_AT = time.monotonic()
                            return model, cand
                        except Exception as exc:
                            last_err = exc
                    except Exception as exc:
                        last_err = exc
    finally:
        if prev_offline is None:
            os.environ.pop("HF_HUB_OFFLINE", None)
        else:
            os.environ["HF_HUB_OFFLINE"] = prev_offline

    raise RuntimeError(f"Failed to load onnx-asr model ({model_name}): {last_err}")


def _decode_wav_fast(raw_bytes: bytes) -> np.ndarray | None:
    """Fast path: 16kHz 16-bit mono PCM WAV decoded in-memory without ffmpeg."""
    try:
        with wave.open(io.BytesIO(raw_bytes), "rb") as wf:
            if (
                wf.getnchannels() == 1
                and wf.getsampwidth() == 2
                and wf.getframerate() == SAMPLE_RATE
            ):
                frames = wf.readframes(wf.getnframes())
                if not frames:
                    return np.zeros(0, dtype=np.float32)
                pcm = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
                return pcm
    except Exception:
        return None
    return None


def _decode_via_ffmpeg_bytes(raw_bytes: bytes) -> np.ndarray:
    proc = subprocess.run(
        [
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            "pipe:0",
            "-ar",
            str(SAMPLE_RATE),
            "-ac",
            "1",
            "-f",
            "s16le",
            "pipe:1",
        ],
        input=raw_bytes,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=30,
        check=False,
    )
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="ignore").strip()
        raise RuntimeError(f"ffmpeg decode failed: {err or proc.returncode}")
    if not proc.stdout:
        return np.zeros(0, dtype=np.float32)
    return np.frombuffer(proc.stdout, dtype=np.int16).astype(np.float32) / 32768.0


def _decode_via_ffmpeg_file(file_path: str) -> np.ndarray:
    if file_path.lower().endswith(".wav"):
        try:
            with open(file_path, "rb") as f:
                fast = _decode_wav_fast(f.read())
                if fast is not None:
                    return fast
        except Exception:
            pass

    proc = subprocess.run(
        [
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            file_path,
            "-ar",
            str(SAMPLE_RATE),
            "-ac",
            "1",
            "-f",
            "s16le",
            "pipe:1",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=120,
        check=False,
    )
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="ignore").strip()
        raise RuntimeError(f"ffmpeg file decode failed: {err or proc.returncode}")
    if not proc.stdout:
        return np.zeros(0, dtype=np.float32)
    return np.frombuffer(proc.stdout, dtype=np.int16).astype(np.float32) / 32768.0


def _recognize_pcm(model, pcm: np.ndarray) -> str:
    if pcm.size < int(SAMPLE_RATE * 0.2):
        return ""

    # Skip near-silent frames to save CPU
    rms = float(np.sqrt(np.mean(np.square(pcm))))
    if rms < 0.0015:
        return ""

    max_samples = int(CHUNK_WINDOW_SEC * SAMPLE_RATE)
    if pcm.size <= max_samples:
        out = model.recognize(pcm, sample_rate=SAMPLE_RATE)
        return str(out).strip() if out else ""

    parts: list[str] = []
    step = int((CHUNK_WINDOW_SEC - 1.0) * SAMPLE_RATE)
    offset = 0
    while offset < pcm.size:
        window = pcm[offset : offset + max_samples]
        if window.size < int(SAMPLE_RATE * 0.25):
            break
        w_rms = float(np.sqrt(np.mean(np.square(window))))
        if w_rms >= 0.0015:
            out = model.recognize(window, sample_rate=SAMPLE_RATE)
            txt = str(out).strip() if out else ""
            if txt:
                parts.append(txt)
        offset += step
    return " ".join(parts).strip()


def _handle_request(req: dict) -> dict:
    req_id = req.get("id", "")
    action = req.get("action", "transcribe")
    model_req = req.get("model")
    started = time.perf_counter()

    try:
        if action == "health":
            model, used_model = _load_onnx_asr_model(model_req)
            # Quick dry run on 0.5s low-amplitude array to verify runtime execution
            probe = np.zeros(int(SAMPLE_RATE * 0.5), dtype=np.float32)
            _ = model.recognize(probe, sample_rate=SAMPLE_RATE)
            latency_ms = int((time.perf_counter() - started) * 1000)
            return {
                "id": req_id,
                "ok": True,
                "engine": "gigaam_onnx",
                "model": used_model,
                "threads": STT_THREADS,
                "latencyMs": latency_ms,
            }

        if action == "transcribe":
            audio_b64 = req.get("audioBase64") or ""
            if not audio_b64:
                return {"id": req_id, "ok": False, "error": "Empty audioBase64"}
            raw_bytes = base64.b64decode(audio_b64)
            pcm = _decode_wav_fast(raw_bytes)
            if pcm is None:
                pcm = _decode_via_ffmpeg_bytes(raw_bytes)
            model, used_model = _load_onnx_asr_model(model_req)
            text = _recognize_pcm(model, pcm)
            latency_ms = int((time.perf_counter() - started) * 1000)
            return {
                "id": req_id,
                "ok": True,
                "engine": "gigaam_onnx",
                "model": used_model,
                "text": text,
                "latencyMs": latency_ms,
            }

        if action == "transcribe_file":
            file_path = req.get("filePath") or ""
            if not file_path or not os.path.exists(file_path):
                return {"id": req_id, "ok": False, "error": "Audio file not found"}
            pcm = _decode_via_ffmpeg_file(file_path)
            model, used_model = _load_onnx_asr_model(model_req)
            text = _recognize_pcm(model, pcm)
            latency_ms = int((time.perf_counter() - started) * 1000)
            return {
                "id": req_id,
                "ok": True,
                "engine": "gigaam_onnx",
                "model": used_model,
                "text": text,
                "latencyMs": latency_ms,
            }

        return {"id": req_id, "ok": False, "error": f"Unknown action: {action}"}
    except Exception as exc:
        latency_ms = int((time.perf_counter() - started) * 1000)
        return {
            "id": req_id,
            "ok": False,
            "engine": "gigaam_onnx",
            "latencyMs": latency_ms,
            "error": str(exc),
        }


def _process_line(raw_line: bytes) -> None:
    line = raw_line.decode("utf-8", errors="replace").strip()
    if not line:
        return
    try:
        req = json.loads(line)
    except json.JSONDecodeError as exc:
        _write_response({"id": "", "ok": False, "error": f"Invalid JSON: {exc}"})
        return
    res = _handle_request(req)
    _write_response(res)


def main() -> None:
    stdin_fd = sys.stdin.fileno()
    buf = bytearray()
    eof = False

    while True:
        # Drain all complete lines already in userspace buffer before polling the raw fd
        while True:
            nl = buf.find(b"\n")
            if nl == -1:
                break
            raw_line = bytes(buf[:nl])
            del buf[: nl + 1]
            _process_line(raw_line)

        if eof:
            if buf:
                _process_line(bytes(buf))
                buf.clear()
            break

        try:
            ready, _, _ = select.select([stdin_fd], [], [], 30.0)
        except InterruptedError:
            continue
        except (OSError, ValueError):
            break

        if not ready:
            _unload_idle_models()
            continue

        try:
            chunk = os.read(stdin_fd, 65536)
        except InterruptedError:
            continue
        except OSError:
            break

        if not chunk:
            eof = True
            continue

        buf.extend(chunk)


if __name__ == "__main__":
    main()
