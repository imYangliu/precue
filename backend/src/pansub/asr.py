"""ASR engines (local Apple Silicon MLX Whisper + optional OpenAI API)."""

from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import io
import logging
import re
import time
import wave
from typing import Protocol

import numpy as np
from openai import AsyncOpenAI

from .config import AppConfig

logger = logging.getLogger(__name__)

# Common Whisper hallucinations on silence, applause, or background music
HALLUCINATION_EXACT = {
    "thank you",
    "thank you.",
    "thank you!",
    "thanks.",
    "thanks!",
    "thanks for watching",
    "thanks for watching.",
    "thanks for watching!",
    "thank you for watching",
    "thank you for watching.",
    "thank you for watching!",
    "please subscribe",
    "subscribe",
    "you",
    "you.",
    "bye",
    "bye.",
    "bye-bye.",
    "...",
    ".",
    "。",
    "谢谢",
    "谢谢。",
    "谢谢观看",
    "谢谢观看。",
    "感谢收看",
    "感谢观看",
    "请不吝点赞 订阅 转发 打赏支持明镜与点点栏目",
    "请不吝点赞订阅转发打赏支持明镜与点点栏目",
    "字幕由amara.org社区提供",
    "中文字幕由amara.org社区提供",
    "优优独播剧场",
}

HALLUCINATION_SUBSTRINGS = (
    "subtitles by",
    "amara.org",
    "明镜与点点",
    "优优独播剧场",
    "字幕志愿者",
    "mbc 뉴스",
)

_REPEAT_PHRASE_RE = re.compile(r"(.{2,24}?)(?:\s*\1){3,}", re.IGNORECASE)
_SPACE_RE = re.compile(r"\s+")


@dataclass
class TranscriptionResult:
    """Normalized output from any ASR provider."""

    text: str
    language: str
    no_speech_prob: float = 0.0
    avg_logprob: float = 0.0
    duration_ms: float = 0.0


def clean_transcript(
    text: str,
    *,
    no_speech_prob: float = 0.0,
    compression_ratio: float = 1.0,
) -> str:
    """Filter common Whisper silence hallucinations and degenerate loops."""
    cleaned = _SPACE_RE.sub(" ", text).strip()
    if not cleaned:
        return ""

    # Drop high no-speech probability segments
    if no_speech_prob > 0.72 and len(cleaned) < 40:
        return ""

    # Drop wildly repetitive decoding failures
    if compression_ratio > 2.6:
        return ""

    lower = cleaned.lower().strip(" .,!?;:\"'`~-–—。，！？；：“”‘’")
    if not lower:
        return ""

    if cleaned.lower() in HALLUCINATION_EXACT or lower in HALLUCINATION_EXACT:
        return ""

    for bad in HALLUCINATION_SUBSTRINGS:
        if bad in lower:
            return ""

    if _REPEAT_PHRASE_RE.search(cleaned):
        return ""

    return cleaned


class ASREngine(Protocol):
    """Protocol implemented by local and cloud ASR providers."""

    @property
    def status(self) -> str: ...

    async def warmup(self) -> None: ...

    async def transcribe(
        self,
        audio: np.ndarray,
        *,
        language: str = "auto",
        initial_prompt: str = "",
    ) -> TranscriptionResult: ...


class MLXWhisperASR:
    """Apple Silicon GPU-accelerated Whisper via mlx-whisper."""

    def __init__(self, model_name: str) -> None:
        self.model_name = model_name
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="mlx-asr")
        self._status = "idle"
        self._last_error: str | None = None

    @property
    def status(self) -> str:
        return self._status

    @property
    def last_error(self) -> str | None:
        return self._last_error

    async def warmup(self) -> None:
        """Download weights if needed and warm up MLX Metal kernels."""
        if self._status == "ready":
            return
        self._status = "loading"
        self._last_error = None
        loop = asyncio.get_running_loop()
        try:
            await loop.run_in_executor(self._executor, self._warmup_sync)
            self._status = "ready"
            logger.info("MLX Whisper model ready: %s", self.model_name)
        except Exception as exc:  # noqa: BLE001
            self._status = "error"
            self._last_error = str(exc)
            logger.exception("Failed to warm up MLX Whisper model %s", self.model_name)
            raise

    def _warmup_sync(self) -> None:
        import mlx_whisper

        silence = np.zeros(8000, dtype=np.float32)
        mlx_whisper.transcribe(
            silence,
            path_or_hf_repo=self.model_name,
            condition_on_previous_text=False,
            verbose=False,
        )

    async def transcribe(
        self,
        audio: np.ndarray,
        *,
        language: str = "auto",
        initial_prompt: str = "",
    ) -> TranscriptionResult:
        if audio.size == 0:
            return TranscriptionResult(text="", language="unknown")

        loop = asyncio.get_running_loop()
        return await loop.run_in_executor(
            self._executor,
            self._transcribe_sync,
            audio,
            language,
            initial_prompt,
        )

    def _transcribe_sync(
        self,
        audio: np.ndarray,
        language: str,
        initial_prompt: str,
    ) -> TranscriptionResult:
        import mlx_whisper

        t0 = time.perf_counter()
        if self._status != "ready":
            self._status = "loading"

        kwargs: dict[str, object] = {
            "path_or_hf_repo": self.model_name,
            "condition_on_previous_text": False,
            "temperature": 0.0,
            "verbose": False,
        }
        if language != "auto":
            kwargs["language"] = language
        if initial_prompt:
            kwargs["initial_prompt"] = initial_prompt[-200:]

        result = mlx_whisper.transcribe(audio.astype(np.float32, copy=False), **kwargs)
        self._status = "ready"

        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        segments = result.get("segments") or []

        kept_parts: list[str] = []
        max_no_speech = 0.0
        logprobs: list[float] = []

        if segments:
            for seg in segments:
                no_speech = float(seg.get("no_speech_prob", 0.0))
                comp_ratio = float(seg.get("compression_ratio", 1.0))
                max_no_speech = max(max_no_speech, no_speech)
                if "avg_logprob" in seg:
                    logprobs.append(float(seg["avg_logprob"]))
                piece = clean_transcript(
                    str(seg.get("text", "")),
                    no_speech_prob=no_speech,
                    compression_ratio=comp_ratio,
                )
                if piece:
                    kept_parts.append(piece)
            text = _SPACE_RE.sub(" ", " ".join(kept_parts)).strip()
        else:
            text = clean_transcript(str(result.get("text", "")))

        detected_lang = str(result.get("language") or language or "unknown")
        avg_lp = sum(logprobs) / len(logprobs) if logprobs else 0.0

        return TranscriptionResult(
            text=text,
            language=detected_lang,
            no_speech_prob=max_no_speech,
            avg_logprob=avg_lp,
            duration_ms=elapsed_ms,
        )

    def shutdown(self) -> None:
        self._executor.shutdown(wait=False)


