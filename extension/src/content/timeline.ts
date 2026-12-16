/**
 * Isolated-world timeline controller (Native subtitles + MSE future audio lookahead).
 * Uses SiteAdapter instead of scattered site-specific branches.
 */
import { cachePageUrl, timelineCacheKey } from "../adapters/dom.ts";
import { findAllVideos, normalizeCacheVideoId, type SiteAdapter } from "../adapters/index.ts";
import type { BridgeFromMainMessage, BridgeMediaSegmentPayload } from "../shared/protocol.ts";
import * as P from "../shared/subtitle-pipeline.ts";
import type { PagePublicConfig } from "../shared/types.ts";
import { defaultSendRuntime } from "./runtime-port.ts";
import { defaultBridgeClient, type MainWorldBridgeClient } from "./bridge-client.ts";
import { type DubbingStatus, TimelineDubbingController } from "./video-dubbing.ts";

export interface TimelinePorts {
  bridge?: MainWorldBridgeClient;
  sendRuntime?: (message: Record<string, unknown>) => Promise<unknown>;
  now?: () => number;
  decodeAudio?: (init: Uint8Array, data: Uint8Array) => Promise<Int16Array>;
  scheduleInterval?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval?: (id: ReturnType<typeof setInterval>) => void;
  scheduleTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (id: ReturnType<typeof setTimeout>) => void;
  getDocumentTitle?: () => string;
  getLocationHref?: () => string;
  getVideoCount?: () => number;
  addPointerListener?: (handler: (e: Event) => void) => () => void;
  isIncognito?: () => boolean;
}

let decoder: OfflineAudioContext | undefined;
let serial = 0;

