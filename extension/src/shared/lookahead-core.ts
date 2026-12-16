import type { LookaheadAlign } from "./types.ts";

export interface PercentileDist {
  p50: number | null;
  p90: number | null;
  p95: number | null;
}

export interface TelemetryRecord {
  id?: number | string;
  pipelineKey?: string;
  recordedAtMs?: number;
  singleStage?: boolean;
  skipped?: boolean;
  speechStartMs?: number;
  speechEndMs?: number;
  asrDoneMs?: number;
  transFirstDeltaMs?: number;
  transDoneMs?: number;
  utteranceMs?: number;
  asrMs?: number;
  transMs?: number;
  e2eFromStartMs?: number;
  e2eFromEndMs?: number;
  source?: string;
  batchId?: number;
  batchMs?: number;
  batchSize?: number;
}

export interface TelemetrySummaryOptions {
  pipelineKey?: string;
  nowMs?: number;
  maxAgeMs?: number;
  recentWindow?: number;
}

export const DEFAULT_TELEMETRY_FRESH_MS = 30 * 60 * 1000;
export const DEFAULT_TELEMETRY_RECENT_WINDOW = 40;

export function telemetryPipelineKey(cfg?: {
  runMode?: string;
  openaiAsrModel?: string;
  mlxModel?: string;
  translationPreset?: string;
  translationModel?: string;
  translationEnabled?: boolean;
  singleStage?: boolean;
}): string {
  const mode = cfg?.runMode === "local" ? "local" : "cloud";
  const asr = mode === "local" ? `mlx:${String(cfg?.mlxModel || "default")}` : String(cfg?.openaiAsrModel || "gpt-live-transcribe");
  if (cfg?.singleStage || (mode === "cloud" && asr === "gpt-realtime-translate")) {
    return "cloud:gpt-realtime-translate:single";
  }
  const trans =
    cfg?.translationEnabled === false
      ? "none"
      : `${String(cfg?.translationPreset || "openai")}:${String(cfg?.translationModel || "default")}`;
  return `${mode}:${asr}:${trans}`;
}

const MAX_CAPTURE_RECORDS = 300;
const MAX_TIMELINE_RECORDS = 300;
const MIN_PER_PIPELINE_RESERVE = 30;

function trimTelemetryRecords(records: TelemetryRecord[]): TelemetryRecord[] {
  const capture = records.filter((r) => r.batchId == null);
  const timeline = records.filter((r) => r.batchId != null).slice(-MAX_TIMELINE_RECORDS);
  let keptCapture = capture;
  if (capture.length > MAX_CAPTURE_RECORDS) {
    const keyed = capture.filter((r) => r.pipelineKey);
    const keys = new Set(keyed.map((r) => r.pipelineKey!));
    if (keys.size <= 1) {
      keptCapture = capture.slice(-MAX_CAPTURE_RECORDS);
    } else {
      const keep = new Set<TelemetryRecord>();
      for (const k of keys) {
        const bucket = capture.filter((r) => r.pipelineKey === k);
        for (const item of bucket.slice(-MIN_PER_PIPELINE_RESERVE)) keep.add(item);
      }
      for (let i = capture.length - 1; i >= 0 && keep.size < MAX_CAPTURE_RECORDS; i--) {
        keep.add(capture[i]);
      }
      keptCapture = capture.filter((r) => keep.has(r)).slice(-MAX_CAPTURE_RECORDS);
    }
  }
  return [...keptCapture, ...timeline];
}

export interface TelemetrySummary {
  count: number;
  timelineCount: number;
  batchCount: number;
  batchMs: PercentileDist;
  cueMs: PercentileDist;
  e2eFromStartMs: PercentileDist;
  e2eFromEndMs: PercentileDist;
  asrMs: PercentileDist;
  transMs: PercentileDist;
  utteranceMs: PercentileDist;
  recommendedDelayStartSec: number | null;
  recommendedDelayEndSec: number | null;
}

const FIELDS = ["e2eFromStartMs", "e2eFromEndMs", "asrMs", "transMs", "utteranceMs"] as const;

function distribution(values: number[]): PercentileDist {
  values.sort((a, b) => a - b);
  const rank = (p: number): number | null => values[Math.ceil(values.length * p) - 1] ?? null;
  return { p50: rank(0.5), p90: rank(0.9), p95: rank(0.95) };
}

function recommend(ms: number | null, margin: number, min: number, max: number): number | null {
  return ms == null ? null : Math.max(min, Math.min(max, Math.round((ms + margin) / 500) / 2));
}

export class LatencyTelemetry {
  records: TelemetryRecord[];

  constructor(records: TelemetryRecord[] = []) {
    this.records = Array.isArray(records) ? trimTelemetryRecords(records) : [];
  }

