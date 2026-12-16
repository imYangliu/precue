import type { TelemetrySummary } from "../../shared/lookahead-core.ts";
import type { DebugLogEntry, LookaheadAlign, VideoDubbingMode } from "../../shared/types.ts";

export type DisplayMode = "bilingual" | "zh" | "src";
export type SubtitleStyle = "card" | "youtube" | "cinema";

export interface OverlaySegment {
  id?: number | string;
  key?: string;
  text: string;
  translation?: string;
  speaker?: string;
  language?: string;
  alreadyChinese?: boolean;
  needsTranslation?: boolean;
  startSec?: number;
  endSec?: number;
  timestamp?: number;
  timestampMs?: number;
  speechStartMs?: number;
  speechEndMs?: number;
  capture?: boolean;
  offset?: number;
  dialogue?: boolean;
}

export interface OverlayViewProps {
  visible: boolean;
  active: boolean;
  isX: boolean;
  isFullscreen: boolean;
  isShort: boolean;
  docked: boolean;
  compact: boolean;
  customPos: { xRatio: number; bottomRatio: number } | null;
  posStyle: { left?: string; bottom?: string; top?: string; transform?: string };
  displayMode: DisplayMode;
  subtitleStyle: SubtitleStyle;
  zhSize: number;
  bgAlpha: number;
  showBar: boolean;
  gap: boolean;
  dotClass: string;
  statusText: string;
  error: string;
  hasTimeline: boolean;
  delayMs: number;
  dubEnabled: boolean;
  dubMode: VideoDubbingMode;
  pipSupported: boolean;
  pipOpen: boolean;
  dvrSec: number;
  starSaved: boolean;
  incognito?: boolean;
  recentSegments: OverlaySegment[];
  partial: { id?: number | string; text: string; translation: string } | null;
  placeholderText: string | null;
  onToggleDelay: () => void;
  onToggleDub: () => void;
  onToggleDubMode: () => void;
  onTogglePip: () => void;
  onCycleMode: () => void;
  onFontDown: () => void;
  onFontUp: () => void;
  onCycleStyle: () => void;
  onRecenter: () => void;
  onStar: () => void;
  onOpenHistory: () => void;
  onOpenLearning: () => void;
  onOpenLogs: () => void;
  onClear: () => void;
  onStop: () => void;
  onClose: () => void;
  onRewindDvr: () => void;
  onDragCommit: (pos: { xRatio: number; bottomRatio: number }) => void;
  getContainerRect: () => { left: number; top: number; right: number; bottom: number; width: number; height: number };
  clampPos: (pos: { xRatio: number; bottomRatio: number }) => { xRatio: number; bottomRatio: number };
  onRootRef?: (el: HTMLDivElement | null) => void;
  rootEl?: HTMLDivElement | null;
  onLinesRef?: (el: HTMLDivElement | null) => void;
  onDraggingChange?: (dragging: boolean) => void;
}

export interface DrawerViewProps {
  open: boolean;
  tab: "history" | "logs";
  segments: OverlaySegment[];
  logs: DebugLogEntry[];
  query: string;
  stats: TelemetrySummary | null;
  align: LookaheadAlign;
  hasTimeline: boolean;
  onQueryChange: (q: string) => void;
  onSwitchTab: () => void;
  onCopy: () => void;
  onExportOrClearLogs: () => void;
  onOpenTraces: () => void;
  onOpenLearning: () => void;
  onClose: () => void;
  onApplyRecommendedDelay: () => void;
  onExportLatency: () => void;
  onJumpToSec: (sec: number) => void;
}
