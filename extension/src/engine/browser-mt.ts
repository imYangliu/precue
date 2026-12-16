import { dialogueBoundary } from "../shared/subtitle-pipeline.ts";
/**
 * Free browser built-in machine translation backends:
 * - Google Translate (Chrome built-in `dict-chrome-ex` multi-q batch endpoint with fallback)
 * - Microsoft Edge Translator (Edge built-in `edge.microsoft.com/translate/translatetext`)
 *
 * Zero API keys required. Supports both single-utterance and high-throughput
 * batch translation (subtitle timelines & bilingual webpage translation).
 */
import { MODEL_PRESETS } from "../shared/config-store.ts";
import type { PipelineCue } from "../shared/subtitle-pipeline.ts";
import { readHttpErrorDetail, resolveHttp, type HttpTransport } from "./http.ts";

export type BrowserMtPreset = "google" | "microsoft";

export function isBrowserMtPreset(preset?: string): preset is BrowserMtPreset {
  return preset === "google" || preset === "microsoft";
}

export interface BrowserMtOptions {
  sourceLanguage?: string;
  baseUrl?: string;
  signal?: AbortSignal | null;
  http?: HttpTransport;
}

const GOOGLE_BATCH_MAX_ITEMS = 14;
const GOOGLE_BATCH_MAX_CHARS = 3200;
const GOOGLE_FALLBACK_CONCURRENCY = 4;
const GOOGLE_CLIENTS5_BATCH_URL = "https://clients5.google.com/translate_a/t";

const MICROSOFT_BATCH_MAX_ITEMS = 25;
const MICROSOFT_BATCH_MAX_CHARS = 8000;

function normalizeSourceLang(lang?: string): string {
  const s = String(lang || "auto").trim().toLowerCase().replace(/_/g, "-");
  // Target is always Simplified Chinese; passing sl=zh / from=zh causes Google & Microsoft
  // to treat English/Japanese text as Chinese and return it untranslated!
  if (!s || s === "auto" || s === "unknown" || s === "und" || s === "zh" || s.startsWith("zh-") || s === "cmn") {
    return "auto";
  }
  return s;
}

async function readErrorSnippet(resp: Response): Promise<string> {
  return readHttpErrorDetail(resp, 120);
}

function parseGoogleSingleResponse(data: unknown): string {
  if (!Array.isArray(data) || !Array.isArray(data[0])) return "";
  let out = "";
  for (const seg of data[0]) {
    if (Array.isArray(seg) && typeof seg[0] === "string") {
      out += seg[0];
    }
  }
  return out.trim();
}

/**
 * Parses Google `translate_a/t?client=dict-chrome-ex` multi-q responses:
 * - `sl=auto`: `[["译文1","en"], ["译文2","ja"]]`
 * - `sl=en`:   `["译文1", "译文2"]`
 * Also gracefully parses `translate_a/single` responses if returned by a proxy/mock.
 */
function parseGoogleMultiResponse(data: unknown, expectedLen: number): string[] | null {
  if (!Array.isArray(data)) return null;
  // Detect `translate_a/single` nested structure: `[[["translated", "src", ...], ...], ...]`
  if (Array.isArray(data[0]) && Array.isArray(data[0][0])) {
    const joined = parseGoogleSingleResponse(data);
    if (expectedLen === 1) return [joined];
    const parts = joined.split(/\n{2,}/).map((p) => p.trim());
    return parts.length === expectedLen && parts.every(Boolean) ? parts : null;
  }
  if (data.length !== expectedLen) return null;
  const results: string[] = [];
  for (const item of data) {
    if (typeof item === "string") {
      results.push(item.trim());
    } else if (Array.isArray(item) && typeof item[0] === "string") {
      results.push(item[0].trim());
    } else {
      return null;
    }
  }
  return results;
}

async function googleBatchTRequest(
  texts: string[],
  sl: string,
  endpoint: string,
  signal?: AbortSignal | null,
  http?: HttpTransport
): Promise<string[]> {
  const url = `${endpoint}?client=dict-chrome-ex&sl=${encodeURIComponent(sl)}&tl=zh-CN`;
  const params = new URLSearchParams();
  for (const t of texts) params.append("q", t);
  const resp = await resolveHttp(http)(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
    body: params.toString(),
    signal: signal ?? undefined,
  });
  if (!resp.ok) {
    const detail = await readErrorSnippet(resp);
    throw new Error(`Google 翻译请求失败 (HTTP ${resp.status}${detail ? `: ${detail}` : ""})`);
  }
  const data = (await resp.json()) as unknown;
  const parsed = parseGoogleMultiResponse(data, texts.length);
  if (!parsed) {
    throw new Error("Google 批量翻译返回格式异常");
  }
  return parsed;
}