  add(event: Record<string, unknown>): boolean {
    const speechStartMs = event.speech_start_ms as number;
    const speechEndMs = event.speech_end_ms as number;
    const asrDoneMs = event.asr_done_ms as number;
    const transFirstDeltaMs = event.trans_first_delta_ms as number;
    const transDoneMs = event.trans_done_ms as number;
    const times = event.single_stage
      ? [speechStartMs, speechEndMs, asrDoneMs, transDoneMs]
      : [speechStartMs, speechEndMs, asrDoneMs, transFirstDeltaMs, transDoneMs];
    if (!Number.isFinite(transFirstDeltaMs) || transFirstDeltaMs < speechStartMs || transFirstDeltaMs > transDoneMs) {
      return false;
    }
    if (!times.every((v, i) => Number.isFinite(v) && (!i || v >= times[i - 1]))) return false;
    const pipelineKey =
      typeof event.pipeline_key === "string"
        ? event.pipeline_key
        : typeof event.pipelineKey === "string"
          ? event.pipelineKey
          : undefined;
    const rawRecorded = (event.recorded_at_ms ?? event.recordedAtMs) as number | undefined;
    const recordedAtMs = Number.isFinite(rawRecorded)
      ? rawRecorded
      : Number.isFinite(transDoneMs)
        ? transDoneMs
        : Date.now();
    this.records.push({
      id: event.id as number | string | undefined,
      ...(pipelineKey ? { pipelineKey } : {}),
      recordedAtMs,
      singleStage: Boolean(event.single_stage),
      skipped: Boolean(event.skipped),
      speechStartMs,
      speechEndMs,
      asrDoneMs,
      transFirstDeltaMs,
      transDoneMs,
      utteranceMs: speechEndMs - speechStartMs,
      asrMs: asrDoneMs - speechEndMs,
      transMs: transDoneMs - asrDoneMs,
      e2eFromStartMs: transDoneMs - speechStartMs,
      e2eFromEndMs: transDoneMs - speechEndMs,
    });
    this.records = trimTelemetryRecords(this.records);
    return true;
  }

  addBatch(input: {
    source: string;
    latencyMs: number;
    items: { id: number | string; transMs: number; asrMs: number }[];
  }): boolean {
    const { source, latencyMs, items } = input;
    if (!Number.isFinite(latencyMs) || !items.length) return false;
    const batchId = Date.now();
    for (const { id, transMs, asrMs } of items) {
      this.records.push({ id, source, batchId, batchMs: latencyMs, batchSize: items.length, transMs, asrMs });
    }
    this.records = trimTelemetryRecords(this.records);
    return true;
  }

  summary(options: TelemetrySummaryOptions = {}): TelemetrySummary {
    const allCapture = this.records.filter((r) => r.batchId == null);
    let capture = options.pipelineKey
      ? allCapture.filter((r) => r.pipelineKey === options.pipelineKey)
      : allCapture;
    if (options.pipelineKey || options.maxAgeMs != null || options.recentWindow != null) {
      const nowMs = options.nowMs ?? Date.now();
      const maxAgeMs = options.maxAgeMs ?? DEFAULT_TELEMETRY_FRESH_MS;
      const recentWindow = options.recentWindow ?? DEFAULT_TELEMETRY_RECENT_WINDOW;
      const fresh = capture.filter((r) => {
        const ts = r.recordedAtMs ?? r.transDoneMs;
        return ts != null && nowMs - ts <= maxAgeMs;
      });
      const pool = fresh.length >= 3 ? fresh : capture;
      capture = pool.slice(-recentWindow);
    }
    const timeline = this.records.filter((r) => r.batchId != null);
    const batches = new Map<number, number>(timeline.map((r) => [r.batchId!, r.batchMs!]));
    const stats = {
      count: capture.length,
      timelineCount: timeline.length,
      batchCount: batches.size,
      batchMs: distribution([...batches.values()]),
      cueMs: distribution(timeline.map((r) => r.transMs as number)),
    } as TelemetrySummary;
    for (const key of FIELDS) {
      stats[key] = distribution(capture.map((r) => r[key] as number));
    }
    stats.recommendedDelayStartSec = recommend(stats.e2eFromStartMs.p90, 600, 2, 60);
    stats.recommendedDelayEndSec = recommend(stats.e2eFromEndMs.p90, 500, 1.5, 60);
    return stats;
  }
}

export function alignedStats(stats: TelemetrySummary, align: LookaheadAlign): PercentileDist & { recommended: number | null } {
  const end = align === "end";
  return {
    ...(end ? stats.e2eFromEndMs : stats.e2eFromStartMs),
    recommended: end ? stats.recommendedDelayEndSec : stats.recommendedDelayStartSec,
  };
}

export async function exportLatency(): Promise<void> {
  const { latencyTelemetry } = (await chrome.runtime.sendMessage({ type: "EXPORT_LATENCY" })) as {
    latencyTelemetry?: TelemetryRecord[];
  };
  const log = new LatencyTelemetry(latencyTelemetry);
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const slug =
    d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + "-" + pad(d.getHours()) + pad(d.getMinutes());
  const json = JSON.stringify({ exportedAt: d, summary: log.summary(), records: log.records }, null, 2);
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  a.download = "precue-latency-" + slug + ".json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

export interface ScheduledSegment {
  id: number | string;
  queuedAt?: number;
  speechStartMs?: number;
  speechEndMs?: number;
  timestampMs?: number;
  [key: string]: unknown;
}

export class SubtitleScheduler {
  private promote: (seg: ScheduledSegment) => void;
  scheduledSegments = new Map<number | string, ScheduledSegment>();
  delayMs = 0;
  align: LookaheadAlign = "start";

  constructor(promote: (seg: ScheduledSegment) => void) {
    this.promote = promote;
  }

  configure(delaySec: number, align: LookaheadAlign): void {
    this.delayMs = delaySec * 1000;
    this.align = align;
    if (!this.delayMs) this.tick(Infinity);
  }

  enqueue(seg: ScheduledSegment, now = Date.now()): void {
    if (!this.delayMs) {
      this.promote(seg);
      return;
    }
    seg.queuedAt = now;
    this.scheduledSegments.set(seg.id, seg);
  }

  tick(playbackWallMs: number, now = Date.now()): void {
    for (const [id, seg] of this.scheduledSegments) {
      const end = seg.speechEndMs ?? seg.timestampMs ?? 0;
      const due = this.align === "end" ? end : (seg.speechStartMs ?? end);
      if (playbackWallMs >= due || now - (seg.queuedAt ?? 0) >= this.delayMs + 4000) {
        this.scheduledSegments.delete(id);
        this.promote(seg);
      }
    }
  }

  clear(): void {
    this.scheduledSegments.clear();
  }
}
