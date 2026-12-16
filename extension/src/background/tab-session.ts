import { pairedBackendToken } from "./services/backend-client.ts";
import type { ChunkInfo, AsrOutcome } from "../shared/protocol.ts";
import { normalizeCacheVideoId, timelineCacheKey } from "../adapters/dom.ts";
import {
  batchAsrModel,
  CloudStreamingEngine,
  defaultTranslationEngine,
  resolveBatchTranslationConfig,
  synthesizeSpeechWithCloudAPI,
  type TranslationEngine,
} from "../engine/index.ts";
import {
  endpointIdentity,
  loadConfigStore,
  MODEL_DEFAULTS,
  normalizeStore,
  patchConfigStore,
  playbackSettings,
  toRuntimeCloudConfig,
  videoDubbingSettings,
} from "../shared/config-store.ts";
import { alignedStats, LatencyTelemetry, telemetryPipelineKey, type TelemetryRecord } from "../shared/lookahead-core.ts";
import { broadcastRuntime, type MediaAction, sendOffscreen, sendTab } from "../shared/protocol.ts";
import type {
  ActiveSource,
  BatchTargetItem,
  ConfigStore,
  DebugLogEntry,
  PagePublicConfig,
  PlaybackSettings,
  PublicTabState,
  ResegmentSpan,
  RunMode,
  RuntimeCloudConfig,
  StreamEvent,
  SubtitleCue,
  VideoDubbingMode,
  VideoDubbingSettings,
} from "../shared/types.ts";
import { sendDevLog } from "./dev-log.ts";
import { directSessionDurationSec, type DirectMediaService, type DirectMediaSession } from "./services/direct-media-service.ts";
import type { MediaObserver } from "./services/media-observer.ts";
import type { OffscreenManager } from "./services/offscreen-manager.ts";
import type { TelemetryService } from "./services/telemetry-service.ts";
import type { TraceService } from "./services/trace-service.ts";
import { type BatchProcessorState, type PageTimelineState, SessionStateMachine } from "./session-machine.ts";
import { safeError, captureDocument, discoverVideoFrames, ensureOverlayInjected, sanitizeLogText, sendTabSafe } from "./utils.ts";

export async function resolveLookahead(
  message: { type: "LOOKAHEAD_CONFIG" | "APPLY_RECOMMENDED_DELAY"; config?: Partial<PlaybackSettings> },
  persist: boolean,
  active?: RuntimeCloudConfig | null
): Promise<PlaybackSettings> {
  const recommend = message.type === "APPLY_RECOMMENDED_DELAY";
  const records = recommend ? (await chrome.storage.local.get("latencyTelemetry")).latencyTelemetry : undefined;
  const compute = (latest: ConfigStore) => {
    const config = playbackSettings({ ...latest, ...(!persist && active), ...message.config });
    if (recommend) {
      const pipelineKey = telemetryPipelineKey(active || toRuntimeCloudConfig(latest));
      const stats = new LatencyTelemetry(records as TelemetryRecord[]).summary({ pipelineKey });
      if (!stats.count) throw new Error("暂无当前识别链路的延迟样本");
      const rec = alignedStats(stats, config.lookaheadAlign).recommended;
      if (rec != null) config.lookaheadDelaySec = rec;
      config.lookaheadEnabled = true;
    }
    return config;
  };
  if (!persist) return compute(await loadConfigStore());
  const { store } = await patchConfigStore((latest) => ({ ...latest, ...compute(latest) }));
  return playbackSettings({ ...store });
}

const DEBUG_LOG_LIMIT = 250;

export const sessionKey = (id: number) => "pansub:session:" + id;
export const logKey = (id: number) => "pansub:logs:" + id;

const NEEDS_CAPTURE = {
  ok: false as const,
  captureRequired: true as const,
  error:
    "当前视频未检测到内置字幕轨或前瞻音频，请点击浏览器工具栏的 PreCue 图标，再点「开始识别当前标签页」以授权捕获。",
};

export interface TabSessionDeps {
  privateSession?:()=>boolean;
  offscreen: OffscreenManager;
  traces: TraceService;
  telemetry: TelemetryService;
  directMedia?: DirectMediaService;
  mediaObserver?: MediaObserver;
  translationEngine?: TranslationEngine;
}

export interface PersistedSessionRoute {
  incognito?:boolean;
  sessionId?: string;
  tabId: number;
  source: ActiveSource;
  frameId?: number;
  videoId?: string;
  documentId?: string | null;
  directCandidate?: { mediaUrl?: string; hlsUrl?: string; track?: string } | null;
  batchId?: string;
  runMode?: RunMode;
  openaiAsrModel?: string;
  history?: { userContent: string; assistantContent: string }[];
  cacheHitRate?: number | null;
  settings?: Record<string, unknown>;
}

/**
 * Per-tab coordinator owning its explicit SessionStateMachine, lifecycle queue,
 * telemetry state, and debug log ring buffer.
 */
// A single worker owns all page/capture sessions. Serialize diarize probes until
// model availability is known. Never log the in-memory account key.
const cooldowns = new Map<string, { until: number; limitType: string }>();
const probes = new Map<string, Promise<void>>();
function modelKey(cfg: RuntimeCloudConfig, model: string) {
  return JSON.stringify([cfg.openaiAsrBaseUrl?.replace(/\/+$/, ""), cfg.openaiAsrApiKey?.trim(), model]);
}
// Persist quota deadlines across worker suspension without storing an API key or URL.
async function quotaStorageKey(key: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return "pansub:quota:" + Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2,"0")).join("");
}

export class TabSession {
  readonly ownerId: number;
  captureId = "";
  private readonly machine = new SessionStateMachine();
  private deps: TabSessionDeps;
  private readonly translationEngine: TranslationEngine;

  private lookahead: PlaybackSettings = playbackSettings();
  private debugLogs: DebugLogEntry[] = [];
  private lifecycle: Promise<unknown> = Promise.resolve();

  // Live UI status mirror (read by popup via GET_STATE / STATE_UPDATE)
  private status = {
    runMode: "cloud" as RunMode,
    wsConnected: false,
    asrStatus: "ready",
    lastError: "",
    vadLevel: 0,
    speaking: false,
    cacheHitRate: null as number | null,
    cachedTokens: 0,
    promptTokens: 0,
  };

  constructor(ownerId: number, deps: TabSessionDeps) {
    this.ownerId = ownerId;
    this.deps = deps;
    this.translationEngine = deps.translationEngine || defaultTranslationEngine;
  }

  /** Serializes start/stop transitions per tab without blocking other tabs or PAGE_READY. */
  transition<T>(op: () => Promise<T>): Promise<T> {
    const next = this.lifecycle.catch(() => {}).then(op);
    this.lifecycle = next;
    return next;
  }

  getLogs(): DebugLogEntry[] {
    return this.debugLogs;
  }

  restoreLogs(entries: DebugLogEntry[]): void {
    this.debugLogs = entries.slice(-DEBUG_LOG_LIMIT);
  }

  addDebugLog(scope: string, level: string, msg: string): DebugLogEntry {
    const entry: DebugLogEntry = {
      ts: Date.now(),
      scope: sanitizeLogText(scope || "sys").slice(0, 20),
      level: level === "warn" || level === "error" ? level : "info",
      msg: sanitizeLogText(msg),
    };
    if (this.deps.privateSession?.()) return { ...entry, msg: "" };
    this.debugLogs.push(entry);
    if (this.debugLogs.length > DEBUG_LOG_LIMIT) this.debugLogs.shift();
    chrome.storage.session.set({ [logKey(this.ownerId)]: this.debugLogs }).catch(() => {});
    sendDevLog({ kind: "log", tabId: this.ownerId, ...entry });
    broadcastRuntime({ tabId: this.ownerId, type: "DEBUG_LOG_ENTRY", entry });
    if (this.machine.isActive) {
      sendTabSafe(this.ownerId, { type: "DEBUG_LOG_ENTRY", entry }, this.machine.frameId, this.machine.documentId);
    }
    return entry;
  }

  clearDebugLogs(): void {
    this.debugLogs = [];
    chrome.storage.session.remove(logKey(this.ownerId)).catch(() => {});
    broadcastRuntime({ tabId: this.ownerId, type: "DEBUG_LOGS_CLEARED" });
    if (this.machine.isActive) {
      sendTabSafe(this.ownerId, { type: "DEBUG_LOGS_CLEARED" }, this.machine.frameId, this.machine.documentId);
    }
  }

  private updateBadge(active: boolean): void {
    chrome.action.setBadgeText({ tabId: this.ownerId, text: active ? "ON" : "" })?.catch(() => {});
    if (active) {
      chrome.action.setBadgeBackgroundColor({ tabId: this.ownerId, color: "#10b981" })?.catch(() => {});
    }
  }

