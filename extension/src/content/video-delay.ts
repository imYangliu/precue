import { resolveSiteAdapter, type SiteAdapter } from "../adapters/index.ts";

const CODECS = ["avc1.42002A", "avc1.640028", "avc1.4D002A", "vp8", "vp09.00.10.08"];

async function encoderConfig(width: number, height: number): Promise<VideoEncoderConfig> {
  for (const codec of CODECS) {
    const config: VideoEncoderConfig = {
      codec,
      width,
      height,
      latencyMode: "realtime",
      framerate: 30,
      bitrate: Math.min(10000000, Math.max(1000000, width * height * 4)),
      ...(codec.startsWith("avc") ? { avc: { format: "annexb" as const } } : {}),
    };
    try {
      if (!(await VideoDecoder.isConfigSupported({ codec })).supported) continue;
      const hardware: VideoEncoderConfig = { ...config, hardwareAcceleration: "prefer-hardware" };
      if ((await VideoEncoder.isConfigSupported(hardware)).supported) return hardware;
      if ((await VideoEncoder.isConfigSupported(config)).supported) return config;
    } catch {
      /* Try the next codec. */
    }
  }
  throw new Error("无可用视频编解码器");
}

export interface VideoDelayCallbacks {
  sync: (action: import("../shared/protocol.ts").MediaAction, delaySec?: number) => void;
  onBuffer: (bufferedSec: number, targetSec: number) => void;
  onFallback: (reason: string) => void;
  onFlush: () => void;
  adapter?: SiteAdapter;
}

export class VideoDelayController {
  private sync: (action: import("../shared/protocol.ts").MediaAction, delaySec?: number) => void;
  private onBuffer: (bufferedSec: number, targetSec: number) => void;
  private onFallback: (reason: string) => void;
  private onFlush: () => void;
  private adapter: SiteAdapter;

  delayMs = 0;
  activeDelayMs = 0;
  avOffsetMs = 0;
  generation = 0;
  pausedAccumMs = 0;
  pausedAt: number | null = null;
  video: HTMLVideoElement | null = null;
  canvas: HTMLCanvasElement | null = null;
  ctx: CanvasRenderingContext2D | null = null;
  ready = false;
  displayed: number | null = null;
  displayedMediaTime: number | null = null;

  private hadVideo = false;
  private seeking = false;
  private internalTarget: number | null = null;
  private cutGeneration = 0;
  private shortTarget: number | null = null;
  audioReadableMs: number | null = null;
  private needsFlush = false;
  private videoId = "";
  private missingSince = 0;
  private waitingSince = 0;
  private started = 0;
  private lastDecodedAt = 0;
  private lastMediaTime = 0;
  private lastReport = -Infinity;
  private timer: ReturnType<typeof setInterval> | undefined;
  private initTimeout: ReturnType<typeof setTimeout> | undefined;
  private raf = 0;
  private frameId: number | null = null;
  private events: AbortController | null = null;
  private resize: ResizeObserver | null = null;
  private encoder: VideoEncoder | null = null;
  private decoder: VideoDecoder | null = null;
  private barrierOpen = false;
  private codecLagMs = 0;
  private lastConfig: { codec: string; desc: Uint8Array } | null = null;
  private queue: {
    chunk: EncodedVideoChunk;
    decoderConfig?: VideoDecoderConfig;
    encodeMs: number;
    submitted: number;
    captureWallMs: number;
    clock: number;
    mediaTime: number;
    skipDraw?: boolean;
  }[] = [];
  private queuedBytes = 0;
  private encoding = new Map<number, { submitted: number; captureWallMs: number; clock: number; mediaTime: number }>();
  private decoding = new Map<
    number,
    { cut: number; captureWallMs: number; encodeMs: number; decodingAt: number; mediaTime: number; skipDraw?: boolean }
  >();
  private savedOpacity: [string, string] | null = null;

  navigate: () => void;
  discover: () => void;

