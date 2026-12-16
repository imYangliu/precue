import { DEFAULT_AUTO_START_SITES, normalizeSiteList } from "../shared/page-policy.ts";
import {
  assertProviderEndpointKeySafety,
  buildDefaultStore,
  ConfigError,
  endpointIdentity,
  getModelsForEndpoint,
  maskSecret,
  MODEL_DEFAULTS,
  MODEL_PRESETS,
  normalizeStore,
} from "../shared/config-store.ts";
import type { ConfigStore, ProviderConfig, TranslationPreset } from "../shared/types.ts";
import { configClient } from "./config-client.ts";
import { initPlaybackUI } from "./lookahead-ui.ts";

const PRESET_NAMES: Record<TranslationPreset, string> = {
  openai: "OpenAI",
  google: "Google 翻译（联网，免 Key）",
  microsoft: "微软 Edge 翻译（联网，免 Key）",
  chatecnu: "ChatECNU",
  local_kobold: "Koboldcpp",
  local_llama: "llama.cpp",
  custom: "自定义 API",
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const els = {
  restoreDefaultsBtn: $<HTMLButtonElement>("restoreDefaultsBtn"),
  saveAllBtn: $<HTMLButtonElement>("saveAllBtn"),
  saveShortcutHint: document.getElementById("saveShortcutHint"),
  globalToast: $<HTMLElement>("globalToast"),
  dirtyBadge: document.getElementById("dirtyBadge"),
  runModeBadge: document.getElementById("runModeBadge"),
  localTokenTag: document.getElementById("localTokenTag"),
  openLearningBtn: document.getElementById("openLearningBtn") as HTMLButtonElement | null,
  openTracesBtn: document.getElementById("openTracesBtn") as HTMLButtonElement | null,

  openaiBadge: $<HTMLElement>("openaiBadge"),
  openaiBaseUrl: $<HTMLInputElement>("openaiBaseUrl"),
  openaiApiKey: $<HTMLInputElement>("openaiApiKey"),
  openaiKeyHint: $<HTMLElement>("openaiKeyHint"),
  realtimeDubbingEnabled: $<HTMLInputElement>("realtimeDubbingEnabled"),
  videoDubbingEnabled: $<HTMLInputElement>("videoDubbingEnabled"),
  videoDubbingFields: document.getElementById("videoDubbingFields"),
  videoDubbingMode: $<HTMLSelectElement>("videoDubbingMode"),
  videoDubbingVoice: $<HTMLSelectElement>("videoDubbingVoice"),
  videoDubbingModel: $<HTMLSelectElement>("videoDubbingModel"),
  openaiAsrModel: $<HTMLSelectElement>("openaiAsrModel"),
  openaiModel: $<HTMLInputElement>("openaiModel"),
  fetchOpenaiModelsBtn: $<HTMLButtonElement>("fetchOpenaiModelsBtn"),
  openaiModelsList: $<HTMLDataListElement>("openaiModelsList"),
  openaiModelPicker: $<HTMLSelectElement>("openaiModelPicker"),
  reasoningEffort: $<HTMLSelectElement>("reasoningEffort"),
  fastTranslationModel: $<HTMLInputElement>("fastTranslationModel"),
  testOpenaiBtn: $<HTMLButtonElement>("testOpenaiBtn"),
  useOpenaiBtn: $<HTMLButtonElement>("useOpenaiBtn"),
  openaiFeedback: $<HTMLElement>("openaiFeedback"),

  testGoogleBtn: $<HTMLButtonElement>("testGoogleBtn"),
  useGoogleBtn: $<HTMLButtonElement>("useGoogleBtn"),
  testMicrosoftBtn: $<HTMLButtonElement>("testMicrosoftBtn"),
  useMicrosoftBtn: $<HTMLButtonElement>("useMicrosoftBtn"),
  browserMtFeedback: $<HTMLElement>("browserMtFeedback"),

  ecnuBadge: $<HTMLElement>("ecnuBadge"),
  ecnuBaseUrl: $<HTMLInputElement>("ecnuBaseUrl"),
  ecnuApiKey: $<HTMLInputElement>("ecnuApiKey"),
  ecnuKeyHint: $<HTMLElement>("ecnuKeyHint"),
  ecnuModel: $<HTMLSelectElement>("ecnuModel"),
  ecnuCustomModel: $<HTMLInputElement>("ecnuCustomModel"),
  testEcnuBtn: $<HTMLButtonElement>("testEcnuBtn"),
  useEcnuBtn: $<HTMLButtonElement>("useEcnuBtn"),
  ecnuFeedback: $<HTMLElement>("ecnuFeedback"),

  koboldBaseUrl: $<HTMLInputElement>("koboldBaseUrl"),
  useKoboldBtn: $<HTMLButtonElement>("useKoboldBtn"),
  llamaBaseUrl: $<HTMLInputElement>("llamaBaseUrl"),
  useLlamaBtn: $<HTMLButtonElement>("useLlamaBtn"),
  customBaseUrl: $<HTMLInputElement>("customBaseUrl"),
  customModel: $<HTMLInputElement>("customModel"),
  customApiKey: $<HTMLInputElement>("customApiKey"),
  testCustomBtn: $<HTMLButtonElement>("testCustomBtn"),
  useCustomBtn: $<HTMLButtonElement>("useCustomBtn"),
  customFeedback: $<HTMLElement>("customFeedback"),

  activePresetBadge: $<HTMLElement>("activePresetBadge"),
  backendToken: $<HTMLInputElement>("backendToken"),
  runMode: $<HTMLSelectElement>("runMode"),
  translationPreset: $<HTMLSelectElement>("translationPreset"),
  translationEnabled: $<HTMLInputElement>("translationEnabled"),
  aiSegmentationEnabled: $<HTMLInputElement>("aiSegmentationEnabled"),
  speakerDiarization: $<HTMLInputElement>("speakerDiarization"),
  traceBodyEnabled: $<HTMLInputElement>("traceBodyEnabled"),
  autoStartEnabled: $<HTMLInputElement>("autoStartEnabled"),
  autoStartSites: $<HTMLTextAreaElement>("autoStartSites"),
  siteCountBadge: document.getElementById("siteCountBadge"),
  resetAutoStartSitesBtn: $<HTMLButtonElement>("resetAutoStartSitesBtn"),
  ruleSubscriptionUrl: $<HTMLInputElement>("ruleSubscriptionUrl"),
  syncRulesBtn: $<HTMLButtonElement>("syncRulesBtn"),
  ruleSyncStatus: document.getElementById("ruleSyncStatus"),
  sourceLanguage: $<HTMLSelectElement>("sourceLanguage"),
  silenceCommitMs: $<HTMLInputElement>("silenceCommitMs"),
  glossaryPrompt: $<HTMLInputElement>("glossaryPrompt"),
  customSystemPrompt: $<HTMLTextAreaElement>("customSystemPrompt"),
  translationCacheStats: document.getElementById("translationCacheStats"),
  clearTranslationCacheBtn: document.getElementById("clearTranslationCacheBtn") as HTMLButtonElement | null,
};

function normUrl(url: string, fallback: string): string {
  return (url.trim() || fallback).replace(/\/+$/, "");
}

function readEcnuModel(): string {
  return els.ecnuCustomModel.value.trim() || els.ecnuModel.value || MODEL_PRESETS.chatecnu.model;
}

function readSilenceCommitMs(): number {
  const n = Number(els.silenceCommitMs.value);
  return Number.isFinite(n) && n > 0 ? Math.max(250, Math.min(2000, Math.round(n))) : 950;
}

interface FieldDescriptor {
  id: string;
  controls?: readonly string[];
  readDom: () => unknown;
  readSaved: (store: ConfigStore, token: string) => unknown;
  writeDom: (store: ConfigStore, token: string) => void;
  applyDraft?: (draft: Record<string, unknown>, providers: Record<TranslationPreset, ProviderConfig>) => void;
}

function checkboxField(
  id: string,
  el: HTMLInputElement,
  key: keyof ConfigStore,
  defaultTrue = false
): FieldDescriptor {
  return {
    id,
    readDom: () => el.checked,
    readSaved: (s) => (defaultTrue ? s[key] !== false : Boolean(s[key])),
    writeDom: (s) => {
      el.checked = defaultTrue ? s[key] !== false : Boolean(s[key]);
    },
    applyDraft: (d) => {
      d[key] = el.checked;
    },
  };
}

function selectField(
  id: string,
  el: HTMLSelectElement,
  key: keyof ConfigStore,
  fallback = "",
  onWrite?: (s: ConfigStore) => void
): FieldDescriptor {
  return {
    id,
    readDom: () => el.value || fallback,
    readSaved: (s) => String(s[key] || fallback),
    writeDom: (s) => {
      onWrite?.(s);
      el.value = String(s[key] || fallback);
    },
    applyDraft: (d) => {
      d[key] = el.value || fallback;
    },
  };
}

function textField(
  id: string,
  el: HTMLInputElement | HTMLTextAreaElement,
  key: keyof ConfigStore,
  fallback = ""
): FieldDescriptor {
  return {
    id,
    readDom: () => el.value.trim(),
    readSaved: (s) => String(s[key] ?? fallback),
    writeDom: (s) => {
      el.value = String(s[key] ?? fallback);
    },
    applyDraft: (d) => {
      d[key] = el.value.trim();
    },
  };
}

function providerUrlField(
  id: string,
  el: HTMLInputElement,
  preset: TranslationPreset,
  onWrite?: () => void
): FieldDescriptor {
  const defUrl = MODEL_PRESETS[preset].baseUrl;
  return {
    id,
    readDom: () => normUrl(el.value, defUrl),
    readSaved: (s) => normUrl(s.providers[preset].baseUrl, defUrl),
    writeDom: (s) => {
      el.value = s.providers[preset].baseUrl;
      onWrite?.();
    },
    applyDraft: (_d, p) => {
      p[preset].baseUrl = normUrl(el.value, defUrl);
    },
  };
}

function providerKeyField(id: string, el: HTMLInputElement, preset: TranslationPreset): FieldDescriptor {
  return {
    id,
    readDom: () => el.value.trim(),
    readSaved: (s) => s.providers[preset].apiKey,
    writeDom: (s) => {
      el.value = s.providers[preset].apiKey;
    },
    applyDraft: (_d, p) => {
      p[preset].apiKey = el.value.trim();
    },
  };
}

function providerModelField(
  id: string,
  el: HTMLInputElement,
  preset: TranslationPreset,
  onWrite?: () => void
): FieldDescriptor {
  const defModel = MODEL_PRESETS[preset].model;
  return {
    id,
    readDom: () => el.value.trim() || defModel,
    readSaved: (s) => s.providers[preset].model,
    writeDom: (s) => {
      el.value = s.providers[preset].model;
      onWrite?.();
    },
    applyDraft: (_d, p) => {
      p[preset].model = el.value.trim() || defModel;
    },
  };
}

// Single declarative schema replacing 5 parallel 32-case switch/map structures
const FIELD_SPECS: readonly FieldDescriptor[] = [
  selectField("translationPreset", els.translationPreset, "translationPreset", "openai"),
  selectField("sourceLanguage", els.sourceLanguage, "sourceLanguage", "auto", () => {
    if (els.sourceLanguage.options[0]) els.sourceLanguage.options[0].textContent = chrome.i18n.getMessage("sourceAuto");
  }),
  checkboxField("translationEnabled", els.translationEnabled, "translationEnabled", true),
  checkboxField("aiSegmentationEnabled", els.aiSegmentationEnabled, "aiSegmentationEnabled", true),
  checkboxField("traceBodyEnabled", els.traceBodyEnabled, "traceBodyEnabled"),
  checkboxField("autoStartEnabled", els.autoStartEnabled, "autoStartEnabled"),
  checkboxField("speakerDiarization", els.speakerDiarization, "speakerDiarization"),
  selectField("runMode", els.runMode, "runMode", "cloud"),
  {
    id: "silenceCommitMs",
    readDom: () => readSilenceCommitMs(),
    readSaved: (s) => s.silenceCommitMs,
    writeDom: (s) => {
      els.silenceCommitMs.value = String(s.silenceCommitMs);
    },
    applyDraft: (d) => {
      d.silenceCommitMs = readSilenceCommitMs();
    },
  },
  {
    id: "backendToken",
    readDom: () => els.backendToken.value.trim(),
    readSaved: (_s, token) => token,
    writeDom: (_s, token) => {
      els.backendToken.value = token;
    },
  },
  providerUrlField("openaiBaseUrl", els.openaiBaseUrl, "openai", () => syncCachedOpenaiModelsForEndpoint()),
  providerKeyField("openaiApiKey", els.openaiApiKey, "openai"),
  providerModelField("openaiModel", els.openaiModel, "openai", () => syncOpenaiModelPickerSelection()),
  selectField("openaiAsrModel", els.openaiAsrModel, "openaiAsrModel", MODEL_DEFAULTS.asrModel),
  selectField("reasoningEffort", els.reasoningEffort, "reasoningEffort", "none"),
  textField("fastTranslationModel", els.fastTranslationModel, "fastTranslationModel", MODEL_DEFAULTS.fastTranslationModel),
  providerUrlField("ecnuBaseUrl", els.ecnuBaseUrl, "chatecnu"),
  providerKeyField("ecnuApiKey", els.ecnuApiKey, "chatecnu"),
  {
    id: "ecnuModel",
    controls: ["ecnuModel", "ecnuCustomModel"],
    readDom: () => readEcnuModel(),
    readSaved: (s) => s.providers.chatecnu.model,
    writeDom: (s) => {
      const m = s.providers.chatecnu.model;
      if (m === MODEL_PRESETS.chatecnu.model || m === "ecnu-max") {
        els.ecnuModel.value = m;
        els.ecnuCustomModel.value = "";
      } else {
        els.ecnuModel.value = MODEL_PRESETS.chatecnu.model;
        els.ecnuCustomModel.value = m;
      }
    },
    applyDraft: (_d, p) => {
      p.chatecnu.model = readEcnuModel();
    },
  },
  providerUrlField("koboldBaseUrl", els.koboldBaseUrl, "local_kobold"),
  providerUrlField("llamaBaseUrl", els.llamaBaseUrl, "local_llama"),
  providerUrlField("customBaseUrl", els.customBaseUrl, "custom"),
  providerModelField("customModel", els.customModel, "custom"),
  providerKeyField("customApiKey", els.customApiKey, "custom"),
  checkboxField("videoDubbingEnabled", els.videoDubbingEnabled, "videoDubbingEnabled"),
  selectField("videoDubbingMode", els.videoDubbingMode, "videoDubbingMode", "duck"),
  selectField("videoDubbingVoice", els.videoDubbingVoice, "videoDubbingVoice", MODEL_DEFAULTS.ttsVoice),
  selectField("videoDubbingModel", els.videoDubbingModel, "videoDubbingModel", MODEL_DEFAULTS.ttsModel),
  {
    id: "autoStartSites",
    readDom: () => normalizeSiteList(els.autoStartSites.value).join("\n"),
    readSaved: (s) => (s.autoStartSites || DEFAULT_AUTO_START_SITES).join("\n"),
    writeDom: (s) => {
      els.autoStartSites.value = (s.autoStartSites || DEFAULT_AUTO_START_SITES).join("\n");
    },
    applyDraft: (d) => {
      d.autoStartSites = normalizeSiteList(els.autoStartSites.value);
    },
  },
  textField("ruleSubscriptionUrl", els.ruleSubscriptionUrl, "ruleSubscriptionUrl", ""),
  textField("glossaryPrompt", els.glossaryPrompt, "glossaryPrompt", ""),
  textField("customSystemPrompt", els.customSystemPrompt, "customSystemPrompt", ""),
];

const FIELD_BY_ID = new Map<string, FieldDescriptor>(FIELD_SPECS.map((f) => [f.id, f]));
const CONTROL_TO_FIELD = new Map<string, string>();
for (const spec of FIELD_SPECS) {
  for (const cid of spec.controls || [spec.id]) CONTROL_TO_FIELD.set(cid, spec.id);
}

const playbackUI = initPlaybackUI();
let initialized = false;
let savedStore: ConfigStore = buildDefaultStore();
let savedToken = "";
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let isDirty = false;
let editRev = 0;
const fieldEditRev = new Map<string, number>();
let fetchModelsSeq = 0;
const feedbackSeq = new WeakMap<HTMLElement, number>();
let cachedModelsMap: Record<string, string[]> = {};

function setMutationButtonsEnabled(enabled: boolean): void {
  const btns = [
    els.saveAllBtn,
    els.restoreDefaultsBtn,
    els.useOpenaiBtn,
    els.useGoogleBtn,
    els.useMicrosoftBtn,
    els.useEcnuBtn,
    els.useKoboldBtn,
    els.useLlamaBtn,
    els.useCustomBtn,
    els.syncRulesBtn,
  ];
  for (const btn of btns) btn.disabled = !enabled;
}

function beforeUnloadGuard(e: BeforeUnloadEvent): void {
  e.preventDefault();
  e.returnValue = "";
}

function setDirtyFlag(next: boolean): void {
  if (isDirty === next) return;
  isDirty = next;
  els.dirtyBadge?.classList.toggle("hidden", !next);
  if (next) window.addEventListener("beforeunload", beforeUnloadGuard);
  else window.removeEventListener("beforeunload", beforeUnloadGuard);
}

function showToast(msg: string, isError = false): void {
  els.globalToast.textContent = msg;
  els.globalToast.classList.toggle("err", isError);
  els.globalToast.classList.add("is-visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.globalToast.classList.remove("is-visible"), 4500);
}

function showMini(el: HTMLElement, msg: string, isError = false): void {
  el.textContent = msg;
  el.classList.toggle("err", isError);
  el.classList.remove("hidden");
}

function isFieldDirty(fieldId: string, base: ConfigStore = savedStore, baseToken: string = savedToken): boolean {
  const spec = FIELD_BY_ID.get(fieldId);
  return spec ? spec.readDom() !== spec.readSaved(base, baseToken) : false;
}

function getDirtyFields(): Set<string> {
  const dirty = new Set<string>();
  for (const spec of FIELD_SPECS) {
    if (spec.readDom() !== spec.readSaved(savedStore, savedToken)) dirty.add(spec.id);
  }
  return dirty;
}

function syncActivePresetVisuals(): void {
  const persisted = savedStore.translationPreset;
  const draft = (els.translationPreset.value || persisted) as TranslationPreset;
  const isDraftChanged = draft !== persisted;

  els.activePresetBadge.textContent = isDraftChanged
    ? `待保存：${PRESET_NAMES[draft] || draft}`
    : `当前：${PRESET_NAMES[persisted] || persisted}`;
  els.activePresetBadge.className = isDraftChanged ? "pill draft" : "pill online";

  document.querySelectorAll<HTMLElement>("[data-provider-card]").forEach((card) => {
    const list = (card.dataset.providerCard || "").split(",").map((s) => s.trim());
    card.classList.toggle("is-active-provider", list.includes(persisted));
  });
  document.querySelectorAll<HTMLElement>("[data-provider-tile]").forEach((tile) => {
    tile.classList.toggle("is-active-tile", tile.dataset.providerTile === persisted);
  });

  const btnStates: [HTMLButtonElement, TranslationPreset, string, string][] = [
    [els.useOpenaiBtn, "openai", "✓ 当前正在使用", "设为当前翻译后端"],
    [els.useGoogleBtn, "google", "✓ 当前默认", "设为默认"],
    [els.useMicrosoftBtn, "microsoft", "✓ 当前默认", "设为默认"],
    [els.useEcnuBtn, "chatecnu", "✓ 当前正在使用", "设为当前翻译后端"],
    [els.useKoboldBtn, "local_kobold", "✓ 使用中", "使用"],
    [els.useLlamaBtn, "local_llama", "✓ 使用中", "使用"],
    [els.useCustomBtn, "custom", "✓ 当前正在使用", "使用自定义 API"],
  ];
  for (const [btn, target, activeLabel, idleLabel] of btnStates) {
    const active = persisted === target;
    btn.textContent = active ? activeLabel : idleLabel;
    btn.classList.toggle("active-preset-btn", active);
    btn.setAttribute("aria-pressed", String(active));
  }
}

function syncConditionalStates(): void {
  const isLocal = els.runMode.value === "local";
  if (els.runModeBadge) els.runModeBadge.textContent = isLocal ? "本地 MLX 后端" : "纯云端直连";
  if (els.localTokenTag) {
    els.localTokenTag.textContent = isLocal ? "当前模式必填" : "仅本地模式使用";
    els.localTokenTag.classList.toggle("active", isLocal);
  }
  const dubOn = els.videoDubbingEnabled.checked;
  els.videoDubbingFields?.classList.toggle("is-dimmed", !dubOn);
  els.videoDubbingMode.disabled = !dubOn;
  els.videoDubbingVoice.disabled = !dubOn;
  els.videoDubbingModel.disabled = !dubOn;
  if (els.siteCountBadge) {
    els.siteCountBadge.textContent = `共 ${normalizeSiteList(els.autoStartSites.value).length} 个站点`;
  }
}

function recomputeDirty(): void {
  const dirty = getDirtyFields();
  for (const spec of FIELD_SPECS) {
    if (!dirty.has(spec.id)) fieldEditRev.delete(spec.id);
  }
  setDirtyFlag(dirty.size > 0);
  syncActivePresetVisuals();
  syncConditionalStates();
}

function updateSavedBadges(store: ConfigStore): void {
  const oaKey = store.providers.openai.apiKey;
  els.openaiKeyHint.textContent = oaKey ? `(${maskSecret(oaKey)})` : "(未配置)";
  els.openaiBadge.textContent = oaKey ? "已配置" : "未配置";
  els.openaiBadge.className = oaKey ? "pill online" : "pill";

  const ecKey = store.providers.chatecnu.apiKey;
  els.ecnuKeyHint.textContent = ecKey ? `(${maskSecret(ecKey)})` : "(未配置)";
  els.ecnuBadge.textContent = ecKey ? "已配置" : "未配置";
  els.ecnuBadge.className = ecKey ? "pill online" : "pill";
}

function syncUiFromSaved(
  store: ConfigStore,
  token: string,
  opts: { preserveFields?: Set<string>; minEditRev?: number } = {}
): void {
  savedStore = normalizeStore(store);
  savedToken = token;
  updateSavedBadges(savedStore);

  for (const spec of FIELD_SPECS) {
    if (opts.preserveFields?.has(spec.id)) continue;
    if (opts.minEditRev !== undefined && (fieldEditRev.get(spec.id) || 0) > opts.minEditRev) continue;
    spec.writeDom(savedStore, savedToken);
  }
  playbackUI.populate(savedStore);
  els.realtimeDubbingEnabled.checked = savedStore.realtimeDubbingEnabled;
  playbackUI.refreshDubbing();
  recomputeDirty();
}

function buildMergedStore(base: ConfigStore, fieldsToApply: Set<string>): ConfigStore {
  const providers: Record<TranslationPreset, ProviderConfig> = {
    openai: { ...base.providers.openai },
    google: { ...base.providers.google },
    microsoft: { ...base.providers.microsoft },
    chatecnu: { ...base.providers.chatecnu },
    local_kobold: { ...base.providers.local_kobold },
    local_llama: { ...base.providers.local_llama },
    custom: { ...base.providers.custom },
  };
  const draft: Record<string, unknown> = { ...base, providers };
  for (const fieldId of fieldsToApply) {
    FIELD_BY_ID.get(fieldId)?.applyDraft?.(draft, providers);
  }
  return normalizeStore(draft);
}

function validateInputs(inputs: HTMLInputElement[]): boolean {
  for (const input of inputs) {
    if (input.disabled) continue;
    if (!input.checkValidity()) {
      input.reportValidity();
      return false;
    }
  }
  return true;
}

const PROVIDER_FIELDS: Partial<Record<TranslationPreset, readonly string[]>> = {
  openai: ["openaiBaseUrl", "openaiApiKey", "openaiModel", "openaiAsrModel", "reasoningEffort", "fastTranslationModel"],
  chatecnu: ["ecnuBaseUrl", "ecnuApiKey", "ecnuModel"],
  local_kobold: ["koboldBaseUrl"],
  local_llama: ["llamaBaseUrl"],
  custom: ["customBaseUrl", "customModel", "customApiKey"],
};

const PROVIDER_URL_INPUTS: Partial<Record<TranslationPreset, readonly HTMLInputElement[]>> = {
  openai: [els.openaiBaseUrl],
  chatecnu: [els.ecnuBaseUrl],
  local_kobold: [els.koboldBaseUrl],
  local_llama: [els.llamaBaseUrl],
  custom: [els.customBaseUrl],
};

async function saveAll(message = "已保存默认配置。正在运行的标签页请使用弹窗更新或重新启动字幕。"): Promise<ConfigStore> {
  if (!initialized) throw new Error("配置尚未初始化完成");
  const allValidatedInputs = [
    els.openaiBaseUrl,
    els.ecnuBaseUrl,
    els.koboldBaseUrl,
    els.llamaBaseUrl,
    els.customBaseUrl,
    els.ruleSubscriptionUrl,
    els.silenceCommitMs,
  ];
  if (!validateInputs(allValidatedInputs)) {
    throw new Error("请先修正表单中格式无效的地址或数值。");
  }

  const submitRev = editRev;
  const fieldsToApply = getDirtyFields();
  const tokenDirty = fieldsToApply.has("backendToken");
  const nextToken = tokenDirty ? els.backendToken.value.trim() : savedToken;

  try {
    const { store } = await configClient.patch(savedStore, buildMergedStore(savedStore, fieldsToApply), {
      ...(tokenDirty ? { backendToken: nextToken } : {}),
    });
    syncUiFromSaved(store, tokenDirty ? nextToken : savedToken, { minEditRev: submitRev });
    showToast(message);
    return store;
  } catch (err) {
    if (!(err instanceof ConfigError && err.kind === "sync")) throw err;
    const actual = await configClient.loadWithMetadata().catch(() => null);
    if (actual) syncUiFromSaved(actual.store, actual.backendToken, { minEditRev: submitRev });
    throw err;
  }
}

async function activateProvider(preset: TranslationPreset, label: string): Promise<void> {
  if (!initialized) return;
  if (!validateInputs([...(PROVIDER_URL_INPUTS[preset] || [])])) return;
  try {
    const submitRev = editRev;
    const dirtyBefore = getDirtyFields();
    const targetFields = new Set<string>(["translationPreset", ...(PROVIDER_FIELDS[preset] || [])]);
    const preserve = new Set<string>([...dirtyBefore].filter((f) => !targetFields.has(f)));
    try {
      const patched = buildMergedStore(savedStore, targetFields);
      patched.translationPreset = preset;
      const { store } = await configClient.patch(savedStore, patched);
      syncUiFromSaved(store, savedToken, { preserveFields: preserve, minEditRev: submitRev });
      showToast(`默认翻译后端已设为 ${label}`);
    } catch (err) {
      if (!(err instanceof ConfigError && err.kind === "sync")) throw err;
      const actual = await configClient.load().catch(() => null);
      if (actual) syncUiFromSaved(actual, savedToken, { preserveFields: preserve, minEditRev: submitRev });
      throw err;
    }
  } catch (err) {
    showToast((err as Error).message, true);
  }
}

async function testProvider(presetKey: TranslationPreset, feedbackEl: HTMLElement, btnEl: HTMLButtonElement): Promise<void> {
  if (!validateInputs([...(PROVIDER_URL_INPUTS[presetKey] || [])])) return;
  const seq = (feedbackSeq.get(feedbackEl) || 0) + 1;
  feedbackSeq.set(feedbackEl, seq);
  btnEl.disabled = true;
  const label = PRESET_NAMES[presetKey] || presetKey;
  showMini(feedbackEl, `正在测试 ${label} 连通性...`);
  try {
    const latest = await configClient.load();
    const draft = buildMergedStore(latest, new Set(PROVIDER_FIELDS[presetKey] || []));
    if (presetKey !== "google" && presetKey !== "microsoft") {
      assertProviderEndpointKeySafety(latest, draft, [presetKey]);
    }
    const providerOverride =
      presetKey === "google" || presetKey === "microsoft"
        ? undefined
        : {
            baseUrl: draft.providers[presetKey].baseUrl,
            model: draft.providers[presetKey].model,
            apiKey: draft.providers[presetKey].apiKey,
          };
    const res = (await chrome.runtime.sendMessage({
      type: "TEST_TRANSLATION",
      preset: presetKey,
      ...(providerOverride ? { providerOverride } : {}),
      ...(presetKey === "openai" ? { reasoningEffort: draft.reasoningEffort } : {}),
    })) as { ok?: boolean; latencyMs?: number; translation?: string; model?: string; error?: string };
    if (feedbackSeq.get(feedbackEl) !== seq) return;
    if (!res?.ok) throw new Error(res?.error || "翻译测试失败");
    const usedModel = res.model || draft.providers[presetKey].model;
    showMini(feedbackEl, `✓ ${label} 连通成功 (${res.latencyMs}ms · ${usedModel})：${res.translation}`);
  } catch (err) {
    if (feedbackSeq.get(feedbackEl) !== seq) return;
    showMini(feedbackEl, `✕ ${label} 测试失败：${(err as Error).message}`, true);
  } finally {
    btnEl.disabled = false;
  }
}

document.querySelectorAll<HTMLButtonElement>(".toggle-vis").forEach((btn) => {
  btn.addEventListener("click", () => {
    const input = document.getElementById(btn.dataset.target || "") as HTMLInputElement | null;
    if (!input) return;
    const isPass = input.type === "password";
    const fieldLabel = btn.dataset.label || "密钥";
    input.type = isPass ? "text" : "password";
    btn.textContent = isPass ? "隐藏" : "显示";
    btn.setAttribute("aria-pressed", String(isPass));
    btn.setAttribute("aria-label", `${isPass ? "隐藏" : "显示"}${fieldLabel}`);
  });
});

function handleFieldEdit(target: EventTarget | null): void {
  if (!initialized) return;
  const id = (target as HTMLElement | null)?.id;
  if (!id) return;
  const field = CONTROL_TO_FIELD.get(id);
  if (!field) return;
  fieldEditRev.set(field, ++editRev);
  if (field === "openaiBaseUrl") {
    fetchModelsSeq++;
    syncCachedOpenaiModelsForEndpoint();
  }
  if (field === "openaiModel") syncOpenaiModelPickerSelection();
  recomputeDirty();
}

document.querySelector(".content")?.addEventListener("input", (e) => handleFieldEdit(e.target));
document.querySelector(".content")?.addEventListener("change", (e) => handleFieldEdit(e.target));

const reportFailure = (err: Error) => showToast(err.message, true);
els.saveAllBtn.addEventListener("click", () => void saveAll().catch(reportFailure));

els.restoreDefaultsBtn.addEventListener("click", async () => {
  if (!initialized) return;
  if (!confirm("重置配置并清除已保存的服务密钥和配对令牌？")) return;
  els.restoreDefaultsBtn.disabled = true;
  try {
    const { store } = await configClient.reset();
    fieldEditRev.clear();
    syncUiFromSaved(store, "");
    syncCachedOpenaiModelsForEndpoint();
    showToast("已恢复默认配置，所有密钥已清除。");
  } catch (err) {
    showToast(`重置失败：${(err as Error).message}`, true);
  } finally {
    els.restoreDefaultsBtn.disabled = !initialized;
  }
});

const isMac = /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || "");
if (els.saveShortcutHint) els.saveShortcutHint.textContent = isMac ? "⌘S" : "Ctrl+S";
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "s") {
    e.preventDefault();
    void saveAll().catch(reportFailure);
  }
});

