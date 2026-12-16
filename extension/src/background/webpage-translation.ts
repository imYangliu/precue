/**
 * WebpageTranslationController module.
 * Owns per-document webpage translation grants, session-storage persistence,
 * navigation revocation, rate limiting, rule lookup, and batch dispatch.
 */
import { defaultTranslationEngine, WebpageBatch, type TranslationEngine } from "../engine/index.ts";
import { webpageProviderId, loadConfigStore, toRuntimeCloudConfig } from "../shared/config-store.ts";
import {
  evaluateWebpageTranslation,
  WEBPAGE_TRANS_STYLES,
  type PageTranslationState,
  type WebpageTransStyle,
} from "../shared/page-policy.ts";
import { sendTab } from "../shared/protocol.ts";
import type { RuleSyncService } from "./services/rule-sync-service.ts";
import type { TraceService } from "./services/trace-service.ts";
import { ensureOverlayInjected } from "./utils.ts";

export const PAGE_GRANTS_STORAGE_KEY = "pansub:webgrants";
export const WEBPAGE_STYLE_STORAGE_KEY = "webTransStyle";
const PAGE_TRANSLATE_MAX_CHARS_PER_MIN = 180_000;
const PAGE_TRANSLATE_MAX_CALLS_PER_MIN = 120;

export function normalizeWebpageStyle(raw: unknown): WebpageTransStyle {
  return typeof raw === "string" && WEBPAGE_TRANS_STYLES.includes(raw as WebpageTransStyle)
    ? (raw as WebpageTransStyle)
    : "elegant";
}

interface PageGrant {
  provider: string;
  abort: AbortController;
  windowStart: number;
  chars: number;
  calls: number;
  origin: string;
}

export function extractOrigin(url?: string): string {
  if (!url) return "";
  try {
    const origin = new URL(url).origin;
    return origin === "null" ? "" : origin;
  } catch {
    return "";
  }
}

export function pageGrantKey(sender: chrome.runtime.MessageSender): string | null {
  if (!Number.isInteger(sender.tab?.id)) return null;
  const frameId = sender.frameId ?? 0;
  const docId = sender.documentId || "";
  return `${sender.tab!.id}:${frameId}:${docId}`;
}

export interface WebpageTranslationDeps {
  restricted?: (id?: number) => boolean;
  ruleSync: RuleSyncService;
  traces: TraceService;
  translationEngine?: TranslationEngine;
  log: (tabId: number | undefined, level: "info" | "warn" | "error", msg: string) => void;
}

export class WebpageTranslationController {
  private grants = new Map<string, PageGrant>();
  private pending = new Map<string, symbol>();
  private beforeRestore: Array<() => void> | null = [];
  private writes = Promise.resolve();
  private readonly deps: WebpageTranslationDeps;
  private readonly engine: TranslationEngine;

  constructor(deps: WebpageTranslationDeps) {
    this.deps = deps;
    this.engine = deps.translationEngine || defaultTranslationEngine;
  }

  private grantFor(sender: chrome.runtime.MessageSender): PageGrant | undefined {
    const key = pageGrantKey(sender);
    const grant = key ? this.grants.get(key) : undefined;
    if (
      !grant ||
      (!sender.documentId && (!grant.origin || grant.origin !== extractOrigin(sender.origin ?? sender.url)))
    )
      return;
    return grant;
  }

  hasGrant(sender: chrome.runtime.MessageSender): boolean {
    return Boolean(this.grantFor(sender));
  }

  private grant(key: string, origin: string, provider: string): void {
    this.grants.get(key)?.abort.abort();
    this.grants.set(key, {
      provider,
      abort: new AbortController(),
      windowStart: Date.now(),
      chars: 0,
      calls: 0,
      origin,
    });
  }

  restore(rawEntries: unknown): void {
    const replay = this.beforeRestore;
    if (!replay) return;
    this.beforeRestore = null;
    if (Array.isArray(rawEntries)) {
      for (const raw of rawEntries) {
        const key = typeof raw === "string" ? raw : raw?.key;
        if (typeof key === "string" && key && !this.grants.has(key)) {
          this.grant(key, typeof raw?.origin === "string" ? raw.origin : "", raw?.provider || "");
        }
      }
    }
    for (const revoke of replay) revoke();
    if (replay.length) this.persist();
  }

  private persist(): void {
    const entries = [...this.grants].map(([key, g]) => ({ key, origin: g.origin, provider: g.provider }));
    this.writes = this.writes
      .then(() => chrome.storage.session?.set?.({ [PAGE_GRANTS_STORAGE_KEY]: entries }))
      .catch(() => {});
  }

  private revoke(key: string): void {
    this.pending.delete(key);
    this.grants.get(key)?.abort.abort();
    this.grants.delete(key);
  }

