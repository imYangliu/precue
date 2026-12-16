import { cachePageUrl, normalizeCacheVideoId } from "../../adapters/dom.ts";
import type { SubtitleCue, TranslationCacheEntry } from "../../shared/types.ts";

const TRANSLATION_CACHE_KEY = "translationCacheV1";
const MAX_CACHE_ENTRIES = 40;
const MAX_CACHE_BYTES = 3_500_000;
const byteSize = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

export function sanitizeCacheEntry(raw: unknown): TranslationCacheEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const cleanCue = (c: unknown): SubtitleCue | null => {
    if (!c || typeof c !== "object") return null;
    const x = c as Record<string, unknown>;
    const startSec = x.startSec as number;
    const endSec = x.endSec as number;
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) return null;
    const translation = typeof x.translation === "string" ? x.translation.slice(0, 2000) : "";
    const text = typeof x.text === "string" ? x.text.slice(0, 2000) : "";
    if (!translation && !text) return null;
    const row: SubtitleCue = {
      startSec: Number(startSec.toFixed(3)),
      endSec: Number(endSec.toFixed(3)),
      text,
      translation,
    };
    if (typeof x.speaker === "string" && x.speaker) row.speaker = x.speaker.slice(0, 20);
    return row;
  };
  const cleanRanges = (list: unknown, minStartSec: number): [number, number][] => {
    if (!Array.isArray(list)) return [];
    const valid: [number, number][] = [];
    for (const range of list) {
      if (
        !Array.isArray(range) ||
        !Number.isFinite(range[0]) ||
        !Number.isFinite(range[1]) ||
        range[1] <= range[0]
      ) {
        continue;
      }
      const start = Math.max(range[0], minStartSec);
      const end = range[1];
      if (end <= start + 0.05) continue;
      valid.push([Number(start.toFixed(3)), Number(end.toFixed(3))]);
    }
    valid.sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const [a, b] of valid) {
      const prev = merged.at(-1);
      if (prev && a <= prev[1] + 0.05) prev[1] = Math.max(prev[1], b);
      else merged.push([a, b]);
    }
    return merged.slice(-1200);
  };

  const allPolished = Array.isArray(r.polished)
    ? (r.polished.map(cleanCue).filter(Boolean) as SubtitleCue[])
    : [];
  const polishedTruncated = allPolished.length > 2500;
  const polished = polishedTruncated ? allPolished.slice(-2500) : allPolished;
  const minPolishedStart = polishedTruncated && polished.length ? polished[0].startSec : -Infinity;

  const allAsr: SubtitleCue[] = Array.isArray(r.asr)
    ? r.asr
        .filter((c): c is Record<string, unknown> => {
          if (!c || typeof c !== "object") return false;
          const x = c as Record<string, unknown>;
          return (
            Number.isFinite(x.startSec as number) &&
            Number.isFinite(x.endSec as number) &&
            (x.endSec as number) > (x.startSec as number) &&
            typeof x.text === "string"
          );
        })
        .map((c) => ({
          startSec: Number((c.startSec as number).toFixed(3)),
          endSec: Number((c.endSec as number).toFixed(3)),
          text: String(c.text).slice(0, 2000),
          ...(typeof c.language === "string" ? { language: c.language.slice(0, 32) } : {}),
          ...(c.speaker ? { speaker: String(c.speaker).slice(0, 20) } : {}),
          ...(Number.isFinite(c.asrMs as number) ? { asrMs: Math.round(c.asrMs as number) } : {}),
        }))
    : [];
  const asrTruncated = allAsr.length > 2500;
  const asr = asrTruncated ? allAsr.slice(-2500) : allAsr;
  const minAsrStart = asrTruncated && asr.length ? asr[0].startSec : -Infinity;

  // Never keep covered/done intervals for timestamps whose cues were trimmed away
  const covered = cleanRanges(r.covered, minPolishedStart);
  const done = cleanRanges(r.done, minAsrStart);

  if (!polished.length && !covered.length && !asr.length) return null;
  return {
    updatedAt: Date.now(),
    videoId: normalizeCacheVideoId(String(r.videoId || "")).slice(0, 500),
    title: String(r.title || "").slice(0, 240),
    url: cachePageUrl(String(r.url || "")).slice(0, 600),
    source: r.source === "mse" ? "mse" : r.source === "capture" ? "capture" : "native",
    polished,
    covered,
    done,
    asr,
  };
}

