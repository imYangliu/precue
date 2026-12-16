/**
 * Transactional configuration repository with independent per-provider API keys & endpoints,
 * injectable storage adapter (Chrome storage in production, in-memory stand-in in tests),
 * endpoint-key exfiltration guard, and legacy userConfig dual-write encapsulation.
 */
import sharedModels from "../../../shared/models.json" with { type: "json" };
import { DEFAULT_AUTO_START_SITES, isKeylessPreset, normalizeSiteList } from "./page-policy.ts";
import type {
  AsrModel,
  ConfigStore,
  LookaheadSettings,
  PlaybackSettings,
  ProviderConfig,
  ReasoningEffort,
  RuntimeCloudConfig,
  SourceLanguage,
  SubtitleSourceSetting,
  TranslationPreset,
  TtsModel,
  TtsVoice,
  VideoDubbingSettings,
} from "./types.ts";

export const VALID_TTS_MODELS: readonly TtsModel[] = sharedModels.validTtsModels as TtsModel[];
export const VALID_TTS_VOICES: readonly TtsVoice[] = sharedModels.validTtsVoices as TtsVoice[];
export const VALID_ASR_MODELS: readonly AsrModel[] = sharedModels.validAsrModels as AsrModel[];
export const SOURCE_LANGUAGES: readonly SourceLanguage[] = sharedModels.sourceLanguages as SourceLanguage[];
export const MODEL_DEFAULTS = sharedModels.defaults;
export const MODEL_PRESETS = sharedModels.presets;
export const VALID_REASONING_EFFORTS: readonly ReasoningEffort[] = ["none", "minimal", "low", "medium", "high"];

export type KeyedProviderPreset = "openai" | "chatecnu" | "custom" | "local_kobold" | "local_llama";

export const KEYED_PROVIDER_PRESETS: readonly KeyedProviderPreset[] = [
  "openai",
  "chatecnu",
  "custom",
  "local_kobold",
  "local_llama",
];

export function videoDubbingSettings(s: Record<string, unknown> = {}): VideoDubbingSettings {
  const vol = Number(s.videoDubbingOriginalVolume);
  return {
    videoDubbingEnabled: s.videoDubbingEnabled === true,
    videoDubbingMode: s.videoDubbingMode === "mute" ? "mute" : "duck",
    videoDubbingVoice: VALID_TTS_VOICES.includes(s.videoDubbingVoice as TtsVoice)
      ? (s.videoDubbingVoice as TtsVoice)
      : (MODEL_DEFAULTS.ttsVoice as TtsVoice),
    videoDubbingModel: VALID_TTS_MODELS.includes(s.videoDubbingModel as TtsModel)
      ? (s.videoDubbingModel as TtsModel)
      : (MODEL_DEFAULTS.ttsModel as TtsModel),
    videoDubbingOriginalVolume: Number.isFinite(vol) ? Math.max(0, Math.min(0.5, Math.round(vol * 100) / 100)) : 0.12,
  };
}

export function lookaheadSettings(s: Record<string, unknown> = {}): LookaheadSettings {
  const delay = s.lookaheadDelaySec as number;
  return {
    lookaheadEnabled: s.lookaheadEnabled !== false,
    lookaheadDelaySec: Number.isFinite(delay) ? Math.max(0, Math.min(60, Math.round(delay * 2) / 2)) : 5,
    lookaheadAlign: s.lookaheadAlign === "end" ? "end" : "start",
  };
}

export function playbackSettings(s: Record<string, unknown> = {}): PlaybackSettings {
  const clamp = (n: unknown, min: number, max: number, fallback: number): number =>
    Number.isFinite(n as number) ? Math.max(min, Math.min(max, Math.round(n as number))) : fallback;
  const src = s.subtitleSource as SubtitleSourceSetting;
  return {
    ...lookaheadSettings(s),
    subtitleSource: (["native", "mse", "capture"] as const).includes(src as "native" | "mse" | "capture")
      ? src
      : "auto",
    pretranslateHorizonSec: clamp(s.pretranslateHorizonSec, 15, 90, 45),
    avOffsetMs: clamp(s.avOffsetMs, -500, 500, 0),
  };
}