els.openLearningBtn?.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "OPEN_LEARNING_PAGE" }).catch(() => showToast("无法打开学习复盘台", true));
});
els.openTracesBtn?.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "OPEN_TRACES_PAGE" }).catch(() => showToast("无法打开可观测台", true));
});

const navLinks = [...document.querySelectorAll<HTMLAnchorElement>(".nav-item[data-section]")];
const sections = navLinks
  .map((link) => document.getElementById(link.dataset.section || ""))
  .filter((el): el is HTMLElement => Boolean(el));

function setActiveNav(sectionId: string): void {
  for (const link of navLinks) {
    const active = link.dataset.section === sectionId;
    link.classList.toggle("active", active);
    if (active) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  }
}

function updateScrollSpy(): void {
  if (!sections.length) return;
  if (window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 24) {
    setActiveNav(sections[sections.length - 1].id);
    return;
  }
  let activeId = sections[0].id;
  for (const sec of sections) {
    if (sec.getBoundingClientRect().top <= 130) activeId = sec.id;
    else break;
  }
  setActiveNav(activeId);
}

let spyRaf = 0;
function scheduleScrollSpy(): void {
  if (spyRaf) return;
  spyRaf = requestAnimationFrame(() => {
    spyRaf = 0;
    updateScrollSpy();
  });
}