  private broadcastState(): void {
    broadcastRuntime({ tabId: this.ownerId, type: "STATE_UPDATE", state: this.publicState() });
  }

  settingsSnapshot(): Partial<PublicTabState> {
    const cfg = this.machine.activeConfig;
    if (!cfg || !this.machine.isActive) return {};
    return {
      ...playbackSettings(cfg as unknown as Record<string, unknown>),
      ...videoDubbingSettings(cfg as unknown as Record<string, unknown>),
      realtimeDubbingEnabled: cfg.realtimeDubbingEnabled,
      sourceLanguage: cfg.sourceLanguage,
      speakerDiarization: cfg.speakerDiarization,
      translationEnabled: cfg.translationEnabled,
      aiSegmentationEnabled: cfg.aiSegmentationEnabled,
      translationPreset: cfg.translationPreset,
      translationModel: cfg.translationModel,
      fastTranslationModel: cfg.fastTranslationModel,
      reasoningEffort: cfg.reasoningEffort,
      openaiAsrModel: cfg.openaiAsrModel,
      runMode: cfg.runMode,
    };
  }

  publicState(): PublicTabState {
    const state: PublicTabState = {
      capturing: this.machine.isActive,
      tabId: this.ownerId,
      ...(this.machine.activeSource ? { source: this.machine.activeSource } : {}),
      ...this.status,
      ...this.settingsSnapshot(),
    };
    return state;
  }

  rememberSession(): Promise<void> {
    const s = this.machine.state;
    if (s.kind === "idle") return Promise.resolve();
    const holder = this.machine.getHistoryHolder();
    const route: PersistedSessionRoute = {
      incognito:this.deps.privateSession?.() ?? true,
      tabId: this.ownerId,
      source: s.source,
      sessionId: s.source === "capture" ? this.captureId : undefined,
      frameId: s.frameId,
      videoId: s.kind === "page_timeline" ? s.videoId : undefined,
      documentId: s.documentId,
      directCandidate: s.kind === "page_timeline" ? s.directCandidate : undefined,
      batchId: s.kind === "capture_long_lookahead" ? s.batchId : undefined,
      history: this.deps.privateSession?.() ? undefined : holder?.history.snapshot().slice(-4),
      cacheHitRate: this.status.cacheHitRate,
      settings: {
        ...(this.settingsSnapshot() as Record<string, unknown>),
        ...(this.machine.activeConfig?.translationBaseUrl
          ? { translationBaseUrl: this.machine.activeConfig.translationBaseUrl }
          : {}),
      },
    };
    return chrome.storage.session.set({ [sessionKey(this.ownerId)]: route });
  }

  async restore(route: PersistedSessionRoute, config: RuntimeCloudConfig): Promise<boolean> {
    const oldBase = route.settings?.translationBaseUrl;
    if (typeof oldBase === "string" && endpointIdentity(oldBase) !== endpointIdentity(config.translationBaseUrl)) return false;
    // A pre-documentId route cannot safely target the current occupant of its frame.
    if (route.source === "capture" && !route.documentId) {
      const current = await captureDocument(route.tabId, route.frameId ?? 0).catch(() => undefined);
      if (current !== null) return false;
    }
    if (typeof route.settings?.translationModel === "string") {
      config = { ...config, translationModel: route.settings.translationModel };
    }
    const { tabId, frameId = 0, source, videoId, documentId, batchId } = route;
    this.status.runMode = route.runMode || config.runMode;
    this.lookahead = playbackSettings(config as unknown as Record<string, unknown>);
    if (source === "capture") {
      this.captureId = route.sessionId || "";
      const capCfg: RuntimeCloudConfig = {
        ...config,
        runMode: this.status.runMode,
        openaiAsrModel: (route.openaiAsrModel as RuntimeCloudConfig["openaiAsrModel"]) || config.openaiAsrModel,
      };
      this.machine.enterCaptureRealtime({ tabId, frameId, documentId: documentId ?? null, runMode: this.status.runMode, config: capCfg });
      if (batchId) this.machine.openCaptureBatch(batchId);
    } else {
      this.machine.enterPageTimeline({
        source,
        tabId,
        frameId,
        documentId: documentId ?? null,
        videoId: videoId || "",
        config,
        ...(route.directCandidate ? { directCandidate: route.directCandidate } : {}),
      });
    }
    this.status.cacheHitRate = route.cacheHitRate ?? null;
    const holder = this.machine.getHistoryHolder();
    if (holder && Array.isArray(route.history)) {
      for (const turn of route.history) {
        holder.history.record(turn.userContent, turn.assistantContent);
      }
    }
    return true;
  }

  updateConfig(config: Partial<RuntimeCloudConfig>, retry = false): void {
    this.lookahead = playbackSettings(config as Record<string, unknown>);
    const page = this.machine.getPageTimeline();
    const cap = this.machine.getCapture();
    if (page) {
      page.config = { ...page.config, ...config };
      const publicCfg: PagePublicConfig = {
        ...this.lookahead,
        ...videoDubbingSettings(page.config as unknown as Record<string, unknown>),
        runMode:page.config.runMode,openaiAsrModel:page.config.openaiAsrModel,mlxModel:page.config.mlxModel,speakerDiarization:page.config.speakerDiarization,
        sourceLanguage: page.config.sourceLanguage,
        translationEnabled: page.config.translationEnabled,
        aiSegmentationEnabled: page.config.aiSegmentationEnabled,
        translationModel: page.config.translationModel,
        translationPreset: page.config.translationPreset,
      };
      sendTabSafe(page.tabId, { type: "PAGE_CONFIG", config: publicCfg }, page.frameId, page.documentId);
    } else if (cap) {
      Object.assign(cap.config, {
        ...config,
        openaiAsrModel: cap.config.openaiAsrModel,
        runMode: cap.runMode,
      });
      sendOffscreen({
        target: "offscreen", sessionId: this.captureId,
        tabId: this.ownerId,
        type: "OFFSCREEN_UPDATE_CONFIG",
        cloudConfig: config,
        retry,
      }).catch(() => {});
      sendTabSafe(cap.tabId, { type: "LOOKAHEAD_CONFIG", config: this.lookahead, retry }, cap.frameId, cap.documentId);
    }
    this.rememberSession().catch(() => {});
  }

  updateGlossary(glossaryPrompt: string): void {
    if (this.machine.isActive) {
      this.updateConfig({ ...this.lookahead, glossaryPrompt });
    }
  }

  async setDubbing(enabled: boolean): Promise<{ ok: true }> {
    await patchConfigStore({ realtimeDubbingEnabled: enabled });
    const cap = this.machine.getCapture();
    if (cap) {
      cap.config.realtimeDubbingEnabled = enabled;
      await this.rememberSession();
      await sendOffscreen({ target: "offscreen", sessionId: this.captureId, tabId: this.ownerId, type: "OFFSCREEN_DUBBING", enabled });
    }
    return { ok: true };
  }

  async setVideoDubbing(patch: {
    enabled?: boolean;
    mode?: VideoDubbingMode;
    voice?: string;
    model?: string;
    originalVolume?: number;
  }, persist = true): Promise<{ ok: true; config: VideoDubbingSettings }> {
    const nextPatch: Record<string, unknown> = {};
    if (typeof patch.enabled === "boolean") nextPatch.videoDubbingEnabled = patch.enabled;
    if (patch.mode === "duck" || patch.mode === "mute") nextPatch.videoDubbingMode = patch.mode;
    if (typeof patch.voice === "string") nextPatch.videoDubbingVoice = patch.voice;
    if (typeof patch.model === "string") nextPatch.videoDubbingModel = patch.model;
    if (patch.originalVolume !== undefined) nextPatch.videoDubbingOriginalVolume = patch.originalVolume;
    const norm = persist
      ? (await patchConfigStore((latest) => ({ ...latest, ...nextPatch }))).store
      : normalizeStore({ ...(await loadConfigStore()), ...this.settingsSnapshot(), ...nextPatch });
    const dubCfg = videoDubbingSettings(norm as unknown as Record<string, unknown>);
    this.updateConfig({ ...dubCfg, ...this.lookahead });
    this.addDebugLog(
      "dub",
      "info",
      `视频中文配音${norm.videoDubbingEnabled ? "已开启" : "已关闭"} (${norm.videoDubbingMode === "mute" ? "原声静音" : `原声压低 ${Math.round(norm.videoDubbingOriginalVolume * 100)}%`} · ${norm.videoDubbingVoice})`
    );
    return { ok: true, config: dubCfg };
  }

  async patchLookahead(message: {
    type: "LOOKAHEAD_CONFIG" | "APPLY_RECOMMENDED_DELAY";
    config?: Partial<PlaybackSettings>;
    retry?: boolean;
  }, persist = true): Promise<{ ok: true; config: PlaybackSettings }> {
    const config = await resolveLookahead(message, persist, this.machine.activeConfig);
    this.updateConfig(config, Boolean(message.retry));
    return { ok: true, config };
  }