export function isKeylessTranslationPreset(preset?: string): boolean {
  return isKeylessPreset(preset);
}

export function buildDefaultStore(): ConfigStore {
  return {
    configVersion: 2,
    ...playbackSettings(),
    ...videoDubbingSettings(),
    runMode: "cloud",
    sourceLanguage: "auto",
    openaiAsrModel: MODEL_DEFAULTS.asrModel as AsrModel,
    realtimeDubbingEnabled: false,
    translationEnabled: true,
    aiSegmentationEnabled: true,
    speakerDiarization: false,
    traceBodyEnabled: false,
    autoStartEnabled: false,
    autoStartSites: [...DEFAULT_AUTO_START_SITES],
    ruleSubscriptionUrl: "",
    reasoningEffort: "none",
    fastTranslationModel: MODEL_DEFAULTS.fastTranslationModel,
    translationPreset: "openai",
    glossaryPrompt: "",
    customSystemPrompt: "",
    silenceCommitMs: 950,
    maxSegmentSec: 7.5,
    mlxModel: MODEL_DEFAULTS.mlxModel,
    backendUrl: MODEL_DEFAULTS.backendUrl,
    providers: {
      openai: {
        baseUrl: MODEL_PRESETS.openai.baseUrl,
        model: MODEL_PRESETS.openai.model,
        apiKey: "",
      },
      google: {
        baseUrl: MODEL_PRESETS.google.baseUrl,
        model: MODEL_PRESETS.google.model,
        apiKey: "",
      },
      microsoft: {
        baseUrl: MODEL_PRESETS.microsoft.baseUrl,
        model: MODEL_PRESETS.microsoft.model,
        apiKey: "",
      },
      chatecnu: {
        baseUrl: MODEL_PRESETS.chatecnu.baseUrl,
        model: MODEL_PRESETS.chatecnu.model,
        apiKey: "",
      },
      local_kobold: {
        baseUrl: MODEL_PRESETS.local_kobold.baseUrl,
        model: MODEL_PRESETS.local_kobold.model,
        apiKey: "",
      },
      local_llama: {
        baseUrl: MODEL_PRESETS.local_llama.baseUrl,
        model: MODEL_PRESETS.local_llama.model,
        apiKey: "",
      },
      custom: {
        baseUrl: MODEL_PRESETS.custom.baseUrl,
        model: MODEL_PRESETS.custom.model,
        apiKey: "",
      },
    },
  };
}

export function maskSecret(key: string): string {
  if (!key) return "";
  if (key.length <= 10) return "****";
  return `${key.slice(0, 6)}...${key.slice(-4)}`;
}

export async function webpageProviderId(
  cfg: Pick<RuntimeCloudConfig, "translationPreset" | "translationBaseUrl" | "translationModel">
): Promise<string> {
  const identity = [cfg.translationPreset, cfg.translationModel, endpointIdentity(cfg.translationBaseUrl || "")];
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(identity)));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function endpointIdentity(raw: string): string {
  const value = raw.trim();
  try {
    const url = new URL(value);
    return url.href.replace(/\/+$/, "");
  } catch {
    return value.replace(/\/+$/, "");
  }
}

export function getModelsForEndpoint(cache: Record<string, string[]>, preset: TranslationPreset, url: string): string[] {
  const base = endpointIdentity(url);
  const scoped = cache[preset + ":" + base];
  if (Array.isArray(scoped)) return scoped;
  return base === endpointIdentity(MODEL_PRESETS[preset].baseUrl) && Array.isArray(cache[preset]) ? cache[preset] : [];
}

export function assertProviderEndpointKeySafety(
  previous: Pick<ConfigStore, "providers"> | null | undefined,
  next: Pick<ConfigStore, "providers">,
  presets: readonly KeyedProviderPreset[] = KEYED_PROVIDER_PRESETS
): void {
  if (!previous?.providers) return;
  for (const name of presets) {
    const oldP = previous.providers[name];
    const nextP = next.providers[name];
    if (!oldP || !nextP) continue;
    if (endpointIdentity(oldP.baseUrl) !== endpointIdentity(nextP.baseUrl) &&
        oldP.apiKey.trim() && nextP.apiKey.trim() === oldP.apiKey.trim()) {
      throw new Error("服务地址已更改，请清空旧密钥或填写新密钥。");
    }
  }
}

