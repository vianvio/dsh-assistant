#!/usr/bin/env python3
"""
Local Apple Silicon MLX ASR + Silero VAD v5 ONNX worker for dsh-assistant.

Supports two execution modes (zero PyTorch, zero cloud transcription quota):
  1. One-shot CLI (`--audio <file>`):
     - ffmpeg decodes input (.ogg/.mp3/.wav/.m4a) -> 16kHz mono float32 WAV
       with optional far-field loudness normalization (highpass=80Hz + dynaudnorm).
     - Silero VAD v5 (pure onnxruntime) strips long silence and packs speech chunks.
     - Apple Silicon MLX STT transcribes each speech chunk with L2 entity hotwords.
     - Emits a single machine-readable JSON object on stdout (all logs on stderr).
  2. Resident JSONL Server (`--server`):
     - Keeps Silero VAD v5 ONNX session resident (~2 MB RAM) and maintains stateful
       per-stream streaming VAD buffers for real-time 16kHz s16le mono PCM streams.
     - Lazily loads the MLX STT model on first utterance/file and reuses it across
       streaming segments and offline file requests (zero cold-start reload per segment).
     - Automatically unloads the MLX model & clears Metal cache after `--idle-unload-sec`
       of inactivity to avoid holding unified memory indefinitely.
"""

from __future__ import annotations

import argparse
import base64
import gc
import inspect
import json
import os
import select
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
import uuid
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf


DEFAULT_MODEL = "mlx-community/Fun-ASR-Nano-2512"
DEFAULT_HF_ENDPOINT = "https://hf-mirror.com"
DEFAULT_VAD_PATH = Path.home() / ".cache" / "dsh-assistant" / "models" / "silero_vad.onnx"
SILERO_VAD_REL_URL = "onnx-community/silero-vad/resolve/main/onnx/model.onnx"
DEFAULT_SPEAKER_MODEL_PATH = Path.home() / ".cache" / "dsh-assistant" / "models" / "3dspeaker_campplus_zh_en_16k.onnx"
SPEAKER_MODEL_REL_URL = "csukuangfj/speaker-embedding-models/resolve/main/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx"
MIN_VOICEPRINT_SEC = 1.2
MAX_SAMPLE_CLIP_SEC = 8.0
DEFAULT_IDLE_UNLOAD_SEC = 180.0


def log(msg: str) -> None:
    print(f"[local-asr] {msg}", file=sys.stderr, flush=True)


def emit_json_line(obj: dict[str, Any]) -> None:
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def ensure_vad_model(vad_path: Path, hf_endpoint: str) -> Path:
    if vad_path.is_file() and vad_path.stat().st_size > 500_000:
        return vad_path
    vad_path.parent.mkdir(parents=True, exist_ok=True)
    url = f"{hf_endpoint.rstrip('/')}/{SILERO_VAD_REL_URL}"
    log(f"Downloading Silero VAD v5 ONNX from {url} ...")
    tmp = vad_path.with_suffix(".onnx.part")
    urllib.request.urlretrieve(url, tmp)
    tmp.replace(vad_path)
    return vad_path


def decode_to_wav16k(
    audio_path: Path,
    out_wav: Path,
    *,
    start_sec: float | None = None,
    duration_sec: float | None = None,
    normalize: bool = True,
) -> float:
    ffmpeg = shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
    if not Path(ffmpeg).exists():
        raise RuntimeError("ffmpeg not found in PATH or /opt/homebrew/bin/ffmpeg")

    cmd = [ffmpeg, "-hide_banner", "-loglevel", "error", "-y"]
    if start_sec is not None and start_sec > 0:
        cmd += ["-ss", f"{start_sec:.3f}"]
    cmd += ["-i", str(audio_path)]
    if duration_sec is not None and duration_sec > 0:
        cmd += ["-t", f"{duration_sec:.3f}"]
    if normalize:
        # Clean low-frequency pocket/table rumble and boost quiet far-field speakers
        cmd += ["-af", "highpass=f=80,dynaudnorm=f=200:g=15:p=0.9:m=12"]
    cmd += ["-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(out_wav)]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg decode failed ({proc.returncode}): {proc.stderr.strip()}")
    info = sf.info(str(out_wav))
    return float(info.duration)


def create_vad_session(vad_onnx_path: Path) -> Any:
    import onnxruntime as ort

    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 2
    opts.inter_op_num_threads = 1
    return ort.InferenceSession(str(vad_onnx_path), sess_options=opts, providers=["CPUExecutionProvider"])


# ── Zero-PyTorch Speaker Voiceprint Extraction (ONNX CAM++ + Pure NumPy/SciPy Acoustic Fallback) ──

_MEL_BANK_CACHE: dict[tuple[int, int, int, float, float], np.ndarray] = {}


def _hz_to_mel(hz: np.ndarray | float) -> np.ndarray:
    return 2595.0 * np.log10(1.0 + np.asarray(hz, dtype=np.float64) / 700.0)


def _mel_to_hz(mel: np.ndarray | float) -> np.ndarray:
    return 700.0 * (10.0 ** (np.asarray(mel, dtype=np.float64) / 2595.0) - 1.0)


