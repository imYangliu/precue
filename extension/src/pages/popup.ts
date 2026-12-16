import { configClient } from "./config-client.ts";
import {
  hasTranslationCredentials,
  matchesAutoStartSite,
  normalizeHostEntry,
  WEBPAGE_TRANS_STYLES,
  type PageTranslationState,
  type WebpageTransStyle,
} from "../shared/page-policy.ts";
import {
  buildDefaultStore, webpageProviderId, toRuntimeCloudConfig,
  endpointIdentity,
  isKeylessTranslationPreset,
  getModelsForEndpoint,
  lookaheadSettings,
  maskSecret,
  MODEL_DEFAULTS,
  normalizeStore,
  playbackSettings,
  videoDubbingSettings,
} from "../shared/config-store.ts";
import { exportLatency, type TelemetrySummary } from "../shared/lookahead-core.ts";
import type {
  ConfigStore,
  DebugLogEntry,
  PublicTabState,
  ReasoningEffort,
  RuntimeCloudConfig,
  TranslationPreset,
} from "../shared/types.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const els = {
  openTracesBtn: $<HTMLButtonElement>("openTracesBtn"),
  openTracesFromLogBtn: $<HTMLButtonElement>("openTracesFromLogBtn"),
  toggleLogBtn: $<HTMLButtonElement>("toggleLogBtn"),
  logErrBadge: $<HTMLElement>("logErrBadge"),
  openOptionsBtn: $<HTMLButtonElement>("openOptionsBtn"),
  backendPill: $<HTMLElement>("backendPill"),
  statusDot: $<HTMLElement>("statusDot"),
  statusLabel: $<HTMLElement>("statusLabel"),
  asrModelBadge: $<HTMLElement>("asrModelBadge"),
  meterWrap: $<HTMLElement>("meterWrap"),
  meterBar: $<HTMLElement>("meterBar"),
  errorBox: $<HTMLElement>("errorBox"),
  toggleBtn: $<HTMLButtonElement>("toggleBtn"),
  forcePageBtn: $<HTMLButtonElement>("forcePageBtn"),
  translatePageBtn: $<HTMLButtonElement>("translatePageBtn"),
  webStatusPill: $<HTMLElement>("webStatusPill"),
  webStatusText: $<HTMLElement>("webStatusText"),
  webStyleBtns: document.querySelectorAll<HTMLButtonElement>("[data-web-style]"),
  configForm: $<HTMLFormElement>("configForm"),
  modePreset: $<HTMLSelectElement>("modePreset"),
  siteRow: $<HTMLElement>("siteRow"),
  delaySummaryVal: $<HTMLElement>("delaySummaryVal"),
  delayRow: $<HTMLElement>("delayRow"),
  lookaheadDelaySec: $<HTMLInputElement>("lookaheadDelaySec"),
  delayPresets: document.querySelectorAll<HTMLButtonElement>("[data-delay]"),
  modelSection: $<HTMLDetailsElement>("modelSection"),
  modelSummaryVal: $<HTMLElement>("modelSummaryVal"),
  translationPreset: $<HTMLSelectElement>("translationPreset"),
  browserMtHint: $<HTMLElement>("browserMtHint"),
  modelFieldWrap: $<HTMLElement>("modelFieldWrap"),
  translationModel: $<HTMLInputElement>("translationModel"),
  fetchModelsBtn: $<HTMLButtonElement>("fetchModelsBtn"),
  openaiModelsDatalist: $<HTMLDataListElement>("openaiModelsDatalist"),
  modelPickerRow: $<HTMLElement>("modelPickerRow"),
  modelPicker: $<HTMLSelectElement>("modelPicker"),
  reasoningRow: $<HTMLElement>("reasoningRow"),
  reasoningPills: document.querySelectorAll<HTMLButtonElement>("[data-reasoning]"),
  openaiApiKey: $<HTMLInputElement>("openaiApiKey"),
  keyHint: $<HTMLElement>("keyHint"),
  translationEnabled: $<HTMLInputElement>("translationEnabled"),
  autoStartEnabled: $<HTMLInputElement>("autoStartEnabled"),
  toggleSiteBtn: $<HTMLButtonElement>("toggleSiteBtn"),
  speakerDiarization: $<HTMLInputElement>("speakerDiarization"),
  saveBtn: $<HTMLButtonElement>("saveBtn"),
  testBtn: $<HTMLButtonElement>("testBtn"),
  feedbackBox: $<HTMLElement>("feedbackBox"),
  debugPanel: $<HTMLElement>("debugPanel"),
  debugTitle: $<HTMLElement>("debugTitle"),
  latencyBar: $<HTMLElement>("latencyBar"),
  debugLogList: $<HTMLElement>("debugLogList"),
  copyLogsBtn: $<HTMLButtonElement>("copyLogsBtn"),
  exportLatencyBtn: $<HTMLButtonElement>("exportLatencyBtn"),
  clearLogsBtn: $<HTMLButtonElement>("clearLogsBtn"),
};