export function normalizeStore(raw?: unknown): ConfigStore {
  const def = buildDefaultStore();
  const s = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const rawProviders = (s.providers && typeof s.providers === "object" ? s.providers : null) as
    | Record<string, Partial<ProviderConfig>>
    | null;

  const providers = {} as Record<TranslationPreset, ProviderConfig>;
  for (const name of Object.keys(def.providers) as TranslationPreset[]) {
    const saved = rawProviders?.[name] || {};
    providers[name] = {
      baseUrl: saved.baseUrl || def.providers[name].baseUrl,
      model: saved.model || def.providers[name].model,
      apiKey: saved.apiKey !== undefined && saved.apiKey !== "" ? saved.apiKey : def.providers[name].apiKey,
    };
  }

  // Migrate legacy flat userConfig fields cleanly if present
  if (!rawProviders) {
    const legacyPreset = (s.translationPreset as TranslationPreset) || "openai";
    if (Object.hasOwn(providers, legacyPreset)) {
      if (typeof s.translationBaseUrl === "string" && s.translationBaseUrl)
        providers[legacyPreset].baseUrl = s.translationBaseUrl;
      if (typeof s.translationModel === "string" && s.translationModel)
        providers[legacyPreset].model = s.translationModel;
      if (typeof s.translationApiKey === "string" && s.translationApiKey)
        providers[legacyPreset].apiKey = s.translationApiKey;
    }
    if (typeof s.openaiAsrApiKey === "string" && s.openaiAsrApiKey) {
      providers.openai.apiKey = s.openaiAsrApiKey;
    }
  }

  if (!(Number(s.configVersion) >= 2) && providers.openai.model === MODEL_DEFAULTS.legacyOpenaiModel) {
    providers.openai.model = def.providers.openai.model;
  }

  const preset: TranslationPreset =
    typeof s.translationPreset === "string" && Object.hasOwn(providers, s.translationPreset)
      ? (s.translationPreset as TranslationPreset)
      : "openai";

  return {
    configVersion: 2,
    ...playbackSettings(s),
    ...videoDubbingSettings(s),
    runMode: s.runMode === "local" ? "local" : "cloud",
    sourceLanguage: SOURCE_LANGUAGES.includes(s.sourceLanguage as SourceLanguage)
      ? (s.sourceLanguage as SourceLanguage)
      : "auto",
    openaiAsrModel: VALID_ASR_MODELS.includes(s.openaiAsrModel as AsrModel)
      ? (s.openaiAsrModel as AsrModel)
      : (MODEL_DEFAULTS.asrModel as AsrModel),
    realtimeDubbingEnabled: s.realtimeDubbingEnabled === true,
    translationEnabled: s.translationEnabled !== false,
    aiSegmentationEnabled: s.aiSegmentationEnabled !== false,
    speakerDiarization: s.speakerDiarization === true,
    traceBodyEnabled: s.traceBodyEnabled === true,
    autoStartEnabled: s.autoStartEnabled === true,
    autoStartSites: s.autoStartSites !== undefined ? normalizeSiteList(s.autoStartSites) : [...DEFAULT_AUTO_START_SITES],
    ruleSubscriptionUrl: typeof s.ruleSubscriptionUrl === "string" ? s.ruleSubscriptionUrl.trim() : "",
    reasoningEffort: VALID_REASONING_EFFORTS.includes(s.reasoningEffort as ReasoningEffort)
      ? (s.reasoningEffort as ReasoningEffort)
      : "none",
    fastTranslationModel:
      s.fastTranslationModel !== undefined
        ? (typeof s.fastTranslationModel === "string" ? s.fastTranslationModel.trim() : "")
        : MODEL_DEFAULTS.fastTranslationModel,
    translationPreset: preset,
    glossaryPrompt: typeof s.glossaryPrompt === "string" ? s.glossaryPrompt : "",
    customSystemPrompt: typeof s.customSystemPrompt === "string" ? s.customSystemPrompt : "",
    silenceCommitMs:
      Number.isFinite(Number(s.silenceCommitMs)) && Number(s.silenceCommitMs) > 0
        ? Math.max(250, Math.min(2000, Math.round(Number(s.silenceCommitMs))))
        : 950,
    maxSegmentSec:
      Number.isFinite(Number(s.maxSegmentSec)) && Number(s.maxSegmentSec) > 0
        ? Math.max(2, Math.min(30, Number(s.maxSegmentSec)))
        : 7.5,
    mlxModel: (typeof s.mlxModel === "string" && s.mlxModel) || MODEL_DEFAULTS.mlxModel,
    backendUrl: ((typeof s.backendUrl === "string" && s.backendUrl) || MODEL_DEFAULTS.backendUrl).replace(/\/+$/, ""),
    providers,
  };
}

