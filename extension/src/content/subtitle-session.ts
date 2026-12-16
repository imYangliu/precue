import { cachePageUrl } from "../adapters/dom.ts";
/**
 * Unified page-side subtitle playback session.
 * Collapses the 3 previously interleaved playback modes in content/index.tsx:
 *   1. `timeline`      — Native captions / MSE / direct audio pre-translation Timeline
 *   2. `capture_track` — Long-delay tabCapture batched subtitle track (>=15s lookahead)
 *   3. `capture_live`  — Real-time / short-delay tabCapture via SubtitleScheduler + VideoDelayController
 *
 * Also absorbs the former shallow TimelineController and exposes a single normalized
 * SubtitleViewModel projection for both OverlayRoot and Document PiP.
 */
import { normalizeCacheVideoId, type SiteAdapter } from "../adapters/index.ts";
import {
  alignedStats,
  SubtitleScheduler,
  type ScheduledSegment,
  type TelemetrySummary,
} from "../shared/lookahead-core.ts";
import { activeCuesAt } from "../shared/subtitle-pipeline.ts";
import type { LookaheadSettings, PagePublicConfig, StreamEvent } from "../shared/types.ts";
import { defaultSendRuntime } from "./runtime-port.ts";
import { defaultBridgeClient, type MainWorldBridgeClient } from "./bridge-client.ts";
import { Timeline, type TimelinePorts } from "./timeline.ts";
import type { OverlaySegment } from "./ui/types.ts";
import { VideoDelayController } from "./video-delay.ts";

export type PlaybackMode = "idle" | "timeline" | "capture_live" | "capture_track";

export interface CaptureCue extends OverlaySegment {
  startSec: number;
  endSec: number;
  offset: number;
}

export interface CaptureBatchMessage {
  type: "CAPTURE_BATCH_OPEN" | "CAPTURE_BATCH_CUES";
  batchId: string;
  delay?: number;
  cues?: CaptureCue[];
  replace?: [number, number];
}

export interface OverlayStateMessage {
  active?: boolean;
  sessionId?: string;
  source?: "native" | "mse" | "capture";
  videoId?: string;
  directAudio?: { kind: "mp4" | "hls" | "mp3" | "ts"; durationSec: number };
  config?: PagePublicConfig | (LookaheadSettings & { avOffsetMs?: number });
}

export interface VideoDelayLike {
  displayedMediaTime?:number|null;
  audioReadableMs?:number|null;
  seekInBuffer?:(sec:number)=>boolean;
  rejectShortSeek?:(sec:number)=>void;
  readonly pausedAt: number | null;
  readonly video: HTMLVideoElement | null;
  avOffsetMs: number;
  clock(wallMs: number): number;
  getPlaybackWallMs(): number;
  configure(delaySec: number, avOffsetMs?: number): void;
  fail(reason: string): void;
  restart(flush?: boolean): void;
  discover(): void;
  stop(): void;
}

export interface SubtitleSessionPorts {
  bridge?: MainWorldBridgeClient;
  sendRuntime?: (message: Record<string, unknown>) => Promise<unknown>;
  now?: () => number;
  scheduleInterval?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval?: (id: ReturnType<typeof setInterval>) => void;
  getDocumentTitle?: () => string;
  getLocationHref?: () => string;
  videoDelay?: VideoDelayLike;
  timelinePorts?: TimelinePorts;
  onChange?: () => void;
}

export interface SubtitleViewModel {
  mode: PlaybackMode;
  visible: boolean;
  active: boolean;
  dismissed: boolean;
  showBar: boolean;
  gap: boolean;
  dotClass: string;
  statusText: string;
  error: string;
  hasTimeline: boolean;
  delayMs: number;
  dubEnabled: boolean;
  dubMode: "duck" | "mute";
  dvrSec: number;
  recentSegments: OverlaySegment[];
  partial: { id?: number | string; text: string; translation: string } | null;
  placeholderText: string | null;
  segments: OverlaySegment[];
  stats: TelemetrySummary | null;
  align: LookaheadSettings["lookaheadAlign"];
}

interface CaptureTrackState {
  id: string;
  cues: CaptureCue[];
  current: CaptureCue | null;
  currentCues: CaptureCue[];
  dirty: boolean;
  exportBase: number;
}

export class SubtitleSession {
  readonly adapter: SiteAdapter;
  readonly bridge: MainWorldBridgeClient;

  active = false;
  dismissed = false;
  wsConnected = false;
  asrStatus = "idle";
  speaking = false;
  error = "";
  cacheHitRate: number | null = null;
  segments: OverlaySegment[] = [];
  partial: { id?: number | string; text: string; translation: string } | null = null;
  stats: TelemetrySummary | null = null;

  private readonly sendRuntimeFn: (message: Record<string, unknown>) => Promise<unknown>;
  private readonly nowFn: () => number;
  private readonly setIntervalFn: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  private readonly clearIntervalFn: (id: ReturnType<typeof setInterval>) => void;
  private readonly getDocumentTitleFn: () => string;
  private readonly getLocationHrefFn: () => string;
  private readonly timelinePorts: TimelinePorts;
  private onChangeFn: () => void;