for (const link of navLinks) {
  link.addEventListener("click", () => {
    if (link.dataset.section) setActiveNav(link.dataset.section);
  });
}
window.addEventListener("scroll", scheduleScrollSpy, { passive: true });
window.addEventListener("resize", scheduleScrollSpy, { passive: true });

els.testOpenaiBtn.addEventListener("click", () => void testProvider("openai", els.openaiFeedback, els.testOpenaiBtn));
els.testGoogleBtn.addEventListener("click", () => void testProvider("google", els.browserMtFeedback, els.testGoogleBtn));
els.testMicrosoftBtn.addEventListener("click", () => void testProvider("microsoft", els.browserMtFeedback, els.testMicrosoftBtn));
els.testEcnuBtn.addEventListener("click", () => void testProvider("chatecnu", els.ecnuFeedback, els.testEcnuBtn));
els.testCustomBtn.addEventListener("click", () => void testProvider("custom", els.customFeedback, els.testCustomBtn));

els.useOpenaiBtn.addEventListener("click", () => void activateProvider("openai", "OpenAI Platform"));
els.useGoogleBtn.addEventListener("click", () => void activateProvider("google", "Google 翻译（联网，免 Key）"));
els.useMicrosoftBtn.addEventListener("click", () => void activateProvider("microsoft", "微软 Edge 翻译（联网，免 Key）"));
els.useEcnuBtn.addEventListener("click", () => void activateProvider("chatecnu", "ChatECNU（华东师大）"));
els.useKoboldBtn.addEventListener("click", () => void activateProvider("local_kobold", "本地 Koboldcpp"));
els.useLlamaBtn.addEventListener("click", () => void activateProvider("local_llama", "本地 llama.cpp"));
els.useCustomBtn.addEventListener("click", () => void activateProvider("custom", "自定义 API"));

