"""Streaming audio segmentation, incremental ASR, and async translation pipeline."""

from __future__ import annotations

import asyncio
from collections import deque
from collections.abc import Awaitable, Callable
import logging
import time
from typing import Any

import numpy as np

from .asr import ASREngine
from .config import AppConfig, SourceLanguage
from .translator import ContextualTranslator, is_mostly_chinese
from .vad import AdaptiveEnergyVAD, find_best_split_index

logger = logging.getLogger(__name__)

SAMPLE_RATE = 16000
PRE_ROLL_MS = 300
MIN_SPEECH_MS = 450
MIN_PARTIAL_MS = 750
SENTENCE_END_CHARS = (".", "?", "!", "。", "？", "！")


class StreamingSession:
    """Per-tab real-time streaming STT + Chinese translation pipeline."""

    def __init__(
        self,
        config: AppConfig,
        asr_provider: Callable[[], ASREngine],
        emit: Callable[[dict[str, Any]], Awaitable[None]],
        *,
        language: SourceLanguage | None = None,
        translate: bool | None = None,
    ) -> None:
        # Keep explicit WebSocket settings & provider snapshot isolated from other tabs' /config updates.
        self._overrides: dict[str, Any] = {
            "translation_preset": config.translation_preset,
            "translation_base_url": config.translation_base_url,
            "translation_model": config.translation_model,
            "translation_api_key": config.translation_api_key,
            "glossary_prompt": config.glossary_prompt,
        }
        if language is not None:
            self._overrides["source_language"] = language
        if translate is not None:
            self._overrides["translation_enabled"] = translate
        config = config.model_copy(update=self._overrides)
        self._config = config
        self._asr_provider = asr_provider
        self._emit = emit

        self._vad = AdaptiveEnergyVAD(
            sample_rate=SAMPLE_RATE,
            base_threshold=config.vad_threshold,
        )
        self._translator = ContextualTranslator(config)

        # Audio buffers
        self._pre_roll: deque[np.ndarray] = deque(maxlen=max(1, PRE_ROLL_MS // 100))
        self._speech_chunks: list[np.ndarray] = []
        self._speech_start_ms = 0
        self._speech_samples = 0
        self._speech_active = False
        self._silence_ms = 0.0

        # Segment tracking
        self._segment_id = 1
        self._last_partial_time = 0.0
        self._last_partial_samples = 0
        self._last_partial_text = ""
        self._last_partial_lang = "auto"
        self._recent_prompt_tail = ""
        self._last_vad_emit_time = 0.0

        # Async coordination
        self._asr_lock = asyncio.Lock()
        self._partial_task: asyncio.Task[None] | None = None
        self._background_tasks: set[asyncio.Task[None]] = set()
        self._pending_final_tasks: deque[asyncio.Task[None]] = deque()
        self._closed = False

    def update_config(self, config: AppConfig) -> None:
        config = config.model_copy(update=self._overrides)
        self._config = config
        self._vad.base_threshold = config.vad_threshold
        self._translator.update_config(config)

    def reset_context(self) -> None:
        self._recent_prompt_tail = ""
        self._translator.clear_history()

    async def feed_pcm16(self, pcm_bytes: bytes) -> None:
        """Ingest a 16kHz mono signed 16-bit PCM frame from the browser extension."""
        if self._closed or not pcm_bytes:
            return
        # Ensure even byte count for int16 view
        valid_len = len(pcm_bytes) - (len(pcm_bytes) % 2)
        if valid_len == 0:
            return

        samples_i16 = np.frombuffer(pcm_bytes[:valid_len], dtype=np.int16)
        frame = samples_i16.astype(np.float32) / 32768.0
        frame_ms = (frame.size / SAMPLE_RATE) * 1000.0

        vad_res = self._vad.analyze(frame)

        now = time.monotonic()
        if now - self._last_vad_emit_time >= 0.18:
            self._last_vad_emit_time = now
            await self._emit(
                {
                    "type": "vad",
                    "speaking": vad_res.is_speech,
                    "level": round(min(1.0, vad_res.rms * 8.0), 3),
                }
            )

        if not self._speech_active:
            if vad_res.is_speech:
                self._speech_active = True
                self._silence_ms = 0.0
                if self._pre_roll:
                    for pre in self._pre_roll:
                        self._speech_chunks.append(pre)
                        self._speech_samples += pre.size
                    self._pre_roll.clear()
                self._speech_chunks.append(frame)
                self._speech_samples += frame.size
                self._speech_start_ms = round(time.time() * 1000 - self._speech_samples * 1000 / SAMPLE_RATE)
                self._last_partial_time = now
            else:
                self._pre_roll.append(frame)
            return

        # Currently inside active speech
        self._speech_chunks.append(frame)
        self._speech_samples += frame.size

        if vad_res.is_speech:
            self._silence_ms = 0.0
        else:
            self._silence_ms += frame_ms

        speech_ms = (self._speech_samples / SAMPLE_RATE) * 1000.0
        max_ms = self._config.max_segment_sec * 1000.0

        # 1) Pause commit
        if self._silence_ms >= self._config.silence_commit_ms:
            if speech_ms >= MIN_SPEECH_MS:
                await self._commit_current(force_split=False)
            else:
                self._clear_speech_buffer()
            return

        # 2) Max segment duration split at lowest-energy point near the tail
        if speech_ms >= max_ms:
            await self._commit_current(force_split=True)
            return

        # 3) Periodic incremental partial hypothesis (skip partials when finals are backlogged)
        partial_interval_s = self._config.partial_interval_ms / 1000.0
        if (
            speech_ms >= MIN_PARTIAL_MS
            and (now - self._last_partial_time) >= partial_interval_s
            and (self._partial_task is None or self._partial_task.done())
            and len(self._pending_final_tasks) <= 1
        ):
            self._last_partial_time = now
            snapshot = np.concatenate(self._speech_chunks)
            seg_id = self._segment_id
            self._partial_task = self._spawn(self._run_partial(seg_id, snapshot))

    async def flush(self) -> None:
        """Commit any remaining audio in the active buffer (called on Stop)."""
        speech_ms = (self._speech_samples / SAMPLE_RATE) * 1000.0
        if self._speech_active and speech_ms >= MIN_SPEECH_MS:
            await self._commit_current(force_split=False)
        else:
            self._clear_speech_buffer()

    async def close(self) -> None:
        self._closed = True
        tasks: list[asyncio.Task[None]] = []
        if self._partial_task and not self._partial_task.done():
            self._partial_task.cancel()
            tasks.append(self._partial_task)
        for task in list(self._background_tasks):
            if not task.done():
                task.cancel()
                tasks.append(task)
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._background_tasks.clear()
        self._pending_final_tasks.clear()
        await self._translator.aclose()

    def _spawn(self, coro: Awaitable[None], *, is_final: bool = False) -> asyncio.Task[None]:
        task = asyncio.create_task(coro)
        self._background_tasks.add(task)
        task.add_done_callback(self._background_tasks.discard)
        if is_final:
            # Bound queued final ASR tasks so slow hardware never accumulates unbounded audio RAM
            while len(self._pending_final_tasks) >= 4:
                stale = self._pending_final_tasks.popleft()
                if not stale.done():
                    stale.cancel()
            self._pending_final_tasks.append(task)
            task.add_done_callback(lambda t: self._pending_final_tasks.remove(t) if t in self._pending_final_tasks else None)
        return task

    def _clear_speech_buffer(self) -> None:
        self._speech_chunks.clear()
        self._speech_samples = 0
        self._speech_active = False
        self._silence_ms = 0.0
        self._last_partial_samples = 0
        self._last_partial_text = ""
        self._last_partial_lang = "auto"

    def _build_initial_prompt(self) -> str:
        parts: list[str] = []
        if self._config.glossary_prompt.strip():
            parts.append(self._config.glossary_prompt.strip())
        if self._recent_prompt_tail:
            parts.append(self._recent_prompt_tail)
        return " ".join(parts).strip()

    async def _run_partial(self, seg_id: int, audio: np.ndarray) -> None:
        try:
            async with self._asr_lock:
                if self._closed or seg_id != self._segment_id:
                    return
                engine = self._asr_provider()
                res = await engine.transcribe(
                    audio,
                    language=self._config.source_language,
                    initial_prompt=self._build_initial_prompt(),
                )
            if self._closed or seg_id != self._segment_id:
                return
            if not res.text:
                return

            self._last_partial_samples = audio.size
            self._last_partial_text = res.text
            self._last_partial_lang = res.language

            await self._emit(
                {
                    "type": "partial",
                    "id": seg_id,
                    "text": res.text,
                    "language": res.language,
                    "asr_ms": round(res.duration_ms),
                }
            )

            # Optional fast partial translation for long live sentences
            if (
                self._config.translate_partials
                and self._config.translation_enabled
                and len(res.text) >= 12
                and not is_mostly_chinese(res.text, res.language, self._config.source_language)
            ):
                self._spawn(self._translate_partial(seg_id, res.text, res.language))

            # Early sentence-boundary commit for smoother cadence on long utterances
            audio_sec = audio.size / SAMPLE_RATE
            if audio_sec >= 4.0 and res.text.endswith(SENTENCE_END_CHARS) and self._silence_ms >= 220:
                await self._commit_current(force_split=False)
        except asyncio.CancelledError:
            return
        except Exception as exc:  # noqa: BLE001
            logger.exception("Partial ASR error")
            await self._emit({"type": "error", "message": f"识别出错: {exc}"})

    async def _translate_partial(self, seg_id: int, text: str, lang: str) -> None:
        res = await self._translator.translate(
            text,
            detected_language=lang,
            record_history=False,
        )
        if not self._closed and seg_id == self._segment_id and res.translation:
            await self._emit(
                {
                    "type": "translation_delta",
                    "id": seg_id,
                    "translation": res.translation,
                    "is_partial": True,
                }
            )

    async def _commit_current(self, *, force_split: bool) -> None:
        if not self._speech_chunks:
            self._clear_speech_buffer()
            return

        full_audio = np.concatenate(self._speech_chunks)
        tail_audio: np.ndarray | None = None

        if force_split:
            split_idx = find_best_split_index(full_audio, sample_rate=SAMPLE_RATE)
            if 0 < split_idx < full_audio.size:
                commit_audio = full_audio[:split_idx]
                tail_audio = full_audio[split_idx:]
            else:
                commit_audio = full_audio
        else:
            commit_audio = full_audio

        seg_id = self._segment_id
        self._segment_id += 1

        # Reuse cached partial if audio barely grew since the last partial (<250ms)
        cached_text = self._last_partial_text
        cached_lang = self._last_partial_lang
        can_reuse = (
            not force_split
            and bool(cached_text)
            and self._last_partial_samples > 0
            and abs(commit_audio.size - self._last_partial_samples) <= int(SAMPLE_RATE * 0.25)
        )

        tail_ms = tail_audio.size * 1000 / SAMPLE_RATE if tail_audio is not None else 0
        end_ms = round(time.time() * 1000 - tail_ms)
        start_ms = min(self._speech_start_ms, end_ms)

        # Reset buffer (keeping carried-over tail on forced split)
        self._clear_speech_buffer()
        if tail_audio is not None and tail_audio.size > 0:
            self._speech_start_ms = end_ms
            self._speech_chunks.append(tail_audio)
            self._speech_samples = tail_audio.size
            self._speech_active = True
            self._last_partial_time = time.monotonic()

        self._spawn(
            self._finalize_segment(
                seg_id=seg_id,
                audio=commit_audio,
                start_ms=start_ms,
                end_ms=end_ms,
                reused_text=cached_text if can_reuse else None,
                reused_lang=cached_lang,
            ),
            is_final=True,
        )

    async def _finalize_segment(
        self,
        *,
        seg_id: int,
        audio: np.ndarray,
        start_ms: int,
        end_ms: int,
        reused_text: str | None,
        reused_lang: str,
    ) -> None:
        try:
            asr_ms = 0.0
            if reused_text is not None:
                text = reused_text
                lang = reused_lang
            else:
                async with self._asr_lock:
                    if self._closed:
                        return
                    engine = self._asr_provider()
                    res = await engine.transcribe(
                        audio,
                        language=self._config.source_language,
                        initial_prompt=self._build_initial_prompt(),
                    )
                text = res.text
                lang = res.language
                asr_ms = res.duration_ms

            if self._closed:
                return

            if not text:
                # Clear stale partial bubble if final turned out to be noise
                await self._emit({"type": "discard", "id": seg_id})
                return

            asr_done = max(end_ms, round(time.time() * 1000))
            timing = dict(speech_start_ms=start_ms, speech_end_ms=end_ms, asr_done_ms=asr_done)
            first_delta = None

            def translation_timing(done: int) -> dict[str, int]:
                return {
                    **timing,
                    "asr_ms": asr_done - end_ms,
                    "trans_first_delta_ms": first_delta or done,
                    "trans_done_ms": done,
                    "e2e_from_start_ms": done - start_ms,
                    "e2e_from_end_ms": done - end_ms,
                }

            # Update short prompt tail for Whisper continuity
            self._recent_prompt_tail = text[-120:]
            already_zh = is_mostly_chinese(text, lang, self._config.source_language)
            needs_translation = self._config.translation_enabled and not already_zh

            await self._emit(
                {
                    **timing,
                    "type": "final",
                    "id": seg_id,
                    "text": text,
                    "language": lang,
                    "already_chinese": already_zh,
                    "needs_translation": needs_translation,
                    "asr_ms": round(asr_ms),
                    "timestamp": time.time(),
                }
            )

            if not needs_translation:
                await self._emit(
                    {
                        **translation_timing(asr_done),
                        "type": "translation_final",
                        "id": seg_id,
                        "translation": text if already_zh else "",
                        "skipped": True,
                        "latency_ms": 0,
                    }
                )
                return

            async def on_delta(partial_zh: str) -> None:
                nonlocal first_delta
                if partial_zh and first_delta is None:
                    first_delta = max(asr_done, round(time.time() * 1000))
                if not self._closed:
                    await self._emit(
                        {
                            "type": "translation_delta",
                            "id": seg_id,
                            "translation": partial_zh,
                            "is_partial": False,
                        }
                    )

            tr = await self._translator.translate(
                text,
                detected_language=lang,
                record_history=True,
                on_delta=on_delta,
            )
            if self._closed:
                return

            if tr.error:
                await self._emit(
                    {
                        "type": "translation_error",
                        "id": seg_id,
                        "message": tr.error,
                    }
                )
            else:
                await self._emit(
                    {
                        **translation_timing(max(first_delta or asr_done, round(time.time() * 1000))),
                        "type": "translation_final",
                        "id": seg_id,
                        "translation": tr.translation,
                        "skipped": tr.skipped,
                        "latency_ms": round(tr.latency_ms),
                    }
                )
        except asyncio.CancelledError:
            return
        except Exception as exc:  # noqa: BLE001
            logger.exception("Finalize segment error")
            await self._emit({"type": "error", "message": f"处理字幕段出错: {exc}"})
