export type RunMode = "cloud" | "local";
export type SubtitleSourceSetting = "auto" | "native" | "mse" | "capture";
export type ActiveSource = "native" | "mse" | "capture";
export type LookaheadAlign = "start" | "end";
export type TranslationPreset =
  | "openai"
  | "google"
  | "microsoft"
  | "chatecnu"
  | "local_kobold"
  | "local_llama"
  | "custom";
export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high";
export type SourceLanguage =
  | "auto"
  | "en"
  | "ja"
  | "ko"
  | "fr"
  | "de"
  | "es"
  | "ru"
  | "pt"
  | "it"
  | "ar"
  | "hi"
  | "th"
  | "zh";
export type AsrModel =
  | "gpt-realtime-translate"
  | "gpt-live-transcribe"
  | "gpt-4o-transcribe-diarize"
  | "gpt-transcribe";
export type TtsModel = "gpt-4o-mini-tts" | "tts-1" | "tts-1-hd";
export type TtsVoice =
  | "coral"
  | "alloy"
  | "ash"
  | "ballad"
  | "echo"
  | "fable"
  | "nova"
  | "onyx"
  | "sage"
  | "shimmer"
  | "verse";
export type VideoDubbingMode = "duck" | "mute";

export interface ProviderConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
}

export interface LookaheadSettings {
  lookaheadEnabled: boolean;
  lookaheadDelaySec: number;
  lookaheadAlign: LookaheadAlign;
}

export interface PlaybackSettings extends LookaheadSettings {
  subtitleSource: SubtitleSourceSetting;
  pretranslateHorizonSec: number;
  avOffsetMs: number;
}

export interface VideoDubbingSettings {
  videoDubbingEnabled: boolean;
  videoDubbingMode: VideoDubbingMode;
  videoDubbingVoice: TtsVoice;
  videoDubbingModel: TtsModel;
  videoDubbingOriginalVolume: number;
}

export interface ConfigStore extends PlaybackSettings, VideoDubbingSettings {
  configVersion: 2;
  runMode: RunMode;
  sourceLanguage: SourceLanguage;
  openaiAsrModel: AsrModel;
  realtimeDubbingEnabled: boolean;
  translationEnabled: boolean;
  aiSegmentationEnabled: boolean;
  speakerDiarization: boolean;
  traceBodyEnabled: boolean;
  autoStartEnabled: boolean;
  autoStartSites: string[];
  ruleSubscriptionUrl: string;
  reasoningEffort: ReasoningEffort;
  fastTranslationModel: string;
  translationPreset: TranslationPreset;
  glossaryPrompt: string;
  customSystemPrompt: string;
  silenceCommitMs: number;
  maxSegmentSec: number;
  mlxModel: string;
  backendUrl: string;
  providers: Record<TranslationPreset, ProviderConfig>;
}

export interface RuntimeCloudConfig extends PlaybackSettings, VideoDubbingSettings {
  configVersion: 2;
  runMode: RunMode;
  sourceLanguage: SourceLanguage;
  openaiAsrModel: AsrModel;
  realtimeDubbingEnabled: boolean;
  openaiAsrBaseUrl: string;
  openaiAsrApiKey: string;
  translationEnabled: boolean;
  aiSegmentationEnabled: boolean;
  speakerDiarization: boolean;
  autoStartEnabled: boolean;
  autoStartSites: string[];
  ruleSubscriptionUrl: string;
  reasoningEffort: ReasoningEffort;
  fastTranslationModel: string;
  translationPreset: TranslationPreset;
  translationBaseUrl: string;
  translationModel: string;
  translationApiKey: string;
  glossaryPrompt: string;
  customSystemPrompt: string;
  silenceCommitMs: number;
  maxSegmentSec: number;
  mlxModel: string;
  backendUrl: string;
}

export interface PagePublicConfig extends PlaybackSettings, VideoDubbingSettings {
  openaiAsrModel?:string;
  speakerDiarization?:boolean;
  runMode?:string;
  mlxModel?:string;
  translationPreset: TranslationPreset;
  sourceLanguage: SourceLanguage;
  translationEnabled: boolean;
  aiSegmentationEnabled?: boolean;
  translationModel: string;
}

