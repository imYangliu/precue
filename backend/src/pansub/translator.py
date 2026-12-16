"""Real-time contextual Chinese translator using OpenAI-compatible APIs."""

from __future__ import annotations

import asyncio
from collections import deque
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
import json
import logging
import re
import time

import httpx
from openai import AsyncOpenAI

from .config import SHARED_DIR, AppConfig

logger = logging.getLogger(__name__)


SHARED_SYSTEM_PROMPT = json.loads(
    (SHARED_DIR / "prompts.json").read_text(encoding="utf-8")
)["immersiveSubtitleSystemPrompt"].strip()
if not SHARED_SYSTEM_PROMPT:
    raise ValueError("Empty subtitle prompt")


_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U000323af]")
_OTHER_SCRIPT = re.compile(r"[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]")
_LATIN_WORD_RE = re.compile(r"[A-Za-z]+")


def is_mostly_chinese(text: str, detected_language: str = "auto", source_language: str = "auto") -> bool:
    """Keep this shortcut in sync with PanSubPipeline.isMostlyChineseText."""
    if source_language != "auto":
        return source_language == "zh"
    hint = (detected_language or "auto").lower().replace("_", "-").split("-")[0]
    if hint not in ("zh", "auto", "unknown", "und", "chinese", "cmn"):
        return False
    if not text.strip():
        return True
    han = len(_CJK_RE.findall(text))
    if not han or _OTHER_SCRIPT.search(text):
        return False
    rest = _CJK_RE.sub("", text)
    if any(c.isalpha() and not c.isascii() for c in rest):
        return False
    latin = _LATIN_WORD_RE.findall(text)
    return not latin or (han >= 4 and len(latin) <= 2 and sum(map(len, latin)) <= 8)


@dataclass
class TranslationResult:
    """Output of translating one subtitle segment."""

    translation: str
    skipped: bool = False
    latency_ms: float = 0.0
    error: str | None = None