  revokeTab(tabId: number, keepSameOrigin?: string): void {
    this.beforeRestore?.push(() => this.revokeTab(tabId, keepSameOrigin));
    const prefix = tabId + ":";
    for (const key of this.pending.keys()) if (key.startsWith(prefix)) this.pending.delete(key);
    let removed = false;
    for (const [key, grant] of this.grants) {
      if (!key.startsWith(prefix)) continue;
      if (keepSameOrigin && !key.endsWith(":") && grant.origin === keepSameOrigin) continue;
      this.revoke(key);
      removed = true;
    }
    if (removed) this.persist();
  }

  async getRules(
    msg: { providerId?: string; url?: string; userInitiated?: boolean },
    sender: chrome.runtime.MessageSender,
    tabId: number | undefined
  ) {
    const key = msg.userInitiated ? pageGrantKey(sender) : null;
    const generation = Symbol();
    if (key) this.pending.set(key, generation);
    try {
      return await this.readRules(msg, sender, tabId, key, generation);
    } finally {
      if (key && this.pending.get(key) === generation) this.pending.delete(key);
    }
  }

  private async readRules(
    msg: { providerId?: string; url?: string },
    sender: chrome.runtime.MessageSender,
    tabId: number | undefined,
    key: string | null,
    generation: symbol
  ) {
    const store = await loadConfigStore();
    const cfg = toRuntimeCloudConfig(store);
    const cached = await this.deps.ruleSync.maybeRefreshInBackground(store.ruleSubscriptionUrl);
    const decision = evaluateWebpageTranslation({
      url: String(msg.url || ""),
      store,
      remoteRules: cached?.pageRules || [],
    });
    const { hasCredentials: hasCreds, rule, engineKey } = decision;
    const provider = await webpageProviderId(cfg);
    if (key && this.pending.get(key) !== generation) throw new Error("网页翻译已关闭");
    if (hasCreds && key) {
      const origin = extractOrigin(sender.origin ?? sender.url);
      if (!sender.documentId && !origin) throw new Error("无法确认网页来源");
      if (msg.providerId && msg.providerId !== provider) throw new Error("网页翻译服务已变更，请重新确认");
      this.grant(key, origin, provider);
      this.persist();
    }
    const ruleDesc = rule ? `命中规则 ${rule.pattern}` : "通用正文规则";
    this.deps.log(
      tabId,
      hasCreds ? "info" : "warn",
      hasCreds
        ? `初始化网页翻译: 引擎=${cfg.translationPreset}/${cfg.translationModel}, ${ruleDesc}`
        : `网页翻译未就绪: 缺少 ${cfg.translationPreset} API Key`
    );
    return {
      ok: true as const,
      rule: rule as unknown as Record<string, unknown> | null,
      hasCreds,
      style: await this.loadStyle(tabId),
      engineKey: ["microsoft", "google"].includes(cfg.translationPreset) ? engineKey : provider,
    };
  }

  stop(sender: chrome.runtime.MessageSender, tabId: number | undefined) {
    const key = pageGrantKey(sender);
    if (key) {
      this.beforeRestore?.push(() => this.revoke(key));
      const existed = this.grants.has(key);
      this.revoke(key);
      if (existed) this.persist();
    }
    this.deps.log(tabId, "info", "网页双语翻译已关闭，已还原原文");
    return { ok: true as const };
  }

  async translateBatch(
    msg: { items: { id: number; text: string }[] },
    sender: chrome.runtime.MessageSender,
    tabId: number | undefined
  ) {
    const grant = this.grantFor(sender);
    if (!grant) {
      this.deps.log(tabId, "warn", "拒绝未授权的网页翻译批次请求（请重新点击翻译或按 Alt+T）");
      throw new Error("未授权的网页翻译请求，请通过弹窗或快捷键开启");
    }
    const batch = new WebpageBatch(msg.items);
    const { items: clean, batchChars } = batch;
    const { signal } = grant.abort;
    const now = Date.now();
    if (now - grant.windowStart > 60_000) {
      grant.windowStart = now;
      grant.chars = 0;
      grant.calls = 0;
    }
    if (
      grant.calls >= PAGE_TRANSLATE_MAX_CALLS_PER_MIN ||
      grant.chars + batchChars > PAGE_TRANSLATE_MAX_CHARS_PER_MIN
    ) {
      this.deps.log(tabId, "warn", `网页翻译触发频率保护 (${grant.calls} 次 / ${grant.chars} 字/分钟)`);
      throw new Error("网页翻译请求过于频繁，请稍后再试");
    }
    grant.calls++;
    grant.chars += batchChars;
    const cfg = toRuntimeCloudConfig(await loadConfigStore());
    if (grant.provider !== (await webpageProviderId(cfg))) {
      if (this.grantFor(sender) === grant) this.stop(sender, tabId);
      throw new Error("网页翻译服务已变更，请重新开启");
    }
    const startedAt = Date.now();
    this.deps.log(
      tabId,
      "info",
      `网页批量翻译: ${clean.length} 段 (${batchChars} 字) → ${cfg.translationPreset}/${cfg.translationModel}`
    );
    try {
      signal.throwIfAborted();
      const res = await this.engine.translateWebpageBatch({ items: batch, config: cfg, signal });
      signal.throwIfAborted();
      const hitTag = res.trace?.usage ? `, 缓存命中 ${res.trace.usage.hitRate}%` : "";
      this.deps.log(
        tabId,
        res.items.length < clean.length ? "warn" : "info",
        `网页翻译完成: ${res.items.length}/${clean.length} 段, 耗时 ${res.latencyMs}ms${hitTag} (${res.trace.model})`
      );
      if (!signal.aborted && !sender.tab?.incognito && !this.deps.restricted?.(tabId)) {
        void this.deps.traces.record({
          kind: "web_translate",
          status: "ok",
          durationMs: res.latencyMs,
          ...res.trace,
          meta: { itemCount: clean.length, outputCount: res.items.length, preset: cfg.translationPreset },
        });
      }
      return { ok: true as const, items: res.items };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.deps.log(tabId, "error", `网页翻译失败 (${cfg.translationPreset}/${cfg.translationModel}): ${errMsg}`);
      if (!signal.aborted && !sender.tab?.incognito && !this.deps.restricted?.(tabId)) {
        void this.deps.traces.record({
          kind: "web_translate",
          status: "error",
          model: cfg.translationModel,
          durationMs: Date.now() - startedAt,
          meta: { itemCount: clean.length, preset: cfg.translationPreset },
          error: errMsg,
        });
      }
      throw err;
    }
  }