export interface SubtitleCue {
  id?: number | string;
  startSec: number;
  endSec: number;
  text: string;
  translation?: string;
  speaker?: string;
  language?: string;
  asrMs?: number;
}

export interface ResegmentSpan {
  startSec: number;
  endSec: number;
  text: string;
  speaker?: string;
  language?: string;
  asrMs?: number;
}

export interface BatchTargetItem {
  id: number;
  text: string;
  speaker?: string;
  asrMs?: number;
}

export interface DebugLogEntry {
  ts: number;
  scope: string;
  level: "info" | "warn" | "error";
  msg: string;
}

export interface LatencySummary {
  count: number;
  p50StartMs?: number;
  p90StartMs?: number;
  p95StartMs?: number;
  p50EndMs?: number;
  p90EndMs?: number;
  p95EndMs?: number;
  recommendedDelayStartSec?: number;
  recommendedDelayEndSec?: number;
  [key: string]: unknown;
}

export interface PublicTabState {
  capturing: boolean;
  tabId: number | null;
  source?: ActiveSource;
  runMode: RunMode;
  wsConnected: boolean;
  asrStatus: string;
  lastError: string;
  vadLevel: number;
  speaking: boolean;
  cacheHitRate: number | null;
  cachedTokens: number;
  promptTokens: number;
  lookaheadEnabled?: boolean;
  lookaheadDelaySec?: number;
  lookaheadAlign?: LookaheadAlign;
  subtitleSource?: SubtitleSourceSetting;
  pretranslateHorizonSec?: number;
  avOffsetMs?: number;
  videoDubbingEnabled?: boolean;
  videoDubbingMode?: VideoDubbingMode;
  videoDubbingVoice?: TtsVoice;
  videoDubbingModel?: TtsModel;
  videoDubbingOriginalVolume?: number;
  realtimeDubbingEnabled?: boolean;
  sourceLanguage?: SourceLanguage;
  speakerDiarization?: boolean;
  translationEnabled?: boolean;
  aiSegmentationEnabled?: boolean;
  translationPreset?: TranslationPreset;
  translationBaseUrl?: string;
  translationModel?: string;
  fastTranslationModel?: string;
  reasoningEffort?: ReasoningEffort;
  openaiAsrModel?: AsrModel;
}

export interface TranslationCacheEntry {
  updatedAt: number;
  videoId: string;
  title: string;
  url: string;
  source: ActiveSource;
  polished: SubtitleCue[];
  covered: [number, number][];
  done: [number, number][];
  asr: SubtitleCue[];
}

export interface LearningEventInput {
  type: "pause" | "rewind" | "star" | "copy";
  videoId: string;
  title?: string;
  url?: string;
  videoSec: number;
  durationSec?: number;
  deltaSec?: number;
  ts?: number;
  excerpt?: SubtitleCue[];
}

export interface TraceRecord {
  id: string;
  ts: number;
  kind: string;
  status: string;
  model: string;
  durationMs: number;
  meta: Record<string, unknown>;
  usage: Record<string, unknown> | null;
  promptCacheKey: string;
  systemPromptHash: string;
  contextHistory: { role: string; content: string }[];
  input: unknown;
  rawOutput: string;
  parsedOutput: unknown;
  error: string;
}

export interface StreamEvent {
  type: string;
  id?: number | string;
  message?: string;
  connected?: boolean;
  asr_status?: string;
  asr_model?: string;
  translation_model?: string;
  state?: string;
  speaking?: boolean;
  level?: number;
  hit_rate?: number;
  cached_tokens?: number;
  prompt_tokens?: number;
  ready?: boolean;
  bufferedSec?: number;
  targetSec?: number;
  text?: string;
  language?: string;
  translation?: string;
  is_partial?: boolean;
  speaker?: string;
  speech_start_ms?: number;
  speech_end_ms?: number;
  asr_done_ms?: number;
  trans_first_delta_ms?: number;
  trans_done_ms?: number;
  e2e_from_start_ms?: number;
  e2e_from_end_ms?: number;
  latency_ms?: number;
  timestamp?: number;
  already_chinese?: boolean;
  needs_translation?: boolean;
  single_stage?: boolean;
  trace?: Record<string, unknown>;
  stats?: LatencySummary;
  [key: string]: unknown;
}
