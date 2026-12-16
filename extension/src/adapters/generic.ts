import { defaultPageMediaTitle, mediaIndex, mountFloatingButton } from "./dom.ts";
import { isSmallSubframe } from "../shared/page-policy.ts";
import type {
  SiteAdapter,
  SiteBridgePolicy,
  SiteLaunchTarget,
  SiteOverlayPolicy,
  SiteOverlaySurface,
  SiteTimelinePolicy,
  SiteWatchCallbacks,
} from "./types.ts";

const KNOWN_PLAYER_SELECTORS = [
  "[data-media-player]",
  ".lesson-video-player",
  ".video-js",
  ".plyr",
  ".jwplayer",
  ".vp-video-wrapper",
  ".vp-player-inner",
  ".shaka-video-container",
  "[data-vjs-player]",
  "mux-player",
  "media-controller",
  "vds-media",
  ".video-player__container",
  '[data-a-target="video-player"]',
  ".watch-video",
  ".atvwebplayersdk-player-container",
  ".btm-media-client-element",
  '[data-purpose="video-player"]',
  ".rc-VideoMiniPlayer",
  ".bmpui-ui-uicontainer",
  ".mgp_videoWrapper",
  ".mhp1138_videoWrapper",
].join(", ");

const EARLY_STREAMING_HOST_RE = /(^|\.)(twitch\.tv|vimeo\.com|deeplearning\.ai|bilibili\.com|mux\.com)$/i;