  async loadStyle(tabId?: number): Promise<WebpageTransStyle> {
    try {
      if (this.deps.restricted?.(tabId)) {
        const key = "pansub:webstyle:" + tabId;
        const value = (await chrome.storage.session.get(key))[key];
        if (value) return normalizeWebpageStyle(value);
      }
      const saved = await chrome.storage.local.get(WEBPAGE_STYLE_STORAGE_KEY);
      return normalizeWebpageStyle(saved?.[WEBPAGE_STYLE_STORAGE_KEY]);
    } catch {
      return "elegant";
    }
  }

  async setStyle(tabId: number | undefined, rawStyle: unknown, notifyTab = true) {
    const style = normalizeWebpageStyle(rawStyle);
    if (this.deps.restricted?.(tabId)) await chrome.storage.session.set({ ["pansub:webstyle:" + tabId]: style });
    else await chrome.storage.local.set({ [WEBPAGE_STYLE_STORAGE_KEY]: style });
    let state: PageTranslationState | undefined;
    if (notifyTab && tabId != null) {
      try {
        state = await sendTab<PageTranslationState>(tabId, { type: "SET_PAGE_TRANSLATE_STYLE", style }, 0);
      } catch {}
    }
    return { ok: true as const, style, ...(state ? { state: { ...state, style } } : {}) };
  }

  async toggle(tabId: number | undefined, force?: boolean, providerId?: string) {
    if (tabId == null) throw new Error("未找到活动标签页");
    const tab = await chrome.tabs.get(tabId);
    if (!tab?.url || !/^https?:\/\//.test(tab.url)) {
      throw new Error("无法在浏览器内置页面运行网页翻译");
    }
    const injected = await ensureOverlayInjected(tabId, 0);
    if (!injected) {
      this.deps.log(tabId, "error", `无法向页面注入网页翻译脚本: ${tab.url}`);
      throw new Error("无法注入翻译脚本");
    }
    const style = await this.loadStyle(tabId);
    const state = await sendTab<PageTranslationState>(
      tabId,
      { type: "TOGGLE_PAGE_TRANSLATE", style, providerId, ...(force ? { force: true } : {}) },
      0
    );
    this.deps.log(
      tabId,
      state?.error ? "error" : "info",
      state?.error
        ? `切换网页翻译失败: ${state.error}`
        : state?.active
          ? `开启网页双语翻译 (待译 ${state.totalCount} 段 · 已缓存 ${state.translatedCount} 段)`
          : state?.hint || "已关闭网页双语翻译"
    );
    return {
      ok: true as const,
      state: state ? { ...state, style: normalizeWebpageStyle(state.style || style) } : state,
    };
  }

  async getState(tabId: number | undefined) {
    const savedStyle = await this.loadStyle(tabId);
    const empty: PageTranslationState = {
      active: false,
      translating: false,
      translatedCount: 0,
      totalCount: 0,
      language: "unknown",
      hint: "",
      error: "",
      style: savedStyle,
    };
    if (tabId == null) return { ok: true as const, state: empty };
    try {
      const state = await sendTab<PageTranslationState>(tabId, { type: "GET_PAGE_TRANSLATE_STATE" }, 0);
      if (!state) return { ok: true as const, state: empty };
      const style = state.active && state.style ? normalizeWebpageStyle(state.style) : savedStyle;
      return { ok: true as const, state: { ...state, style } };
    } catch {
      return { ok: true as const, state: empty };
    }
  }
}
