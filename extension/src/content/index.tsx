/**
 * Isolated-world content script UI & lifecycle shell.
 * Composes SiteAdapter, MainWorldBridgeClient, SubtitleSession, FullscreenCaptions,
 * PipSubtitleWindow, WebpageTranslator, and declarative Preact UI (OverlayRoot + Drawer).
 */
import { render as preactRender } from "preact";
import { resolveSiteAdapter, type SiteOverlaySurface } from "../adapters/index.ts";
import { exportLatency } from "../shared/lookahead-core.ts";
import { evaluateMediaAutoStart, hasChineseCaptionTrack, isVerificationFrame } from "../shared/page-policy.ts";
import { sendRuntime } from "../shared/protocol.ts";
import type { DebugLogEntry } from "../shared/types.ts";
import { defaultBridgeClient } from "./bridge-client.ts";
import { buildPlainText, buildSRT, downloadFile, timestampSlug } from "./exporters.ts";
import { FullscreenCaptions } from "./fullscreen.ts";
import { WebpageTranslator } from "./page-translator.ts";
import { SubtitleSession } from "./subtitle-session.ts";
import { clearTimelineMemoryCaches } from "./timeline.ts";
import { Drawer } from "./ui/Drawer.tsx";
import { OverlayRoot } from "./ui/OverlayRoot.tsx";
import { isDocumentPipSupported, PipSubtitleWindow } from "./ui/PipOverlay.tsx";
import type { DisplayMode, SubtitleStyle } from "./ui/types.ts";
import { VideoDelayController } from "./video-delay.ts";

declare global {
  interface Window {
    __PANSUB_OVERLAY_INITIALIZED__?: boolean;
  }
  var PanSubTimeline: SubtitleSession | undefined;
}