async function googleSingleRequest(
  text: string,
  sl: string,
  baseUrl: string,
  client: "dict-chrome-ex" | "gtx",
  signal?: AbortSignal | null,
  http?: HttpTransport
): Promise<string> {
  const endpoint = (baseUrl || MODEL_PRESETS.google.baseUrl).replace(/\?.*$/, "");
  const url = `${endpoint}?client=${client}&sl=${encodeURIComponent(sl)}&tl=zh-CN&dt=t`;
  const resp = await resolveHttp(http)(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
    body: new URLSearchParams({ q: text }).toString(),
    signal: signal ?? undefined,
  });
  if (!resp.ok) {
    const detail = await readErrorSnippet(resp);
    throw new Error(`Google 翻译请求失败 (HTTP ${resp.status}${detail ? `: ${detail}` : ""})`);
  }
  const data = (await resp.json()) as unknown;
  if (Array.isArray(data) && !Array.isArray(data[0]) && typeof data[0] === "string") {
    return data[0].trim();
  }
  return parseGoogleSingleResponse(data);
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Batch-translate texts using Google Translate's built-in Chrome extension endpoint
 * (`translate_a/t?client=dict-chrome-ex`, native multi-`q` batch with zero delimiter
 * corruption), automatically falling back to `clients5.google.com/translate_a/t`
 * and `translate_a/single?client=dict-chrome-ex` if an endpoint is rate-limited.
 */
export async function translateWithGoogle(texts: string[], opts: BrowserMtOptions = {}): Promise<string[]> {
  if (!texts.length) return [];
  const sl = normalizeSourceLang(opts.sourceLanguage);
  const rawBase = (opts.baseUrl || MODEL_PRESETS.google.baseUrl).trim().replace(/\?.*$/, "");
  const isDefaultGoogle =
    rawBase.includes("translate.googleapis.com") || rawBase.includes("clients5.google.com");
  const primaryBatchEndpoint = rawBase.endsWith("/translate_a/t")
    ? rawBase
    : rawBase.endsWith("/translate_a/single")
      ? rawBase.replace(/\/translate_a\/single$/, "/translate_a/t")
      : rawBase;

  const out = new Array<string>(texts.length).fill("");
  const nonEmpty: { index: number; text: string }[] = [];
  for (let i = 0; i < texts.length; i++) {
    const t = String(texts[i] || "").trim();
    if (t) nonEmpty.push({ index: i, text: t });
  }
  if (!nonEmpty.length) return out;

  const chunks: { index: number; text: string }[][] = [];
  let cur: { index: number; text: string }[] = [];
  let curChars = 0;
  for (const item of nonEmpty) {
    if (cur.length && (cur.length >= GOOGLE_BATCH_MAX_ITEMS || curChars + item.text.length > GOOGLE_BATCH_MAX_CHARS)) {
      chunks.push(cur);
      cur = [];
      curChars = 0;
    }
    cur.push(item);
    curChars += item.text.length;
  }
  if (cur.length) chunks.push(cur);

  for (const chunk of chunks) {
    opts.signal?.throwIfAborted();
    const chunkTexts = chunk.map((c) => c.text);

    // 1. Primary native multi-q batch via `dict-chrome-ex` (immune to `client=gtx` 429 & newline merging)
    const batchEndpoints = isDefaultGoogle
      ? [...new Set([primaryBatchEndpoint, GOOGLE_CLIENTS5_BATCH_URL])]
      : rawBase.endsWith("/translate_a/t")
        ? [rawBase]
        : [];

    let translated: string[] | null = null;
    let lastErr: unknown = null;
    for (const ep of batchEndpoints) {
      try {
        translated = await googleBatchTRequest(chunkTexts, sl, ep, opts.signal, opts.http);
        break;
      } catch (err) {
        if ((err as Error)?.name === "AbortError" || opts.signal?.aborted) throw err;
        lastErr = err;
      }
    }

    // 2. Fallback to `translate_a/single` (`dict-chrome-ex` first, avoiding rate-limited `gtx`)
    if (!translated) {
      try {
        if (chunk.length === 1) {
          translated = [await googleSingleRequest(chunk[0].text, sl, rawBase, "dict-chrome-ex", opts.signal, opts.http)];
        } else {
          const canPack = chunk.every((c) => !/\n\s*\n/.test(c.text));
          if (canPack) {
            const joined = await googleSingleRequest(chunkTexts.join("\n\n"), sl, rawBase, "dict-chrome-ex", opts.signal, opts.http);
            const parts = joined.split(/\n{2,}/).map((p) => p.trim());
            if (parts.length === chunk.length && parts.every(Boolean)) {
              translated = parts;
            }
          }
          if (!translated) {
            translated = await mapWithConcurrency(chunk, GOOGLE_FALLBACK_CONCURRENCY, (item) =>
              googleSingleRequest(item.text, sl, rawBase, "dict-chrome-ex", opts.signal, opts.http)
            );
          }
        }
      } catch (err) {
        if ((err as Error)?.name === "AbortError" || opts.signal?.aborted) throw err;
        throw lastErr || err;
      }
    }

    for (let i = 0; i < chunk.length; i++) {
      out[chunk[i].index] = translated[i] || "";
    }
  }
  return out;
}

