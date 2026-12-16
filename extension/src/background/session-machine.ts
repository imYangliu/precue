import { AcousticSpeakerTracker, CachedTranslationHistory } from "../engine/index.ts";
import type { ActiveSource, RunMode, RuntimeCloudConfig } from "../shared/types.ts";
import type { DirectMediaSession } from "./services/direct-media-service.ts";

export interface PageTimelineState {
  kind: "page_timeline";
  source: "native" | "mse";
  tabId: number;
  frameId: number;
  documentId: string | null;
  videoId: string;
  config: RuntimeCloudConfig;
  history: CachedTranslationHistory;
  tracker: AcousticSpeakerTracker;
  abort: AbortController;
  directMedia?: DirectMediaSession | null;
  directCandidate?: { mediaUrl?: string; hlsUrl?: string; track?: string } | null;
}

export interface CaptureRealtimeState {
  kind: "capture_realtime";
  source: "capture";
  tabId: number;
  frameId: number;
  documentId: string | null;
  runMode: RunMode;
  config: RuntimeCloudConfig;
}

export interface CaptureLongLookaheadState {
  kind: "capture_long_lookahead";
  source: "capture";
  tabId: number;
  frameId: number;
  documentId: string | null;
  runMode: RunMode;
  config: RuntimeCloudConfig;
  batchId: string;
  history: CachedTranslationHistory;
  tracker: AcousticSpeakerTracker;
  abort: AbortController;
}

export interface IdleState {
  kind: "idle";
}

export type SessionState = IdleState | PageTimelineState | CaptureRealtimeState | CaptureLongLookaheadState;

export type BatchProcessorState = PageTimelineState | CaptureLongLookaheadState;

export interface ActiveCaptureStateBase {
  source: "capture";
  tabId: number;
  frameId: number;
  documentId: string | null;
  runMode: RunMode;
  config: RuntimeCloudConfig;
}

/**
 * Explicit per-tab session state machine.
 * Enforces mutual exclusion between idle, page-timeline (native/mse),
 * capture-realtime, and capture-long-lookahead states, automatically cleaning
 * up AbortControllers on every transition.
 */
export class SessionStateMachine {
  private _state: SessionState = { kind: "idle" };

  get state(): SessionState {
    return this._state;
  }

  get isActive(): boolean {
    return this._state.kind !== "idle";
  }

  get activeSource(): ActiveSource | undefined {
    return this._state.kind === "idle" ? undefined : this._state.source;
  }

  get frameId(): number {
    return this._state.kind === "idle" ? 0 : this._state.frameId;
  }

  get documentId(): string | null {
    return this._state.kind === "idle" ? null : this._state.documentId;
  }

  get activeConfig(): RuntimeCloudConfig | null {
    return this._state.kind === "idle" ? null : this._state.config;
  }

  getPageTimeline(): PageTimelineState | null {
    return this._state.kind === "page_timeline" ? this._state : null;
  }

  getCapture(): CaptureRealtimeState | CaptureLongLookaheadState | null {
    return this._state.kind === "capture_realtime" || this._state.kind === "capture_long_lookahead"
      ? this._state
      : null;
  }

  getCaptureBatch(batchId?: string): CaptureLongLookaheadState | null {
    if (this._state.kind !== "capture_long_lookahead") return null;
    if (batchId != null && this._state.batchId !== batchId) return null;
    return this._state;
  }

  getHistoryHolder(): BatchProcessorState | null {
    return this._state.kind === "page_timeline" || this._state.kind === "capture_long_lookahead"
      ? this._state
      : null;
  }

