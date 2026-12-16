import { defaultPageMediaTitle, mountFloatingButton } from "./dom.ts";
import type {
  SiteAdapter,
  SiteBridgePolicy,
  SiteLaunchTarget,
  SiteOverlayPolicy,
  SiteOverlaySurface,
  SiteTimelinePolicy,
  SiteWatchCallbacks,
} from "./types.ts";

const X_PLAYER_SELECTOR = '[data-testid="videoPlayer"], [data-testid="videoComponent"]';

/**
 * Isolated Shadow DOM overlay layer sized to the X <video> element, immune to
 * X's React Native Web flex/clip/transform wrappers, plus native VTTCue fallback
 * for video-only fullscreen.
 */
export class XOverlaySurface implements SiteOverlaySurface {
  readonly layer: HTMLElement;
  private _surface: HTMLElement | ShadowRoot;
  private events = new AbortController();
  private selected: HTMLVideoElement | null = null;
  private host: HTMLElement | null = null;
  private loading = false;
  private frame = 0;
  private observer: ResizeObserver | null = null;
  private adapter: XAdapter;

  constructor(adapter: XAdapter) {
    this.adapter = adapter;
    this.layer = document.createElement("pansub-player");
    this.layer.style.cssText =
      "all:initial!important;display:block!important;pointer-events:none!important;z-index:2147483640!important";
    this._surface = this.layer;

    if (typeof ResizeObserver === "function") {
      this.observer = new ResizeObserver(() => this.layout());
    }

    document.addEventListener(
      "pointermove",
      (e) => {
        if (this.host?.contains(e.target as Node)) this.schedule();
      },
      { passive: true, signal: this.events.signal }
    );
  }

  get surface(): HTMLElement | ShadowRoot {
    return this._surface;
  }

  private setProp(name: string, value: string): void {
    this.layer.style.setProperty(name, value, "important");
  }

  private isolate(): void {
    if (this.loading) return;
    this.loading = true;
    chrome.runtime
      .sendMessage({ type: "OVERLAY_CSS" })
      .then((css: unknown) => {
        if (typeof css !== "string" || !css) return;
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(css);
        const shadow = this.layer.attachShadow({ mode: "open" });
        shadow.adoptedStyleSheets = [sheet];
        shadow.append(...this.layer.childNodes);
        this._surface = shadow;
        this.layout();
      })
      .catch(() => {});
  }

  private controlsInset(rect: DOMRect): number {
    let inset = rect.height < 380 ? 10 : 16;
    const scope = this.selected?.closest('[data-testid="videoComponent"], article') || this.host;
    if (scope && scope !== document.body) {
      for (const el of scope.querySelectorAll<HTMLElement>(
        '[data-testid="videoControls"], [data-testid="videoPlayerControls"], [role="slider"], button[aria-label]'
      )) {
        const r = el.getBoundingClientRect();
        const checkVis = (el as HTMLElement & { checkVisibility?: (o?: unknown) => boolean }).checkVisibility;
        if (
          r.width < 1 ||
          r.height < 1 ||
          r.right < rect.left ||
          r.left > rect.right ||
          r.top < rect.bottom - Math.min(96, rect.height * 0.3) ||
          r.top >= rect.bottom ||
          (checkVis && !checkVis.call(el, { opacityProperty: true, visibilityProperty: true }))
        ) {
          continue;
        }
        inset = Math.max(inset, rect.bottom - r.top + 6);
      }
    }
    if (this.selected?.controls && this.selected.matches(":hover")) inset = Math.max(inset, 54);
    return inset;
  }

  layout(): void {
    if (!this.selected || !this.host || !this.layer.isConnected) return;
    const rect = this.selected.getBoundingClientRect();
    const fixed = this.host === document.body;
    this.setProp("position", fixed ? "fixed" : "absolute");
    const parent = fixed ? null : (this.layer.offsetParent as HTMLElement | null);
    const base = parent?.getBoundingClientRect();
    const sx = base && parent?.offsetWidth ? base.width / parent.offsetWidth : 1;
    const sy = base && parent?.offsetHeight ? base.height / parent.offsetHeight : 1;
    const left = parent && base ? (rect.left - base.left) / sx - parent.clientLeft + parent.scrollLeft : rect.left;
    const top = parent && base ? (rect.top - base.top) / sy - parent.clientTop + parent.scrollTop : rect.top;
    this.setProp("left", left + "px");
    this.setProp("top", top + "px");
    this.setProp("width", rect.width / sx + "px");
    this.setProp("height", rect.height / sy + "px");
    this.layer.style.setProperty("--pansub-inset", this.controlsInset(rect) / sy + "px");
    this.layer.style.setProperty("--pansub-height", rect.height / sy + "px");
  }