async function refreshTranslationCacheStats(): Promise<void> {
  if (!els.translationCacheStats) return;
  try {
    const res = (await chrome.runtime.sendMessage({ type: "GET_TRANSLATION_CACHE_STATS" })) as {
      ok?: boolean;
      count?: number;
      bytes?: number;
      error?: string;
    };
    if (!res?.ok) throw new Error(res?.error || "暂不可用");
    const kb = ((res.bytes || 0) / 1024).toFixed(1);
    els.translationCacheStats.textContent = `已缓存 ${res.count} 个视频 (${kb} KB)，刷新页面自动秒出`;
  } catch {
    els.translationCacheStats.textContent = "本地翻译缓存：读取失败";
  }
}

els.resetAutoStartSitesBtn?.addEventListener("click", () => {
  els.autoStartSites.value = DEFAULT_AUTO_START_SITES.join("\n");
  fieldEditRev.set("autoStartSites", ++editRev);
  recomputeDirty();
  showToast(isFieldDirty("autoStartSites") ? "已恢复默认预载站点列表（点击右上角保存生效）" : "当前已是默认预载站点列表");
});

els.syncRulesBtn?.addEventListener("click", async () => {
  if (!initialized) return;
  if (!validateInputs([els.ruleSubscriptionUrl])) return;
  els.syncRulesBtn.disabled = true;
  const url = els.ruleSubscriptionUrl.value.trim();
  if (els.ruleSyncStatus) els.ruleSyncStatus.textContent = "正在拉取远程规则…";
  try {
    const res = (await chrome.runtime.sendMessage({ type: "SYNC_REMOTE_RULES", url })) as {
      ok?: boolean;
      siteCount?: number;
      ruleCount?: number;
      error?: string;
    };
    if (!res?.ok) throw new Error(res?.error || "规则同步失败");
    const submitRev = editRev;
    const dirtyBefore = getDirtyFields();
    const { store } = await configClient.patch(savedStore, { ...savedStore, ruleSubscriptionUrl: url });
    const preserve = new Set<string>([...dirtyBefore].filter((f) => f !== "ruleSubscriptionUrl"));
    syncUiFromSaved(store, savedToken, { preserveFields: preserve, minEditRev: submitRev });
    const msg = url
      ? `同步成功：${res.ruleCount || 0} 条网页规则，${res.siteCount || 0} 个预载站点`
      : "已清空远程订阅，恢复使用内置规则";
    if (els.ruleSyncStatus) els.ruleSyncStatus.textContent = msg;
    showToast(msg);
  } catch (err) {
    const msg = `同步失败：${(err as Error).message}`;
    if (els.ruleSyncStatus) els.ruleSyncStatus.textContent = msg;
    showToast(msg, true);
  } finally {
    els.syncRulesBtn.disabled = !initialized;
  }
});

