export type AsrOutcome = "speech" | "confirmed_silence" | "empty_response" | "filtered" | "invalid_response";
export interface ChunkInfo { jobId?: number; epoch?: number; sourceEpoch?: number; startSec?: number; endSec?: number }
import type { ConfigDelta, ConfigFailure, ConfigRepository } from "./config-store.ts";
import type { PageTranslationState, WebpageTransStyle } from "./page-policy.ts";
import type { DirectAudioWindowResult } from "../background/services/direct-media-service.ts";
import type {
  ActiveSource,
  BatchTargetItem,
  DebugLogEntry,
  LatencySummary,
  LearningEventInput,
  LookaheadSettings,
  PagePublicConfig,
  PlaybackSettings,
  PublicTabState,
  ResegmentSpan,
  RunMode,
  RuntimeCloudConfig,
  StreamEvent,
  SubtitleCue,
  TraceRecord,
  TranslationCacheEntry,
  TranslationPreset,
  VideoDubbingMode,
  VideoDubbingSettings,
} from "./types.ts";

export type MessageScope = "internal" | "content" | "offscreen" | "any";

/**
 * Strongly typed contract for messages sent TO the Service Worker.
 * Every handler registered in RpcRouter must declare its scope and match these shapes.
 */
export interface SwRequestMap {
  // --- Content + Internal shared ---
  OVERLAY_CSS: { req: { type: "OVERLAY_CSS" }; res: string };
  OPEN_TRACES_PAGE: { req: { type: "OPEN_TRACES_PAGE" }; res: { ok: boolean } };
  OPEN_LEARNING_PAGE: { req: { type: "OPEN_LEARNING_PAGE" }; res: { ok: boolean } };
  RECORD_LEARNING_EVENT: {
    req: { type: "RECORD_LEARNING_EVENT"; event: LearningEventInput; tabId?: number };
    res: { ok: boolean; count?: number };
  };
  DEBUG_LOG: {
    req: { type: "DEBUG_LOG"; scope?: string; level?: "info" | "warn" | "error"; msg?: string; tabId?: number };
    res: { ok: boolean };
  };
  GET_DEBUG_LOGS: {
    req: { type: "GET_DEBUG_LOGS"; tabId?: number };
    res: { ok: boolean; logs: DebugLogEntry[] };
  };
  CLEAR_DEBUG_LOGS: {
    req: { type: "CLEAR_DEBUG_LOGS"; tabId?: number };
    res: { ok: boolean };
  };
  GET_PREFS: {
    req: { type: "GET_PREFS" };
    res: { overlayPrefs?: Record<string, unknown> };
  };
  GET_AUTO_START_CONFIG: {
    req: { type: "GET_AUTO_START_CONFIG" };
    res: { ok: true; enabled: boolean; sites: string[]; sourceLanguage: string };
  };
  SYNC_REMOTE_RULES: {
    req: { type: "SYNC_REMOTE_RULES"; url?: string };
    res: { ok: true; siteCount: number; ruleCount: number; fetchedAt: number };
  };
  GET_PAGE_TRANSLATION_RULES: {
    req: { type: "GET_PAGE_TRANSLATION_RULES"; providerId?:string; url: string; userInitiated?: boolean };
    res: { ok: true; rule: Record<string, unknown> | null; hasCreds: boolean; engineKey?: string };
  };
  STOP_PAGE_TRANSLATE: {
    req: { type: "STOP_PAGE_TRANSLATE" };
    res: { ok: true };
  };
  TRANSLATE_PAGE_BATCH: {
    req: { type: "TRANSLATE_PAGE_BATCH"; items: { id: number; text: string }[] };
    res: { ok: true; items: { id: number; zh: string }[] };
  };
  TOGGLE_PAGE_TRANSLATE: {
    req: { type: "TOGGLE_PAGE_TRANSLATE"; providerId?:string; force?: boolean; tabId?: number };
    res: { ok: boolean; state?: PageTranslationState; error?: string };
  };
  GET_PAGE_TRANSLATE_STATE: {
    req: { type: "GET_PAGE_TRANSLATE_STATE"; tabId?: number };
    res: { ok: true; state: PageTranslationState };
  };
  SET_PAGE_TRANSLATE_STYLE: {
    req: { type: "SET_PAGE_TRANSLATE_STYLE"; style: WebpageTransStyle; tabId?: number };
    res: { ok: boolean; style?: WebpageTransStyle; state?: PageTranslationState; error?: string };
  };
  SAVE_PREFS: {
    req: { type: "SAVE_PREFS"; prefs: Record<string, unknown> };
    res: { ok: boolean };
  };
  EXPORT_LATENCY: {
    req: { type: "EXPORT_LATENCY" };
    res: { latencyTelemetry?: unknown[] };
  };
  LATENCY_STATS: {
    req: { type: "LATENCY_STATS" };
    res: { stats: LatencySummary };
  };
  CLEAR_LATENCY: {
    req: { type: "CLEAR_LATENCY"; tabId?: number };
    res: { ok: boolean; stats?: LatencySummary; error?: string };
  };
  LOOKAHEAD_CONFIG: {
    req: { type: "LOOKAHEAD_CONFIG"; config?: Partial<PlaybackSettings>; retry?: boolean; tabId?: number };
    res: { ok: boolean; config?: PlaybackSettings; error?: string };
  };
  APPLY_RECOMMENDED_DELAY: {
    req: { type: "APPLY_RECOMMENDED_DELAY"; config?: Partial<PlaybackSettings>; retry?: boolean; tabId?: number };
    res: { ok: boolean; config?: PlaybackSettings; error?: string };
  };
  START_PAGE_SESSION: {
    req: { type: "START_PAGE_SESSION"; tabId?: number };
    res: { ok: boolean; state?: PublicTabState; captureRequired?: boolean; error?: string };
  };
  PAGE_READY: {
    req: { type: "PAGE_READY" };
    res: { ok: boolean };
  };
  STOP_CAPTURE: {
    req: { type: "STOP_CAPTURE"; tabId?: number };
    res: { ok: boolean; state?: PublicTabState; error?: string };
  };
  RESET_CONTEXT: {
    req: { type: "RESET_CONTEXT"; tabId?: number };
    res: { ok: boolean };
  };
  MEDIA_SYNC: {
    req: { type: "MEDIA_SYNC"; action: MediaAction; delaySec?: number; tabId?: number };
    res: { ok: boolean };
  };
  SET_VIDEO_DUBBING: {
    req: {
      type: "SET_VIDEO_DUBBING";
      enabled?: boolean;
      mode?: VideoDubbingMode;
      voice?: string;
      model?: string;
      originalVolume?: number;
      tabId?: number;
    };
    res: { ok: boolean; config?: VideoDubbingSettings; error?: string };
  };
  TRANSCRIBE_PCM_CHUNK: {
    req: ChunkInfo & { type: "TRANSCRIBE_PCM_CHUNK"; videoId?: string; batchId?: string; pcm: string; tabId?: number };
    res: { ok: boolean; cues?: SubtitleCue[]; asrMs?: number; outcome?: AsrOutcome; status?: number; retryAfterMs?: number; limitType?: string; error?: string };
  };
  FETCH_DIRECT_AUDIO: {
    req: { type: "FETCH_DIRECT_AUDIO"; videoId: string; fromSec: number; toSec: number };
    res: DirectAudioWindowResult | { ok: false; error?: string };
  };
  TRANSLATE_BATCH: {
    req: {
      type: "TRANSLATE_BATCH";
      videoId: string;
      targets: BatchTargetItem[];
      preview?: BatchTargetItem[];
      fast?: boolean;
    };
    res: { ok: boolean; items?: { id: number | string; zh: string; latencyMs?: number }[]; error?: string };
  };
  RESEGMENT_TRANSLATE_BATCH: {
    req: {
      type: "RESEGMENT_TRANSLATE_BATCH";
      videoId?: string;
      batchId?: string;
      spans: ResegmentSpan[];
      preview?: ResegmentSpan[];
      pauses?: number[];
      fast?: boolean;
      tabId?: number;
    };
    res: { ok: boolean; cues?: SubtitleCue[]; latencyMs?: number; error?: string };
  };
  RESEGMENT_ONLY_BATCH: {
    req: {
      type: "RESEGMENT_ONLY_BATCH";
      videoId: string;
      spans: ResegmentSpan[];
      preview?: ResegmentSpan[];
      pauses?: number[];
      alreadyChinese?: boolean;
    };
    res: { ok: boolean; cues?: SubtitleCue[]; latencyMs?: number; error?: string };
  };
  SYNTHESIZE_TTS: {
    req: {
      type: "SYNTHESIZE_TTS";
      videoId: string;
      text: string;
      speaker?: string;
      speed?: number;
    };
    res: {
      ok: boolean;
      audioBase64?: string;
      mimeType?: string;
      voice?: string;
      model?: string;
      latencyMs?: number;
      error?: string;
    };
  };
  GET_TRANSLATION_CACHE: {
    req: { type: "GET_TRANSLATION_CACHE"; videoId: string; cacheKey: string };
    res: { ok: boolean; entry: TranslationCacheEntry | null };
  };
  SAVE_TRANSLATION_CACHE: {
    req: { type: "SAVE_TRANSLATION_CACHE"; sessionId?: string; videoId?: string; cacheKey: string; entry: Partial<TranslationCacheEntry> };
    res: { ok: boolean; saved?: boolean; count?: number };
  };
  CLEAR_TRANSLATION_CACHE: {
    req: { type: "CLEAR_TRANSLATION_CACHE"; cacheKey?: string };
    res: { ok: boolean; count?: number };
  };

