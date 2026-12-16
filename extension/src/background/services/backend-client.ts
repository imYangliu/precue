import { defaultTranslationEngine } from "../../engine/index.ts";
import {
  assertProviderEndpointKeySafety,
  endpointIdentity,
  getBackendToken,
  loadConfigStore,
  MODEL_PRESETS,
  saveCachedModels,
  toRuntimeCloudConfig,
  type KeyedProviderPreset,
} from "../../shared/config-store.ts";
import type { RuntimeCloudConfig, TranslationPreset } from "../../shared/types.ts";
import type { TraceService } from "./trace-service.ts";

const NON_CHAT_MODEL_RE =
  /(?:^|-)(?:dall-e|whisper|tts|embedding|moderation|babbage|davinci|sora|realtime|transcribe|audio|image|computer-use|omni-moderation|text-)/i;

function modelSortRank(id: string): number {
  const s = id.toLowerCase();
  if (s.startsWith("gpt-6")) return 0;
  if (s.startsWith("gpt-5")) return 1;
  if (s.startsWith("gpt-4.1")) return 2;
  if (s.startsWith("gpt-4o")) return 3;
  if (/^o[134](?:$|-)/.test(s)) return 4;
  if (s.startsWith("gpt-")) return 5;
  return 6;
}

export function filterAndSortProviderModels(rawIds: string[], isOpenAI: boolean): string[] {
  const unique = [...new Set(rawIds.map((x) => String(x || "").trim()).filter(Boolean))];
  const list = isOpenAI
    ? unique.filter((id) => !NON_CHAT_MODEL_RE.test(id) && /^(?:gpt-|o[134](?:$|-)|chatgpt-)/i.test(id))
    : unique;
  return list.sort((a, b) => {
    const ra = modelSortRank(a);
    const rb = modelSortRank(b);
    if (ra !== rb) return ra - rb;
    // Prefer shorter base names (e.g. gpt-5 before dated snapshots gpt-5-2025-...)
    const aDated = /\d{4}-\d{2}-\d{2}/.test(a) ? 1 : 0;
    const bDated = /\d{4}-\d{2}-\d{2}/.test(b) ? 1 : 0;
    if (aDated !== bDated) return aDated - bDated;
    return a.localeCompare(b);
  });
}

export async function listProviderModels(
  preset: TranslationPreset = "openai",
  overrides?: { baseUrl?: string; apiKey?: string }
): Promise<{ ok: true; models: string[]; preset: TranslationPreset }> {
  const store = await loadConfigStore();
  if (!Object.hasOwn(store.providers, preset) || preset === "google" || preset === "microsoft") {
    throw new Error("该服务不支持拉取模型");
  }
  const saved = store.providers[preset];
  const def = MODEL_PRESETS[preset] || MODEL_PRESETS.openai;
  const savedBaseUrl = (saved.baseUrl || def.baseUrl).trim().replace(/\/+$/, "");
  const baseUrl = (overrides?.baseUrl?.trim() || savedBaseUrl).replace(/\/+$/, "");
  const baseChanged = endpointIdentity(baseUrl) !== endpointIdentity(savedBaseUrl);
  const hasExplicitKey = overrides !== undefined && Object.prototype.hasOwnProperty.call(overrides, "apiKey") && overrides.apiKey !== undefined;
  const explicitKey = hasExplicitKey ? String(overrides.apiKey).trim() : "";
  // Never implicitly reuse a saved key against a changed Base URL or when user explicitly cleared the input.
  const apiKey = baseChanged
    ? explicitKey
    : hasExplicitKey
      ? explicitKey
      : (saved.apiKey || "").trim();
  assertProviderEndpointKeySafety(store, {
    providers: { ...store.providers, [preset]: { ...saved, baseUrl, apiKey } },
  });
  const isLocal = preset === "local_kobold" || preset === "local_llama";
  if (!isLocal && !apiKey) {
    throw new Error(baseChanged ? "服务地址已更改，请先填写新地址对应的 API Key" : "请先填写 API Key 再拉取模型列表");
  }

  const res = await fetch(`${baseUrl}/models`, {
    method: "GET",
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`拉取模型列表失败 (HTTP ${res.status})`);
  }
  const payload = (await res.json()) as { data?: { id?: string }[]; models?: ({ id?: string } | string)[] };
  const rawList: string[] = [];
  if (Array.isArray(payload?.data)) {
    for (const item of payload.data) if (typeof item?.id === "string") rawList.push(item.id);
  } else if (Array.isArray(payload?.models)) {
    for (const item of payload.models) {
      if (typeof item === "string") rawList.push(item);
      else if (typeof item?.id === "string") rawList.push(item.id);
    }
  }
  const models = filterAndSortProviderModels(rawList, baseUrl.includes("api.openai.com"));
  if (!models.length) {
    throw new Error("接口未返回可用对话翻译模型");
  }
  try {
    await saveCachedModels(preset, baseUrl, models, baseChanged);
  } catch {}
  return { ok: true, models, preset };
}

