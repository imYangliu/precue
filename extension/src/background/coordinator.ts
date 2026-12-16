/**
 * Deep BackgroundCoordinator module.
 * Owns per-tab TabSession registry, unified declarative RpcRouter authorization,
 * WebpageTranslationController, MV3 suspension restore, and tab lifecycle hooks.
 * Exported as a factory so tests exercise the coordinator's interface directly in Node.
 */
import type { TranslationEngine } from "../engine/index.ts";
import {
  ConfigError,
  defaultConfigRepo,
  mergeConfigDelta,
  loadConfigStore,
  toRuntimeCloudConfig,
} from "../shared/config-store.ts";
import { telemetryPipelineKey } from "../shared/lookahead-core.ts";
import { hasTranslationCredentials } from "../shared/page-policy.ts";
import { sendOffscreen } from "../shared/protocol.ts";
import type { DebugLogEntry, LatencySummary } from "../shared/types.ts";
import { RpcRouter, UNHANDLED, type RpcContext } from "./rpc-router.ts";
import { checkLocalHealth, listProviderModels, syncLocalBackend, testTranslationPreset } from "./services/backend-client.ts";
import { CacheService } from "./services/cache-service.ts";
import { DirectMediaService } from "./services/direct-media-service.ts";
import { LearningService } from "./services/learning-service.ts";
import { MediaObserver } from "./services/media-observer.ts";
import { OffscreenManager } from "./services/offscreen-manager.ts";
import { RuleSyncService } from "./services/rule-sync-service.ts";
import { TelemetryService } from "./services/telemetry-service.ts";
import { TraceService } from "./services/trace-service.ts";
import { resolveLookahead, logKey, type PersistedSessionRoute, sessionKey, TabSession } from "./tab-session.ts";
import { isInternalSender, isOffscreenSender, openExtensionTab, safeError, sendTabSafe } from "./utils.ts";
import {
  extractOrigin,
  PAGE_GRANTS_STORAGE_KEY,
  WebpageTranslationController,
} from "./webpage-translation.ts";

export interface BackgroundCoordinatorOptions {
  translationEngine?: TranslationEngine;
  attachWebRequest?: boolean;
}

export interface BackgroundCoordinator {
  readonly sessionCount: number;
  readonly restored: Promise<void>;
  handleMessage(
    message: Record<string, unknown> | undefined,
    sender: chrome.runtime.MessageSender,
    respond: (response?: unknown) => void
  ): boolean;
  handleTabRemoved(tabId: number): void;
  handleTabUpdated(tabId: number, change: { status?: string; url?: string }): void;
}