  constructor({ sync, onBuffer, onFallback, onFlush, adapter }: VideoDelayCallbacks) {
    this.sync = sync;
    this.onBuffer = onBuffer;
    this.onFallback = onFallback;
    this.onFlush = onFlush;
    this.adapter = adapter || resolveSiteAdapter();

    this.navigate = () => {
      const id = new URL(location.href).searchParams.get("v") || location.origin + location.pathname;
      if (this.video && this.videoId && id && id !== this.videoId && !this.seeking) {
        this.restart(true);
      }
      this.videoId = id;
      this.discover();
    };
    this.discover = () => {
      if (!this.delayMs) return;
      try {
        const media = this.adapter.findVideo();
        const video = media instanceof HTMLVideoElement ? media : null;
        if (!video) {
          if (this.video && !this.video.isConnected) this.detach();
          if (!this.missingSince) this.missingSince = Date.now();
          if (Date.now() - this.missingSince > 1200) this.fail("未找到可播放的视频");
          return;
        }
        this.missingSince = 0;
        if (video !== this.video) this.attach(video);
        else if (video.readyState >= 2 && !this.canvas && !this.seeking) this.startFrames();
        if (this.canvas) this.layout();
        else if (this.delayMs && Date.now() - this.waitingSince > 5000) this.fail("视频帧不可用");
      } catch (e) {
        this.fail((e as Error).message);
      }
    };
  }

  configure(delaySec: number, offsetMs = 0): void {
    this.avOffsetMs = Math.max(-500, Math.min(500, offsetMs));
    if (delaySec * 1000 === this.delayMs) return;
    this.stop();
    if (!delaySec) return;
    this.delayMs = delaySec * 1000;
    if (typeof VideoEncoder !== "function" || typeof VideoDecoder !== "function" || typeof VideoFrame !== "function") {
      return this.fail("浏览器不支持 WebCodecs");
    }
    this.missingSince = 0;
    this.onBuffer(0, delaySec);
    this.videoId = new URL(location.href).searchParams.get("v") || location.origin + location.pathname;
    document.addEventListener("yt-navigate-finish", this.navigate);
    document.addEventListener("fullscreenchange", this.discover);
    window.addEventListener("resize", this.discover);
    this.timer = setInterval(this.discover, 500);
    this.discover();
  }

  stop(): void {
    this.delayMs = 0;
    this.hadVideo = false;
    clearInterval(this.timer);
    document.removeEventListener("yt-navigate-finish", this.navigate);
    document.removeEventListener("fullscreenchange", this.discover);
    window.removeEventListener("resize", this.discover);
    this.detach();
  }

  fail(reason: string): void {
    if (!this.delayMs) return;
    this.stop();
    this.sync("fallback_realtime");
    this.onFallback(reason);
  }

  detach(): void {
    this.events?.abort();
    this.resize?.disconnect();
    this.clearFrames();
    this.video = null;
  }

  attach(video: HTMLVideoElement): void {
    const replaced = Boolean(this.video || this.hadVideo);
    this.detach();
    if (typeof video.requestVideoFrameCallback !== "function") return this.fail("无法读取视频帧");
    this.video = video;
    this.hadVideo = true;
    this.seeking = false;
    this.events = new AbortController();
    const listen = (name: string, fn: EventListener) =>
      video.addEventListener(name, fn, { signal: this.events!.signal });
    listen("pause", () => {
      if (!video.ended) this.pause(true);
    });
    listen("play", () => this.pause(false));
    listen("ended", () => this.pause(false));
    listen("seeking", () => {
      const target = video.currentTime;
      if (this.internalTarget != null && Math.abs(target - this.internalTarget) < 0.04) return;
      this.internalTarget = null;
      if (this.seeking) return;
      if (Math.abs(target - this.lastMediaTime) < 0.04) return;
      if (this.seekInBuffer(target)) {
        try {
          this.internalTarget = this.lastMediaTime;
          video.currentTime = this.lastMediaTime;
        } catch {}
        return;
      }
      this.seeking = true;
      this.clearFrames();
      this.onFlush();
      this.sync("pause");
    });
    listen("seeked", () => {
      if (this.internalTarget != null && Math.abs(video.currentTime - this.internalTarget) < 0.04) {
        this.internalTarget = null;
        return;
      }
      if (!this.seeking) return;
      this.seeking = false;
      this.restart(true);
    });
    listen("emptied", () => {
      this.seeking = false;
      this.clearFrames();
      this.onFlush();
      this.needsFlush = true;
      this.sync("pause");
    });
    listen("loadeddata", this.discover);
    this.resize = new ResizeObserver(() => {
      if (this.canvas) this.layout();
    });
    this.resize.observe(video);
    this.restart(replaced);
  }

