"""FastAPI + WebSocket local server for PreCue real-time bilingual subtitles."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
import logging
import os
from pathlib import Path
import re
import secrets
from typing import Any

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
import numpy as np
import uvicorn

from .asr import ASRManager
from .config import CONFIG_FILE, AppConfig, SourceLanguage, apply_config_update, load_config
from .streaming import StreamingSession
from .translator import ContextualTranslator

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("pansub.server")


class ServerState:
    """Shared application state for config, ASR engine, and active sessions."""

    def __init__(self, config: AppConfig | None = None) -> None:
        self.config: AppConfig = config or load_config()
        self.asr_manager = ASRManager(self.config)
        self.sessions: set[StreamingSession] = set()
        self._warmup_task: asyncio.Task[None] | None = None

    def start_background_warmup(self) -> None:
        if self.config.asr_provider != "mlx":
            return
        if self._warmup_task and not self._warmup_task.done():
            return

        async def _run() -> None:
            try:
                await self.asr_manager.ensure_ready(self.config)
            except Exception:  # noqa: BLE001
                logger.warning("Background MLX warmup failed; will retry on session start.")

        self._warmup_task = asyncio.create_task(_run())


EXTENSION_ORIGIN = r"chrome-extension://[a-p]{32}"


def config_secret(path: Path) -> str:
    if token := os.getenv("PANSUB_CONFIG_TOKEN"):
        return token
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        return path.read_text(encoding="utf-8").strip()
    with os.fdopen(fd, "w") as out:
        token = secrets.token_urlsafe(32)
        out.write(token)
    return token


def create_app(initial_config: AppConfig | None = None, *, auto_warmup: bool = True,
               config_path: Path | None = None, config_token: str | None = None) -> FastAPI:
    # Explicit test configurations are isolated unless a persistence path is supplied.
    if initial_config is None:
        config_path = config_path or CONFIG_FILE
        initial_config = load_config(config_path)
    state = ServerState(initial_config)

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        nonlocal config_token
        if config_token is None and config_path is not None:
            config_token = config_secret(config_path.with_name(".pansub-token"))
        if auto_warmup:
            state.start_background_warmup()
        yield
        for session in list(state.sessions):
            await session.close()

    app = FastAPI(title="PreCue Live Subtitle Backend", version="0.1.0", lifespan=lifespan)
    app.state.pansub = state

    app.add_middleware(
        CORSMiddleware,
        allow_origin_regex=EXTENSION_ORIGIN,
        allow_methods=["GET", "POST"],
        allow_headers=["Authorization", "Content-Type"],
    )

    def paired(auth: str) -> bool:
        return bool(config_token) and secrets.compare_digest(auth.encode(), f"Bearer {config_token}".encode())

    @app.middleware("http")
    async def check_access(request: Request, call_next):
        from fastapi.responses import JSONResponse

        origin = request.headers.get("origin")
        if origin is not None and not re.fullmatch(EXTENSION_ORIGIN, origin):
            return JSONResponse({"detail": "Untrusted origin"}, status_code=403)
        # CORS handles preflights. All routes except minimal health require pairing.
        if request.method != "OPTIONS" and request.url.path != "/health":
            if not paired(request.headers.get("authorization", "")):
                return JSONResponse({"detail": "Pair PreCue in settings"}, status_code=401)
        return await call_next(request)

    @app.get("/health")
    async def health() -> dict[str, Any]:
        return {"ok": True, "asr_status": state.asr_manager.status}

    @app.get("/config")
    async def get_config() -> dict[str, Any]:
        return state.config.to_public_dict()

    @app.post("/config")
    async def update_config(payload: dict[str, Any]) -> dict[str, Any]:
        prev_provider = state.config.asr_provider
        prev_model = state.config.mlx_model
        if config_path is None:
            raise HTTPException(status_code=403, detail="Configuration is read-only")
        state.config = apply_config_update(state.config, payload, config_path)
        state.asr_manager.get_engine(state.config)
        for session in list(state.sessions):
            session.update_config(state.config)
        if (
            auto_warmup
            and state.config.asr_provider == "mlx"
            and (prev_provider != "mlx" or prev_model != state.config.mlx_model)
        ):
            state.start_background_warmup()
        return state.config.to_public_dict()

    @app.post("/test-translation")
    async def test_translation(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        sample = (payload or {}).get("text") or "Welcome back to the livestream, today we're building a local AI translator!"
        translator = ContextualTranslator(state.config)
        res = await translator.translate(sample, detected_language="en", record_history=False)
        return {
            "ok": not bool(res.error),
            "source": sample,
            "translation": res.translation,
            "latency_ms": round(res.latency_ms),
            "error": res.error,
        }

    @app.post("/transcribe-pcm")
    async def transcribe_pcm(request: Request, language: SourceLanguage = "auto") -> dict[str, str]:
        """A pre-segmented 16 kHz mono chunk. Never run streaming VAD or translation here."""
        if state.config.asr_provider != "mlx":
            raise HTTPException(409, "MLX is not selected")
        data = bytearray()
        async for part in request.stream():
            if len(data) + len(part) > 320_000:
                raise HTTPException(413, "Maximum chunk duration is 10 seconds")
            data.extend(part)
        if not data or len(data) % 2:
            raise HTTPException(400, "Expected signed PCM16LE")
        audio = np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.0
        result = await state.asr_manager.get_engine(state.config).transcribe(
            audio, language=language, initial_prompt=state.config.glossary_prompt[-200:]
        )
        return {"text": result.text, "language": result.language}

    @app.websocket("/ws/audio")
    async def ws_audio(
        websocket: WebSocket, language: SourceLanguage | None = None, translate: bool | None = None
    ) -> None:
        origin = websocket.headers.get("origin")
        if origin is not None and not re.fullmatch(EXTENSION_ORIGIN, origin):
            await websocket.close(code=1008)
            return
        # Browser WebSockets cannot set Authorization. Only negotiate the public
        # protocol; never echo the second (credential) value or put it in a URL.
        protocols = websocket.scope["subprotocols"]
        browser = "precue.audio.v1" in protocols
        authenticated = paired(websocket.headers.get("authorization", ""))
        if browser and config_token:
            expected = "precue.auth." + config_token.encode().hex()
            authenticated = any(secrets.compare_digest(value.encode(), expected.encode()) for value in protocols)
        if not authenticated:
            await websocket.close(code=1008)
            return
        await websocket.accept(subprotocol="precue.audio.v1" if browser else None)
        send_lock = asyncio.Lock()

        async def emit(event: dict[str, Any]) -> None:
            try:
                async with send_lock:
                    await websocket.send_text(json.dumps(event, ensure_ascii=False))
            except Exception:  # noqa: BLE001
                pass

        session = StreamingSession(
            config=state.config,
            language=language,
            translate=translate,
            asr_provider=lambda: state.asr_manager.get_engine(state.config),
            emit=emit,
        )
        state.sessions.add(session)

        await emit(
            {
                "type": "status",
                "state": "connected",
                "asr_status": state.asr_manager.get_engine(state.config).status,
                "asr_provider": state.config.asr_provider,
                "asr_model": (
                    state.config.mlx_model
                    if state.config.asr_provider == "mlx"
                    else state.config.openai_asr_model
                ),
                "translation_model": state.config.translation_model,
            }
        )

        # Ensure MLX model is warmed up before audio streaming begins
        if state.config.asr_provider == "mlx" and state.asr_manager.status in ("idle", "loading"):
            await emit({"type": "status", "state": "loading_model", "asr_status": "loading"})
            try:
                await state.asr_manager.ensure_ready(state.config)
                await emit({"type": "status", "state": "ready", "asr_status": "ready"})
            except Exception as exc:  # noqa: BLE001
                await emit({"type": "error", "message": f"加载 Whisper 模型失败: {exc}"})

        try:
            while True:
                msg = await websocket.receive()
                if msg["type"] == "websocket.disconnect":
                    break
                if msg.get("bytes") is not None:
                    await session.feed_pcm16(msg["bytes"])
                elif msg.get("text") is not None:
                    try:
                        cmd = json.loads(msg["text"])
                    except json.JSONDecodeError:
                        continue
                    action = cmd.get("action")
                    if action == "flush":
                        await session.flush()
                    elif action == "reset":
                        session.reset_context()
                        await emit({"type": "status", "state": "context_reset"})
                    elif action == "ping":
                        await emit({"type": "pong"})
        except WebSocketDisconnect:
            pass
        finally:
            state.sessions.discard(session)
            await session.close()

    return app


app = create_app()


def main() -> None:
    cfg = load_config()
    uvicorn.run(
        "pansub.server:app",
        host=cfg.host,
        port=cfg.port,
        log_level="info",
    )


if __name__ == "__main__":
    main()