  private generation = 0;
  private starting = false;
  private probedTimeline: Timeline | null = null;
  private activeTimeline: Timeline | null = null;
  private captureId: string | undefined;
  private captureTrack: CaptureTrackState | null = null;
  private visibleFrom = 0;
  private surfaceLive = false;
  private liveCaptionExpiry = 0;
  private config: LookaheadSettings & { avOffsetMs?: number } = {
    lookaheadEnabled: false,
    lookaheadDelaySec: 5,
    lookaheadAlign: "start",
    avOffsetMs: 0,
  };
  private buffer: { bufferedSec: number; targetSec: number } | null = null;
  private audioBuffer: { bufferedSec?: number; targetSec?: number } | null = null;
  private fallbackReason = "";
  private tickTimer: ReturnType<typeof setInterval> | undefined;

  private readonly scheduler: SubtitleScheduler;
  private configuredDelay=0;
  private readonly videoDelay: VideoDelayLike;

  constructor(adapter: SiteAdapter, ports: SubtitleSessionPorts = {}) {
    this.adapter = adapter;
    this.bridge = ports.bridge ?? defaultBridgeClient;
    this.sendRuntimeFn = ports.sendRuntime ?? defaultSendRuntime;
    this.nowFn = ports.now ?? (() => Date.now());
    this.setIntervalFn = ports.scheduleInterval ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn = ports.clearInterval ?? ((id) => clearInterval(id));
    this.getDocumentTitleFn = ports.getDocumentTitle ?? (() => (typeof document !== "undefined" ? document.title : ""));
    this.getLocationHrefFn = ports.getLocationHref ?? (() => (typeof location !== "undefined" ? location.href : ""));
    this.onChangeFn = ports.onChange ?? (() => {});
    this.timelinePorts = {
      bridge: this.bridge,
      sendRuntime: this.sendRuntimeFn,
      now: this.nowFn,
      getDocumentTitle: this.getDocumentTitleFn,
      getLocationHref: this.getLocationHrefFn,
      ...ports.timelinePorts,
    };

    this.scheduler = new SubtitleScheduler((seg: ScheduledSegment) => {
      this.segments.push(seg as unknown as OverlaySegment);
      this.touchLiveCaption();
      if (this.segments.length > 500) {
        this.segments.shift();
        this.visibleFrom = Math.max(0, this.visibleFrom - 1);
      }
      this.notifyChange();
    });

    this.videoDelay =
      ports.videoDelay ??
      new VideoDelayController({
        adapter,
        sync: (action, delaySec) => {
          if (action === "seek_in_buffer" || action === "start" || action === "flush") {
            const effective = action === "seek_in_buffer" ? delaySec! : this.configuredDelay;
            this.scheduler.configure(effective, this.config.lookaheadAlign);
            this.audioBuffer = null;
            if (this.captureTrack) this.tickCaptureTrack();
          }
          this.sendRuntimeFn({ type: "MEDIA_SYNC", action, ...(delaySec != null ? { delaySec } : {}) }).catch(() => {});
        },
        onBuffer: (bufferedSec, targetSec) => {
          this.buffer = bufferedSec < targetSec ? { bufferedSec, targetSec } : null;
          this.notifyChange();
        },
        onFallback: (reason) => {
          this.fallbackReason = reason;
          this.setDelay(0);
        },
        onFlush: () => {
          this.resetCaptureTrack();
          this.scheduler.clear();
          this.liveCaptionExpiry = 0;
          this.visibleFrom = this.segments.length;
          this.partial = null;
          this.audioBuffer = null;
          this.notifyChange();
        },
      });
  }

  setOnChange(fn: () => void): void {
    this.onChangeFn = fn;
  }

  private notifyChange(): void {
    this.onChangeFn();
  }

  // --- Mode & diagnostic getters (also compatible with globalThis.PanSubTimeline E2E hooks) ---

  get mode(): PlaybackMode {
    if (!this.active) return "idle";
    if (this.activeTimeline) return "timeline";
    if (this.captureTrack) return "capture_track";
    return "capture_live";
  }

  get current(): Timeline | null {
    return this.probedTimeline;
  }

  get timeline(): Timeline | null {
    return this.activeTimeline;
  }

  get delayMs(): number {
    return this.scheduler.delayMs;
  }

  get lookaheadConfig(): LookaheadSettings & { avOffsetMs?: number } {
    return this.config;
  }

  currentId(): string {
    return this.adapter.getVideoId();
  }

  video(): HTMLMediaElement | null {
    return this.adapter.findVideo();
  }

  player(): HTMLElement | null {
    return this.adapter.findPlayer();
  }

  normalizeCacheVideoId(id: string): string {
    return normalizeCacheVideoId(id);
  }

  excerptAround(sec: number) {
    return (this.activeTimeline || this.probedTimeline)?.excerptAround(sec) || [];
  }

  // --- Timeline probe / start / stop lifecycle (replaces shallow TimelineController) ---

