import { MODEL_DEFAULTS } from "../shared/config-store.ts";
import type { PipelineCue } from "../shared/subtitle-pipeline.ts";
import type { VideoDubbingMode, VideoDubbingSettings } from "../shared/types.ts";

const MAX_DECODED_ENTRIES = 12;
const MAX_DECODED_BYTES = 24 * 1024 * 1024;
const MAX_COMPRESSED_ENTRIES = 60;
const MAX_COMPRESSED_BYTES = 4 * 1024 * 1024;
const MAX_PLAYED_IDS = 300;
const MAX_CONCURRENT_TTS = 2;
const PLAY_PREFETCH_HORIZON_SEC = 30;
const PAUSED_PREFETCH_HORIZON_SEC = 15;
const DUCK_HOLD_MS = 650;
const RAMP_DOWN_MS = 110;
const RAMP_UP_MS = 200;
const BATCH_MAX_GAP_SEC = 1.2;
const BATCH_MAX_SPAN_SEC = 16;
const BATCH_MAX_CHARS = 160;
const TAIL_GRACE_MAX_SEC = 4.0;
const SEAMLESS_QUEUE_WINDOW_SEC = 0.45;

export interface DubbingBatch {
  id: string;
  startSec: number;
  endSec: number;
  text: string;
  speaker: string;
  cueCount: number;
  cueStarts: number[];
}

function joinBatchText(a: string, b: string): string {
  const left = a.trim();
  const right = b.trim();
  if (!left) return right;
  if (!right) return left;
  if (/[。！？!?…；;，,、]$/.test(left)) return left + right;
  if (/[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right)) return `${left} ${right}`;
  return `${left}，${right}`;
}

/**
 * Group contiguous same-speaker cues into natural paragraph batches so TTS speaks
 * with consistent timbre/cadence and avoids chopping between short subtitle lines.
 */
export function groupDubbingBatches(cues: PipelineCue[]): DubbingBatch[] {
  const valid = (Array.isArray(cues) ? cues : [])
    .filter(isDubbableCue)
    .sort((a, b) => a.startSec - b.startSec);
  const out: DubbingBatch[] = [];
  for (const c of valid) {
    const text = String(c.translation || "").trim();
    const speaker = String(c.speaker || "").trim().toUpperCase();
    const prev = out.at(-1);
    const gap = prev ? c.startSec - prev.endSec : Infinity;
    const mergedText = prev ? joinBatchText(prev.text, text) : text;
    if (
      prev &&
      speaker === prev.speaker &&
      gap <= BATCH_MAX_GAP_SEC &&
      c.endSec - prev.startSec <= BATCH_MAX_SPAN_SEC &&
      mergedText.length <= BATCH_MAX_CHARS
    ) {
      prev.endSec = Math.max(prev.endSec, c.endSec);
      prev.text = mergedText;
      prev.cueCount++;
      prev.cueStarts.push(c.startSec);
      prev.id = `${prev.startSec.toFixed(3)}|${prev.text}`;
    } else {
      out.push({
        id: `${c.startSec.toFixed(3)}|${text}`,
        startSec: c.startSec,
        endSec: c.endSec,
        text,
        speaker,
        cueCount: 1,
        cueStarts: [c.startSec],
      });
    }
  }
  return out;
}

export function cacheKeyForCue(
  cue: Partial<PipelineCue> | null | undefined,
  voice: string = MODEL_DEFAULTS.ttsVoice,
  model: string = MODEL_DEFAULTS.ttsModel
): string {
  const text = String(cue?.translation || "").trim();
  const spk = String(cue?.speaker || "").trim().toUpperCase();
  return `${model}|${voice}|${spk}|${text}`;
}

function cacheKeyForBatch(batch: DubbingBatch, voice: string, model: string): string {
  // Single narrator voice lock: omit speaker from cache key so one consistent voice is reused
  return `${model}|${voice}||${batch.text}`;
}

export function cueInstanceId(cue: Partial<PipelineCue> | null | undefined): string {
  return `${Number(cue?.startSec || 0).toFixed(3)}|${String(cue?.translation || "").trim()}`;
}

export function isDubbableCue(cue: Partial<PipelineCue> | null | undefined): cue is PipelineCue {
  if (!cue || cue.alreadyChinese) return false;
  const text = String(cue.translation || "").trim();
  return text.length > 0 && Number.isFinite(cue.startSec) && Number.isFinite(cue.endSec) && cue.endSec! > cue.startSec!;
}