  restart(flush: boolean): void {
    this.clearFrames();
    this.needsFlush = flush;
    if (flush) this.sync("pause");
    if (this.video && this.video.readyState >= 2) this.startFrames();
    else this.sync("pause");
  }

  startFrames(): void {
    const v = this.video;
    if (!v || !v.videoWidth || !v.videoHeight) return;
    if (v.mediaKeys || document.fullscreenElement === v || document.pictureInPictureElement === v) {
      return this.fail("视频受保护或使用独立播放窗口");
    }
    if (this.needsFlush) {
      this.onFlush();
      this.needsFlush = false;
    }
    this.started = Date.now();
    this.lastDecodedAt = this.started;
    this.activeDelayMs = this.delayMs;
    this.pausedAccumMs = 0;
    this.pausedAt = null;
    this.lastMediaTime = v.currentTime;
    this.lastReport = -Infinity;
    this.ready = false;

    const scale = Math.min(1, 1080 / v.videoHeight, 1920 / v.videoWidth);
    const even = (n: number) => Math.max(2, Math.round((n * scale) / 2) * 2);
    const c = (this.canvas = document.createElement("canvas"));
    if (v.paused && !v.ended) this.pause(true);

    this.onBuffer(0, this.delayMs / 1000);
    c.className = "pansub-delay-canvas";
    c.width = even(v.videoWidth);
    c.height = even(v.videoHeight);
    this.ctx = c.getContext("2d", { alpha: false });
    v.after(c);
    this.layout();
    this.savedOpacity = [v.style.opacity, v.style.getPropertyPriority("opacity")];
    v.style.setProperty("opacity", "0", "important");
    const gen = this.generation;
    this.initTimeout = setTimeout(() => this.fail("视频编码器启动超时"), 3000);
    this.initialize(gen).then(
      () => {
        if (gen === this.generation) clearTimeout(this.initTimeout);
      },
      (e) => this.codecError(gen, e)
    );
  }

  layout(): void {
    const v = this.video;
    const c = this.canvas;
    if (!v || !c) return;
    if (document.fullscreenElement === v || document.pictureInPictureElement === v) {
      return this.fail("独立播放窗口无法覆盖延迟画面");
    }
    if (c.parentElement !== v.parentElement) v.after(c);
    const parent = c.offsetParent as HTMLElement | null;
    if (!parent) return;
    const rect = v.getBoundingClientRect();
    const base = parent.getBoundingClientRect();
    const sx = base.width / parent.offsetWidth || 1;
    const sy = base.height / parent.offsetHeight || 1;
    const style = getComputedStyle(v);
    Object.assign(c.style, {
      left: (rect.left - base.left) / sx - parent.clientLeft + parent.scrollLeft + "px",
      top: (rect.top - base.top) / sy - parent.clientTop + parent.scrollTop + "px",
      width: rect.width / sx + "px",
      height: rect.height / sy + "px",
      objectFit: style.objectFit,
      objectPosition: style.objectPosition,
      borderRadius: style.borderRadius,
      zIndex: style.zIndex,
    });
  }