  async probe(settings: PagePublicConfig) {
    this.stop();
    const t = (this.probedTimeline = new Timeline(settings, this.adapter, this.timelinePorts));
    let source;
    try {
      source = await t.probe();
      if (source && !t.stopped && this.adapter.bridge.sendFinishProbe) this.bridge.finishProbe(source);
    } catch (err) {
      if (t === this.probedTimeline) this.stop();
      throw err;
    }
    if (t.stopped || t !== this.probedTimeline) return { source: null, videoId: t.videoId };
    const directCandidate =
      source !== "native" && settings.subtitleSource !== "native" && (t.directMediaUrl || t.hlsUrl)
        ? { ...(t.directMediaUrl ? { mediaUrl: t.directMediaUrl } : {}), ...(t.hlsUrl ? { hlsUrl: t.hlsUrl } : {}) }
        : undefined;
    if (!source) this.stop();
    return {
      source,
      videoId: t.videoId,
      bufferedAheadSec: t.ahead,
      audioTrack: Array.from(
        (
          this.adapter.findVideo() as
            | (HTMLMediaElement & { audioTracks?: ArrayLike<{ enabled: boolean; label: string }> })
            | null
        )?.audioTracks || []
      ).find((x) => x.enabled)?.label,
      live: t.live,
      ...(!source && t.tracks?.length ? { trackCount: t.tracks.length } : {}),
      ...(directCandidate ? { directCandidate } : {}),
      preferCapture: Boolean(!source && this.adapter.timeline.preferCaptureOnProbeMiss && this.adapter.findVideo()),
    };
  }

  start(
    source: "native" | "mse",
    videoId: string,
    notify?: (t: Timeline) => void,
    options?: { directAudio?: { kind: "mp4" | "hls" | "mp3" | "ts"; durationSec: number }; config?: PagePublicConfig }
  ): boolean {
    if (options?.directAudio && (!this.probedTimeline || this.probedTimeline.stopped) && options.config) {
      this.probedTimeline = new Timeline(options.config, this.adapter, this.timelinePorts);
      this.probedTimeline.directAudio = options.directAudio;
    }
    if (
      !this.probedTimeline ||
      this.probedTimeline.stopped ||
      this.probedTimeline.videoId !== videoId ||
      videoId !== this.adapter.getVideoId() ||
      (this.adapter.timeline.bindSingleVideoElement && !this.probedTimeline.matchesVideo(this.adapter.findVideo()))
    ) {
      this.stop();
      return false;
    }
    if (this.probedTimeline.source) return this.probedTimeline.source === source;
    if (options?.directAudio && !this.probedTimeline.directAudio) {
      void this.probedTimeline.tryDirectUpgrade(options.directAudio);
    }
    const listener = notify ?? ((t: Timeline) => this.paintTimeline(t));
    const timeline = this.probedTimeline;
    try {
      timeline.start(source, listener);
      return !timeline.stopped;
    } catch (err) {
      if (this.probedTimeline === timeline) this.stop();
      throw err;
    }
  }

  stop(): void {
    ++this.generation;
    if (this.starting || this.activeTimeline) this.active = false;
    this.starting = false;
    if (this.activeTimeline !== this.probedTimeline) this.activeTimeline?.stop();
    this.probedTimeline?.stop();
    this.probedTimeline = null;
    this.activeTimeline = null;
  }

  discardProbe(): void {
    if (!this.activeTimeline) this.stop();
  }

  private paintTimeline(t: Timeline): void {
    this.activeTimeline = t;
    this.segments = t.hiddenBefore ? t.cues.filter((c) => c.endSec > t.hiddenBefore) : t.cues;
    this.error = t.error;
    this.notifyChange();
  }

  updateTimelineConfig(patch: Partial<PagePublicConfig>): void {
    if (!this.activeTimeline) return;
    this.activeTimeline.updateSettings(patch);
    this.notifyChange();
  }

  unlockDubbing(): void {
    (this.activeTimeline || this.probedTimeline)?.unlockDubbing();
  }

  toggleDubbing(): void {
    if (!this.activeTimeline) return;
    this.unlockDubbing();
    const next = !this.activeTimeline.settings?.videoDubbingEnabled;
    this.activeTimeline.updateSettings({ videoDubbingEnabled: next });
    this.notifyChange();
    this.sendRuntimeFn({ type: "SET_VIDEO_DUBBING", enabled: next }).catch(() => {});
  }

  toggleDubbingMode(): void {
    if (!this.activeTimeline) return;
    this.unlockDubbing();
    const nextMode = this.activeTimeline.settings?.videoDubbingMode === "mute" ? "duck" : "mute";
    this.activeTimeline.updateSettings({ videoDubbingMode: nextMode });
    this.notifyChange();
    this.sendRuntimeFn({ type: "SET_VIDEO_DUBBING", mode: nextMode }).catch(() => {});
  }

  rewindDvr(): void {
    this.activeTimeline?.rewindDvr();
  }

  // --- Unified capture / delay / track scheduling ---

  setSurfaceLive(live: boolean): void {
    this.surfaceLive = live;
  }

  touchLiveCaption(): void {
    if (this.surfaceLive && this.adapter.overlay.liveCaptionExpiryMs > 0) {
      this.liveCaptionExpiry = this.videoDelay.clock(this.nowFn()) + this.adapter.overlay.liveCaptionExpiryMs;
    }
  }

  clearLiveCaptionExpiry(): void {
    this.liveCaptionExpiry = 0;
  }

