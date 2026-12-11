#!/usr/bin/env python3
"""
Unit & stdin-pipe concurrency tests for stt_worker.py.
Verifies:
  1. Model name resolution, fast 16kHz PCM WAV decoding, silence/short-audio guards.
  2. Request handling for health / transcribe / transcribe_file / invalid inputs.
  3. Zero 30s `select()` deadlock when 6+ back-to-back JSONL lines arrive in a single
     write (or split across chunks) on an open stdin pipe.
"""
import array
import base64
import importlib.util
import io
import json
import math
import os
import select
import struct
import subprocess
import sys
import tempfile
import time
import types
import unittest
import wave

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
WORKER_PATH = os.path.join(SCRIPT_DIR, "stt_worker.py")
HAS_REAL_NUMPY = importlib.util.find_spec("numpy") is not None

FAKE_NUMPY_CODE = """
import array
import math

float32 = "float32"
int16 = "int16"

class ndarray:
    def __init__(self, data, dtype=float32):
        self._data = list(data)
        self.dtype = dtype

    @property
    def size(self):
        return len(self._data)

    def __len__(self):
        return len(self._data)

    def __getitem__(self, item):
        if isinstance(item, slice):
            return ndarray(self._data[item], dtype=self.dtype)
        return self._data[item]

    def astype(self, dtype):
        if dtype == float32:
            return ndarray([float(x) for x in self._data], dtype=float32)
        return ndarray(self._data, dtype=dtype)

    def __truediv__(self, other):
        return ndarray([x / other for x in self._data], dtype=float32)

    def __iter__(self):
        return iter(self._data)

def zeros(n, dtype=float32):
    return ndarray([0.0 if dtype == float32 else 0] * int(n), dtype=dtype)

def frombuffer(buf, dtype=int16):
    arr = array.array("h")
    arr.frombytes(buf)
    return ndarray(arr, dtype=dtype)

def square(arr):
    return ndarray([x * x for x in arr], dtype=float32)

def mean(arr):
    data = list(arr)
    return sum(data) / len(data) if data else 0.0

def sqrt(val):
    return math.sqrt(val)
"""

FAKE_ORT_CODE = """
class GraphOptimizationLevel:
    ORT_ENABLE_ALL = 99

class SessionOptions:
    def __init__(self):
        self.intra_op_num_threads = 1
        self.inter_op_num_threads = 1
        self.graph_optimization_level = None
"""

FAKE_ONNX_ASR_CODE = """
class _FakeModel:
    def __init__(self, name):
        self.name = name

    def recognize(self, pcm, sample_rate=16000):
        # Return deterministic transcript for non-silent voiced input
        return "плюшкин проверь статус"

def load_model(name, **kwargs):
    return _FakeModel(name)
"""


def build_pcm16_wav_bytes(sample_rate: int = 16000, duration_sec: float = 0.4, amplitude: int = 8000) -> bytes:
    num_samples = int(sample_rate * duration_sec)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        if amplitude == 0:
            wf.writeframes(b"\x00\x00" * num_samples)
        else:
            samples = array.array(
                "h",
                (int(amplitude * math.sin(2.0 * math.pi * 440.0 * i / sample_rate)) for i in range(num_samples)),
            )
            wf.writeframes(samples.tobytes())
    return buf.getvalue()


def load_worker_module_with_mocks():
    """Imports stt_worker.py in-process, providing fake numpy/onnx_asr/onnxruntime if absent."""
    saved_modules = {}
    mock_names = ("numpy", "onnx_asr", "onnxruntime")
    for name in mock_names:
        saved_modules[name] = sys.modules.get(name)

    if not HAS_REAL_NUMPY:
        np_mod = types.ModuleType("numpy")
        exec(FAKE_NUMPY_CODE, np_mod.__dict__)
        sys.modules["numpy"] = np_mod

    ort_mod = types.ModuleType("onnxruntime")
    exec(FAKE_ORT_CODE, ort_mod.__dict__)
    sys.modules["onnxruntime"] = ort_mod

    asr_mod = types.ModuleType("onnx_asr")
    exec(FAKE_ONNX_ASR_CODE, asr_mod.__dict__)
    sys.modules["onnx_asr"] = asr_mod

    spec = importlib.util.spec_from_file_location("stt_worker_under_test", WORKER_PATH)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(module)
    return module, saved_modules