  async applySavedConfig(config: RuntimeCloudConfig): Promise<{ ok: boolean }> {
    const page = this.machine.getPageTimeline();
    if (page && (["sourceLanguage", "translationPreset", "translationModel", "translationBaseUrl",
                  "subtitleSource", "runMode", "openaiAsrModel","speakerDiarization","mlxModel"] as const).some(k => page.config[k] !== config[k])) {
      // Persist under the old cache key before re-probing the selected track.
      await this.stop();
      return this.startPage({ tab: { id: this.ownerId } as chrome.tabs.Tab,
        frameId: page.frameId, documentId: page.documentId ?? undefined });
    }
    this.updateConfig(config);
    return { ok: true };
  }

  async startCapture(params: {
    streamId: string;
    runMode: RunMode;
    backendUrl: string;
    cloudConfig: RuntimeCloudConfig;
  }): Promise<{ ok: true; state: PublicTabState }> {
    if (this.machine.isActive) await this.stop();
    const tabId = this.ownerId;
    const runMode = params.runMode || "cloud";
    this.status.runMode = runMode;
    this.status.lastError = "";
    this.status.cacheHitRate = null;

    const [captureFrame] = await discoverVideoFrames(tabId, true);
    const documentId = await captureDocument(tabId, captureFrame);
    if (!(await ensureOverlayInjected(tabId, captureFrame, documentId))) {
      throw new Error("无法在此页面加载字幕");
    }
    this.lookahead = playbackSettings(params.cloudConfig as unknown as Record<string, unknown>);
    await this.deps.offscreen.acquire(tabId);

    this.captureId = crypto.randomUUID();
    this.machine.enterCaptureRealtime({
      tabId, frameId: captureFrame, documentId, runMode, config: { ...params.cloudConfig },
    });
    try {
      const result = await sendOffscreen({
        target: "offscreen", sessionId: this.captureId, type: "OFFSCREEN_START", streamId: params.streamId,
        tabId, runMode, backendUrl: params.backendUrl, cloudConfig: params.cloudConfig,
        backendToken: runMode === "local" ? await pairedBackendToken(params.backendUrl) : undefined,
      });
      if (!result?.ok) throw new Error("启动捕获失败");
    } catch (err) {
      await this.stop();
      throw err;
    }
    this.rememberSession().catch(() => {});

    try {
      const ack = await sendTab<{ ok?: boolean }>(tabId,
        { type: "OVERLAY_STATE", active: true, sessionId: this.captureId, config: this.lookahead }, captureFrame, documentId);
      if (!ack?.ok) throw new Error("捕获页面未响应");
    } catch (err) {
      await this.stop();
      throw err;
    }
    this.updateBadge(true);
    this.broadcastState();
    return { ok: true, state: this.publicState() };
  }