  checkLiveCaptionExpiry(): boolean {
    if (this.liveCaptionExpiry && !this.activeTimeline && this.videoDelay.clock(this.nowFn()) >= this.liveCaptionExpiry) {
      this.liveCaptionExpiry = 0;
      this.partial = null;
      this.notifyChange();
      return true;
    }
    return false;
  }

  private resetCaptureTrack(): void {
    if (!this.captureTrack) return;
    this.captureTrack = null;
    this.visibleFrom = this.segments.length;
    this.liveCaptionExpiry = 0;
    this.partial = null;
  }

  seekRelative(v:HTMLMediaElement,delta:number) {
    const displayed=this.videoDelay.displayedMediaTime ?? v.currentTime;
    const target=Math.max(0, Math.min(Number.isFinite(v.duration) ? v.duration : Infinity, displayed+delta));
    if (!this.videoDelay.seekInBuffer?.(target)) v.currentTime=target;
    this.tickTimelineNow();
  }

  acceptCaptureBatch(message: CaptureBatchMessage): void {
    if (this.activeTimeline || !this.active || this.configuredDelay < 15) return;
    if (message.type === "CAPTURE_BATCH_OPEN") {
      if ((message.delay || 0) !== this.configuredDelay) return;
      this.scheduler.clear();
      this.partial = null;
      this.liveCaptionExpiry = 0;
      this.visibleFrom = this.segments.length;
      this.captureTrack = {
        id: message.batchId,
        cues: [],
        current: null,
        currentCues: [],
        dirty: false,
        exportBase: this.segments.at(-1)?.endSec || 0,
      };
      this.notifyChange();
      return;
    }
    const track = this.captureTrack;
    if (!track || track.id !== message.batchId) return;
    if (message.replace) {
      const [start, end] = message.replace;
      track.cues = track.cues.filter((c) => c.startSec < start - 0.001 || c.startSec >= end - 0.001);
    }
    for (const c of message.cues || []) {
      if (!Number.isFinite(c.startSec) || !(c.endSec > c.startSec) || !Number.isFinite(c.offset)) continue;
      track.cues.push({
        ...c,
        key: track.id + "/" + c.startSec + "/" + (c.speaker || "") + "/" + c.text,
        timestamp: c.startSec,
      });
    }
    track.cues.sort((a, b) => a.startSec - b.startSec);
    track.dirty = true;
    if (message.replace && (message.cues || []).some((c) => c.translation)) this.error = "";
    this.tickCaptureTrack();
  }

  tickCaptureTrack(): void {
    const track = this.captureTrack;
    const now = this.videoDelay.getPlaybackWallMs() / 1000;
    if (!track || !Number.isFinite(now)) return;
    const current = activeCuesAt(track.cues, now, 2);
    if (
      !track.dirty &&
      current.length === track.currentCues.length &&
      current.every((c, i) => c === track.currentCues[i])
    )
      return;
    track.currentCues = current;
    track.current = current.at(-1) ?? null;
    track.dirty = false;
    const previous = this.segments.slice(0, this.visibleFrom);
    const played = track.cues.filter((c) => c.startSec <= now);
    const excess = Math.max(0, played.length - 500);
    if (excess) track.cues.splice(0, excess);
    this.segments = previous
      .concat(
        played.slice(excess).map((c) => ({
          ...c,
          capture: true,
          startSec: track.exportBase + c.startSec - c.offset,
          endSec: track.exportBase + c.endSec - c.offset,
        }))
      )
      .slice(-500);
    this.visibleFrom = Math.max(0, this.segments.length - played.length);
    this.notifyChange();
  }

  tickFromPip(): void {
    if (this.activeTimeline) {
      if (this.nowFn() - this.activeTimeline.lastTickWallMs >= 130) this.activeTimeline.tick();
    } else if (this.captureTrack) {
      this.tickCaptureTrack();
    }
  }

  tickTimelineNow(): void {
    this.activeTimeline?.tick();
  }

  setDelay(seconds: number): void {
    this.configuredDelay=seconds;
    this.videoDelay.audioReadableMs=0;
    if (this.tickTimer !== undefined) {
      this.clearIntervalFn(this.tickTimer);
      this.tickTimer = undefined;
    }
    this.resetCaptureTrack();
    if (this.scheduler.delayMs !== seconds * 1000 && !this.fallbackReason) {
      this.visibleFrom = this.segments.length;
      this.scheduler.clear();
      this.partial = null;
    }
    this.buffer = this.audioBuffer = null;
    if (seconds) {
      this.partial = null;
      this.scheduler.clear();
      this.tickTimer = this.setIntervalFn(() => {
        if (this.videoDelay.pausedAt == null) {
          if (this.captureTrack) this.tickCaptureTrack();
          else this.scheduler.tick(this.videoDelay.getPlaybackWallMs(), this.videoDelay.clock(this.nowFn()));
        }
      }, 50);
    }
    this.scheduler.configure(seconds, this.config.lookaheadAlign);
    this.videoDelay.configure(seconds, this.config.avOffsetMs || 0);
    this.notifyChange();
  }