  private schedule(): void {
    if (!this.frame && this.selected) {
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.layout();
      });
    }
  }

  mount(v: HTMLVideoElement | null): void {
    const next = this.adapter.findPlayer(v);
    if (this.selected !== v || this.host !== next || this.layer.parentElement !== next) {
      this.observer?.disconnect();
      this.selected = v;
      this.host = next;
      if (this.host && v) {
        this.isolate();
        this.host.appendChild(this.layer);
        this.observer?.observe(v);
        this.observer?.observe(this.host);
      } else {
        this.layer.remove();
      }
    }
    this.layout();
  }

  dispose(): void {
    this.events.abort();
    this.observer?.disconnect();
    if (this.frame) cancelAnimationFrame(this.frame);
    this.layer.remove();
    this.host = this.selected = null;
  }
}

export class XAdapter implements SiteAdapter {
  readonly id = "x" as const;
  readonly isYouTube = false;
  readonly isX = true;
  readonly scopedMediaSource = true;
  readonly patchNetworkRequests = false;
  readonly probeTimeoutMs = 2800;
  readonly pollIntervalMs = 500;

  readonly bridge: SiteBridgePolicy = {
    usesYouTubeApi: false,
    strictTrackOwnership: true,
    allowMuxedMp4Webm: true,
    allowSingleActiveFallback: false,
    allowDirectAndHlsProbe: false,
    enforceEpochOnAppend: false,
    preserveInitAcrossEpoch: false,
    emitIdleNavigation: false,
    hookHistoryNavigation: false,
    sendFinishProbe: false,
    earlyHook: () => true,
  };

  readonly timeline: SiteTimelinePolicy = {
    bindSingleVideoElement: true,
    fastProbeExitMs: 900,
    observeNativeTextTracks: true,
    preferCaptureOnProbeMiss: true,
    checkMediaChangeOnPoll: false,
    isCacheable: (_getVideoCount) => false,
    allowAutoDvrRewind: (v) => !Number.isFinite(v.duration),
  };

  readonly overlay: SiteOverlayPolicy = {
    usesIsolatedSurface: true,
    hideNativeCaptions: false,
    dismissOnCleanStop: true,
    liveCaptionExpiryMs: 6500,
    rebindOnFullscreenChange: true,
    resumeAfterEmptyMs: 8000,
  };

  getBroadcastKey(): string | undefined {
    return location.pathname.match(/^\/i\/broadcasts\/[^/]+/)?.[0];
  }

  getVideoId(): string {
    return location.origin + (this.getBroadcastKey() || location.pathname + (location.search || ""));
  }

  getVideoSource(v?: HTMLVideoElement | null): MediaProvider | string {
    return v?.srcObject || v?.currentSrc || v?.src || "";
  }

  findVideo(): HTMLVideoElement | null {
    const fs = document.fullscreenElement;
    if (fs instanceof HTMLVideoElement) return fs;
    let best: HTMLVideoElement | null = null;
    let score = -1;
    for (const v of (fs || document).querySelectorAll("video")) {
      const r = v.getBoundingClientRect();
      const width = Math.min(innerWidth, r.right) - Math.max(0, r.left);
      const height = Math.min(innerHeight, r.bottom) - Math.max(0, r.top);
      if (width < 120 || height < 70 || getComputedStyle(v).visibility !== "visible" || v.closest("[inert]")) {
        continue;
      }
      const checkVis = (v as HTMLVideoElement & { checkVisibility?: (o?: unknown) => boolean }).checkVisibility;
      if (
        checkVis &&
        !checkVis.call(v, { opacityProperty: true }) &&
        !v.nextElementSibling?.classList.contains("pansub-delay-canvas")
      ) {
        continue;
      }
      const playing = !v.paused && !v.ended;
      const audible = playing && !v.muted && v.volume > 0;
      const modal = v.closest('[role="dialog"], [aria-modal="true"]');
      const priority =
        Number(Boolean(modal)) * 8 +
        Number(audible) * 4 +
        Number(playing) * 2 +
        Number(v.duration === Infinity);
      const s = priority * 1e10 + width * height;
      if (s > score) {
        best = v;
        score = s;
      }
    }
    return best;
  }