els.clearTranslationCacheBtn?.addEventListener("click", async () => {
  const btn = els.clearTranslationCacheBtn;
  if (!btn) return;
  btn.disabled = true;
  try {
    const res = (await chrome.runtime.sendMessage({ type: "CLEAR_TRANSLATION_CACHE" })) as { ok?: boolean; error?: string } | null;
    if (!res?.ok) throw new Error(res?.error || "清空翻译缓存失败");
    showToast("已清空本地翻译缓存！");
    await refreshTranslationCacheStats();
  } catch (err) {
    showToast((err as Error).message, true);
  } finally {
    btn.disabled = false;
  }
});

function syncOpenaiModelPickerSelection(): void {
  if (els.openaiModelPicker.classList.contains("hidden")) return;
  const cur = els.openaiModel.value.trim();
  if (!cur) return;
  if ([...els.openaiModelPicker.options].some((o) => o.value === cur)) {
    els.openaiModelPicker.value = cur;
  }
}

function renderOpenaiModels(models: string[]): void {
  els.openaiModelsList.replaceChildren();
  els.openaiModelPicker.replaceChildren();
  if (!models.length) {
    els.openaiModelPicker.classList.add("hidden");
    return;
  }
  const cur = els.openaiModel.value.trim();
  const list = cur && !models.includes(cur) ? [cur, ...models] : models;
  for (const id of list) {
    const dOpt = document.createElement("option");
    dOpt.value = id;
    els.openaiModelsList.appendChild(dOpt);
    const sOpt = document.createElement("option");
    sOpt.value = id;
    sOpt.textContent = id;
    if (id === cur) sOpt.selected = true;
    els.openaiModelPicker.appendChild(sOpt);
  }
  els.openaiModelPicker.classList.remove("hidden");
}