export function selectPrefetchCandidates(
  cues: PipelineCue[],
  now: number,
  horizonSec = PLAY_PREFETCH_HORIZON_SEC,
  limit = 10
): PipelineCue[] {
  if (!Array.isArray(cues) || !Number.isFinite(now)) return [];
  const maxStart = now + Math.max(2, horizonSec);
  return cues
    .filter((c) => isDubbableCue(c) && c.endSec > now - 0.15 && c.startSec <= maxStart)
    .sort((a, b) => a.startSec - b.startSec)
    .slice(0, limit);
}

export function computePlaybackFit({
  audioDuration,
  cueStart,
  cueEnd,
  nextCueStart = null,
  now = cueStart,
  videoRate = 1,
}: {
  audioDuration: number;
  cueStart: number;
  cueEnd: number;
  nextCueStart?: number | null;
  now?: number;
  videoRate?: number;
}) {
  const dur = Math.max(0.05, Number(audioDuration) || 0.05);
  const rateVideo = Number.isFinite(videoRate) && videoRate > 0 ? videoRate : 1;
  const playStart = Math.max(Number.isFinite(now) ? now : cueStart, cueStart);
  let borrowSec = 0.5;
  if (nextCueStart != null && Number.isFinite(nextCueStart) && nextCueStart > cueEnd) {
    borrowSec = Math.min(0.6, Math.max(0, nextCueStart - cueEnd - 0.05));
  } else if (nextCueStart != null && Number.isFinite(nextCueStart) && nextCueStart <= cueEnd) {
    borrowSec = 0;
  }
  const slotSec = Math.max(0.35, cueEnd + borrowSec - playStart);
  const rawRate = dur / slotSec;
  const fitRate = rawRate <= 1.0 ? 1.0 : Math.min(1.38, rawRate);
  const playbackRate = Math.max(0.5, Math.min(2.5, fitRate * rateVideo));
  return {
    fitRate,
    playbackRate,
    slotSec,
    estimatedDuration: dur / playbackRate,
  };
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const bin = atob(base64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

export interface DubbingStatus {
  enabled: boolean;
  mode: VideoDubbingMode;
  voice: string;
  model: string;
  speaking: boolean;
  bufferedCount: number;
  inflightCount: number;
  needsUnlock: boolean;
  error: string;
}

export interface DubbingControllerOptions {
  synthesize?: (req: { text: string; speaker: string; speed: number }) => Promise<{ ok?: boolean; audioBase64?: string; error?: string }>;
  createAudioContext?: () => AudioContext | null;
  onStateChange?: (status: DubbingStatus) => void;
  dbg?: (scope: string, level: string, msg: string) => void;
}

export class TimelineDubbingController {
  private synthesize: DubbingControllerOptions["synthesize"] | null;
  private createAudioContext: () => AudioContext | null;
  private onStateChange: ((status: DubbingStatus) => void) | null;
  private dbg: (scope: string, level: string, msg: string) => void;

  enabled = false;
  mode: VideoDubbingMode = "duck";
  voice: string = MODEL_DEFAULTS.ttsVoice;
  model: string = MODEL_DEFAULTS.ttsModel;
  originalVolume = 0.12;

  private video: HTMLMediaElement | null = null;
  private baseVolume = 1;
  private lastAppliedVolume: number | null = null;
  private rampTimer: ReturnType<typeof setInterval> | null = null;
  private duckHoldTimer: ReturnType<typeof setTimeout> | null = null;
  private isDucked = false;

  private audioCtx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private needsUnlock = false;
  private unlockBound = false;

  private cache = new Map<string, AudioBuffer>();
  private cacheBytes = 0;
  private compressedCache = new Map<string, ArrayBuffer>();
  private compressedBytes = 0;
  private decodingKeys = new Set<string>();
  private inflight = new Set<string>();
  private failedAt = new Map<string, number>();
  private played = new Set<string>();
  private sealedBatches = new Map<string, DubbingBatch>();
  private sealedCueStarts = new Set<number>();
  private sealedVersion = 0;
  private plannedCache: { cues: PipelineCue[]; len: number; version: number; batches: DubbingBatch[] } | null = null;
  private sources = new Set<{ src: AudioBufferSourceNode; gain: GainNode }>();
  private activeSource: AudioBufferSourceNode | null = null;
  private activeCueId: string | null = null;
  private activeFitRate = 1;
  private activeEndWallMs = 0;
  private activeBatchEndSec = 0;
  private lastCues: PipelineCue[] = [];

  private epoch = 0;
  private stopped = false;
  private error = "";
  private fatalAuthError = false;
  private nextRetryAt = 0;

  private _onPause = () => this._handlePause();
  private _onPlay = () => this._handlePlay();
  private _onSeeking = () => this.onSeek();
  private _onSeeked = () => this.onSeek();
  private _onRateChange = () => this._handleRateChange();
  private _onVolumeChange = () => this._handleVolumeChange();
  private _onUserGesture = () => this.unlock();

  constructor(options: DubbingControllerOptions = {}) {
    this.synthesize = options.synthesize || null;
    this.createAudioContext =
      options.createAudioContext ||
      (() => {
        const Ctx = globalThis.AudioContext || (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        return Ctx ? new Ctx() : null;
      });
    this.onStateChange = options.onStateChange || null;
    this.dbg = options.dbg || (() => {});
  }

  configure(settings: Partial<VideoDubbingSettings> = {}): void {
    const prevEnabled = this.enabled;
    const prevMode = this.mode;
    const prevVoice = this.voice;
    const prevModel = this.model;
    const prevOrigVol = this.originalVolume;

    if (typeof settings.videoDubbingEnabled === "boolean") this.enabled = settings.videoDubbingEnabled;
    if (settings.videoDubbingMode === "mute" || settings.videoDubbingMode === "duck") this.mode = settings.videoDubbingMode;
    if (typeof settings.videoDubbingVoice === "string" && settings.videoDubbingVoice) this.voice = settings.videoDubbingVoice;
    if (typeof settings.videoDubbingModel === "string" && settings.videoDubbingModel) this.model = settings.videoDubbingModel;
    if (Number.isFinite(Number(settings.videoDubbingOriginalVolume))) {
      this.originalVolume = Math.max(0, Math.min(0.5, Number(settings.videoDubbingOriginalVolume)));
    }

    if (this.voice !== prevVoice || this.model !== prevModel) {
      this.failedAt.clear();
      this.sealedBatches.clear();
      this.sealedCueStarts.clear();
      this.sealedVersion++;
      this.plannedCache = null;
      this.fatalAuthError = false;
      this.error = "";
    }

    if (this.enabled && !prevEnabled) {
      this.fatalAuthError = false;
      this.error = "";
      this.nextRetryAt = 0;
      this.played.clear();
      this._captureBaseVolume();
      this._ensureAudioContext();
      this._applyDesiredVideoVolume();
      this._emitState();
    } else if (!this.enabled && prevEnabled) {
      this._stopActivePlayback(true);
      this._restoreVideoVolume(true);
      // Release large uncompressed Float32 AudioBuffers immediately when dubbing is turned off (compressedCache stays tiny)
      this.cache.clear();
      this.cacheBytes = 0;
      this.error = "";
      this.needsUnlock = false;
      this._unbindUnlockListeners();
      this._emitState();
    } else if (this.enabled && (this.mode !== prevMode || this.originalVolume !== prevOrigVol)) {
      this._applyDesiredVideoVolume();
      this._emitState();
    }
  }

  unlock(): void {
    const ctx = this._ensureAudioContext();
    if (!ctx) return;
    if (ctx.state === "suspended" && typeof ctx.resume === "function") {
      ctx
        .resume()
        .then(() => {
          if (ctx.state === "running") {
            this.needsUnlock = false;
            this._unbindUnlockListeners();
            this._emitState();
          }
        })
        .catch(() => {});
    } else if (ctx.state === "running") {
      this.needsUnlock = false;
      this._unbindUnlockListeners();
    }
  }

  attachVideo(v: HTMLMediaElement | null): void {
    if (this.video === v) return;
    if (this.video) {
      this._stopActivePlayback(true);
      this._restoreVideoVolume(true);
      this._unbindVideo(this.video);
    }
    this.video = v || null;
    if (this.video) {
      this._captureBaseVolume();
      this.video.addEventListener("pause", this._onPause);
      this.video.addEventListener("play", this._onPlay);
      this.video.addEventListener("seeking", this._onSeeking);
      this.video.addEventListener("seeked", this._onSeeked);
      this.video.addEventListener("ratechange", this._onRateChange);
      this.video.addEventListener("volumechange", this._onVolumeChange);
      if (this.enabled) this._applyDesiredVideoVolume();
    }
  }

  onSeek(): void {
    this.epoch++;
    this.played.clear();
    this.sealedBatches.clear();
    this.sealedCueStarts.clear();
    this.sealedVersion++;
    this.plannedCache = null;
    this._stopActivePlayback(true);
    if (this.enabled) this._applyDesiredVideoVolume();
  }

  sync(cues: PipelineCue[], videoEl: HTMLMediaElement | null, now: number, paused = false): void {
    if (this.stopped) return;
    if (videoEl) this.attachVideo(videoEl);
    this.lastCues = Array.isArray(cues) ? cues : [];

    if (!this.enabled || !this.video) {
      if (this.isDucked) this._restoreVideoVolume(true);
      return;
    }

    const v = this.video;
    const isPaused = Boolean(paused || v.paused || v.ended);
    if (isPaused) {
      if (this.activeSource) this._stopActivePlayback(true);
      if (this.isDucked) this._restoreVideoVolume(true);
    } else {
      this._applyDesiredVideoVolume();
    }

    this._schedulePrefetch(this.lastCues, now, isPaused);
    if (isPaused || v.seeking || !Number.isFinite(now)) return;
    this._tryStartCue(this.lastCues, now, v);
  }

  getStatus(): DubbingStatus {
    return {
      enabled: this.enabled,
      mode: this.mode,
      voice: this.voice,
      model: this.model,
      speaking: Boolean(this.activeSource),
      bufferedCount: Math.max(this.cache.size, this.compressedCache.size),
      inflightCount: this.inflight.size,
      needsUnlock: this.needsUnlock,
      error: this.error,
    };
  }

  stop(): void {
    this.stopped = true;
    this.epoch++;
    this._stopActivePlayback(true);
    this._restoreVideoVolume(true);
    if (this.video) {
      this._unbindVideo(this.video);
      this.video = null;
    }
    this._unbindUnlockListeners();
    this.cache.clear();
    this.cacheBytes = 0;
    this.compressedCache.clear();
    this.compressedBytes = 0;
    this.decodingKeys.clear();
    this.inflight.clear();
    this.failedAt.clear();
    this.played.clear();
    this.sealedBatches.clear();
    this.sealedCueStarts.clear();
    this.sealedVersion++;
    this.plannedCache = null;
    if (this.audioCtx) {
      try {
        void this.audioCtx.close?.();
      } catch {}
      this.audioCtx = null;
      this.masterGain = null;
    }
  }

  private _emitState(): void {
    this.onStateChange?.(this.getStatus());
  }

  private _unbindVideo(v: HTMLMediaElement): void {
    v.removeEventListener("pause", this._onPause);
    v.removeEventListener("play", this._onPlay);
    v.removeEventListener("seeking", this._onSeeking);
    v.removeEventListener("seeked", this._onSeeked);
    v.removeEventListener("ratechange", this._onRateChange);
    v.removeEventListener("volumechange", this._onVolumeChange);
  }

  private _bindUnlockListeners(): void {
    if (this.unlockBound || typeof document === "undefined") return;
    this.unlockBound = true;
    document.addEventListener("pointerdown", this._onUserGesture, true);
    document.addEventListener("keydown", this._onUserGesture, true);
  }

  private _unbindUnlockListeners(): void {
    if (!this.unlockBound || typeof document === "undefined") return;
    this.unlockBound = false;
    document.removeEventListener("pointerdown", this._onUserGesture, true);
    document.removeEventListener("keydown", this._onUserGesture, true);
  }

  private _ensureAudioContext(): AudioContext | null {
    if (!this.audioCtx) {
      this.audioCtx = this.createAudioContext();
      if (this.audioCtx) {
        this.masterGain = this.audioCtx.createGain();
        this.masterGain.gain.value = 1;
        this.masterGain.connect(this.audioCtx.destination);
      }
    }
    if (this.audioCtx && this.audioCtx.state === "suspended") {
      this.needsUnlock = true;
      this._bindUnlockListeners();
      try {
        this.audioCtx.resume?.()?.then?.(() => {
          if (this.audioCtx?.state === "running") {
            this.needsUnlock = false;
            this._unbindUnlockListeners();
            this._emitState();
          }
        })?.catch?.(() => {});
      } catch {}
    }
    return this.audioCtx;
  }

  private _captureBaseVolume(): void {
    if (!this.video) return;
    const v = Number(this.video.volume);
    if (Number.isFinite(v) && v >= 0) this.baseVolume = v;
    else if (!Number.isFinite(this.baseVolume) || this.baseVolume <= 0) this.baseVolume = 1;
  }

  private _setVideoVolumeImmediate(vol: number): void {
    if (!this.video) return;
    const clamped = Math.max(0, Math.min(1, Number(vol) || 0));
    this.lastAppliedVolume = clamped;
    try {
      this.video.volume = clamped;
    } catch {}
  }

  private _rampVideoVolume(targetVol: number, durationMs: number): void {
    if (!this.video) return;
    if (this.rampTimer) clearInterval(this.rampTimer);
    this.rampTimer = null;
    const target = Math.max(0, Math.min(1, Number(targetVol) || 0));
    const startVol = Number.isFinite(this.video.volume) ? this.video.volume : target;
    if (Math.abs(startVol - target) < 0.01 || durationMs <= 0) {
      this._setVideoVolumeImmediate(target);
      return;
    }
    const steps = Math.max(2, Math.round(durationMs / 25));
    let step = 0;
    this.rampTimer = setInterval(() => {
      if (!this.video) {
        if (this.rampTimer) clearInterval(this.rampTimer);
        this.rampTimer = null;
        return;
      }
      step++;
      const ratio = Math.min(1, step / steps);
      this._setVideoVolumeImmediate(startVol + (target - startVol) * ratio);
      if (ratio >= 1) {
        if (this.rampTimer) clearInterval(this.rampTimer);
        this.rampTimer = null;
      }
    }, 25);
  }

  private _applyDesiredVideoVolume(): void {
    if (!this.video || !this.enabled || this.video.paused || this.video.ended) return;
    if (this.mode === "mute") {
      if (this.duckHoldTimer) clearTimeout(this.duckHoldTimer);
      this.duckHoldTimer = null;
      this.isDucked = true;
      this._rampVideoVolume(0, RAMP_DOWN_MS);
      return;
    }
    if (this.activeSource) {
      if (this.duckHoldTimer) clearTimeout(this.duckHoldTimer);
      this.duckHoldTimer = null;
      this.isDucked = true;
      this._rampVideoVolume(this.baseVolume * this.originalVolume, RAMP_DOWN_MS);
    } else if (this.isDucked && !this.duckHoldTimer) {
      this._scheduleDuckRelease();
    }
  }

  private _scheduleDuckRelease(): void {
    if (this.duckHoldTimer) clearTimeout(this.duckHoldTimer);
    this.duckHoldTimer = setTimeout(() => {
      this.duckHoldTimer = null;
      if (!this.enabled || this.stopped || this.activeSource) return;
      if (this.mode === "mute" && this.video && !this.video.paused && !this.video.ended) return;
      this.isDucked = false;
      this._rampVideoVolume(this.baseVolume, RAMP_UP_MS);
    }, DUCK_HOLD_MS);
  }

  private _restoreVideoVolume(immediate = false): void {
    if (this.duckHoldTimer) clearTimeout(this.duckHoldTimer);
    this.duckHoldTimer = null;
    if (this.rampTimer) clearInterval(this.rampTimer);
    this.rampTimer = null;
    this.isDucked = false;
    if (!this.video || this.lastAppliedVolume == null) return;
    if (Math.abs(this.video.volume - this.lastAppliedVolume) > 0.001) {
      this.lastAppliedVolume = null;
      this._captureBaseVolume();
      return;
    }
    if (immediate) this._setVideoVolumeImmediate(this.baseVolume);
    else this._rampVideoVolume(this.baseVolume, RAMP_UP_MS);
    this.lastAppliedVolume = null;
  }

  private _handlePause(): void {
    if (this.activeCueId) this.played.delete(this.activeCueId);
    this._stopActivePlayback(true);
    this._restoreVideoVolume(true);
    this._emitState();
  }

  private _handlePlay(): void {
    if (!this.enabled) return;
    this.unlock();
    this._applyDesiredVideoVolume();
  }

  private _handleRateChange(): void {
    if (!this.activeSource || !this.video) return;
    const vRate = Number.isFinite(this.video.playbackRate) && this.video.playbackRate > 0 ? this.video.playbackRate : 1;
    const rate = Math.max(0.5, Math.min(2.5, this.activeFitRate * vRate));
    try {
      this.activeSource.playbackRate.value = rate;
    } catch {}
  }

  private _handleVolumeChange(): void {
    if (!this.video || !this.enabled) return;
    const cur = Number(this.video.volume);
    if (!Number.isFinite(cur)) return;
    if (this.lastAppliedVolume != null && Math.abs(cur - this.lastAppliedVolume) <= 0.025) return;
    this.baseVolume = cur;
    this.lastAppliedVolume = null;
    if (this.isDucked && this.mode === "duck") {
      this._setVideoVolumeImmediate(this.baseVolume * this.originalVolume);
    }
  }

  private _stopActivePlayback(immediate = false): void {
    const entries = [...this.sources];
    this.sources.clear();
    this.activeSource = null;
    this.activeCueId = null;
    this.activeEndWallMs = 0;
    this.activeBatchEndSec = 0;
    for (const { src, gain } of entries) {
      try {
        src.onended = null;
      } catch {}
      if (!immediate && gain && this.audioCtx) {
        try {
          const now = this.audioCtx.currentTime;
          gain.gain.cancelScheduledValues(now);
          gain.gain.setValueAtTime(gain.gain.value, now);
          gain.gain.linearRampToValueAtTime(0, now + 0.11);
          src.stop(now + 0.12);
          continue;
        } catch {}
      }
      try {
        src.stop();
      } catch {}
      try {
        src.disconnect();
      } catch {}
      try {
        gain?.disconnect();
      } catch {}
    }
  }

  private _audioBufferBytes(buf: AudioBuffer): number {
    return Math.max(4096, (buf.length || 0) * Math.max(1, buf.numberOfChannels || 1) * 4);
  }

  private _putDecoded(key: string, buf: AudioBuffer): void {
    const existing = this.cache.get(key);
    if (existing) {
      this.cacheBytes -= this._audioBufferBytes(existing);
      this.cache.delete(key);
    }
    const sz = this._audioBufferBytes(buf);
    this.cache.set(key, buf);
    this.cacheBytes += sz;
    while ((this.cache.size > MAX_DECODED_ENTRIES || this.cacheBytes > MAX_DECODED_BYTES) && this.cache.size > 1) {
      const oldestKey = this.cache.keys().next().value;
      if (!oldestKey) break;
      const oldBuf = this.cache.get(oldestKey);
      this.cache.delete(oldestKey);
      if (oldBuf) this.cacheBytes = Math.max(0, this.cacheBytes - this._audioBufferBytes(oldBuf));
    }
  }

  private _putCompressed(key: string, raw: ArrayBuffer): void {
    const existing = this.compressedCache.get(key);
    if (existing) {
      this.compressedBytes -= existing.byteLength;
      this.compressedCache.delete(key);
    }
    this.compressedCache.set(key, raw);
    this.compressedBytes += raw.byteLength;
    while (
      (this.compressedCache.size > MAX_COMPRESSED_ENTRIES || this.compressedBytes > MAX_COMPRESSED_BYTES) &&
      this.compressedCache.size > 1
    ) {
      const oldestKey = this.compressedCache.keys().next().value;
      if (!oldestKey) break;
      const oldRaw = this.compressedCache.get(oldestKey);
      this.compressedCache.delete(oldestKey);
      if (oldRaw) this.compressedBytes = Math.max(0, this.compressedBytes - oldRaw.byteLength);
    }
  }

  private _markPlayed(id: string): void {
    this.played.add(id);
    if (this.played.size > MAX_PLAYED_IDS) {
      const oldest = this.played.values().next().value;
      if (oldest !== undefined) this.played.delete(oldest);
    }
  }

  private _sealBatch(batch: DubbingBatch): void {
    if (this.sealedBatches.has(batch.id)) return;
    this.sealedBatches.set(batch.id, batch);
    for (const s of batch.cueStarts) this.sealedCueStarts.add(s);
    this.sealedVersion++;
    if (this.sealedBatches.size > 120) {
      const oldestKey = this.sealedBatches.keys().next().value;
      if (oldestKey) {
        const old = this.sealedBatches.get(oldestKey);
        this.sealedBatches.delete(oldestKey);
        if (old) for (const s of old.cueStarts) this.sealedCueStarts.delete(s);
      }
    }
  }

  private _planBatches(cues: PipelineCue[]): DubbingBatch[] {
    if (
      this.plannedCache &&
      this.plannedCache.cues === cues &&
      this.plannedCache.len === cues.length &&
      this.plannedCache.version === this.sealedVersion
    ) {
      return this.plannedCache.batches;
    }
    const valid = (Array.isArray(cues) ? cues : []).filter(isDubbableCue);
    const liveStarts = new Set(valid.map((c) => c.startSec));
    const result: DubbingBatch[] = [];
    for (const batch of this.sealedBatches.values()) {
      if (batch.cueStarts.some((s) => liveStarts.has(s))) {
        result.push(batch);
      }
    }
    const unsealed = valid.filter((c) => !this.sealedCueStarts.has(c.startSec));
    for (const b of groupDubbingBatches(unsealed)) {
      result.push(b);
    }
    result.sort((a, b) => a.startSec - b.startSec);
    this.plannedCache = { cues, len: cues.length, version: this.sealedVersion, batches: result };
    return result;
  }

  private async _rehydrateFromCompressed(key: string): Promise<void> {
    if (this.cache.has(key) || this.decodingKeys.has(key)) return;
    const raw = this.compressedCache.get(key);
    if (!raw) return;
    const ctx = this._ensureAudioContext();
    if (!ctx) return;
    this.decodingKeys.add(key);
    try {
      const buf = await ctx.decodeAudioData(raw.slice(0));
      if (!this.stopped && this.enabled) {
        this._putDecoded(key, buf);
      }
    } catch {
      this.compressedCache.delete(key);
    } finally {
      this.decodingKeys.delete(key);
    }
  }

  private _schedulePrefetch(cues: PipelineCue[], now: number, paused: boolean): void {
    if (!this.synthesize || this.fatalAuthError) return;
    const wall = Date.now();
    if (wall < this.nextRetryAt) return;
    // Periodically prune old failure timestamps
    if (this.failedAt.size > 40) {
      for (const [k, ts] of this.failedAt) {
        if (wall - ts > 60_000) this.failedAt.delete(k);
      }
    }
    const horizon = paused ? PAUSED_PREFETCH_HORIZON_SEC : PLAY_PREFETCH_HORIZON_SEC;
    const maxStart = now + Math.max(2, horizon);
    const batches = this._planBatches(cues)
      .filter((b) => b.endSec > now - 0.15 && b.startSec <= maxStart)
      .slice(0, 6);
    for (const batch of batches) {
      const key = cacheKeyForBatch(batch, this.voice, this.model);
      if (this.cache.has(key)) {
        this._sealBatch(batch);
        continue;
      }
      if (this.compressedCache.has(key)) {
        this._sealBatch(batch);
        void this._rehydrateFromCompressed(key);
        continue;
      }
      if (this.inflight.size >= MAX_CONCURRENT_TTS) break;
      if (this.inflight.has(key)) {
        this._sealBatch(batch);
        continue;
      }
      const lastFail = this.failedAt.get(key) || 0;
      if (wall - lastFail < 8000) continue;
      this._sealBatch(batch);
      void this._fetchAndDecode(batch, key);
    }
  }

  private async _fetchAndDecode(batch: DubbingBatch, key: string): Promise<void> {
    const reqEpoch = this.epoch;
    this.inflight.add(key);
    try {
      // Lock to single narrator voice (speaker: "") for consistent timbre across all batches
      const res = await this.synthesize!({
        text: batch.text,
        speaker: "",
        speed: 1.0,
      });
      if (this.stopped || reqEpoch !== this.epoch) return;
      if (!res?.ok || !res.audioBase64) throw new Error(res?.error || "TTS 合成失败");
      const rawBuf = base64ToArrayBuffer(res.audioBase64);
      this._putCompressed(key, rawBuf);
      const ctx = this._ensureAudioContext();
      if (!ctx) throw new Error("当前页面不支持 AudioContext");
      const buf = await ctx.decodeAudioData(rawBuf.slice(0));
      if (this.stopped || reqEpoch !== this.epoch) return;
      if (this.enabled) {
        this._putDecoded(key, buf);
      }
      this.failedAt.delete(key);
      this.error = "";
      this._emitState();
    } catch (err) {
      if (this.stopped) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (/AbortError/i.test((err as Error)?.name || msg)) return;
      this.failedAt.set(key, Date.now());
      if (/OpenAI API Key|HTTP 401|HTTP 403/i.test(msg)) {
        this.fatalAuthError = true;
        this.error = msg;
      } else if (/HTTP 429|rate/i.test(msg)) {
        this.nextRetryAt = Date.now() + 10000;
        this.error = "配音请求触发限流，稍后自动重试";
      } else {
        this.nextRetryAt = Date.now() + 4000;
        this.error = msg;
      }
      this.dbg("dub", "error", `配音合成异常: ${msg}`);
      this._emitState();
    } finally {
      this.inflight.delete(key);
    }
  }

  private _tryStartCue(cues: PipelineCue[], now: number, videoEl: HTMLMediaElement): void {
    const batches = this._planBatches(cues);
    let idx = -1;
    for (let i = 0; i < batches.length; i++) {
      const b = batches[i];
      if (b.startSec <= now + 0.1 && b.endSec > now - 0.5 && !this.played.has(b.id)) {
        idx = i;
        break;
      }
    }
    if (idx < 0) return;
    const batch = batches[idx];
    const nextBatch = batches[idx + 1] || null;
    const id = batch.id;
    if (this.played.has(id)) return;

    const key = cacheKeyForBatch(batch, this.voice, this.model);
    const buffer = this.cache.get(key);
    if (!buffer) return;

    const lateBy = now - batch.startSec;
    const batchDur = batch.endSec - batch.startSec;
    if (lateBy > Math.max(2.0, batchDur * 0.8) && nextBatch && nextBatch.startSec - now < 0.5) {
      this._markPlayed(id);
      return;
    }

    const ctx = this._ensureAudioContext();
    if (!ctx) return;
    if (ctx.state === "suspended") {
      this.needsUnlock = true;
      this._bindUnlockListeners();
      this._emitState();
      return;
    }

    const wallNow = Date.now();
    let startDelaySec = 0;
    if (this.activeSource) {
      const remainingSec = (this.activeEndWallMs - wallNow) / 1000;
      // Never abruptly chop off an active sentence mid-word: let it finish naturally
      if (remainingSec > SEAMLESS_QUEUE_WINDOW_SEC && remainingSec <= TAIL_GRACE_MAX_SEC && now <= this.activeBatchEndSec + TAIL_GRACE_MAX_SEC) {
        return;
      }
      if (remainingSec > 0 && remainingSec <= SEAMLESS_QUEUE_WINDOW_SEC) {
        startDelaySec = remainingSec;
      } else {
        this._stopActivePlayback(false);
      }
    }

    // If resuming mid-way through a multi-sentence batch after pause/seek, seek proportionally into the audio buffer
    const resumeOffsetSec =
      lateBy > 1.8 && batchDur > 4 && buffer.duration > 2.5
        ? Math.min(buffer.duration - 0.8, Math.max(0, (lateBy / batchDur) * buffer.duration))
        : 0;
    const remainingAudioDur = Math.max(0.2, buffer.duration - resumeOffsetSec);

    const fit = computePlaybackFit({
      audioDuration: remainingAudioDur,
      cueStart: batch.startSec,
      cueEnd: batch.endSec,
      nextCueStart: nextBatch ? nextBatch.startSec : null,
      now: now + startDelaySec,
      videoRate: videoEl.playbackRate || 1,
    });

    const src = ctx.createBufferSource();
    const gain = ctx.createGain();
    src.buffer = buffer;
    src.playbackRate.value = fit.playbackRate;
    gain.gain.value = 1;
    src.connect(gain);
    gain.connect(this.masterGain || ctx.destination);

    const when = ctx.currentTime + startDelaySec;
    const entry = { src, gain };
    this.sources.add(entry);
    this._markPlayed(id);
    this.activeSource = src;
    this.activeCueId = id;
    this.activeFitRate = fit.fitRate;
    this.activeBatchEndSec = batch.endSec;
    this.activeEndWallMs = wallNow + (startDelaySec + fit.estimatedDuration) * 1000;

    this._putDecoded(key, buffer);
    this._applyDesiredVideoVolume();

    src.onended = () => {
      this.sources.delete(entry);
      if (this.activeSource === src) {
        this.activeSource = null;
        this.activeCueId = null;
        this.activeEndWallMs = 0;
        this.activeBatchEndSec = 0;
        if (this.enabled && this.mode === "duck") this._scheduleDuckRelease();
        this._emitState();
      }
      try {
        src.disconnect();
      } catch {}
      try {
        gain.disconnect();
      } catch {}
    };

    if (resumeOffsetSec > 0.05) src.start(when, resumeOffsetSec);
    else src.start(when);
    this._emitState();
  }
}
