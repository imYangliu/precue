export type SiteId = "youtube" | "x" | "generic";

export interface SiteBridgePolicy {
  readonly usesYouTubeApi: boolean;
  readonly strictTrackOwnership: boolean;
  readonly allowMuxedMp4Webm: boolean;
  readonly allowSingleActiveFallback: boolean;
  readonly allowDirectAndHlsProbe: boolean;
  readonly enforceEpochOnAppend: boolean;
  readonly preserveInitAcrossEpoch: boolean;
  readonly emitIdleNavigation: boolean;
  readonly hookHistoryNavigation: boolean;
  readonly sendFinishProbe: boolean;
  earlyHook(hostname?: string): boolean;
}

export interface SiteTimelinePolicy {
  readonly bindSingleVideoElement: boolean;
  readonly fastProbeExitMs: number | null;
  readonly observeNativeTextTracks: boolean;
  readonly preferCaptureOnProbeMiss: boolean;
  readonly checkMediaChangeOnPoll: boolean;
  isCacheable(getVideoCount: () => number): boolean;
  allowAutoDvrRewind(v: HTMLMediaElement): boolean;
}

export interface SiteOverlayPolicy {
  readonly usesIsolatedSurface: boolean;
  readonly hideNativeCaptions: boolean;
  readonly dismissOnCleanStop: boolean;
  readonly liveCaptionExpiryMs: number;
  readonly rebindOnFullscreenChange: boolean;
  readonly resumeAfterEmptyMs: number;
}

export interface SiteOverlaySurface {
  readonly layer: HTMLElement;
  readonly surface: HTMLElement | ShadowRoot;
  mount(v: HTMLVideoElement | null): void;
  layout(): void;
  dispose(): void;
}

export interface SiteWatchCallbacks {
  onRefresh: () => void;
  onMediaPlay: () => void;
  onSpaNavigate: () => void;
  onVideoSeeking: (target: EventTarget | null) => void;
  surface: SiteOverlaySurface | null;
}

export interface SiteLaunchTarget {
  host: ParentNode | null;
  dockHost: HTMLElement | ShadowRoot | null;
  fixedPodcast: boolean;
  video: HTMLMediaElement | null;
}

export interface SiteAdapter {
  readonly id: SiteId;
  readonly isYouTube: boolean;
  readonly isX: boolean;
  readonly scopedMediaSource: boolean;
  readonly patchNetworkRequests: boolean;
  readonly probeTimeoutMs: number;
  readonly pollIntervalMs: number;

  readonly bridge: SiteBridgePolicy;
  readonly timeline: SiteTimelinePolicy;
  readonly overlay: SiteOverlayPolicy;

  /** Canonical identifier for the currently watched video/audio route. */
  getVideoId(): string;
  /** Primary visible/active <video> or podcast <audio> element on the page. */
  findVideo(idle?: boolean): HTMLMediaElement | null;
  /** Positioned player container surrounding the active video (for docking controls/overlay). */
  findPlayer(video?: HTMLMediaElement | null): HTMLElement | null;
  /** Container suitable for docking the subtitle overlay & launch button. */
  getDockablePlayer(video?: HTMLMediaElement | null): HTMLElement | null;
  /** Whether the media is a livestream or broadcast. */
  isLive(video?: HTMLMediaElement | null): boolean;
  /** Broadcast path key on X, if applicable. */
  getBroadcastKey(): string | undefined;
  /** Media source identity used to detect in-place media replacement. */
  getVideoSource(video?: HTMLMediaElement | null): MediaProvider | string;
  /** Whether an ad is currently showing (suppresses timeline captions). */
  isAdShowing(): boolean;
  /** Best human-readable title for the active media on this site. */
  getMediaTitle(): string;
  /** Whether the periodic poll tick should run on this site in the current state. */
  shouldPoll(active: boolean, hasButton: boolean): boolean;
  /** Optional isolated Shadow DOM overlay surface owned by the site adapter. */
  createOverlaySurface(): SiteOverlaySurface | null;
  /** Resolves where the launch button and subtitle overlay should mount. */
  resolveLaunchTarget(idle: boolean, surface: SiteOverlaySurface | null): SiteLaunchTarget;
  /** Attaches site-specific DOM / navigation / playback watchers; returns cleanup callback. */
  watchSite(callbacks: SiteWatchCallbacks, signal: AbortSignal): () => void;
  /** Mounts or updates the player launch button. */
  mountPlayerButton(
    host: ParentNode,
    existingBtn: HTMLButtonElement | null,
    onClick: () => void,
    state: { active: boolean; starting: boolean }
  ): HTMLButtonElement | null;
}