  // --- Internal extension pages only ---
  GET_STATE: {
    req: { type: "GET_STATE"; tabId?: number };
    res: { ok: boolean; state: PublicTabState };
  };
  START_CAPTURE: {
    req: { type: "START_CAPTURE"; tabId?: number; streamId: string };
    res: { ok: boolean; state?: PublicTabState; error?: string };
  };
  SET_DUBBING: {
    req: { type: "SET_DUBBING"; enabled: boolean; tabId?: number };
    res: { ok: boolean; error?: string };
  };
  UPDATE_CLOUD_CONFIG: {
    req: { type: "UPDATE_CLOUD_CONFIG"; tabId?: number };
    res: { ok: boolean; error?: string };
  };
  GET_TRANSLATION_CACHE_STATS: {
    req: { type: "GET_TRANSLATION_CACHE_STATS" };
    res: { ok: boolean; count: number; bytes: number };
  };
  GET_LEARNING_DATA: {
    req: { type: "GET_LEARNING_DATA" };
    res: {
      ok: boolean;
      videos: unknown[];
      events: unknown[];
      vocabState: {
        mastered: string[];
        aiVocabNotes: Record<string, string>;
        aiHotspotNotes: Record<string, string>;
      };
      glossaryPrompt: string;
    };
  };
  MARK_VOCAB_MASTERED: {
    req: { type: "MARK_VOCAB_MASTERED"; term: string; mastered?: boolean };
    res: { ok: boolean; mastered?: string[] };
  };
  ADD_VOCAB_TO_GLOSSARY: {
    req: { type: "ADD_VOCAB_TO_GLOSSARY"; term: string; meaning?: string };
    res: { ok: boolean; glossaryPrompt?: string };
  };
  ANALYZE_VOCAB_AI: {
    req: { type: "ANALYZE_VOCAB_AI"; items: unknown[] };
    res: { ok: boolean; notes?: Record<string, string>; model?: string; error?: string };
  };
  ANALYZE_HOTSPOT_AI: {
    req: { type: "ANALYZE_HOTSPOT_AI"; hotspot: Record<string, unknown> };
    res: { ok: boolean; id?: string; note?: string; model?: string; error?: string };
  };
  CLEAR_LEARNING_DATA: {
    req: { type: "CLEAR_LEARNING_DATA"; scope?: "events" | "mastered" | "all" };
    res: { ok: boolean };
  };
  GET_TRACES: {
    req: { type: "GET_TRACES" };
    res: { ok: boolean; bodyEnabled: boolean; traces: TraceRecord[]; prompts: Record<string, string> };
  };
  CLEAR_TRACES: {
    req: { type: "CLEAR_TRACES" };
    res: { ok: boolean };
  };
  LOCAL_HEALTH: {
    req: { type: "LOCAL_HEALTH"; base: string };
    res: { ok: boolean; error?: string };
  };
  CONFIG_READ: {
    req: { type: "CONFIG_READ" };
    res: Awaited<ReturnType<ConfigRepository["loadWithMetadata"]>>;
  };
  CONFIG_WRITE: {
    req: { type: "CONFIG_WRITE"; tabId?: number } & (
      | { reset: true }
      | { reset?: false; delta: ConfigDelta; endpoints?: Partial<Record<TranslationPreset, string>>; backendToken?: string }
    );
    res: ({ ok: true } & Awaited<ReturnType<ConfigRepository["patch"]>>) |
      { ok: false; kind: ConfigFailure; error: string };
  };
  SYNC_LOCAL: {
    req: { type: "SYNC_LOCAL" };
    res: { ok: boolean; error?: string };
  };
  TEST_TRANSLATION: {
    req: {
      type: "TEST_TRANSLATION";
      preset?: TranslationPreset;
      providerOverride?: { baseUrl?: string; model?: string; apiKey?: string };
      reasoningEffort?: string;
    };
    res: { ok: boolean; translation?: string; latencyMs?: number; model?: string; error?: string };
  };
  FETCH_PROVIDER_MODELS: {
    req: { type: "FETCH_PROVIDER_MODELS"; preset?: TranslationPreset; baseUrl?: string; apiKey?: string };
    res: { ok: boolean; models?: string[]; preset?: TranslationPreset; error?: string };
  };