let targetTab: chrome.tabs.Tab | undefined;
function sendToCurrentTab<R = Record<string, unknown>>(message: Record<string, unknown>): Promise<R> {
  return chrome.runtime.sendMessage({ ...message, tabId: targetTab?.id }) as Promise<R>;
}

let store: ConfigStore = buildDefaultStore();
let currentState: PublicTabState = {
  capturing: false,
  tabId: null,
  runMode: "cloud",
  wsConnected: false,
  asrStatus: "ready",
  lastError: "",
  vadLevel: 0,
  speaking: false,
  cacheHitRate: null,
  cachedTokens: 0,
  promptTokens: 0,
};
let debugLogs: DebugLogEntry[] = [];
let latencyStats: TelemetrySummary | null = null;
const WEB_STYLE_LABELS: Record<WebpageTransStyle, string> = {
  elegant: "简约",
  underline: "虚线",
  highlight: "底色",
  blur: "模糊",
  only: "仅译",
};

let pageTransState: PageTranslationState = {
  language: "unknown",
  hint: "",
  active: false,
  translating: false,
  translatedCount: 0,
  totalCount: 0,
  style: "elegant",
  error: "",
};

function renderWebTranslateButton(): void {
  const btn = els.translatePageBtn;
  if (!btn) return;
  const activeStyle: WebpageTransStyle =
    pageTransState.style && WEBPAGE_TRANS_STYLES.includes(pageTransState.style) ? pageTransState.style : "elegant";
  for (const styleBtn of els.webStyleBtns) {
    styleBtn.classList.toggle("active", styleBtn.dataset.webStyle === activeStyle);
  }
  const styleLabel = WEB_STYLE_LABELS[activeStyle] || "简约";
  els.webStatusPill.classList.toggle("active", pageTransState.active && !pageTransState.translating);
  els.webStatusPill.classList.toggle("busy", pageTransState.active && pageTransState.translating);
  els.webStatusText.textContent = pageTransState.active
    ? pageTransState.translating
      ? `${styleLabel} · ${pageTransState.translatedCount}/${pageTransState.totalCount || "…"}`
      : pageTransState.translatedCount > 0
        ? `${styleLabel} · ${pageTransState.translatedCount}`
        : `${styleLabel} · 已开启`
    : pageTransState.language === "chinese"
      ? "中文页"
      : styleLabel;

  const label = btn.querySelector("span");
  btn.classList.toggle("active", pageTransState.active);
  els.forcePageBtn.classList.toggle("hidden", pageTransState.active || pageTransState.language !== "chinese");
  if (!label) return;
  if (pageTransState.active) {
    label.textContent = pageTransState.translating
      ? `翻译中 (${pageTransState.translatedCount}/${pageTransState.totalCount || "…"}) · 还原原文`
      : "还原原文";
  } else {
    label.textContent = pageTransState.hint || "双语翻译当前网页";
  }
}

let feedbackTimer: ReturnType<typeof setTimeout> | undefined;
function showFeedback(text: string, isError = false, autoHideMs = 0): void {
  clearTimeout(feedbackTimer);
  els.feedbackBox.textContent = text;
  els.feedbackBox.classList.toggle("err", isError);
  els.feedbackBox.classList.remove("hidden");
  if (autoHideMs > 0) {
    feedbackTimer = setTimeout(() => els.feedbackBox.classList.add("hidden"), autoHideMs);
  }
}

function derivePreset(s: ConfigStore): string {
  if (s.subtitleSource === "capture") {
    return s.runMode === "cloud" && s.openaiAsrModel === MODEL_DEFAULTS.realtimeTranslateModel ? "realtime" : "delay";
  }
  if (s.subtitleSource === "native") return "native";
  if (s.subtitleSource === "mse") return "mse";
  return "auto";
}

function presetToFields(preset: string) {
  const delaySec = lookaheadSettings({ lookaheadDelaySec: els.lookaheadDelaySec.valueAsNumber }).lookaheadDelaySec;
  // The disabled control displays zero even if a nonzero delay is saved for re-enabling.
  const delaySettings = !store.lookaheadEnabled && delaySec === 0
    ? {} : { lookaheadEnabled: delaySec > 0, lookaheadDelaySec: delaySec };
  if (preset === "realtime") {
    return {
      runMode: "cloud" as const,
      subtitleSource: "capture" as const,
      openaiAsrModel: MODEL_DEFAULTS.realtimeTranslateModel,
      ...delaySettings,
    };
  }
  const source = preset === "delay" ? "capture" : preset;
  const leaveRealtime = preset === "delay" || derivePreset(store) === "realtime";
  const model =
    leaveRealtime && store.openaiAsrModel === MODEL_DEFAULTS.realtimeTranslateModel
      ? MODEL_DEFAULTS.asrModel
      : store.openaiAsrModel;
  return {
    subtitleSource: source,
    openaiAsrModel: model,
    ...delaySettings,
  };
}