def _get_mel_filterbank(sr: int = 16000, n_fft: int = 512, n_mels: int = 80, fmin: float = 20.0, fmax: float = 7600.0) -> np.ndarray:
    key = (sr, n_fft, n_mels, fmin, fmax)
    cached = _MEL_BANK_CACHE.get(key)
    if cached is not None:
        return cached
    fmax = min(fmax, sr * 0.5)
    mel_pts = np.linspace(float(_hz_to_mel(fmin)), float(_hz_to_mel(fmax)), n_mels + 2)
    hz_pts = _mel_to_hz(mel_pts)
    bins = np.floor((n_fft + 1) * hz_pts / sr).astype(np.int32)
    fb = np.zeros((n_mels, n_fft // 2 + 1), dtype=np.float32)
    for m in range(1, n_mels + 1):
        left, center, right = int(bins[m - 1]), int(bins[m]), int(bins[m + 1])
        if center <= left:
            center = left + 1
        if right <= center:
            right = center + 1
        for k in range(left, min(center, fb.shape[1])):
            fb[m - 1, k] = (k - left) / float(center - left)
        for k in range(center, min(right, fb.shape[1])):
            fb[m - 1, k] = (right - k) / float(right - center)
    _MEL_BANK_CACHE[key] = fb
    return fb


def compute_fbank(wav_float32: np.ndarray, *, sr: int = 16000, n_mels: int = 80, frame_len: int = 400, frame_hop: int = 160, n_fft: int = 512) -> np.ndarray:
    """Pure numpy Kaldi-compatible log-mel FBANK with utterance CMN."""
    x = np.asarray(wav_float32, dtype=np.float32).reshape(-1)
    if x.size < frame_len:
        x = np.pad(x, (0, frame_len - x.size))
    # Pre-emphasis
    y = np.empty_like(x)
    y[0] = x[0]
    y[1:] = x[1:] - 0.97 * x[:-1]

    num_frames = 1 + (y.size - frame_len) // frame_hop
    if num_frames <= 0:
        return np.zeros((1, n_mels), dtype=np.float32)
    idx = np.arange(frame_len)[None, :] + np.arange(num_frames)[:, None] * frame_hop
    frames = y[idx]
    frames = frames - frames.mean(axis=1, keepdims=True)
    n = np.arange(frame_len, dtype=np.float32)
    povey = np.power(0.5 - 0.5 * np.cos(2.0 * np.pi * n / float(frame_len - 1)), 0.85).astype(np.float32)
    frames = frames * povey[None, :]

    spec = np.fft.rfft(frames, n=n_fft, axis=1)
    power = (spec.real * spec.real + spec.imag * spec.imag).astype(np.float32)
    fb = _get_mel_filterbank(sr=sr, n_fft=n_fft, n_mels=n_mels)
    mel = np.matmul(power, fb.T)
    log_mel = np.log(np.maximum(mel, 1e-10)).astype(np.float32)
    log_mel = log_mel - log_mel.mean(axis=0, keepdims=True)
    return log_mel


def _l2_normalize_vec(vec: np.ndarray) -> np.ndarray:
    v = np.asarray(vec, dtype=np.float32).reshape(-1)
    norm = float(np.linalg.norm(v))
    if not np.isfinite(norm) or norm <= 1e-12:
        return np.zeros_like(v)
    return v / norm


def extract_acoustic_embedding(wav_float32: np.ndarray, *, sr: int = 16000) -> list[float]:
    """Deterministic 64-dim zero-PyTorch acoustic speaker vector (MFCC + delta + spectral/pitch stats)."""
    from scipy.fft import dct

    x = np.asarray(wav_float32, dtype=np.float32).reshape(-1)
    if x.size < 400:
        x = np.pad(x, (0, 400 - x.size))
    # Remove DC and normalize peak/RMS gently
    x = x - float(np.mean(x))
    rms = float(np.sqrt(np.mean(x * x)) + 1e-8)
    x_norm = x / rms

    # 40-dim log-mel FBANK (un-centered for absolute formant envelope) + 20 MFCCs
    frame_len, frame_hop, n_fft = 400, 160, 512
    num_frames = max(1, 1 + (x_norm.size - frame_len) // frame_hop)
    if x_norm.size < frame_len:
        x_norm = np.pad(x_norm, (0, frame_len - x_norm.size))
    idx = np.arange(frame_len)[None, :] + np.arange(num_frames)[:, None] * frame_hop
    frames = x_norm[idx]
    win = np.hanning(frame_len).astype(np.float32)
    spec = np.fft.rfft(frames * win[None, :], n=n_fft, axis=1)
    mag = np.abs(spec).astype(np.float32) + 1e-8
    power = mag * mag

    fb40 = _get_mel_filterbank(sr=sr, n_fft=n_fft, n_mels=40, fmin=60.0, fmax=7600.0)
    log_mel = np.log(np.maximum(np.matmul(power, fb40.T), 1e-10))
    mfcc = dct(log_mel, type=2, axis=1, norm="ortho")[:, :20]
    mfcc_mean = mfcc.mean(axis=0)  # 20
    mfcc_std = mfcc.std(axis=0)    # 20

    if mfcc.shape[0] >= 3:
        delta = np.diff(mfcc[:, :12], axis=0)
        delta_std = delta.std(axis=0)  # 12
    else:
        delta_std = np.zeros(12, dtype=np.float32)

    # Spectral & pitch descriptors (12 dims)
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / sr).astype(np.float32)
    mag_sum = mag.sum(axis=1) + 1e-8
    centroid = (mag @ freqs) / mag_sum
    c_mean = float(centroid.mean()) / 4000.0
    c_std = float(centroid.std()) / 2000.0

    cumsum = np.cumsum(power, axis=1)
    rolloff_idx = np.argmax(cumsum >= 0.85 * cumsum[:, -1:], axis=1)
    rolloff = float(freqs[rolloff_idx].mean()) / 8000.0

    geo_mean = np.exp(np.mean(np.log(mag), axis=1))
    flatness = float(np.mean(geo_mean / (mag.mean(axis=1) + 1e-8)))
    zcr = float(np.mean(np.abs(np.diff(np.signbit(frames).astype(np.float32), axis=1))))

    # 4 sub-band energy ratios (80-300, 300-1000, 1000-3000, 3000-7600 Hz)
    total_pow = float(power.sum()) + 1e-8
    bands = [(80, 300), (300, 1000), (1000, 3000), (3000, 7600)]
    band_ratios = []
    for lo, hi in bands:
        mask = (freqs >= lo) & (freqs < hi)
        band_ratios.append(float(power[:, mask].sum()) / total_pow)

    # Pitch autocorrelation estimate (75Hz..400Hz -> lags 40..213 at 16kHz)
    ac_slice = x_norm[: min(x_norm.size, sr * 2)]
    min_lag = max(1, int(sr / 400))
    max_lag = min(ac_slice.size - 1, int(sr / 75))
    pitch_hz_norm = 0.0
    pitch_strength = 0.0
    if max_lag > min_lag + 4:
        fft_len = 1 << int(np.ceil(np.log2(ac_slice.size * 2)))
        ac_fft = np.fft.rfft(ac_slice, n=fft_len)
        ac = np.fft.irfft(ac_fft * np.conj(ac_fft), n=fft_len)[: max_lag + 1]
        ac0 = float(ac[0]) + 1e-8
        seg = ac[min_lag : max_lag + 1] / ac0
        best_i = int(np.argmax(seg))
        pitch_strength = float(np.clip(seg[best_i], 0.0, 1.0))
        pitch_hz = float(sr) / float(min_lag + best_i)
        pitch_hz_norm = (pitch_hz - 75.0) / 325.0

    log_rms = float(np.clip(np.log10(rms + 1e-6) / 3.0 + 1.0, -1.0, 2.0))
    extra = np.array(
        [c_mean, c_std, rolloff, flatness, zcr, *band_ratios, pitch_hz_norm, pitch_strength, log_rms],
        dtype=np.float32,
    )
    vec = np.concatenate([mfcc_mean, mfcc_std, delta_std, extra]).astype(np.float32)
    vec = _l2_normalize_vec(vec)
    return [round(float(v), 6) for v in vec]


def save_voice_sample_clip(
    wav_float32: np.ndarray,
    out_dir: Path | None,
    *,
    sr: int = 16000,
    prefix: str = "vp",
    max_sec: float = MAX_SAMPLE_CLIP_SEC,
) -> tuple[str | None, int, float]:
    """Saves a clean 1.2s..8s 16kHz mono PCM16 WAV clip around peak speech energy for owner audition."""
    x = np.asarray(wav_float32, dtype=np.float32).reshape(-1)
    if x.size == 0:
        return None, 0, 0.0
    rms = float(np.sqrt(np.mean(x * x)))
    dur_ms = int(round(x.size * 1000.0 / sr))
    if out_dir is None or (x.size / float(sr)) < MIN_VOICEPRINT_SEC:
        return None, dur_ms, round(rms, 5)

    max_samples = int(round(max_sec * sr))
    clip = x
    if x.size > max_samples:
        # Pick highest-energy 6s window inside long utterance so owner hears crisp speech
        win_samples = int(round(min(6.0, max_sec) * sr))
        step = max(1, int(0.5 * sr))
        best_start = 0
        best_energy = -1.0
        for st in range(0, x.size - win_samples + 1, step):
            seg = x[st : st + win_samples]
            en = float(np.mean(seg * seg))
            if en > best_energy:
                best_energy = en
                best_start = st
        clip = x[best_start : best_start + win_samples]
        rms = float(np.sqrt(max(best_energy, 0.0)))
        dur_ms = int(round(clip.size * 1000.0 / sr))

    try:
        out_dir.mkdir(parents=True, exist_ok=True)
        safe_prefix = "".join(ch if ch.isalnum() or ch in "_-" else "_" for ch in str(prefix))[:32] or "vp"
        fname = f"vs_{safe_prefix}_{int(time.time() * 1000)}_{uuid.uuid4().hex[:6]}.wav"
        dest = out_dir / fname
        sf.write(str(dest), np.clip(clip, -1.0, 1.0), sr, subtype="PCM_16")
        return str(dest), dur_ms, round(rms, 5)
    except Exception as exc:
        log(f"save_voice_sample_clip failed: {exc}")
        return None, dur_ms, round(rms, 5)


class SpeakerEmbedder:
    """Zero-PyTorch speaker embedder: prefers ONNX 3D-Speaker CAM++ and gracefully falls back to acoustic vector."""

    def __init__(
        self,
        *,
        model_path: Path = DEFAULT_SPEAKER_MODEL_PATH,
        hf_endpoint: str = DEFAULT_HF_ENDPOINT,
        auto_download: bool = True,
        min_sec: float = MIN_VOICEPRINT_SEC,
    ) -> None:
        self.model_path = Path(model_path).expanduser()
        self.hf_endpoint = hf_endpoint
        self.auto_download = auto_download
        self.min_sec = max(0.5, float(min_sec))
        self._sess: Any | None = None
        self._attempted_load = False
        self._engine = "acoustic-fallback-v1"
        self._input_name: str | None = None
        self._transpose_input = False

    @property
    def engine(self) -> str:
        return self._engine

    def _ensure_session(self) -> Any | None:
        if self._attempted_load:
            return self._sess
        self._attempted_load = True
        try:
            if not (self.model_path.is_file() and self.model_path.stat().st_size > 1_000_000):
                if self.auto_download and os.environ.get("DSH_ASSISTANT_DISABLE_VP_DOWNLOAD") != "1":
                    self.model_path.parent.mkdir(parents=True, exist_ok=True)
                    url = os.environ.get("DSH_ASSISTANT_SPEAKER_MODEL_URL") or f"{self.hf_endpoint.rstrip('/')}/{SPEAKER_MODEL_REL_URL}"
                    log(f"Downloading speaker ONNX model from {url} ...")
                    tmp = self.model_path.with_suffix(".onnx.part")
                    req = urllib.request.Request(url, headers={"User-Agent": "dsh-assistant/0.5"})
                    with urllib.request.urlopen(req, timeout=20) as resp, open(tmp, "wb") as fp:
                        shutil.copyfileobj(resp, fp)
                    if tmp.stat().st_size > 1_000_000:
                        tmp.replace(self.model_path)
                    else:
                        tmp.unlink(missing_ok=True)
            if self.model_path.is_file() and self.model_path.stat().st_size > 1_000_000:
                import onnxruntime as ort

                opts = ort.SessionOptions()
                opts.intra_op_num_threads = 2
                opts.inter_op_num_threads = 1
                sess = ort.InferenceSession(str(self.model_path), sess_options=opts, providers=["CPUExecutionProvider"])
                inp = sess.get_inputs()[0]
                self._input_name = inp.name
                # Detect (batch, 80, T) vs (batch, T, 80)
                shape = inp.shape
                if len(shape) == 3 and shape[1] == 80 and shape[2] != 80:
                    self._transpose_input = True
                self._sess = sess
                self._engine = "onnx-campplus"
                log(f"Speaker ONNX model loaded: {self.model_path.name} (input={inp.name}, shape={shape})")
        except Exception as exc:
            log(f"Speaker ONNX unavailable, falling back to acoustic embedding: {exc}")
            self._sess = None
            self._engine = "acoustic-fallback-v1"
        return self._sess

    def extract(self, wav_float32: np.ndarray, *, sr: int = 16000) -> tuple[list[float] | None, str]:
        x = np.asarray(wav_float32, dtype=np.float32).reshape(-1)
        if x.size < int(round(self.min_sec * sr)):
            return None, self._engine
        sess = self._ensure_session()
        if sess is not None and self._input_name is not None:
            try:
                fbank = compute_fbank(x, sr=sr, n_mels=80)
                inp = fbank.T[None, :, :] if self._transpose_input else fbank[None, :, :]
                outputs = sess.run(None, {self._input_name: inp.astype(np.float32)})
                emb = _l2_normalize_vec(np.asarray(outputs[0], dtype=np.float32).reshape(-1))
                if emb.size >= 32 and float(np.linalg.norm(emb)) > 0.5:
                    return [round(float(v), 6) for v in emb], self._engine
            except Exception as exc:
                log(f"Speaker ONNX inference error, using acoustic fallback: {exc}")
        return extract_acoustic_embedding(x, sr=sr), "acoustic-fallback-v1"


def run_silero_vad_v5(
    wav_float32: np.ndarray,
    vad_onnx_path: Path,
    *,
    sr: int = 16000,
    threshold: float = 0.30,
    neg_threshold: float = 0.15,
    min_speech_ms: int = 400,
    min_silence_ms: int = 450,
    pad_ms: int = 200,
    sess: Any | None = None,
) -> list[tuple[int, int]]:
    """Run Silero VAD v5 ONNX directly via onnxruntime (no PyTorch). Returns [(start_sample, end_sample)]."""
    if sess is None:
        sess = create_vad_session(vad_onnx_path)

    window = 512
    ctx_size = 64
    total = len(wav_float32)
    if total == 0:
        return []

    state = np.zeros((2, 1, 128), dtype=np.float32)
    context = np.zeros((1, ctx_size), dtype=np.float32)
    sr_arr = np.array(sr, dtype=np.int64)

    probs: list[float] = []
    for pos in range(0, total, window):
        chunk = wav_float32[pos : pos + window]
        if len(chunk) < window:
            chunk = np.pad(chunk, (0, window - len(chunk)), mode="constant")
        inp = np.concatenate([context, chunk.reshape(1, window)], axis=1)
        out, state = sess.run(None, {"input": inp, "state": state, "sr": sr_arr})
        probs.append(float(out[0, 0]))
        context = inp[:, -ctx_size:]

    min_speech_samples = int(sr * min_speech_ms / 1000)
    min_silence_samples = int(sr * min_silence_ms / 1000)
    pad_samples = int(sr * pad_ms / 1000)

    triggered = False
    temp_end = 0
    current_start = 0
    speeches: list[tuple[int, int]] = []

    for i, prob in enumerate(probs):
        cur_sample = i * window
        if prob >= threshold and temp_end:
            temp_end = 0
        if prob >= threshold and not triggered:
            triggered = True
            current_start = cur_sample
            continue
        if prob < neg_threshold and triggered:
            if not temp_end:
                temp_end = cur_sample
            if cur_sample - temp_end >= min_silence_samples:
                if temp_end - current_start >= min_speech_samples:
                    speeches.append((current_start, temp_end))
                triggered = False
                temp_end = 0

    if triggered:
        end_sample = total
        if end_sample - current_start >= min_speech_samples:
            speeches.append((current_start, end_sample))

    # Apply padding and merge overlapping padded spans
    padded: list[tuple[int, int]] = []
    for s, e in speeches:
        ps = max(0, s - pad_samples)
        pe = min(total, e + pad_samples)
        if padded and ps <= padded[-1][1]:
            padded[-1] = (padded[-1][0], max(padded[-1][1], pe))
        else:
            padded.append((ps, pe))
    return padded


def pack_vad_chunks(
    spans: list[tuple[int, int]],
    *,
    sr: int = 16000,
    max_chunk_sec: float = 25.0,
    merge_gap_sec: float = 1.2,
    min_chunk_sec: float = 0.6,
) -> list[tuple[int, int]]:
    """Pack nearby VAD spans into ASR-friendly chunks (<= max_chunk_sec) while respecting real pauses."""
    max_len = int(sr * max_chunk_sec)
    merge_gap = int(sr * merge_gap_sec)
    min_len = int(sr * min_chunk_sec)

    normalized: list[tuple[int, int]] = []
    for s, e in spans:
        cur = s
        while e - cur > max_len:
            normalized.append((cur, cur + max_len))
            cur += max_len
        if e - cur > 0:
            normalized.append((cur, e))

    packed: list[tuple[int, int]] = []
    for s, e in normalized:
        if packed and (s - packed[-1][1]) <= merge_gap and (e - packed[-1][0]) <= max_len:
            packed[-1] = (packed[-1][0], e)
        else:
            packed.append((s, e))

    return [(s, e) for s, e in packed if (e - s) >= min_len]


def normalize_stream_utterance(wav_f32: np.ndarray) -> np.ndarray:
    """Lightweight far-field normalization for streaming PCM utterances (no ffmpeg spawn)."""
    if wav_f32.size == 0:
        return wav_f32
    x = wav_f32.astype(np.float32, copy=True)
    x -= float(np.mean(x))
    rms = float(np.sqrt(np.mean(x * x)))
    if rms < 1e-4:
        return x
    gain = min(8.0, 0.08 / rms)
    if gain > 1.05:
        x *= gain
    peak = float(np.max(np.abs(x)))
    if peak > 0.98:
        x *= 0.98 / peak
    return x


class StreamingVadSession:
    """Incremental Silero VAD v5 endpoint detector for real-time 16kHz PCM streams."""

    def __init__(
        self,
        sess: Any,
        *,
        sr: int = 16000,
        threshold: float = 0.30,
        neg_threshold: float | None = None,
        min_speech_ms: int = 350,
        min_silence_ms: int = 500,
        pad_ms: int = 200,
        max_utterance_sec: float = 5.5,
        partial_interval_ms: int = 1200,
        language: str = "zh",
        hotwords: list[str] | None = None,
        context: str = "",
    ) -> None:
        self.sess = sess
        self.sr = sr
        self.window = 512
        self.ctx_size = 64
        self.threshold = float(threshold)
        self.neg_threshold = float(neg_threshold if neg_threshold is not None else max(0.10, threshold - 0.15))
        self.min_speech_samples = int(sr * min_speech_ms / 1000)
        self.min_silence_samples = int(sr * min_silence_ms / 1000)
        self.pad_samples = int(sr * pad_ms / 1000)
        self.max_utterance_samples = int(sr * max(2.5, max_utterance_sec))
        self.partial_interval_samples = int(sr * max(0, int(partial_interval_ms)) / 1000)

        self.language = language or "zh"
        self.hotwords = list(hotwords or [])
        self.context = context or ""

        self.state = np.zeros((2, 1, 128), dtype=np.float32)
        self.context_buf = np.zeros((1, self.ctx_size), dtype=np.float32)
        self.sr_arr = np.array(sr, dtype=np.int64)

        self.remainder = np.zeros(0, dtype=np.float32)
        self.preroll = np.zeros(0, dtype=np.float32)
        self.total_samples = 0

        self.triggered = False
        self.speech_start_sample = 0
        self.speech_chunks: list[np.ndarray] = []
        self.speech_samples = 0
        self.silence_samples = 0
        self.last_partial_samples = 0
        self.last_partial_text = ""
        self.seg_index = 0

    def skip_audio_ms(self, skipped_ms: float) -> int:
        """Advance sample timeline when fast-track drops stale backlog frames and reset half-built utterance."""
        advance = int(round(max(0.0, float(skipped_ms)) * self.sr / 1000.0))
        self.total_samples += advance
        self.state = np.zeros((2, 1, 128), dtype=np.float32)
        self.context_buf = np.zeros((1, self.ctx_size), dtype=np.float32)
        self.remainder = np.zeros(0, dtype=np.float32)
        self.preroll = np.zeros(0, dtype=np.float32)
        self.triggered = False
        self.speech_start_sample = self.total_samples
        self.speech_chunks = []
        self.speech_samples = 0
        self.silence_samples = 0
        self.last_partial_samples = 0
        self.last_partial_text = ""
        return int(round(self.total_samples * 1000 / self.sr))

    def maybe_partial_snapshot(self) -> tuple[int, int, int, np.ndarray] | None:
        """Return an in-progress speech snapshot every ~partial_interval_ms for livePartial streaming drafts."""
        if self.partial_interval_samples <= 0 or not self.triggered or not self.speech_chunks:
            return None
        min_partial_samples = max(self.min_speech_samples, int(self.sr * 0.8))
        if self.speech_samples < min_partial_samples:
            return None
        if (self.speech_samples - self.last_partial_samples) < self.partial_interval_samples:
            return None
        # Skip partial if forced max_utterance emission is imminent within 400ms
        if (self.max_utterance_samples - self.speech_samples) < int(self.sr * 0.4):
            return None
        audio = np.concatenate(self.speech_chunks)
        if audio.size < min_partial_samples:
            return None
        self.last_partial_samples = self.speech_samples
        start_ms = int(round(self.speech_start_sample * 1000 / self.sr))
        end_ms = int(round((self.speech_start_sample + audio.size) * 1000 / self.sr))
        return (self.seg_index, start_ms, end_ms, audio)

    def update_hotwords(self, hotwords: list[str] | None = None, context: str | None = None) -> None:
        if hotwords is not None:
            self.hotwords = [str(w).strip() for w in hotwords if str(w).strip()]
        if context is not None:
            self.context = str(context).strip()

    def feed(self, samples_f32: np.ndarray) -> list[tuple[int, int, np.ndarray]]:
        if samples_f32.size == 0:
            return []
        buf = np.concatenate([self.remainder, samples_f32]) if self.remainder.size else samples_f32
        n_full = (buf.size // self.window) * self.window
        self.remainder = buf[n_full:].copy()
        utterances: list[tuple[int, int, np.ndarray]] = []

        for pos in range(0, n_full, self.window):
            win = buf[pos : pos + self.window]
            inp = np.concatenate([self.context_buf, win.reshape(1, self.window)], axis=1)
            out, self.state = self.sess.run(None, {"input": inp, "state": self.state, "sr": self.sr_arr})
            prob = float(out[0, 0])
            self.context_buf = inp[:, -self.ctx_size:]

            win_start = self.total_samples
            self.total_samples += self.window

            if not self.triggered:
                if prob >= self.threshold:
                    self.triggered = True
                    self.silence_samples = 0
                    pre = self.preroll
                    self.speech_start_sample = max(0, win_start - pre.size)
                    self.speech_chunks = [pre, win.copy()] if pre.size else [win.copy()]
                    self.speech_samples = pre.size + win.size
                    self.preroll = np.zeros(0, dtype=np.float32)
                else:
                    if self.pad_samples > 0:
                        combined = np.concatenate([self.preroll, win]) if self.preroll.size else win.copy()
                        self.preroll = combined[-self.pad_samples:].copy()
            else:
                self.speech_chunks.append(win.copy())
                self.speech_samples += win.size
                if prob >= self.threshold:
                    self.silence_samples = 0
                elif prob < self.neg_threshold:
                    self.silence_samples += self.window

                hit_silence = self.silence_samples >= self.min_silence_samples
                hit_maxlen = self.speech_samples >= self.max_utterance_samples
                if hit_silence or hit_maxlen:
                    trim_samples = max(0, self.silence_samples - self.pad_samples) if hit_silence else 0
                    emitted = self._emit_current(trim_tail=trim_samples)
                    if emitted is not None:
                        utterances.append(emitted)
                    if hit_maxlen and not hit_silence:
                        # Continue active speech smoothly on next slice
                        self.triggered = True
                        self.speech_start_sample = self.total_samples
                        self.speech_chunks = []
                        self.speech_samples = 0
                        self.silence_samples = 0
                        self.last_partial_samples = 0
                        self.last_partial_text = ""
                    else:
                        self.triggered = False
                        self.speech_chunks = []
                        self.speech_samples = 0
                        self.silence_samples = 0
                        self.last_partial_samples = 0
                        self.last_partial_text = ""

        return utterances

    def flush(self) -> list[tuple[int, int, np.ndarray]]:
        if self.remainder.size > 0 and self.triggered:
            self.speech_chunks.append(self.remainder.copy())
            self.speech_samples += self.remainder.size
            self.total_samples += self.remainder.size
        self.remainder = np.zeros(0, dtype=np.float32)
        if not self.triggered:
            return []
        emitted = self._emit_current(trim_tail=0)
        self.triggered = False
        self.speech_chunks = []
        self.speech_samples = 0
        self.silence_samples = 0
        return [emitted] if emitted is not None else []

    def _emit_current(self, *, trim_tail: int) -> tuple[int, int, np.ndarray] | None:
        if not self.speech_chunks:
            return None
        audio = np.concatenate(self.speech_chunks)
        if trim_tail > 0 and trim_tail < audio.size:
            audio = audio[:-trim_tail]
        if audio.size < self.min_speech_samples:
            return None
        start_ms = int(round(self.speech_start_sample * 1000 / self.sr))
        end_ms = int(round((self.speech_start_sample + audio.size) * 1000 / self.sr))
        self.seg_index += 1
        self.last_partial_samples = 0
        self.last_partial_text = ""
        return (start_ms, end_ms, audio)


def load_hotwords_payload(path: str | None) -> tuple[list[str], str]:
    if not path:
        return [], ""
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    raw_hw = data.get("hotwords") if isinstance(data, dict) else data
    hotwords = [str(w).strip() for w in (raw_hw or []) if str(w).strip()]
    context = str(data.get("context") or "").strip() if isinstance(data, dict) else ""
    return hotwords, context


def transcribe_chunk_mlx(
    model: Any,
    sig_params: set[str],
    wav_slice: np.ndarray,
    *,
    language: str,
    hotwords: list[str],
    context: str,
) -> str:
    kwargs: dict[str, Any] = {"temperature": 0.0, "verbose": False}
    if "language" in sig_params and language:
        kwargs["language"] = language
    if "itn" in sig_params:
        kwargs["itn"] = True
    if hotwords and "hotwords" in sig_params:
        kwargs["hotwords"] = hotwords
    elif context and "context" in sig_params:
        kwargs["context"] = context
    elif context and "system_prompt" in sig_params:
        kwargs["system_prompt"] = context

    res = model.generate(wav_slice, **kwargs)
    if isinstance(res, list):
        res = res[0] if res else None
    text = getattr(res, "text", None) if res is not None else ""
    if text is None:
        text = str(res or "")
    return str(text).strip()


def clear_mlx_cache() -> None:
    try:
        import mlx.core as mx  # type: ignore

        if hasattr(mx, "clear_cache"):
            mx.clear_cache()
        elif hasattr(mx, "metal") and hasattr(mx.metal, "clear_cache"):
            mx.metal.clear_cache()
    except Exception:
        pass


class ResidentAsrServer:
    """Resident stdin/stdout JSONL ASR worker reusing loaded MLX model + Silero VAD with idle auto-unload."""

    def __init__(
        self,
        *,
        model_name: str,
        language: str,
        hf_endpoint: str,
        vad_model_path: Path,
        vad_threshold: float,
        max_chunk_sec: float,
        idle_unload_sec: float,
    ) -> None:
        self.model_name = model_name
        self.language = language
        self.hf_endpoint = hf_endpoint
        self.vad_model_path = ensure_vad_model(vad_model_path, hf_endpoint)
        self.vad_threshold = vad_threshold
        self.max_chunk_sec = max_chunk_sec
        self.idle_unload_sec = max(10.0, float(idle_unload_sec))

        self.vad_sess = create_vad_session(self.vad_model_path)
        self.speaker_embedder = SpeakerEmbedder(
            model_path=DEFAULT_SPEAKER_MODEL_PATH,
            hf_endpoint=hf_endpoint,
            auto_download=(os.environ.get("DSH_ASSISTANT_DISABLE_VP_DOWNLOAD") != "1"),
        )
        self.model: Any | None = None
        self.sig_params: set[str] = set()
        self.loaded_model_name: str | None = None
        self.last_infer_at: float = 0.0
        self.streams: dict[str, StreamingVadSession] = {}
        self.stream_sample_dirs: dict[str, Path | None] = {}

    def ensure_model(self, requested_model: str | None = None) -> tuple[Any, set[str], float]:
        target = (requested_model or self.model_name).strip() or self.model_name
        if self.model is not None and self.loaded_model_name == target:
            self.last_infer_at = time.monotonic()
            return self.model, self.sig_params, 0.0
        if self.model is not None and self.loaded_model_name != target:
            self.unload_model(reason=f"switch_model:{target}")

        from mlx_audio.stt import load as load_stt

        t_load = time.perf_counter()
        log(f"Loading resident MLX ASR model {target} ...")
        model = load_stt(target)
        load_sec = time.perf_counter() - t_load
        sig_params = set(inspect.signature(model.generate).parameters.keys())
        self.model = model
        self.sig_params = sig_params
        self.loaded_model_name = target
        self.last_infer_at = time.monotonic()
        log(f"Resident model loaded in {load_sec:.2f}s (hotwords_supported={'hotwords' in sig_params})")
        return model, sig_params, load_sec

    def unload_model(self, reason: str = "manual") -> bool:
        if self.model is None:
            return False
        log(f"Unloading MLX ASR model {self.loaded_model_name} (reason={reason})")
        self.model = None
        self.sig_params = set()
        self.loaded_model_name = None
        gc.collect()
        clear_mlx_cache()
        return True

    def maybe_idle_unload(self) -> None:
        if self.model is None or self.last_infer_at <= 0:
            return
        idle = time.monotonic() - self.last_infer_at
        if idle >= self.idle_unload_sec:
            self.unload_model(reason=f"idle_{int(idle)}s")

    def transcribe_utterances(
        self,
        stream: StreamingVadSession,
        utterances: list[tuple[int, int, np.ndarray]],
        *,
        requested_model: str | None = None,
        sample_dir: Path | None = None,
        stream_id: str = "stream",
    ) -> list[dict[str, Any]]:
        if not utterances:
            return []
        model, sig_params, _ = self.ensure_model(requested_model)
        out: list[dict[str, Any]] = []
        for start_ms, end_ms, audio in utterances:
            t0 = time.perf_counter()
            norm_audio = normalize_stream_utterance(audio)
            text = transcribe_chunk_mlx(
                model,
                sig_params,
                norm_audio,
                language=stream.language,
                hotwords=stream.hotwords,
                context=stream.context,
            )
            asr_sec = time.perf_counter() - t0
            self.last_infer_at = time.monotonic()
            if not text:
                continue
            emb, emb_engine = self.speaker_embedder.extract(norm_audio, sr=stream.sr)
            sample_path, sample_dur_ms, sample_rms = (
                save_voice_sample_clip(norm_audio, sample_dir, sr=stream.sr, prefix=f"{stream_id}_{start_ms}")
                if emb is not None
                else (None, max(0, end_ms - start_ms), 0.0)
            )
            seg_obj: dict[str, Any] = {
                "startMs": start_ms,
                "endMs": end_ms,
                "speaker": "发言人",
                "text": text,
                "asrSec": round(asr_sec, 3),
            }
            if emb is not None:
                seg_obj["speakerEmbedding"] = emb
                seg_obj["embeddingDim"] = len(emb)
                seg_obj["embeddingEngine"] = emb_engine
                seg_obj["sampleDurationMs"] = sample_dur_ms
                seg_obj["sampleRms"] = sample_rms
                if sample_path:
                    seg_obj["sampleAudioPath"] = sample_path
            out.append(seg_obj)
        return out

    def handle_transcribe_file(self, req: dict[str, Any]) -> dict[str, Any]:
        audio_path = Path(str(req.get("audioPath") or "")).expanduser().resolve()
        if not audio_path.is_file():
            raise FileNotFoundError(f"Audio file not found: {audio_path}")

        requested_model = str(req.get("model") or self.model_name).strip() or self.model_name
        language = str(req.get("language") or self.language).strip() or "zh"
        hotwords = [str(w).strip() for w in (req.get("hotwords") or []) if str(w).strip()]
        context = str(req.get("context") or "").strip()
        start_sec = req.get("startSec")
        duration_sec = req.get("durationSec")
        no_norm = bool(req.get("noNorm", False))
        vad_threshold = float(req.get("vadThreshold") or self.vad_threshold)
        max_chunk_sec = float(req.get("maxChunkSec") or self.max_chunk_sec)
        raw_sample_dir = str(req.get("voiceSampleDir") or "").strip()
        sample_dir = Path(raw_sample_dir).expanduser() if raw_sample_dir else None

        t_total = time.perf_counter()
        with tempfile.TemporaryDirectory(prefix="dsh_asr_") as tmpdir:
            wav_path = Path(tmpdir) / "audio16k.wav"
            t_dec = time.perf_counter()
            audio_sec = decode_to_wav16k(
                audio_path,
                wav_path,
                start_sec=float(start_sec) if start_sec is not None else None,
                duration_sec=float(duration_sec) if duration_sec is not None else None,
                normalize=not no_norm,
            )
            decode_sec = time.perf_counter() - t_dec

            wav_data, sr = sf.read(str(wav_path), dtype="float32")
            if wav_data.ndim > 1:
                wav_data = wav_data.mean(axis=1)

            t_vad = time.perf_counter()
            raw_spans = run_silero_vad_v5(
                wav_data,
                self.vad_model_path,
                sr=sr,
                threshold=vad_threshold,
                neg_threshold=max(0.10, vad_threshold - 0.15),
                sess=self.vad_sess,
            )
            chunks = pack_vad_chunks(raw_spans, sr=sr, max_chunk_sec=max_chunk_sec)
            vad_sec = time.perf_counter() - t_vad

            speech_sec = sum((e - s) / sr for s, e in chunks)
            silence_ratio = max(0.0, 1.0 - (speech_sec / audio_sec)) if audio_sec > 0 else 1.0
            base_ms = int(round((float(start_sec) if start_sec else 0.0) * 1000))

            segments: list[dict[str, Any]] = []
            load_sec = 0.0
            asr_sec = 0.0
            if chunks:
                model, sig_params, load_sec = self.ensure_model(requested_model)
                t_asr = time.perf_counter()
                prev_end_ms: int | None = None
                for s, e in chunks:
                    chunk_wav = wav_data[s:e]
                    start_ms = base_ms + int(round(s * 1000 / sr))
                    end_ms = base_ms + int(round(e * 1000 / sr))
                    text = transcribe_chunk_mlx(
                        model,
                        sig_params,
                        chunk_wav,
                        language=language,
                        hotwords=hotwords,
                        context=context,
                    )
                    self.last_infer_at = time.monotonic()
                    if not text:
                        continue
                    gap_before_ms = (start_ms - prev_end_ms) if prev_end_ms is not None else 0
                    prev_end_ms = end_ms
                    emb, emb_engine = self.speaker_embedder.extract(chunk_wav, sr=sr)
                    sample_path, sample_dur_ms, sample_rms = (
                        save_voice_sample_clip(chunk_wav, sample_dir, sr=sr, prefix=f"{audio_path.stem}_{start_ms}")
                        if emb is not None
                        else (None, max(0, end_ms - start_ms), 0.0)
                    )
                    seg_item: dict[str, Any] = {
                        "index": len(segments) + 1,
                        "startMs": start_ms,
                        "endMs": end_ms,
                        "gapBeforeMs": max(0, gap_before_ms),
                        "speaker": "发言人",
                        "text": text,
                    }
                    if emb is not None:
                        seg_item["speakerEmbedding"] = emb
                        seg_item["embeddingDim"] = len(emb)
                        seg_item["embeddingEngine"] = emb_engine
                        seg_item["sampleDurationMs"] = sample_dur_ms
                        seg_item["sampleRms"] = sample_rms
                        if sample_path:
                            seg_item["sampleAudioPath"] = sample_path
                    segments.append(seg_item)
                asr_sec = time.perf_counter() - t_asr

            total_sec = time.perf_counter() - t_total
            rtf_audio = (asr_sec / audio_sec) if audio_sec > 0 else 0.0
            rtf_speech = (asr_sec / speech_sec) if speech_sec > 0 else 0.0
            speed_audio = (audio_sec / asr_sec) if asr_sec > 0 else 0.0

            return {
                "ok": True,
                "engine": "mlx-audio-resident",
                "model": requested_model,
                "audioPath": str(audio_path),
                "audioDurationMs": int(round(audio_sec * 1000)),
                "speechDurationMs": int(round(speech_sec * 1000)),
                "silenceRatio": round(silence_ratio, 4),
                "chunkCount": len(chunks),
                "hotwordsUsed": hotwords,
                "segmentCount": len(segments),
                "charCount": sum(len(s["text"]) for s in segments),
                "timings": {
                    "decodeSec": round(decode_sec, 3),
                    "vadSec": round(vad_sec, 3),
                    "modelLoadSec": round(load_sec, 3),
                    "asrSec": round(asr_sec, 3),
                    "totalSec": round(total_sec, 3),
                    "rtfAudio": round(rtf_audio, 4),
                    "rtfSpeech": round(rtf_speech, 4),
                    "realtimeSpeedX": round(speed_audio, 2),
                },
                "segments": segments,
            }

    def handle_request(self, req: dict[str, Any]) -> tuple[dict[str, Any], bool]:
        req_id = req.get("id")
        cmd = str(req.get("cmd") or "").strip()

        if cmd == "ping":
            idle_sec = round(time.monotonic() - self.last_infer_at, 2) if self.model is not None and self.last_infer_at > 0 else 0.0
            return (
                {
                    "id": req_id,
                    "ok": True,
                    "pong": True,
                    "model": self.loaded_model_name or self.model_name,
                    "modelLoaded": self.model is not None,
                    "activeStreams": len(self.streams),
                    "idleSec": idle_sec,
                },
                False,
            )

        if cmd == "stream_open":
            stream_id = str(req.get("streamId") or "").strip()
            if not stream_id:
                raise ValueError("stream_open requires streamId")
            raw_sample_dir = str(req.get("voiceSampleDir") or "").strip()
            self.stream_sample_dirs[stream_id] = Path(raw_sample_dir).expanduser() if raw_sample_dir else None
            raw_partial_ms = req.get("partialIntervalMs")
            partial_interval_ms = 1200 if raw_partial_ms is None else max(0, int(raw_partial_ms))
            self.streams[stream_id] = StreamingVadSession(
                self.vad_sess,
                sr=int(req.get("sampleRate") or 16000),
                threshold=float(req.get("vadThreshold") or self.vad_threshold),
                min_speech_ms=int(req.get("minSpeechMs") or 350),
                min_silence_ms=int(req.get("minSilenceMs") or 500),
                pad_ms=int(req.get("padMs") or 200),
                max_utterance_sec=float(req.get("maxUtteranceSec") or 5.5),
                partial_interval_ms=partial_interval_ms,
                language=str(req.get("language") or self.language),
                hotwords=[str(w).strip() for w in (req.get("hotwords") or []) if str(w).strip()],
                context=str(req.get("context") or "").strip(),
            )
            return ({"id": req_id, "ok": True, "streamId": stream_id, "activeStreams": len(self.streams)}, False)

        if cmd == "stream_skip":
            stream_id = str(req.get("streamId") or "").strip()
            stream = self.streams.get(stream_id)
            if stream is None:
                return ({"id": req_id, "ok": True, "streamId": stream_id, "skipped": False}, False)
            total_audio_ms = stream.skip_audio_ms(float(req.get("skippedMs") or 0.0))
            return ({"id": req_id, "ok": True, "streamId": stream_id, "skipped": True, "totalAudioMs": total_audio_ms}, False)

        if cmd == "stream_pcm":
            stream_id = str(req.get("streamId") or "").strip()
            stream = self.streams.get(stream_id)
            if stream is None:
                raise KeyError(f"Unknown streamId: {stream_id}")
            if "hotwords" in req or "context" in req:
                stream.update_hotwords(req.get("hotwords"), req.get("context"))
            b64 = str(req.get("pcmBase64") or "")
            raw = base64.b64decode(b64) if b64 else b""
            # Ensure even byte count for int16
            if len(raw) % 2 == 1:
                raw = raw[:-1]
            samples = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0 if raw else np.zeros(0, dtype=np.float32)
            utterances = stream.feed(samples)
            segments = self.transcribe_utterances(
                stream,
                utterances,
                requested_model=req.get("model"),
                sample_dir=self.stream_sample_dirs.get(stream_id),
                stream_id=stream_id,
            )
            partial_obj: dict[str, Any] | None = None
            if not segments:
                snap = stream.maybe_partial_snapshot()
                if snap is not None:
                    p_seg_idx, p_start_ms, p_end_ms, p_audio = snap
                    model, sig_params, _ = self.ensure_model(req.get("model"))
                    t_p0 = time.perf_counter()
                    p_text = transcribe_chunk_mlx(
                        model,
                        sig_params,
                        normalize_stream_utterance(p_audio),
                        language=stream.language,
                        hotwords=stream.hotwords,
                        context=stream.context,
                    )
                    p_sec = time.perf_counter() - t_p0
                    self.last_infer_at = time.monotonic()
                    if p_text and p_text != stream.last_partial_text:
                        stream.last_partial_text = p_text
                        partial_obj = {
                            "type": "partial",
                            "streamId": stream_id,
                            "segIndex": p_seg_idx,
                            "startMs": p_start_ms,
                            "endMs": p_end_ms,
                            "text": p_text,
                            "latencyMs": int(round(p_sec * 1000)),
                            "asrEngine": "mlx-audio",
                        }
            return (
                {
                    "id": req_id,
                    "ok": True,
                    "streamId": stream_id,
                    "speechActive": stream.triggered,
                    "modelLoaded": self.model is not None,
                    "segments": segments,
                    "partial": partial_obj,
                    "partials": [partial_obj] if partial_obj is not None else [],
                },
                False,
            )

        if cmd == "stream_flush":
            stream_id = str(req.get("streamId") or "").strip()
            stream = self.streams.get(stream_id)
            if stream is None:
                raise KeyError(f"Unknown streamId: {stream_id}")
            utterances = stream.flush()
            segments = self.transcribe_utterances(
                stream,
                utterances,
                requested_model=req.get("model"),
                sample_dir=self.stream_sample_dirs.get(stream_id),
                stream_id=stream_id,
            )
            return (
                {
                    "id": req_id,
                    "ok": True,
                    "streamId": stream_id,
                    "modelLoaded": self.model is not None,
                    "segments": segments,
                },
                False,
            )

        if cmd == "stream_close":
            stream_id = str(req.get("streamId") or "").strip()
            stream = self.streams.pop(stream_id, None)
            sample_dir = self.stream_sample_dirs.pop(stream_id, None)
            if stream is None:
                return ({"id": req_id, "ok": True, "streamId": stream_id, "segments": [], "alreadyClosed": True}, False)
            utterances = stream.flush()
            segments = self.transcribe_utterances(
                stream,
                utterances,
                requested_model=req.get("model"),
                sample_dir=sample_dir,
                stream_id=stream_id,
            )
            return (
                {
                    "id": req_id,
                    "ok": True,
                    "streamId": stream_id,
                    "modelLoaded": self.model is not None,
                    "activeStreams": len(self.streams),
                    "segments": segments,
                },
                False,
            )

        if cmd == "extract_voiceprint":
            audio_path_raw = str(req.get("audioPath") or "").strip()
            if not audio_path_raw:
                raise ValueError("extract_voiceprint requires audioPath")
            wav_data, sr = sf.read(str(Path(audio_path_raw).expanduser().resolve()), dtype="float32")
            if wav_data.ndim > 1:
                wav_data = wav_data.mean(axis=1)
            emb, engine = self.speaker_embedder.extract(wav_data, sr=sr)
            sample_dir_raw = str(req.get("voiceSampleDir") or "").strip()
            sample_path, dur_ms, rms = save_voice_sample_clip(
                wav_data,
                Path(sample_dir_raw).expanduser() if sample_dir_raw else None,
                sr=sr,
                prefix=Path(audio_path_raw).stem,
            )
            return (
                {
                    "id": req_id,
                    "ok": True,
                    "embedding": emb,
                    "embeddingDim": len(emb) if emb else 0,
                    "embeddingEngine": engine,
                    "durationMs": dur_ms or int(round(len(wav_data) * 1000.0 / sr)),
                    "rms": rms,
                    "sampleAudioPath": sample_path,
                },
                False,
            )

        if cmd == "transcribe_file":
            res = self.handle_transcribe_file(req)
            res["id"] = req_id
            return (res, False)

        if cmd == "unload":
            unloaded = self.unload_model(reason="rpc")
            return ({"id": req_id, "ok": True, "unloaded": unloaded, "modelLoaded": self.model is not None}, False)

        if cmd == "shutdown":
            self.streams.clear()
            self.unload_model(reason="shutdown")
            return ({"id": req_id, "ok": True, "shutdown": True}, True)

        raise ValueError(f"Unknown server command: {cmd}")

    def serve_forever(self) -> int:
        emit_json_line(
            {
                "ok": True,
                "event": "ready",
                "protocol": 1,
                "model": self.model_name,
                "vadLoaded": True,
                "idleUnloadSec": self.idle_unload_sec,
            }
        )
        stdin_fd = sys.stdin.fileno()
        while True:
            self.maybe_idle_unload()
            try:
                ready, _, _ = select.select([stdin_fd], [], [], 5.0)
            except (ValueError, OSError):
                break
            if not ready:
                continue
            line = sys.stdin.readline()
            if not line:
                # Parent closed stdin -> exit cleanly
                break
            trimmed = line.strip()
            if not trimmed:
                continue
            req_id = None
            try:
                req = json.loads(trimmed)
                if not isinstance(req, dict):
                    raise ValueError("Request must be a JSON object")
                req_id = req.get("id")
                resp, should_exit = self.handle_request(req)
                emit_json_line(resp)
                if should_exit:
                    break
            except Exception as exc:
                log(f"server request error: {exc}")
                emit_json_line({"id": req_id, "ok": False, "error": str(exc)})
        self.unload_model(reason="eof")
        return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Local MLX ASR + Silero VAD worker")
    parser.add_argument("--server", action="store_true", help="Run as resident stdin/stdout JSONL ASR server")
    parser.add_argument("--idle-unload-sec", type=float, default=DEFAULT_IDLE_UNLOAD_SEC, help="Idle seconds before unloading MLX model")
    parser.add_argument("--audio", default=None, help="Path to audio file (.ogg/.mp3/.wav/.m4a)")
    parser.add_argument("--model", default=DEFAULT_MODEL, help="MLX STT model repo or local path")
    parser.add_argument("--language", default="zh", help="Language hint (default: zh)")
    parser.add_argument("--hotwords-json", default=None, help="JSON file containing {hotwords, context}")
    parser.add_argument("--hf-endpoint", default=None, help="HuggingFace mirror endpoint")
    parser.add_argument("--vad-model", default=str(DEFAULT_VAD_PATH), help="Silero VAD v5 ONNX path")
    parser.add_argument("--vad-threshold", type=float, default=0.30, help="Silero VAD speech threshold")
    parser.add_argument("--max-chunk-sec", type=float, default=25.0, help="Max speech chunk seconds")
    parser.add_argument("--start-sec", type=float, default=None, help="Optional slice start offset (seconds)")
    parser.add_argument("--duration-sec", type=float, default=None, help="Optional slice duration (seconds)")
    parser.add_argument("--no-norm", action="store_true", help="Disable ffmpeg dynaudnorm preprocessing")
    parser.add_argument("--vad-only", action="store_true", help="Only run VAD and report speech windows")
    parser.add_argument("--voice-sample-dir", default=None, help="Directory to save 3-8s WAV clips for voiceprint audition")
    parser.add_argument("--extract-voiceprint", action="store_true", help="Extract zero-PyTorch speaker embedding JSON for --audio and exit")
    args = parser.parse_args()

    hf_endpoint = args.hf_endpoint or os.environ.get("HF_ENDPOINT") or DEFAULT_HF_ENDPOINT
    os.environ["HF_ENDPOINT"] = hf_endpoint
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

    if args.server:
        server = ResidentAsrServer(
            model_name=args.model,
            language=args.language,
            hf_endpoint=hf_endpoint,
            vad_model_path=Path(args.vad_model).expanduser(),
            vad_threshold=args.vad_threshold,
            max_chunk_sec=args.max_chunk_sec,
            idle_unload_sec=args.idle_unload_sec,
        )
        return server.serve_forever()

    if not args.audio:
        parser.error("either --server or --audio is required")

    audio_path = Path(args.audio).expanduser().resolve()
    if not audio_path.is_file():
        raise FileNotFoundError(f"Audio file not found: {audio_path}")

    if args.extract_voiceprint:
        wav_data, sr = sf.read(str(audio_path), dtype="float32")
        if wav_data.ndim > 1:
            wav_data = wav_data.mean(axis=1)
        embedder = SpeakerEmbedder(hf_endpoint=hf_endpoint, auto_download=(os.environ.get("DSH_ASSISTANT_DISABLE_VP_DOWNLOAD") != "1"))
        emb, engine = embedder.extract(wav_data, sr=sr)
        sample_dir = Path(args.voice_sample_dir).expanduser() if args.voice_sample_dir else None
        sample_path, dur_ms, rms = save_voice_sample_clip(wav_data, sample_dir, sr=sr, prefix=audio_path.stem)
        print(json.dumps({
            "ok": True,
            "embedding": emb,
            "embeddingDim": len(emb) if emb else 0,
            "embeddingEngine": engine,
            "durationMs": dur_ms,
            "rms": rms,
            "sampleAudioPath": sample_path,
        }, ensure_ascii=False))
        return 0

    hotwords, context = load_hotwords_payload(args.hotwords_json)
    t_total = time.perf_counter()

    with tempfile.TemporaryDirectory(prefix="dsh_asr_") as tmpdir:
        wav_path = Path(tmpdir) / "audio16k.wav"
        t_dec = time.perf_counter()
        audio_sec = decode_to_wav16k(
            audio_path,
            wav_path,
            start_sec=args.start_sec,
            duration_sec=args.duration_sec,
            normalize=not args.no_norm,
        )
        decode_sec = time.perf_counter() - t_dec
        log(f"Decoded {audio_sec:.1f}s audio in {decode_sec:.2f}s (norm={not args.no_norm})")

        wav_data, sr = sf.read(str(wav_path), dtype="float32")
        if wav_data.ndim > 1:
            wav_data = wav_data.mean(axis=1)

        t_vad = time.perf_counter()
        vad_path = ensure_vad_model(Path(args.vad_model).expanduser(), hf_endpoint)
        raw_spans = run_silero_vad_v5(
            wav_data,
            vad_path,
            sr=sr,
            threshold=args.vad_threshold,
            neg_threshold=max(0.10, args.vad_threshold - 0.15),
        )
        chunks = pack_vad_chunks(raw_spans, sr=sr, max_chunk_sec=args.max_chunk_sec)
        vad_sec = time.perf_counter() - t_vad

        speech_sec = sum((e - s) / sr for s, e in chunks)
        silence_ratio = max(0.0, 1.0 - (speech_sec / audio_sec)) if audio_sec > 0 else 1.0
        log(
            f"VAD done in {vad_sec:.2f}s: {len(chunks)} chunks, "
            f"speech={speech_sec:.1f}s/{audio_sec:.1f}s (silence stripped {silence_ratio*100:.1f}%)"
        )

        base_ms = int(round((args.start_sec or 0.0) * 1000))
        if args.vad_only:
            out = {
                "ok": True,
                "mode": "vad_only",
                "audioPath": str(audio_path),
                "audioDurationMs": int(round(audio_sec * 1000)),
                "speechDurationMs": int(round(speech_sec * 1000)),
                "silenceRatio": round(silence_ratio, 4),
                "chunkCount": len(chunks),
                "chunks": [
                    {
                        "index": i + 1,
                        "startMs": base_ms + int(round(s * 1000 / sr)),
                        "endMs": base_ms + int(round(e * 1000 / sr)),
                    }
                    for i, (s, e) in enumerate(chunks)
                ],
                "timings": {
                    "decodeSec": round(decode_sec, 3),
                    "vadSec": round(vad_sec, 3),
                    "totalSec": round(time.perf_counter() - t_total, 3),
                },
            }
            print(json.dumps(out, ensure_ascii=False))
            return 0

        segments: list[dict[str, Any]] = []
        load_sec = 0.0
        asr_sec = 0.0
        if chunks:
            from mlx_audio.stt import load as load_stt

            t_load = time.perf_counter()
            log(f"Loading MLX ASR model {args.model} (hotwords={len(hotwords)}) ...")
            model = load_stt(args.model)
            load_sec = time.perf_counter() - t_load
            sig_params = set(inspect.signature(model.generate).parameters.keys())
            log(f"Model loaded in {load_sec:.2f}s (hotwords_supported={'hotwords' in sig_params})")

            t_asr = time.perf_counter()
            embedder = SpeakerEmbedder(hf_endpoint=hf_endpoint, auto_download=(os.environ.get("DSH_ASSISTANT_DISABLE_VP_DOWNLOAD") != "1"))
            sample_dir = Path(args.voice_sample_dir).expanduser() if args.voice_sample_dir else None
            prev_end_ms: int | None = None
            for idx, (s, e) in enumerate(chunks, 1):
                chunk_wav = wav_data[s:e]
                start_ms = base_ms + int(round(s * 1000 / sr))
                end_ms = base_ms + int(round(e * 1000 / sr))
                text = transcribe_chunk_mlx(
                    model,
                    sig_params,
                    chunk_wav,
                    language=args.language,
                    hotwords=hotwords,
                    context=context,
                )
                if not text:
                    continue
                gap_before_ms = (start_ms - prev_end_ms) if prev_end_ms is not None else 0
                prev_end_ms = end_ms
                emb, emb_engine = embedder.extract(chunk_wav, sr=sr)
                sample_path, sample_dur_ms, sample_rms = (
                    save_voice_sample_clip(chunk_wav, sample_dir, sr=sr, prefix=f"{audio_path.stem}_{start_ms}")
                    if emb is not None
                    else (None, max(0, end_ms - start_ms), 0.0)
                )
                seg_item: dict[str, Any] = {
                    "index": len(segments) + 1,
                    "startMs": start_ms,
                    "endMs": end_ms,
                    "gapBeforeMs": max(0, gap_before_ms),
                    "speaker": "发言人",
                    "text": text,
                }
                if emb is not None:
                    seg_item["speakerEmbedding"] = emb
                    seg_item["embeddingDim"] = len(emb)
                    seg_item["embeddingEngine"] = emb_engine
                    seg_item["sampleDurationMs"] = sample_dur_ms
                    seg_item["sampleRms"] = sample_rms
                    if sample_path:
                        seg_item["sampleAudioPath"] = sample_path
                segments.append(seg_item)
                if idx % 10 == 0 or idx == len(chunks):
                    log(f"Transcribed {idx}/{len(chunks)} chunks ({len(segments)} non-empty segments)")
            asr_sec = time.perf_counter() - t_asr

        total_sec = time.perf_counter() - t_total
        rtf_audio = (asr_sec / audio_sec) if audio_sec > 0 else 0.0
        rtf_speech = (asr_sec / speech_sec) if speech_sec > 0 else 0.0
        speed_audio = (audio_sec / asr_sec) if asr_sec > 0 else 0.0

        result = {
            "ok": True,
            "engine": "mlx-audio",
            "model": args.model,
            "audioPath": str(audio_path),
            "audioDurationMs": int(round(audio_sec * 1000)),
            "speechDurationMs": int(round(speech_sec * 1000)),
            "silenceRatio": round(silence_ratio, 4),
            "chunkCount": len(chunks),
            "hotwordsUsed": hotwords,
            "segmentCount": len(segments),
            "charCount": sum(len(s["text"]) for s in segments),
            "timings": {
                "decodeSec": round(decode_sec, 3),
                "vadSec": round(vad_sec, 3),
                "modelLoadSec": round(load_sec, 3),
                "asrSec": round(asr_sec, 3),
                "totalSec": round(total_sec, 3),
                "rtfAudio": round(rtf_audio, 4),
                "rtfSpeech": round(rtf_speech, 4),
                "realtimeSpeedX": round(speed_audio, 2),
            },
            "segments": segments,
        }
        print(json.dumps(result, ensure_ascii=False))
        return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        log(f"ERROR: {exc}")
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        raise SystemExit(1)