  // --- Offscreen -> Service Worker ---
  OFFSCREEN_STARTED: {
    req: { type: "OFFSCREEN_STARTED"; tabId: number };
    res: void;
  };
  OFFSCREEN_STOPPED: {
    req: { type: "OFFSCREEN_STOPPED"; tabId: number };
    res: void;
  };
  OFFSCREEN_ERROR: {
    req: { type: "OFFSCREEN_ERROR"; tabId: number; error?: string };
    res: void;
  };
  STREAM_EVENT: {
    req: { type: "STREAM_EVENT"; tabId: number; event: StreamEvent };
    res: void;
  };
  CAPTURE_BATCH_OPEN: {
    req: { type: "CAPTURE_BATCH_OPEN"; tabId: number; batchId: string };
    res: { ok: boolean };
  };
  CAPTURE_BATCH_CLOSE: {
    req: { type: "CAPTURE_BATCH_CLOSE"; tabId: number; batchId: string };
    res: void;
  };
  CAPTURE_BATCH_CUES: {
    req: {
      type: "CAPTURE_BATCH_CUES";
      tabId: number;
      batchId: string;
      cues: SubtitleCue[];
      replace?: [number, number];
    };
    res: { ok: boolean };
  };
}

type BatchCommand = "CAPTURE_BATCH_OPEN" | "CAPTURE_BATCH_CUES" | "TRANSCRIBE_PCM_CHUNK" | "RESEGMENT_TRANSLATE_BATCH";
export type BatchPayload = {
  [K in BatchCommand]: Omit<SwRequestMap[K]["req"], "tabId" | "batchId" | "sessionId">
}[BatchCommand];

