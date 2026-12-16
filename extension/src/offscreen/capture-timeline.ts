import type { BatchPayload } from "../shared/protocol.ts";
import * as P from "../shared/subtitle-pipeline.ts";
import type { RuntimeCloudConfig } from "../shared/types.ts";

const RATE = 16000;

function ewmaSec(prev: number, next: number): number {
  if (!(next > 0)) return prev;
  if (!(prev > 0)) return next;
  const alpha = next > prev ? 0.65 : 0.3;
  return prev * (1 - alpha) + next * alpha;
}

function encodePcm(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(out);
}

interface CaptureJob {
  start: number;
  end: number;
  offset: number;
  pcm: Int16Array | null;
  started?: boolean;
  done?: boolean;
  rows?: (P.PipelineCue & { offset: number })[];
}

interface TargetRow extends P.PipelineCue {
  offset: number;
  group: number;
}

export class CaptureTimeline {
  private config: Partial<RuntimeCloudConfig>;
  private send: (msg: BatchPayload) => Promise<Record<string, unknown>>;
  private error: (msg: string) => void;
  private delay: number;
  private buffer = new Int16Array(RATE * 10);
  private used = 0;
  private recorded = 0;
  private active = 0;
  private group = 0;
  private start = 0;
  private next: number | null = null;
  private asrSec = 0;
  private jobSerial = 0;
  private asrSuspended = false;
  private emptyFailures = 0;
  private cooldownUntil = 0;
  private translationSec = 0;
  private jobs: CaptureJob[] = [];
  private raw: TargetRow[] = [];
  private burst = true;
  private closed = false;
  private busy = false;
  private paused = false;

  constructor(
    config: Partial<RuntimeCloudConfig>,
    send: (msg: BatchPayload) => Promise<Record<string, unknown>>,
    error: (msg: string) => void
  ) {
    this.config = config;
    this.send = send;
    this.error = error;
    this.delay = config.lookaheadDelaySec || 15;
  }

  setEffectiveDelay(seconds: number) {
    if (!(seconds > 0) || seconds === this.delay) return;
    this.delay = seconds;
    void this.translate();
  }

  budget(): P.BatchBudget {
    return P.batchBudget(this.delay, {
      burst: this.burst,
      asrSec: this.asrSec,
      translationSec: this.translationSec,
    });
  }

  feed(pcm: Int16Array, startSec: number): void {
    if (this.closed || this.paused || this.asrSuspended || !Number.isFinite(startSec)) return;
    if (this.next != null && Math.abs(this.next - startSec) > 0.05) this.cut();
    if (!this.used) this.start = startSec;
    this.buffer.set(pcm, this.used);
    this.used += pcm.length;
    this.next = this.start + this.used / RATE;
    const { targetBatchDur: target, previewSec } = this.budget();
    let windowSec = this.burst ? 3 : Math.max(3, target / Math.max(2, Math.ceil(target / 8)));
    if (this.raw.length && previewSec > 0) {
      const remaining = this.raw[0].startSec + target + previewSec - this.start;
      if (remaining > 0) windowSec = Math.min(windowSec, Math.max(2, remaining));
    }
    if (this.used >= Math.round(windowSec * RATE)) this.cut();
    void this.translate();
  }

  cut(): void {
    if (!this.used) return;
    const start = this.start;
    const offset = start - this.recorded / RATE;
    const pcm = this.buffer.subarray(0, this.used);
    this.recorded += this.used;
    this.used = 0;
    const speech = P.segmentFuturePCM(pcm, 0, RATE, 10);
    if (!speech.length || this.asrSuspended || Date.now() < this.cooldownUntil) return;
    const from = speech[0].startSec;
    const to = speech[speech.length - 1].endSec;
    if (this.jobs.length >= 12) {
      this.error("转写速度持续低于播放速度，已跳过积压音频");
      return;
    }
    this.jobs.push({
      start: start + from,
      end: start + to,
      offset,
      pcm: pcm.slice(Math.round(from * RATE), Math.round(to * RATE)),
    });
    this.pump();
  }

  private pump(): void {
    for (const job of this.jobs) {
      if (this.closed || this.active >= 2 || this.asrSuspended || Date.now() < this.cooldownUntil) return;
      if (job.started) continue;
      job.started = true;
      this.active++;
      void this.transcribe(job);
    }
  }