let selectedReasoning: ReasoningEffort = "none";

function renderReasoningPills(): void {
  const effective = selectedReasoning === "minimal" ? "low" : selectedReasoning;
  for (const btn of els.reasoningPills) {
    btn.classList.toggle("active", btn.dataset.reasoning === effective);
  }
}

function renderFetchedModels(models: string[]): void {
  els.openaiModelsDatalist.replaceChildren();
  els.modelPicker.replaceChildren();
  if (!models.length) {
    els.modelPickerRow.classList.add("hidden");
    return;
  }
  const cur = els.translationModel.value.trim();
  const list = cur && !models.includes(cur) ? [cur, ...models] : models;
  for (const id of list) {
    const dOpt = document.createElement("option");
    dOpt.value = id;
    els.openaiModelsDatalist.appendChild(dOpt);
    const sOpt = document.createElement("option");
    sOpt.value = id;
    sOpt.textContent = id;
    if (id === cur) sOpt.selected = true;
    els.modelPicker.appendChild(sOpt);
  }
  els.modelPickerRow.classList.remove("hidden");
}

function buildUpdatedStoreFromForm(): ConfigStore {
  const preset = els.modePreset.value || "auto";
  const transPreset = (els.translationPreset.value || store.translationPreset || "openai") as TranslationPreset;
  const isBrowserMt = transPreset === "google" || transPreset === "microsoft";
  const editedModel = els.translationModel.value.trim();
  const nextProviders = {
    ...store.providers,
    openai: {
      ...store.providers.openai,
      apiKey: els.openaiApiKey.value.trim() || store.providers.openai.apiKey || "",
    },
  };
  if (!isBrowserMt && nextProviders[transPreset]) {
    nextProviders[transPreset] = {
      ...nextProviders[transPreset],
      model: editedModel || nextProviders[transPreset].model || MODEL_DEFAULTS.translationModel,
    };
  }
  return normalizeStore({
    ...store,
    ...presetToFields(preset),
    translationPreset: transPreset,
    translationEnabled: els.translationEnabled.checked,
    autoStartEnabled: els.autoStartEnabled.checked,
    speakerDiarization: els.speakerDiarization.checked,
    reasoningEffort: selectedReasoning,
    providers: nextProviders,
  });
}

function syncPresetRows(): void {
  const preset = els.modePreset.value;
  els.delayRow.classList.toggle("hidden", preset === "native");
  const curDelay = Number(els.lookaheadDelaySec.value) || 0;
  els.delaySummaryVal.textContent = curDelay > 0 ? `${curDelay.toFixed(1)}s` : "实时 (0s)";
  for (const btn of els.delayPresets) {
    btn.classList.toggle("active", Number(btn.dataset.delay) === curDelay);
  }
  updateStatusBanner();
}

let modelSectionInitialized = false;
let cachedModels: Record<string, string[]> = {};

function refreshModels(preset: TranslationPreset): void {
  renderFetchedModels(getModelsForEndpoint(cachedModels, preset, store.providers[preset].baseUrl));
}

function populateForm(nextStore: ConfigStore): void {
  store = nextStore;
  els.modePreset.value = derivePreset(store);
  els.lookaheadDelaySec.value = (store.lookaheadEnabled ? store.lookaheadDelaySec : 0).toFixed(1);
  els.translationPreset.value = store.translationPreset || "openai";
  const activeProv = store.providers[store.translationPreset] || store.providers.openai;
  els.translationModel.value = activeProv?.model || MODEL_DEFAULTS.translationModel;
  refreshModels(store.translationPreset);
  els.openaiApiKey.value = "";
  const oaKey = store.providers.openai?.apiKey || "";
  els.keyHint.textContent = oaKey ? `(${maskSecret(oaKey)})` : "(未配置)";
  if (!modelSectionInitialized) {
    modelSectionInitialized = true;
    const freeOrLocal = store.runMode === "local" || isKeylessTranslationPreset(store.translationPreset);
    els.modelSection.open = !freeOrLocal && !oaKey;
  }
  els.translationEnabled.checked = store.translationEnabled;
  els.autoStartEnabled.checked = store.autoStartEnabled;
  els.speakerDiarization.checked = store.speakerDiarization;
  selectedReasoning = store.reasoningEffort || "none";
  renderReasoningPills();
  renderSiteChip();
  syncPresetRows();
}

function currentTabHost(): string {
  try {
    const u = new URL(targetTab?.url || "");
    if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    return normalizeHostEntry(u.hostname);
  } catch {
    return "";
  }
}

