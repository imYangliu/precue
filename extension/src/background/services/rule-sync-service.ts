/**
 * Fetches & caches remote JSON rule subscriptions (PanSub or KISS Translator format)
 * from the Service Worker with HTTPS-only SSRF validation and bounded payload reads.
 */
import {
  type PageTranslationRule,
  parseRuleSubscriptionPayload,
} from "../../shared/page-policy.ts";
import { isAllowedMediaUrl } from "./direct-media-service.ts";

const STORAGE_KEY = "remoteRulesCache";
const MAX_RULE_BYTES = 2 * 1024 * 1024;
const SYNC_TIMEOUT_MS = 12_000;
const AUTO_REFRESH_MS = 24 * 60 * 60 * 1000;

export interface RemoteRulesCache {
  url: string;
  fetchedAt: number;
  autoStartSites: string[];
  pageRules: PageTranslationRule[];
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const cl = Number(res.headers?.get?.("content-length") || 0);
  if (cl > maxBytes) {
    try { await res.body?.cancel(); } catch {}
    throw new Error("规则文件超出 2MB 安全上限");
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new Error("规则文件超出 2MB 安全上限");
    }
    return text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let total = 0;
  let out = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("规则文件超出 2MB 安全上限");
      }
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
    return out;
  } finally {
    reader.releaseLock();
  }
}

export class RuleSyncService {
  private memory: RemoteRulesCache | null = null;
  private inflight: { url: string; promise: Promise<{ ok: true; cache: RemoteRulesCache }> } | null = null;

  async getCached(): Promise<RemoteRulesCache | null> {
    if (this.memory) return this.memory;
    try {
      const res = await chrome.storage.local.get(STORAGE_KEY);
      const raw = res?.[STORAGE_KEY] as RemoteRulesCache | undefined;
      if (raw && typeof raw === "object") {
        this.memory = {
          url: String(raw.url || ""),
          fetchedAt: Number(raw.fetchedAt) || 0,
          autoStartSites: Array.isArray(raw.autoStartSites) ? raw.autoStartSites : [],
          pageRules: Array.isArray(raw.pageRules) ? raw.pageRules : [],
        };
        return this.memory;
      }
    } catch {}
    return null;
  }

  async sync(url: string): Promise<{ ok: true; cache: RemoteRulesCache }> {
    const cleanUrl = String(url || "").trim();
    if (!cleanUrl) {
      this.memory = null;
      this.inflight = null;
      await chrome.storage.local.remove(STORAGE_KEY).catch(() => {});
      return {
        ok: true,
        cache: { url: "", fetchedAt: Date.now(), autoStartSites: [], pageRules: [] },
      };
    }
    if (!isAllowedMediaUrl(cleanUrl)) {
      throw new Error("仅支持公开 HTTPS 规则订阅地址");
    }
    if (this.inflight && this.inflight.url === cleanUrl) {
      return this.inflight.promise;
    }

    const promise = (async () => {
      const res = await fetch(cleanUrl, {
        method: "GET",
        credentials: "omit",
        redirect: "follow",
        signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
      });
      if (res.url && !isAllowedMediaUrl(res.url)) {
        try { await res.body?.cancel(); } catch {}
        throw new Error("拒绝重定向到非公开地址");
      }
      if (!res.ok) {
        try { await res.body?.cancel(); } catch {}
        throw new Error(`规则拉取失败 (HTTP ${res.status})`);
      }
      const text = await readBoundedText(res, MAX_RULE_BYTES);
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(text);
      } catch {
        throw new Error("规则文件不是合法 JSON");
      }

      const { autoStartSites, pageRules } = parseRuleSubscriptionPayload(parsedJson);
      const cache: RemoteRulesCache = {
        url: cleanUrl,
        fetchedAt: Date.now(),
        autoStartSites,
        pageRules,
      };
      this.memory = cache;
      await chrome.storage.local.set({ [STORAGE_KEY]: cache });
      return { ok: true as const, cache };
    })();

    this.inflight = { url: cleanUrl, promise };
    try {
      return await promise;
    } finally {
      if (this.inflight?.promise === promise) this.inflight = null;
    }
  }

  async maybeRefreshInBackground(configuredUrl: string): Promise<RemoteRulesCache | null> {
    const url = String(configuredUrl || "").trim();
    if (!url) {
      this.memory = null;
      return null;
    }
    const cached = await this.getCached();
    if (!cached || cached.url !== url) {
      void this.sync(url).catch(() => {});
      return null;
    }
    if (Date.now() - cached.fetchedAt > AUTO_REFRESH_MS) {
      void this.sync(url).catch(() => {});
    }
    return cached;
  }
}
