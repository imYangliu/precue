import { createTranslateIconSvg, defaultPageMediaTitle } from "./dom.ts";
import type {
  SiteAdapter,
  SiteBridgePolicy,
  SiteLaunchTarget,
  SiteOverlayPolicy,
  SiteOverlaySurface,
  SiteTimelinePolicy,
  SiteWatchCallbacks,
} from "./types.ts";

export class YouTubeAdapter implements SiteAdapter {
  readonly id = "youtube" as const;
  readonly isYouTube = true;
  readonly isX = false;
  readonly scopedMediaSource = true;
  readonly patchNetworkRequests = true;
  readonly probeTimeoutMs = 10000;
  readonly pollIntervalMs = 750;

  readonly bridge: SiteBridgePolicy = {
    usesYouTubeApi: true,
    strictTrackOwnership: false,
    allowMuxedMp4Webm: false,
    allowSingleActiveFallback: false,
    allowDirectAndHlsProbe: false,
    enforceEpochOnAppend: true,
    preserveInitAcrossEpoch: true,
    emitIdleNavigation: true,
    hookHistoryNavigation: true,
    sendFinishProbe: true,
    earlyHook: () => true,
  };

  readonly timeline: SiteTimelinePolicy = {
    bindSingleVideoElement: false,
    fastProbeExitMs: null,
    observeNativeTextTracks: false,
    preferCaptureOnProbeMiss: false,
    checkMediaChangeOnPoll: false,
    isCacheable: (_getVideoCount) => true,
    allowAutoDvrRewind: () => true,
  };

  readonly overlay: SiteOverlayPolicy = {
    usesIsolatedSurface: false,
    hideNativeCaptions: true,
    dismissOnCleanStop: true,
    liveCaptionExpiryMs: 0,
    rebindOnFullscreenChange: false,
    resumeAfterEmptyMs: 0,
  };

  getVideoId(): string {
    return (
      new URL(location.href).searchParams.get("v") ||
      location.pathname.match(/^\/(?:live|embed|shorts)\/([^/]+)/)?.[1] ||
      ""
    );
  }

  findVideo(): HTMLVideoElement | null {
    return document.querySelector<HTMLVideoElement>("#movie_player video, .html5-video-player video");
  }

  findPlayer(): HTMLElement | null {
    return document.querySelector<HTMLElement>("#movie_player, .html5-video-player");
  }

  getDockablePlayer(): HTMLElement | null {
    return this.getVideoId() ? this.findPlayer() : null;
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
    return Boolean(this.findPlayer()?.classList.contains("ad-showing"));
  }

  getMediaTitle(): string {
    const ytTitle = document.querySelector("h1.ytd-watch-metadata yt-formatted-string, #title h1")?.textContent?.trim();
    return ytTitle || defaultPageMediaTitle();
  }

  shouldPoll(): boolean {
    return true;
  }

  createOverlaySurface(): SiteOverlaySurface | null {
    return null;
  }

  resolveLaunchTarget(): SiteLaunchTarget {
    const dockHost = this.getDockablePlayer();
    return {
      host: dockHost,
      dockHost,
      fixedPodcast: false,
      video: this.findVideo(),
    };
  }

  watchSite(callbacks: SiteWatchCallbacks, signal: AbortSignal): () => void {
    callbacks.onRefresh();
    document.addEventListener("yt-navigate-finish", () => callbacks.onSpaNavigate(), { signal });
    document.addEventListener("playing", () => callbacks.onMediaPlay(), { capture: true, signal });
    return () => {};
  }

  mountPlayerButton(
    host: ParentNode,
    existingBtn: HTMLButtonElement | null,
    onClick: () => void,
    state: { active: boolean; starting: boolean }
  ): HTMLButtonElement | null {
    const controls = (host as HTMLElement).querySelector?.(".ytp-right-controls");
    if (!controls) return existingBtn;
    let btn = existingBtn;
    if (!btn) {
      btn = document.createElement("button");
      btn.className = "ytp-button pansub-ytp-btn";
      btn.type = "button";
      btn.appendChild(createTranslateIconSvg(24, { badge: true, className: "pansub-ytp-icon" }));
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!e.isTrusted) return;
        onClick();
      });
    }
    if (!controls.contains(btn)) {
      const cc = controls.querySelector(".ytp-subtitles-button");
      if (cc) cc.after(btn);
      else controls.prepend(btn);
    }
    const label = state.starting
      ? "PreCue 双语字幕启动中…"
      : state.active
        ? "关闭 PreCue 双语字幕"
        : "开启 PreCue 双语字幕";
    btn.title = label;
    btn.setAttribute("aria-label", label);
    btn.setAttribute("aria-pressed", String(state.active));
    btn.classList.toggle("pansub-ytp-starting", Boolean(state.starting));
    btn.disabled = state.starting;
    return btn;
  }
}
