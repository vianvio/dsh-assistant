#!/usr/bin/env python3
"""
mesh-speech-worker.py —— 通用个人算力网（Compute Mesh）听觉批处理执行器。

设计目标：
  - 100% 纯 Python 标准库（零第三方依赖），随星河启智 `sciverseDispatch` 作业动态下发到任意匹配节点执行。
  - 绝不在插件源码或任务 manifest 中写死个人服务器路径、硬件名或任何明文密钥。
  - 统一输出标准 `SpeechRefineEnvelope` / `VoiceprintEmbedResult` JSON 到 `--output`（如 `out/result.json`），
    由本机小助理通过 `collectArtifacts` 回收后强制执行 0-LLM 防幻觉守门与本机声纹主库裁决。

支持的通用执行适配器（`workerMode`）：
  1. `custom_command`  ：执行用户配置的节点本地命令模板（manifest.workerCommand 或节点环境变量 `DSH_MESH_SPEECH_CMD`），
                         支持 `{{manifest}}`、`{{audio}}`、`{{output}}`、`{{task}}` 占位符。
  2. `loopback_service`：调用该节点本机已运行的兼容 `ear-orchestrator` HTTP 语音服务（默认 `http://127.0.0.1:8100`
                         或 `manifest.workerEndpointUrl` / `DSH_EAR_LOCAL_URL`）；鉴权凭据严格从节点本地环境变量
                         或节点本地 `workerEnvFile` / `DSH_EAR_ENV_FILE` / `~/.config/dsh-assistant/ear-worker.env` 读取，绝不跨网传输。
  3. `openai_asr_api`  ：调用兼容 OpenAI `/v1/audio/transcriptions` 接口并归一化为标准精修信封。
  4. `local_python_asr`：无常驻服务时，自动检测节点本地已安装的 `faster_whisper` / `whisper` 直接在节点 GPU/CPU 推理。
  5. `auto`（默认）     ：按 `custom_command` → `loopback_service`（探活 `/v1/health`）→ `openai_asr_api` → `local_python_asr` 顺序择优执行。
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import mimetypes
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any


DEFAULT_LOOPBACK_URL = "http://127.0.0.1:8100"
DEFAULT_ENV_FILE = str(Path.home() / ".config" / "dsh-assistant" / "ear-worker.env")


def _load_env_file(path_str: str) -> dict[str, str]:
    out: dict[str, str] = {}
    p = Path(path_str).expanduser()
    if not path_str or not p.is_file():
        return out
    try:
        raw = p.read_text(encoding="utf-8").strip()
    except OSError:
        return out
    if not raw:
        return out
    if raw.startswith("{"):
        try:
            obj = json.loads(raw)
            if isinstance(obj, dict):
                for k, v in obj.items():
                    if v is not None:
                        out[str(k)] = str(v).strip()
                return out
        except json.JSONDecodeError:
            pass
    for line in raw.splitlines():
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        if s.startswith("export "):
            s = s[7:].strip()
        if "=" not in s:
            continue
        k, v = s.split("=", 1)
        k = k.strip()
        v = v.strip()
        if len(v) >= 2 and ((v[0] == '"' and v[-1] == '"') or (v[0] == "'" and v[-1] == "'")):
            v = v[1:-1]
        if k:
            out[k] = v
    return out


def _resolve_loopback_auth(manifest: dict[str, Any]) -> tuple[str, str]:
    env_candidates = [
        str(manifest.get("workerEnvFile") or "").strip(),
        str(os.environ.get("DSH_EAR_ENV_FILE") or "").strip(),
        DEFAULT_ENV_FILE,
    ]
    file_vals: dict[str, str] = {}
    for cand in env_candidates:
        if not cand:
            continue
        loaded = _load_env_file(cand)
        if loaded:
            file_vals = loaded
            break

    api_token = (
        str(os.environ.get("EAR_API_TOKEN") or "").strip()
        or str(file_vals.get("EAR_API_TOKEN") or file_vals.get("apiToken") or "").strip()
    )
    hmac_secret = (
        str(os.environ.get("EAR_HMAC_SECRET") or "").strip()
        or str(file_vals.get("EAR_HMAC_SECRET") or file_vals.get("hmacSecret") or "").strip()
    )
    return api_token, hmac_secret


def _sign_ear_headers(method: str, path: str, body_bytes: bytes | None, api_token: str, hmac_secret: str) -> dict[str, str]:
    headers: dict[str, str] = {}
    if api_token:
        headers["Authorization"] = f"Bearer {api_token}"
    if hmac_secret:
        ts = str(int(time.time()))
        clean_path = path.split("?", 1)[0]
        payload = f"{method.upper()}\n{clean_path}\n{ts}\n"
        if body_bytes:
            payload += hashlib.sha256(body_bytes).hexdigest()
        sig = hmac.new(hmac_secret.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()
        headers["X-Ear-Timestamp"] = ts
        headers["X-Ear-Signature"] = sig
    return headers


def _verify_ear_response(raw_body: bytes, resp_headers: Any, hmac_secret: str) -> None:
    if not hmac_secret:
        return
    ts = (resp_headers.get("X-Ear-Timestamp") or "").strip()
    sig = (resp_headers.get("X-Ear-Signature") or "").strip().lower()
    if not ts or not sig:
        return
    expected = hmac.new(
        hmac_secret.encode("utf-8"),
        f"{ts}\n".encode("utf-8") + raw_body,
        hashlib.sha256,
    ).hexdigest().lower()
    if not hmac.compare_digest(sig, expected):
        raise RuntimeError("Loopback speech service response HMAC verification failed")


def _encode_multipart(fields: dict[str, str], files: list[tuple[str, str, str, bytes]]) -> tuple[bytes, str]:
    boundary = f"----DshMeshSpeech{uuid.uuid4().hex}"
    chunks: list[bytes] = []
    for name, val in fields.items():
        chunks.append(f"--{boundary}\r\n".encode("utf-8"))
        chunks.append(f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode("utf-8"))
        chunks.append(str(val).encode("utf-8"))
        chunks.append(b"\r\n")
    for field_name, filename, content_type, data in files:
        safe_name = filename.replace('"', "_")
        chunks.append(f"--{boundary}\r\n".encode("utf-8"))
        chunks.append(
            f'Content-Disposition: form-data; name="{field_name}"; filename="{safe_name}"\r\n'.encode("utf-8")
        )
        chunks.append(f"Content-Type: {content_type}\r\n\r\n".encode("utf-8"))
        chunks.append(data)
        chunks.append(b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode("utf-8"))
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def _http_json(
    url: str,
    *,
    method: str = "GET",
    body: bytes | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 30.0,
    hmac_secret: str = "",
) -> dict[str, Any]:
    req = urllib.request.Request(url, data=body, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            _verify_ear_response(raw, resp.headers, hmac_secret)
            data = json.loads(raw.decode("utf-8"))
            if not isinstance(data, dict):
                raise RuntimeError(f"Expected JSON object from {url}")
            return data
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:400]
        raise RuntimeError(f"HTTP {exc.code} from {url}: {detail}") from exc


def _probe_loopback(base_url: str, timeout: float = 2.0) -> dict[str, Any] | None:
    try:
        data = _http_json(f"{base_url.rstrip('/')}/v1/health", timeout=timeout)
        if data.get("ok"):
            return data
    except Exception:
        return None
    return None


def _run_loopback_service(manifest: dict[str, Any], audio_path: Path, base_url: str) -> dict[str, Any]:
    task = str(manifest.get("task") or "deep_refine").strip()
    api_token, hmac_secret = _resolve_loopback_auth(manifest)
    raw_audio = audio_path.read_bytes()
    mime = mimetypes.guess_type(audio_path.name)[0] or "audio/ogg"
    base = base_url.rstrip("/")

    if task == "voiceprint_embed":
        body, ctype = _encode_multipart({}, [("audio", audio_path.name, mime, raw_audio)])
        headers = _sign_ear_headers("POST", "/v1/voiceprint/embed", raw_audio, api_token, hmac_secret)
        headers["Content-Type"] = ctype
        data = _http_json(
            f"{base}/v1/voiceprint/embed",
            method="POST",
            body=body,
            headers=headers,
            timeout=60.0,
            hmac_secret=hmac_secret,
        )
        data["workerAdapter"] = "loopback_service"
        return data

    meta = {
        "sourceId": str(manifest.get("sourceId") or ""),
        "language": str(manifest.get("language") or "zh"),
        "hotwords": list(manifest.get("hotwords") or [])[:128],
        "domainEntities": list(manifest.get("domainEntities") or [])[:200],
        "enableEnhance": manifest.get("enableEnhance", True) is not False,
        "enableSeparate": manifest.get("enableSeparate", True) is not False,
        "enableAlign": manifest.get("enableAlign", True) is not False,
        "enableRefineLlm": manifest.get("enableRefineLlm", True) is not False,
        "asrMode": str(manifest.get("asrMode") or "firered"),
    }
    body, ctype = _encode_multipart(
        {"meta": json.dumps(meta, ensure_ascii=False)},
        [("audio", audio_path.name, mime, raw_audio)],
    )
    headers = _sign_ear_headers("POST", "/v1/refine", raw_audio, api_token, hmac_secret)
    headers["Content-Type"] = ctype
    submit = _http_json(
        f"{base}/v1/refine",
        method="POST",
        body=body,
        headers=headers,
        timeout=60.0,
        hmac_secret=hmac_secret,
    )
    if submit.get("status") == "completed" and isinstance(submit.get("segments"), list):
        submit["workerAdapter"] = "loopback_service"
        return submit

    job_id = str(submit.get("jobId") or "").strip()
    if not job_id:
        raise RuntimeError(f"Loopback /v1/refine did not return a jobId: {submit}")

    timeout_sec = max(30.0, float(manifest.get("timeoutMs") or 600_000) / 1000.0)
    poll_sec = max(0.2, min(5.0, float(manifest.get("pollIntervalMs") or 1000) / 1000.0))
    deadline = time.monotonic() + timeout_sec
    poll_path = f"/v1/refine/{urllib.parse.quote(job_id, safe='')}"
    while time.monotonic() < deadline:
        time.sleep(poll_sec)
        poll_headers = _sign_ear_headers("GET", poll_path, None, api_token, hmac_secret)
        poll_data = _http_json(
            f"{base}{poll_path}",
            method="GET",
            headers=poll_headers,
            timeout=30.0,
            hmac_secret=hmac_secret,
        )
        st = str(poll_data.get("status") or "")
        if st == "completed":
            poll_data["workerAdapter"] = "loopback_service"
            return poll_data
        if st == "failed":
            raise RuntimeError(f"Loopback refine job {job_id} failed: {poll_data.get('error') or 'unknown'}")

    raise RuntimeError(f"Loopback refine job {job_id} timed out after {int(timeout_sec)}s")


def _run_openai_asr_api(manifest: dict[str, Any], audio_path: Path, endpoint_url: str) -> dict[str, Any]:
    task = str(manifest.get("task") or "deep_refine").strip()
    if task == "voiceprint_embed":
        raise RuntimeError("openai_asr_api adapter does not support voiceprint_embed")
    url = endpoint_url.rstrip("/")
    if not url.endswith("/audio/transcriptions"):
        url = f"{url}/v1/audio/transcriptions" if not url.endswith("/v1") else f"{url}/audio/transcriptions"
    api_key = str(os.environ.get("OPENAI_API_KEY") or os.environ.get("DSH_SPEECH_API_KEY") or "").strip()
    model = str(manifest.get("model") or os.environ.get("DSH_SPEECH_MODEL") or "whisper-1").strip()
    raw_audio = audio_path.read_bytes()
    mime = mimetypes.guess_type(audio_path.name)[0] or "audio/ogg"
    fields = {
        "model": model,
        "language": str(manifest.get("language") or "zh"),
        "response_format": "verbose_json",
    }
    hotwords = list(manifest.get("hotwords") or [])[:64]
    if hotwords:
        fields["prompt"] = "、".join(str(x) for x in hotwords)
    body, ctype = _encode_multipart(fields, [("file", audio_path.name, mime, raw_audio)])
    headers = {"Content-Type": ctype}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    data = _http_json(url, method="POST", body=body, headers=headers, timeout=300.0)
    raw_segs = data.get("segments") if isinstance(data.get("segments"), list) else []
    segments = []
    if raw_segs:
        for idx, seg in enumerate(raw_segs, 1):
            text = str(seg.get("text") or "").strip()
            if not text:
                continue
            segments.append({
                "index": idx,
                "trackId": "SPK_00",
                "startMs": int(round(float(seg.get("start") or 0) * 1000)),
                "endMs": int(round(float(seg.get("end") or 0) * 1000)),
                "rawText": text,
                "refinedText": text,
                "text": text,
                "asrEngine": f"openai-asr:{model}",
            })
    elif str(data.get("text") or "").strip():
        text = str(data.get("text")).strip()
        segments.append({
            "index": 1,
            "trackId": "SPK_00",
            "startMs": 0,
            "endMs": int(round(float(data.get("duration") or 0) * 1000)),
            "rawText": text,
            "refinedText": text,
            "text": text,
            "asrEngine": f"openai-asr:{model}",
        })
    return {
        "ok": True,
        "status": "completed",
        "sourceId": str(manifest.get("sourceId") or ""),
        "durationSec": data.get("duration"),
        "embeddingEngine": "none",
        "tracks": [],
        "segments": segments,
        "workerAdapter": "openai_asr_api",
    }


def _run_local_python_asr(manifest: dict[str, Any], audio_path: Path) -> dict[str, Any]:
    task = str(manifest.get("task") or "deep_refine").strip()
    if task == "voiceprint_embed":
        raise RuntimeError("local_python_asr fallback does not support voiceprint_embed")
    language = str(manifest.get("language") or "zh")
    hotwords = list(manifest.get("hotwords") or [])[:64]
    initial_prompt = "、".join(str(x) for x in hotwords) if hotwords else None
    t0 = time.monotonic()

    try:
        from faster_whisper import WhisperModel  # type: ignore

        model_name = str(manifest.get("model") or os.environ.get("DSH_MESH_WHISPER_MODEL") or "large-v3-turbo")
        device = "cuda" if os.environ.get("CUDA_VISIBLE_DEVICES", "0") != "" else "auto"
        try:
            model = WhisperModel(model_name, device=device, compute_type="float16")
        except Exception:
            model = WhisperModel(model_name, device="cpu", compute_type="int8")
        seg_iter, info = model.transcribe(str(audio_path), language=language, initial_prompt=initial_prompt)
        segments = []
        for idx, seg in enumerate(seg_iter, 1):
            text = str(getattr(seg, "text", "") or "").strip()
            if not text:
                continue
            segments.append({
                "index": idx,
                "trackId": "SPK_00",
                "startMs": int(round(float(getattr(seg, "start", 0.0)) * 1000)),
                "endMs": int(round(float(getattr(seg, "end", 0.0)) * 1000)),
                "rawText": text,
                "refinedText": text,
                "text": text,
                "asrEngine": f"faster-whisper:{model_name}",
            })
        return {
            "ok": True,
            "status": "completed",
            "sourceId": str(manifest.get("sourceId") or ""),
            "durationSec": getattr(info, "duration", None),
            "embeddingEngine": "none",
            "tracks": [],
            "segments": segments,
            "timings": {"totalSec": round(time.monotonic() - t0, 3)},
            "workerAdapter": "local_python_asr:faster_whisper",
        }
    except ImportError:
        pass

    try:
        import whisper  # type: ignore

        model_name = str(manifest.get("model") or os.environ.get("DSH_MESH_WHISPER_MODEL") or "base")
        model = whisper.load_model(model_name)
        res = model.transcribe(str(audio_path), language=language, initial_prompt=initial_prompt)
        segments = []
        for idx, seg in enumerate(res.get("segments") or [], 1):
            text = str(seg.get("text") or "").strip()
            if not text:
                continue
            segments.append({
                "index": idx,
                "trackId": "SPK_00",
                "startMs": int(round(float(seg.get("start") or 0.0) * 1000)),
                "endMs": int(round(float(seg.get("end") or 0.0) * 1000)),
                "rawText": text,
                "refinedText": text,
                "text": text,
                "asrEngine": f"openai-whisper:{model_name}",
            })
        return {
            "ok": True,
            "status": "completed",
            "sourceId": str(manifest.get("sourceId") or ""),
            "embeddingEngine": "none",
            "tracks": [],
            "segments": segments,
            "timings": {"totalSec": round(time.monotonic() - t0, 3)},
            "workerAdapter": "local_python_asr:whisper",
        }
    except ImportError:
        pass

    raise RuntimeError(
        "No compatible speech backend found on this compute node "
        "(tried loopback service, faster_whisper, whisper; configure workerEndpointUrl/workerEnvFile or DSH_MESH_SPEECH_CMD)."
    )


def _run_custom_command(cmd_template: str, manifest_path: Path, audio_path: Path, output_path: Path, task: str) -> dict[str, Any]:
    cmd = (
        cmd_template
        .replace("{{manifest}}", str(manifest_path))
        .replace("{{audio}}", str(audio_path))
        .replace("{{output}}", str(output_path))
        .replace("{{task}}", task)
    )
    proc = subprocess.run(cmd, shell=True, check=False, capture_output=True, text=True)
    if proc.returncode != 0:
        err_tail = (proc.stderr or proc.stdout or "").strip()[-500:]
        raise RuntimeError(f"Custom worker command failed (exit {proc.returncode}): {err_tail}")
    if output_path.is_file():
        data = json.loads(output_path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            data.setdefault("workerAdapter", "custom_command")
            return data
    if proc.stdout.strip().startswith("{"):
        data = json.loads(proc.stdout.strip())
        if isinstance(data, dict):
            data.setdefault("workerAdapter", "custom_command")
            return data
    raise RuntimeError("Custom worker command exited 0 but did not write valid JSON to output path or stdout")


def _write_json_atomic(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    tmp.replace(path)


def main() -> int:
    parser = argparse.ArgumentParser(description="Generic Compute Mesh speech worker")
    parser.add_argument("--manifest", required=True, help="Path to task manifest JSON")
    parser.add_argument("--output", required=True, help="Path to write normalized result JSON")
    args = parser.parse_args()

    manifest_path = Path(args.manifest).resolve()
    output_path = Path(args.output).resolve()
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    audio_rel = str(manifest.get("audioRelPath") or "").strip()
    audio_path = Path(audio_rel)
    if not audio_path.is_absolute():
        audio_path = (Path.cwd() / audio_rel).resolve()
    if not audio_path.is_file():
        raise FileNotFoundError(f"Staged audio file not found: {audio_path}")

    worker_mode = str(manifest.get("workerMode") or "auto").strip().lower()
    task = str(manifest.get("task") or "deep_refine").strip()
    custom_cmd = str(manifest.get("workerCommand") or os.environ.get("DSH_MESH_SPEECH_CMD") or "").strip()
    endpoint_url = str(manifest.get("workerEndpointUrl") or os.environ.get("DSH_EAR_LOCAL_URL") or DEFAULT_LOOPBACK_URL).strip()

    if worker_mode == "custom_command":
        if not custom_cmd:
            raise RuntimeError("workerMode=custom_command requires workerCommand or DSH_MESH_SPEECH_CMD")
        result = _run_custom_command(custom_cmd, manifest_path, audio_path, output_path, task)
    elif worker_mode == "loopback_service":
        result = _run_loopback_service(manifest, audio_path, endpoint_url)
    elif worker_mode == "openai_asr_api":
        result = _run_openai_asr_api(manifest, audio_path, endpoint_url)
    elif worker_mode == "local_python_asr":
        result = _run_local_python_asr(manifest, audio_path)
    else:
        # auto mode
        if custom_cmd:
            result = _run_custom_command(custom_cmd, manifest_path, audio_path, output_path, task)
        elif _probe_loopback(endpoint_url):
            result = _run_loopback_service(manifest, audio_path, endpoint_url)
        elif "/audio/transcriptions" in endpoint_url:
            result = _run_openai_asr_api(manifest, audio_path, endpoint_url)
        else:
            result = _run_local_python_asr(manifest, audio_path)

    _write_json_atomic(output_path, result)
    print(json.dumps({
        "ok": True,
        "task": task,
        "workerAdapter": result.get("workerAdapter", "unknown"),
        "segments": len(result.get("segments") or []) if isinstance(result.get("segments"), list) else 0,
        "tracks": len(result.get("tracks") or []) if isinstance(result.get("tracks"), list) else 0,
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"mesh-speech-worker error: {exc}", file=sys.stderr)
        raise SystemExit(1)