(() => {
  if (isVerificationFrame() || window.__PANSUB_OVERLAY_INITIALIZED__) return;
  window.__PANSUB_OVERLAY_INITIALIZED__ = true;

  const DISPLAY_MODES: DisplayMode[] = ["bilingual", "zh", "src"];
  const SUBTITLE_STYLES: SubtitleStyle[] = ["card", "youtube", "cinema"];

  const adapter = resolveSiteAdapter();
  const bridge = defaultBridgeClient;
  const session = new SubtitleSession(adapter, { bridge });
  const fullscreen = new FullscreenCaptions();
  const pipOverlay = new PipSubtitleWindow();
  const pipSupported = isDocumentPipSupported();
  let translator: WebpageTranslator | undefined;
  const pageTranslator = () => (translator ??= new WebpageTranslator());
  const listeners = new AbortController();
  const { signal } = listeners;
  const siteSurface: SiteOverlaySurface | null = adapter.createOverlaySurface();
  let stopSiteWatch: (() => void) | null = null;

  // Exposed for Playwright E2E inspection and page diagnostics.
  globalThis.PanSubTimeline = session;
  (globalThis as Record<string, unknown>).VideoDelayController = VideoDelayController;

  const ui = {
    displayMode: "bilingual" as DisplayMode,
    subtitleStyle: "card" as SubtitleStyle,
    zhSize: 24,
    bgAlpha: 0.84,
    maxVisible: 2,
    drawerOpen: false,
    drawerTab: "history" as "history" | "logs",
    drawerQuery: "",
    customPos: null as { xRatio: number; bottomRatio: number } | null,
    starSaved: false,
  };

  let pageLogs: DebugLogEntry[] = [];
  let playerButton: HTMLButtonElement | null = null;
  let hiddenPlayer: HTMLElement | null = null;
  let starting = false;
  let navRestarting = false;
  let isDragging = false;
  let starTimer: ReturnType<typeof setTimeout> | undefined;
  let autoStartCfg: { enabled: boolean; sites: string[]; sourceLanguage: string; fetchedAt: number } | null = null;
  let autoStartAttemptedVideoId = "";
  let userStoppedVideoId = "";
  let autoStartChecking = false;

  let rootEl: HTMLDivElement | null = null;
  let linesEl: HTMLDivElement | null = null;
  let overlayMount: HTMLElement | null = null;
  let drawerMount: HTMLElement | null = null;

  let surfaceVideo: HTMLVideoElement | null = null;
  let surfaceSource: MediaProvider | string = "";
  let surfaceRoute = "";
  let surfaceLive = false;
  let surfaceResumeUntil = 0;

  let observedPlayer: Element | null = null;
  const playerResizeObserver =
    typeof ResizeObserver === "function"
      ? new ResizeObserver(() => {
          if (overlayMount) renderUI();
        })
      : null;

  session.setOnChange(() => renderUI());

  function ensureMounts(): void {
    if (!overlayMount) {
      loadPrefs();
      document.querySelectorAll("#pansub-overlay-root, #pansub-drawer, pansub-drawer-mount").forEach((el) => el.remove());
      const rootDiv = document.createElement("div");
      rootDiv.id = "pansub-overlay-root";
      overlayMount = rootDiv;
      rootEl = rootDiv;
      drawerMount = document.createElement("pansub-drawer-mount");
      drawerMount.style.cssText = "display:contents!important";
    }
    const host = getMountHost();
    if (host && overlayMount.parentNode !== host) {
      host.appendChild(overlayMount);
    }
    const fs = document.fullscreenElement;
    const drawerHost = fs && !(fs instanceof HTMLVideoElement) ? fs : document.body;
    if (drawerHost && drawerMount && drawerMount.parentElement !== drawerHost) {
      drawerHost.appendChild(drawerMount);
    }
  }

  function getMountHost(): HTMLElement | ShadowRoot {
    if (siteSurface) return siteSurface.surface;
    const fs = document.fullscreenElement;
    const player = adapter.getDockablePlayer();
    if (fs instanceof HTMLVideoElement) return document.body;
    if (fs) {
      if (player && (fs === player || fs.contains(player))) return player;
      if (fs instanceof HTMLElement) return fs;
    }
    return player || document.body;
  }

  function getPositionContainerRect() {
    if (siteSurface && surfaceVideo) return surfaceVideo.getBoundingClientRect();
    const player = adapter.getDockablePlayer();
    if (player && overlayMount?.parentNode === player) {
      const r = player.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return r;
    }
    return {
      left: 0,
      top: 0,
      right: window.innerWidth,
      bottom: window.innerHeight,
      width: window.innerWidth,
      height: window.innerHeight,
    };
  }

  function clampCustomPos(pos: { xRatio: number; bottomRatio: number }) {
    const container = getPositionContainerRect();
    const rect = rootEl?.getBoundingClientRect();
    const boxWidth = rect?.width || 0;
    const boxHeight = rect?.height || 0;
    const minXRatio = container.width > 0 && boxWidth > 0 ? Math.min(0.5, (boxWidth / 2 + 12) / container.width) : 0.12;
    const xRatio = Math.min(1 - minXRatio, Math.max(minXRatio, pos.xRatio));
    const maxBottomRatio =
      container.height > 0 && boxHeight > 0 ? Math.max(0.06, 1 - (boxHeight + 48) / container.height) : 0.84;
    const bottomRatio = Math.min(maxBottomRatio, Math.max(0.02, pos.bottomRatio));
    return { xRatio, bottomRatio };
  }

  function syncNativeFullscreen(): void {
    const text =
      document.fullscreenElement instanceof HTMLVideoElement && session.active && !session.dismissed && linesEl
        ? Array.from(linesEl.querySelectorAll(".pansub-pill-text"), (el) => el.textContent).join("\n")
        : "";
    fullscreen.show(text);
  }

  let prefsSaveSeq = 0;

  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === "local" && changes.overlayPrefs && !chrome.extension?.inIncognitoContext) loadPrefs();
  });
  function savePrefs(field?: "displayMode" | "subtitleStyle" | "customPos" | "zhSize"): void {
    prefsSaveSeq++;
    chrome.runtime
      .sendMessage({
        type: "SAVE_PREFS",
        prefs: field
          ? { [field]: ui[field] }
          : {
              prefsVersion: 3,
              displayMode: ui.displayMode,
              subtitleStyle: ui.subtitleStyle,
              zhSize: ui.zhSize,
              bgAlpha: ui.bgAlpha,
              customPos: ui.customPos,
            },
      })
      .catch(() => {});
  }

  function loadPrefs(): void {
    const seqAtStart = prefsSaveSeq;
    chrome.runtime
      .sendMessage({ type: "GET_PREFS" })
      .then((res: { overlayPrefs?: Record<string, unknown> }) => {
        if (seqAtStart !== prefsSaveSeq) return;
        const p = res?.overlayPrefs;
        if (!p) return;
        const isV3 = Number(p.prefsVersion) >= 3;
        if (DISPLAY_MODES.includes(p.displayMode as DisplayMode)) ui.displayMode = p.displayMode as DisplayMode;
        if (SUBTITLE_STYLES.includes(p.subtitleStyle as SubtitleStyle)) {
          ui.subtitleStyle = !isV3 && p.subtitleStyle === "youtube" ? "card" : (p.subtitleStyle as SubtitleStyle);
        }
        if (typeof p.zhSize === "number") {
          const migrated = !isV3 && (p.zhSize === 22 || p.zhSize === 28) ? 24 : p.zhSize;
          ui.zhSize = Math.min(52, Math.max(16, migrated));
        }
        if (typeof p.bgAlpha === "number") {
          const migratedAlpha = !isV3 && p.bgAlpha === 0.78 ? 0.84 : p.bgAlpha;
          ui.bgAlpha = Math.min(0.95, Math.max(0, migratedAlpha));
        }
        const cp = p.customPos as { xRatio?: number; bottomRatio?: number } | undefined;
        if (isV3 && cp && typeof cp.xRatio === "number" && typeof cp.bottomRatio === "number") {
          ui.customPos = {
            xRatio: Math.min(0.9, Math.max(0.1, cp.xRatio)),
            bottomRatio: Math.min(0.86, Math.max(0.02, cp.bottomRatio)),
          };
        } else {
          ui.customPos = null;
        }
        renderUI();
        if (!isV3) savePrefs();
      })
      .catch(() => {});
  }

  function updateIsolatedSurface(found: HTMLMediaElement | null, initial = false): void {
    if (!siteSurface) return;
    const v = found instanceof HTMLVideoElement ? found : null;
    const route = adapter.getVideoId();
    const src = adapter.getVideoSource(v);
    const changed = surfaceRoute !== route || surfaceVideo !== v || surfaceSource !== src;
    surfaceVideo = v;
    surfaceRoute = route;
    surfaceSource = src;
    const wasLive = surfaceLive;
    surfaceLive = adapter.isLive(v);
    session.setSurfaceLive(surfaceLive);
    if (!initial && changed && session.active && !navRestarting) {
      if (session.timeline) void handleSpaNavigation(true);
      else session.handleSurfaceCaptureReset(v);
    }
    if (!changed && wasLive !== surfaceLive) {
      session.handleSurfaceLiveChanged();
    }
    if (v && surfaceResumeUntil && !starting && !navRestarting) {
      const resume = Date.now() < surfaceResumeUntil;
      surfaceResumeUntil = 0;
      if (resume) void startPlayer();
    }
  }

  function playerUI(): void {
    if (!chrome.runtime?.id) return;
    const launch = adapter.resolveLaunchTarget(!session.active && !starting, siteSurface);
    if (siteSurface) updateIsolatedSurface(launch.video);
    const { host, dockHost, fixedPodcast } = launch;
    syncNativeFullscreen();
    if (hiddenPlayer && (hiddenPlayer !== dockHost || !session.active)) {
      hiddenPlayer.classList.remove("pansub-hide-yt-cc");
      hiddenPlayer = null;
    }
    if (!host) {
      playerButton?.remove();
      return;
    }
    if (session.active) {
      if (adapter.overlay.hideNativeCaptions && dockHost instanceof HTMLElement) {
        dockHost.classList.add("pansub-hide-yt-cc");
        hiddenPlayer = dockHost;
      }
      if (overlayMount && !isDragging) {
        ensureMounts();
        renderUI();
      }
    }
    playerButton = adapter.mountPlayerButton(
      host,
      playerButton,
      () => {
        if (starting) return;
        if (session.active) {
          userStoppedVideoId = adapter.getVideoId();
          chrome.runtime.sendMessage({ type: "STOP_CAPTURE" }).catch(() => {});
        } else {
          userStoppedVideoId = "";
          void startPlayer();
        }
      },
      { active: session.active, starting }
    );
    if (playerButton) {
      playerButton.classList.toggle("pansub-float-fixed", fixedPodcast);
    }
  }

  async function startPlayer(silent = false): Promise<void> {
    starting = true;
    playerUI();
    try {
      const response = (await chrome.runtime.sendMessage({ type: "START_PAGE_SESSION" })) as {
        ok?: boolean;
        error?: string;
      };
      if (!response?.ok) throw new Error(response?.error || "请刷新页面后重试。");
    } catch (e) {
      if (!silent) {
        ensureMounts();
        session.dismissed = false;
        session.error = (e as Error).message;
        renderUI();
      }
    } finally {
      starting = false;
      playerUI();
    }
  }

  async function maybeAutoStart(): Promise<void> {
    if (!chrome.runtime?.id || session.active || starting || navRestarting || autoStartChecking) return;
    if (document.visibilityState !== "visible") return;
    const vid = adapter.getVideoId();
    if (!vid || vid === autoStartAttemptedVideoId || vid === userStoppedVideoId) return;
    const v = adapter.findVideo(true);
    if (!v || v.paused || v.ended || v.readyState < 1) return;

    autoStartChecking = true;
    try {
      const now = Date.now();
      if (!autoStartCfg || now - autoStartCfg.fetchedAt > 15_000) {
        const res = (await sendRuntime<"GET_AUTO_START_CONFIG">({ type: "GET_AUTO_START_CONFIG" }).catch(() => null)) as
          | { ok?: boolean; enabled?: boolean; sites?: string[]; sourceLanguage?: string }
          | null;
        if (!res?.ok) return;
        autoStartCfg = {
          enabled: Boolean(res.enabled),
          sites: Array.isArray(res.sites) ? res.sites : [],
          sourceLanguage: res.sourceLanguage || "auto",
          fetchedAt: now,
        };
      }
      const preCheck = evaluateMediaAutoStart({
        enabled: autoStartCfg.enabled,
        hostname: location.hostname,
        pathname: location.pathname,
        sites: autoStartCfg.sites,
      });
      if (!preCheck.eligible) return;

      const tracks = await bridge.peekMeta(vid);
      if (session.active || starting || adapter.getVideoId() !== vid || userStoppedVideoId === vid) return;
      const decision = evaluateMediaAutoStart({
        enabled: autoStartCfg.enabled,
        hostname: location.hostname,
        pathname: location.pathname,
        sites: autoStartCfg.sites,
        signals: {
          tracks,
          title: adapter.getMediaTitle(),
          htmlLang: document.documentElement.lang,
          sourceLanguage: autoStartCfg.sourceLanguage,
        },
      });
      autoStartAttemptedVideoId = vid;
      if (!decision.eligible) return;
      await startPlayer(true);
    } finally {
      autoStartChecking = false;
    }
  }

  async function handleSpaNavigation(mediaChanged = false): Promise<void> {
    if (!mediaChanged) playerUI();
    const tl = session.timeline;
    if (navRestarting || !tl || (!mediaChanged && tl.videoId === adapter.getVideoId())) return;
    navRestarting = true;
    try {
      await chrome.runtime.sendMessage({ type: "STOP_CAPTURE" });
      const nextVid = adapter.getVideoId();
      if (nextVid && adapter.findVideo()) {
        if (adapter.bridge.usesYouTubeApi) {
          const tracks = await bridge.peekMeta(nextVid);
          if (hasChineseCaptionTrack(tracks)) {
            autoStartAttemptedVideoId = nextVid;
            return;
          }
        }
        await startPlayer();
      } else if (adapter.overlay.resumeAfterEmptyMs > 0) {
        surfaceResumeUntil = Date.now() + adapter.overlay.resumeAfterEmptyMs;
      }
    } finally {
      navRestarting = false;
    }
  }

  function openDrawerTab(tab: "history" | "logs"): void {
    if (ui.drawerOpen && ui.drawerTab === tab) {
      ui.drawerOpen = false;
      renderUI();
      return;
    }
    ui.drawerTab = tab;
    ui.drawerOpen = true;
    renderUI();
    if (tab === "logs") {
      chrome.runtime
        .sendMessage({ type: "GET_DEBUG_LOGS" })
        .then((res: { logs?: DebugLogEntry[] }) => {
          if (Array.isArray(res?.logs)) pageLogs = res.logs;
          renderUI();
        })
        .catch(() => renderUI());
    }
  }

  function toggleMediaPlayback(): void {
    const v = adapter.findVideo();
    if (!v) return;
    if (v.paused) v.play?.().catch(() => {});
    else v.pause?.();
    renderUI();
  }

  function seekMediaDelta(deltaSec: number): void {
    const v = adapter.findVideo();
    if (!v || !Number.isFinite(v.currentTime)) return;
    session.seekRelative(v,deltaSec);
  }

  function handleTogglePip(): void {
    if (!pipSupported) return;
    if (pipOverlay.isOpen) {
      pipOverlay.close();
      renderUI();
      return;
    }
    void pipOverlay
      .open({
        onTick: () => session.tickFromPip(),
        onClose: () => renderUI(),
        onTogglePlay: toggleMediaPlayback,
        onSeekDelta: seekMediaDelta,
      })
      .then((opened) => {
        if (opened) renderUI();
      })
      .catch(() => {});
  }

  function cycleDisplayMode(): void {
    ui.displayMode = DISPLAY_MODES[(DISPLAY_MODES.indexOf(ui.displayMode) + 1) % DISPLAY_MODES.length];
    savePrefs("displayMode");
    renderUI();
  }

  function adjustFontSize(delta: number): void {
    ui.zhSize = Math.min(52, Math.max(16, ui.zhSize + delta));
    savePrefs("zhSize");
    renderUI();
  }

  function renderUI(): void {
    if (!overlayMount || !drawerMount) return;

    const player = siteSurface ? surfaceVideo : adapter.getDockablePlayer();
    const dock = Boolean(player && (siteSurface || overlayMount.parentNode === player));
    if (playerResizeObserver) {
      const nextObserved = dock ? player : null;
      if (observedPlayer !== nextObserved) {
        if (observedPlayer) playerResizeObserver.unobserve(observedPlayer);
        if (nextObserved) playerResizeObserver.observe(nextObserved);
        observedPlayer = nextObserved;
      }
    }
    const container = getPositionContainerRect();
    const compact = Boolean(
      dock &&
        !document.fullscreenElement &&
        ((container.height > 0 && container.height < 380) || (container.width > 0 && container.width < 560))
    );
    const posStyle = ui.customPos
      ? (() => {
          const { xRatio, bottomRatio } = clampCustomPos(ui.customPos);
          return {
            left: `${(xRatio * 100).toFixed(2)}%`,
            bottom: `${(bottomRatio * 100).toFixed(2)}%`,
            top: "auto",
            transform: "translateX(-50%)",
          };
        })()
      : {};

    const vm = session.getViewModel({ maxVisible: ui.maxVisible });

    preactRender(
      <OverlayRoot
        visible={vm.visible}
        active={vm.active}
        isX={adapter.overlay.usesIsolatedSurface}
        isFullscreen={Boolean(document.fullscreenElement)}
        isShort={Boolean(player && player.getBoundingClientRect().height < 240)}
        docked={dock}
        compact={compact}
        customPos={ui.customPos}
        posStyle={posStyle}
        displayMode={ui.displayMode}
        subtitleStyle={ui.subtitleStyle}
        zhSize={ui.zhSize}
        bgAlpha={ui.bgAlpha}
        showBar={vm.showBar}
        gap={vm.gap}
        dotClass={vm.dotClass}
        statusText={vm.statusText}
        error={vm.error}
        hasTimeline={vm.hasTimeline}
        delayMs={vm.delayMs}
        dubEnabled={vm.dubEnabled}
        dubMode={vm.dubMode}
        pipSupported={pipSupported}
        pipOpen={pipOverlay.isOpen}
        dvrSec={vm.dvrSec}
        starSaved={ui.starSaved}
        incognito={Boolean(chrome.extension?.inIncognitoContext)}
        recentSegments={vm.recentSegments}
        partial={vm.partial}
        placeholderText={vm.placeholderText}
        onToggleDelay={() => session.toggleDelay()}
        onToggleDub={() => session.toggleDubbing()}
        onToggleDubMode={() => session.toggleDubbingMode()}
        onTogglePip={handleTogglePip}
        onCycleMode={cycleDisplayMode}
        onFontDown={() => adjustFontSize(-2)}
        onFontUp={() => adjustFontSize(2)}
        onCycleStyle={() => {
          ui.subtitleStyle = SUBTITLE_STYLES[(SUBTITLE_STYLES.indexOf(ui.subtitleStyle) + 1) % SUBTITLE_STYLES.length];
          savePrefs("subtitleStyle");
          renderUI();
        }}
        onRecenter={() => {
          ui.customPos = null;
          ensureMounts();
          savePrefs("customPos");
          renderUI();
        }}
        onStar={() => {
          if (chrome.extension?.inIncognitoContext) return;
          chrome.runtime.sendMessage({ type: "RECORD_LEARNING_EVENT", event: session.buildStarEvent() }).catch(() => {});
          ui.starSaved = true;
          clearTimeout(starTimer);
          starTimer = setTimeout(() => {
            ui.starSaved = false;
            renderUI();
          }, 1200);
          renderUI();
        }}
        onOpenHistory={() => openDrawerTab("history")}
        onOpenLearning={() => chrome.runtime.sendMessage({ type: "OPEN_LEARNING_PAGE" }).catch(() => {})}
        onOpenLogs={() => openDrawerTab("logs")}
        onClear={() => session.clear()}
        onStop={() => {
          userStoppedVideoId = adapter.getVideoId();
          chrome.runtime.sendMessage({ type: "STOP_CAPTURE" }).catch(() => {});
        }}
        onClose={() => {
          userStoppedVideoId = adapter.getVideoId();
          ui.drawerOpen = false;
          session.dismissAndStop();
        }}
        onRewindDvr={() => session.rewindDvr()}
        onDragCommit={(pos) => {
          ui.customPos = pos;
          savePrefs("customPos");
          renderUI();
        }}
        getContainerRect={getPositionContainerRect}
        clampPos={clampCustomPos}
        rootEl={rootEl}
        onLinesRef={(el) => {
          linesEl = el;
        }}
        onDraggingChange={(d) => {
          isDragging = d;
        }}
      />,
      overlayMount
    );

    preactRender(
      <Drawer
        open={ui.drawerOpen}
        tab={ui.drawerTab}
        segments={vm.segments}
        logs={pageLogs}
        query={ui.drawerQuery}
        stats={vm.stats}
        align={vm.align}
        hasTimeline={vm.hasTimeline}
        onQueryChange={(q) => {
          ui.drawerQuery = q;
          renderUI();
        }}
        onSwitchTab={() => {
          ui.drawerTab = ui.drawerTab === "logs" ? "history" : "logs";
          renderUI();
          if (ui.drawerTab === "logs") {
            chrome.runtime
              .sendMessage({ type: "GET_DEBUG_LOGS" })
              .then((res: { logs?: DebugLogEntry[] }) => {
                if (Array.isArray(res?.logs)) pageLogs = res.logs;
                renderUI();
              })
              .catch(() => renderUI());
          }
        }}
        onCopy={() => {
          const pad = (n: number) => String(n).padStart(2, "0");
          const content =
            ui.drawerTab === "logs"
              ? pageLogs
                  .map((l) => {
                    const d = new Date(l.ts || Date.now());
                    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} [${(l.level || "info").toUpperCase()}][${l.scope}] ${l.msg}`;
                  })
                  .join("\n")
              : buildPlainText(vm.segments);
          navigator.clipboard?.writeText(content).catch(() => {});
        }}
        onExportOrClearLogs={() => {
          if (ui.drawerTab === "logs") {
            chrome.runtime.sendMessage({ type: "CLEAR_DEBUG_LOGS" }).catch(() => {});
            pageLogs = [];
            renderUI();
            return;
          }
          downloadFile(buildSRT(vm.segments), `precue-${timestampSlug()}.srt`, "text/plain;charset=utf-8");
        }}
        onOpenTraces={() => chrome.runtime.sendMessage({ type: "OPEN_TRACES_PAGE" }).catch(() => {})}
        onOpenLearning={() => chrome.runtime.sendMessage({ type: "OPEN_LEARNING_PAGE" }).catch(() => {})}
        onClose={() => {
          ui.drawerOpen = false;
          renderUI();
        }}
        onApplyRecommendedDelay={() => void session.requestLookaheadChange({ type: "APPLY_RECOMMENDED_DELAY" })}
        onExportLatency={() => void exportLatency()}
        onJumpToSec={(sec) => {
          const v = adapter.findVideo();
          if (v) v.currentTime = sec;
        }}
      />,
      drawerMount
    );

    if (pipOverlay.isOpen) {
      const media = adapter.findVideo();
      pipOverlay.render({
        dotClass: vm.dotClass,
        statusText: vm.statusText,
        error: vm.error,
        displayMode: ui.displayMode,
        zhSize: ui.zhSize,
        hasTimeline: vm.hasTimeline,
        dubEnabled: vm.dubEnabled,
        paused: Boolean(media?.paused),
        recentSegments: vm.recentSegments,
        partial: vm.partial,
        placeholderText: vm.placeholderText,
        onCycleMode: cycleDisplayMode,
        onFontDown: () => adjustFontSize(-2),
        onFontUp: () => adjustFontSize(2),
        onToggleDub: () => session.toggleDubbing(),
        onTogglePlay: toggleMediaPlayback,
        onSeekDelta: seekMediaDelta,
        onClosePip: () => {
          pipOverlay.close();
          renderUI();
        },
      });
    }

    syncNativeFullscreen();
  }

  // --- Site watchers & lifecycle ---
  const refresh = setInterval(() => {
    if (!chrome.runtime?.id) {
      clearInterval(refresh);
      playerButton?.remove();
      hiddenPlayer?.classList.remove("pansub-hide-yt-cc");
      session.dispose();
      pipOverlay.close();
      translator?.stop();
      playerResizeObserver?.disconnect();
      fullscreen.show("");
      listeners.abort();
      stopSiteWatch?.();
      clearTimeout(starTimer);
      siteSurface?.dispose();
      if (overlayMount) preactRender(null, overlayMount);
      if (drawerMount) preactRender(null, drawerMount);
      overlayMount?.remove();
      drawerMount?.remove();
      return;
    }
    if (adapter.shouldPoll(session.active, Boolean(playerButton))) {
      playerUI();
      if (!session.active) void maybeAutoStart();
      const tl = session.timeline;
      if (tl && tl.videoId !== adapter.getVideoId()) void handleSpaNavigation();
      else if (tl && adapter.timeline.checkMediaChangeOnPoll && !tl.matchesVideo(adapter.findVideo())) {
        void handleSpaNavigation(true);
      }
      session.checkLiveCaptionExpiry();
    }
  }, adapter.pollIntervalMs);

  stopSiteWatch = adapter.watchSite(
    {
      onRefresh: () => playerUI(),
      onMediaPlay: () => void maybeAutoStart(),
      onSpaNavigate: () => {
        autoStartAttemptedVideoId = "";
        void handleSpaNavigation();
      },
      onVideoSeeking: (target) => session.handleSurfaceVideoSeeking(target, surfaceVideo),
      surface: siteSurface,
    },
    signal
  );

  document.addEventListener(
    "fullscreenchange",
    () => {
      syncNativeFullscreen();
      if (adapter.overlay.rebindOnFullscreenChange) playerUI();
      if (overlayMount) {
        ensureMounts();
        renderUI();
        requestAnimationFrame(() => renderUI());
      }
    },
    { signal }
  );

  window.addEventListener(
    "pagehide",
    () => {
      void session.saveCaptureHistorySnapshot();
      const wasActive = session.active;
      session.dispose();
      pipOverlay.close();
      if (wasActive) {
        fullscreen.show("");
        chrome.runtime.sendMessage({ type: "STOP_CAPTURE" }).catch(() => {});
      }
    },
    { signal }
  );

  window.addEventListener(
    "resize",
    () => {
      if (overlayMount) renderUI();
    },
    { signal }
  );

  // Global shortcut: Alt+T toggles KISS-compatible bilingual webpage translation
  document.addEventListener(
    "keydown",
    (e) => {
      if (!e.isTrusted) return;
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.code !== "KeyT") return;
      const target = e.target as HTMLElement | null;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/i.test(target.tagName))) return;
      e.preventDefault();
      void pageTranslator().toggle();
    },
    { signal }
  );

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "TRANSLATION_CACHE_CLEARED") {
      clearTimelineMemoryCaches(typeof message.cacheKey === "string" ? message.cacheKey : "");
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === "TOGGLE_PAGE_TRANSLATE") {
      pageTranslator()
        .toggle({ providerId:message.providerId,force: message.force === true, style: message.style })
        .then(sendResponse, (err) =>
          sendResponse({
            active: false,
            translating: false,
            language: "unknown",
            hint: "",
            translatedCount: 0,
            totalCount: 0,
            error: err instanceof Error ? err.message : "网页翻译失败",
          })
        );
      return true;
    }
    if (message?.type === "SET_PAGE_TRANSLATE_STYLE") {
      pageTranslator().setStyle(message.style, false);
      sendResponse(pageTranslator().getState());
      return false;
    }
    if (message?.type === "GET_PAGE_TRANSLATE_STATE") {
      sendResponse(pageTranslator().getState());
      return false;
    }
    if (message?.type === "DISCARD_PROBE") {
      session.discardProbe();
      return false;
    }
    if (message?.type === "PROBE_PAGE") {
      session.probe(message.settings).then(sendResponse, () => sendResponse({}));
      return true;
    }
    if (message?.type === "PAGE_CONFIG" && session.timeline) {
      session.updateTimelineConfig(message.config);
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === "PING_OVERLAY") {
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === "LOOKAHEAD_CONFIG") {
      session.configure(message.config, message.retry);
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === "OVERLAY_STATE") {
      const pending = session.handleOverlayState(message, {
        hasIsolatedSurface: Boolean(siteSurface),
        onIsolatedSurfaceActivate: () => {
          surfaceResumeUntil = 0;
          updateIsolatedSurface(adapter.resolveLaunchTarget(false, siteSurface).video, true);
        },
        onEnsureMounts: () => ensureMounts(),
        onPlayerUI: () => playerUI(),
        onCloseOverlayExtras: (closeDrawer) => {
          if (closeDrawer) ui.drawerOpen = false;
          pipOverlay.close();
        },
      });
      if (pending) {
        pending.then(
          (ok) => sendResponse({ ok }),
          () => sendResponse({ ok: false })
        );
        return true;
      }
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === "DEBUG_LOG_ENTRY" && message.entry) {
      pageLogs.push(message.entry);
      if (pageLogs.length > 250) pageLogs.shift();
      if (ui.drawerOpen && ui.drawerTab === "logs") renderUI();
      return false;
    }
    if (message?.type === "DEBUG_LOGS_CLEARED") {
      pageLogs = [];
      if (ui.drawerOpen && ui.drawerTab === "logs") renderUI();
      return false;
    }
    if (message?.type === "CAPTURE_BATCH_OPEN" || message?.type === "CAPTURE_BATCH_CUES") {
      session.acceptCaptureBatch(message);
      return false;
    }
    if (message?.type === "SUBTITLE_EVENT") {
      session.handleSubtitleEvent(message.event, {
        blockLiveCaptions: Boolean(siteSurface && !surfaceVideo),
        onBeforeApply: () => ensureMounts(),
      });
      return false;
    }
    return false;
  });
})();