function renderSiteChip(): void {
  const host = currentTabHost();
  if (!host) {
    els.siteRow.classList.add("hidden");
    return;
  }
  const matched = matchesAutoStartSite(host, store.autoStartSites);
  els.siteRow.classList.remove("hidden");
  els.toggleSiteBtn.classList.toggle("active", matched);
  els.toggleSiteBtn.textContent = matched ? `✓ ${host}` : `+ ${host}`;
  els.toggleSiteBtn.title = matched
    ? `${host} 已在预载列表，点击移出`
    : `点击将 ${host} 加入外语自动开启列表`;
}

function updateStatusBanner(): void {
  const preset = els.modePreset.value;
  const transPreset = (els.translationPreset.value || store.translationPreset || "openai") as TranslationPreset;
  const isBrowserMt = transPreset === "google" || transPreset === "microsoft";
  const isKeyless = isKeylessTranslationPreset(transPreset);
  const activeProvider = store.providers[transPreset] || store.providers.openai;
  const model =
    transPreset === "google"
      ? "Google 翻译"
      : transPreset === "microsoft"
        ? "微软 Edge"
        : els.translationModel.value.trim() || activeProvider?.model || MODEL_DEFAULTS.translationModel;
  els.browserMtHint.classList.toggle("hidden", !isBrowserMt);
  els.modelFieldWrap.classList.toggle("hidden", isBrowserMt);
  els.reasoningRow.classList.toggle("hidden", isBrowserMt);
  if (isBrowserMt) els.modelPickerRow.classList.add("hidden");
  else if (els.modelPicker.options.length > 0) els.modelPickerRow.classList.remove("hidden");

  const hasTransReady = hasTranslationCredentials(store, "active-provider", {
    translationPreset: transPreset,
    openaiApiKey: els.openaiApiKey.value.trim() || store.providers.openai?.apiKey,
  });
  const long = Number(els.lookaheadDelaySec.value) >= 15;
  const badgeMap: Record<string, [string, string]> = {
    auto: ["自动前瞻", model],
    native: ["原生字幕", model],
    mse: ["MSE 预译", `${MODEL_DEFAULTS.batchAsrModel} + ${model}`],
    realtime: ["实时同传", MODEL_DEFAULTS.realtimeTranslateModel],
    delay: [long ? "长前瞻" : "音画延迟", `${store.runMode === "local" ? "MLX" : long ? "批量转写" : "实时转写"} + ${model}`],
  };
  const [pill, badge] = badgeMap[preset] || ["OpenAI", model];
  els.backendPill.textContent = hasTransReady || store.runMode === "local" ? pill : "需填 Key";
  els.backendPill.className = hasTransReady || store.runMode === "local" ? "pill online" : "pill loading";
  els.asrModelBadge.textContent = badge;
  const reasonTag = !isBrowserMt && selectedReasoning !== "none" ? ` · 思考:${selectedReasoning}` : "";
  els.modelSummaryVal.textContent = isBrowserMt
    ? `${model} · 免费免 Key`
    : store.runMode === "local"
      ? `本地 MLX · ${model}`
      : hasTransReady
        ? `${model}${reasonTag} · 已配置`
        : "未配置 Key";
  els.modelSummaryVal.className = `summary-meta ${hasTransReady || store.runMode === "local" ? "ok" : "warn"}`;
  renderCaptureState();
}

function renderCaptureState(): void {
  const showMeter = currentState.capturing && currentState.source !== "native" && currentState.source !== "mse";
  els.meterWrap.classList.toggle("hidden", !showMeter);

  if (currentState.capturing) {
    els.toggleBtn.textContent = "停止识别";
    els.toggleBtn.classList.add("stop");
    els.statusDot.className = currentState.asrStatus === "loading" ? "status-dot loading" : "status-dot active";
    const cacheSuffix = typeof currentState.cacheHitRate === "number" ? ` · 缓存 ${currentState.cacheHitRate}%` : "";
    if (currentState.source === "native") {
      els.backendPill.textContent = "原生字幕";
      els.statusLabel.textContent = "原生字幕同步中" + cacheSuffix;
    } else if (currentState.source === "mse") {
      els.backendPill.textContent = "前瞻预译";
      els.statusLabel.textContent = "音频前瞻预译中" + cacheSuffix;
    } else if (currentState.asrStatus === "loading") {
      els.statusLabel.textContent = "正在建立实时连接…";
    } else if (currentState.speaking) {
      els.statusLabel.textContent = "识别翻译中" + cacheSuffix;
    } else {
      els.statusLabel.textContent = (currentState.runMode === "local" ? "本地监听中" : "云端监听中") + cacheSuffix;
    }
    els.meterBar.style.width = `${Math.min(100, Math.round((currentState.vadLevel || 0) * 100))}%`;
  } else {
    els.toggleBtn.textContent = "开始识别当前标签页";
    els.toggleBtn.classList.remove("stop");
    els.statusDot.className = "status-dot";
    els.statusLabel.textContent = store.runMode === "local" ? "本地 MLX 模式就绪" : "云端模式就绪";
    els.meterBar.style.width = "0%";
  }

  if (currentState.lastError) {
    els.errorBox.textContent = currentState.lastError;
    els.errorBox.classList.remove("hidden");
  } else {
    els.errorBox.classList.add("hidden");
  }
}