  findPlayer(v: HTMLMediaElement | null = this.findVideo()): HTMLElement | null {
    if (!v) return null;
    const fs = document.fullscreenElement;
    if (fs === v) return null;
    let fallback: HTMLElement | null = null;
    for (let el = v.parentElement; el && el !== document.body; el = el.parentElement) {
      if (el === fs) return fallback || el;
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height || getComputedStyle(el).position === "static") continue;
      if (el.matches(X_PLAYER_SELECTOR)) return el;
      fallback ||= el;
      if (el.matches('article, [role="dialog"]')) break;
    }
    return fallback || (fs instanceof HTMLElement ? fs : null) || document.body;
  }

  getDockablePlayer(): HTMLElement | null {
    return this.findPlayer();
  }

  isLive(v?: HTMLMediaElement | null): boolean {
    return Boolean(
      this.getBroadcastKey() ||
        v?.duration === Infinity ||
        v?.srcObject instanceof MediaStream ||
        v?.closest('article, [data-testid="cellInnerDiv"]')?.querySelector('a[href*="/i/broadcasts/"]')
    );
  }

  isAdShowing(): boolean {
    return false;
  }

  getMediaTitle(): string {
    return defaultPageMediaTitle();
  }

  shouldPoll(active: boolean, hasButton: boolean): boolean {
    return active || hasButton || Boolean(document.querySelector("video"));
  }

  createOverlaySurface(): SiteOverlaySurface | null {
    return new XOverlaySurface(this);
  }

  resolveLaunchTarget(_idle: boolean, surface: SiteOverlaySurface | null): SiteLaunchTarget {
    const v = this.findVideo();
    surface?.mount(v);
    const dockHost = v && document.fullscreenElement !== v && surface ? surface.surface : null;
    return {
      host: dockHost,
      dockHost,
      fixedPodcast: false,
      video: v,
    };
  }

  watchSite(callbacks: SiteWatchCallbacks, signal: AbortSignal): () => void {
    let raf = 0;
    const schedule = () => {
      if (raf || signal.aborted) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        callbacks.onRefresh();
      });
    };
    const onMediaEvent = () => {
      callbacks.onRefresh();
      callbacks.onMediaPlay();
    };
    document.addEventListener("loadedmetadata", onMediaEvent, { capture: true, signal });
    document.addEventListener("play", onMediaEvent, { capture: true, signal });
    document.addEventListener("playing", onMediaEvent, { capture: true, signal });
    window.addEventListener("popstate", () => callbacks.onSpaNavigate(), { signal });
    window.addEventListener("scroll", schedule, { passive: true, capture: true, signal });
    document.addEventListener("durationchange", schedule, { capture: true, signal });
    document.addEventListener("emptied", schedule, { capture: true, signal });
    document.addEventListener("seeking", (e) => callbacks.onVideoSeeking(e.target), { capture: true, signal });

    const layer = callbacks.surface?.layer;
    const observer = new MutationObserver((records) => {
      if (
        records.some((r) =>
          [...r.addedNodes, ...r.removedNodes].some(
            (el) =>
              el === layer ||
              (el.nodeType === 1 && ((el as Element).matches("video") || (el as Element).querySelector("video")))
          )
        )
      ) {
        schedule();
      }
    });
    if (document.body) observer.observe(document.body, { childList: true, subtree: true });
    if (document.querySelector("video")) callbacks.onRefresh();

    return () => {
      observer.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }

  mountPlayerButton(
    host: ParentNode,
    existingBtn: HTMLButtonElement | null,
    onClick: () => void,
    state: { active: boolean; starting: boolean }
  ): HTMLButtonElement | null {
    return mountFloatingButton(host, existingBtn, onClick, state);
  }
}