export function toRuntimeCloudConfig(store?: unknown): RuntimeCloudConfig {
  const norm = normalizeStore(store);
  const activeProvider = norm.providers[norm.translationPreset] || norm.providers.openai;
  const openaiProvider = norm.providers.openai;

  return {
    configVersion: 2,
    ...playbackSettings(norm as unknown as Record<string, unknown>),
    ...videoDubbingSettings(norm as unknown as Record<string, unknown>),
    runMode: norm.runMode,
    sourceLanguage: norm.sourceLanguage,
    openaiAsrModel: norm.openaiAsrModel,
    realtimeDubbingEnabled: norm.realtimeDubbingEnabled,
    openaiAsrBaseUrl: openaiProvider.baseUrl || MODEL_PRESETS.openai.baseUrl,
    openaiAsrApiKey: openaiProvider.apiKey,
    translationEnabled: norm.translationEnabled,
    aiSegmentationEnabled: norm.aiSegmentationEnabled,
    speakerDiarization: norm.speakerDiarization,
    autoStartEnabled: norm.autoStartEnabled,
    autoStartSites: norm.autoStartSites,
    ruleSubscriptionUrl: norm.ruleSubscriptionUrl,
    reasoningEffort: norm.reasoningEffort,
    fastTranslationModel: norm.fastTranslationModel,
    translationPreset: norm.translationPreset,
    translationBaseUrl: activeProvider.baseUrl,
    translationModel: activeProvider.model,
    translationApiKey: activeProvider.apiKey,
    glossaryPrompt: norm.glossaryPrompt,
    customSystemPrompt: norm.customSystemPrompt,
    silenceCommitMs: norm.silenceCommitMs,
    maxSegmentSec: norm.maxSegmentSec,
    mlxModel: norm.mlxModel,
    backendUrl: norm.backendUrl,
  };
}

// --- Storage & runtime sync adapters ---

export interface ConfigStorageChange {
  configStore?: ConfigStore;
  backendToken?: string;
  cachedModelsByPreset?: Record<string, string[]>;
  latencyTelemetry?: unknown;
}

export interface ConfigStorageAdapter {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  subscribe?: (listener: (change: ConfigStorageChange) => void) => () => void;
}

export interface ConfigSyncAdapter {
  syncLocal?: () => Promise<{ ok?: boolean }>;
  updateTab?: (tabId: number) => Promise<{ ok?: boolean }>;
}