class OpenAIWhisperASR:
    """Optional cloud ASR via OpenAI / OpenAI-compatible Audio Transcriptions API."""

    def __init__(self, model_name: str, api_key: str, base_url: str) -> None:
        self.model_name = model_name
        self.api_key = api_key
        self.base_url = base_url
        self._client = AsyncOpenAI(api_key=api_key or "missing-key", base_url=base_url)

    @property
    def status(self) -> str:
        return "ready" if self.api_key else "missing_api_key"

    async def warmup(self) -> None:
        return None

    async def transcribe(
        self,
        audio: np.ndarray,
        *,
        language: str = "auto",
        initial_prompt: str = "",
    ) -> TranscriptionResult:
        if audio.size == 0:
            return TranscriptionResult(text="", language="unknown")
        if not self.api_key:
            raise RuntimeError("OpenAI ASR API key is not configured.")

        t0 = time.perf_counter()
        wav_bytes = _float32_to_wav_bytes(audio, sample_rate=16000)

        kwargs: dict[str, object] = {
            "model": self.model_name,
            "file": ("chunk.wav", wav_bytes, "audio/wav"),
        }
        if language != "auto":
            kwargs["language"] = language
        if initial_prompt:
            kwargs["prompt"] = initial_prompt[-200:]

        resp = await self._client.audio.transcriptions.create(**kwargs)  # type: ignore[arg-type]
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        raw_text = getattr(resp, "text", "") or ""
        text = clean_transcript(raw_text)
        detected_lang = getattr(resp, "language", None) or language
        return TranscriptionResult(
            text=text,
            language=str(detected_lang),
            duration_ms=elapsed_ms,
        )


def _float32_to_wav_bytes(audio: np.ndarray, sample_rate: int = 16000) -> bytes:
    clipped = np.clip(audio, -1.0, 1.0)
    pcm16 = (clipped * 32767.0).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm16.tobytes())
    return buf.getvalue()


class ASRManager:
    """Manages active ASR engine lifecycle and hot-swapping on config changes."""

    def __init__(self, config: AppConfig) -> None:
        self._config = config
        self._engine: ASREngine | None = None
        self._engine_key: tuple[str, str, str, str] | None = None
        self._lock = asyncio.Lock()

    def _key_for(self, config: AppConfig) -> tuple[str, str, str, str]:
        if config.asr_provider == "openai":
            return (
                "openai",
                config.openai_asr_model,
                config.openai_asr_base_url,
                config.effective_openai_asr_api_key(),
            )
        return ("mlx", config.mlx_model, "", "")

    def get_engine(self, config: AppConfig | None = None) -> ASREngine:
        cfg = config or self._config
        key = self._key_for(cfg)
        if self._engine is None or self._engine_key != key:
            if isinstance(self._engine, MLXWhisperASR):
                self._engine.shutdown()
            if cfg.asr_provider == "openai":
                self._engine = OpenAIWhisperASR(
                    model_name=cfg.openai_asr_model,
                    api_key=cfg.effective_openai_asr_api_key(),
                    base_url=cfg.openai_asr_base_url,
                )
            else:
                self._engine = MLXWhisperASR(model_name=cfg.mlx_model)
            self._engine_key = key
            self._config = cfg
        return self._engine

    @property
    def status(self) -> str:
        if self._engine is None:
            return "idle"
        return self._engine.status

    @property
    def last_error(self) -> str | None:
        if isinstance(self._engine, MLXWhisperASR):
            return self._engine.last_error
        return None

    async def ensure_ready(self, config: AppConfig) -> ASREngine:
        async with self._lock:
            engine = self.get_engine(config)
            if engine.status == "idle":
                await engine.warmup()
            return engine