export type SwMessageType = keyof SwRequestMap;
export type SwRequest<T extends SwMessageType = SwMessageType> = SwRequestMap[T]["req"];
export type SwResponse<T extends SwMessageType = SwMessageType> = SwRequestMap[T]["res"];

/** Messages sent from Service Worker -> Content Script */
export type TabMessage =
  | { type: "PING_OVERLAY" }
  | { type: "DISCARD_PROBE" }
  | { type: "PROBE_PAGE"; settings: PagePublicConfig }
  | { type: "PAGE_CONFIG"; config: PagePublicConfig }
  | { type: "LOOKAHEAD_CONFIG"; config: LookaheadSettings; retry?: boolean }
  | {
      type: "OVERLAY_STATE";
      active: boolean;
      sessionId?: string;
      source?: ActiveSource;
      videoId?: string;
      config?: PagePublicConfig | PlaybackSettings;
      directAudio?: { kind: "mp4" | "hls" | "mp3" | "ts"; durationSec: number };
    }
  | { type: "SUBTITLE_EVENT"; event: StreamEvent }
  | { type: "CAPTURE_BATCH_OPEN"; batchId: string; delay: number }
  | { type: "CAPTURE_BATCH_CUES"; batchId: string; cues: SubtitleCue[]; replace?: [number, number] }
  | { type: "DEBUG_LOG_ENTRY"; entry: DebugLogEntry }
  | { type: "DEBUG_LOGS_CLEARED" }
  | { type: "TOGGLE_PAGE_TRANSLATE"; providerId?:string; force?: boolean; style?: WebpageTransStyle }
  | { type: "GET_PAGE_TRANSLATE_STATE" }
  | { type: "SET_PAGE_TRANSLATE_STYLE"; style: WebpageTransStyle }
  | { type: "TRANSLATION_CACHE_CLEARED"; cacheKey?: string };