export function createChromeConfigStorage(): ConfigStorageAdapter {
  return {
    get: (keys) => chrome.storage.local.get(keys),
    set: (items) => chrome.storage.local.set(items),
    subscribe: (listener) => {
      if (!chrome.storage?.onChanged) return () => {};
      const handler = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
        if (area !== "local") return;
        const next: ConfigStorageChange = {};
        let any = false;
        if (changes.configStore?.newValue) {
          next.configStore = normalizeStore(changes.configStore.newValue);
          any = true;
        }
        if (Object.prototype.hasOwnProperty.call(changes, "backendToken")) {
          next.backendToken = String(changes.backendToken.newValue || "");
          any = true;
        }
        if (changes.cachedModelsByPreset?.newValue && typeof changes.cachedModelsByPreset.newValue === "object") {
          next.cachedModelsByPreset = changes.cachedModelsByPreset.newValue as Record<string, string[]>;
          any = true;
        }
        if (changes.latencyTelemetry) {
          next.latencyTelemetry = changes.latencyTelemetry.newValue;
          any = true;
        }
        if (any) listener(next);
      };
      chrome.storage.onChanged.addListener(handler);
      return () => chrome.storage.onChanged.removeListener(handler);
    },
  };
}

export function createChromeConfigSync(): ConfigSyncAdapter {
  return {
    syncLocal: () => chrome.runtime.sendMessage({ type: "SYNC_LOCAL" }),
    updateTab: (tabId) => chrome.runtime.sendMessage({ type: "UPDATE_CLOUD_CONFIG", tabId }),
  };
}