export function createBackgroundCoordinator(options: BackgroundCoordinatorOptions = {}): BackgroundCoordinator {
  const sessions = new Map<number, TabSession>();
  const offscreen = new OffscreenManager();
  const traces = new TraceService();
  // MV3 workers can sleep between events. Sweep on wake, policy change and hourly.
  if (chrome.alarms) {
    const sweep = () => void traces.getAll().catch(() => {});
    const name = "precue-trace-expiry";
    chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === name) sweep(); });
    void chrome.alarms.get(name).then(alarm => {
      if (!alarm) return chrome.alarms.create(name, { periodInMinutes: 60 });
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes.configStore) sweep();
    });
    sweep();
  }
  const cache = new CacheService();
  const telemetry = new TelemetryService();
  const discardedTraces: TraceService = Object.create(traces, {
    record: { value: async () => {} },
  });
  const directMedia = new DirectMediaService();
  const ruleSync = new RuleSyncService();
  const mediaObserver = new MediaObserver();
  if (options.attachWebRequest !== false) mediaObserver.attach();

  const learning = new LearningService(cache, (nextGlossary) => {
    for (const session of sessions.values()) session.updateGlossary(nextGlossary);
  });

  // A session keeps its own privacy object. A late callback cannot inherit the
  // permissions of a different tab that reuses this id.
  const privacy = new Map<number, { private: boolean; closed: boolean; incognito?: boolean }>();
  const privacyFor = (id: number) => {
    let state = privacy.get(id);
    if (!state) privacy.set(id, (state = { private: true, closed: false }));
    return state;
  };
  const restricted = (id?: number) => id == null || privacy.get(id)?.private !== false;
  function isTabIncognito(ctx: RpcContext) {
    return restricted(ctx.tabId);
  }
  async function confirmTab(id: number, known?: boolean) {
    const state = privacyFor(id);
    if (known == null) {
      try {
        known = (await chrome.tabs?.get?.(id))?.incognito;
      } catch {}
    }
    if (known === true) state.incognito = true;
    state.private = state.closed || !!state.incognito || known !== false;
  }
  let prefsQueue = Promise.resolve<unknown>(null);

  function sessionFor(id: number): TabSession {
    let s = sessions.get(id);
    if (!s) {
      const state = privacyFor(id);
      const privateSession = () => state.private || state.closed;
      const tabTraces: TraceService = Object.create(traces, {
        record: {
          value: (entry: Parameters<TraceService["record"]>[0]) =>
            privateSession() ? Promise.resolve() : traces.record(entry),
        },
      });
      s = new TabSession(id, {
        offscreen,
        traces: tabTraces,
        privateSession,
        telemetry: Object.create(telemetry, {
          record: {
            value: (...args: Parameters<TelemetryService["record"]>) =>
              privateSession() ? Promise.resolve(undefined) : telemetry.record(...args),
          },
        }),
        directMedia,
        mediaObserver,
        translationEngine: options.translationEngine,
      });
      sessions.set(id, s);
    }
    return s;
  }

  const webpageTranslation = new WebpageTranslationController({
    ruleSync,
    restricted,
    traces,
    translationEngine: options.translationEngine,
    log: (tabId, level, msg) => {
      if (tabId != null) sessionFor(tabId).addDebugLog("web", level, msg);
    },
  });

  async function resolveOwnerTabId(
    message: { tabId?: number },
    sender: chrome.runtime.MessageSender
  ): Promise<number | undefined> {
    if (!isInternalSender(sender)) return sender.tab?.id;
    if (Number.isInteger(message.tabId)) return message.tabId;
    if (isOffscreenSender(sender)) return undefined;
    const tabs = await chrome.tabs.query?.({ active: true, lastFocusedWindow: true });
    return tabs?.[0]?.id ?? (!chrome.tabs.query && sessions.size === 1 ? sessions.keys().next().value : undefined);
  }

  // Reusable declarative authorization policies for RpcRouter
  const ownerOrInternal = (_msg: unknown, ctx: RpcContext) =>
    ctx.internal || Boolean(ctx.tabId != null && sessions.get(ctx.tabId)?.isSessionOwner(ctx.sender));

  const ownerOrInternalOrWebGrant = (msg: { scope?: string }, ctx: RpcContext) =>
    ownerOrInternal(msg, ctx) || (msg.scope === "web" && webpageTranslation.hasGrant(ctx.sender));

  const router = new RpcRouter();
  const settingsPage = (_msg: unknown, ctx: RpcContext) =>
    ["options.html", "popup.html"].some((page) => ctx.sender.url?.split(/[?#]/)[0] === chrome.runtime.getURL(page));

  router
    .register("OVERLAY_CSS", {
      scope: "any",
      failureMessage: "无法加载字幕样式",
      handler: () => fetch(chrome.runtime.getURL("overlay.css")).then((r) => r.text()),
    })
    .register("OPEN_TRACES_PAGE", {
      scope: "any",
      failureMessage: "无法打开观测台",
      handler: () => openExtensionTab("traces.html"),
    })
    .register("OPEN_LEARNING_PAGE", {
      scope: "any",
      failureMessage: "无法打开学习复盘台",
      handler: (_, ctx) => (isTabIncognito(ctx) ? { ok: false } : openExtensionTab("learning.html")),
    })
    .register("RECORD_LEARNING_EVENT", {
      scope: "any",
      authorize: (_msg, ctx) =>
        ctx.internal ||
        Boolean(
          ctx.tabId != null &&
            sessions.get(ctx.tabId)?.isSessionOwner(ctx.sender) &&
            sessions.get(ctx.tabId)?.canRecordLearningEvent(ctx.sender)
        ),
      failureMessage: "记录学习事件失败",
      handler: (msg, ctx) => {
        if (isTabIncognito(ctx)) return { ok: true };
        return learning.recordEvent(msg.event);
      },
    })
    .register("GET_LEARNING_DATA", {
      scope: "internal",
      failureMessage: "读取学习数据失败",
      handler: () => learning.getData(),
    })
    .register("MARK_VOCAB_MASTERED", {
      scope: "internal",
      failureMessage: "更新词汇状态失败",
      handler: (msg) => learning.setVocabMastered(msg.term, msg.mastered !== false),
    })
    .register("ADD_VOCAB_TO_GLOSSARY", {
      scope: "internal",
      failureMessage: "写入术语表失败",
      handler: (msg) => learning.addVocabToGlossary(msg.term, msg.meaning || ""),
    })
    .register("ANALYZE_VOCAB_AI", {
      scope: "internal",
      failureMessage: "AI 词汇精讲失败",
      handler: (msg) => learning.analyzeVocabAI(msg.items),
    })
    .register("ANALYZE_HOTSPOT_AI", {
      scope: "internal",
      failureMessage: "AI 重点解析失败",
      handler: (msg) => learning.analyzeHotspotAI(msg.hotspot),
    })
    .register("CLEAR_LEARNING_DATA", {
      scope: "internal",
      failureMessage: "清空学习记录失败",
      handler: (msg) => learning.clear(msg.scope),
    })
    .register("GET_TRACES", {
      scope: "internal",
      failureMessage: "读取 Trace 失败",
      handler: () => traces.getAll(),
    })
    .register("CLEAR_TRACES", {
      scope: "internal",
      failureMessage: "清空 Trace 失败",
      handler: () => traces.clear(),
    })
    .register("DEBUG_LOG", {
      scope: "any",
      authorize: ownerOrInternalOrWebGrant,
      handler: (msg, ctx) => {
        sessionFor(ctx.tabId!).addDebugLog(msg.scope || "page", msg.level || "info", msg.msg || "");
        return { ok: true };
      },
    })
    .register("GET_DEBUG_LOGS", {
      scope: "any",
      authorize: ownerOrInternal,
      handler: (_msg, ctx) => ({ ok: true, logs: sessionFor(ctx.tabId!).getLogs() }),
    })
    .register("CLEAR_DEBUG_LOGS", {
      scope: "any",
      authorize: ownerOrInternal,
      handler: (_msg, ctx) => {
        sessionFor(ctx.tabId!).clearDebugLogs();
        return { ok: true };
      },
    })
    .register("GET_TRANSLATION_CACHE", {
      scope: "any",
      failureMessage: "读取翻译缓存失败",
      handler: (msg, ctx) => {
        if (isTabIncognito(ctx)) return { ok: true, entry: null };
        const key = sessionFor(ctx.tabId!).resolveAuthorizedCacheKey(ctx.sender, msg.videoId, msg.cacheKey);
        return key ? cache.get(key) : UNHANDLED;
      },
    })
    .register("SAVE_TRANSLATION_CACHE", {
      scope: "any",
      failureMessage: "保存翻译缓存失败",
      handler: (msg, ctx) => {
        if (isTabIncognito(ctx)) return { ok: true };
        const key = sessionFor(ctx.tabId!).resolveCacheSaveKey(ctx.sender, msg);
        return key ? cache.save(key, msg.entry) : UNHANDLED;
      },
    })
    .register("GET_TRANSLATION_CACHE_STATS", {
      scope: "internal",
      failureMessage: "读取缓存统计失败",
      handler: () => cache.stats(),
    })
    .register("CLEAR_TRANSLATION_CACHE", {
      scope: "any",
      failureMessage: "清空翻译缓存失败",
      handler: (msg, ctx) => {
        if (
          !ctx.internal &&
          !(ctx.tabId != null && sessions.get(ctx.tabId)?.canClearCacheKey(ctx.sender, msg.cacheKey || ""))
        ) {
          return UNHANDLED;
        }
        return cache.clear(msg.cacheKey || "").then((result) => {
          for (const tab of sessions.values()) {
            if (tab.isActive) {
              sendTabSafe(
                tab.ownerId,
                { type: "TRANSLATION_CACHE_CLEARED", cacheKey: msg.cacheKey || "" },
                tab.activeFrameId,
                tab.activeDocumentId
              );
            }
          }
          return result;
        });
      },
    })
    .register("GET_PREFS", {
      scope: "any",
      failureMessage: "读取显示偏好失败",
      handler: async (_, ctx) => {
        const key = "pansub:prefs:" + ctx.tabId;
        const override = isTabIncognito(ctx) && (await chrome.storage.session.get(key))[key];
        return override ? { overlayPrefs: override } : chrome.storage.local.get("overlayPrefs");
      },
    })
    .register("GET_AUTO_START_CONFIG", {
      scope: "content",
      handler: async () => {
        const store = await loadConfigStore();
        const cached = await ruleSync.maybeRefreshInBackground(store.ruleSubscriptionUrl);
        const hasCreds = hasTranslationCredentials(store, "media-auto-start");
        const mergedSites = [...new Set([...store.autoStartSites, ...(cached?.autoStartSites || [])])];
        return {
          ok: true as const,
          enabled: Boolean(store.autoStartEnabled && hasCreds),
          sites: mergedSites,
          sourceLanguage: store.sourceLanguage,
        };
      },
    })
    .register("SYNC_REMOTE_RULES", {
      scope: "internal",
      failureMessage: "远程规则同步失败，请检查订阅地址。",
      handler: async (msg) => {
        const store = await loadConfigStore();
        const targetUrl = typeof msg.url === "string" ? msg.url : store.ruleSubscriptionUrl;
        const { cache: synced } = await ruleSync.sync(targetUrl);
        return {
          ok: true as const,
          siteCount: synced.autoStartSites.length,
          ruleCount: synced.pageRules.length,
          fetchedAt: synced.fetchedAt,
        };
      },
    })
    .register("GET_PAGE_TRANSLATION_RULES", {
      scope: "content",
      handler: (msg, ctx) => webpageTranslation.getRules(msg, ctx.sender, ctx.tabId),
    })
    .register("STOP_PAGE_TRANSLATE", {
      scope: "content",
      handler: (_msg, ctx) => webpageTranslation.stop(ctx.sender, ctx.tabId),
    })
    .register("TRANSLATE_PAGE_BATCH", {
      scope: "content",
      failureMessage: "网页翻译失败，请检查翻译模型与 API Key。",
      handler: (msg, ctx) => webpageTranslation.translateBatch(msg, ctx.sender, ctx.tabId),
    })
    .register("TOGGLE_PAGE_TRANSLATE", {
      scope: "internal",
      failureMessage: "当前页面不支持网页翻译（仅限普通 HTTP/HTTPS 网页）。",
      handler: (msg, ctx) => webpageTranslation.toggle(ctx.tabId, Boolean(msg.force), msg.providerId),
    })
    .register("GET_PAGE_TRANSLATE_STATE", {
      scope: "internal",
      handler: (_msg, ctx) => webpageTranslation.getState(ctx.tabId),
    })
    .register("SET_PAGE_TRANSLATE_STYLE", {
      scope: "any",
      authorize: (_msg, ctx) => ctx.internal || webpageTranslation.hasGrant(ctx.sender),
      failureMessage: "切换网页翻译样式失败",
      handler: (msg, ctx) => webpageTranslation.setStyle(ctx.tabId, msg.style, ctx.internal),
    })
    .register("SAVE_PREFS", {
      scope: "any",
      authorize: ownerOrInternal,
      failureMessage: "保存偏好失败",
      handler: (msg, ctx) => {
        const privateTab = isTabIncognito(ctx);
        const key = "pansub:prefs:" + ctx.tabId;
        const write = prefsQueue
          .catch(() => {})
          .then(async () => {
            const override = privateTab && (await chrome.storage.session.get(key))[key];
            const base = override || (await chrome.storage.local.get("overlayPrefs")).overlayPrefs;
            const raw = { ...base, ...msg.prefs } as Record<string, unknown>;
            const displayMode =
              raw.displayMode === "bilingual" || raw.displayMode === "zh" || raw.displayMode === "src"
                ? raw.displayMode
                : "bilingual";
            const subtitleStyle =
              raw.subtitleStyle === "card" || raw.subtitleStyle === "youtube" || raw.subtitleStyle === "cinema"
                ? raw.subtitleStyle
                : "card";
            const zhSize =
              typeof raw.zhSize === "number" && Number.isFinite(raw.zhSize)
                ? Math.min(52, Math.max(16, Math.round(raw.zhSize)))
                : 24;
            const bgAlpha =
              typeof raw.bgAlpha === "number" && Number.isFinite(raw.bgAlpha)
                ? Math.min(0.95, Math.max(0, Number(raw.bgAlpha.toFixed(2))))
                : 0.84;
            const cp = raw.customPos as { xRatio?: unknown; bottomRatio?: unknown } | null | undefined;
            const customPos =
              cp &&
              typeof cp === "object" &&
              typeof cp.xRatio === "number" &&
              Number.isFinite(cp.xRatio) &&
              typeof cp.bottomRatio === "number" &&
              Number.isFinite(cp.bottomRatio)
                ? {
                    xRatio: Number(Math.min(0.9, Math.max(0.1, cp.xRatio)).toFixed(4)),
                    bottomRatio: Number(Math.min(0.86, Math.max(0.02, cp.bottomRatio)).toFixed(4)),
                  }
                : null;
            const prefs = { prefsVersion: 3, displayMode, subtitleStyle, zhSize, bgAlpha, customPos };
            if (privateTab) await chrome.storage.session.set({ [key]: prefs });
            else await chrome.storage.local.set({ overlayPrefs: prefs });
            return { ok: true as const };
          });
        prefsQueue = write;
        return write;
      },
    })
    .register("EXPORT_LATENCY", {
      scope: "any",
      authorize: ownerOrInternal,
      failureMessage: "导出失败",
      handler: () => chrome.storage.local.get("latencyTelemetry") as Promise<{ latencyTelemetry?: unknown[] }>,
    })
    .register("LOCAL_HEALTH", {
      scope: "internal",
      failureMessage: "无法连接本地服务",
      handler: (msg) => checkLocalHealth(msg.base),
    })
    .register("CONFIG_READ", {
      scope: "internal",
      authorize: settingsPage,
      handler: () => defaultConfigRepo.loadWithMetadata(),
    })
    .register("CONFIG_WRITE", {
      scope: "internal",
      authorize: settingsPage,
      handler: async (msg) => {
        try {
          if (msg.reset === true) return { ok: true as const, ...(await defaultConfigRepo.reset()) };
          const saved = await defaultConfigRepo.patch((draft) => mergeConfigDelta(draft, msg.delta, msg.endpoints), {
            backendToken: msg.backendToken,
            syncLocal: true,
            syncBackend: syncLocalBackend,
          });
          // Never wait on a tab transition inside the storage queue (startPage reads configuration).
          if (msg.tabId != null) {
            const tab = sessionFor(msg.tabId);
            try {
              const result = await tab.transition(async () =>
                tab.applySavedConfig(toRuntimeCloudConfig(await loadConfigStore()))
              );
              if (!result.ok) throw new Error();
            } catch {
              throw new ConfigError("sync", "默认配置已保存，但当前标签页未更新。");
            }
          }
          return { ok: true as const, ...saved };
        } catch (e) {
          const error = e instanceof ConfigError ? e : new ConfigError("storage", "配置保存失败。");
          return { ok: false as const, kind: error.kind, error: error.message };
        }
      },
    })
    .register("SYNC_LOCAL", {
      scope: "internal",
      failureMessage: "本地后端同步失败",
      handler: () => loadConfigStore().then((store) => syncLocalBackend(toRuntimeCloudConfig(store))),
    })
    .register("TEST_TRANSLATION", {
      scope: "internal",
      failureMessage: "翻译测试失败，请检查模型、密钥及连接。",
      handler: async (msg, ctx) => {
        const log = (level: "info" | "error", text: string) => {
          if (ctx.tabId != null) sessionFor(ctx.tabId).addDebugLog("translate", level, text);
        };
        try {
          const res = await testTranslationPreset(
            msg.preset,
            isTabIncognito(ctx) ? discardedTraces : traces,
            msg.providerOverride,
            msg.reasoningEffort
          );
          log("info", `连通测试成功 (${msg.preset || "default"}, ${res.latencyMs}ms): ${res.translation.slice(0, 60)}`);
          return res;
        } catch (err) {
          log(
            "error",
            `连通测试失败 (${msg.preset || "default"}): ${err instanceof Error ? err.message : String(err)}`
          );
          throw err;
        }
      },
    })
    .register("FETCH_PROVIDER_MODELS", {
      scope: "internal",
      failureMessage: "拉取模型列表失败，请检查 API Key 及网络。",
      handler: (msg) =>
        listProviderModels(msg.preset || "openai", {
          baseUrl: msg.baseUrl,
          apiKey: msg.apiKey,
        }),
    })
    .register("GET_STATE", {
      scope: "internal",
      handler: (_msg, ctx) => ({ ok: true, state: sessionFor(ctx.tabId!).publicState() }),
    })
    .register("START_PAGE_SESSION", {
      scope: "any",
      failureMessage: "无法启动字幕，请刷新视频页面。",
      handler: (_msg, ctx) => {
        const s = sessionFor(ctx.tabId!);
        return s.transition(() => s.startPage(ctx.sender));
      },
    })
    .register("PAGE_READY", {
      scope: "content",
      handler: (_msg, ctx) => (sessionFor(ctx.tabId!).markPageReady(ctx.sender) ? { ok: true } : UNHANDLED),
    })
    .register("START_CAPTURE", {
      scope: "internal",
      handler: (msg, ctx) => {
        const s = sessionFor(ctx.tabId!);
        return s
          .transition(async () => {
            const store = await loadConfigStore();
            const cfg = toRuntimeCloudConfig(store);
            s.addDebugLog(
              "session",
              "info",
              `启动标签页捕获: asr=${cfg.openaiAsrModel}, translate=${cfg.translationModel}, delay=${cfg.lookaheadEnabled ? cfg.lookaheadDelaySec + "s" : "0s(实时)"}, dubbing=${Boolean(cfg.realtimeDubbingEnabled)}`
            );
            return s.startCapture({
              streamId: msg.streamId,
              backendUrl: store.backendUrl,
              runMode: store.runMode,
              cloudConfig: cfg,
            });
          })
          .catch((err) => {
            const error = safeError(err, "启动捕获失败，请检查权限和音频来源。");
            s.addDebugLog("session", "error", error);
            return { ok: false, error };
          });
      },
    })
    .register("STOP_CAPTURE", {
      scope: "any",
      authorize: ownerOrInternal,
      handler: (_msg, ctx) => {
        const s = sessionFor(ctx.tabId!);
        return s.transition(() => s.stop());
      },
    })
    .register("SET_DUBBING", {
      scope: "internal",
      failureMessage: "配音设置更新失败",
      handler: (msg, ctx) => sessionFor(ctx.tabId!).setDubbing(msg.enabled === true),
    })
    .register("SET_VIDEO_DUBBING", {
      scope: "any",
      authorize: ownerOrInternal,
      failureMessage: "视频配音设置更新失败",
      handler: (msg, ctx) => sessionFor(ctx.tabId!).setVideoDubbing(msg, ctx.internal),
    })
    .register("UPDATE_CLOUD_CONFIG", {
      scope: "internal",
      failureMessage: "更新配置失败",
      handler: async (_msg, ctx) => {
        const store = await loadConfigStore();
        const s = sessionFor(ctx.tabId!);
        return s.transition(() => s.applySavedConfig(toRuntimeCloudConfig(store)));
      },
    })
    .register("MEDIA_SYNC", {
      scope: "any",
      handler: (msg, ctx) =>
        sessionFor(ctx.tabId!).forwardMediaSync(ctx.sender, msg.action, msg.delaySec) ? { ok: true } : UNHANDLED,
    })
    .register("LOOKAHEAD_CONFIG", {
      scope: "any",
      authorize: ownerOrInternal,
      handler: (msg, ctx) => {
        if (ctx.tabId != null) return sessionFor(ctx.tabId).patchLookahead(msg, ctx.internal);
        if (!ctx.internal) return UNHANDLED;
        return resolveLookahead(msg, true).then((config) => ({ ok: true as const, config }));
      },
    })
    .register("APPLY_RECOMMENDED_DELAY", {
      scope: "any",
      authorize: ownerOrInternal,
      handler: (msg, ctx) => {
        if (ctx.tabId != null) return sessionFor(ctx.tabId).patchLookahead(msg, ctx.internal);
        if (!ctx.internal) return UNHANDLED;
        return resolveLookahead(msg, true).then((config) => ({ ok: true as const, config }));
      },
    })
    .register("CLEAR_LATENCY", {
      scope: "internal",
      handler: async (_msg, ctx) => {
        const stats = await telemetry.record(null, {
          ownerId: ctx.tabId ?? -1,
          tabId: null,
          frameId: 0,
        });
        for (const s of sessions.values()) {
          if (s.isActive) {
            sendTabSafe(
              s.ownerId,
              { type: "SUBTITLE_EVENT", event: { type: "latency_stats", stats: stats as unknown as LatencySummary } },
              s.activeFrameId,
              s.activeDocumentId
            );
          }
        }
        return { ok: true, stats: stats as unknown as LatencySummary };
      },
    })
    .register("LATENCY_STATS", {
      scope: "any",
      handler: async (_msg, ctx) => {
        const activeCfg = ctx.tabId != null ? sessionFor(ctx.tabId).activeConfig : null;
        const cfg = activeCfg || toRuntimeCloudConfig(await loadConfigStore());
        const stats = await telemetry.getSummary(telemetryPipelineKey(cfg));
        return { stats: stats as unknown as LatencySummary };
      },
    })
    .register("RESET_CONTEXT", {
      scope: "any",
      handler: (_msg, ctx) =>
        sessionFor(ctx.tabId!).resetContextFor(ctx.sender, ctx.internal) ? { ok: true } : UNHANDLED,
    })
    .register("FETCH_DIRECT_AUDIO", {
      scope: "content",
      failureMessage: "拉取直链音频片段失败",
      handler: (msg, ctx) => sessionFor(ctx.tabId!).handleFetchDirectAudio(ctx.sender, msg) ?? UNHANDLED,
    })
    .register("TRANSCRIBE_PCM_CHUNK", {
      scope: "any",
      failureMessage: "音频转写失败，请检查识别配置或 MLX 服务。",
      handler: (msg, ctx) => sessionFor(ctx.tabId!).handleTranscribeChunk(ctx.sender, ctx.offscreen, msg) ?? UNHANDLED,
    })
    .register("TRANSLATE_BATCH", {
      scope: "content",
      failureMessage: "预译失败，请检查翻译模型、密钥或网络。",
      handler: (msg, ctx) => sessionFor(ctx.tabId!).handleTranslateBatch(ctx.sender, msg) ?? UNHANDLED,
    })
    .register("RESEGMENT_TRANSLATE_BATCH", {
      scope: "any",
      failureMessage: "语义断句预译失败，请检查翻译模型、密钥或网络。",
      handler: (msg, ctx) =>
        sessionFor(ctx.tabId!).handleResegmentTranslateBatch(ctx.sender, ctx.offscreen, msg) ?? UNHANDLED,
    })
    .register("RESEGMENT_ONLY_BATCH", {
      scope: "content",
      failureMessage: "AI 智能断句失败。",
      handler: (msg, ctx) => sessionFor(ctx.tabId!).handleResegmentOnlyBatch(ctx.sender, msg) ?? UNHANDLED,
    })
    .register("SYNTHESIZE_TTS", {
      scope: "content",
      failureMessage: "中文配音合成失败，请检查 OpenAI Key 或网络。",
      handler: (msg, ctx) => sessionFor(ctx.tabId!).handleSynthesizeSpeech(ctx.sender, msg) ?? UNHANDLED,
    })
    .register("CAPTURE_BATCH_OPEN", {
      scope: "offscreen",
      handler: (msg, ctx) => (sessionFor(ctx.tabId!).openCaptureBatch(msg.batchId) ? { ok: true } : UNHANDLED),
    })
    .register("CAPTURE_BATCH_CLOSE", {
      scope: "offscreen",
      handler: (msg, ctx) => {
        sessionFor(ctx.tabId!).closeCaptureBatch(msg.batchId);
        return undefined;
      },
    })
    .register("CAPTURE_BATCH_CUES", {
      scope: "offscreen",
      handler: (msg, ctx) => (sessionFor(ctx.tabId!).forwardCaptureBatchCues(msg) ? { ok: true } : UNHANDLED),
    })
    .register("OFFSCREEN_STARTED", {
      scope: "offscreen",
      handler: (msg, ctx) => {
        sessionFor(ctx.tabId!).handleOffscreenStarted(msg.tabId);
        return undefined;
      },
    })
    .register("OFFSCREEN_STOPPED", {
      scope: "offscreen",
      handler: (msg, ctx) => {
        sessionFor(ctx.tabId!).handleOffscreenStopped(msg.tabId);
        return undefined;
      },
    })
    .register("OFFSCREEN_ERROR", {
      scope: "offscreen",
      handler: (msg, ctx) => {
        sessionFor(ctx.tabId!).handleOffscreenStopped(msg.tabId, msg.error || "捕获失败");
        return undefined;
      },
    })
    .register("STREAM_EVENT", {
      scope: "offscreen",
      handler: (msg, ctx) => {
        sessionFor(ctx.tabId!).handleStreamEvent(msg.tabId, msg.event);
        return undefined;
      },
    });

  // Restore sessions across MV3 Service Worker suspension
  const restored = (chrome.storage.session?.get?.(null) ?? Promise.resolve({}))
    .then(async (saved: Record<string, unknown>) => {
      const routes: PersistedSessionRoute[] = Object.entries(saved)
        .filter(([key]) => key.startsWith("pansub:session:"))
        .map(([, v]) => v as PersistedSessionRoute);
      if (saved.activePage) routes.push(saved.activePage as PersistedSessionRoute);
      if (saved.activeCapture) routes.push({ ...(saved.activeCapture as PersistedSessionRoute), source: "capture" });
      const live = new Map<number, string>();
      if (routes.some((r) => r?.source === "capture")) {
        const info = await sendOffscreen<{ sessions?: { tabId: number; sessionId: string }[] }>({
          target: "offscreen",
          type: "OFFSCREEN_LIST",
        }).catch(() => null);
        for (const c of info?.sessions || []) live.set(c.tabId, c.sessionId);
      }
      for (const [key, entries] of Object.entries(saved)) {
        if (key.startsWith("pansub:logs:") && Array.isArray(entries)) {
          sessionFor(Number(key.split(":").pop())).restoreLogs(entries as DebugLogEntry[]);
        }
      }
      webpageTranslation.restore(saved[PAGE_GRANTS_STORAGE_KEY]);
      for (const tabId of live.keys()) offscreen.markRestoredOwner(tabId);
      for (const route of routes) {
        if (!route || !Number.isInteger(route.tabId)) continue;
        const { tabId, source } = route;
        try {
          if (source === "capture" && (!route.sessionId || live.get(tabId) !== route.sessionId)) {
            await chrome.storage.session.remove(sessionKey(tabId));
            continue;
          }
          const store = await loadConfigStore();
          const config = toRuntimeCloudConfig({ ...store, ...route.settings, providers: store.providers });
          await confirmTab(tabId);
          if (route.incognito) await confirmTab(tabId, true);
          const s = sessionFor(tabId);
          if (!await s.restore(route, config)) {
            // Stop the live stream without awaiting content's final cache write during cold start.
            await chrome.storage.session.remove(sessionKey(tabId));
            if (route.documentId || source !== "capture") {
              sendTabSafe(tabId, { type: "OVERLAY_STATE", active: false }, route.frameId, route.documentId);
            }
            if (source === "capture") {
              await sendOffscreen({ target: "offscreen", type: "OFFSCREEN_STOP", tabId, sessionId: route.sessionId! }).catch(() => {});
              await offscreen.release(tabId);
            }
            chrome.action.setBadgeText({ tabId, text: "" })?.catch(() => {});
            continue;
          }
          if (source === "capture" && route.documentId) s.checkNavigation();
          if (route === saved.activePage) await s.rememberSession();
        } catch {
          console.warn("无法恢复单个字幕会话", tabId);
        }
      }
      if (saved.activePage) await chrome.storage.session.remove("activePage");
      if (saved.activeCapture) await chrome.storage.session.remove("activeCapture");
    })
    .catch(() => {
      webpageTranslation.restore(undefined);
      console.warn("无法读取字幕会话，仍可启动新会话");
    });

  // A rules request can be waiting behind cold-start restoration before the
  // controller has a chance to issue its own document generation.
  const waitingRules = new Map<number, Set<object>>();
  function handleMessage(
    message: Record<string, unknown> | undefined,
    sender: chrome.runtime.MessageSender,
    respond: (response?: unknown) => void
  ): boolean {
    if (!message || message.target === "offscreen") return false;
    const waitingTab = message.type === "GET_PAGE_TRANSLATION_RULES" ? sender.tab?.id : undefined;
    if (waitingTab != null) {
      const waiting = waitingRules.get(waitingTab) ?? new Set();
      waiting.add(message);
      waitingRules.set(waitingTab, waiting);
    }
    restored
      .then(async () => {
        const id = await resolveOwnerTabId(message as { tabId?: number }, sender);
        if (id != null && !isOffscreenSender(sender)) {
          const known = sender.tab?.id === id ? sender.tab.incognito : undefined;
          if (
            known != null ||
            !privacy.has(id) ||
            ["START_CAPTURE", "START_PAGE_SESSION", "SET_PAGE_TRANSLATE_STYLE", "TOGGLE_PAGE_TRANSLATE"].includes(
              String(message.type)
            )
          ) {
            await confirmTab(id, known);
          }
        }
        if (
          id == null &&
          ["START_CAPTURE", "START_PAGE_SESSION", "STOP_CAPTURE", "STREAM_EVENT"].includes(String(message.type || ""))
        ) {
          respond({ ok: false, error: "未找到目标标签页" });
          return;
        }
        if (waitingTab != null) {
          const waiting = waitingRules.get(waitingTab);
          if (!waiting?.delete(message)) return respond({ ok: false });
          if (!waiting.size) waitingRules.delete(waitingTab);
        }
        const owner = id == null ? undefined : sessions.get(id);
        if (isOffscreenSender(sender) && (!owner?.captureId || message.sessionId !== owner.captureId)) {
          respond();
          return;
        }
        let sent = false;
        const reply = (value?: unknown) => {
          if (!sent) {
            sent = true;
            respond(value);
          }
        };
        if (!router.dispatch(message, sender, id, reply)) reply();
      })
      .catch(() => respond({ ok: false }));
    return true;
  }

  function handleTabRemoved(id: number): void {
    const state = privacyFor(id);
    state.closed = state.private = true;
    waitingRules.delete(id);
    mediaObserver.clearTab(id);
    webpageTranslation.revokeTab(id);
    restored.then(async () => {
      const session = sessions.get(id);
      if (session) await session.dispose();
      sessions.delete(id);
      if (privacy.get(id) === state) privacy.delete(id);
      await chrome.storage.session.remove([logKey(id), "pansub:prefs:" + id, "pansub:webstyle:" + id]);
    });
  }

  function handleTabUpdated(id: number, change: { status?: string; url?: string }): void {
    if (change.status === "loading" || change.url) {
      waitingRules.delete(id);
      mediaObserver.clearTab(id);
      webpageTranslation.revokeTab(id, extractOrigin(change.url));
      restored.then(() => sessions.get(id)?.checkNavigation());
    } else if (change.status === "complete") {
      // During loading the old document can still answer a targeted ping.
      restored.then(() => {
        const session = sessions.get(id);
        if (session?.captureId) session.checkNavigation();
      });
    }
  }

  return {
    get sessionCount() { return sessions.size; },
    restored,
    handleMessage,
    handleTabRemoved,
    handleTabUpdated,
  };
}