  clearFrames(): void {
    this.waitingSince = Date.now();
    this.generation++;
    this.shortTarget = this.internalTarget = null;
    if (this.audioReadableMs != null) this.audioReadableMs = 0;
    clearTimeout(this.initTimeout);
    cancelAnimationFrame(this.raf);
    if (this.frameId != null) this.video?.cancelVideoFrameCallback(this.frameId);
    this.frameId = null;
    for (const codec of [this.encoder, this.decoder]) {
      if (codec && codec.state !== "closed") codec.close();
    }
    this.encoder = this.decoder = null;
    this.barrierOpen = false;
    this.codecLagMs = 0;
    this.lastConfig = null;
    this.queue = [];
    this.queuedBytes = 0;
    this.encoding = new Map();
    this.decoding = new Map();
    this.displayed = this.displayedMediaTime = this.pausedAt = null;
    this.pausedAccumMs = 0;
    this.activeDelayMs = this.delayMs;
    this.ready = false;
    this.canvas?.remove();
    this.canvas = this.ctx = null;
    if (this.video && this.savedOpacity) this.video.style.setProperty("opacity", ...this.savedOpacity);
    this.savedOpacity = null;
  }

  codecError(gen: number, e: unknown): void {
    if (gen === this.generation) {
      this.fail((e as Error)?.name === "SecurityError" ? "视频受版权或跨域限制" : "视频编解码失败");
    }
  }

  firstFrame(wall: number): void {
    if (this.barrierOpen) return;
    this.barrierOpen = true;
    this.started = this.lastDecodedAt = this.clock(wall);
    this.sync("start");
  }

  queueLimit(): number {
    return Math.ceil(60 * (this.delayMs / 1000 + 15));
  }

  rejectShortSeek(delaySec: number) {
    if (!this.video || this.shortTarget == null || Math.abs(this.activeDelayMs - delaySec * 1000) > 1) return;
    const target = this.shortTarget;
    this.restart(true);
    this.video.currentTime = target;
  }
  seekInBuffer(targetMediaTime: number): boolean {
    if (
      !this.ready ||
      !this.queue.length ||
      this.displayedMediaTime == null ||
      !Number.isFinite(targetMediaTime) ||
      !Number.isFinite(this.lastMediaTime)
    ) {
      return false;
    }
    if (targetMediaTime < this.displayedMediaTime + 0.15 || targetMediaTime > this.lastMediaTime - 0.5) {
      return false;
    }
    const targetIdx = this.queue.findIndex((item) => item.mediaTime >= targetMediaTime);
    if (targetIdx < 0) return false;

    let keyIdx = -1;
    for (let i = targetIdx; i >= 0; i--) {
      if (this.queue[i].chunk.type === "key") {
        keyIdx = i;
        break;
      }
    }
    if (keyIdx < 0) {
      for (let i = targetIdx + 1; i < this.queue.length; i++) {
        if (this.queue[i].chunk.type === "key" && this.queue[i].mediaTime - targetMediaTime <= 1.5) {
          keyIdx = i;
          break;
        }
      }
    }
    if (keyIdx < 0) return false;

    const target = this.queue[Math.max(keyIdx, targetIdx)];
    const remainingMs = Math.round(this.clock(Date.now()) - target.clock);
    if (
      !Number.isFinite(remainingMs) ||
      remainingMs < 500 ||
      remainingMs > this.activeDelayMs ||
      remainingMs > (this.audioReadableMs ?? this.activeDelayMs)
    )
      return false;
    this.cutGeneration++;
    this.shortTarget = target.mediaTime;
    this.displayedMediaTime = target.mediaTime;
    this.displayed = target.captureWallMs;
    this.lastDecodedAt = this.clock(Date.now());
    let droppedBytes = 0;
    for (let i = 0; i < keyIdx; i++) droppedBytes += this.queue[i].chunk.byteLength;
    if (keyIdx > 0) {
      this.queue.splice(0, keyIdx);
      this.queuedBytes = Math.max(0, this.queuedBytes - droppedBytes);
    }
    const drawFrom = Math.max(0, targetIdx - keyIdx);
    for (let i = 0; i < drawFrom && i < this.queue.length; i++) {
      this.queue[i].skipDraw = true;
    }

    this.activeDelayMs = remainingMs;
    this.sync("seek_in_buffer", remainingMs / 1000);
    this.onBuffer(remainingMs / 1000, remainingMs / 1000);
    return true;
  }