class ContextualTranslator:
    """Translates multilingual live utterances into natural Chinese subtitles.

    Supports OpenAI Platform, ChatECNU, Koboldcpp (HY-MT2-7B), llama-server,
    Ollama, or any OpenAI-compatible `/v1/chat/completions` endpoint.
    """

    def __init__(self, config: AppConfig, max_concurrency: int = 2) -> None:
        self._config = config
        self._history: deque[tuple[str, str]] = deque(maxlen=max(0, config.context_window))
        self._semaphore = asyncio.Semaphore(max_concurrency)
        self._client: AsyncOpenAI | None = None
        self._client_key: tuple[str, str] | None = None
        self._http_client: httpx.AsyncClient | None = None

    def update_config(self, config: AppConfig) -> None:
        provider_changed = (
            config.translation_preset != self._config.translation_preset
            or config.translation_base_url.rstrip("/") != self._config.translation_base_url.rstrip("/")
        )
        self._config = config
        if provider_changed:
            self._history.clear()
        if self._history.maxlen != max(0, config.context_window):
            self._history = deque(self._history, maxlen=max(0, config.context_window))

    def clear_history(self) -> None:
        self._history.clear()

    async def aclose(self) -> None:
        if self._client is not None:
            try:
                await self._client.close()
            except Exception:
                pass
            self._client = None
            self._client_key = None
        if self._http_client is not None:
            try:
                await self._http_client.aclose()
            except Exception:
                pass
            self._http_client = None

    def _get_http_client(self) -> httpx.AsyncClient:
        if self._http_client is None or self._http_client.is_closed:
            self._http_client = httpx.AsyncClient(timeout=12.0)
        return self._http_client

    def _get_client(self) -> AsyncOpenAI:
        api_key = self._config.effective_translation_api_key()
        base_url = self._config.translation_base_url.strip()
        key = (base_url, api_key)
        if self._client is None or self._client_key != key:
            self._client = AsyncOpenAI(
                api_key=api_key or "local-no-key-required",
                base_url=base_url,
                timeout=20.0,
            )
            self._client_key = key
        return self._client

    def _is_hymt_model(self) -> bool:
        name = self._config.translation_model.lower()
        return "hy-mt" in name or "hunyuan-mt" in name

    def _build_messages(self, text: str) -> list[dict[str, str]]:
        # Dedicated prompt format for Tencent HY-MT2-7B / HY-MT1.5-7B
        if self._is_hymt_model():
            glossary_part = ""
            if self._config.glossary_prompt.strip():
                glossary_part = f"参考术语表：{self._config.glossary_prompt.strip()}\n"
            context_part = ""
            if self._history:
                ctx_lines = [f"{src} => {tgt}" for src, tgt in list(self._history)[-3:]]
                context_part = "参考前文语境（仅作术语连贯参考，不要重复翻译前文）：\n" + "\n".join(ctx_lines) + "\n\n"
            user_prompt = (
                f"{glossary_part}{context_part}"
                "将以下直播字幕内容翻译为自然流畅的简体中文，注意只需要输出翻译后的中文结果，不要额外解释：\n\n"
                f"{text}"
            )
            return [{"role": "user", "content": user_prompt}]

        # General LLM prompt (OpenAI / ChatECNU / Qwen / DeepSeek) loaded from shared/prompts.json
        system_content = SHARED_SYSTEM_PROMPT
        if self._config.glossary_prompt.strip():
            system_content += f"\n\n【本场直播专属术语表与背景提示】\n{self._config.glossary_prompt.strip()}"

        messages: list[dict[str, str]] = [{"role": "system", "content": system_content}]

        # Include recent bilingual context pairs for consistent live translation
        for prev_src, prev_tgt in self._history:
            messages.append({"role": "user", "content": prev_src})
            messages.append({"role": "assistant", "content": prev_tgt})

        messages.append({"role": "user", "content": text})
        return messages

    async def translate(
        self,
        text: str,
        *,
        detected_language: str = "auto",
        record_history: bool = True,
        on_delta: Callable[[str], Awaitable[None]] | None = None,
    ) -> TranslationResult:
        """Translate a segment, streaming partial Chinese text via `on_delta`."""
        cleaned = text.strip()
        if not cleaned:
            return TranslationResult(translation="", skipped=True)

        if not self._config.translation_enabled:
            return TranslationResult(translation="", skipped=True)

        if is_mostly_chinese(cleaned, detected_language, self._config.source_language):
            if record_history and self._config.context_window > 0:
                self._history.append((cleaned, cleaned))
            return TranslationResult(translation=cleaned, skipped=True)

        api_key = self._config.effective_translation_api_key()
        if not api_key and self._config.translation_preset not in (
            "google", "microsoft", "local_kobold", "local_llama"
        ):
            return TranslationResult(
                translation="",
                skipped=False,
                error="未配置翻译 API Key（请在插件设置中填写 OpenAI / ChatECNU Key，或切换免费/本地翻译）",
            )

        t0 = time.perf_counter()
        if self._config.translation_preset in ("google", "microsoft"):
            async with self._semaphore:
                try:
                    final_zh = await self._translate_browser_mt(cleaned)
                    elapsed_ms = (time.perf_counter() - t0) * 1000.0
                    if final_zh and on_delta is not None:
                        await on_delta(final_zh)
                    if final_zh and record_history and self._config.context_window > 0:
                        self._history.append((cleaned, final_zh))
                    return TranslationResult(translation=final_zh, skipped=False, latency_ms=elapsed_ms)
                except Exception as exc:  # noqa: BLE001
                    logger.warning("Browser MT translation failed: %s", exc)
                    return TranslationResult(
                        translation="",
                        skipped=False,
                        latency_ms=(time.perf_counter() - t0) * 1000.0,
                        error=f"免费翻译失败: {exc}",
                    )

        messages = self._build_messages(cleaned)

        async with self._semaphore:
            try:
                client = self._get_client()
                stream = await client.chat.completions.create(
                    model=self._config.translation_model,
                    messages=messages,  # type: ignore[arg-type]
                    temperature=0.2,
                    max_tokens=256,
                    stream=True,
                )

                chunks: list[str] = []
                async for event in stream:
                    if not event.choices:
                        continue
                    delta = event.choices[0].delta
                    piece = getattr(delta, "content", None)
                    if piece:
                        chunks.append(piece)
                        if on_delta is not None:
                            await on_delta("".join(chunks).strip())

                final_zh = _sanitize_translation("".join(chunks))
                elapsed_ms = (time.perf_counter() - t0) * 1000.0

                if final_zh and record_history and self._config.context_window > 0:
                    self._history.append((cleaned, final_zh))

                return TranslationResult(
                    translation=final_zh,
                    skipped=False,
                    latency_ms=elapsed_ms,
                )
            except Exception as exc:  # noqa: BLE001
                logger.warning("Translation request failed: %s", exc)
                return TranslationResult(
                    translation="",
                    skipped=False,
                    latency_ms=(time.perf_counter() - t0) * 1000.0,
                    error=f"翻译失败: {exc}",
                )

    async def _translate_browser_mt(self, text: str) -> str:
        raw_src = (self._config.source_language or "auto").strip().lower().replace("_", "-")
        # Never pass source=zh when target is Chinese (both Google & Edge return untranslated text)
        sl = "auto" if (not raw_src or raw_src in ("auto", "unknown", "und", "zh", "cmn") or raw_src.startswith("zh-")) else raw_src
        client = self._get_http_client()
        if self._config.translation_preset == "google":
            base = (self._config.translation_base_url or "https://translate.googleapis.com/translate_a/single").split("?", 1)[0]
            batch_ep = base[:-len("/translate_a/single")] + "/translate_a/t" if base.endswith("/translate_a/single") else base
            endpoints = [batch_ep]
            if "translate.googleapis.com" in base and batch_ep != "https://clients5.google.com/translate_a/t":
                endpoints.append("https://clients5.google.com/translate_a/t")
            last_exc: Exception | None = None
            for ep in endpoints:
                try:
                    resp = await client.post(
                        f"{ep}?client=dict-chrome-ex&sl={sl}&tl=zh-CN",
                        data={"q": text},
                    )
                    resp.raise_for_status()
                    data = resp.json()
                    if isinstance(data, list) and data:
                        first = data[0]
                        if isinstance(first, str):
                            return first.strip()
                        if isinstance(first, list) and first and isinstance(first[0], str):
                            return first[0].strip()
                        if isinstance(first, list) and first and isinstance(first[0], list):
                            return "".join(seg[0] for seg in first if isinstance(seg, list) and seg and isinstance(seg[0], str)).strip()
                except Exception as exc:  # noqa: BLE001
                    last_exc = exc
            resp = await client.post(
                f"{base}?client=dict-chrome-ex&sl={sl}&tl=zh-CN&dt=t",
                data={"q": text},
            )
            if not resp.is_success and last_exc is not None:
                raise last_exc
            resp.raise_for_status()
            data = resp.json()
            segs = data[0] if isinstance(data, list) and data and isinstance(data[0], list) else []
            return "".join(seg[0] for seg in segs if isinstance(seg, list) and seg and isinstance(seg[0], str)).strip()
        url = (self._config.translation_base_url or "https://edge.microsoft.com/translate/translatetext").split("?", 1)[0]
        params: dict[str, str] = {"to": "zh-Hans", "isEnterpriseClient": "false"}
        if sl != "auto":
            params["from"] = sl
        resp = await client.post(url, params=params, json=[text])
        resp.raise_for_status()
        data = resp.json()
        if isinstance(data, list) and data:
            trans = data[0].get("translations") or []
            if trans and isinstance(trans[0], dict):
                return str(trans[0].get("text", "")).strip()
        return ""


def _sanitize_translation(raw: str) -> str:
    text = raw.strip()
    # Strip occasional wrapping quotes or <think>...</think> blocks from reasoning models
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL).strip()
    if len(text) >= 2 and text[0] in '"\'「『' and text[-1] in '"\'」』':
        text = text[1:-1].strip()
    return text
