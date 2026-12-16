/**
 * Deep TranslationEngine module.
 * Presents a compact 5-operation interface over two internal provider adapters
 * (OpenAI-compatible LLMs and built-in Google/Microsoft MT), absorbing input
 * sanitization, fast-model fallback, and injectable HTTP transport for testing.
 */
import type { PipelineCue } from "../shared/subtitle-pipeline.ts";
import type { BatchTargetItem, ResegmentSpan, RuntimeCloudConfig } from "../shared/types.ts";
import { resolveHttp, type HttpTransport } from "./http.ts";
import {
  type CachedTranslationHistory,
  type HistoryTurn,
  resolveBatchTranslationConfig,
  segmentOnlyWithCloudAPI,
  translateBatchWithCloudAPI,
  translateResegmentedBatchWithCloudAPI,
  translateWebpageBatchWithCloudAPI,
  translateWithCloudAPI,
  type ResolvedBatchConfig,
  type TranslationTrace,
  type UsageStats,
} from "./translator.ts";

export interface CleanBatchTarget {
  id: number;
  text: string;
  speaker: string;
  asrMs: number;
}

export interface CleanResegmentSpan {
  startSec: number;
  endSec: number;
  text: string;
  speaker: string;
  language?: string;
  asrMs: number;
}

export function sanitizeBatchTargets(rows: unknown, max: number): CleanBatchTarget[] {
  if (!Array.isArray(rows) || rows.length > max) throw new Error("无效翻译批次");
  return rows.map((r: Record<string, unknown>) => {
    if (!Number.isSafeInteger(r?.id) || typeof r?.text !== "string" || r.text.length > 2000) {
      throw new Error("无效翻译条目");
    }
    return {
      id: r.id as number,
      text: r.text,
      speaker: String(r.speaker || "").slice(0, 20),
      asrMs: Number(r.asrMs) || 0,
    };
  });
}

export function sanitizeResegmentSpans(rows: unknown, max: number): CleanResegmentSpan[] {
  if (!Array.isArray(rows) || rows.length > max) throw new Error("无效断句批次");
  return rows.map((r: Record<string, unknown>) => {
    const startSec = r?.startSec as number;
    const endSec = r?.endSec as number;
    if (
      !Number.isFinite(startSec) ||
      !Number.isFinite(endSec) ||
      endSec <= startSec ||
      typeof r?.text !== "string" ||
      r.text.length > 2500
    ) {
      throw new Error("无效字幕片段");
    }
    return {
      startSec,
      endSec,
      text: r.text,
      speaker: String(r.speaker || "").slice(0, 20),
      ...(typeof r.language === "string" && r.language ? { language: r.language.slice(0, 32) } : {}),
      asrMs: Number(r.asrMs) || 0,
    };
  });
}

export class WebpageBatch {
  readonly items: { id: number; text: string }[];
  readonly batchChars: number;
  constructor(rows: unknown, maxItems = 16, maxBatchChars = 12_000) {
    if (!Array.isArray(rows) || !rows.length || rows.length > maxItems) {
      throw new Error("无效翻译批次");
    }
    const clean = rows.map((r: Record<string, unknown>) => {
      const id = Number(r?.id);
      const text = typeof r?.text === "string" ? r.text.trim() : "";
      if (!Number.isInteger(id) || !text || text.length > 4000) throw new Error("无效段落");
      return { id, text };
    });
    const totalChars = clean.reduce((n, x) => n + x.text.length, 0);
    if (totalChars > maxBatchChars) throw new Error("段落批处理超限");
    this.items = clean;
    this.batchChars = totalChars;
  }
}

export function sanitizeWebpageItems(rows: unknown, maxItems = 16, maxBatchChars = 12_000) {
  return new WebpageBatch(rows, maxItems, maxBatchChars).items;
}

export function sanitizePauses(raw: unknown): number[] | undefined {
  return Array.isArray(raw) ? raw.filter((n): n is number => Number.isFinite(n)).slice(0, 120) : undefined;
}

export interface ModelAttempt {
  requestedModel: string;
  effectiveModel: string;
  modelFallback: boolean;
  attemptCount: number;
}

interface BatchOptions {
  config: Partial<RuntimeCloudConfig>;
  fast?: boolean;
  signal?: AbortSignal | null;
  onAttempt?: (attempt: ModelAttempt) => void;
  onFastFallback?: (info: { fastModel: string; fallbackModel: string; error: string }) => void;
}

async function runBatch<T extends { latencyMs: number; trace: TranslationTrace }>(
  params: BatchOptions,
  timeouts: { fast: number; fallback: number },
  call: (config: Partial<RuntimeCloudConfig>, signal: AbortSignal) => Promise<T>
) {
  const started = performance.now();
  const resolved = resolveBatchTranslationConfig(params.config, Boolean(params.fast));
  let effectiveConfig = resolved.config;
  const attempt: ModelAttempt = {
    requestedModel: resolved.model, effectiveModel: resolved.model, modelFallback: false, attemptCount: 0,
  };
  const run = async (timeoutMs: number) => {
    params.signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = params.signal ? AbortSignal.any([params.signal, timeout]) : timeout;
    attempt.attemptCount++;
    params.onAttempt?.({ ...attempt });
    const result = await call(effectiveConfig, signal);
    signal.throwIfAborted();
    return result;
  };
  let result: T;
  try {
    result = await run(resolved.swappedModel ? timeouts.fast : 28000);
  } catch (error) {
    if (!resolved.swappedModel || params.signal?.aborted || (error as Error)?.name === "AbortError") throw error;
    attempt.effectiveModel = resolveBatchTranslationConfig(params.config).model;
    attempt.modelFallback = true;
    params.onFastFallback?.({
      fastModel: resolved.model,
      fallbackModel: attempt.effectiveModel,
      error: error instanceof Error ? error.message : String(error),
    });
    effectiveConfig = { ...params.config, reasoningEffort: "none" };
    result = await run(timeouts.fallback);
  }
  return {
    ...result, resolved, effectiveConfig, attempt,
    latencyMs: Math.max(result.latencyMs, Math.round(performance.now() - started)),
  };
}