class TestSttWorker(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.worker, cls._saved_modules = load_worker_module_with_mocks()

    @classmethod
    def tearDownClass(cls):
        for name, prev in cls._saved_modules.items():
            if prev is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = prev

    def test_resolve_model_name(self):
        resolve = self.worker._resolve_gigaam_model_name
        self.assertEqual(resolve(None), self.worker.DEFAULT_MODEL)
        self.assertEqual(resolve("auto"), self.worker.DEFAULT_MODEL)
        self.assertEqual(resolve("whisper-1"), self.worker.DEFAULT_MODEL)
        self.assertEqual(resolve("gigaam-v2-ctc"), "gigaam-v2-ctc")
        self.assertEqual(resolve("nemo-fastconformer"), "nemo-fastconformer")
        self.assertEqual(resolve("unknown-model"), self.worker.DEFAULT_MODEL)

    def test_decode_wav_fast_and_recognize_guards(self):
        voiced_wav = build_pcm16_wav_bytes(16000, 0.35, amplitude=6000)
        pcm = self.worker._decode_wav_fast(voiced_wav)
        self.assertIsNotNone(pcm)
        self.assertGreaterEqual(pcm.size, int(16000 * 0.3))

        # Non-16kHz WAV falls back to None (would use ffmpeg)
        wav_48k = build_pcm16_wav_bytes(48000, 0.25, amplitude=6000)
        self.assertIsNone(self.worker._decode_wav_fast(wav_48k))
        self.assertIsNone(self.worker._decode_wav_fast(b"not-a-wav"))

        # Short or silent audio must be skipped without calling model.recognize
        class FailingModel:
            def recognize(self, pcm_data, sample_rate=16000):
                raise AssertionError("recognize should not run for short/silent audio")

        short_pcm = self.worker.np.zeros(100, dtype=self.worker.np.float32)
        self.assertEqual(self.worker._recognize_pcm(FailingModel(), short_pcm), "")

        silent_wav = build_pcm16_wav_bytes(16000, 0.4, amplitude=0)
        silent_pcm = self.worker._decode_wav_fast(silent_wav)
        self.assertEqual(self.worker._recognize_pcm(FailingModel(), silent_pcm), "")

        class FakeModel:
            def recognize(self, pcm_data, sample_rate=16000):
                return "  тест распознавания  "

        self.assertEqual(self.worker._recognize_pcm(FakeModel(), pcm), "тест распознавания")

    def test_handle_request_actions(self):
        health = self.worker._handle_request({"id": "h1", "action": "health"})
        self.assertTrue(health["ok"])
        self.assertEqual(health["id"], "h1")
        self.assertEqual(health["engine"], "gigaam_onnx")

        empty_err = self.worker._handle_request({"id": "t0", "action": "transcribe", "audioBase64": ""})
        self.assertFalse(empty_err["ok"])
        self.assertIn("Empty audioBase64", empty_err["error"])

        voiced_b64 = base64.b64encode(build_pcm16_wav_bytes(16000, 0.35, amplitude=9000)).decode("ascii")
        transcribed = self.worker._handle_request({
            "id": "t1",
            "action": "transcribe",
            "audioBase64": voiced_b64,
        })
        self.assertTrue(transcribed["ok"])
        self.assertEqual(transcribed["text"], "плюшкин проверь статус")

        missing_file = self.worker._handle_request({
            "id": "f1",
            "action": "transcribe_file",
            "filePath": "/tmp/definitely-missing-audio-file-12345.wav",
        })
        self.assertFalse(missing_file["ok"])

        unknown = self.worker._handle_request({"id": "u1", "action": "unknown_cmd"})
        self.assertFalse(unknown["ok"])

    def test_back_to_back_jsonl_on_open_stdin_pipe_has_zero_select_deadlock(self):
        with tempfile.TemporaryDirectory(prefix="lsm-stt-test-") as mock_dir:
            # Always provide offline fake onnx_asr/onnxruntime; mock numpy too if absent locally
            with open(os.path.join(mock_dir, "onnx_asr.py"), "w", encoding="utf-8") as f:
                f.write(FAKE_ONNX_ASR_CODE)
            with open(os.path.join(mock_dir, "onnxruntime.py"), "w", encoding="utf-8") as f:
                f.write(FAKE_ORT_CODE)
            if not HAS_REAL_NUMPY:
                with open(os.path.join(mock_dir, "numpy.py"), "w", encoding="utf-8") as f:
                    f.write(FAKE_NUMPY_CODE)

            env = os.environ.copy()
            prev_pp = env.get("PYTHONPATH", "")
            env["PYTHONPATH"] = f"{mock_dir}{os.pathsep}{prev_pp}" if prev_pp else mock_dir
            env["PYTHONUNBUFFERED"] = "1"

            proc = subprocess.Popen(
                [sys.executable, "-u", WORKER_PATH],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
            )
            try:
                voiced_b64 = base64.b64encode(
                    build_pcm16_wav_bytes(16000, 0.35, amplitude=7500)
                ).decode("ascii")
                silent_b64 = base64.b64encode(
                    build_pcm16_wav_bytes(16000, 0.35, amplitude=0)
                ).decode("ascii")

                requests = [
                    {"id": "req-1", "action": "health", "model": "gigaam-v3-e2e-ctc"},
                    {"id": "req-2", "action": "transcribe", "audioBase64": voiced_b64},
                    {"id": "req-3", "action": "transcribe", "audioBase64": silent_b64},
                    {"id": "req-4", "action": "transcribe", "audioBase64": voiced_b64},
                    {"id": "req-5", "action": "transcribe", "audioBase64": ""},
                    {"id": "req-6", "action": "transcribe", "audioBase64": voiced_b64},
                ]

                # Write ALL 6 lines in a single write and KEEP stdin OPEN!
                # A buffered readline() + select() bug would hang for 30s on req-2.
                batch_bytes = (
                    "\n".join(json.dumps(r) for r in requests) + "\n"
                ).encode("utf-8")

                started = time.monotonic()
                os.write(proc.stdin.fileno(), batch_bytes)

                stdout_fd = proc.stdout.fileno()
                raw_buf = bytearray()
                responses = []
                deadline = started + 2.0

                while len(responses) < len(requests):
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        self.fail(
                            f"Timed out waiting for all {len(requests)} responses "
                            f"(got {len(responses)}): {responses}"
                        )
                    ready, _, _ = select.select([stdout_fd], [], [], remaining)
                    if not ready:
                        continue
                    chunk = os.read(stdout_fd, 65536)
                    if not chunk:
                        break
                    raw_buf.extend(chunk)
                    while b"\n" in raw_buf:
                        nl = raw_buf.find(b"\n")
                        line = bytes(raw_buf[:nl]).decode("utf-8").strip()
                        del raw_buf[: nl + 1]
                        if line:
                            responses.append(json.loads(line))

                elapsed = time.monotonic() - started
                self.assertLess(elapsed, 2.0, f"Expected rapid completion < 2s, took {elapsed:.3f}s")
                self.assertEqual([r["id"] for r in responses], [r["id"] for r in requests])
                self.assertTrue(responses[0]["ok"])
                self.assertEqual(responses[1]["text"], "плюшкин проверь статус")
                self.assertEqual(responses[2]["text"], "")
                self.assertEqual(responses[3]["text"], "плюшкин проверь статус")
                self.assertFalse(responses[4]["ok"])
                self.assertEqual(responses[5]["text"], "плюшкин проверь статус")

                # Also verify partial/split JSONL write across two chunks on the same open pipe
                split_line_1 = json.dumps({"id": "req-7", "action": "transcribe", "audioBase64": voiced_b64}).encode("utf-8")
                split_line_2 = json.dumps({"id": "req-8", "action": "health"}).encode("utf-8")
                half = len(split_line_1) // 2
                os.write(proc.stdin.fileno(), split_line_1[:half])
                time.sleep(0.02)
                os.write(proc.stdin.fileno(), split_line_1[half:] + b"\n" + split_line_2 + b"\n")

                extra = []
                deadline2 = time.monotonic() + 2.0
                while len(extra) < 2:
                    remaining = deadline2 - time.monotonic()
                    self.assertGreater(remaining, 0, f"Timed out on split-chunk JSONL: {extra}")
                    ready, _, _ = select.select([stdout_fd], [], [], remaining)
                    if not ready:
                        continue
                    chunk = os.read(stdout_fd, 65536)
                    if not chunk:
                        break
                    raw_buf.extend(chunk)
                    while b"\n" in raw_buf:
                        nl = raw_buf.find(b"\n")
                        line = bytes(raw_buf[:nl]).decode("utf-8").strip()
                        del raw_buf[: nl + 1]
                        if line:
                            extra.append(json.loads(line))

                self.assertEqual([r["id"] for r in extra], ["req-7", "req-8"])

                # Now close stdin and expect clean exit
                proc.stdin.close()
                rc = proc.wait(timeout=2.0)
                self.assertEqual(rc, 0)
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=2.0)
                if proc.stdout:
                    proc.stdout.close()
                if proc.stderr:
                    proc.stderr.close()


if __name__ == "__main__":
    unittest.main()