function formatLogTime(ts: number): string {
  const d = new Date(ts || Date.now());
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function renderDebugLogs(): void {
  const errCount = debugLogs.filter((l) => l.level === "error").length;
  els.debugTitle.textContent = `调试日志 (${debugLogs.length}${errCount ? ` · ${errCount} 错误` : ""})`;
  els.toggleLogBtn.title = errCount ? `调试日志（${errCount} 条错误）` : "调试日志";
  els.toggleLogBtn.classList.toggle("has-err", errCount > 0);
  els.logErrBadge.classList.toggle("hidden", errCount === 0);

  if (latencyStats?.count) {
    const p50 = ((latencyStats.e2eFromStartMs.p50 || 0) / 1000).toFixed(1);
    const p90 = ((latencyStats.e2eFromStartMs.p90 || 0) / 1000).toFixed(1);
    els.latencyBar.textContent = `捕获样本 ${latencyStats.count} 句 · P50 ${p50}s · P90 ${p90}s · 推荐 ${latencyStats.recommendedDelayStartSec}s`;
  } else if (latencyStats?.batchCount) {
    els.latencyBar.textContent = `预译 ${latencyStats.timelineCount} 句 (${latencyStats.batchCount} 批) · 批耗时 P90 ${((latencyStats.batchMs.p90 || 0) / 1000).toFixed(1)}s`;
  } else {
    els.latencyBar.textContent = "暂无延迟样本";
  }

  els.debugLogList.innerHTML = "";
  if (!debugLogs.length) {
    const empty = document.createElement("div");
    empty.className = "debug-empty";
    empty.textContent = "暂无运行日志，点击「开始识别」后将实时显示连接、缓冲、转写与翻译日志。";
    els.debugLogList.appendChild(empty);
    return;
  }
  for (const item of debugLogs.slice(-120)) {
    const row = document.createElement("div");
    row.className = `debug-row lvl-${item.level || "info"}`;
    const meta = document.createElement("span");
    meta.className = "debug-meta";
    meta.textContent = `${formatLogTime(item.ts)} [${item.scope}] `;
    const msg = document.createElement("span");
    msg.textContent = item.msg;
    row.append(meta, msg);
    els.debugLogList.appendChild(row);
  }
  els.debugLogList.scrollTop = els.debugLogList.scrollHeight;
}

let saves=Promise.resolve<unknown>(null);
let saveRevision = 0;
function renderWebProvider() {
  const cfg = toRuntimeCloudConfig(store);
  let host = "";
  try {
    host = new URL(cfg.translationBaseUrl).host;
  } catch {}
  $("webProvider").textContent = `网页服务商 · ${cfg.translationPreset} ${host}`;
}
function persistConfig(autoStartSites?: string[], quick = false): Promise<RuntimeCloudConfig> {
  const revision = ++saveRevision;
  const intent = buildUpdatedStoreFromForm();
  const enteredKey = els.openaiApiKey.value;
  const write = saves
    .catch(() => {})
    .then(async () => {
      if (autoStartSites) intent.autoStartSites = autoStartSites;
      else intent.autoStartSites = store.autoStartSites;
      if (quick || !enteredKey.trim()) intent.providers.openai.apiKey = store.providers.openai.apiKey;
      const { store: saved, runtime } = await configClient.patch(store, intent, { tabId: targetTab?.id });
      store = saved;
      renderWebProvider();
      if (revision === saveRevision) {
        if (!quick && els.openaiApiKey.value === enteredKey) els.openaiApiKey.value = "";
        const key = saved.providers.openai.apiKey;
        els.keyHint.textContent = key ? `(${maskSecret(key)})` : "(未配置)";
        renderSiteChip();
        updateStatusBanner();
      }
      return runtime;
    });
  saves = write;
  return write;
}

els.openOptionsBtn.addEventListener("click", () => chrome.runtime.openOptionsPage());
document.getElementById("openLearningBtn")?.addEventListener("click", () => {
  sendToCurrentTab({ type: "OPEN_LEARNING_PAGE" }).catch(() => {});
});
const openTraces = () => sendToCurrentTab({ type: "OPEN_TRACES_PAGE" }).catch(() => {});
els.openTracesBtn?.addEventListener("click", openTraces);
els.openTracesFromLogBtn?.addEventListener("click", openTraces);

els.toggleLogBtn.addEventListener("click", () => {
  els.debugPanel.classList.toggle("hidden");
  if (!els.debugPanel.classList.contains("hidden")) renderDebugLogs();
});

const delayHint = document.getElementById("delayHint");
if (delayHint) delayHint.textContent = chrome.i18n.getMessage("delayHint");

async function autoApplyQuickSetting(): Promise<void> {
  try {
    await persistConfig(undefined,true);
    showFeedback("已应用设置", false, 1600);
  } catch (err) {
    showFeedback(`保存失败：${(err as Error).message}`, true);
  }
}

els.modePreset.addEventListener("change", () => {
  if (els.modePreset.value === "realtime") els.lookaheadDelaySec.value = "0.0";
  if (els.modePreset.value === "delay" && !(Number(els.lookaheadDelaySec.value) > 0)) {
    els.lookaheadDelaySec.value = "5.0";
  }
  syncPresetRows();
  void autoApplyQuickSetting();
});

for (const btn of els.webStyleBtns) {
  btn.addEventListener("click", async () => {
    const style = btn.dataset.webStyle as WebpageTransStyle | undefined;
    if (!style || !WEBPAGE_TRANS_STYLES.includes(style)) return;
    pageTransState = { ...pageTransState, style };
    renderWebTranslateButton();
    try {
      const resp = await sendToCurrentTab<{ ok?: boolean; style?: WebpageTransStyle; state?: PageTranslationState; error?: string }>({
        type: "SET_PAGE_TRANSLATE_STYLE",
        style,
      });
      if (resp?.state) {
        pageTransState = resp.state;
        renderWebTranslateButton();
      }
      showFeedback(`网页翻译样式已切换为「${WEB_STYLE_LABELS[style]}」`, false, 1500);
    } catch (err) {
      showFeedback(`样式切换失败：${(err as Error).message}`, true);
    }
  });
}

for (const btn of els.delayPresets) {
  btn.addEventListener("click", () => {
    els.lookaheadDelaySec.value = Number(btn.dataset.delay).toFixed(1);
    syncPresetRows();
    void autoApplyQuickSetting();
  });
}

els.lookaheadDelaySec.addEventListener("change", () => {
  syncPresetRows();
  void autoApplyQuickSetting();
});
els.translationEnabled.addEventListener("change", () => void autoApplyQuickSetting());
els.autoStartEnabled.addEventListener("change", () => void autoApplyQuickSetting());
els.toggleSiteBtn.addEventListener("click", async () => {
  const host = currentTabHost();
  if (!host) return;
  const matched = matchesAutoStartSite(host, store.autoStartSites);
  const nextSites = matched
    ? store.autoStartSites.filter((s) => !matchesAutoStartSite(host, [s]))
    : [...store.autoStartSites, host];

  if (!matched && !els.autoStartEnabled.checked) {
    els.autoStartEnabled.checked = true;
  }
  renderSiteChip();
  try {
    await persistConfig(nextSites);
    showFeedback(matched ? `已移出预载站点：${host}` : `已加入预载站点：${host}`, false, 1800);
  } catch (err) {
    showFeedback(`保存失败：${(err as Error).message}`, true);
  }
});
els.speakerDiarization.addEventListener("change", () => void autoApplyQuickSetting());
els.translationPreset.addEventListener("change", () => {
  const nextPreset = (els.translationPreset.value || "openai") as TranslationPreset;
  const prov = store.providers[nextPreset];
  if (prov && nextPreset !== "google" && nextPreset !== "microsoft") {
    els.translationModel.value = prov.model || MODEL_DEFAULTS.translationModel;
  }
  refreshModels(nextPreset);
  updateStatusBanner();
  void autoApplyQuickSetting();
});
els.translationModel.addEventListener("input", updateStatusBanner);

els.modelPicker?.addEventListener("change", () => {
  if (!els.modelPicker.value) return;
  els.translationModel.value = els.modelPicker.value;
  updateStatusBanner();
  void autoApplyQuickSetting();
});

els.fetchModelsBtn?.addEventListener("click", async () => {
  els.fetchModelsBtn.disabled = true;
  showFeedback("正在拉取 OpenAI 官方模型列表…");
  try {
    const baseUrl = store.providers.openai.baseUrl;
    const res = (await sendToCurrentTab<{ ok?: boolean; models?: string[]; error?: string }>({
      type: "FETCH_PROVIDER_MODELS",
      preset: "openai",
      baseUrl,
      apiKey: els.openaiApiKey.value.trim() || undefined,
    })) as { ok?: boolean; models?: string[]; error?: string };
    if (!res?.ok || !res.models?.length) throw new Error(res?.error || "未获取到模型");
    cachedModels["openai:" + endpointIdentity(baseUrl)] = res.models;
    refreshModels(store.translationPreset);
    showFeedback(`已拉取 ${res.models.length} 个官方模型，可在下拉框直接选择`, false, 2400);
  } catch (err) {
    showFeedback(`拉取失败：${(err as Error).message}`, true);
  } finally {
    els.fetchModelsBtn.disabled = false;
  }
});

for (const btn of els.reasoningPills) {
  btn.addEventListener("click", () => {
    selectedReasoning = (btn.dataset.reasoning as ReasoningEffort) || "none";
    renderReasoningPills();
    updateStatusBanner();
    void autoApplyQuickSetting();
  });
}

els.configForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  els.saveBtn.disabled = true;
  try {
    await persistConfig();
    showFeedback("配置已保存！", false, 2000);
  } catch (err) {
    showFeedback(`保存失败：${(err as Error).message}`, true);
  } finally {
    els.saveBtn.disabled = false;
  }
});