  configure(next: LookaheadSettings & { avOffsetMs?: number }, force = false): void {
    const effective = (c: LookaheadSettings) => (c.lookaheadEnabled ? c.lookaheadDelaySec : 0);
    const changed = effective(this.config) !== effective(next);
    this.config = next;
    this.videoDelay.avOffsetMs = this.config.avOffsetMs || 0;
    if (force || changed) {
      this.fallbackReason = "";
      this.setDelay(this.active ? effective(this.config) : 0);
    } else {
      this.scheduler.configure(this.scheduler.delayMs / 1000, this.config.lookaheadAlign);
      this.notifyChange();
    }
  }

  async requestLookaheadChange(message: Record<string, unknown>): Promise<void> {
    try {
      const res = (await this.sendRuntimeFn(message)) as {
        ok?: boolean;
        error?: string;
        config?: LookaheadSettings & { avOffsetMs?: number };
        stats?: TelemetrySummary;
      };
      if (!res?.ok) throw new Error(res?.error || "更新失败");
      if (res.config && !this.active) this.configure(res.config);
      if (res.stats) {
        this.stats = res.stats;
        this.notifyChange();
      }
    } catch (e) {
      this.error = (e as Error).message;
      this.notifyChange();
    }
  }

  toggleDelay(): void {
    if (this.fallbackReason) {
      void this.requestLookaheadChange({ type: "LOOKAHEAD_CONFIG", retry: true });
      return;
    }
    void this.requestLookaheadChange({
      type: "LOOKAHEAD_CONFIG",
      config: {
        lookaheadEnabled: !this.config.lookaheadEnabled || !this.config.lookaheadDelaySec,
        lookaheadDelaySec: this.config.lookaheadDelaySec || 5,
      },
    });
  }

  // --- Stream events & overlay state transitions ---

  private findSegment(id: number | string | undefined): OverlaySegment | undefined {
    if (id == null) return undefined;
    const sched = this.scheduler.scheduledSegments.get(id) as unknown as OverlaySegment | undefined;
    if (sched) return sched;
    for (let i = this.segments.length - 1; i >= this.visibleFrom; i--) {
      if (this.segments[i].id === id) return this.segments[i];
    }
    return undefined;
  }

  handleSubtitleEvent(
    ev: StreamEvent,
    opts?: { blockLiveCaptions?: boolean; onBeforeApply?: () => void }
  ): boolean {
    if (!ev || !ev.type || this.dismissed) return false;
    if (this.captureTrack && ["partial", "final", "translation_delta", "translation_final", "discard"].includes(ev.type)) {
      return false;
    }
    if (opts?.blockLiveCaptions && ["final", "partial", "translation_delta", "translation_final"].includes(ev.type)) {
      return false;
    }
    opts?.onBeforeApply?.();

    switch (ev.type) {
      case "ws_state":
        this.wsConnected = Boolean(ev.connected);
        if (ev.connected) this.error = "";
        break;
      case "status":
        if (ev.asr_status) this.asrStatus = ev.asr_status;
        if (ev.state === "ready") this.error = "";
        break;
      case "vad":
        this.speaking = Boolean(ev.speaking);
        break;
      case "latency_stats":
        this.stats = ev.stats as unknown as TelemetrySummary;
        this.notifyChange();
        return true;
      case "audio_delay_error":
        this.videoDelay.fail("音频缓冲失败");
        return true;
      case "buffer_state":
        if(ev.rejectedDelaySec) this.videoDelay.rejectShortSeek?.(Number(ev.rejectedDelaySec));
        if (Math.abs((ev.targetSec || 0) * 1000 - this.scheduler.delayMs)>1) return true;
        this.videoDelay.audioReadableMs=(ev.bufferedSec || 0)*1000;
        this.audioBuffer = ev.ready ? null : { bufferedSec: ev.bufferedSec, targetSec: ev.targetSec };
        break;
      case "partial": {
        if (this.scheduler.delayMs) return true;
        this.touchLiveCaption();
        const prevPartial = this.partial;
        this.partial = {
          id: ev.id,
          text: ev.text || "",
          translation: ev.translation ?? (prevPartial && prevPartial.id === ev.id ? prevPartial.translation : ""),
        };
        break;
      }
      case "discard":
        if (this.partial?.id === ev.id) {
          this.partial = null;
          this.liveCaptionExpiry = 0;
        }
        break;
      case "final": {
        if (this.partial?.id === ev.id) this.partial = null;
        const existing = this.findSegment(ev.id);
        if (existing) {
          if (existing === this.segments.at(-1)) this.touchLiveCaption();
          existing.text = ev.text || "";
          if (ev.translation) existing.translation = ev.translation;
          existing.speaker = ev.speaker || existing.speaker || "";
          existing.language = ev.language;
          existing.alreadyChinese = Boolean(ev.already_chinese);
          existing.needsTranslation = Boolean(ev.needs_translation);
        } else {
          this.scheduler.enqueue(
            {
              speechStartMs: ev.speech_start_ms,
              speechEndMs: ev.speech_end_ms,
              timestampMs: ev.timestamp ? ev.timestamp * 1000 : this.nowFn(),
              id: ev.id!,
              text: ev.text || "",
              speaker: ev.speaker || "",
              translation: ev.translation || (ev.already_chinese ? ev.text : ""),
              language: ev.language,
              alreadyChinese: Boolean(ev.already_chinese),
              needsTranslation: Boolean(ev.needs_translation),
              timestamp: ev.timestamp || this.nowFn() / 1000,
            },
            this.videoDelay.clock(this.nowFn())
          );
          return true;
        }
        break;
      }
      case "cache_stats":
        if (typeof ev.hit_rate === "number") this.cacheHitRate = ev.hit_rate;
        break;
      case "translation_delta": {
        if (ev.is_partial) {
          if (this.partial && this.partial.id === ev.id) {
            this.partial.translation = ev.translation || "";
            this.touchLiveCaption();
          }
        } else {
          const seg = this.findSegment(ev.id);
          if (seg) {
            seg.translation = ev.translation || "";
            if (this.liveCaptionExpiry && seg === this.segments.at(-1) && !this.partial) this.touchLiveCaption();
            if (ev.id != null && this.scheduler.scheduledSegments.has(ev.id)) return true;
          }
        }
        break;
      }
      case "translation_final": {
        const seg = this.findSegment(ev.id);
        if (seg) {
          seg.translation = ev.translation || seg.translation;
          if (this.liveCaptionExpiry && seg === this.segments.at(-1) && !this.partial) this.touchLiveCaption();
          seg.needsTranslation = false;
          if (ev.id != null && this.scheduler.scheduledSegments.has(ev.id)) return true;
        }
        this.error = "";
        break;
      }
      case "translation_error": {
        const seg = this.findSegment(ev.id);
        if (seg) seg.needsTranslation = false;
        this.error = ev.message || "翻译失败";
        break;
      }
      case "error":
        this.error = ev.message || "发生未知错误";
        break;
    }

    this.notifyChange();
    return true;
  }