export function createMemoryConfigStorage(seed: Record<string, unknown> = {}): ConfigStorageAdapter & {
  data: Record<string, unknown>;
} {
  const data: Record<string, unknown> = structuredClone(seed);
  const listeners = new Set<(change: ConfigStorageChange) => void>();
  return {
    data,
    async get(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const k of list) {
        if (k in data) out[k] = structuredClone(data[k]);
      }
      return out;
    },
    async set(items) {
      const change: ConfigStorageChange = {};
      let any = false;
      for (const [k, v] of Object.entries(items)) {
        data[k] = structuredClone(v);
        if (k === "configStore" && v) {
          change.configStore = normalizeStore(v);
          any = true;
        } else if (k === "backendToken") {
          change.backendToken = String(v || "");
          any = true;
        } else if (k === "cachedModelsByPreset" && v && typeof v === "object") {
          change.cachedModelsByPreset = structuredClone(v) as Record<string, string[]>;
          any = true;
        } else if (k === "latencyTelemetry") {
          change.latencyTelemetry = structuredClone(v);
          any = true;
        }
      }
      if (any) {
        for (const fn of listeners) fn(change);
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export interface SaveConfigOptions {
  tabId?: number;
  syncLocal?: boolean;
  backendToken?: string;
  syncBackend?: (runtime: RuntimeCloudConfig) => Promise<{ ok?: boolean }>;
  /** @deprecated Endpoint protection is always enforced for every keyed preset. */
  checkEndpointKeySafety?: boolean;
  safetyPresets?: readonly KeyedProviderPreset[];
}

export type ConfigFailure = "validation" | "storage" | "sync";
export class ConfigError extends Error {
  readonly kind: ConfigFailure;
  constructor(kind: ConfigFailure, message: string, cause?: unknown) {
    super(message, { cause });
    this.kind = kind;
  }
}

export type ConfigDelta = Partial<Omit<ConfigStore, "configVersion" | "providers">> & {
  providers?: Partial<Record<TranslationPreset, Partial<ProviderConfig>>>;
};

// Only submit changed leaves. Guard key/model edits against a concurrently replaced endpoint.
export function configDelta(base: ConfigStore, next: ConfigStore): ConfigDelta {
  const delta: ConfigDelta = {};
  for (const k of Object.keys(next) as (keyof ConfigStore)[]) {
    if (k === "providers" || k === "configVersion") continue;
    if (JSON.stringify(base[k]) !== JSON.stringify(next[k])) Object.assign(delta, { [k]: next[k] });
  }
  for (const preset of KEYED_PROVIDER_PRESETS) {
    const edits: Partial<ProviderConfig> = {};
    for (const k of ["model", "apiKey", "baseUrl"] as const) {
      if (next.providers[preset][k] !== base.providers[preset][k]) edits[k] = next.providers[preset][k];
    }
    if (Object.keys(edits).length) (delta.providers ??= {})[preset] = edits;
  }
  return delta;
}

export function mergeConfigDelta(draft: ConfigStore, delta: ConfigDelta,
  endpoints: Partial<Record<TranslationPreset, string>> = {}): ConfigStore {
  for (const [k, value] of Object.entries(delta)) {
    if (k === "providers") continue;
    if (!Object.hasOwn(draft, k) || k === "configVersion") throw new Error("无效配置字段");
    Object.assign(draft, { [k]: value });
  }
  for (const [name, fields] of Object.entries(delta.providers ?? {})) {
    const preset = name as KeyedProviderPreset;
    if (!KEYED_PROVIDER_PRESETS.includes(preset)) throw new Error("无效翻译服务");
    const provider = draft.providers[preset];
    if (endpointIdentity(provider.baseUrl) !== endpointIdentity(endpoints[preset] ?? "")) {
      throw new Error("服务地址已被其他窗口更改，请核对后重试。");
    }
    for (const [k, value] of Object.entries(fields)) {
      if (!["model", "apiKey", "baseUrl"].includes(k) || typeof value !== "string") throw new Error("无效服务配置");
      Object.assign(provider, { [k]: value });
    }
  }
  return draft;
}

export type ConfigPatchInput = Partial<ConfigStore> | ((latest: ConfigStore) => ConfigStore | Record<string, unknown>);

export class ConfigRepository {
  private static readonly queues = new WeakMap<ConfigStorageAdapter, Promise<unknown>>();
  private readonly storage: ConfigStorageAdapter;
  private readonly sync: ConfigSyncAdapter;

  constructor(storage: ConfigStorageAdapter, sync: ConfigSyncAdapter = {}) {
    this.storage = storage;
    this.sync = sync;
  }

  private serialize<T>(op: () => Promise<T>): Promise<T> {
    const queues = ConfigRepository.queues;
    const next = (queues.get(this.storage) ?? Promise.resolve()).catch(() => {}).then(op);
    queues.set(this.storage, next);
    return next;
  }

  load(): Promise<ConfigStore> {
    return this.serialize(() => this.readLatest(true));
  }

  private async readLatest(migrate: boolean): Promise<ConfigStore> {
    const res = await this.storage.get(["configStore", "userConfig"]);
    const raw = (res?.configStore || res?.userConfig) as Record<string, unknown> | undefined;
    const norm = normalizeStore(raw);
    if (migrate && raw && !(Number(raw.configVersion) >= 2)) {
      await this.storage.set({ configStore: norm, userConfig: toRuntimeCloudConfig(norm) });
    }
    return norm;
  }

  loadWithMetadata() {
    return this.serialize(() => this.readMetadata());
  }

  private async readMetadata(): Promise<{
    store: ConfigStore;
    backendToken: string;
    cachedModels: Record<string, string[]>;
  }> {
    const [store, meta] = await Promise.all([
      this.readLatest(true),
      this.storage.get(["backendToken", "cachedModelsByPreset"]),
    ]);
    const cachedModels =
      meta?.cachedModelsByPreset && typeof meta.cachedModelsByPreset === "object"
        ? (meta.cachedModelsByPreset as Record<string, string[]>)
        : {};
    return {
      store,
      backendToken: String(meta?.backendToken || ""),
      cachedModels,
    };
  }

  save(nextStore: unknown, opts: SaveConfigOptions = {}) {
    return this.commit(() => nextStore, { syncLocal: true, ...opts });
  }

  patch(updater: ConfigPatchInput, opts: SaveConfigOptions = {}) {
    return this.commit(typeof updater === "function" ? updater : (draft) => ({ ...draft, ...updater }), opts);
  }

  // Full saves sync by default. Incremental writes opt in (session-only updates must not sync).
  private commit(update: (draft: ConfigStore) => unknown, opts: SaveConfigOptions) {
    return this.serialize(async () => {
      let phase: ConfigFailure = "storage";
      let message = "配置读取失败。";
      try {
        const previous = await this.readLatest(false);
        phase = "validation";
        const draft = typeof structuredClone === "function" ? structuredClone(previous) : normalizeStore(previous);
        const store = normalizeStore(update(draft));
        assertProviderEndpointKeySafety(previous, store);
        const runtime = toRuntimeCloudConfig(store);
        const token = opts.backendToken === undefined ? {} : { backendToken: opts.backendToken };
        phase = "storage";
        message = "配置写入失败。";
        await this.storage.set({ configStore: store, userConfig: runtime, ...token });
        phase = "sync";
        const sync = opts.syncBackend ?? this.sync.syncLocal;
        if (opts.syncLocal && runtime.runMode === "local" && sync) {
          message = "默认配置已保存，本地同步失败。请检查 MLX 服务和配对令牌。";
          if (!(await sync(runtime))?.ok) throw new Error(message);
        }
        if (opts.tabId != null && this.sync.updateTab) {
          message = "默认配置已保存，但当前标签页未更新。";
          if (!(await this.sync.updateTab(opts.tabId))?.ok) throw new Error(message);
        }
        return { store, runtime, ...token };
      } catch (error) {
        throw new ConfigError(phase, phase === "validation" && error instanceof Error ? error.message : message, error);
      }
    });
  }

  async reset() {
    const saved = await this.save(buildDefaultStore(), { backendToken: "", syncLocal: false });
    return { ...saved, backendToken: "" };
  }

  async getBackendToken(): Promise<string> {
    const res = await this.storage.get("backendToken");
    return String(res?.backendToken || "");
  }

  async setBackendToken(token: string): Promise<void> {
    await this.serialize(() => this.storage.set({ backendToken: String(token || "") }));
  }

  async getCachedModels(): Promise<Record<string, string[]>> {
    const res = await this.storage.get("cachedModelsByPreset");
    return res?.cachedModelsByPreset && typeof res.cachedModelsByPreset === "object"
      ? (res.cachedModelsByPreset as Record<string, string[]>)
      : {};
  }

  async saveCachedModels(
    preset: TranslationPreset,
    baseUrl: string,
    models: string[],
    baseChanged: boolean
  ): Promise<Record<string, string[]>> {
    return this.serialize(async () => {
      const base = endpointIdentity(baseUrl);
      const next = { ...await this.getCachedModels(), [preset + ":" + base]: models };
      if (!baseChanged && base === endpointIdentity(MODEL_PRESETS[preset].baseUrl)) next[preset] = models;
      await this.storage.set({ cachedModelsByPreset: next });
      return next;
    });
  }

  subscribe(listener: (change: ConfigStorageChange) => void): () => void {
    return this.storage.subscribe ? this.storage.subscribe(listener) : () => {};
  }
}

export const defaultConfigRepo = new ConfigRepository(createChromeConfigStorage(), createChromeConfigSync());

export function loadConfigStore(): Promise<ConfigStore> {
  return defaultConfigRepo.load();
}

export async function saveConfigStore(
  store: unknown,
  tabId?: number,
  opts: Omit<SaveConfigOptions, "tabId"> = {}
): Promise<{ store: ConfigStore; runtime: RuntimeCloudConfig; backendToken?: string }> {
  return defaultConfigRepo.save(store, { syncLocal: true, ...opts, tabId });
}

export function patchConfigStore(
  updater: ConfigPatchInput,
  opts: SaveConfigOptions = {}
): Promise<{ store: ConfigStore; runtime: RuntimeCloudConfig; backendToken?: string }> {
  return defaultConfigRepo.patch(updater, opts);
}

export function resetConfigStore(): Promise<{ store: ConfigStore; runtime: RuntimeCloudConfig; backendToken: string }> {
  return defaultConfigRepo.reset();
}

export function getBackendToken(): Promise<string> {
  return defaultConfigRepo.getBackendToken();
}

export function getCachedModels(): Promise<Record<string, string[]>> {
  return defaultConfigRepo.getCachedModels();
}

export function saveCachedModels(
  preset: TranslationPreset,
  baseUrl: string,
  models: string[],
  baseChanged: boolean
): Promise<Record<string, string[]>> {
  return defaultConfigRepo.saveCachedModels(preset, baseUrl, models, baseChanged);
}

export function subscribeConfigChanges(listener: (change: ConfigStorageChange) => void): () => void {
  return defaultConfigRepo.subscribe(listener);
}