// Older caches stored the page URL in both the index and the record.
function cleanKey(key: string): string {
  if (!/^https?:\/\//i.test(key)) return key;
  const split = key.match(/^(.*)(\/(?:mse|native|capture)\/.*)$/);
  return split ? cachePageUrl(split[1]) + split[2] : cachePageUrl(key);
}

export class CacheService {
  private queue: Promise<unknown> = Promise.resolve();
  private memMap: Record<string, TranslationCacheEntry> | null = null;
  private entryBytes = new Map<string, number>();

  private serialize<T>(op: () => Promise<T>): Promise<T> {
    const next = this.queue.catch(() => {}).then(op);
    this.queue = next;
    return next;
  }

  async readMap(): Promise<Record<string, TranslationCacheEntry>> {
    if (this.memMap) return this.memMap;
    const saved = await chrome.storage.local.get(TRANSLATION_CACHE_KEY);
    const map = saved?.[TRANSLATION_CACHE_KEY];
    const clean =
      map && typeof map === "object" && !Array.isArray(map)
        ? ({ ...(map as Record<string, TranslationCacheEntry>) })
        : {};
    let dirty = false;
    for (const [oldKey, row] of Object.entries(clean)) {
      if (!row || typeof row !== "object") continue;
      const key = cleanKey(oldKey);
      const url = cachePageUrl(String(row.url || ""));
      const videoId = normalizeCacheVideoId(String(row.videoId || ""));
      if (key === oldKey && url === row.url && videoId === row.videoId) continue;
      delete clean[oldKey];
      if (!clean[key] || clean[key].updatedAt <= row.updatedAt) {
        clean[key] = { ...row, url, videoId };
      }
      dirty = true;
    }
    if (dirty) await chrome.storage.local.set({ [TRANSLATION_CACHE_KEY]: clean });
    this.memMap = clean;
    this.entryBytes.clear();
    for (const [k, v] of Object.entries(clean)) {
      this.entryBytes.set(k, byteSize({ [k]: v }));
    }
    return this.memMap;
  }

  private totalBytes(): number {
    let sum = 2;
    for (const b of this.entryBytes.values()) sum += b;
    return sum;
  }

  whenIdle(): Promise<void> {
    return this.queue.catch(() => {}).then(() => undefined);
  }

  get(cacheKey: string): Promise<{ ok: true; entry: TranslationCacheEntry | null }> {
    if (typeof cacheKey !== "string" || !cacheKey || cacheKey.length > 700) {
      return Promise.resolve({ ok: true, entry: null });
    }
    return this.queue.catch(() => {}).then(async () => {
      const map = await this.readMap();
      return { ok: true as const, entry: map[cacheKey] || null };
    });
  }

  save(cacheKey: string, rawEntry: unknown): Promise<{ ok: boolean; saved?: boolean; count?: number }> {
    if (typeof cacheKey !== "string" || !cacheKey || cacheKey.length > 700) {
      return Promise.resolve({ ok: false });
    }
    cacheKey = cleanKey(cacheKey);
    const entry = sanitizeCacheEntry(rawEntry);
    if (!entry) return Promise.resolve({ ok: true, saved: false });
    const singleBytes = byteSize({ [cacheKey]: entry });
    if (singleBytes > MAX_CACHE_BYTES) return Promise.resolve({ ok: false });
    return this.serialize(async () => {
      const map = await this.readMap();
      const prevEntry = map[cacheKey];
      const prevBytes = this.entryBytes.get(cacheKey);
      map[cacheKey] = entry;
      this.entryBytes.set(cacheKey, singleBytes);
      const keys = Object.keys(map).sort((a, b) => (map[a]?.updatedAt || 0) - (map[b]?.updatedAt || 0));
      while (keys.length > MAX_CACHE_ENTRIES) {
        const drop = keys.shift()!;
        delete map[drop];
        this.entryBytes.delete(drop);
      }
      while (this.totalBytes() > MAX_CACHE_BYTES && keys.length > 1) {
        const drop = keys.shift()!;
        delete map[drop];
        this.entryBytes.delete(drop);
      }
      if (byteSize(map) > MAX_CACHE_BYTES) {
        while (byteSize(map) > MAX_CACHE_BYTES && keys.length > 1) {
          const drop = keys.shift()!;
          delete map[drop];
          this.entryBytes.delete(drop);
        }
      }
      try {
        await chrome.storage.local.set({ [TRANSLATION_CACHE_KEY]: map });
      } catch {
        // Restore memory state on storage failure
        if (prevEntry !== undefined) {
          map[cacheKey] = prevEntry;
          if (prevBytes !== undefined) this.entryBytes.set(cacheKey, prevBytes);
        } else {
          delete map[cacheKey];
          this.entryBytes.delete(cacheKey);
        }
        return { ok: false, saved: false };
      }
      return { ok: true, saved: true, count: Object.keys(map).length };
    });
  }

  stats(): Promise<{ ok: true; count: number; bytes: number }> {
    return this.queue.catch(() => {}).then(async () => {
      const map = await this.readMap();
      return { ok: true as const, count: Object.keys(map).length, bytes: byteSize(map) };
    });
  }

  clear(cacheKey = ""): Promise<{ ok: true; count: number }> {
    return this.serialize(async () => {
      if (cacheKey) {
        const map = await this.readMap();
        delete map[cacheKey];
        this.entryBytes.delete(cacheKey);
        await chrome.storage.local.set({ [TRANSLATION_CACHE_KEY]: map });
        return { ok: true as const, count: Object.keys(map).length };
      }
      this.memMap = {};
      this.entryBytes.clear();
      await chrome.storage.local.set({ [TRANSLATION_CACHE_KEY]: {} });
      return { ok: true as const, count: 0 };
    });
  }
}