els.testBtn.addEventListener("click", async () => {
  els.testBtn.disabled = true;
  const activePreset = (els.translationPreset.value || store.translationPreset || "openai") as TranslationPreset;
  const presetLabel =
    activePreset === "google"
      ? "Google 翻译"
      : activePreset === "microsoft"
        ? "微软 Edge 翻译"
        : activePreset === "openai"
          ? "OpenAI 翻译"
          : activePreset;
  showFeedback(`正在测试 ${presetLabel} 连通性...`);
  try {
    const cfg = await persistConfig();
    const tr = await sendToCurrentTab<{ ok?: boolean; latencyMs?: number; translation?: string; error?: string }>({
      type: "TEST_TRANSLATION",
      preset: activePreset,
    });
    if (!tr?.ok) throw new Error(tr?.error || "翻译失败");
    showFeedback(`连通成功 (${tr.latencyMs}ms · ${cfg.translationModel})：${tr.translation}`);
  } catch (err) {
    showFeedback(`测试失败：${(err as Error).message}`, true);
  } finally {
    els.testBtn.disabled = false;
  }
});

els.translatePageBtn.addEventListener("click", () => void toggleWebpage(false));
els.forcePageBtn.addEventListener("click", () => void toggleWebpage(true));

async function toggleWebpage(force: boolean) {
  els.forcePageBtn.disabled = els.translatePageBtn.disabled = true;
  try {
    await saves;
    // Flush any unsaved model/key edits in Popup before translating the webpage
    const curPreset = (els.translationPreset.value || store.translationPreset || "openai") as TranslationPreset;
    const savedModel = store.providers[curPreset]?.model || "";
    const editedModel = els.translationModel.value.trim();
    if (
      els.openaiApiKey.value.trim() ||
      curPreset !== store.translationPreset ||
      (curPreset !== "google" && curPreset !== "microsoft" && editedModel && editedModel !== savedModel)
    ) {
      await persistConfig();
    }
    const resp = await sendToCurrentTab<{
      ok?: boolean;
      state?: typeof pageTransState;
      error?: string;
    }>({ type: "TOGGLE_PAGE_TRANSLATE", force,providerId: await webpageProviderId(toRuntimeCloudConfig(store)) });
    if (!resp?.ok) throw new Error(resp?.error || "网页翻译失败");
    if (resp.state) pageTransState = resp.state;
    renderWebTranslateButton();
    if (pageTransState.error) {
      showFeedback(pageTransState.error, true);
    } else if (pageTransState.active) {
      showFeedback("已开启网页双语对照翻译（滚动自动译，Alt+T 可随时切换）", false, 2200);
    } else {
      showFeedback(pageTransState.hint || "已还原网页原文", false, 2000);
    }
  } catch (err) {
    showFeedback(`网页翻译失败：${(err as Error).message}`, true);
  } finally {
    els.forcePageBtn.disabled = els.translatePageBtn.disabled = false;
  }
}