  private async transcribe(job: CaptureJob): Promise<void> {
    try {
      const result = (await this.send({
        type: "TRANSCRIBE_PCM_CHUNK",
        jobId: ++this.jobSerial,
        startSec: job.start,
        endSec: job.end,
        pcm: encodePcm(job.pcm!),
      })) as {
        ok?: boolean;
        error?: string;
        asrMs?: number;
        status?: number;
        retryAfterMs?: number;
        outcome?: string;
        cues?: P.PipelineCue[];
      };
      if (this.closed) return;
      if (!result?.ok) {
        if (result?.status === 401 || result?.status === 403) this.asrSuspended = true;
        if (result?.status === 429) {
          this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + (result.retryAfterMs || 8000));
          // Drop queued, unstarted live audio that would already be stale after cooldown.
          this.jobs = this.jobs.filter((item) => item.started);
        }
        throw new Error(result?.error || "音频转写失败");
      }
      if (result.cues?.length || result.outcome === "confirmed_silence") this.emptyFailures = 0;
      else if (++this.emptyFailures >= 3) {
        this.asrSuspended = true;
        throw new Error("连续转写无有效对白，已暂停识别，请检查音源或配置");
      }
      this.asrSec = ewmaSec(this.asrSec, (result.asrMs || 0) / 1000);
      job.rows = (result.cues || [])
        .map((c) => ({
          ...c,
          asrMs: result.asrMs,
          offset: job.offset,
          startSec: job.start + Math.max(0, c.startSec),
          endSec: Math.min(job.end, job.start + c.endSec),
        }))
        .filter((c) => c.text && c.endSec > c.startSec);
    } catch (e) {
      if (!this.closed) this.error((e as Error).message);
    } finally {
      this.active--;
      job.done = true;
      job.pcm = null;
      if (!this.closed) {
        while (this.jobs[0]?.done) {
          const rows = this.jobs.shift()!.rows || [];
          if (!rows.length) continue;
          const targets: TargetRow[] = [];
          for (const row of rows) {
            row.alreadyChinese = P.isMostlyChineseText(row.text, row.language, this.config.sourceLanguage);
            row.needsTranslation = Boolean(this.config.translationEnabled) && !row.alreadyChinese;
            if (row.needsTranslation) targets.push({ ...row, group: this.group });
            else this.group++;
          }
          this.publish(rows);
          if (!targets.length && !this.raw.length) this.burst = false;
          this.raw.push(...targets);
          const expired = (this.next ?? 0) - this.delay - 3;
          while (this.raw.length && this.raw[0].endSec < expired) this.raw.shift();
        }
        this.pump();
        void this.translate();
      }
    }
  }

  private publish(cues: P.PipelineCue[], replace?: [number, number]): void {
    if (this.closed) return;
    this.send({ type: "CAPTURE_BATCH_CUES", cues, replace }).catch(() => {});
  }

  async translate(): Promise<void> {
    if (this.closed || this.busy || !this.raw.length) return;
    const now = (this.next ?? 0) - this.delay;
    const first = this.raw[0];
    const boundary = this.raw.findIndex((r) => r.group !== first.group || Math.abs(r.offset - first.offset) > 0.05);
    const rows = boundary < 0 ? this.raw : this.raw.slice(0, boundary);
    const batch = P.planSemanticBatch(rows, now, this.budget(), this.paused || boundary >= 0);
    if (!batch) return;
    const { spans, preview } = batch;
    const batchDur = Math.max(...spans.map((s) => s.endSec)) - spans[0].startSec;
    const fast = Boolean(this.burst || (batch.urgent && batchDur <= 10));
    const replace: [number, number] = [first.startSec, Math.max(...spans.map((s) => s.endSec))];
    this.raw.splice(0, spans.length);
    this.busy = true;
    this.burst = false;
    try {
      const r = (await this.send({ type: "RESEGMENT_TRANSLATE_BATCH", spans, preview, fast })) as {
        ok?: boolean;
        cues?: P.PipelineCue[];
        latencyMs?: number;
        error?: string;
      };
      if (this.closed) return;
      if (!r?.ok || !r.cues?.length) throw new Error(r?.error || "语义预译失败");
      this.translationSec = ewmaSec(this.translationSec, (r.latencyMs || 0) / 1000);
      this.publish(
        r.cues.map((c) => ({ ...c, offset: first.offset })),
        replace
      );
    } catch (e) {
      if (!this.closed) {
        this.publish(
          spans.map((c) => ({ ...c, needsTranslation: false })),
          replace
        );
        this.error((e as Error).message);
      }
    } finally {
      this.busy = false;
      void this.translate();
    }
  }

  pause(value: boolean): void {
    this.paused = value;
    if (value) {
      this.cut();
      void this.translate();
    }
  }

  stop(): void {
    this.closed = true;
    this.raw.length = this.jobs.length = this.used = 0;
  }
}