  stalled(now: number): boolean {
    const active = this.activeDelayMs || this.delayMs;
    if (!this.barrierOpen) return now - this.started > 5000;
    return this.ready
      ? now - this.lastDecodedAt > 2500
      : now - this.started > active + Math.max(0, this.avOffsetMs || 0) + 2500;
  }

  dequeueDelay(): number {
    const active = this.activeDelayMs || this.delayMs;
    return Math.max(0, active + (this.avOffsetMs || 0) - (this.codecLagMs || 0));
  }

  measureLag(encodeMs: number, decodeMs: number): void {
    const sample = Math.max(0, Math.min(450, encodeMs + decodeMs));
    this.codecLagMs = this.codecLagMs ? 0.8 * this.codecLagMs + 0.2 * sample : sample;
  }

  configureDecoder(config: VideoDecoderConfig | null | undefined, key: boolean): boolean {
    if (!this.decoder) return false;
    if (!config && this.decoder.state === "configured") return true;
    if (!config) return false;
    const d = config.description as ArrayBufferView | ArrayBuffer | undefined;
    const desc = d
      ? ArrayBuffer.isView(d)
        ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength)
        : new Uint8Array(d)
      : new Uint8Array();
    const prev = this.lastConfig;
    if (
      this.decoder.state === "configured" &&
      prev?.codec === config.codec &&
      prev.desc.length === desc.length &&
      desc.every((x, i) => x === prev.desc[i])
    ) {
      return true;
    }
    if (!key) return false;
    this.decoder.configure({ ...config, optimizeForLatency: true });
    this.lastConfig = { codec: config.codec, desc: desc.slice() };
    return true;
  }

  async initialize(gen: number): Promise<void> {
    const v = this.video!;
    const { width, height } = this.canvas!;
    const error = (e: unknown) => this.codecError(gen, e);
    const still = new VideoFrame(v, { timestamp: 0 });
    try {
      this.ctx!.drawImage(still, 0, 0, width, height);
    } finally {
      still.close();
    }

    const config = await encoderConfig(width, height);
    if (gen !== this.generation) return;
    this.encoder = new VideoEncoder({
      error,
      output: (chunk, metadata) => {
        if (gen !== this.generation) return;
        const info = this.encoding.get(chunk.timestamp);
        this.encoding.delete(chunk.timestamp);
        if (!info) return;
        this.queuedBytes += chunk.byteLength;
        this.queue.push({
          chunk,
          decoderConfig: metadata?.decoderConfig,
          encodeMs: performance.now() - info.submitted,
          ...info,
        });
        if (this.queue.length > this.queueLimit() || this.queuedBytes > 160 * 1024 * 1024) this.fail("视频编码积压");
      },
    });
    this.encoder.configure(config);
    this.decoder = new VideoDecoder({
      error,
      output: (frame) => {
        try {
          if (gen !== this.generation) return;
          const info = this.decoding.get(frame.timestamp);
          this.decoding.delete(frame.timestamp);
          if (!info || info.cut !== this.cutGeneration || this.pausedAt != null) return;
          this.measureLag(info.encodeMs, performance.now() - info.decodingAt);
          this.lastDecodedAt = this.clock(Date.now());
          if (!info.skipDraw) {
            this.ctx!.drawImage(frame, 0, 0, width, height);
            this.displayed = info.captureWallMs;
            this.displayedMediaTime = info.mediaTime;
          }
          if (!this.ready) {
            this.ready = true;
            const active = this.activeDelayMs || this.delayMs;
            this.onBuffer(active / 1000, active / 1000);
          }
        } catch (e) {
          error(e);
        } finally {
          frame.close();
        }
      },
    });

    let count = 0;
    let stamp = 0;
    const capture: VideoFrameRequestCallback = (_, meta) => {
      if (gen !== this.generation) return;
      this.frameId = v.requestVideoFrameCallback(capture);
      this.lastMediaTime = meta.mediaTime;
      if (this.pausedAt != null || !this.encoder || this.encoder.encodeQueueSize > 8) return;
      try {
        const wall = Date.now();
        stamp = Math.max(stamp + 1, wall * 1000);
        const frame = new VideoFrame(v, { timestamp: stamp });
        try {
          this.firstFrame(wall);
          this.encoding.set(stamp, {
            submitted: performance.now(),
            captureWallMs: wall,
            clock: this.clock(wall),
            mediaTime: meta.mediaTime,
          });
          this.encoder.encode(frame, { keyFrame: count++ % 30 === 0 });
        } finally {
          frame.close();
        }
        if (this.encoding.size > 90) this.fail("视频编码积压");
      } catch (e) {
        error(e);
      }
    };

    const render = () => {
      if (gen !== this.generation) return;
      this.raf = requestAnimationFrame(render);
      if (this.pausedAt != null) return;
      try {
        const now = this.clock(Date.now());
        const elapsed = this.barrierOpen ? now - this.started : 0;
        if (!this.ready && now - this.lastReport >= 100) {
          this.onBuffer(Math.min(elapsed, this.delayMs) / 1000, this.delayMs / 1000);
          this.lastReport = now;
        }
        while (
          this.queue.length &&
          now - this.queue[0].clock >= this.dequeueDelay() &&
          this.decoder &&
          this.decoder.decodeQueueSize < 8
        ) {
          const item = this.queue.shift()!;
          this.queuedBytes -= item.chunk.byteLength;
          const next = item.decoderConfig || (this.decoder.state === "unconfigured" ? { codec: config.codec } : null);
          if (!this.configureDecoder(next, item.chunk.type === "key")) continue;
          this.decoding.set(item.chunk.timestamp, {
            cut: this.cutGeneration,
            captureWallMs: item.captureWallMs,
            encodeMs: item.encodeMs,
            decodingAt: performance.now(),
            mediaTime: item.mediaTime,
            skipDraw: item.skipDraw,
          });
          this.decoder.decode(item.chunk);
        }
        if (!v.ended && !v.paused && v.readyState >= 3 && (this.stalled(now) || this.decoding.size > 90)) {
          this.fail("未收到延迟画面");
        }
      } catch (e) {
        error(e);
      }
    };
    this.frameId = v.requestVideoFrameCallback(capture);
    this.raf = requestAnimationFrame(render);
  }

  pause(paused: boolean): void {
    if (!this.canvas || paused === (this.pausedAt != null)) return;
    const now = Date.now();
    if (paused) this.pausedAt = now;
    else {
      this.pausedAccumMs += now - this.pausedAt!;
      this.pausedAt = null;
    }
    if (paused || this.barrierOpen || this.ready) this.sync(paused ? "pause" : "resume");
  }

  clock(now: number): number {
    return (this.pausedAt ?? now) - this.pausedAccumMs;
  }

  getPlaybackWallMs(): number {
    if (!this.delayMs) return Date.now();
    if (!this.canvas || !this.ready) return -Infinity;
    if (
      this.video?.ended &&
      this.displayed != null &&
      !this.queue.length &&
      !this.encoding.size &&
      !this.decoding.size
    ) {
      return this.displayed + Math.max(0, this.clock(Date.now()) - this.lastDecodedAt);
    }
    return this.displayed ?? this.clock(Date.now()) - (this.activeDelayMs || this.delayMs);
  }
}