els.toggleBtn.addEventListener("click", async () => {
  els.toggleBtn.disabled = true;
  try {
    if (currentState.capturing) {
      const resp = await sendToCurrentTab<{ state?: PublicTabState }>({ type: "STOP_CAPTURE" });
      if (resp?.state) currentState = resp.state;
      updateStatusBanner();
      return;
    }

    const cfg = await persistConfig();
    const tab = targetTab;
    if (!tab?.id) {
      showFeedback("未找到当前活动标签页。", true);
      return;
    }
    if (tab.url?.startsWith("chrome://") || tab.url?.startsWith("edge://")) {
      showFeedback("无法在浏览器内置页面运行，请先打开视频网页。", true);
      return;
    }

    if (cfg.subtitleSource !== "capture" && /^https?:\/\//.test(tab.url || "")) {
      const page = await sendToCurrentTab<{ ok?: boolean; state?: PublicTabState; captureRequired?: boolean; error?: string }>({
        type: "START_PAGE_SESSION",
        tabId: tab.id,
      });
      if (page?.ok && page.state) {
        currentState = page.state;
        updateStatusBanner();
        return;
      }
      if (!page?.captureRequired) {
        showFeedback(`启动失败：${page?.error || "未知错误"}`, true);
        return;
      }
    }

    if (cfg.runMode !== "local" && !cfg.openaiAsrApiKey) {
      showFeedback("请先填写 OpenAI API Key。", true);
      return;
    }

    const streamId = await new Promise<string>((resolve, reject) => {
      chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }, (id) => {
        if (chrome.runtime.lastError || !id) reject(new Error(chrome.runtime.lastError?.message || "无法获取音频流"));
        else resolve(id);
      });
    });
    const resp = await sendToCurrentTab<{ ok?: boolean; state?: PublicTabState; error?: string }>({
      type: "START_CAPTURE",
      tabId: tab.id,
      streamId,
    });
    if (!resp?.ok) {
      showFeedback(`启动失败：${resp?.error || "未知错误"}`, true);
    } else if (resp.state) {
      currentState = resp.state;
      updateStatusBanner();
    }
  } catch (err) {
    showFeedback(`启动失败：${(err as Error).message}`, true);
  } finally {
    els.toggleBtn.disabled = false;
  }
});