async function decodeAudioFragment(init: Uint8Array, data: Uint8Array): Promise<Int16Array> {
  decoder ||= new OfflineAudioContext(1, 1, 16000);
  const media = new Uint8Array(init.length + data.length);
  media.set(init);
  media.set(data, init.length);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const audio = await Promise.race([
      decoder.decodeAudioData(media.buffer),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("音频解码超时")), 8000);
      }),
    ]);
    const channels: Float32Array[] = [];
    for (let i = 0; i < audio.numberOfChannels; i++) channels.push(audio.getChannelData(i));
    return P.downmixAndNormalizeAudio(channels);
  } catch (err) {
    // Reset shared OfflineAudioContext on decode error/timeout so one bad fragment can never wedge decoding.
    decoder = undefined;
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function ewmaSec(prev: number, next: number): number {
  if (!(next > 0)) return prev;
  if (!(prev > 0)) return next;
  const alpha = next > prev ? 0.65 : 0.3;
  return prev * (1 - alpha) + next * alpha;
}

function base64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function pcmToBase64(pcm: Int16Array): string {
  const b = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let str = "";
  for (let i = 0; i < b.length; i += 8192) str += String.fromCharCode(...b.subarray(i, i + 8192));
  return btoa(str);
}

export interface TimelineCue extends P.PipelineCue {
  id: number;
  key: string;
}

interface TimelineCacheBucket {
  polished: TimelineCue[];
  covered: [number, number][];
  done: [number, number][];
  asr: Map<string, P.PipelineCue>;
}

const memoryCaches = new Map<string, TimelineCacheBucket>();

export function clearTimelineMemoryCaches(cacheKey = ""): void {
  if (cacheKey) memoryCaches.delete(cacheKey);
  else memoryCaches.clear();
}

function mergeSortedIntervals(list: [number, number][]): [number, number][] {
  if (list.length <= 1) return list;
  list.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [list[0]];
  for (let i = 1; i < list.length; i++) {
    const [a, b] = list[i];
    const prev = merged[merged.length - 1];
    if (a <= prev[1] + 0.05) prev[1] = Math.max(prev[1], b);
    else merged.push([a, b]);
  }
  return merged;
}

function insertMergedInterval(list: [number, number][], range: [number, number]): [number, number][] {
  list.push(range);
  return mergeSortedIntervals(list);
}

interface AudioPart {
  startSec:number; pcm:Int16Array; endSec?:number; discontinuity?:number; heldAt?:number;
}
type AudioJob = AudioPart & {endSec:number; retries?:number};
export class Timeline {
  readonly adapter: SiteAdapter;
  settings: PagePublicConfig;
  videoId: string;
  source: "native" | "mse" | null = null;
  stopped = false;
  dirty = false;
  paused = false;
  hiddenBefore = 0;
  dvr = 0;
  status = "";
  error = "";
  current: TimelineCue | null = null;
  currentCues: TimelineCue[] = [];
  cues: TimelineCue[] = [];
  tracks: P.CaptionTrackMeta[] | undefined;
  dubbingStatus: DubbingStatus | null = null;
  directMediaUrl = "";
  hlsUrl = "";
  directAudio: { kind: "mp4" | "hls" | "mp3" | "ts"; durationSec: number } | null = null;

  private directPulling = false;
  private canRestoreMse = false;
  private decodedRanges = new Map<number, number>();
  private directPulledUntil = 0;
  private directEmptyHits = 0;
  lastTickWallMs = 0;

  private boundVideo: HTMLMediaElement | null = null;
  private boundSource: MediaProvider | string = "";
  private raw = new Map<string, P.PipelineCue>();
  private seen = new Set<number>();
  private decodeAttempts = new Map<number, number>();
  private speechPauses: number[] = [];
  private audio: AudioPart[] = [];
  private jobs: AudioJob[] = [];
  ahead = 0;
  private mse = false;
  live = false;
  private decoding = false;
  private decodedEnd = 0;
  private seekEpoch = 0;
  private sourceEpoch = 0;
  private stableAt = 0;
  private firstPending = true;
  private jobSerial = 0;
  private emptyFailures = 0;
  private asrPaused = false;
  private emptyAttempts = new Map<string, number>();
  private nextPull = 0;
  private nextAsr = 0;
  private nextTrans = 0;
  private nextStatus = 0;
  private pendingAsr = new Set<AudioJob>();
  private transBusy = false;
  private errors: Record<string, string> = {};
  private dubbing: TimelineDubbingController;
  private notify: ((t: Timeline) => void) | null = null;
  private cacheKey: string | null = null;
  private cache: TimelineCacheBucket = { polished: [], covered: [], done: [], asr: new Map() };
  private segmented: TimelineCue[] = [];
  private segmentedSources = new Set<string>();
  private translatedSources = new Set<string>();
  private restoredFromCacheCount = 0;
  private cacheDirty = false;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private cacheHydrating = false;
  private asrLimit = 2;
  private asrBackoffMs = 3000;
  private asrRateLimitUntil = 0;
  private lastAsrSec = 0;
  private lastTranslationSec = 0;
  private lastPlayhead = 0;
  private immediateAsrBurst = true;
  private immediateTransBurst = true;
  private pauseStartedAt: number | null = null;
  private pauseVideoSec = 0;
  private lastRewindRecordedAt = 0;
  private dvrAttempted = false;
  private dvrDeadline = 0;
  private initialEdge: number | null = null;
  private autoSeeking = false;
  private hiddenTracks: TextTrack[] = [];
  private media: HTMLMediaElement | null = null;
  private probeWait?: { id: ReturnType<typeof setTimeout>; wake: () => void };
  private hydrateGuard?: ReturnType<typeof setTimeout>;
  private pointerTimer?: ReturnType<typeof setTimeout>;
  private timer: ReturnType<typeof setInterval> | null = null;

  private readonly bridge: MainWorldBridgeClient;
  private readonly sendRuntimeFn: (message: Record<string, unknown>) => Promise<unknown>;
  private readonly nowFn: () => number;
  private readonly decodeAudioFn: (init: Uint8Array, data: Uint8Array) => Promise<Int16Array>;
  private readonly setIntervalFn: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  private readonly clearIntervalFn: (id: ReturnType<typeof setInterval>) => void;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => void;
  private readonly getDocumentTitleFn: () => string;
  private readonly getLocationHrefFn: () => string;
  private readonly getVideoCountFn: () => number;
  private readonly addPointerListenerFn: (handler: (e: Event) => void) => () => void;
  private readonly isIncognitoFn: () => boolean;

  private unsubscribeBridge: (() => void) | null = null;
  private removePointerListener: (() => void) | null = null;
  private onSeekingBound: () => void;
  private onSeekedBound: () => void;
  private onProgressClickBound: (e: Event) => void;
  private onPauseBound: () => void;
  private onPlayBound: () => void;

  private dbg(scope: string, level: string, msg: string): void {
    void this.sendRuntimeFn({ type: "DEBUG_LOG", scope, level, msg }).catch(() => {});
  }

  constructor(settings: PagePublicConfig, adapter: SiteAdapter, ports: TimelinePorts = {}) {
    this.adapter = adapter;
    this.settings = settings;
    this.videoId = adapter.getVideoId();
    this.bridge = ports.bridge ?? defaultBridgeClient;
    this.sendRuntimeFn = ports.sendRuntime ?? defaultSendRuntime;
    this.nowFn = ports.now ?? (() => Date.now());
    this.decodeAudioFn = ports.decodeAudio ?? decodeAudioFragment;
    this.setIntervalFn = ports.scheduleInterval ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn = ports.clearInterval ?? ((id) => clearInterval(id));
    this.setTimeoutFn = ports.scheduleTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn = ports.clearTimeout ?? ((id) => clearTimeout(id));
    this.getDocumentTitleFn = ports.getDocumentTitle ?? (() => (typeof document !== "undefined" ? document.title : ""));
    this.getLocationHrefFn = ports.getLocationHref ?? (() => (typeof location !== "undefined" ? location.href : ""));
    this.getVideoCountFn =
      ports.getVideoCount ?? (() => (typeof document !== "undefined" ? findAllVideos().length : 1));
    this.addPointerListenerFn =
      ports.addPointerListener ??
      ((handler) => {
        if (typeof document === "undefined") return () => {};
        document.addEventListener("pointerup", handler, true);
        return () => document.removeEventListener("pointerup", handler, true);
      });
    this.isIncognitoFn =
      ports.isIncognito ?? (() => Boolean(typeof chrome !== "undefined" && chrome.extension?.inIncognitoContext));

    if (adapter.timeline.bindSingleVideoElement) {
      this.boundVideo = adapter.findVideo();
      this.boundSource = adapter.getVideoSource(this.boundVideo);
    }

    this.dubbing = new TimelineDubbingController({
      synthesize: ({ text, speaker, speed }) =>
        this.sendRuntimeFn({
          type: "SYNTHESIZE_TTS",
          videoId: this.videoId,
          text,
          speaker,
          speed,
        }) as Promise<{ ok?: boolean; audioBase64?: string; mime?: string; error?: string }>,
      dbg: (scope, level, msg) => this.dbg(scope, level, msg),
      onStateChange: () => {
        this.dirty = true;
      },
    });
    this.dubbing.configure(settings);
    this.dubbingStatus = this.dubbing.getStatus();

    this.unsubscribeBridge = this.bridge.onVideoMessage(this.videoId, (m: BridgeFromMainMessage) => {
      if (m.type === "status") {
        this.mse = Boolean(m.mse);
        this.ahead = Math.max(0, Number(m.bufferedAheadSec) || 0);
        this.live = Boolean(m.live);
        this.tracks = m.tracks;
        if (typeof m.directMediaUrl === "string" && m.directMediaUrl) this.directMediaUrl = m.directMediaUrl;
        if (typeof m.hlsUrl === "string" && m.hlsUrl) this.hlsUrl = m.hlsUrl;
      } else if (m.type === "captionMiss") {
        this.dbg("timeline", "warn", "字幕轨未返回可用正文，继续探测同语种轨道与音频缓冲");
      } else if (m.type === "captions" && this.settings.subtitleSource !== "mse" && this.source !== "mse") {
        if (!Array.isArray(m.cues)) return;
        for (const c of m.cues) {
          if (
            Number.isFinite(c.startSec) &&
            c.endSec > c.startSec &&
            typeof c.text === "string" &&
            c.text.length <= 2000
          ) {
            this.raw.set(P.cueIdentity(c), {
              speaker: c.speaker,
              startSec: c.startSec,
              endSec: c.endSec,
              text: c.text,
              language: m.languageCode,
            });
          }
        }
        if (this.source === "native") this.rebuild();
      } else if (
        m.type === "media" &&
        (m.epoch === undefined || m.epoch === this.seekEpoch) &&
        (m.sourceEpoch === undefined || m.sourceEpoch === this.sourceEpoch) &&
        !this.directAudio &&
        !this.decoding &&
        this.nowFn() >= this.stableAt &&
        this.source !== "native"
      ) {
        this.ahead = Math.max(0, Number(m.bufferedAheadSec) || 0);
        this.live = Boolean(m.live);
        if (m.init instanceof Uint8Array && Array.isArray(m.segments)) {
          void this.ingest({
            init: m.init,
            segments: m.segments,
          });
        }
      }
    });

    this.onSeekingBound = () => {
      this.stableAt = Infinity;
      this.dvrAttempted = true;
      this.handleUnbufferedJump(this.adapter.findVideo()?.currentTime || 0, "进度条跳转");
    };
    this.onSeekedBound = () => {
      this.stableAt = this.nowFn() + 300;
      this.autoSeeking = false;
      this.lastPlayhead = this.adapter.findVideo()?.currentTime || 0;
      this.nextPull = this.nextAsr = this.nextTrans = 0;
      this.dirty = true;
      this.tick();
    };
    this.onProgressClickBound = (e: Event) => {
      const target = e.target as Element | null;
      if (
        !target?.closest?.(
          ".ytp-progress-bar-container, .ytp-chapter-container, .vds-time-slider, .vjs-progress-control, .plyr__progress, .jw-slider-time"
        )
      ) {
        return;
      }
      if (this.pointerTimer != null) this.clearTimeoutFn(this.pointerTimer);
      this.pointerTimer = this.setTimeoutFn(() => {
        this.pointerTimer = undefined;
        if (this.stopped) return;
        const v = this.adapter.findVideo();
        if (!v) return;
        if (!this.hasTranslatedAt(v.currentTime) && !this.immediateTransBurst) {
          this.handleUnbufferedJump(v.currentTime, "点击进度条");
        }
      }, 40);
    };
    this.onPauseBound = () => {
      const v = this.adapter.findVideo();
      if (!v || v.ended) return;
      this.paused = true;
      this.pauseStartedAt = this.nowFn();
      this.pauseVideoSec = v.currentTime || 0;
      this.dirty = true;
      this.dbg("timeline", "info", `视频已暂停 (${this.fmtSec(v.currentTime)}) · 补齐前方 15s 后自动休眠`);
      this.tick();
    };
    this.onPlayBound = () => {
      const v = this.adapter.findVideo();
      this.paused = false;
      if (this.pauseStartedAt != null) {
        const durSec = (this.nowFn() - this.pauseStartedAt) / 1000;
        if (durSec >= 3 && durSec <= 120 && !this.isIncognitoFn()) {
          this.emitLearningEvent("pause", this.pauseVideoSec, { durationSec: durSec });
          this.dbg(
            "timeline",
            "info",
            `记录有效暂停重点 (${this.fmtSec(this.pauseVideoSec)} · 停留 ${Math.round(durSec)}s)`
          );
        }
        this.pauseStartedAt = null;
      }
      this.nextPull = this.nextAsr = this.nextTrans = 0;
      this.dirty = true;
      this.dbg("timeline", "info", `视频继续播放 (${this.fmtSec(v?.currentTime || 0)})`);
      this.tick();
    };
  }

  private fmtSec(sec: number): string {
    const s = Math.max(0, Math.floor(sec || 0));
    return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }

  matchesVideo(v: HTMLMediaElement | null): boolean {
    if (!this.adapter.timeline.bindSingleVideoElement) return true;
    if (!v || v !== this.boundVideo) return false;
    const curSource = this.adapter.getVideoSource(v);
    if (this.directAudio) {
      // Allow blob: MSE source swaps (e.g. Twitch), but detect real episode/URL switches on direct http(s) <audio>/<video>
      const curStr = typeof curSource === "string" ? curSource : "";
      const boundStr = typeof this.boundSource === "string" ? this.boundSource : "";
      if (/^https?:\/\//i.test(curStr) && /^https?:\/\//i.test(boundStr) && curStr !== boundStr) {
        return false;
      }
      return true;
    }
    return this.boundSource === curSource;
  }

  probeBackSec(): number {
    return !this.source && this.settings.lookaheadEnabled ? this.settings.lookaheadDelaySec : 0;
  }

  pull(): void {
    if (this.directAudio) {
      void this.pullDirect();
      return;
    }
    this.bridge.pull({
      sourceEpoch: this.sourceEpoch,
      epoch: this.seekEpoch,
      probeBackSec: this.probeBackSec(),
      horizon: this.settings.pretranslateHorizonSec,
      seen: [...this.seen].slice(-600),
    });
    this.nextPull = this.nowFn() + 900;
  }

  private directTried = false;

  private restoreMse(): void {
    this.directAudio = null;
    this.canRestoreMse = false;
    this.resetDirectUpgradeState();
    this.dbg("media", "warn", "直链连续失败，已恢复 MSE");
  }

  async tryDirectUpgrade(candidate?: NonNullable<Timeline["directAudio"]>): Promise<void> {
    this.directTried = true;
    const v = this.adapter.findVideo();
    if (!v || v.seeking || this.live) return;
    const epoch = this.seekEpoch;
    const fromSec = v.currentTime;
    try {
      const result = (await this.sendRuntimeFn({
        type: "FETCH_DIRECT_AUDIO",
        videoId: this.videoId,
        fromSec,
        toSec: fromSec + 1,
      })) as {
        ok: boolean;
        initBase64: string;
        kind?: "hls";
        durationSec?: number;
        isLive?: boolean;
        segments: { startSec: number; endSec: number; dataBase64: string }[];
      };
      if (!candidate && result?.kind === "hls" && result.durationSec && !result.isLive) {
        candidate = { kind: result.kind, durationSec: result.durationSec };
      }
      if (
        !candidate ||
        (Number.isFinite(v.duration) && Math.abs(v.duration - candidate.durationSec) > Math.max(5, v.duration * 0.03))
      )
        return;
      const seg = result?.ok && result.segments.find((s) => s.startSec <= fromSec + 0.25 && s.endSec > fromSec);
      if (!seg) throw new Error();
      const pcm = await this.decodeAudioFn(base64ToBytes(result.initBase64), base64ToBytes(seg.dataBase64));
      if (!pcm.length || seg.startSec + pcm.length / 16000 <= fromSec) throw new Error();
      if (this.stopped || epoch !== this.seekEpoch) return;
      this.canRestoreMse = true;
      this.directAudio = candidate;
      this.resetDirectUpgradeState();
      this.dbg("media", "info", "直链音频解码验证通过，已切换");
    } catch {
      this.dbg("media", "warn", "直链音频验证失败，保留 MSE");
    }
  }

  private async pullDirect(): Promise<void> {
    if (!this.directAudio || this.directPulling || this.decoding || this.stopped) return;
    const v = this.adapter.findVideo();
    if (!v || !Number.isFinite(v.currentTime)) return;
    const now = v.currentTime;
    const horizon = this.effectiveHorizon();
    const duration = this.directAudio.durationSec || (Number.isFinite(v.duration) ? v.duration : now + horizon);
    const fromSec = Math.max(now, this.directPulledUntil);
    const targetEnd = Math.min(duration, now + horizon);
    if (fromSec >= targetEnd - 0.5) {
      this.nextPull = this.nowFn() + 900;
      return;
    }
    const epoch = this.seekEpoch;
    this.directPulling = true;
    this.nextPull = this.nowFn() + 1200;
    const pullWindowSec = this.directPulledUntil > 0 ? 24 : 10;
    try {
      const res = (await this.sendRuntimeFn({
        type: "FETCH_DIRECT_AUDIO",
        videoId: this.videoId,
        fromSec,
        toSec: Math.min(targetEnd, fromSec + pullWindowSec),
      })) as {
        ok?: boolean;
        initBase64?: string;
        segments?: { id: number; discontinuity?: number; startSec: number; endSec: number; dataBase64: string }[];
        durationSec?: number;
        isLive?: boolean;
        error?: string;
      };
      if (this.stopped || epoch !== this.seekEpoch) return;
      if (!res?.ok) throw new Error(res?.error || "直链音频拉取失败");
      if (res.durationSec && res.durationSec > 0) this.directAudio.durationSec = res.durationSec;
      this.live = Boolean(res.isLive);
      const init = base64ToBytes(res.initBase64 || "");
      const segs = (res.segments || []).map((s) => ({
        id: s.id,
        startSec: s.startSec,
        endSec: s.endSec,
        discontinuity: s.discontinuity,
        mime: this.directAudio?.kind,
        data: base64ToBytes(s.dataBase64),
      }));
      if (segs.length) {
        await this.ingest({ init, segments: segs });
        if (this.stopped || epoch !== this.seekEpoch) return;
        let cursor = fromSec;
        let gap = false;
        for (const s of segs) {
          const end = this.decodedRanges.get(s.id);
          if (s.startSec > cursor + 0.25 || end == null) {
            gap = true;
            break;
          }
          cursor = Math.max(cursor, end);
        }
        this.directPulledUntil = cursor;
        if (cursor > fromSec && !gap) {
          this.directEmptyHits = 0;
          delete this.errors.direct;
          this.nextPull = this.nowFn() + (this.directPulledUntil < targetEnd - 0.5 ? 250 : 900);
        } else {
          this.directEmptyHits++;
          this.nextPull = this.nowFn() + Math.min(8000, 1500 * this.directEmptyHits);
        }
      } else {
        this.directEmptyHits++;
        this.nextPull = this.nowFn() + Math.min(8000, 2000 * this.directEmptyHits);
      }
      this.ahead = Math.max(0, this.decodedEnd - (this.adapter.findVideo()?.currentTime || now));
    } catch (e) {
      if (this.stopped || epoch !== this.seekEpoch) return;
      const msg = (e as Error).message || "直链音频拉取失败";
      this.directEmptyHits++;
      this.errors.direct = msg;
      this.dbg("timeline", "error", `直链音频拉取异常: ${msg}`);
      this.nextPull = this.nowFn() + 3000;
    } finally {
      if (epoch === this.seekEpoch) {
        this.directPulling = false;
        if (this.directEmptyHits >= 3 && this.canRestoreMse) {
          this.restoreMse();
        }
      }
    }
  }

  async probe(): Promise<"native" | "mse" | null> {
    const { subtitleSource: source = "auto", sourceLanguage: language = "auto" } = this.settings;
    const start = performance.now();
    const timeout = this.adapter.probeTimeoutMs;
    let retry = 0;
    const hasFuture = () => {
      const now = this.adapter.findVideo()?.currentTime ?? Infinity;
      return this.audio.some((a) => a.startSec <= now + 1.5 && a.startSec + a.pcm.length / 16000 > now + 0.05);
    };
    while (!this.stopped && performance.now() - start < timeout) {
      if (this.adapter.getVideoId() !== this.videoId) return null;
      if (this.adapter.timeline.bindSingleVideoElement && !this.boundVideo) {
        this.boundVideo = this.adapter.findVideo();
        this.boundSource = this.adapter.getVideoSource(this.boundVideo);
      }
      if (
        this.adapter.timeline.bindSingleVideoElement &&
        this.boundVideo &&
        !this.matchesVideo(this.adapter.findVideo())
      )
        return null;
      const elapsed = performance.now() - start;
      if (elapsed >= retry) {
        this.bridge.probe({ source, language, probeBackSec: this.probeBackSec() });
        retry += 650;
      }
      if (this.raw.size && this.adapter.findVideo()) {
        this.dbg("timeline", "info", `探测命中原生字幕 (${this.raw.size} 条原始段)`);
        return "native";
      }
      if (
        this.mse &&
        !this.dvrAttempted &&
        source !== "native" &&
        this.settings.lookaheadEnabled &&
        this.ahead < 1 &&
        this.settings.lookaheadDelaySec > 0 &&
        !P.selectTrack(this.tracks || [], language)
      )
        this.rewindDvr(true);
      if (source !== "native" && this.mse && !this.decoding && !hasFuture() && this.nowFn() >= this.nextPull) {
        this.pull();
      }
      const waiting = source !== "mse" && P.selectTrack(this.tracks || [], language);
      if (hasFuture() && (!waiting || elapsed > 2400)) {
        this.dbg(
          "timeline",
          "info",
          `探测进入 MSE 音频前瞻 (轨道=${(this.tracks || []).length}, 已解码=${this.audio.length}段, 缓冲=+${Math.round(this.ahead)}s)`
        );
        return "mse";
      }
      if (
        this.adapter.timeline.fastProbeExitMs != null &&
        elapsed > this.adapter.timeline.fastProbeExitMs &&
        !waiting &&
        !this.mse
      )
        break;
      await new Promise<void>((wake) => {
        this.probeWait = { id: this.setTimeoutFn(wake, 35), wake };
      });
      this.probeWait = undefined;
    }
    if (hasFuture()) {
      this.dbg("timeline", "info", `探测进入 MSE 音频前瞻 (缓冲=+${Math.round(this.ahead)}s)`);
      return "mse";
    }
    this.dbg(
      "timeline",
      "warn",
      `探测未找到可用原生字幕或 MSE 缓冲 (轨道=${(this.tracks || []).length}, mse=${Boolean(this.mse)})`
    );
    return null;
  }

  private markSeen(id: number) {
    this.seen.add(id);
    if (this.seen.size > 1200) {
      while (this.seen.size > 800) {
        const key = this.seen.keys().next().value!;
        this.seen.delete(key);
        this.decodedRanges.delete(key);
      }
    }
  }
  private async ingest({
    init,
    segments,
  }: {
    init: Uint8Array;
    segments: BridgeMediaSegmentPayload[];
  }): Promise<boolean> {
    const epoch = this.seekEpoch;
    this.decoding = true;
    let decodedCount = 0;
    try {
      for (const s of segments) {
        if (this.stopped || this.source === "native" || epoch !== this.seekEpoch) break;
        if (this.seen.has(s.id) || !Number.isFinite(s.startSec) || !(s.data instanceof Uint8Array)) continue;
        try {
          const pcm = await this.decodeAudioFn(init, s.data);
          if (this.stopped || epoch !== this.seekEpoch) break;
          if (!pcm.length) throw new Error("空音频");
          const duration = pcm.length / 16000;
          const declared = s.endSec - s.startSec;
          const clipped = declared > 0 && duration > declared + 0.08 ? pcm.slice(0, Math.round(declared * 16000)) : pcm;
          if (!clipped.length) throw new Error("无效音频时间");
          const end = s.startSec + clipped.length / 16000;
          if (!this.isIncognitoFn())
            this.dbg(
              "decode",
              Math.abs(duration - declared) > 0.5 ? "warn" : "info",
              JSON.stringify({
                id: s.id,
                epoch,
                sourceEpoch: this.sourceEpoch,
                mime: s.mime,
                start: s.startSec,
                end: s.endSec,
                rate: 16000,
                samples: pcm.length,
                duration,
                ...P.audioFeatures.get(pcm),
              })
            );
          this.markSeen(s.id);
          this.decodeAttempts.delete(s.id);
          this.decodedRanges.set(s.id, declared > 0 && Math.abs(duration - declared) < 0.25 ? s.endSec : end);
          this.audio.push({ startSec: s.startSec, endSec: s.endSec, discontinuity: s.discontinuity, pcm: clipped });
          this.decodedEnd = Math.max(this.decodedEnd, end);
          decodedCount++;
        } catch (err) {
          if (this.stopped || epoch !== this.seekEpoch) break;
          const tries = (this.decodeAttempts.get(s.id) || 0) + 1;
          this.decodeAttempts.set(s.id, tries);
          if (this.decodeAttempts.size > 256) {
            const firstKey = this.decodeAttempts.keys().next().value;
            if (firstKey !== undefined) this.decodeAttempts.delete(firstKey);
          }
          if (tries >= 2 && !this.directAudio) this.markSeen(s.id);
          this.errors.decode = "无法解码此音频片段";
          if (tries === 1) {
            const detail = err instanceof Error && err.message ? ` (${err.message})` : "";
            this.dbg(
              "timeline",
              "warn",
              `音频片段解码失败 #${s.id} @${this.fmtSec(s.startSec)} (${s.data.length}B)${detail}`
            );
          }
        }
      }
      if (!this.decodeAttempts.size) delete this.errors.decode;
      return decodedCount > 0;
    } finally {
      if (epoch === this.seekEpoch) this.decoding = false;
    }
  }

  excerptAround(sec: number, radius = 10) {
    const s = Math.max(0, Number(sec) || 0);
    return this.cues
      .filter((c) => c.endSec >= s - radius && c.startSec <= s + radius)
      .slice(0, 6)
      .map((c) => ({ startSec: c.startSec, endSec: c.endSec, text: c.text || "", translation: c.translation || "" }));
  }

  private emitLearningEvent(type: string, videoSec: number, extra: Record<string, unknown> = {}): void {
    if (this.isIncognitoFn()) return;
    const vid = normalizeCacheVideoId(this.videoId);
    if (!vid) return;
    this.sendRuntimeFn({
      type: "RECORD_LEARNING_EVENT",
      event: {
        type,
        videoId: vid,
        title: this.getDocumentTitleFn() || vid,
        url: cachePageUrl(this.getLocationHrefFn()),
        videoSec,
        excerpt: this.excerptAround(videoSec),
        ...extra,
      },
    }).catch(() => {});
  }

  private handleUnbufferedJump(targetSec: number, reason = "拖动时间轴"): void {
    this.dubbing.onSeek();
    const prevSec = this.lastPlayhead;
    const backDelta = prevSec - targetSec;
    if (
      !this.autoSeeking &&
      !this.isIncognitoFn() &&
      backDelta >= 3 &&
      backDelta <= 30 &&
      this.nowFn() - this.lastRewindRecordedAt > 2500
    ) {
      this.lastRewindRecordedAt = this.nowFn();
      this.emitLearningEvent("rewind", targetSec, { deltaSec: backDelta });
      this.dbg("timeline", "info", `记录回退重听 (${this.fmtSec(prevSec)} → ${this.fmtSec(targetSec)})`);
    }
    this.lastPlayhead = targetSec;
    this.seekEpoch++;
    if (this.stableAt !== Infinity) this.stableAt = this.nowFn() + 300;
    this.audio = [];
    this.jobs = [];
    this.firstPending = this.immediateAsrBurst = true;
    this.transBusy = false;
    this.pendingAsr.clear();
    // Always reset pull cursor on seek (even when landing inside cached subtitles!) so uncached regions ahead still pull
    this.directPulledUntil = 0;
    this.directEmptyHits = 0;
    this.decoding = this.directPulling = false;
    this.decodedRanges.clear();
    this.seen.clear();
    this.decodeAttempts.clear();
    this.decodedEnd = 0;
    this.sendRuntimeFn({ type: "RESET_CONTEXT" }).catch(() => {});
    if (this.hasTranslatedAt(targetSec)) {
      this.nextPull = 0;
      this.dirty = true;
      this.dbg("timeline", "info", `${reason} → ${this.fmtSec(targetSec)}（命中已预译缓存，立即显示）`);
      this.tick();
      return;
    }
    this.audio = [];
    this.jobs = [];
    this.immediateAsrBurst = true;
    this.immediateTransBurst = true;
    this.nextPull = this.nextAsr = this.nextTrans = 0;
    this.current = null;
    this.currentCues = [];
    this.dirty = true;
    this.dbg(
      "timeline",
      "info",
      `命中未缓冲位置 ${this.fmtSec(targetSec)} (${reason}) → 跳转稳定后快译首段，后续恢复成批预译`
    );
    this.notify?.(this);
  }

  private hideNativeTracks(v: HTMLMediaElement | null): void {
    if (!this.adapter.timeline.observeNativeTextTracks || !v?.textTracks) return;
    try {
      for (let i = 0; i < v.textTracks.length; i++) {
        const tt = v.textTracks[i];
        if (tt.mode === "showing" && tt.label !== "PreCue") {
          tt.mode = "hidden";
          if (!this.hiddenTracks.includes(tt)) this.hiddenTracks.push(tt);
        }
      }
    } catch {}
  }

  private bindMedia(v: HTMLMediaElement | null): void {
    if (this.media === v) return;
    if (this.media) {
      this.media.removeEventListener("seeking", this.onSeekingBound);
      this.media.removeEventListener("seeked", this.onSeekedBound);
      this.media.removeEventListener("pause", this.onPauseBound);
      this.media.removeEventListener("play", this.onPlayBound);
    }
    this.media = v;
    if (v) {
      this.paused = Boolean(v.paused && !v.ended);
      this.hideNativeTracks(v);
      v.addEventListener("seeking", this.onSeekingBound);
      v.addEventListener("seeked", this.onSeekedBound);
      v.addEventListener("pause", this.onPauseBound);
      v.addEventListener("play", this.onPlayBound);
    }
  }

  resetDirectUpgradeState(): void {
    this.sourceEpoch++;
    this.seekEpoch++;
    this.pendingAsr.clear();
    this.transBusy = false;
    this.firstPending = this.immediateAsrBurst = true;
    this.nextPull = this.nextAsr = 0;
    this.emptyFailures = 0;
    this.asrPaused = false;
    delete this.errors.direct;
    delete this.errors.decode;
    void this.sendRuntimeFn({ type: "RESET_CONTEXT" }).catch(() => {});
    this.audio = [];
    this.jobs = [];
    this.decoding = this.directPulling = false;
    this.decodedRanges.clear();
    this.seen.clear();
    this.decodeAttempts.clear();
    this.decodedEnd = 0;
    this.directPulledUntil = 0;
    this.directEmptyHits = 0;
  }

  start(source: "native" | "mse", notify: (t: Timeline) => void): void {
    if (this.stopped || this.source) return;
    this.source = source;
    this.notify = notify;
    const key = timelineCacheKey(this.videoId, source, this.settings);
    // A page URL cannot identify one player on a multi-video feed.
    const cacheable = !this.isIncognitoFn() && this.adapter.timeline.isCacheable(this.getVideoCountFn);
    this.cacheKey = cacheable ? key : null;
    this.cache = (cacheable && memoryCaches.get(key)) || { polished: [], covered: [], done: [], asr: new Map() };
    if (cacheable) {
      memoryCaches.delete(key);
      memoryCaches.set(key, this.cache);
      if (memoryCaches.size > 4) memoryCaches.delete(memoryCaches.keys().next().value!);
    }
    if (source === "mse") this.raw = this.cache.asr;
    this.restoredFromCacheCount = this.cache.polished.length;
    this.cacheDirty = false;
    this.persistTimer = null;
    this.cacheHydrating = cacheable && !this.cache.polished.length && !(source === "mse" && this.cache.asr.size);

    if (this.cacheHydrating) {
      this.hydrateGuard = this.setTimeoutFn(() => {
        this.hydrateGuard = undefined;
        if (this.cacheHydrating) {
          this.cacheHydrating = false;
          this.nextAsr = this.nextTrans = 0;
        }
      }, 400);
      this.sendRuntimeFn({ type: "GET_TRANSLATION_CACHE", videoId: this.videoId, cacheKey: key })
        .then((rawRes) => {
          const res = rawRes as {
            entry?: {
              polished?: P.PipelineCue[];
              covered?: [number, number][];
              done?: [number, number][];
              asr?: P.PipelineCue[];
            };
          };
          if (this.stopped || !this.cacheHydrating || this.cacheDirty) return;
          const entry = res?.entry;
          if (entry) {
            if (Array.isArray(entry.polished) && entry.polished.length) {
              this.cache.polished = entry.polished
                .filter((c) => c.translation?.trim())
                .map((c) => ({
                  ...c,
                  id: ++serial,
                  key: c.startSec + "/" + c.translation,
                  alreadyChinese: false,
                  needsTranslation: false,
                }))
                .sort((a, b) => a.startSec - b.startSec);
            }
            if (Array.isArray(entry.covered) && entry.covered.length)
              this.cache.covered = mergeSortedIntervals(entry.covered.slice());
            if (source === "mse") {
              if (Array.isArray(entry.done) && entry.done.length)
                this.cache.done = mergeSortedIntervals(entry.done.slice());
              if (Array.isArray(entry.asr) && entry.asr.length) {
                for (const c of entry.asr) this.cache.asr.set(P.cueIdentity(c), c);
                this.raw = this.cache.asr;
              }
            }
            this.restoredFromCacheCount = this.cache.polished.length;
            this.immediateAsrBurst = !this.hasTranslatedAt(this.adapter.findVideo()?.currentTime || 0);
            this.immediateTransBurst = this.immediateAsrBurst;
            this.dbg("timeline", "info", `命中持久化翻译缓存: ${this.cache.polished.length} 条字幕（刷新免重译）`);
            this.rebuild();
          }
        })
        .catch(() => {})
        .finally(() => {
          if (this.hydrateGuard != null) this.clearTimeoutFn(this.hydrateGuard);
          this.hydrateGuard = undefined;
          this.cacheHydrating = false;
          if (!this.stopped) {
            this.tick();
          }
        });
    }

    this.rebuild();
    this.notify(this);
    if (this.stopped) return;
    this.paused = false;
    this.asrLimit = 2;
    this.asrBackoffMs = 3000;
    this.asrRateLimitUntil = 0;
    this.lastPlayhead = this.adapter.findVideo()?.currentTime || 0;
    this.immediateAsrBurst = !this.hasTranslatedAt(this.lastPlayhead);
    this.immediateTransBurst = this.immediateAsrBurst;
    this.dvrDeadline = this.nowFn() + 8000;
    this.initialEdge = null;

    this.removePointerListener = this.addPointerListenerFn(this.onProgressClickBound);
    const v = this.adapter.findVideo();
    this.bindMedia(v);
    this.dubbing.configure(this.settings);
    this.dubbing.attachVideo(v);
    this.timer = this.setIntervalFn(() => this.tick(), 75);
    this.tick();
  }

  private pendingSave: Promise<boolean> = Promise.resolve(true);

  persistCacheNow(): Promise<boolean> {
    if (this.isIncognitoFn() || !this.cacheKey || !this.cache || !this.cacheDirty) return this.pendingSave;
    this.cacheDirty = false;
    if (this.persistTimer != null) this.clearTimeoutFn(this.persistTimer);
    this.persistTimer = null;
    const entry = {
      videoId: normalizeCacheVideoId(this.videoId),
      title: this.getDocumentTitleFn() || normalizeCacheVideoId(this.videoId),
      url: cachePageUrl(this.getLocationHrefFn()),
      source: this.source,
      polished: this.cache.polished.map(({ startSec, endSec, text, translation, speaker }) => ({
        startSec,
        endSec,
        text,
        translation,
        ...(speaker ? { speaker } : {}),
      })),
      covered: this.cache.covered,
      done: this.source === "mse" ? this.cache.done : [],
      asr: this.source === "mse" ? [...this.cache.asr.values()] : [],
    };
    this.pendingSave = this.sendRuntimeFn({
      type: "SAVE_TRANSLATION_CACHE",
      videoId: this.videoId,
      cacheKey: this.cacheKey,
      entry,
    })
      .then((reply) => Boolean((reply as { ok?: boolean } | null)?.ok))
      .catch(() => false)
      .then((ok) => {
        if (!ok) this.cacheDirty = true;
        return ok;
      });
    return this.pendingSave;
  }

  private schedulePersistCache(): void {
    if (!this.cacheKey) return;
    this.cacheDirty = true;
    if (this.persistTimer != null) return;
    this.persistTimer = this.setTimeoutFn(() => this.persistCacheNow(), 2500);
  }

  updateSettings(patch: Partial<PagePublicConfig> = {}): void {
    Object.assign(this.settings, patch);
    this.dubbing.configure(this.settings);
    this.dubbingStatus = this.dubbing.getStatus();
    this.rebuild();
    this.dirty = true;
  }

  unlockDubbing(): void {
    this.dubbing.unlock();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.probeWait) {
      this.clearTimeoutFn(this.probeWait.id);
      this.probeWait.wake();
      this.probeWait = undefined;
    }
    if (this.pointerTimer != null) this.clearTimeoutFn(this.pointerTimer);
    if (this.hydrateGuard != null) this.clearTimeoutFn(this.hydrateGuard);
    this.pointerTimer = this.hydrateGuard = undefined;
    this.persistCacheNow();
    this.dubbing.stop();
    this.dubbingStatus = null;
    this.removePointerListener?.();
    this.removePointerListener = null;
    this.bindMedia(null);
    for (const tt of this.hiddenTracks) {
      try {
        if (tt.mode === "hidden") tt.mode = "showing";
      } catch {}
    }
    this.hiddenTracks = [];
    if (this.timer != null) {
      this.clearIntervalFn(this.timer);
      this.timer = null;
    }
    this.unsubscribeBridge?.();
    this.unsubscribeBridge = null;
    this.bridge.stop();
  }

  hasTranslatedAt(sec: number): boolean {
    return (
      this.cache.polished.some((c) => c.startSec <= sec + 0.8 && c.endSec > sec) ||
      this.cache.covered.some(([a, b]) => a <= sec + 0.8 && b > sec + 1.0)
    );
  }

  effectiveHorizon(): number {
    const base = this.settings.pretranslateHorizonSec || 45;
    return this.paused ? Math.min(15, base) : base;
  }

  private isCovered(r: P.PipelineCue): boolean {
    const translate =
      this.settings.translationEnabled && !P.isMostlyChineseText(r.text, r.language, this.settings.sourceLanguage);
    if (!translate) return this.segmentedSources.has(P.cueIdentity(r));
    if (!this.cache.covered.some(([a, b]) => a <= r.startSec + 0.05 && b >= r.endSec - 0.05)) return false;
    if (this.translatedSources.has(P.cueIdentity(r))) return true;
    const matches = this.cache.polished.filter(
      (c) => c.translation && c.startSec < r.endSec && c.endSec > r.startSec && (!r.speaker || r.speaker === c.speaker)
    );
    return (
      matches.length > 0 &&
      P.coversTranscript(
        [r],
        matches.map((c) => c.text)
      )
    );
  }

  private recordSpeechPauses(pauses: number[]): void {
    if (!pauses.length) return;
    this.speechPauses.push(...pauses);
    this.speechPauses.sort((a, b) => a - b);
    if (this.speechPauses.length > 600) {
      this.speechPauses.splice(0, this.speechPauses.length - 450);
    }
  }

  private pausesInRange(startSec: number, endSec: number): number[] {
    if (!this.speechPauses.length) return [];
    const out: number[] = [];
    for (const p of this.speechPauses) {
      if (p < startSec) continue;
      if (p > endSec) break;
      out.push(p);
    }
    return out;
  }

  rebuild(): void {
    const rawSorted = [...this.raw.values()].sort((a, b) => a.startSec - b.startSec);
    const hasPolished = this.settings.translationEnabled || this.settings.aiSegmentationEnabled !== false;
    const polished = [
      ...(this.settings.translationEnabled ? this.cache.polished : []),
      ...(this.settings.aiSegmentationEnabled !== false
        ? this.segmented.filter((c) => !this.settings.translationEnabled || c.alreadyChinese)
        : []),
    ];
    const uncovered = hasPolished ? rawSorted.filter((r) => !this.isCovered(r)) : rawSorted;

    const mergedFallback = P.mergeCaptionCues(uncovered);
    const displayFallback =
      this.settings.aiSegmentationEnabled !== false
        ? mergedFallback.flatMap((c) =>
            P.splitLongCueWithPauses(c, this.pausesInRange(c.startSec, c.endSec), {
              maxCjkChars: 26,
              maxLatinChars: 86,
              maxDurationSec: 5.5,
            })
          )
        : mergedFallback;
    const fallback: TimelineCue[] = displayFallback.map((c) => {
      const key = P.cueIdentity(c);
      const chinese = P.isMostlyChineseText(c.text, c.language, this.settings.sourceLanguage);
      return {
        ...c,
        key,
        id: ++serial,
        translation: "",
        alreadyChinese: chinese,
        needsTranslation: this.settings.translationEnabled && !chinese,
      };
    });
    this.cues = [...polished, ...fallback].sort((a, b) => a.startSec - b.startSec);
    this.dirty = true;
  }

  private schedule(now: number): void {
    if (this.decoding || !this.audio.length) return;
    const groups: { start: number; end: number; parts: AudioPart[] }[] = [];
    const reserved = mergeSortedIntervals([
      ...this.cache.done.map(([a, b]): [number, number] => [a, b]),
      ...[...this.jobs, ...this.pendingAsr].map((j) => [j.startSec, j.endSec] as [number, number]),
    ]);
    let filledUntil = -Infinity;
    const free: AudioPart[] = [];
    for (const part of this.audio.sort((a, b) => a.startSec - b.startSec)) {
      const end = part.startSec + part.pcm.length / 16000;
      let cursor = Math.max(part.startSec, filledUntil);
      const add = (to: number) => {
        if (to <= cursor) return;
        const pcm = part.pcm.subarray(
          Math.round((cursor - part.startSec) * 16000),
          Math.round((to - part.startSec) * 16000)
        );
        if (pcm.length) free.push({ ...part, startSec: cursor, pcm });
      };
      for (const [a, b] of reserved) {
        if (b <= cursor) continue;
        if (a >= end) break;
        add(a);
        cursor = b;
      }
      add(end);
      filledUntil = Math.max(filledUntil, end);
    }
    for (const a of free) {
      let g = groups.at(-1);
      if (
        !g ||
        a.startSec > g.end + 0.12 ||
        g.parts[0].discontinuity !== a.discontinuity ||
        reserved.some(([x, y]) => x < a.startSec && y > g!.end)
      ) {
        g = { start: a.startSec, end: a.startSec, parts: [] };
        groups.push(g);
      }
      g.parts.push(a);
      g.end = Math.max(g.end, a.startSec + a.pcm.length / 16000);
    }
    this.audio = [];
    const limit = now + this.effectiveHorizon();
    const keepLimit = now + Math.max(this.settings.pretranslateHorizonSec || 45, this.effectiveHorizon()) + 12;
    const vidDur = this.adapter.findVideo()?.duration;
    for (const g of groups) {
      if ((g.end <= now && g.parts[0].heldAt == null) || g.start > keepLimit || g.end - g.start > 180) continue;
      // Preserve decoded future audio while paused (shrunk horizon) so resuming never loses already-pulled segments!
      if (g.start > limit + 10) {
        this.audio.push(...g.parts);
        continue;
      }
      const eof = !this.live && vidDur != null && Number.isFinite(vidDur) && g.end >= vidDur - 0.2;
      const urgentSec = Math.max(4, (this.lastAsrSec || 0) + 2);
      const mseChunkSec = 20;
      if (
        !eof &&
        g.start > now + urgentSec &&
        g.end - g.start < mseChunkSec &&
        !this.immediateAsrBurst &&
        g === groups.at(-1)
      ) {
        this.audio.push(...g.parts);
        continue;
      }
      const samples = new Int16Array(Math.round((g.end - g.start) * 16000));
      for (const a of g.parts) {
        const offset = Math.round((a.startSec - g.start) * 16000);
        samples.set(a.pcm.subarray(0, samples.length - offset), offset);
      }
      if (samples.every((v) => v === 0)) {
        this.cache.done = insertMergedInterval(this.cache.done, [g.start, g.end]);
        continue;
      }
      let sliceStartSec = g.start;
      let sliceSamples = samples;
      if (this.immediateAsrBurst && g.start < now - 0.5 && g.end > now + 0.5) {
        const trimSec = now - 0.4;
        const trimIdx = Math.max(0, Math.round((trimSec - g.start) * 16000));
        sliceStartSec = trimSec;
        sliceSamples = samples.subarray(trimIdx);
      }
      let tail: number | null = null;
      const cut = (sec: number) => Math.max(0, Math.round((sec - sliceStartSec) * 16000));
      if (this.immediateAsrBurst) {
        const fastJobs = P.segmentFuturePCM(sliceSamples, sliceStartSec, 16000, 4.2, 1.2, {
          rmsThreshold: 90,
          padSec: 0.24,
        });
        const first = fastJobs.find((j) => j.endSec > now || g.parts[0].heldAt != null);
        if (first) {
          const dur = first.endSec - first.startSec;
          // Do not waste fast-start burst on a tiny sliver (<1.2s) right after seek; hold for the next segment.
          if (
            !eof &&
            dur < 1.2 &&
            first.endSec >= g.end - 0.02 &&
            g === groups.at(-1) &&
            this.nowFn() - (g.parts[0].heldAt ??= this.nowFn()) < 300 &&
            g.end - now >= 0.25
          ) {
            this.audio.push(...g.parts);
            continue;
          }
          this.jobs.push({ ...first, heldAt: g.parts[0].heldAt });
          this.immediateAsrBurst = false;
          const restIdx = cut(first.endSec);
          if (restIdx < sliceSamples.length - 1600) {
            this.audio.push({
              discontinuity: g.parts[0].discontinuity,
              startSec: first.endSec,
              pcm: sliceSamples.slice(restIdx),
            });
          }
          continue;
        }
      }
      for (const job of P.segmentFuturePCM(sliceSamples, sliceStartSec, 16000, mseChunkSec, 2.4, {
        rmsThreshold: 90,
        padSec: 0.24,
      })) {
        if (job.endSec <= now) continue;
        if (
          job.startSec >= limit ||
          (!eof &&
            job.startSec > now + urgentSec &&
            job.endSec > g.end - 2.4 &&
            job.endSec - job.startSec < mseChunkSec - 0.1)
        ) {
          tail = job.startSec;
          break;
        }
        this.jobs.push(job);
      }
      if (tail != null)
        this.audio.push({
          discontinuity: g.parts[0].discontinuity,
          startSec: tail,
          pcm: sliceSamples.slice(cut(tail)),
        });
    }
  }

  private async runAsr(now: number): Promise<void> {
    const epoch = this.seekEpoch;
    if (
      this.asrPaused ||
      this.nowFn() < Math.max(this.stableAt, this.asrRateLimitUntil, this.nextAsr) ||
      (this.firstPending && this.pendingAsr.size)
    )
      return;
    this.schedule(now);
    const limit = now + this.effectiveHorizon();
    const keepLimit = now + Math.max(this.settings.pretranslateHorizonSec || 45, this.effectiveHorizon()) + 12;
    // Drop only past or genuinely out-of-window jobs; keep jobs beyond paused horizon for when playback resumes
    this.jobs = this.jobs
      .filter((j) => (j.endSec > now || j.heldAt != null) && j.startSec < keepLimit)
      .sort((a, b) => a.startSec - b.startSec);
    const nextIdx = this.jobs.findIndex((j) => j.startSec < limit);
    if (nextIdx < 0) return;
    const [job] = this.jobs.splice(nextIdx, 1);
    if (job.endSec > limit) {
      const cut = Math.floor((limit - job.startSec) * 16000);
      if (cut < 1600) {
        this.jobs.unshift(job);
        return;
      }
      this.jobs.unshift({ ...job, startSec: limit, pcm: job.pcm.slice(cut) });
      job.pcm = job.pcm.slice(0, cut);
      job.endSec = limit;
    }
    const jobId = ++this.jobSerial;
    this.pendingAsr.add(job);
    const jobPauses = P.extractSpeechPauses(job.pcm, job.startSec, 16000);
    this.recordSpeechPauses(jobPauses);
    try {
      const r = (await this.sendRuntimeFn({
        type: "TRANSCRIBE_PCM_CHUNK",
        videoId: this.videoId,
        jobId,
        epoch,
        sourceEpoch: this.sourceEpoch,
        startSec: job.startSec,
        endSec: job.endSec,
        pcm: pcmToBase64(job.pcm),
      })) as {
        ok?: boolean;
        cues?: P.PipelineCue[];
        asrMs?: number;
        error?: string;
        outcome?: string;
        status?: number;
        retryAfterMs?: number;
      };
      if (this.stopped || epoch !== this.seekEpoch) return;
      if (!r?.ok) throw Object.assign(new Error(r?.error || "转写服务不可用"), r);
      const cues = (r.cues || []).filter((c) => typeof c?.text === "string" && c.text.trim());
      const outcome = r.outcome || (cues.length ? "speech" : "empty_response");
      const key = `${this.sourceEpoch}:${job.startSec.toFixed(2)}-${job.endSec.toFixed(2)}`;
      if (outcome !== "confirmed_silence" && (outcome !== "speech" || !cues.length)) {
        const tries = (this.emptyAttempts.get(key) || 0) + 1;
        this.emptyAttempts.set(key, tries);
        if (this.emptyAttempts.size > 256) this.emptyAttempts.delete(this.emptyAttempts.keys().next().value!);
        this.asrPaused = ++this.emptyFailures >= 3;
        this.errors.asr = this.asrPaused
          ? "连续转写无有效对白，已暂停预译，请切换音源或检查识别配置"
          : "转写未返回有效对白";
        this.dbg("asr", "warn", `job=${jobId} ${outcome} attempt=${tries} ${this.errors.asr}`);
        if (!this.asrPaused && tries < 3) this.jobs.unshift(job);
        this.nextAsr = this.nowFn() + 1000 * tries;
        if (this.asrPaused && this.canRestoreMse) this.restoreMse();
        else if (this.asrPaused && !this.live && this.mse && !this.directAudio && !this.directTried) {
          // Only the background's candidate for this specific document can be used.
          await this.tryDirectUpgrade();
        }
        return;
      }
      this.firstPending = false;
      this.emptyFailures = 0;
      this.emptyAttempts.delete(key);
      if (this.nowFn() >= this.asrRateLimitUntil) {
        this.asrBackoffMs = 3000;
        this.asrLimit = 2;
      }
      this.lastAsrSec = ewmaSec(this.lastAsrSec, (r.asrMs || 0) / 1000);
      this.cache.done = insertMergedInterval(this.cache.done, [job.startSec, job.endSec]);
      for (const c of cues) {
        const startSec =
          c.startSec >= 0 && job.startSec + c.startSec < job.endSec ? job.startSec + c.startSec : job.startSec;
        this.raw.set(P.cueIdentity({ ...c, startSec }), {
          ...c,
          startSec,
          endSec: job.startSec + c.endSec > startSec ? Math.min(job.endSec, job.startSec + c.endSec) : job.endSec,
          asrMs: r.asrMs,
        });
      }
      this.rebuild();
      this.schedulePersistCache();
      if (!this.asrPaused && this.nowFn() >= this.asrRateLimitUntil) delete this.errors.asr;
    } catch (e) {
      if (epoch !== this.seekEpoch || this.stopped) return;
      const msg = (e as Error).message || "";
      const failure = e as { status?: number; retryAfterMs?: number };
      const status = failure.status || Number(msg.match(/\b([45]\d\d)\b/)?.[1]);
      if (status === 429) {
        this.asrLimit = 1;
        this.asrBackoffMs = failure.retryAfterMs || Math.min(30000, Math.max(8000, this.asrBackoffMs * 2));
        this.asrRateLimitUntil = Math.max(this.asrRateLimitUntil, this.nowFn() + this.asrBackoffMs);
        this.jobs.unshift(job);
      } else if (status === 413 && job.pcm.length >= 32000) {
        const cut = job.pcm.length >> 1;
        const mid = job.startSec + cut / 16000;
        this.jobs.unshift(
          { ...job, endSec: mid, pcm: job.pcm.slice(0, cut) },
          { ...job, startSec: mid, pcm: job.pcm.slice(cut) }
        );
      } else if ((!status || status >= 500 || status === 408) && (job.retries || 0) < 2) {
        job.retries = (job.retries || 0) + 1;
        this.jobs.unshift(job);
      } else this.asrPaused = true;
      this.errors.asr =
        msg +
        (this.asrPaused
          ? "，已暂停，请检查配置后重启"
          : status === 429
            ? `，限流等待 ${Math.ceil(this.asrBackoffMs / 1000)}s`
            : "");
      this.dbg("asr", "error", `job=${jobId} ${this.errors.asr}`);
      this.nextAsr = this.nowFn() + (status === 429 ? this.asrBackoffMs : 1000 * (job.retries || 1));
    } finally {
      this.pendingAsr.delete(job);
    }
  }

  private async runTranslation(now: number): Promise<void> {
    const aiSegOn = this.settings.aiSegmentationEnabled !== false;
    if (!this.settings.translationEnabled && !aiSegOn) return;
    const epoch = this.seekEpoch;
    const horizon = this.effectiveHorizon();
    const native = this.source === "native";
    let limit = now + (native ? horizon + 12 : Math.min(horizon, Math.max(this.ahead, 4)));
    for (const job of this.pendingAsr) if (job.endSec > now) limit = Math.min(limit, job.startSec);
    const candidates = [...this.raw.values()]
      .filter((r) => r.endSec > now && r.startSec < limit && !this.isCovered(r))
      .sort((a, b) => a.startSec - b.startSec);
    if (!candidates.length) return;

    const rawSorted: P.PipelineCue[] = [];
    const segOnlyRows: P.PipelineCue[] = [];
    const canTranslate = this.settings.translationEnabled && this.settings.sourceLanguage !== "zh";
    for (const row of candidates) {
      const isZh = P.isMostlyChineseText(row.text, row.language, this.settings.sourceLanguage);
      if (canTranslate && !isZh) {
        if (segOnlyRows.some((r) => r.endSec - r.startSec > 5 || r.text.length > 26)) break;
        segOnlyRows.length = 0;
        rawSorted.push(row);
      } else {
        if (rawSorted.length) break;
        if (aiSegOn) segOnlyRows.push(row);
      }
    }

    const segmentOnly = rawSorted.length === 0;
    const activeRows = segmentOnly ? segOnlyRows : rawSorted;
    if (!activeRows.length) return;
    if (segmentOnly) {
      // Only invoke AI segmentation when Chinese/original-only captions contain a genuinely long/unsegmented chunk
      const needsSeg = activeRows.some((r) => {
        const dur = r.endSec - r.startSec;
        const cjk = P.isMostlyChineseText(r.text, r.language, this.settings.sourceLanguage);
        return dur > 5.0 || r.text.length > (cjk ? 26 : 80);
      });
      if (!needsSeg) return;
    }

    const lastEnd = activeRows.reduce((end, row) => Math.max(end, row.endSec), 0);
    const available = this.source === "mse" ? this.ahead : lastEnd - now;
    const budget = P.batchBudget(Math.min(horizon, available), {
      burst: this.immediateTransBurst,
      asrSec: this.lastAsrSec,
      translationSec: this.lastTranslationSec,
    });
    const duration = this.directAudio?.durationSec || this.adapter.findVideo()?.duration;
    const atEnd =
      !this.live &&
      duration != null &&
      Number.isFinite(duration) &&
      duration > 0 &&
      now + horizon >= duration &&
      (native
        ? lastEnd >= duration - 1
        : this.decodedEnd >= duration - 0.6 &&
          !this.jobs.length &&
          !this.pendingAsr.size &&
          !this.decoding &&
          !this.audio.length);
    const asrSilenceAhead =
      !native &&
      this.cache.done.some(([a, b]) => a <= lastEnd + 0.3 && b >= lastEnd + 3.0) &&
      ![...this.raw.values()].some((r) => r.startSec >= lastEnd - 0.05 && r.startSec < lastEnd + 3.0);
    const mseLongChunkApproaching =
      !native &&
      lastEnd - activeRows[0].startSec >= 12 &&
      activeRows[0].startSec - now <= Math.max(budget.urgentSec, 10);
    const drain = atEnd || asrSilenceAhead || mseLongChunkApproaching;
    const lead = activeRows[0].startSec - now;
    if (!drain && !budget.burst && lead > budget.refillSec) return;
    const batch = P.planSemanticBatch(activeRows, now, budget, drain);
    if (!batch) return;
    const { spans, preview } = batch;
    const batchStart = spans[0].startSec;
    const batchEnd = Math.max(...spans.map((s) => s.endSec));
    const batchPauses = this.pausesInRange(batchStart, batchEnd);
    const fast = Boolean(budget.burst || (batch.urgent && batchEnd - batchStart <= 10));
    this.immediateTransBurst = false;
    this.transBusy = true;
    try {
      const compact = ({ startSec, endSec, text, speaker, language, asrMs }: P.PipelineCue) => ({
        startSec,
        endSec,
        text,
        speaker,
        ...(language ? { language } : {}),
        asrMs,
      });
      const r = (await this.sendRuntimeFn(
        segmentOnly
          ? {
              type: "RESEGMENT_ONLY_BATCH",
              videoId: this.videoId,
              spans: spans.map(compact),
              preview: preview.map(compact),
              pauses: batchPauses,
              alreadyChinese: P.isMostlyChineseText(spans[0].text, spans[0].language, this.settings.sourceLanguage),
            }
          : {
              type: "RESEGMENT_TRANSLATE_BATCH",
              videoId: this.videoId,
              spans: spans.map(compact),
              preview: preview.map(compact),
              pauses: batchPauses,
              fast,
            }
      )) as { ok?: boolean; cues?: P.PipelineCue[]; latencyMs?: number; error?: string };
      if (this.stopped || epoch !== this.seekEpoch) return;
      if (!r?.ok) {
        throw new Error(r?.error || (segmentOnly ? "AI 智能断句不可用" : "语义断句预译不可用"));
      }
      this.lastTranslationSec = ewmaSec(this.lastTranslationSec, (r.latencyMs || 0) / 1000);
      const results = (r.cues || []).filter(
        (c) => c.text && c.endSec > c.startSec && (segmentOnly || c.translation?.trim())
      );
      if (
        !results.length ||
        !P.coversTranscript(
          spans,
          results.map((c) => c.text)
        ) ||
        spans.some(
          (s) =>
            s.speaker && !results.some((c) => c.speaker === s.speaker && c.startSec < s.endSec && c.endSec > s.startSec)
        )
      ) {
        throw new Error("返回的字幕未完整覆盖原文，保留未译原句");
      }
      for (const s of spans) {
        if (segmentOnly) this.segmentedSources.add(P.cueIdentity(s));
        else {
          this.translatedSources.add(P.cueIdentity(s));
          this.cache.covered = insertMergedInterval(this.cache.covered, [s.startSec, s.endSec]);
        }
      }
      for (const c of results) {
        (segmentOnly ? this.segmented : this.cache.polished).push({
          ...c,
          id: ++serial,
          key: P.cueIdentity(c),
          alreadyChinese: Boolean(c.alreadyChinese),
          needsTranslation: false,
        });
      }
      this.cache.polished.sort((a, b) => a.startSec - b.startSec);
      this.rebuild();
      this.schedulePersistCache();
      delete this.errors.translation;
    } catch (e) {
      if (epoch !== this.seekEpoch || this.stopped) return;
      const msg = (e as Error).message || "";
      this.errors.translation = msg;
      this.dbg("translate", "error", `${segmentOnly ? "AI 断句异常" : "批量预译异常"}: ${msg}`);
      this.nextTrans = this.nowFn() + 3000;
    } finally {
      if (epoch === this.seekEpoch) this.transBusy = false;
    }
  }

  dvrOffset(v: HTMLMediaElement | null): number {
    if (this.source === "native" || !(this.live || v?.duration === Infinity || this.adapter.isLive(v))) return 0;
    const requested = (this.settings.lookaheadEnabled && this.settings.lookaheadDelaySec) || 6;
    return P.dvrBackSec(v, requested, this.ahead);
  }

  rewindDvr(auto = false): boolean {
    const v = this.adapter.findVideo();
    const back = this.dvrOffset(v);
    if (!v || !back || !this.matchesVideo(v) || this.stopped) return false;
    if (auto && !this.adapter.timeline.allowAutoDvrRewind(v)) {
      const ranges = v.seekable;
      const edge = ranges.end(ranges.length - 1);
      this.initialEdge ??= edge;
      if (ranges.start(0) === 0 && edge <= this.initialEdge + 0.1) return false;
    }
    this.dvrAttempted = true;
    this.autoSeeking = auto;
    const target = v.currentTime - back;
    try {
      v.currentTime = target;
      this.nextPull = 0;
      this.dirty = true;
      if (v.seeking || Math.abs(v.currentTime - target) < 0.5) return true;
    } catch {}
    this.autoSeeking = false;
    return false;
  }

  tick(): void {
    this.lastTickWallMs = this.nowFn();
    const v = this.adapter.findVideo();
    if (
      !v ||
      !Number.isFinite(v.currentTime) ||
      this.stopped ||
      this.adapter.getVideoId() !== this.videoId ||
      !this.matchesVideo(v) ||
      this.adapter.isAdShowing()
    ) {
      if (this.current || this.currentCues.length) {
        this.current = null;
        this.currentCues = [];
        this.notify?.(this);
      }
      return;
    }
    this.bindMedia(v);
    this.hideNativeTracks(v);
    this.paused = Boolean(v.paused && !v.ended);
    const now = v.currentTime;
    const wall = this.nowFn();
    if (
      !this.dvrAttempted &&
      wall <= this.dvrDeadline &&
      this.settings.lookaheadEnabled &&
      this.settings.lookaheadDelaySec > 0 &&
      this.rewindDvr(true)
    ) {
      return;
    }
    if (!v.seeking && Math.abs(now - this.lastPlayhead) > 2.2) {
      this.handleUnbufferedJump(now, "时间跳跃");
    }
    this.lastPlayhead = now;
    let translatedEnd = now;
    for (const c of this.cues) {
      if (c.endSec <= now) continue;
      if (
        c.startSec > translatedEnd + 0.05 ||
        (this.settings.translationEnabled && !c.translation && !c.alreadyChinese)
      )
        break;
      translatedEnd = Math.max(translatedEnd, c.endSec);
    }
    if (this.directAudio) {
      this.ahead = Math.max(0, this.decodedEnd - now);
    }
    const needMoreWhilePaused = translatedEnd - now < this.effectiveHorizon();
    const stable = !v.seeking && wall >= this.stableAt;
    if (
      stable &&
      !this.asrPaused &&
      this.source === "mse" &&
      wall >= this.nextPull &&
      !this.decoding &&
      !this.directPulling &&
      (!this.paused || needMoreWhilePaused)
    ) {
      this.pull();
    }
    let asrCoveredEnd = translatedEnd;
    if (this.source === "mse") {
      // cache.done is kept sorted & merged via insertMergedInterval — no per-tick sort needed!
      for (const [a, b] of this.cache.done) {
        if (b <= asrCoveredEnd) continue;
        if (a <= asrCoveredEnd + 1.5) asrCoveredEnd = Math.max(asrCoveredEnd, b);
        else break;
      }
      for (const r of this.raw.values()) {
        if (r.endSec > asrCoveredEnd && r.startSec <= asrCoveredEnd + 1.5) {
          asrCoveredEnd = Math.max(asrCoveredEnd, r.endSec);
        }
      }
    }
    const effectiveAsrLimit = this.lastAsrSec <= 0 || asrCoveredEnd - now >= 15 ? 1 : this.asrLimit;
    if (stable && !this.cacheHydrating && (!this.paused || needMoreWhilePaused)) {
      if (
        this.source === "mse" &&
        this.pendingAsr.size < effectiveAsrLimit &&
        wall >= Math.max(this.nextAsr, this.asrRateLimitUntil)
      ) {
        void this.runAsr(now);
      }
      if (!this.transBusy && wall >= this.nextTrans) {
        void this.runTranslation(now);
      }
    }
    this.dubbing.sync(this.cues, v, now, this.paused);
    this.dubbingStatus = this.dubbing.getStatus();
    if (this.dubbingStatus?.error) this.errors.dubbing = this.dubbingStatus.error;
    else delete this.errors.dubbing;
    const activeCues = P.activeCuesAt(this.cues, now, 2);
    const current = activeCues.at(-1) ?? null;
    const cuesChanged =
      current !== this.current ||
      activeCues.length !== this.currentCues.length ||
      activeCues.some((c, i) => c !== this.currentCues[i]);
    if (cuesChanged || this.dirty || wall > this.nextStatus) {
      this.currentCues = activeCues;
      this.current = current;
      this.error = Object.values(this.errors)[0] || "";
      this.dvr = this.dvrOffset(v);
      const pausePrefix = this.paused ? "已暂停 · " : "";
      const cacheTag = this.restoredFromCacheCount ? " · 本地缓存" : "";
      const dubTag = this.dubbingStatus?.enabled
        ? this.dubbingStatus.needsUnlock
          ? " · 点击视频激活配音"
          : this.dubbingStatus.mode === "mute"
            ? " · 配音(静音原声)"
            : " · 配音(压低原声)"
        : "";
      const srcLabel =
        this.source === "native"
          ? "原生字幕"
          : this.directAudio
            ? this.directAudio.kind === "mp3"
              ? `播客音频前瞻(MP3) · 缓冲 +${Math.round(this.ahead)}s`
              : `直链音频前瞻(${this.directAudio.kind.toUpperCase()}) · 缓冲 +${Math.round(this.ahead)}s`
            : "MSE 前瞻 · 缓冲 +" + Math.round(this.ahead) + "s";
      this.status =
        pausePrefix +
        srcLabel +
        (this.settings.translationEnabled
          ? " · 已预译 +" +
            Math.round(translatedEnd - now) +
            "s · " +
            this.settings.translationModel +
            cacheTag +
            dubTag
          : " · 仅原文");
      this.notify?.(this);
      this.dirty = false;
      this.nextStatus = wall + 700;
    }
  }
}