const PODCAST_URL_HINT =
  /(?:\.(?:mp3|m4a|aac|ogg|opus|m3u8)(?:$|[?#&/])|podcast|episode|simplecast|megaphone|libsyn|podtrac|transistor|buzzsprout|acast|art19|omny|anchor\.fm|audioboom|spreaker|npr\.org)/i;

export function isPodcastAudio(m: HTMLMediaElement | null): m is HTMLAudioElement {
  if (!(m instanceof HTMLAudioElement)) return false;
  const src = m.currentSrc || m.src || m.querySelector<HTMLSourceElement>("source[src]")?.src || "";
  if (!src && !m.srcObject && m.readyState === 0) return false;
  if (!m.paused && !m.ended) return true;
  if (Number.isFinite(m.duration) && m.duration >= 30) return true;
  if (src && PODCAST_URL_HINT.test(src)) return true;
  return false;
}

export class GenericAdapter implements SiteAdapter {
  readonly id = "generic" as const;
  readonly isYouTube = false;
  readonly isX = false;
  readonly scopedMediaSource = true;
  readonly patchNetworkRequests = true;
  readonly probeTimeoutMs = 2800;
  readonly pollIntervalMs = 1200;

  readonly bridge: SiteBridgePolicy = {
    usesYouTubeApi: false,
    strictTrackOwnership: false,
    allowMuxedMp4Webm: true,
    allowSingleActiveFallback: true,
    allowDirectAndHlsProbe: true,
    enforceEpochOnAppend: true,
    preserveInitAcrossEpoch: false,
    emitIdleNavigation: false,
    hookHistoryNavigation: false,
    sendFinishProbe: false,
    earlyHook: (hostname = typeof location !== "undefined" ? location.hostname : "") =>
      EARLY_STREAMING_HOST_RE.test(hostname),
  };

  readonly timeline: SiteTimelinePolicy = {
    bindSingleVideoElement: true,
    fastProbeExitMs: 900,
    observeNativeTextTracks: true,
    preferCaptureOnProbeMiss: false,
    checkMediaChangeOnPoll: true,
    isCacheable: (getVideoCount) => getVideoCount() <= 1,
    allowAutoDvrRewind: () => true,
  };

  readonly overlay: SiteOverlayPolicy = {
    usesIsolatedSurface: false,
    hideNativeCaptions: true,
    dismissOnCleanStop: false,
    liveCaptionExpiryMs: 0,
    rebindOnFullscreenChange: false,
    resumeAfterEmptyMs: 0,
  };

  private cachedMedia: HTMLMediaElement | null = null;
  private cachedMediaAt = 0;
  private cachedRevision = -1;
  private cachedIdle = false;

  getVideoId(): string {
    return location.origin + location.pathname + (location.search || "");
  }

  findVideo(idle = false): HTMLMediaElement | null {
    if (idle && isSmallSubframe()) return null;
    const index = mediaIndex();
    const now = performance.now();
    const cached = this.cachedMedia;
    // Cache misses and paused elements too. Changes in the indexed tree or
    // playback invalidate the cache immediately, including inside shadow roots.
    if (
      this.cachedRevision === index.revision &&
      this.cachedIdle === idle &&
      now - this.cachedMediaAt < 750 &&
      (!cached || cached.isConnected) &&
      (!document.fullscreenElement || (cached && document.fullscreenElement.contains(cached)))
    ) {
      return cached;
    }
    let best: HTMLMediaElement | null = null;
    let score = -1;
    for (const m of index.media) {
      if (m instanceof HTMLAudioElement) {
        if (
          idle &&
          (!isPodcastAudio(m) || (m.paused && !m.readyState) || (!m.controls && (m.loop || m.duration < 10)))
        )
          continue;
        const src = m.currentSrc || m.src || m.querySelector<HTMLSourceElement>("source[src]")?.src || "";
        if (!src && !m.srcObject && m.readyState === 0) continue;
        const playing = !m.paused && !m.ended;
        const s =
          (playing ? 1e9 : 0) +
          (m.readyState > 0 ? 1e6 : 0) +
          (Number.isFinite(m.duration) && m.duration >= 20 ? 5e5 : 0) +
          (src && PODCAST_URL_HINT.test(src) ? 2e5 : 0) +
          (src || m.srcObject ? 1e4 : 0);
        if (s > score) {
          best = m;
          score = s;
        }
        continue;
      }
      const v = m as HTMLVideoElement;
      if (idle) {
        // Keep the launcher on a dedicated, explicitly sized player shell
        // waiting for its first source. Ignore lazy embeds and GIF previews.
        if (v.paused && !v.readyState) {
          const standalone =
            v.preload !== "none" &&
            !v.src &&
            !v.querySelector("source") &&
            v.width >= 480 &&
            v.height >= 270 &&
            v.parentElement?.parentElement === document.body &&
            document.body.childElementCount === 1;
          if (!standalone) continue;
        } else if (!v.controls && (v.paused || v.muted || v.loop) && !v.closest(KNOWN_PLAYER_SELECTORS)) {
          continue;
        }
      }
      const rect = v.getBoundingClientRect();
      if (idle && (rect.width < 220 || rect.height < 130)) continue;
      if ((rect.width < 120 || rect.height < 70) && v.readyState === 0) continue;
      const style = getComputedStyle(v);
      if (style.visibility === "hidden" || (idle && style.opacity === "0")) continue;
      const inView =
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom > 0 &&
        rect.right > 0 &&
        rect.top < window.innerHeight &&
        rect.left < window.innerWidth;
      const majorPlayer = rect.width >= 260 && rect.height >= 150;
      const s =
        (document.fullscreenElement?.contains(v) ? 1e10 : 0) +
        (inView && majorPlayer ? 2e9 : 0) +
        (!v.paused && !v.ended ? 1e9 : 0) +
        (!v.muted && majorPlayer ? 5e8 : 0) +
        (v.readyState > 0 ? 1e6 : 0) +
        rect.width * rect.height;
      if (s > score) {
        best = v;
        score = s;
      }
    }
    this.cachedRevision = index.revision;
    this.cachedIdle = idle;
    this.cachedMedia = best;
    this.cachedMediaAt = now;
    return best;
  }

  findPlayer(v: HTMLMediaElement | null = this.findVideo()): HTMLElement | null {
    if (!v || v instanceof HTMLAudioElement) return null;
    const root = v.getRootNode?.();
    if (root && root instanceof ShadowRoot && root.host instanceof HTMLElement) {
      return root.host;
    }
    const known = v.closest<HTMLElement>(KNOWN_PLAYER_SELECTORS);
    if (known) return known;
    const vRect = v.getBoundingClientRect();
    if (vRect.width < 160 || vRect.height < 90) return null;
    let cur = v.parentElement;
    for (let i = 0; i < 5 && cur && cur !== document.body && cur !== document.documentElement; i++, cur = cur.parentElement) {
      const style = getComputedStyle(cur);
      if (style.position === "static") continue;
      const r = cur.getBoundingClientRect();
      if (
        r.width >= vRect.width * 0.9 &&
        r.height >= vRect.height * 0.9 &&
        r.width <= vRect.width * 1.25 &&
        r.height <= Math.max(vRect.height * 1.45, vRect.height + 120)
      ) {
        return cur;
      }
    }
    return null;
  }

  getDockablePlayer(v = this.findVideo()): HTMLElement | null {
    if (!v || v instanceof HTMLAudioElement) return null;
    const host = this.findPlayer(v);
    if (!host) return null;
    const r = v.getBoundingClientRect();
    if (r.width < 220 || r.height < 130) return null;
    try {
      if (getComputedStyle(host).position === "static") return null;
    } catch {
      return null;
    }
    return host;
  }

  isLive(v?: HTMLMediaElement | null): boolean {
    return Boolean(v?.duration === Infinity);
  }

  getBroadcastKey(): string | undefined {
    return undefined;
  }

  getVideoSource(v?: HTMLMediaElement | null): MediaProvider | string {
    return v?.srcObject || v?.currentSrc || v?.src || "";
  }

  isAdShowing(): boolean {
    return false;
  }

  getMediaTitle(): string {
    return defaultPageMediaTitle();
  }

  shouldPoll(active: boolean): boolean {
    return active;
  }

  createOverlaySurface(): SiteOverlaySurface | null {
    return null;
  }

  resolveLaunchTarget(idle: boolean): SiteLaunchTarget {
    const media = this.findVideo(idle);
    const dockHost = this.getDockablePlayer(media);
    const fixedPodcast = !dockHost && isPodcastAudio(media);
    return {
      host: dockHost || (fixedPodcast ? document.body : null),
      dockHost,
      fixedPodcast,
      video: media,
    };
  }

  watchSite(callbacks: SiteWatchCallbacks, signal: AbortSignal): () => void {
    let mediaFrame = 0;
    const schedule = () => {
      if (mediaFrame || signal.aborted) return;
      mediaFrame = requestAnimationFrame(() => {
        mediaFrame = 0;
        callbacks.onRefresh();
        callbacks.onMediaPlay();
      });
    };
    const watchMedia = () => {
      if (isSmallSubframe()) return;
      window.removeEventListener("resize", watchMedia);
      const index = mediaIndex();
      index.watch(schedule, signal);
      if (index.media.size) schedule();
      document.addEventListener("visibilitychange", schedule, { signal });
    };
    if (isSmallSubframe()) window.addEventListener("resize", watchMedia, { signal });
    else watchMedia();

    return () => {
      window.removeEventListener("resize", watchMedia);
      if (mediaFrame) cancelAnimationFrame(mediaFrame);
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