/** Messages sent from Service Worker -> Offscreen Document */
export type MediaAction = "pause" | "resume" | "start" | "flush" | "fallback_realtime" | "seek_in_buffer";
export type OffscreenMessage =
  | { target: "offscreen"; type: "OFFSCREEN_LIST" }
  | ({ sessionId: string } & OffscreenCommand);

type OffscreenCommand =
  | {
      target: "offscreen";
      type: "OFFSCREEN_START";
      streamId: string;
      tabId: number;
      runMode: RunMode;
      backendUrl: string;
      backendToken?: string;
      cloudConfig: RuntimeCloudConfig;
    }
  | { target: "offscreen"; type: "OFFSCREEN_STOP"; tabId: number }
  | { target: "offscreen"; type: "OFFSCREEN_MEDIA_SYNC"; tabId: number; action: MediaAction; delaySec?: number }
  | { target: "offscreen"; type: "OFFSCREEN_DUBBING"; tabId: number; enabled: boolean }
  | {
      target: "offscreen";
      type: "OFFSCREEN_UPDATE_CONFIG";
      tabId: number;
      cloudConfig: Partial<RuntimeCloudConfig>;
      retry?: boolean;
    }
  | { target: "offscreen"; type: "OFFSCREEN_RESET_CONTEXT"; tabId: number };

/** Broadcast messages pushed from Service Worker -> Extension UI pages */
export type RuntimeBroadcast =
  | { type: "STATE_UPDATE"; tabId: number; state: PublicTabState }
  | { type: "DEBUG_LOG_ENTRY"; tabId: number; entry: DebugLogEntry }
  | { type: "DEBUG_LOGS_CLEARED"; tabId: number }
  | { type: "LATENCY_STATS"; tabId: number; stats: LatencySummary }
  | { type: "TRACE_ADDED"; trace: TraceRecord; systemPrompt: string }
  | { type: "TRACES_CLEARED" }
  | { type: "LEARNING_UPDATED" };

export const BRIDGE_CHANNEL = "PANSUB_YT_BRIDGE";

export interface BridgeMetaTrack {
  languageCode?: string;
  kind?: string;
}

export interface BridgeCaptionCuePayload {
  speaker?:string;
  startSec: number;
  endSec: number;
  text: string;
}

export interface BridgeMediaSegmentPayload {
  mime?:string; discontinuity?:number;
  startSec: number;
  endSec: number;
  id: number;
  data: Uint8Array;
}

/** Messages sent from ISOLATED world (content script) -> MAIN world (yt-bridge.ts). */
export type BridgeToMainMessage =
  | { type: "probe"; source: string; language: string; probeBackSec?: number }
  | { type: "pull"; epoch?: number; sourceEpoch?: number; probeBackSec?: number; horizon?: number; seen?: number[] }
  | { type: "finishProbe"; source: "native" | "mse" }
  | { type: "stop" }
  | { type: "peekMeta" };

