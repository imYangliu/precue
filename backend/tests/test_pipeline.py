"""Tests for VAD, hallucination filtering, language detection, streaming session, and API."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
import numpy as np
import pytest

from pansub.asr import TranscriptionResult, clean_transcript
from pansub.config import AppConfig, apply_config_update, load_config
from pansub.server import create_app
from pansub.streaming import StreamingSession
from pansub.translator import ContextualTranslator, is_mostly_chinese
from pansub.vad import AdaptiveEnergyVAD, find_best_split_index


def test_clean_transcript_filters_hallucinations():
    assert clean_transcript("Thank you.") == ""
    assert clean_transcript("Thanks for watching!") == ""
    assert clean_transcript("请不吝点赞订阅转发打赏支持明镜与点点栏目") == ""
    assert clean_transcript("Subtitles by Amara.org") == ""
    assert clean_transcript("hello hello hello hello hello") == ""
    assert clean_transcript("Short noise", no_speech_prob=0.85) == ""
    assert clean_transcript("Good morning everyone, welcome to the stream!") == (
        "Good morning everyone, welcome to the stream!"
    )


def test_is_mostly_chinese():
    assert is_mostly_chinese("大家好，欢迎来到今天的直播间") is True
    assert is_mostly_chinese("这个 GPU 性能真的很强", detected_language="zh") is True
    assert is_mostly_chinese("Hello everyone, welcome to the stream!") is False
    assert is_mostly_chinese("We are deploying a new transformer model today") is False
    # Mixed sentence with substantial English should still be translated
    assert is_mostly_chinese("这个 transformer architecture implementation is super interesting") is False


def test_vad_detects_speech_vs_silence():
    vad = AdaptiveEnergyVAD(sample_rate=16000, base_threshold=0.01)
    silence = np.zeros(1600, dtype=np.float32)
    assert vad.analyze(silence).is_speech is False

    # Synthesize a 440Hz + 880Hz speech-band tone (100ms)
    t = np.arange(1600, dtype=np.float32) / 16000.0
    speech_like = 0.2 * np.sin(2 * np.pi * 440 * t) + 0.1 * np.sin(2 * np.pi * 1200 * t)
    res = vad.analyze(speech_like)
    assert res.is_speech is True
    assert res.voice_ratio > 0.8


def test_find_best_split_index_picks_quiet_gap():
    sr = 16000
    t = np.arange(sr * 4, dtype=np.float32) / sr
    audio = 0.25 * np.sin(2 * np.pi * 500 * t)
    # Create a quiet gap between 3.0s and 3.2s
    audio[int(3.0 * sr) : int(3.2 * sr)] = 0.001
    split = find_best_split_index(audio, sample_rate=sr, search_tail_sec=2.0)
    assert int(2.95 * sr) <= split <= int(3.25 * sr)


def test_config_update_preserves_api_key(tmp_path: Path):
    cfg_file = tmp_path / "config.local.json"
    cfg = AppConfig(translation_api_key="sk-secret-12345678")
    updated = apply_config_update(
        cfg,
        {"translation_model": "ecnu-plus", "translation_api_key": ""},
        config_path=cfg_file,
    )
    assert updated.translation_model == "ecnu-plus"
    assert updated.translation_api_key == "sk-secret-12345678"

    reloaded = load_config(config_path=cfg_file)
    assert reloaded.translation_model == "ecnu-plus"
    assert reloaded.translation_api_key == "sk-secret-12345678"
    assert reloaded.to_public_dict()["translation_api_key"] == ""
    assert reloaded.to_public_dict()["has_translation_api_key"] is True


def test_translator_prompt_adapts_for_hymt():
    cfg = AppConfig(
        translation_preset="local_kobold",
        translation_model="HY-MT2-7B",
        glossary_prompt="NVIDIA=英伟达",
    )
    tr = ContextualTranslator(cfg)
    msgs = tr._build_messages("NVIDIA just announced a new chip.")
    assert len(msgs) == 1
    assert msgs[0]["role"] == "user"
    assert "NVIDIA=英伟达" in msgs[0]["content"]
    assert "简体中文" in msgs[0]["content"]


class _FakeASR:
    status = "ready"

    async def warmup(self) -> None:
        return None

    async def transcribe(
        self,
        audio: np.ndarray,
        *,
        language: str = "auto",
        initial_prompt: str = "",
    ) -> TranscriptionResult:
        return TranscriptionResult(
            text="Hello everyone, this is a live test.",
            language="en",
            duration_ms=25.0,
        )


@pytest.mark.asyncio
async def test_streaming_session_emits_final_and_skips_when_translation_disabled():
    events: list[dict[str, Any]] = []

    async def emit(ev: dict[str, Any]) -> None:
        events.append(ev)

    cfg = AppConfig(
        translation_enabled=False,
        silence_commit_ms=300,
        partial_interval_ms=400,
    )
    session = StreamingSession(config=cfg, asr_provider=lambda: _FakeASR(), emit=emit)

    sr = 16000
    t = np.arange(1600, dtype=np.float32) / sr
    speech_frame = (0.25 * np.sin(2 * np.pi * 500 * t) * 32767).astype(np.int16).tobytes()
    silence_frame = np.zeros(1600, dtype=np.int16).tobytes()

    # Feed 800ms of speech then 500ms of silence to trigger pause commit
    for _ in range(8):
        await session.feed_pcm16(speech_frame)
    for _ in range(5):
        await session.feed_pcm16(silence_frame)

    # Allow spawned finalize task to complete
    await asyncio.sleep(0.05)
    await session.close()

    finals = [e for e in events if e["type"] == "final"]
    assert len(finals) == 1
    assert finals[0]["text"] == "Hello everyone, this is a live test."
    assert finals[0]["language"] == "en"
    row = finals[0]
    assert 0 < row["speech_start_ms"] <= row["speech_end_ms"] <= row["asr_done_ms"]
    done = next(e for e in events if e["type"] == "translation_final")
    assert done["skipped"] and done["translation"] == ""
    assert done["trans_first_delta_ms"] == done["trans_done_ms"] == row["asr_done_ms"]
    assert done["e2e_from_start_ms"] == row["asr_done_ms"] - row["speech_start_ms"]


def test_http_health_and_config_endpoints():
    app = create_app(
        initial_config=AppConfig(asr_provider="mlx", translation_preset="chatecnu"),
        auto_warmup=False, config_token="test",
    )
    with TestClient(app, headers={"Authorization": "Bearer test"}) as client:
        r = client.get("/health")
        assert r.status_code == 200
        body = r.json()
        assert body["ok"] is True
        assert set(body) == {"ok", "asr_status"}

        cfg = client.get("/config").json()
        assert "presets" in cfg
        assert "chatecnu" in cfg["presets"]


def test_websocket_audio_protocol_smoke():
    app = create_app(
        initial_config=AppConfig(asr_provider="mlx", translation_enabled=False),
        auto_warmup=False, config_token="test",
    )
    # Inject fake ASR so smoke test does not download model weights
    app.state.pansub.asr_manager._engine = _FakeASR()
    app.state.pansub.asr_manager._engine_key = (
        "mlx",
        app.state.pansub.config.mlx_model,
        "",
        "",
    )
    with TestClient(app, headers={"Authorization": "Bearer test"}) as client:
        with client.websocket_connect("/ws/audio") as ws:
            status_msg = ws.receive_json()
            assert status_msg["type"] == "status"
            assert status_msg["state"] == "connected"

            ws.send_json({"action": "ping"})
            pong = ws.receive_json()
            assert pong["type"] == "pong"


def test_presegmented_mlx_chunk(monkeypatch):
    app = create_app(AppConfig(translation_enabled=True), auto_warmup=False, config_token="test")
    engine = _FakeASR()
    monkeypatch.setattr(app.state.pansub.asr_manager, "get_engine", lambda cfg: engine)
    with TestClient(app, headers={"Authorization": "Bearer test"}) as client:
        assert client.post("/transcribe-pcm", content=b"x").status_code == 400
        assert client.post("/transcribe-pcm", content=bytes(320002)).status_code == 413
        res = client.post("/transcribe-pcm?language=en", content=bytes(32000))
        assert res.json() == {"text": "Hello everyone, this is a live test.", "language": "en"}


def test_multilingual_detection_and_language_config():
    for text in ("始めましょう。", "僕の母です。", "誰ですか?妹です。", "何歳ですか?", "ありがとう",
                 "猫ｶﾅ", "新年ㇰ", "先生 안녕하세요", "中文 ㄱ", "你 ᄒ", "中文 мир", "中文 العربية", "中文 ไทย",
                 "Français", "Über", "español"):
        assert not is_mostly_chinese(text, "zh"), text
    for lang in ("en", "ja", "ko", "fr", "de", "es", "ru"):
        assert AppConfig(source_language=lang).source_language == lang
        assert not is_mostly_chinese("東京", "zh", lang)
    assert is_mostly_chinese("僕の母です。", "ja", "zh")


def test_mlx_tab_languages_survive_config_changes(monkeypatch, tmp_path):
    app = create_app(AppConfig(), auto_warmup=False, config_path=tmp_path / "test.json", config_token="test")
    state = app.state.pansub
    engine = _FakeASR()
    languages = []

    async def record(audio, *, language, initial_prompt):
        languages.append(language)
        return TranscriptionResult(text="東京", language=language, duration_ms=1)

    monkeypatch.setattr(engine, "transcribe", record)
    monkeypatch.setattr(state.asr_manager, "get_engine", lambda cfg: engine)
    with TestClient(app, headers={"Authorization": "Bearer test"}) as client:
        for suffix in ["?language=ja", "?language=ko", ""]:
            assert client.post("/transcribe-pcm" + suffix, content=bytes(32000)).is_success
        assert languages == ["ja", "ko", "auto"]
        assert client.post("/transcribe-pcm?language=bogus", content=bytes(32)).status_code == 422
        with client.websocket_connect("/ws/audio?language=ja&translate=true") as a, \
                client.websocket_connect("/ws/audio?language=ko&translate=false") as b:
            assert a.receive_json()["state"] == b.receive_json()["state"] == "connected"
            assert client.post("/config", headers={"Authorization": "Bearer test"}, json={"source_language": "fr"}).is_success
            assert {(s._config.source_language, s._config.translation_enabled)
                    for s in state.sessions} == {("ja", True), ("ko", False)}


def test_credential_binding(tmp_path, monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "dummy-env")
    cfg = AppConfig(translation_api_key="dummy", openai_asr_api_key="dummy-asr")
    changed = apply_config_update(cfg, {
        "translation_base_url": "https://example.invalid/v1",
        "openai_asr_base_url": "https://example.invalid/v1",
        "translation_api_key": "",
    }, tmp_path / "config.json")
    assert not changed.effective_translation_api_key()
    assert not changed.effective_openai_asr_api_key()


def test_config_requires_token_and_trusted_origin(tmp_path):
    path = tmp_path / "test.json"
    app = create_app(AppConfig(), auto_warmup=False, config_path=path, config_token="dummy")
    with TestClient(app) as client:
        assert client.post("/config", json={}).status_code == 401
        headers = {"Authorization": "Bearer dummy"}
        assert client.post("/config", headers={**headers, "Origin": "https://example.org"}, json={}).status_code == 403
        assert not path.exists()
        headers["Origin"] = "chrome-extension://" + "a" * 32
        assert client.post("/config", headers=headers, json={"source_language": "ja"}).is_success
        assert load_config(path).source_language == "ja"


def test_free_presets_and_provider_switch_clears_history(tmp_path):
    g_cfg = AppConfig(translation_preset="google")
    assert "translate.googleapis.com" in g_cfg.translation_base_url
    assert g_cfg.translation_model == "google-translate"
    assert g_cfg.effective_translation_api_key() == "free-no-key-required"

    m_cfg = AppConfig(translation_preset="microsoft")
    assert "edge.microsoft.com/translate/translatetext" in m_cfg.translation_base_url
    assert m_cfg.translation_model == "microsoft-edge-translate"

    from pansub.translator import ContextualTranslator
    tr = ContextualTranslator(AppConfig(translation_preset="local_kobold"))
    tr._history.append(("hello", "你好"))
    tr.update_config(AppConfig(translation_preset="openai"))
    assert len(tr._history) == 0

    cleared = apply_config_update(
        AppConfig(translation_api_key="sk-keep"),
        {"translation_api_key": "", "clear_translation_api_key": True},
        tmp_path / "cfg.json",
    )
    assert cleared.translation_api_key == ""



def test_pairing_covers_http_and_browser_websocket(monkeypatch):
    app = create_app(AppConfig(translation_enabled=False), auto_warmup=False, config_token="test")
    monkeypatch.setattr(app.state.pansub.asr_manager, "get_engine", lambda cfg: _FakeASR())
    with TestClient(app) as client:
        assert set(client.get("/health").json()) == {"ok", "asr_status"}
        for method, path in [("GET", "/config"), ("POST", "/config"),
                             ("POST", "/test-translation"), ("POST", "/transcribe-pcm")]:
            for auth in ("", "Bearer wrong"):
                assert client.request(method, path, headers={"Authorization": auth}).status_code == 401
        assert client.post("/test-translation", headers={"Authorization": "Bearer test"}).is_success
        protocol = "precue.audio.v1"
        credential = "precue.auth.74657374"
        for offered, origin in [([], None), ([protocol, "precue.auth.bad"], None),
                                ([protocol, credential], "https://example.org")]:
            with pytest.raises(WebSocketDisconnect):
                with client.websocket_connect("/ws/audio", subprotocols=offered,
                                              headers={"Origin": origin} if origin else {}):
                    pytest.fail("unpaired socket accepted")
        assert not app.state.pansub.sessions
        with client.websocket_connect("/ws/audio", subprotocols=[protocol, credential],
                                      headers={"Origin": "chrome-extension://" + "a" * 32}) as ws:
            assert ws.accepted_subprotocol == protocol
            assert ws.receive_json()["state"] == "connected"