  handleOverlayState(
    message: OverlayStateMessage,
    hooks?: {
      hasIsolatedSurface?: boolean;
      onIsolatedSurfaceActivate?: () => void;
      onEnsureMounts?: () => void;
      onPlayerUI?: () => void;
      onCloseOverlayExtras?: (closeDrawer: boolean) => void;
    }
  ): Promise<boolean> | null {
    const preserveProbe = this.active && !this.starting && !this.activeTimeline && !message.active;
    if (message.active && message.source !== "native" && message.source !== "mse" && this.probedTimeline) {
      this.stop();
    }
    const generation = ++this.generation;
    this.starting = false;
    this.active = Boolean(message.active);
    let saved: Promise<boolean> | undefined;

    if (this.active) {
      if (hooks?.hasIsolatedSurface) {
        this.liveCaptionExpiry = 0;
        this.segments = [];
        this.partial = null;
        this.wsConnected = false;
        hooks.onIsolatedSurfaceActivate?.();
      }
      if (message.sessionId && this.captureId !== message.sessionId) {
        this.segments = [];
        this.partial = null;
        this.visibleFrom = 0;
      }
      this.captureId = message.sessionId;
      this.dismissed = false;
      this.error = "";
      hooks?.onEnsureMounts?.();

      if (message.source === "native" || message.source === "mse") {
        this.partial = null;
        this.visibleFrom = 0;
        this.setDelay(0);
        if (message.config) this.config = message.config as PagePublicConfig;
        this.starting = true;
        const source = message.source;
        return this.sendRuntimeFn({ type: "PAGE_READY" })
          .catch(() => null)
          .then((res) => {
            if (generation !== this.generation || !this.active) return false;
            let ok = false;
            try {
              if ((res as { ok?: boolean } | null)?.ok) {
                ok = this.start(source, message.videoId || "", undefined, {
                  directAudio: message.directAudio,
                  config: message.config as PagePublicConfig,
                });
              }
            } finally {
              if (generation === this.generation) {
                this.starting = false;
                if (!ok) {
                  this.active = false;
                  this.stop();
                }
              }
              hooks?.onPlayerUI?.();
            }
            return ok;
          })
          .catch(() => false);
      }

      this.visibleFrom = this.segments.length;
      this.cacheHitRate = null;
      this.configure((message.config as LookaheadSettings & { avOffsetMs?: number }) || this.config, true);
      this.sendRuntimeFn({ type: "LATENCY_STATS" })
        .then((res) => {
          const statsRes = res as { stats?: TelemetrySummary } | null;
          if (this.active && generation === this.generation && statsRes?.stats) {
            this.stats = statsRes.stats;
            this.notifyChange();
          }
        })
        .catch(() => {});
    } else {
      saved = this.activeTimeline ? this.activeTimeline.persistCacheNow() : this.saveCaptureHistorySnapshot();
      this.captureId = undefined;
      if (this.adapter.overlay.dismissOnCleanStop && !this.error) this.dismissed = true;
      let closeDrawer = false;
      if (hooks?.hasIsolatedSurface) {
        this.liveCaptionExpiry = 0;
        closeDrawer = true;
      }
      if (this.activeTimeline) {
        this.stop();
        this.dismissed = true;
        closeDrawer = true;
        this.segments = [];
      }
      if (!preserveProbe && this.probedTimeline) this.stop();
      hooks?.onCloseOverlayExtras?.(closeDrawer);
      this.scheduler.clear();
      this.setDelay(0);
      this.speaking = false;
      this.partial = null;
    }

    hooks?.onPlayerUI?.();
    this.notifyChange();
    return saved ?? null;
  }