  enterPageTimeline(params: {
    source: "native" | "mse";
    tabId: number;
    frameId: number;
    documentId: string | null;
    videoId: string;
    config: RuntimeCloudConfig;
    directMedia?: DirectMediaSession | null;
    directCandidate?: { mediaUrl?: string; hlsUrl?: string; track?: string } | null;
  }): PageTimelineState {
    this.abortCurrent();
    const next: PageTimelineState = {
      kind: "page_timeline",
      source: params.source,
      tabId: params.tabId,
      frameId: params.frameId,
      documentId: params.documentId,
      videoId: params.videoId,
      config: { ...params.config },
      history: new CachedTranslationHistory(),
      tracker: new AcousticSpeakerTracker(),
      abort: new AbortController(),
      ...(params.directMedia ? { directMedia: params.directMedia } : {}),
      ...(params.directCandidate ? { directCandidate: params.directCandidate } : {}),
    };
    this._state = next;
    return next;
  }

  enterCaptureRealtime(params: {
    tabId: number;
    frameId: number;
    documentId: string | null;
    runMode: RunMode;
    config: RuntimeCloudConfig;
  }): CaptureRealtimeState {
    this.abortCurrent();
    const next: CaptureRealtimeState = {
      kind: "capture_realtime",
      source: "capture",
      tabId: params.tabId,
      frameId: params.frameId,
      documentId: params.documentId ?? null,
      runMode: params.runMode,
      config: { ...params.config },
    };
    this._state = next;
    return next;
  }

  openCaptureBatch(batchId: string): CaptureLongLookaheadState | null {
    if (this._state.kind !== "capture_realtime" && this._state.kind !== "capture_long_lookahead") {
      return null;
    }
    if (this._state.kind === "capture_long_lookahead") {
      this._state.abort.abort();
    }
    const next: CaptureLongLookaheadState = {
      kind: "capture_long_lookahead",
      source: "capture",
      tabId: this._state.tabId,
      frameId: this._state.frameId,
      documentId: this._state.documentId,
      runMode: this._state.runMode,
      config: this._state.config,
      batchId,
      history: new CachedTranslationHistory(),
      tracker: new AcousticSpeakerTracker(),
      abort: new AbortController(),
    };
    this._state = next;
    return next;
  }

  closeCaptureBatch(): boolean {
    if (this._state.kind !== "capture_long_lookahead") return false;
    this._state.abort.abort();
    this._state = {
      kind: "capture_realtime",
      source: "capture",
      tabId: this._state.tabId,
      frameId: this._state.frameId,
      documentId: this._state.documentId,
      runMode: this._state.runMode,
      config: this._state.config,
    };
    return true;
  }

  resetPageContext(): boolean {
    if (this._state.kind !== "page_timeline") return false;
    this._state.abort.abort();
    this._state.abort = new AbortController();
    this._state.history = new CachedTranslationHistory();
    this._state.tracker.reset();
    return true;
  }

  resetToIdle(): SessionState {
    const prev = this._state;
    this.abortCurrent();
    this._state = { kind: "idle" };
    return prev;
  }

  /** Checks whether a content-script sender owns the current active page timeline. */
  isPageSenderAllowed(sender: chrome.runtime.MessageSender): boolean {
    if (this._state.kind !== "page_timeline") return false;
    return (
      sender.tab?.id === this._state.tabId &&
      (sender.frameId ?? 0) === this._state.frameId &&
      (!this._state.documentId || sender.documentId === this._state.documentId)
    );
  }

  /** Checks whether a content-script sender owns any active session (page or capture). */
  isSessionOwner(sender: chrome.runtime.MessageSender): boolean {
    if (this._state.kind === "page_timeline") return this.isPageSenderAllowed(sender);
    if (this._state.kind === "capture_realtime" || this._state.kind === "capture_long_lookahead") {
      return sender.tab?.id === this._state.tabId && sender.frameId === this._state.frameId &&
        (sender.documentId ?? null) === this._state.documentId;
    }
    return false;
  }

  private abortCurrent(): void {
    if (this._state.kind === "page_timeline" || this._state.kind === "capture_long_lookahead") {
      this._state.abort.abort();
    }
  }
}