  async startPage(sender: chrome.runtime.MessageSender): Promise<{
    ok: boolean;
    state?: PublicTabState;
    captureRequired?: boolean;
    error?: string;
  }> {
    const tabId = this.ownerId;
    const config = toRuntimeCloudConfig(await loadConfigStore());
    const senderFrame = sender.tab?.id === tabId ? (sender.frameId ?? 0) : null;
    const existingPage = this.machine.getPageTimeline();
    if (existingPage && existingPage.tabId === tabId) {
      if (
        (sender.documentId && existingPage.documentId !== sender.documentId) ||
        (senderFrame != null && existingPage.frameId !== senderFrame)
      ) {
        await this.stop();
      } else {
        return { ok: true, state: this.publicState() };
      }
    }
    if (config.subtitleSource === "capture") return NEEDS_CAPTURE;
    const tab = await chrome.tabs.get(tabId);
    if (!/^https?:\/\//.test(tab.url || sender.url || "")) return NEEDS_CAPTURE;

    const settings: PagePublicConfig = {
      ...playbackSettings(config as unknown as Record<string, unknown>),
      ...videoDubbingSettings(config as unknown as Record<string, unknown>),
      runMode:config.runMode,openaiAsrModel:config.openaiAsrModel,mlxModel:config.mlxModel,speakerDiarization:config.speakerDiarization,
      sourceLanguage: config.sourceLanguage,
      translationEnabled: config.translationEnabled,
      aiSegmentationEnabled: config.aiSegmentationEnabled,
      translationModel: config.translationModel,
      translationPreset: config.translationPreset,
    };

    const candidateFrames = senderFrame != null ? [senderFrame] : await discoverVideoFrames(tabId);
    let ready: {
      source: "native" | "mse";
      videoId: string;
      trackCount?: number;
      directMedia?: DirectMediaSession | null;
      directCandidate?: { mediaUrl?: string; hlsUrl?: string; track?: string } | null;
    } | null = null;
    let directFallback: {
      documentId?: string;
      frameId: number;
      videoId: string;
      candidate: { mediaUrl?: string; hlsUrl?: string; track?: string };
    } | null = null;
    let mseAheadSec = Infinity;
    let mseIsLive = false;
    let trackCount = 0;
    let targetFrame = 0;
    let observedMedia: { hlsUrl?: string; mediaUrl?: string } | null = null;
    let selectedDoc: string | undefined;
    let track: string | undefined;
    for (const frameId of candidateFrames) {
      if (!(await ensureOverlayInjected(tabId, frameId))) continue;
      const doc =
        (senderFrame === frameId && sender.documentId) ||
        (await captureDocument(tabId, frameId).catch(() => undefined));
      observedMedia = this.deps.mediaObserver?.getCandidate(tabId, frameId, doc || "") || null;
      const probed = await sendTab<{
        audioTrack?: string;
        source?: string;
        videoId?: string;
        preferCapture?: boolean;
        trackCount?: number;
        bufferedAheadSec?: number;
        live?: boolean;
        directCandidate?: { mediaUrl?: string; hlsUrl?: string; track?: string };
      }>(tabId, { type: "PROBE_PAGE", settings }, frameId, doc || undefined).catch(() => null);
      if (probed?.directCandidate?.hlsUrl) observedMedia = { ...observedMedia, hlsUrl: probed.directCandidate.hlsUrl };
      if (probed?.preferCapture) return NEEDS_CAPTURE;
      trackCount = Math.max(trackCount, probed?.trackCount || 0);
      if (probed?.source === "mse" || probed?.source === "native") {
        ready = { source: probed.source, videoId: probed.videoId || "", trackCount: probed.trackCount };
        selectedDoc = doc || undefined;
        track = probed.audioTrack;
        mseAheadSec = Number(probed.bufferedAheadSec ?? Infinity);
        mseIsLive = Boolean(probed.live);
        targetFrame = frameId;
        break;
      }
      const mergedCandidate = observedMedia
        ? {
            hlsUrl: observedMedia.hlsUrl || probed?.directCandidate?.hlsUrl,
            mediaUrl: probed?.directCandidate?.mediaUrl || observedMedia.mediaUrl,
          }
        : probed?.directCandidate;
      if (!directFallback && mergedCandidate && (mergedCandidate.mediaUrl || mergedCandidate.hlsUrl)) {
        directFallback = {
          frameId,
          documentId: doc || undefined,
          videoId: probed?.videoId || tab.url || "",
          candidate: { ...mergedCandidate, track: probed?.audioTrack },
        };
      }
    }
    // Upgrade short-buffer VOD MSE (e.g. Twitch VOD buffering only ~5s) to full VOD HLS audio_only lookahead
    const canUpgradeVodMse =
      ready?.source === "mse" &&
      !mseIsLive &&
      mseAheadSec < 12 &&
      Boolean(observedMedia?.hlsUrl) &&
      config.subtitleSource !== "native";
    if (canUpgradeVodMse && observedMedia && this.deps.directMedia) {
      if (config.runMode === "cloud" && !config.openaiAsrApiKey) {
        sendTabSafe(tabId, { type: "DISCARD_PROBE" }, targetFrame);
        return { ok: false, error: "音频转写需要 OpenAI API Key，请打开扩展配置。" };
      }
      const upgradeCtrl = new AbortController();
      const timer = setTimeout(() => upgradeCtrl.abort(), 5000);
      try {
        const hlsSession = await this.deps.directMedia.probe(
          { hlsUrl: observedMedia.hlsUrl, language: config.sourceLanguage, track },
          upgradeCtrl.signal
        );
        if (hlsSession) {
          ready = {
            source: "mse",
            videoId: ready!.videoId,
            directMedia: hlsSession,
            directCandidate: { hlsUrl: observedMedia.hlsUrl, track },
          };
          this.addDebugLog(
            "session",
            "info",
            `短缓冲点播 MSE (+${Math.round(mseAheadSec)}s) 发现 HLS 候选，等待音频解码验证 (${Math.round(hlsSession.kind === "hls" ? hlsSession.playlist.totalDurationSec : 0)}s)`
          );
        }
      } catch {
        // Keep original MSE session
      } finally {
        clearTimeout(timer);
      }
    }
    if (!ready && directFallback && config.subtitleSource !== "native" && this.deps.directMedia) {
      // Check OpenAI key BEFORE issuing direct media network probes (avoid wasted fetches!)
      if (config.runMode === "cloud" && !config.openaiAsrApiKey) {
        return { ok: false, error: "音频转写需要 OpenAI API Key，请打开扩展配置。" };
      }
      const probeCtrl = new AbortController();
      const timer = setTimeout(() => probeCtrl.abort(), 8000);
      try {
        const directSession = await this.deps.directMedia.probe(
          { ...directFallback.candidate, language: config.sourceLanguage },
          probeCtrl.signal
        );
        if (directSession) {
          ready = {
            source: "mse",
            videoId: directFallback.videoId,
            directMedia: directSession,
            directCandidate: directFallback.candidate,
          };
          targetFrame = directFallback.frameId;
          selectedDoc = directFallback.documentId;
          this.addDebugLog(
            "session",
            "info",
            `Tier 3 直链音频前瞻就绪: kind=${directSession.kind}, duration=${Math.round(directSessionDurationSec(directSession))}s`
          );
        } else {
          this.addDebugLog("session", "warn", "Tier 3 直链探测未命中可用音频流");
        }
      } catch (err) {
        this.addDebugLog("session", "warn", `Tier 3 直链探测异常: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        clearTimeout(timer);
      }
    }
    if (!ready && trackCount) {
      return {
        ...NEEDS_CAPTURE,
        error: `发现 ${trackCount} 条字幕轨，但未取得可用正文。请播放几秒后用自动模式重试，或从 PreCue 弹窗授权捕获当前标签页。`,
      };
    }
    if (!ready) return NEEDS_CAPTURE;
    if (ready.source === "mse" && config.runMode === "cloud" && !config.openaiAsrApiKey) {
      sendTabSafe(tabId, { type: "DISCARD_PROBE" }, targetFrame);
      return { ok: false, error: "音频转写需要 OpenAI API Key，请打开扩展配置。" };
    }
    if (this.machine.isActive) await this.stop();

    if (ready.source === "mse" && !mseIsLive && !ready.directCandidate && observedMedia?.hlsUrl) {
      ready.directCandidate = { hlsUrl: observedMedia.hlsUrl, track };
    }
    const { source, videoId, directMedia, directCandidate } = ready;
    if (directMedia?.kind === "hls" && directMedia.audioTrack) {
      this.addDebugLog("media", "info", `HLS 音轨 ${directMedia.audioTrack}`);
    }
    this.addDebugLog(
      "session",
      "info",
      `启动页面时间轴模式: source=${directMedia ? `direct-${directMedia.kind}` : source}, frame=${targetFrame}, videoId=${videoId}, translate=${config.translationModel}, asr=${batchAsrModel(config)}`
    );
    const page = this.machine.enterPageTimeline({
      source,
      tabId,
      frameId: targetFrame,
      documentId: selectedDoc || (senderFrame === targetFrame ? (sender.documentId ?? null) : null),
      videoId,
      config,
      directMedia,
      directCandidate,
    });
    this.lookahead = playbackSettings(config as unknown as Record<string, unknown>);
    Object.assign(this.status, {
      runMode: config.runMode,
      lastError: "",
      wsConnected: false,
      speaking: false,
      cacheHitRate: null,
      asrStatus: "ready",
    });

    try {
      const directAudio = directMedia
        ? {
            kind: directMedia.kind,
            durationSec: directSessionDurationSec(directMedia),
          }
        : undefined;
      const res = await sendTab<{ ok?: boolean }>(
        tabId,
        { type: "OVERLAY_STATE", active: true, source, videoId, config: settings, ...(directAudio ? { directAudio } : {}) },
        targetFrame, page.documentId
      );
      if (!res?.ok || this.machine.getPageTimeline() !== page) throw new Error();
      await this.rememberSession();
    } catch {
      await this.stop();
      return NEEDS_CAPTURE;
    }
    this.updateBadge(true);
    this.broadcastState();
    return { ok: true, state: this.publicState() };
  }

  async stop(): Promise<{ ok: true; state: PublicTabState }> {
    const active = this.machine.state;
    if (active.kind !== "idle") {
      // Content sends its last write while it still owns this session.
      const ack = await sendTab<{ ok: boolean }>(active.tabId,
        { type: "OVERLAY_STATE", active: false }, active.frameId, active.documentId).catch(() => null);
      if (ack?.ok === false) this.addDebugLog("cache", "warn", "最后一次字幕保存失败");
    }
    const prev = this.machine.resetToIdle();
    await chrome.storage.session.remove(sessionKey(this.ownerId)).catch(() => {});
    this.status.wsConnected = false;
    this.status.speaking = false;
    this.status.vadLevel = 0;

    this.updateBadge(false);
    if (prev.kind === "capture_realtime" || prev.kind === "capture_long_lookahead") {
      try {
        await sendOffscreen({ target: "offscreen", sessionId: this.captureId, tabId: this.ownerId, type: "OFFSCREEN_STOP" });
      } catch {}
      this.captureId = "";
      await this.deps.offscreen.release(prev.tabId);
    }

    this.broadcastState();
    return { ok: true, state: this.publicState() };
  }

  openCaptureBatch(batchId: string): boolean {
    const cap = this.machine.getCapture();
    if (!cap) return false;
    if (
      !this.lookahead.lookaheadEnabled ||
      this.lookahead.lookaheadDelaySec < 15 ||
      (cap.config.runMode === "cloud" && cap.config.openaiAsrModel === MODEL_DEFAULTS.realtimeTranslateModel)
    ) {
      return false;
    }
    const batch = this.machine.openCaptureBatch(batchId);
    if (!batch) return false;
    this.rememberSession().catch(() => {});
    sendTabSafe(
      this.ownerId,
      { type: "CAPTURE_BATCH_OPEN", batchId, delay: this.lookahead.lookaheadDelaySec },
      batch.frameId, batch.documentId
    );
    return true;
  }

  closeCaptureBatch(batchId: string): boolean {
    if (!this.machine.getCaptureBatch(batchId)) return false;
    this.machine.closeCaptureBatch();
    this.rememberSession().catch(() => {});
    return true;
  }

  async fetchDirectAudio(fromSec: number, toSec: number) {
    const page = this.machine.getPageTimeline();
    if (!page || !this.deps.directMedia) throw new Error("直链音频会话不可用");
    if (!page.directMedia && page.directCandidate) {
      page.directMedia = await this.deps.directMedia.probe(
        { ...page.directCandidate, language: page.config.sourceLanguage },
        page.abort.signal
      );
      if (page.directMedia?.kind === "hls" && page.directMedia.audioTrack) {
        this.addDebugLog("media", "info", `HLS 音轨 ${page.directMedia.audioTrack}`);
      }
    }
    if (!page.directMedia) throw new Error("直链音频会话不可用");
    return this.deps.directMedia.fetchWindow(page.directMedia, fromSec, toSec, page.abort.signal);
  }

  async transcribeChunk(processor: BatchProcessorState, pcmBase64: string, info: ChunkInfo = {}) {
    if (!["mse", "capture"].includes(processor.source) || typeof pcmBase64 !== "string" || pcmBase64.length > 1100000) {
      throw new Error();
    }
    const pcm = new Int16Array(Uint8Array.from(atob(pcmBase64), (c) => c.charCodeAt(0)).buffer);
    if (!pcm.length || pcm.length > 400000) throw new Error();
    const cfg = processor.config;
    const start = Date.now();
    const duration = pcm.length / 16000;
    const signal = AbortSignal.any([processor.abort.signal, AbortSignal.timeout(28000)]);
    const cues: SubtitleCue[] = [];
    let model = cfg.runMode === "local" ? cfg.mlxModel : batchAsrModel(cfg);
    const videoId = processor.kind === "page_timeline" ? processor.videoId : processor.batchId;

    const { jobId, epoch, sourceEpoch, startSec, endSec } = info;
    const range = { jobId, epoch, sourceEpoch, startSec, endSec };
    let stats = { textChars: 0, segments: 0, reasons: {} as Record<string, number>, invalid: false };
    const runCloudAsr = async (targetModel: string): Promise<void> => {
      const key = modelKey(cfg, targetModel);
      const storageKey = this.deps.privateSession?.() === false ? await quotaStorageKey(key) : null;
      if (storageKey && !cooldowns.has(key)) {
        try {
          const saved = (await chrome.storage.session.get(storageKey))[storageKey];
          if (
            Number.isFinite(saved?.until) &&
            saved.until > Date.now() &&
            saved.until > (cooldowns.get(key)?.until || 0)
          ) {
            cooldowns.set(key, { until: saved.until, limitType: saved.limitType });
          }
        } catch {
          /* Keep the live worker's shared cooldown if session storage is unavailable. */
        }
      }
      signal.throwIfAborted();
      const cooldown = cooldowns.get(key);
      if (cooldown && cooldown.until > Date.now())
        throw Object.assign(new Error("HTTP 429"), {
          status: 429,
          retryAfterMs: cooldown.until - Date.now(),
          limitType: cooldown.limitType,
        });
      cues.length = 0;
      this.addDebugLog("asr", "info", `${processor.source} 转写分片 ${duration.toFixed(1)}s → ${targetModel}`);
      const engine = new CloudStreamingEngine(
        { ...cfg, openaiAsrModel: targetModel as RuntimeCloudConfig["openaiAsrModel"], translationEnabled: false },
        (ev) => {
          if (ev.type === "error") {
            this.addDebugLog("asr", "error", `${processor.source} 转写报错: ${ev.message}`);
            throw Object.assign(
              new Error(ev.message || "ASR error"),
              ev,
              !cfg.openaiAsrApiKey?.trim() ? { status: 401 } : {}
            );
          }
          if (ev.type === "final") {
            cues.push({
              startSec: (ev.speech_start_ms || 0) / 1000,
              endSec: (ev.speech_end_ms || 0) / 1000,
              text: ev.text || "",
              speaker: ev.speaker,
              language: ev.language,
            });
          }
        }
      );
      engine.speakerTracker = processor.tracker;
      try {
        await engine.processFuturePCM(pcm, signal);
        stats = engine.diagnostics;
      } catch (err) {
        const failure = err as {
          status?: number;
          retryAfterMs?: number;
          limitType?: string;
          modelUnavailable?: boolean;
        };
        if (failure.status === 429 || failure.modelUnavailable) {
          for (const [k, v] of cooldowns) if (v.until <= Date.now()) cooldowns.delete(k);
          const until = Date.now() + (failure.retryAfterMs || (failure.limitType === "daily" ? 86400000 : 60000));
          if ((cooldowns.get(key)?.until || 0) < until)
            cooldowns.set(key, { until, limitType: failure.limitType || "rate" });
          if (storageKey && !this.deps.privateSession?.()) {
            await chrome.storage.session.set({ [storageKey]: cooldowns.get(key) }).catch(() => {});
          }
          failure.retryAfterMs = Math.max(1, cooldowns.get(key)!.until - Date.now());
        }
        throw err;
      }
    };

    try {
      if (pcm.every((sample) => sample === 0)) {
        this.addDebugLog("asr", "info", JSON.stringify({ ...range, outcome: "confirmed_silence" }));
        return { ok: true as const, cues, asrMs: 0, outcome: "confirmed_silence" as const, model };
      }
      if (cfg.runMode === "local") {
        // Python /transcribe-pcm caps each request at 10s (160,000 samples / 320,000 bytes).
        // Automatically split longer timeline chunks (e.g. 20s) into sequential <=10s slices.
        const token = await pairedBackendToken(cfg.backendUrl);
        const MAX_MLX_SAMPLES = 160000;
        for (let offset = 0; offset < pcm.length; offset += MAX_MLX_SAMPLES) {
          const slice = pcm.subarray(offset, Math.min(pcm.length, offset + MAX_MLX_SAMPLES));
          if (slice.length < 1600) break;
          const res = await fetch(cfg.backendUrl + "/transcribe-pcm?language=" + cfg.sourceLanguage, {
            method: "POST",
            headers: { Authorization: "Bearer " + token },
            redirect: "error",
            body: slice,
            signal,
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const { text, language } = (await res.json()) as { text?: string; language?: string };
          if (typeof text !== "string") stats.invalid = true;
          else if (text.trim()) {
            stats.textChars += text.length;
            cues.push({
              startSec: offset / 16000,
              endSec: (offset + slice.length) / 16000,
              text,
              language,
            });
          }
        }
      } else {
        if (model === MODEL_DEFAULTS.diarizeAsrModel) {
          const key = modelKey(cfg, model);
          const prev = probes.get(key);
          const probe = (prev || Promise.resolve()).then(async () => {
            signal.throwIfAborted();
            try {
              await runCloudAsr(model);
            } catch (err) {
              const failure = err as { status?: number; modelUnavailable?: boolean };
              if (failure.status !== 429 && !failure.modelUnavailable) throw err;
              model = MODEL_DEFAULTS.batchAsrModel;
              this.addDebugLog("asr", "warn", "分人模型冷却，本片改用 " + model);
            }
          });
          const tail = probe.catch(() => {});
          probes.set(key, tail);
          try {
            await probe;
          } finally {
            if (probes.get(key) === tail) probes.delete(key);
          }
          if (model !== MODEL_DEFAULTS.diarizeAsrModel) await runCloudAsr(model);
        } else await runCloudAsr(model);
      }
      signal.throwIfAborted();
      const asrMs = Date.now() - start;
      const outcome: AsrOutcome = cues.length
        ? "speech"
        : stats.invalid
          ? "invalid_response"
          : stats.textChars
            ? "filtered"
            : "empty_response";
      this.addDebugLog("asr", "info", JSON.stringify({ ...range, model, ...stats, outcome, accepted: cues.length }));
      this.addDebugLog("asr", "info", `${processor.source} 转写完成: ${cues.length} 条, 耗时 ${asrMs}ms`);
      void this.deps.traces.record({
        kind: "asr_chunk",
        status: "ok",
        model,
        durationMs: asrMs,
        meta: {
          ...range,
          ...stats,
          outcome,
          videoId,
          source: processor.source,
          audioSec: Number(duration.toFixed(2)),
          pcmBytes: pcm.byteLength,
          cueCount: cues.length,
        },
        input: `PCM 16kHz mono (${duration.toFixed(2)}s, ${(pcm.byteLength / 1024).toFixed(1)} KB)`,
      });
      return { ok: true as const, cues, asrMs, outcome, model };
    } catch (err) {
      void this.deps.traces.record({
        kind: "asr_chunk",
        status: "error",
        model,
        durationMs: Date.now() - start,
        meta: {
          ...range,
          status: (err as { status?: number })?.status,
          videoId,
          source: processor.source,
          audioSec: Number(duration.toFixed(2)),
          pcmBytes: pcm.byteLength,
        },
        input: `PCM 16kHz mono (${duration.toFixed(2)}s, ${(pcm.byteLength / 1024).toFixed(1)} KB)`,
        error: safeError(err, "转写失败"),
      });
      throw err;
    }
  }

  async translateBatch(
    processor: BatchProcessorState,
    message: { targets: BatchTargetItem[]; preview?: BatchTargetItem[]; fast?: boolean }
  ) {
    if (!processor.config.translationEnabled) throw new Error();
    const videoId = processor.kind === "page_timeline" ? processor.videoId : processor.batchId;
    const resolved = resolveBatchTranslationConfig(processor.config, Boolean(message.fast));
    const modeTag = resolved.isFastPath
      ? " (快翻·无思考)"
      : resolved.reasoningEffort !== "none"
        ? ` (思考:${resolved.reasoningEffort})`
        : "";
    const targetCount = Array.isArray(message.targets) ? message.targets.length : 0;
    const previewCount = Array.isArray(message.preview) ? message.preview.length : 0;
    this.addDebugLog(
      "translate",
      "info",
      `${resolved.isFastPath ? "首段快译" : "批量预译"} ${targetCount} 句 (前瞻 ${previewCount} 句) → ${resolved.model}${modeTag}`
    );
    const generation = processor.abort.signal;
    let attempt = { requestedModel: resolved.model, effectiveModel: "", modelFallback: false, attemptCount: 0 };
    let lastHit: number | null = null;
    const startedAt = Date.now();
    const onUsage = (stats: { hitRate: number }) => {
      lastHit = stats.hitRate;
      if (!generation.aborted && this.machine.state === processor) {
        this.status.cacheHitRate = stats.hitRate;
        this.broadcastState();
      }
    };
    try {
      const result = await this.translationEngine.translateSubtitleBatch({
        config: processor.config,
        history: processor.history,
        targets: message.targets,
        preview: message.preview,
        fast: Boolean(message.fast),
        signal: processor.abort.signal,
        onUsage,
        onAttempt: (info) => { attempt = info; },
        onFastFallback: ({ fastModel, fallbackModel, error }) => {
          this.addDebugLog(
            "translate",
            "warn",
            `快译模型 ${fastModel} 失败 (${error})，回退主模型 ${fallbackModel} (无思考)`
          );
        },
      });
      if (generation.aborted || this.machine.state !== processor) throw new Error();
      this.rememberSession().catch(() => {});
      if (result.trace?.usedFallback) {
        this.addDebugLog(
          "translate",
          "warn",
          `批量 JSON 解析失败，已回退逐句翻译 (${result.trace.parseError || "format"})`
        );
      }
      this.addDebugLog(
        "translate",
        "info",
        `${result.resolved.isFastPath ? "快译完成" : "批量预译完成"}: ${result.items.length} 句, 耗时 ${result.latencyMs}ms${lastHit != null ? `, 缓存命中 ${lastHit}%` : ""}`
      );
      void this.deps.traces.record({
        kind: "batch_translate",
        status: result.trace.usedFallback || result.attempt.modelFallback ? "fallback" : "ok",
        durationMs: result.latencyMs,
        ...(result.trace || {}),
        meta: {
          videoId,
          source: processor.source,
          ...result.attempt,
          parseFallback: Boolean(result.trace.usedFallback),
          fastPath: result.resolved.isFastPath,
          reasoningEffort: result.resolved.reasoningEffort,
          targetCount: result.targets.length,
          previewCount: result.previewCount,
          historyTurns: (result.trace?.contextHistory?.length || 0) / 2,
        },
        error: result.trace?.parseError || "",
      });
      this.deps.telemetry
        .record(
          {
            timeline: true,
            source: processor.source,
            latencyMs: result.latencyMs,
            items: result.items.map(({ id, latencyMs }, i) => ({
              id,
              transMs: latencyMs ?? result.latencyMs,
              asrMs: result.targets[i].asrMs || 0,
            })),
          },
          {
            ownerId: this.ownerId,
            tabId: this.machine.isActive ? this.ownerId : null,
            frameId: this.machine.frameId,
            documentId: this.machine.documentId,
            pipelineKey: telemetryPipelineKey({ ...processor.config, ...result.effectiveConfig }),
          }
        )
        .catch(() => {});
      return { ok: true as const, items: result.items };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if ((err as Error)?.name !== "AbortError" && !generation.aborted) {
        this.addDebugLog("translate", "error", `批量预译失败 (${resolved.model}): ${errMsg}`);
      }
      void this.deps.traces.record({
        kind: "batch_translate",
        status: "error",
        model: attempt.effectiveModel || resolved.model,
        durationMs: Date.now() - startedAt,
        meta: { ...attempt, errorKind: !attempt.attemptCount ? "validation" : "translation",
          videoId, source: processor.source, fastPath: resolved.isFastPath, targetCount },
        error: errMsg,
      });
      throw err;
    }
  }

  async resegmentTranslateBatch(
    processor: BatchProcessorState,
    message: { spans: ResegmentSpan[]; preview?: ResegmentSpan[]; pauses?: number[]; fast?: boolean }
  ) {
    if (!processor.config.translationEnabled) throw new Error();
    const videoId = processor.kind === "page_timeline" ? processor.videoId : processor.batchId;
    const rawSpans = Array.isArray(message.spans) ? message.spans : [];
    const spanRange =
      rawSpans.length > 0 && Number.isFinite(rawSpans[0]?.startSec) && Number.isFinite(rawSpans[rawSpans.length - 1]?.endSec)
        ? [Number(rawSpans[0].startSec.toFixed(2)), Number(rawSpans[rawSpans.length - 1].endSec.toFixed(2))]
        : [0, 0];
    const spanDur = (spanRange[1] - spanRange[0]).toFixed(1);
    const resolved = resolveBatchTranslationConfig(processor.config, Boolean(message.fast));
    const modeTag = resolved.isFastPath
      ? " (快翻·无思考)"
      : resolved.reasoningEffort !== "none"
        ? ` (思考:${resolved.reasoningEffort})`
        : "";
    this.addDebugLog(
      "translate",
      "info",
      `${resolved.isFastPath ? "语义断句+首段快译" : "语义断句+批量预译"}: ${rawSpans.length} 段 (${spanDur}s, 前瞻 ${Array.isArray(message.preview) ? message.preview.length : 0} 段) → ${resolved.model}${modeTag}`
    );
    const generation = processor.abort.signal;
    let attempt = { requestedModel: resolved.model, effectiveModel: "", modelFallback: false, attemptCount: 0 };
    let lastHit: number | null = null;
    const startedAt = Date.now();
    const onUsage = (stats: { hitRate: number }) => {
      lastHit = stats.hitRate;
      if (!generation.aborted && this.machine.state === processor) {
        this.status.cacheHitRate = stats.hitRate;
        this.broadcastState();
      }
    };
    try {
      const result = await this.translationEngine.resegmentSubtitleBatch({
        config: processor.config,
        history: processor.history,
        spans: message.spans,
        preview: message.preview,
        pauses: message.pauses,
        fast: Boolean(message.fast),
        signal: processor.abort.signal,
        onUsage,
        onAttempt: (info) => { attempt = info; },
        onFastFallback: ({ fastModel, fallbackModel, error }) => {
          this.addDebugLog(
            "translate",
            "warn",
            `快译模型 ${fastModel} 失败 (${error})，回退主模型 ${fallbackModel} (无思考)`
          );
        },
      });
      if (generation.aborted || this.machine.state !== processor) throw new Error();
      const totalLatencyMs = Math.max(result.latencyMs, Date.now() - startedAt);
      this.rememberSession().catch(() => {});
      if (result.trace?.usedFallback) {
        this.addDebugLog(
          "translate",
          "warn",
          `断句 JSON 解析失败，已回退逐句翻译 (${result.trace.parseError || "format"})`
        );
      }
      this.addDebugLog(
        "translate",
        "info",
        `${result.resolved.isFastPath ? "首段快译完成" : "断句预译完成"}: 生成 ${result.cues.length} 条字幕, 耗时 ${totalLatencyMs}ms${lastHit != null ? `, 缓存命中 ${lastHit}%` : ""}`
      );
      void this.deps.traces.record({
        kind: "resegment_batch",
        status: result.trace.usedFallback || result.attempt.modelFallback ? "fallback" : "ok",
        durationMs: totalLatencyMs,
        ...(result.trace || {}),
        meta: {
          videoId,
          source: processor.source,
          ...result.attempt,
          parseFallback: Boolean(result.trace.usedFallback),
          fastPath: result.resolved.isFastPath,
          reasoningEffort: result.resolved.reasoningEffort,
          spanRange,
          spanCount: result.spans.length,
          previewCount: result.previewCount,
          outputCueCount: result.cues.length,
          historyTurns: Math.floor((result.trace?.contextHistory?.length || 0) / 2),
        },
        error: result.trace?.parseError || "",
      });
      this.deps.telemetry
        .record(
          {
            timeline: true,
            source: processor.source,
            latencyMs: totalLatencyMs,
            items: result.cues.map((_, i) => ({ id: i + 1, transMs: totalLatencyMs, asrMs: result.spans[0]?.asrMs || 0 })),
          },
          {
            ownerId: this.ownerId,
            tabId: this.machine.isActive ? this.ownerId : null,
            frameId: this.machine.frameId,
            documentId: this.machine.documentId,
            pipelineKey: telemetryPipelineKey({ ...processor.config, ...result.effectiveConfig }),
          }
        )
        .catch(() => {});
      return { ok: true as const, cues: result.cues, latencyMs: totalLatencyMs };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if ((err as Error)?.name !== "AbortError" && !generation.aborted) {
        this.addDebugLog("translate", "error", `语义断句预译失败 (${resolved.model}): ${errMsg}`);
      }
      void this.deps.traces.record({
        kind: "resegment_batch",
        status: "error",
        model: attempt.effectiveModel || resolved.model,
        durationMs: Date.now() - startedAt,
        meta: { ...attempt, errorKind: !attempt.attemptCount ? "validation" : "translation",
          videoId, source: processor.source, fastPath: resolved.isFastPath, spanRange, spanCount: rawSpans.length },
        error: errMsg,
      });
      throw err;
    }
  }

  async resegmentOnlyBatch(
    processor: BatchProcessorState,
    message: { spans: ResegmentSpan[]; preview?: ResegmentSpan[]; pauses?: number[]; alreadyChinese?: boolean }
  ) {
    const videoId = processor.kind === "page_timeline" ? processor.videoId : processor.batchId;
    const rawSpans = Array.isArray(message.spans) ? message.spans : [];
    const spanDur =
      rawSpans.length > 0 && Number.isFinite(rawSpans[0]?.startSec) && Number.isFinite(rawSpans[rawSpans.length - 1]?.endSec)
        ? (rawSpans[rawSpans.length - 1].endSec - rawSpans[0].startSec).toFixed(1)
        : "0.0";
    const generation = processor.abort.signal;
    const startedAt = Date.now();
    this.addDebugLog(
      "segment",
      "info",
      `AI 智能断句: ${rawSpans.length} 段 (${spanDur}s, 气口 ${Array.isArray(message.pauses) ? message.pauses.length : 0} 处)`
    );
    try {
      const result = await this.translationEngine.segmentOnly({
        spans: message.spans,
        preview: message.preview,
        config: processor.config,
        pauses: message.pauses,
        alreadyChinese: Boolean(message.alreadyChinese),
        signal: processor.abort.signal,
      });
      if (generation.aborted || this.machine.state !== processor) throw new Error();
      const totalLatencyMs = Math.max(result.latencyMs, Date.now() - startedAt);
      if (result.trace?.usedFallback) {
        this.addDebugLog(
          "segment",
          "warn",
          `AI 断句回退本地换气切分 (${result.trace.parseError || "fallback"})`
        );
      }
      this.addDebugLog(
        "segment",
        "info",
        `AI 断句完成 (${result.model}): 拆分为 ${result.cues.length} 条短字幕, 耗时 ${totalLatencyMs}ms`
      );
      if (result.trace) {
        void this.deps.traces.record({
          kind: "resegment_only",
          status: result.trace.usedFallback ? "fallback" : "ok",
          durationMs: totalLatencyMs,
          ...result.trace,
          meta: {
            videoId,
            source: processor.source,
            spanCount: result.spans.length,
            outputCueCount: result.cues.length,
            usedAi: result.usedAi,
            pauseCount: result.pauseCount,
          },
          error: result.trace.parseError || "",
        });
      }
      return { ok: true as const, cues: result.cues, latencyMs: totalLatencyMs };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if ((err as Error)?.name !== "AbortError" && !generation.aborted) {
        this.addDebugLog("segment", "error", `AI 智能断句失败: ${errMsg}`);
      }
      throw err;
    }
  }

  async synthesizeSpeech(processor: BatchProcessorState, message: { text: string; speaker?: string; speed?: number }) {
    const text = typeof message.text === "string" ? message.text.trim() : "";
    if (!text || text.length > 1200) throw new Error("待朗读中文文本无效");
    if (!processor.config.videoDubbingEnabled) throw new Error("配音未开启");
    if (!processor.config.openaiAsrApiKey) {
      throw new Error("中文配音需要 OpenAI API Key，请在插件设置中填写。");
    }
    const speaker = typeof message.speaker === "string" ? message.speaker.slice(0, 20) : "";
    const speed = Number.isFinite(Number(message.speed)) ? Number(message.speed) : 1.0;
    const signal = AbortSignal.any([processor.abort.signal, AbortSignal.timeout(20000)]);
    const startedAt = Date.now();
    const videoId = processor.kind === "page_timeline" ? processor.videoId : processor.batchId;
    try {
      const res = await synthesizeSpeechWithCloudAPI({
        text,
        config: processor.config,
        speaker,
        speed,
        signal,
      });
      this.addDebugLog(
        "dub",
        "info",
        `TTS 合成完成: ${text.slice(0, 24)}${text.length > 24 ? "…" : ""} (${res.voice}, ${(res.bytes / 1024).toFixed(1)} KB, ${res.latencyMs}ms)`
      );
      void this.deps.traces.record({
        kind: "tts_dub",
        status: "ok",
        model: res.model,
        durationMs: res.latencyMs,
        meta: { videoId, source: processor.source, voice: res.voice, speaker, bytes: res.bytes },
        input: text,
        rawOutput: `${res.mimeType} (${res.bytes} bytes)`,
      });
      return {
        ok: true as const,
        audioBase64: res.audioBase64,
        mimeType: res.mimeType,
        voice: res.voice,
        model: res.model,
        latencyMs: res.latencyMs,
      };
    } catch (err) {
      if ((err as Error)?.name !== "AbortError") {
        this.addDebugLog("dub", "error", `TTS 合成失败: ${(err as Error)?.message || err}`);
        void this.deps.traces.record({
          kind: "tts_dub",
          status: "error",
          model: processor.config.videoDubbingModel || MODEL_DEFAULTS.ttsModel,
          durationMs: Date.now() - startedAt,
          meta: { videoId, source: processor.source, speaker },
          input: text,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      throw err;
    }
  }

  handleOffscreenStarted(tabId: number): boolean {
    const cap = this.machine.getCapture();
    if (!cap || tabId !== cap.tabId) return false;
    this.status.lastError = "";
    this.updateBadge(true);
    this.broadcastState();
    return true;
  }

  handleOffscreenStopped(tabId: number, error?: string): void {
    const id = this.captureId;
    void this.transition(async () => {
      const cap = this.machine.getCapture();
      if (!cap || tabId !== cap.tabId || id !== this.captureId) return;
      if (error) {
        this.status.lastError = safeError(error, "音频捕获失败");
        sendTabSafe(tabId, { type: "SUBTITLE_EVENT", event: { type: "error", message: this.status.lastError } }, cap.frameId, cap.documentId);
      }
      await this.stop();
    });
  }

  handleStreamEvent(tabId: number, ev: StreamEvent): boolean {
    const cap = this.machine.getCapture();
    if (!cap || tabId !== cap.tabId) return false;

    if (ev?.type === "llm_trace" && ev.trace) {
      void this.deps.traces.record({ ...ev.trace, meta: { ...((ev.trace.meta as Record<string, unknown>) || {}), source: "capture" } });
      return true;
    }

    const rawErrMsg = ev?.message || "";
    if (ev?.type === "error" || ev?.type === "translation_error") {
      this.addDebugLog(ev.type === "error" ? "realtime" : "translate", "error", rawErrMsg || ev.type);
      ev.message = rawErrMsg
        ? safeError(rawErrMsg, "识别或翻译失败，请检查配置和连接。")
        : ev.type === "error"
          ? "识别失败，请检查服务、网络及密钥。"
          : "翻译失败，请检查服务、模型及密钥。";
    } else if (ev?.type === "ws_state") {
      this.addDebugLog("realtime", ev.connected ? "info" : "warn", ev.connected ? "实时连接已建立 (WebSocket OPEN)" : "实时连接已断开");
    } else if (ev?.type === "status" && (ev.asr_status || ev.state)) {
      this.addDebugLog("realtime", "info", `引擎状态: ${ev.asr_model || ""} ${ev.asr_status || ev.state}`);
    } else if (ev?.type === "translation_final" && ev.translation) {
      this.addDebugLog("subtitle", "info", `译文完成 (${ev.latency_ms ?? 0}ms, ${ev.translation.length} 字)`);
      if (ev.single_stage) {
        void this.deps.traces.record({
          kind: "realtime_turn",
          status: "ok",
          model: MODEL_DEFAULTS.realtimeTranslateModel,
          durationMs: ev.latency_ms ?? 0,
          meta: { source: "capture", singleStage: true },
          input: ev.text || "(实时音频流)",
          rawOutput: ev.translation,
          parsedOutput: { text: ev.text, translation: ev.translation },
        });
      }
    } else if (ev?.type === "audio_delay_error") {
      this.addDebugLog("audio", "error", "音频延迟处理器异常，已切回直通");
    }

    if (ev?.type === "ws_state") {
      this.status.wsConnected = Boolean(ev.connected);
      if (ev.connected) this.status.lastError = "";
      this.broadcastState();
    } else if (ev?.type === "status") {
      if (ev.asr_status) this.status.asrStatus = ev.asr_status;
      this.broadcastState();
    } else if (ev?.type === "vad") {
      this.status.speaking = Boolean(ev.speaking);
      this.status.vadLevel = ev.level || 0;
      this.broadcastState();
    } else if (ev?.type === "error" || ev?.type === "translation_error") {
      this.status.lastError = ev.message || "";
      this.broadcastState();
    } else if (ev?.type === "translation_final") {
      const pipelineKey = telemetryPipelineKey({
        runMode: cap.runMode,
        openaiAsrModel: cap.config.openaiAsrModel,
        mlxModel: cap.config.mlxModel,
        translationPreset: cap.config.translationPreset,
        translationModel: cap.config.translationModel,
        translationEnabled: cap.config.translationEnabled,
        singleStage: Boolean(ev.single_stage),
      });
      this.deps.telemetry
        .record(
          { ...ev, pipeline_key: pipelineKey, recorded_at_ms: Date.now() },
          { ownerId: this.ownerId, tabId: cap.tabId, frameId: cap.frameId, documentId: cap.documentId, pipelineKey }
        )
        .catch(() => console.warn("无法保存延迟统计"));
      this.status.lastError = "";
      this.broadcastState();
    } else if (ev?.type === "cache_stats") {
      this.status.cacheHitRate = ev.hit_rate ?? null;
      this.status.cachedTokens = ev.cached_tokens || 0;
      this.status.promptTokens = ev.prompt_tokens || 0;
      this.broadcastState();
    }

    const forward: StreamEvent = { type: String(ev?.type || "") };
    for (const name of [
      "type", "id", "message", "connected", "asr_status", "state", "speaking",
      "hit_rate", "ready", "bufferedSec", "targetSec", "text", "language", "translation", "is_partial",
      "speaker", "speech_start_ms", "speech_end_ms", "timestamp", "already_chinese", "needs_translation",
    ]) {
      if (["string", "number", "boolean"].includes(typeof ev?.[name])) {
        forward[name] = ev[name];
      }
    }
    sendTabSafe(tabId, { type: "SUBTITLE_EVENT", event: forward }, cap.frameId, cap.documentId);
    return true;
  }

  checkNavigation(): void {
    if (!this.machine.isActive) return;
    const currentState = this.machine.state;
    const captureId = this.captureId;
    const stopIfCurrent = () => this.transition(async () => {
      if (this.machine.state === currentState || (captureId && this.captureId === captureId)) await this.stop();
    });
    if (captureId && !this.machine.documentId) {
      void stopIfCurrent();
      return;
    }
    void sendTab<{ ok?: boolean }>(this.ownerId, { type: "PING_OVERLAY" }, this.machine.frameId, this.machine.documentId)
      .then((reply) => reply?.ok ? undefined : stopIfCurrent(), stopIfCurrent);
  }

  get activeDocumentId(): string | null {
    return this.machine.documentId;
  }

  // --- Encapsulated seam methods (keep SessionStateMachine internal to TabSession) ---

  get isActive(): boolean {
    return this.machine.isActive;
  }

  get activeFrameId(): number {
    return this.machine.frameId;
  }

  get activeConfig(): RuntimeCloudConfig | null {
    const cfg = this.machine.activeConfig;
    if (cfg && batchAsrModel(cfg) === MODEL_DEFAULTS.diarizeAsrModel &&
        (cooldowns.get(modelKey(cfg, MODEL_DEFAULTS.diarizeAsrModel))?.until || 0) > Date.now()) {
      return {...cfg, speakerDiarization:false, openaiAsrModel:MODEL_DEFAULTS.batchAsrModel as RuntimeCloudConfig["openaiAsrModel"]};
    }
    return cfg;
  }

  isSessionOwner(sender: chrome.runtime.MessageSender): boolean {
    return this.machine.isSessionOwner(sender);
  }

  canRecordLearningEvent(sender: chrome.runtime.MessageSender): boolean {
    return this.isSessionOwner(sender);
  }

  markPageReady(sender: chrome.runtime.MessageSender): boolean {
    const page = this.machine.getPageTimeline();
    if (!this.machine.isPageSenderAllowed(sender) || !page) return false;
    page.documentId = sender.documentId ?? null;
    this.rememberSession().catch(() => {});
    return true;
  }

  resolveAuthorizedCacheKey(sender: chrome.runtime.MessageSender, videoId: string, cacheKey: string): string | null {
    const page = this.machine.getPageTimeline();
    if (!this.machine.isPageSenderAllowed(sender) || !page || videoId !== page.videoId) return null;
    const expected = timelineCacheKey(page.videoId, page.source, page.config);
    return cacheKey === expected ? expected : null;
  }

  resolveCacheSaveKey(
    sender: chrome.runtime.MessageSender,
    msg: { videoId?: string; cacheKey?: string; sessionId?: string; entry?: { videoId?: string; source?: string } }
  ): string | null {
    const page = this.machine.getPageTimeline();
    const cap = this.machine.getCapture();
    if (!this.machine.isSessionOwner(sender) || !msg.entry) return null;
    if (page && msg.videoId === page.videoId && msg.entry.source === page.source) {
      const expected = timelineCacheKey(page.videoId, page.source, page.config);
      if (msg.cacheKey !== expected || msg.entry.videoId !== normalizeCacheVideoId(page.videoId)) return null;
      return expected;
    }
    if (!cap || !this.captureId || msg.sessionId !== this.captureId || msg.entry.source !== "capture") return null;
    return "capture/" + this.captureId;
  }

  canClearCacheKey(sender: chrome.runtime.MessageSender, cacheKey: string): boolean {
    const page = this.machine.getPageTimeline();
    if (!page || !this.machine.isPageSenderAllowed(sender)) return false;
    return cacheKey === timelineCacheKey(page.videoId, page.source, page.config);
  }

  resetContextFor(sender: chrome.runtime.MessageSender, internal: boolean): boolean {
    if (!internal && !this.machine.isSessionOwner(sender)) return false;
    if (this.machine.getPageTimeline() && (internal || this.machine.isPageSenderAllowed(sender))) {
      this.machine.resetPageContext();
      this.rememberSession().catch(() => {});
      return true;
    }
    sendOffscreen({
      target: "offscreen",
      sessionId: this.captureId,
      tabId: this.ownerId,
      type: "OFFSCREEN_RESET_CONTEXT",
    }).catch(() => {});
    return true;
  }

  forwardMediaSync(sender: chrome.runtime.MessageSender, action: MediaAction, delaySec?: number): boolean {
    if (!this.machine.getCapture() || !this.machine.isSessionOwner(sender)) return false;
    sendOffscreen({
      target: "offscreen",
      sessionId: this.captureId,
      tabId: this.ownerId,
      type: "OFFSCREEN_MEDIA_SYNC",
      action,
      ...(delaySec != null ? { delaySec } : {}),
    }).catch(() => {});
    return true;
  }

  private resolvePageForVideo(sender: chrome.runtime.MessageSender, videoId?: string): PageTimelineState | null {
    const page = this.machine.getPageTimeline();
    if (!this.machine.isPageSenderAllowed(sender) || !page || videoId !== page.videoId) return null;
    return page;
  }

  handleFetchDirectAudio(sender: chrome.runtime.MessageSender, msg: { videoId?: string; fromSec: number; toSec: number }) {
    const page = this.resolvePageForVideo(sender, msg.videoId);
    if (!page || (!page.directMedia && !page.directCandidate)) return null;
    const fromSec = Number(msg.fromSec);
    const toSec = Number(msg.toSec);
    if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || fromSec < 0 || toSec <= fromSec) return null;
    return this.fetchDirectAudio(fromSec, toSec);
  }

  handleTranscribeChunk(
    sender: chrome.runtime.MessageSender,
    offscreen: boolean,
    msg: ChunkInfo & { batchId?: string; videoId?: string; pcm: string }
  ) {
    if (offscreen && msg.batchId) {
      const batch = this.machine.getCaptureBatch(msg.batchId);
      return batch ? this.transcribeChunk(batch, msg.pcm, msg) : null;
    }
    const page = this.resolvePageForVideo(sender, msg.videoId);
    return page ? this.transcribeChunk(page, msg.pcm, msg) : null;
  }

  handleTranslateBatch(
    sender: chrome.runtime.MessageSender,
    msg: { videoId?: string; targets: BatchTargetItem[]; preview?: BatchTargetItem[]; fast?: boolean }
  ) {
    const page = this.resolvePageForVideo(sender, msg.videoId);
    return page ? this.translateBatch(page, msg) : null;
  }

  handleResegmentTranslateBatch(
    sender: chrome.runtime.MessageSender,
    offscreen: boolean,
    msg: { batchId?: string; videoId?: string; spans: ResegmentSpan[]; preview?: ResegmentSpan[]; pauses?: number[]; fast?: boolean }
  ) {
    if (offscreen && msg.batchId) {
      const batch = this.machine.getCaptureBatch(msg.batchId);
      return batch ? this.resegmentTranslateBatch(batch, msg) : null;
    }
    const page = this.resolvePageForVideo(sender, msg.videoId);
    return page ? this.resegmentTranslateBatch(page, msg) : null;
  }

  handleResegmentOnlyBatch(
    sender: chrome.runtime.MessageSender,
    msg: { videoId?: string; spans: ResegmentSpan[]; preview?: ResegmentSpan[]; pauses?: number[]; alreadyChinese?: boolean }
  ) {
    const page = this.resolvePageForVideo(sender, msg.videoId);
    return page ? this.resegmentOnlyBatch(page, msg) : null;
  }

  handleSynthesizeSpeech(
    sender: chrome.runtime.MessageSender,
    msg: { videoId?: string; text: string; speaker?: string; speed?: number }
  ) {
    const page = this.resolvePageForVideo(sender, msg.videoId);
    if (!page || !page.config.videoDubbingEnabled) return null;
    return this.synthesizeSpeech(page, msg);
  }

  forwardCaptureBatchCues(msg: { batchId: string; cues: SubtitleCue[]; replace?: [number, number] }): boolean {
    const batch = this.machine.getCaptureBatch(msg.batchId);
    if (!batch) return false;
    sendTabSafe(
      this.ownerId,
      { type: "CAPTURE_BATCH_CUES", batchId: msg.batchId, cues: msg.cues, replace: msg.replace },
      batch.frameId, batch.documentId
    );
    return true;
  }

  dispose(): Promise<unknown> {
    return this.transition(async () => {
      if (this.machine.isActive) await this.stop();
    });
  }
}