  handleSurfaceCaptureReset(v: HTMLVideoElement | null): void {
    this.resetCaptureTrack();
    this.scheduler.clear();
    this.partial = null;
    this.segments = [];
    this.visibleFrom = this.liveCaptionExpiry = 0;
    if (this.scheduler.delayMs) {
      if (v && this.videoDelay.video === v) this.videoDelay.restart(true);
      else this.videoDelay.discover();
    } else if (v) {
      this.sendRuntimeFn({ type: "MEDIA_SYNC", action: "flush" }).catch(() => {});
    }
    this.notifyChange();
  }

  handleSurfaceLiveChanged(): void {
    if (!this.active || this.activeTimeline) return;
    this.liveCaptionExpiry = 0;
    if (this.partial || this.segments.length > this.visibleFrom) this.touchLiveCaption();
    this.notifyChange();
  }

  handleSurfaceVideoSeeking(target: EventTarget | null, surfaceVideo: HTMLVideoElement | null): void {
    if (!this.active || this.activeTimeline || this.scheduler.delayMs || target !== surfaceVideo) return;
    this.visibleFrom = this.segments.length;
    this.partial = null;
    this.liveCaptionExpiry = 0;
    this.sendRuntimeFn({ type: "MEDIA_SYNC", action: "flush" }).catch(() => {});
    this.notifyChange();
  }

  clear(): void {
    if (this.activeTimeline) {
      this.activeTimeline.hiddenBefore = this.adapter.findVideo()?.currentTime || 0;
      this.segments = this.activeTimeline.cues.filter((c) => c.endSec > this.activeTimeline!.hiddenBefore);
      this.sendRuntimeFn({ type: "RESET_CONTEXT" }).catch(() => {});
      this.notifyChange();
      return;
    }
    this.resetCaptureTrack();
    this.scheduler.clear();
    this.visibleFrom = 0;
    this.segments = [];
    this.partial = null;
    this.error = "";
    this.sendRuntimeFn({ type: "RESET_CONTEXT" }).catch(() => {});
    this.notifyChange();
  }

  dismissAndStop(): void {
    this.dismissed = true;
    this.partial = null;
    this.error = "";
    if (this.active) {
      this.active = false;
      this.sendRuntimeFn({ type: "STOP_CAPTURE" }).catch(() => {});
    }
    this.notifyChange();
  }

  buildStarEvent() {
    const v = this.adapter.findVideo();
    const videoSec = v?.currentTime || 0;
    const vid = normalizeCacheVideoId(this.adapter.getVideoId() || this.getLocationHrefFn());
    const excerpt = this.activeTimeline
      ? this.excerptAround(videoSec)
      : this.segments.slice(-4).map((s) => ({
          startSec: s.startSec ?? videoSec,
          endSec: s.endSec ?? videoSec + 3,
          text: s.text || "",
          translation: s.translation || "",
        }));
    return {
      type: "star",
      videoId: vid,
      title: this.getDocumentTitleFn() || vid,
      url: cachePageUrl(this.getLocationHrefFn()),
      videoSec,
      excerpt,
    };
  }

  async saveCaptureHistorySnapshot(): Promise<boolean> {
    if (this.activeTimeline || !this.captureId || !this.segments.length) return true;
    const vid = normalizeCacheVideoId(this.adapter.getVideoId() || this.getLocationHrefFn());
    const baseTs = this.segments[0].timestamp || this.nowFn() / 1000;
    const polished = this.segments
      .filter((s) => s.text || s.translation)
      .map((s, i) => {
        const startSec = s.startSec ?? Math.max(0, (s.timestamp || baseTs) - baseTs);
        const nextTs = this.segments[i + 1]?.timestamp;
        const endSec = s.endSec ?? (nextTs ? Math.max(startSec + 1.2, nextTs - baseTs) : startSec + 4);
        return { startSec, endSec, text: s.text || "", translation: s.translation || "", speaker: s.speaker || "" };
      });
    if (!polished.length) return true;
    return this.sendRuntimeFn({
      type: "SAVE_TRANSLATION_CACHE",
      sessionId: this.captureId,
      videoId: vid,
      cacheKey: `${vid}/capture/auto/live`,
      entry: { videoId: vid, title: this.getDocumentTitleFn() || vid, url: cachePageUrl(this.getLocationHrefFn()), source: "capture", polished, covered: [] },
    })
      .then((reply) => Boolean((reply as { ok?: boolean } | null)?.ok))
      .catch(() => false);
  }

  dispose(): void {
    this.stop();
    this.active = false;
    this.captureId = undefined;
    this.scheduler.clear();
    this.scheduler.configure(0, this.config.lookaheadAlign);
    this.resetCaptureTrack();
    this.partial = null;
    this.segments = [];
    this.wsConnected = this.speaking = false;
    this.error = this.fallbackReason = "";
    this.asrStatus = "idle";
    this.buffer = this.audioBuffer = null;
    this.visibleFrom = this.liveCaptionExpiry = 0;
    if (this.tickTimer !== undefined) {
      this.clearIntervalFn(this.tickTimer);
      this.tickTimer = undefined;
    }
    this.videoDelay.stop();
  }