/**
 * Batch-translate texts using Microsoft Edge's built-in `translatetext` endpoint.
 * Natively accepts JSON string arrays with zero authentication required.
 */
export async function translateWithMicrosoftEdge(texts: string[], opts: BrowserMtOptions = {}): Promise<string[]> {
  if (!texts.length) return [];
  const src = normalizeSourceLang(opts.sourceLanguage);
  const endpoint = (opts.baseUrl || MODEL_PRESETS.microsoft.baseUrl).replace(/\?.*$/, "");
  const params = new URLSearchParams({ to: "zh-Hans", isEnterpriseClient: "false" });
  if (src !== "auto") params.set("from", src);
  const url = `${endpoint}?${params.toString()}`;

  const out = new Array<string>(texts.length).fill("");
  const nonEmpty: { index: number; text: string }[] = [];
  for (let i = 0; i < texts.length; i++) {
    const t = String(texts[i] || "").trim();
    if (t) nonEmpty.push({ index: i, text: t });
  }
  if (!nonEmpty.length) return out;

  const chunks: { index: number; text: string }[][] = [];
  let cur: { index: number; text: string }[] = [];
  let curChars = 0;
  for (const item of nonEmpty) {
    if (cur.length && (cur.length >= MICROSOFT_BATCH_MAX_ITEMS || curChars + item.text.length > MICROSOFT_BATCH_MAX_CHARS)) {
      chunks.push(cur);
      cur = [];
      curChars = 0;
    }
    cur.push(item);
    curChars += item.text.length;
  }
  if (cur.length) chunks.push(cur);

  for (const chunk of chunks) {
    opts.signal?.throwIfAborted();
    const resp = await resolveHttp(opts.http)(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(chunk.map((c) => c.text)),
      signal: opts.signal ?? undefined,
    });
    if (!resp.ok) {
      const detail = await readErrorSnippet(resp);
      throw new Error(`微软 Edge 翻译请求失败 (HTTP ${resp.status}${detail ? `: ${detail}` : ""})`);
    }
    const data = (await resp.json()) as Array<{ translations?: Array<{ text?: string }> }>;
    if (!Array.isArray(data) || data.length !== chunk.length) {
      throw new Error(`微软 Edge 翻译返回条数不匹配 (期望 ${chunk.length}, 实际 ${Array.isArray(data) ? data.length : 0})`);
    }
    for (let i = 0; i < chunk.length; i++) {
      out[chunk[i].index] = String(data[i]?.translations?.[0]?.text || "").trim();
    }
  }
  return out;
}

export async function translateBatchWithBrowserMt(
  preset: BrowserMtPreset,
  texts: string[],
  opts: BrowserMtOptions = {}
): Promise<string[]> {
  return preset === "google"
    ? translateWithGoogle(texts, opts)
    : translateWithMicrosoftEdge(texts, opts);
}

const SENTENCE_END_RE = /[.?!。？！…」』"'】)\]]\s*$/;

/**
 * Deterministic sentence-level merging of short raw subtitle spans before sending
 * to neural MT (Google / Microsoft), so split YouTube/ASR fragments translate as
 * coherent sentences while preserving exact `[startSec, endSec]` boundaries.
 */
export function mergeSubtitleSpansForMt(spans: PipelineCue[]): PipelineCue[] {
  const merged: PipelineCue[] = [];
  for (const raw of spans) {
    const text = String(raw.text || "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const prev = merged.at(-1);
    const sameSpeaker = (prev?.speaker || "") === (raw.speaker || "");
    const gap = prev ? raw.startSec - prev.endSec : Infinity;
    const nextDur = prev ? raw.endSec - prev.startSec : 0;
    const nextLen = prev ? prev.text.length + 1 + text.length : 0;
    if (
      prev &&
      sameSpeaker && !dialogueBoundary(prev,raw) &&
      gap >= -0.25 &&
      gap <= 0.85 &&
      !SENTENCE_END_RE.test(prev.text) &&
      nextDur <= 6.5 &&
      nextLen <= 140
    ) {
      prev.endSec = Math.max(prev.endSec, raw.endSec);
      const needsSpace = !/[\u3040-\u30ff\u3400-\u9fff]$/.test(prev.text) && !/^[\u3040-\u30ff\u3400-\u9fff]/.test(text);
      prev.text = `${prev.text}${needsSpace ? " " : ""}${text}`;
    } else {
      merged.push({
        startSec: raw.startSec,
        endSec: raw.endSec,
        text,
        speaker: raw.speaker || "",
        language: raw.language,
        asrMs: raw.asrMs,
        alreadyChinese: false,
        needsTranslation: false,
      });
    }
  }
  return merged;
}