function syncCachedOpenaiModelsForEndpoint(): void {
  const base = normUrl(els.openaiBaseUrl.value, MODEL_PRESETS.openai.baseUrl);
  const list = getModelsForEndpoint(cachedModelsMap, "openai", base);
  renderOpenaiModels(list);
}

els.openaiModelPicker?.addEventListener("change", () => {
  if (els.openaiModelPicker.value) {
    els.openaiModel.value = els.openaiModelPicker.value;
    fieldEditRev.set("openaiModel", ++editRev);
    recomputeDirty();
  }
});

els.fetchOpenaiModelsBtn?.addEventListener("click", async () => {
  if (!validateInputs([els.openaiBaseUrl])) return;
  const nextBase = normUrl(els.openaiBaseUrl.value, MODEL_PRESETS.openai.baseUrl);
  const keyVal = els.openaiApiKey.value.trim();
  try {
    assertProviderEndpointKeySafety(
      savedStore,
      { providers: { ...savedStore.providers, openai: { ...savedStore.providers.openai, baseUrl: nextBase, apiKey: keyVal } } },
      ["openai"]
    );
  } catch (err) {
    showMini(els.openaiFeedback, (err as Error).message, true);
    return;
  }
  const reqSeq = ++fetchModelsSeq;
  els.fetchOpenaiModelsBtn.disabled = true;
  showMini(els.openaiFeedback, "正在从 OpenAI 拉取官方模型列表…");
  try {
    const res = (await chrome.runtime.sendMessage({
      type: "FETCH_PROVIDER_MODELS",
      preset: "openai",
      baseUrl: nextBase,
      apiKey: keyVal,
    })) as { ok?: boolean; models?: string[]; error?: string };
    if (reqSeq !== fetchModelsSeq) return;
    if (!res?.ok || !res.models?.length) throw new Error(res?.error || "未获取到模型");
    cachedModelsMap[`openai:${endpointIdentity(nextBase)}`] = res.models;
    renderOpenaiModels(res.models);
    showMini(els.openaiFeedback, `已拉取 ${res.models.length} 个官方模型，可直接从下拉框选择`);
  } catch (err) {
    if (reqSeq !== fetchModelsSeq) return;
    showMini(els.openaiFeedback, `拉取失败：${(err as Error).message}`, true);
  } finally {
    if (reqSeq === fetchModelsSeq) els.fetchOpenaiModelsBtn.disabled = false;
  }
});

configClient.subscribe((change) => {
  if (!initialized) return;
  if (change.cachedModelsByPreset) {
    cachedModelsMap = change.cachedModelsByPreset;
    syncCachedOpenaiModelsForEndpoint();
  }
  if (!change.configStore && change.backendToken === undefined) return;
  const dirtyBefore = getDirtyFields();
  syncUiFromSaved(change.configStore || savedStore, change.backendToken ?? savedToken, { preserveFields: dirtyBefore });
});

(async () => {
  try {
    const { store, backendToken, cachedModels } = await configClient.loadWithMetadata();
    cachedModelsMap = cachedModels;
    syncUiFromSaved(store, backendToken);
    syncCachedOpenaiModelsForEndpoint();
    initialized = true;
    setMutationButtonsEnabled(true);
    updateScrollSpy();
    void refreshTranslationCacheStats();
  } catch (err) {
    showToast(`初始化配置失败：${err instanceof Error ? err.message : String(err)}`, true);
  }
})();