export class TranslationEngine {
  private readonly http: HttpTransport;

  constructor(http?: HttpTransport) {
    this.http = resolveHttp(http);
  }

  translateUtterance(params: {
    text: string;
    speaker?: string;
    config: Partial<RuntimeCloudConfig>;
    history?: (HistoryTurn | [string, string])[];
    onDelta?: ((partialZh: string) => void) | null;
    onUsage?: ((stats: UsageStats) => void) | null;
    signal?: AbortSignal | null;
  }) {
    return translateWithCloudAPI({ ...params, http: this.http });
  }

  async translateSubtitleBatch(params: {
    targets: BatchTargetItem[] | unknown;
    preview?: BatchTargetItem[] | unknown;
    config: Partial<RuntimeCloudConfig>;
    history: CachedTranslationHistory;
    fast?: boolean;
    signal?: AbortSignal | null;
    onUsage?: ((stats: UsageStats) => void) | null;
    onAttempt?: (attempt: ModelAttempt) => void;
    onFastFallback?: BatchOptions["onFastFallback"];
  }): Promise<{
    items: { id: number | string; zh: string; latencyMs?: number }[];
    targets: CleanBatchTarget[];
    previewCount: number;
    attempt: ModelAttempt;
    resolved: ResolvedBatchConfig;
    effectiveConfig: Partial<RuntimeCloudConfig>;
    latencyMs: number;
    trace: TranslationTrace;
  }> {
    const targets = sanitizeBatchTargets(params.targets, 8);
    const preview = sanitizeBatchTargets(params.preview || [], 2);
    if (!targets.length) throw new Error("无效翻译批次");
    const result = await runBatch(params, { fast: 28000, fallback: 28000 }, (config, signal) =>
      translateBatchWithCloudAPI({
        config, signal, targets, preview, history: params.history, onUsage: params.onUsage, http: this.http,
      })
    );
    return { ...result, targets, previewCount: preview.length };
  }

  async resegmentSubtitleBatch(params: {
    spans: ResegmentSpan[] | unknown;
    preview?: ResegmentSpan[] | unknown;
    pauses?: number[] | unknown;
    config: Partial<RuntimeCloudConfig>;
    history: CachedTranslationHistory;
    fast?: boolean;
    signal?: AbortSignal | null;
    onUsage?: ((stats: UsageStats) => void) | null;
    onAttempt?: (attempt: ModelAttempt) => void;
    onFastFallback?: BatchOptions["onFastFallback"];
  }): Promise<{
    cues: PipelineCue[];
    spans: CleanResegmentSpan[];
    previewCount: number;
    attempt: ModelAttempt;
    resolved: ResolvedBatchConfig;
    effectiveConfig: Partial<RuntimeCloudConfig>;
    latencyMs: number;
    trace: TranslationTrace;
  }> {
    const spans = sanitizeResegmentSpans(params.spans, 28);
    const preview = sanitizeResegmentSpans(params.preview || [], 8);
    const pauses = sanitizePauses(params.pauses);
    if (
      !spans.length ||
      spans.reduce((n, s) => n + s.text.length, 0) > 2500 ||
      preview.reduce((n, s) => n + s.text.length, 0) > 1600
    ) {
      throw new Error("无效断句批次");
    }

    const result = await runBatch(params, { fast: 12000, fallback: 20000 }, (config, signal) =>
      translateResegmentedBatchWithCloudAPI({
        config, signal, spans, preview, pauses, history: params.history, onUsage: params.onUsage, http: this.http,
      })
    );
    return { ...result, spans, previewCount: preview.length };
  }

  async segmentOnly(params: {
    spans: ResegmentSpan[] | unknown;
    preview?: ResegmentSpan[] | unknown;
    pauses?: number[] | unknown;
    alreadyChinese?: boolean;
    config: Partial<RuntimeCloudConfig>;
    signal?: AbortSignal | null;
  }) {
    const spans = sanitizeResegmentSpans(params.spans, 28);
    const preview = sanitizeResegmentSpans(params.preview || [], 8);
    const pauses = sanitizePauses(params.pauses);
    if (!spans.length || spans.reduce((n, s) => n + s.text.length, 0) > 2500) {
      throw new Error("无效断句批次");
    }
    const signal = params.signal ? AbortSignal.any([params.signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000);
    const result = await segmentOnlyWithCloudAPI({
      spans,
      preview,
      config: params.config,
      pauses,
      alreadyChinese: Boolean(params.alreadyChinese),
      signal,
      http: this.http,
    });
    return { ...result, spans, pauseCount: pauses?.length || 0 };
  }

  async translateWebpageBatch(params: {
    items: { id: number; text: string }[] | unknown;
    config: Partial<RuntimeCloudConfig>;
    signal?: AbortSignal | null;
  }) {
    const batch = params.items instanceof WebpageBatch ? params.items : new WebpageBatch(params.items);
    const clean = batch.items;
    params.signal?.throwIfAborted();
    const signal = params.signal ? AbortSignal.any([params.signal, AbortSignal.timeout(40_000)]) : AbortSignal.timeout(40_000);
    const result = await translateWebpageBatchWithCloudAPI({
      items: clean,
      config: params.config,
      signal,
      http: this.http,
    });
    signal.throwIfAborted();
    return { ...result, itemCount: clean.length, batchChars: batch.batchChars };
  }
}

export const defaultTranslationEngine = new TranslationEngine();