els.copyLogsBtn.addEventListener("click", () => {
  const text = debugLogs
    .map((l) => `${formatLogTime(l.ts)} [${l.level.toUpperCase()}][${l.scope}] ${l.msg}`)
    .join("\n");
  navigator.clipboard?.writeText(text || "(empty)").then(() => showFeedback("调试日志已复制到剪贴板！")).catch(() => {});
});

els.exportLatencyBtn.addEventListener("click", () => {
  exportLatency().catch(() => {});
});

els.clearLogsBtn.addEventListener("click", async () => {
  await sendToCurrentTab({ type: "CLEAR_DEBUG_LOGS" }).catch(() => {});
  debugLogs = [];
  renderDebugLogs();
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.tabId !== targetTab?.id) return;
  if (message?.type === "STATE_UPDATE" && message.state) {
    currentState = message.state;
    updateStatusBanner();
  } else if (message?.type === "DEBUG_LOG_ENTRY" && message.entry) {
    debugLogs.push(message.entry);
    if (debugLogs.length > 250) debugLogs.shift();
    renderDebugLogs();
  } else if (message?.type === "DEBUG_LOGS_CLEARED") {
    debugLogs = [];
    renderDebugLogs();
  } else if (message?.type === "LATENCY_STATS" && message.stats) {
    latencyStats = message.stats;
    renderDebugLogs();
  }
});

async function init(): Promise<void> {
  [targetTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const isIncognito = Boolean(targetTab?.incognito || chrome.extension?.inIncognitoContext);
  if (isIncognito) {
    document.getElementById("openLearningBtn")?.classList.add("hidden");
  }
  const { store: loaded, cachedModels: initialModels } = await configClient.loadWithMetadata();
  cachedModels = initialModels;

  const [stateResp, logResp, latResp, webResp] = await Promise.all([
    sendToCurrentTab<{ state?: PublicTabState }>({ type: "GET_STATE" }).catch(() => null),
    sendToCurrentTab<{ logs?: DebugLogEntry[] }>({ type: "GET_DEBUG_LOGS" }).catch(() => null),
    sendToCurrentTab<{ stats?: TelemetrySummary }>({ type: "LATENCY_STATS" }).catch(() => null),
    sendToCurrentTab<{ ok?: boolean; state?: typeof pageTransState }>({ type: "GET_PAGE_TRANSLATE_STATE" }).catch(() => null),
  ]);
  if (webResp?.state) pageTransState = webResp.state;
  renderWebTranslateButton();
  if (stateResp?.state) currentState = stateResp.state;
  populateForm(
    currentState.capturing
      ? normalizeStore({
          ...loaded,
          ...playbackSettings(currentState as unknown as Record<string, unknown>),
          ...videoDubbingSettings(currentState as unknown as Record<string, unknown>),
          runMode: currentState.runMode,
          openaiAsrModel: currentState.openaiAsrModel,
          realtimeDubbingEnabled: currentState.realtimeDubbingEnabled,
          translationEnabled: currentState.translationEnabled,
          speakerDiarization: currentState.speakerDiarization,
          sourceLanguage: currentState.sourceLanguage,

        })
      : loaded
  );
  renderWebProvider();
  if (Array.isArray(logResp?.logs)) debugLogs = logResp.logs;
  if (latResp?.stats) latencyStats = latResp.stats;

  if (debugLogs.some((l) => l.level === "error")) {
    els.debugPanel.classList.remove("hidden");
  }
  updateStatusBanner();
  renderDebugLogs();
}

void init();