  // --- Single unified ViewModel projection for OverlayRoot & Document PiP ---

  getViewModel(opts: { maxVisible: number }): SubtitleViewModel {
    const timeline = this.activeTimeline;
    const track = timeline || this.captureTrack;
    const maxTrackLines = this.surfaceLive && this.adapter.overlay.liveCaptionExpiryMs > 0 ? 1 : 2;
    const rawTrackCues: OverlaySegment[] = timeline
      ? timeline.currentCues.length
        ? timeline.currentCues.slice(-maxTrackLines)
        : timeline.current
          ? [timeline.current]
          : []
      : this.captureTrack?.currentCues.slice(-maxTrackLines) ?? [];
    const trackCues: OverlaySegment[] =
      rawTrackCues.length > 1 ? rawTrackCues.map((c) => ({ ...c, dialogue: true })) : rawTrackCues;
    const visible = !(this.dismissed || (!this.active && this.segments.length === 0 && !this.error));
    const expired = Boolean(
      this.surfaceLive &&
        this.adapter.overlay.liveCaptionExpiryMs > 0 &&
        !track &&
        this.active &&
        !this.liveCaptionExpiry &&
        (this.segments.length > 0 || this.wsConnected)
    );
    const quiet = expired && !this.error && !this.buffer && !this.audioBuffer;
    const gap = quiet || Boolean(track && trackCues.length === 0 && !timeline?.dvr && !this.error && !this.buffer && !this.audioBuffer);
    const hasPartial = Boolean(this.partial?.text || this.partial?.translation);
    const hasContent = this.segments.length > this.visibleFrom || hasPartial;
    const showBar = (!track && !hasContent && !quiet) || Boolean(this.error || this.buffer || this.audioBuffer);

    let dotClass = "";
    let statusText = "已停止 · 点 ✕ 可关闭悬浮窗";
    if (this.error) {
      dotClass = "error";
      statusText = "异常";
    } else if (timeline) {
      dotClass = "listening";
      statusText = timeline.status;
    } else if (this.active && this.fallbackReason) {
      statusText = this.fallbackReason + "，已切回实时";
    } else if (this.active && this.scheduler.delayMs) {
      const fill = this.buffer || (this.audioBuffer?.targetSec ? (this.audioBuffer as { bufferedSec: number; targetSec: number }) : null);
      dotClass = fill ? "loading" : this.speaking ? "speaking" : "listening";
      const p90 = this.stats?.count ? alignedStats(this.stats, this.config.lookaheadAlign).p90 : null;
      statusText = fill
        ? `前瞻缓冲 ${fill.bufferedSec.toFixed(1)}s / ${fill.targetSec.toFixed(1)}s · 提前识别翻译中…`
        : [
            `音画延迟 ${(this.scheduler.delayMs / 1000).toFixed(1)}s`,
            this.cacheHitRate != null && `缓存 ${this.cacheHitRate}%`,
            p90 != null && `P90 ${(p90 / 1000).toFixed(1)}s`,
          ]
            .filter(Boolean)
            .join(" · ");
    } else if (this.asrStatus === "loading") {
      dotClass = "loading";
      statusText = "正在连接实时识别服务...";
    } else if (!this.wsConnected && this.active) {
      dotClass = "loading";
      statusText = "正在初始化识别引擎...";
    } else if (this.speaking) {
      dotClass = "speaking";
      statusText =
        this.cacheHitRate !== null ? `识别中 · 前缀缓存 ${this.cacheHitRate}%` : "正在识别语音 · 拖动可在全网页移动";
    } else if (this.active) {
      dotClass = "listening";
      statusText =
        this.cacheHitRate !== null
          ? `监听中 · 前缀缓存 ${this.cacheHitRate}%（双击居中）`
          : "监听中 · 拖动可在全网页移动（双击居中）";
    }

    let recentSegments: OverlaySegment[] = [];
    let placeholderText: string | null = null;
    if (!expired && !(track && trackCues.length === 0)) {
      const limit = this.surfaceLive && this.adapter.overlay.liveCaptionExpiryMs > 0 ? (hasPartial ? 0 : 1) : opts.maxVisible;
      recentSegments = track
        ? trackCues
        : this.segments.slice(Math.max(this.visibleFrom, this.segments.length - limit));
      if (recentSegments.length === 0 && !hasPartial) {
        placeholderText = this.asrStatus === "loading" ? "正在建立实时连接，请稍候..." : "等待视频语音输入...";
      }
    }

    return {
      mode: this.mode,
      visible,
      active: this.active,
      dismissed: this.dismissed,
      showBar,
      gap,
      dotClass,
      statusText,
      error: this.error,
      hasTimeline: Boolean(timeline),
      delayMs: this.scheduler.delayMs,
      dubEnabled: Boolean(timeline?.settings?.videoDubbingEnabled),
      dubMode: timeline?.settings?.videoDubbingMode === "mute" ? "mute" : "duck",
      dvrSec: timeline?.dvr || 0,
      recentSegments,
      partial: expired || track ? null : this.partial,
      placeholderText,
      segments: this.segments,
      stats: this.stats,
      align: this.config.lookaheadAlign,
    };
  }
}