export async function pairedBackendToken(base: string): Promise<string> {
  const url = new URL(base);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      !["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("本地配置同步仅支持本机地址");
  }
  const token = await getBackendToken();
  if (!token) throw new Error("请先在设置页填写本地配对令牌");
  return token;
}

export async function syncLocalBackend(runtime: RuntimeCloudConfig): Promise<{ ok: true }> {
  if (runtime.runMode === "local") {
    const backendToken = await pairedBackendToken(runtime.backendUrl);
    const resp = await fetch(`${runtime.backendUrl}/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + backendToken },
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        source_language: runtime.sourceLanguage,
        translation_preset: runtime.translationPreset,
        translation_enabled: runtime.translationEnabled,
        translation_base_url: runtime.translationBaseUrl,
        translation_model: runtime.translationModel,
        translation_api_key: runtime.translationApiKey,
        clear_translation_api_key: !runtime.translationApiKey,
        asr_provider: "mlx",
        mlx_model: runtime.mlxModel,
        glossary_prompt: runtime.glossaryPrompt,
        silence_commit_ms: runtime.silenceCommitMs,
        max_segment_sec: runtime.maxSegmentSec,
      }),
    });
    if (!resp.ok) {
      throw new Error(`同步本地后端失败 (HTTP ${resp.status})`);
    }
  }
  return { ok: true };
}

export async function checkLocalHealth(base: string): Promise<{ ok: boolean }> {
  const res = await fetch(base + "/health", { signal: AbortSignal.timeout(2000) });
  return { ok: res.ok };
}

export async function testTranslationPreset(
  preset: TranslationPreset | undefined,
  traceService: TraceService,
  override?: { baseUrl?: string; model?: string; apiKey?: string },
  reasoningEffort?: string
): Promise<{ ok: true; translation: string; latencyMs: number; model: string }> {
  const store = await loadConfigStore();
  const targetPreset = preset || store.translationPreset;
  if (!Object.hasOwn(store.providers, targetPreset)) throw new Error("无效翻译服务");
  const savedProvider = store.providers[targetPreset];
  const nextProvider = override
    ? {
        baseUrl: (override.baseUrl ?? savedProvider.baseUrl).trim() || savedProvider.baseUrl,
        model: (override.model ?? savedProvider.model).trim() || savedProvider.model,
        apiKey: override.apiKey !== undefined ? override.apiKey.trim() : savedProvider.apiKey,
      }
    : savedProvider;
  const nextProviders = {
    ...store.providers,
    [targetPreset]: nextProvider,
  };
  if (override && targetPreset !== "google" && targetPreset !== "microsoft") {
    assertProviderEndpointKeySafety(store, { providers: nextProviders }, [targetPreset as KeyedProviderPreset]);
  }
  const config = toRuntimeCloudConfig({
    ...store,
    translationPreset: targetPreset,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    providers: nextProviders,
  });
  const result = await defaultTranslationEngine.translateUtterance({
    config,
    signal: AbortSignal.timeout(28000),
    text: "Welcome back to the livestream, today we're testing real-time AI subtitles!",
  });
  if (result.trace) {
    void traceService.record({
      kind: "single_translate",
      status: "ok",
      durationMs: result.latencyMs,
      ...result.trace,
      meta: { test: true },
      parsedOutput: result.translation,
    });
  }
  return { ok: true, translation: result.translation, latencyMs: result.latencyMs, model: config.translationModel };
}
