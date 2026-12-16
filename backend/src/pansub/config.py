"""Configuration management for PanSub backend."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Literal

from dotenv import load_dotenv
from pydantic import BaseModel, Field, model_validator

SourceLanguage = Literal["auto", "en", "ja", "ko", "fr", "de", "es", "ru", "pt", "it", "ar", "hi", "th", "zh"]

BACKEND_DIR = Path(__file__).resolve().parents[2]
ROOT_DIR = BACKEND_DIR.parent
SHARED_DIR = Path(__file__).resolve().parent / "shared"
if not SHARED_DIR.is_dir():
    SHARED_DIR = ROOT_DIR / "shared"
CONFIG_FILE = BACKEND_DIR / "config.local.json"

# Load .env from project root or backend directory if present
load_dotenv(ROOT_DIR / ".env")
load_dotenv(BACKEND_DIR / ".env")


_SHARED_MODELS = json.loads((SHARED_DIR / "models.json").read_text(encoding="utf-8"))
_SHARED_DEFAULTS = _SHARED_MODELS.get("defaults", {})
_SHARED_PRESETS = _SHARED_MODELS.get("presets", {})


def _build_preset_defaults() -> dict[str, dict[str, str]]:
    fallback: dict[str, dict[str, str]] = {
        "openai": {
            "translation_base_url": "https://api.openai.com/v1",
            "translation_model": "gpt-6.1-terra",
        },
        "google": {
            "translation_base_url": "https://translate.googleapis.com/translate_a/single",
            "translation_model": "google-translate",
        },
        "microsoft": {
            "translation_base_url": "https://edge.microsoft.com/translate/translatetext",
            "translation_model": "microsoft-edge-translate",
        },
        "chatecnu": {
            "translation_base_url": "https://chat.ecnu.edu.cn/open/api/v1",
            "translation_model": "ecnu-plus",
        },
        "local_kobold": {
            "translation_base_url": "http://127.0.0.1:5001/v1",
            "translation_model": "HY-MT2-7B",
        },
        "local_llama": {
            "translation_base_url": "http://127.0.0.1:8080/v1",
            "translation_model": "HY-MT2-7B",
        },
    }
    out: dict[str, dict[str, str]] = {}
    for name, fb in fallback.items():
        sp = _SHARED_PRESETS.get(name) if isinstance(_SHARED_PRESETS, dict) else None
        out[name] = {
            "translation_base_url": (sp or {}).get("baseUrl", fb["translation_base_url"]),
            "translation_model": (sp or {}).get("model", fb["translation_model"]),
        }
    return out


PRESET_DEFAULTS: dict[str, dict[str, str]] = _build_preset_defaults()
DEFAULT_MLX_MODEL: str = str(_SHARED_DEFAULTS.get("mlxModel", "mlx-community/whisper-large-v3-turbo"))
DEFAULT_OPENAI_ASR_MODEL: str = str(_SHARED_DEFAULTS.get("batchAsrModel", "gpt-transcribe"))
DEFAULT_TRANSLATION_MODEL: str = PRESET_DEFAULTS["openai"]["translation_model"]
DEFAULT_OPENAI_BASE_URL: str = PRESET_DEFAULTS["openai"]["translation_base_url"]


class AppConfig(BaseModel):
    """Runtime configuration persisted locally and editable from the extension."""

    host: str = "127.0.0.1"
    port: int = 8765

    # ASR settings
    asr_provider: Literal["mlx", "openai"] = "mlx"
    mlx_model: str = DEFAULT_MLX_MODEL
    openai_asr_model: str = DEFAULT_OPENAI_ASR_MODEL
    openai_asr_base_url: str = DEFAULT_OPENAI_BASE_URL
    openai_asr_api_key: str = ""
    source_language: SourceLanguage = "auto"

    # Streaming & VAD settings
    vad_threshold: float = Field(default=0.010, ge=0.001, le=0.2)
    silence_commit_ms: int = Field(default=650, ge=250, le=2500)
    partial_interval_ms: int = Field(default=900, ge=350, le=3000)
    max_segment_sec: float = Field(default=8.5, ge=3.0, le=20.0)

    # Translation settings
    translation_enabled: bool = True
    translation_preset: Literal[
        "openai", "google", "microsoft", "chatecnu", "local_kobold", "local_llama", "custom"
    ] = "openai"
    translation_base_url: str = DEFAULT_OPENAI_BASE_URL
    translation_api_key: str = ""
    translation_model: str = DEFAULT_TRANSLATION_MODEL
    translate_partials: bool = False
    glossary_prompt: str = ""
    context_window: int = Field(default=5, ge=0, le=12)

    @model_validator(mode="after")
    def _align_preset_defaults(self) -> AppConfig:
        preset_def = PRESET_DEFAULTS.get(self.translation_preset)
        if preset_def and self.translation_preset != "openai":
            if self.translation_base_url == DEFAULT_OPENAI_BASE_URL:
                self.translation_base_url = preset_def["translation_base_url"]
            if self.translation_model == DEFAULT_TRANSLATION_MODEL:
                self.translation_model = preset_def["translation_model"]
        return self

    def effective_translation_api_key(self) -> str:
        if self.translation_api_key:
            return self.translation_api_key
        if self.translation_preset in ("google", "microsoft", "local_kobold", "local_llama"):
            return "free-no-key-required"
        return ""

    def effective_openai_asr_api_key(self) -> str:
        if self.openai_asr_api_key:
            return self.openai_asr_api_key
        if (self.translation_preset == "openai" and self.translation_api_key
                and self.translation_base_url.rstrip("/") == self.openai_asr_base_url.rstrip("/")):
            return self.translation_api_key
        return ""

    def to_public_dict(self) -> dict[str, Any]:
        """Return config safe for UI display (masks secret keys)."""
        data = self.model_dump()
        t_key = self.effective_translation_api_key()
        a_key = self.effective_openai_asr_api_key()
        data["translation_api_key"] = ""
        data["openai_asr_api_key"] = ""
        data["has_translation_api_key"] = bool(t_key)
        data["translation_api_key_hint"] = _mask_key(t_key)
        data["has_openai_asr_api_key"] = bool(a_key)
        data["openai_asr_api_key_hint"] = _mask_key(a_key)
        data["presets"] = PRESET_DEFAULTS
        return data


def _mask_key(key: str) -> str:
    if not key or key == "local-no-key-required":
        return ""
    if len(key) <= 8:
        return "****"
    return f"{key[:4]}...{key[-4:]}"


def _env_defaults() -> dict[str, Any]:
    defaults: dict[str, Any] = {}
    env_map = {
        "PANSUB_HOST": "host",
        "PANSUB_PORT": "port",
        "ASR_PROVIDER": "asr_provider",
        "MLX_WHISPER_MODEL": "mlx_model",
        "OPENAI_ASR_MODEL": "openai_asr_model",
        "OPENAI_ASR_BASE_URL": "openai_asr_base_url",
        "OPENAI_ASR_API_KEY": "openai_asr_api_key",
        "SOURCE_LANGUAGE": "source_language",
        "TRANSLATION_ENABLED": "translation_enabled",
        "TRANSLATION_PRESET": "translation_preset",
        "TRANSLATION_BASE_URL": "translation_base_url",
        "TRANSLATION_API_KEY": "translation_api_key",
        "TRANSLATION_MODEL": "translation_model",
        "GLOSSARY_PROMPT": "glossary_prompt",
    }
    for env_key, field_name in env_map.items():
        val = os.getenv(env_key)
        if val is not None and val != "":
            defaults[field_name] = val

    if key := os.getenv("OPENAI_API_KEY"):
        if (defaults.get("translation_preset", "openai") == "openai"
                and defaults.get("translation_base_url", DEFAULT_OPENAI_BASE_URL).rstrip("/") == DEFAULT_OPENAI_BASE_URL):
            defaults.setdefault("translation_api_key", key)
        if defaults.get("openai_asr_base_url", DEFAULT_OPENAI_BASE_URL).rstrip("/") == DEFAULT_OPENAI_BASE_URL:
            defaults.setdefault("openai_asr_api_key", key)
    return defaults


def load_config(config_path: Path = CONFIG_FILE) -> AppConfig:
    """Load config from .env defaults merged with local JSON overrides."""
    merged = _env_defaults()
    if config_path.exists():
        try:
            saved = json.loads(config_path.read_text(encoding="utf-8"))
            if isinstance(saved, dict):
                _unbind_changed_keys(merged, saved)
                merged.update(saved)
        except (OSError, json.JSONDecodeError):
            pass
    return AppConfig.model_validate(merged)


def save_config(config: AppConfig, config_path: Path = CONFIG_FILE) -> None:
    """Persist runtime config to local JSON file with owner-only permissions."""
    config_path.parent.mkdir(parents=True, exist_ok=True)
    config_path.write_text(
        json.dumps(config.model_dump(), ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    try:
        os.chmod(config_path, 0o600)
    except OSError:
        pass


def _unbind_changed_keys(data: dict[str, Any], updates: dict[str, Any]) -> None:
    defaults = AppConfig().model_dump()
    for secret, fields in (
        ("translation_api_key", ("translation_base_url", "translation_preset")),
        ("openai_asr_api_key", ("openai_asr_base_url", "asr_provider")),
    ):
        if any(name in updates and updates[name] != data.get(name, defaults[name]) for name in fields):
            data[secret] = ""


def apply_config_update(
    current: AppConfig, updates: dict[str, Any], config_path: Path = CONFIG_FILE
) -> AppConfig:
    """Merge partial UI updates without accidentally wiping saved API keys."""
    data = current.model_dump()
    _unbind_changed_keys(data, updates)
    for key, value in updates.items():
        if key == "clear_translation_api_key" and value is True:
            data["translation_api_key"] = ""
            continue
        if key == "clear_openai_asr_api_key" and value is True:
            data["openai_asr_api_key"] = ""
            continue
        if key not in AppConfig.model_fields:
            continue
        # Empty string for API keys preserves existing key unless clear_* flag is passed
        if key in ("translation_api_key", "openai_asr_api_key") and value == "":
            continue
        data[key] = value

    if updates.get("clear_translation_api_key"):
        data["translation_api_key"] = ""
    if updates.get("clear_openai_asr_api_key"):
        data["openai_asr_api_key"] = ""

    updated = AppConfig.model_validate(data)
    save_config(updated, config_path=config_path)
    return updated