/** Messages sent from MAIN world (yt-bridge.ts) -> ISOLATED world (content script). */
export type BridgeFromMainMessage =
  | { type: "navigation"; videoId: string }
  | {
      type: "status";
      videoId: string;
      mse?: boolean;
      bufferedAheadSec?: number;
      live?: boolean;
      tracks?: { key?: string; languageCode?: string; kind?: string; name?: string }[];
      directMediaUrl?: string;
      hlsUrl?: string;
    }
  | { type: "captionMiss"; videoId: string; languageCode?: string; kind?: string }
  | {
      type: "captions";
      videoId: string;
      languageCode?: string;
      cues?: BridgeCaptionCuePayload[];
    }
  | {
      type: "media";
      epoch?: number;
      sourceEpoch?: number;
      videoId: string;
      init?: Uint8Array | null;
      segments?: BridgeMediaSegmentPayload[];
      bufferedAheadSec?: number;
      live?: boolean;
      timescale?: number;
      trackId?: number;
    }
  | {
      type: "meta";
      videoId: string;
      tracks?: BridgeMetaTrack[];
    };

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const optionalString = (v: unknown) => v === undefined || typeof v === "string";
const optionalNumber = (v: unknown) => v === undefined || Number.isFinite(v);
const optionalBoolean = (v: unknown) => v === undefined || typeof v === "boolean";
const timeRange = (v: Record<string, unknown>) => Number.isFinite(v.startSec) && Number.isFinite(v.endSec)
  && Number(v.endSec) > Number(v.startSec);

export function isBridgeToMainMessage(m: unknown): m is BridgeToMainMessage {
  if (!record(m) || !optionalNumber(m.probeBackSec)) return false;
  switch (m.type) {
    case "probe": return typeof m.source === "string" && typeof m.language === "string";
    case "pull": return optionalNumber(m.epoch) && optionalNumber(m.sourceEpoch) && optionalNumber(m.horizon) &&
      (m.seen === undefined || (Array.isArray(m.seen) && m.seen.every(Number.isSafeInteger)));
    case "finishProbe": return m.source === "mse" || m.source === "native";
    case "peekMeta": case "stop": return true;
    default: return false;
  }
}

export function isBridgeFromMainMessage(m: unknown): m is BridgeFromMainMessage {
  if (!record(m) || typeof m.videoId !== "string" || !optionalNumber(m.bufferedAheadSec) ||
      !optionalBoolean(m.live) || !optionalString(m.languageCode)) return false;
  switch (m.type) {
    case "navigation": return true;
    case "captionMiss": return optionalString(m.kind);
    case "status": case "meta":
      return optionalBoolean(m.mse) && optionalString(m.directMediaUrl) && optionalString(m.hlsUrl) &&
        (m.tracks === undefined || (Array.isArray(m.tracks) && m.tracks.every(t => record(t) &&
          optionalString(t.key) && optionalString(t.kind) && optionalString(t.name) && optionalString(t.languageCode))));
    case "captions":
      return m.cues === undefined || (Array.isArray(m.cues) && m.cues.every(c =>
        record(c) && timeRange(c) && optionalString(c.speaker) && typeof c.text === "string"));
    case "media":
      return optionalNumber(m.epoch) && optionalNumber(m.sourceEpoch) && (m.init == null || m.init instanceof Uint8Array) && optionalNumber(m.timescale) && optionalNumber(m.trackId) &&
        (m.segments === undefined || (Array.isArray(m.segments) && m.segments.every(s =>
          record(s) && Number.isSafeInteger(s.id) && timeRange(s) && s.data instanceof Uint8Array)));
    default: return false;
  }
}

/** Typed sender helpers */
export function sendRuntime<T extends SwMessageType>(message: SwRequest<T> & { sessionId?: string }): Promise<SwResponse<T>> {
  return chrome.runtime.sendMessage(message) as Promise<SwResponse<T>>;
}

export function sendTab<R = unknown>(tabId: number, message: TabMessage, frameId = 0, documentId?: string | null): Promise<R> {
  return chrome.tabs.sendMessage(tabId, message, documentId ? { frameId, documentId } : { frameId }) as Promise<R>;
}

export function sendOffscreen<R = { ok: boolean; error?: string }>(message: OffscreenMessage): Promise<R> {
  return chrome.runtime.sendMessage(message) as Promise<R>;
}

export function broadcastRuntime(message: RuntimeBroadcast): void {
  chrome.runtime.sendMessage(message).catch(() => {});
}
