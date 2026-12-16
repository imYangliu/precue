import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import type { DisplayMode, OverlaySegment, OverlayViewProps, SubtitleStyle } from "./types.ts";

const MODE_LABELS: Record<DisplayMode, string> = { bilingual: "双语", zh: "仅中", src: "原文" };
const STYLE_LABELS: Record<SubtitleStyle, string> = { card: "底框", youtube: "逐行", cinema: "描边" };
const CENTER_SNAP_THRESHOLD = 0.045;
const DRAG_START_PX = 5;

/** Condense verbose technical status strings into a crisp pill readout; full text stays in tooltip & overflow menu. */
function compactStatusText(full: string): string {
  if (!full) return "就绪";
  if (full === "异常") return "异常";
  if (full.includes("已暂停")) {
    const pre = full.match(/已预译\s*(\+\d+s)/)?.[1];
    return pre ? `已暂停 · ${pre}` : "已暂停";
  }
  const pre = full.match(/已预译\s*(\+\d+s)/)?.[1];
  const buf = full.match(/缓冲\s*(\+\d+s)/)?.[1];
  if (pre) return `预译 ${pre}`;
  if (buf) return `缓冲 ${buf}`;
  const delayFill = full.match(/前瞻缓冲\s*([\d.]+s\s*\/\s*[\d.]+s)/)?.[1];
  if (delayFill) return `缓冲 ${delayFill}`;
  const delaySec = full.match(/音画延迟\s*([\d.]+s)/)?.[1];
  if (delaySec) return `延迟 ${delaySec}`;
  if (full.includes("连接")) return "连接中…";
  if (full.includes("初始化")) return "初始化…";
  if (full.includes("识别中")) return "识别中";
  if (full.includes("监听中")) return "监听中";
  if (full.includes("已停止")) return "已停止";
  if (full.includes("仅原文")) return "仅原文";
  return full.length > 14 ? full.slice(0, 14) + "…" : full;
}

const DIALOGUE_DASH_RE = /^[-–—]\s*/;
const YT_SPEAKER_RE = /^>>\s*/;

function SpeakerBadge({ speaker }: { speaker?: string }) {
  if (!speaker) return null;
  const safeKey = ["A", "B", "C", "D"].includes(speaker) ? speaker : "A";
  return <span class={`pansub-speaker-badge pansub-spk-${safeKey}`}>说话人{speaker}</span>;
}

function formatCueDisplay(text: string | undefined, speaker: string | undefined): string {
  const s = String(text || "");
  if (speaker) return s.replace(YT_SPEAKER_RE, "").replace(DIALOGUE_DASH_RE, "");
  return s.replace(YT_SPEAKER_RE, "- ");
}

function DialogueDash({ active, speaker, text }: { active?: boolean; speaker?: string; text?: string }) {
  if (!active || speaker || !text || DIALOGUE_DASH_RE.test(text)) return null;
  return <span class="pansub-dialogue-dash">- </span>;
}

function SegmentRow({ seg, older, displayMode }: { seg: OverlaySegment; older: boolean; displayMode: DisplayMode }) {
  const showZh = displayMode === "bilingual" || displayMode === "zh";
  const showSrc = displayMode === "bilingual" || displayMode === "src";
  const srcDisplay = formatCueDisplay(seg.text, seg.speaker);
  const zhDisplay = seg.translation ? formatCueDisplay(seg.translation, seg.speaker) : "";

  return (
    <div class={`pansub-segment${older ? " pansub-older" : ""}`}>
      {seg.alreadyChinese || (!seg.translation && !seg.needsTranslation) ? (
        <div class="pansub-zh">
          <span class="pansub-pill-text">
            <SpeakerBadge speaker={seg.speaker} />
            <DialogueDash active={seg.dialogue} speaker={seg.speaker} text={srcDisplay} />
            {srcDisplay}
          </span>
        </div>
      ) : (
        <>
          {showZh && (
            <div class={zhDisplay ? "pansub-zh" : "pansub-zh pansub-translating"}>
              <span class="pansub-pill-text">
                <SpeakerBadge speaker={seg.speaker} />
                <DialogueDash active={seg.dialogue} speaker={seg.speaker} text={zhDisplay || "翻译中…"} />
                {zhDisplay || "翻译中…"}
              </span>
            </div>
          )}
          {showSrc && srcDisplay && (
            <div class="pansub-src">
              <span class="pansub-pill-text">
                {!showZh && <SpeakerBadge speaker={seg.speaker} />}
                {!showZh && <DialogueDash active={seg.dialogue} speaker={seg.speaker} text={srcDisplay} />}
                {srcDisplay}
              </span>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function OverlayRoot(props: OverlayViewProps) {
  const [dragging, setDragging] = useState(false);
  const [snappedCenter, setSnappedCenter] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [dragStyle, setDragStyle] = useState<{ left: string; bottom: string; top: string; transform: string } | null>(null);
  const menuWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (!props.visible && menuOpen) setMenuOpen(false);
  }, [props.visible, menuOpen]);

  const dragState = useRef<{
    pointerId: number | null;
    dragging: boolean;
    startX: number;
    startY: number;
    origCenterX: number;
    origBottomY: number;
    containerRect: { left: number; top: number; right: number; bottom: number; width: number; height: number } | null;
    draftPos: { xRatio: number; bottomRatio: number } | null;
  }>({
    pointerId: null,
    dragging: false,
    startX: 0,
    startY: 0,
    origCenterX: 0,
    origBottomY: 0,
    containerRect: null,
    draftPos: null,
  });

  const handlePointerDown = (e: JSX.TargetedPointerEvent<HTMLDivElement>) => {
    if (!e.isTrusted || e.button !== 0 || (e.target as Element)?.closest("button")) return;
    const rect = props.rootEl?.getBoundingClientRect();
    if (!rect) return;
    dragState.current = {
      pointerId: e.pointerId,
      dragging: false,
      startX: e.clientX,
      startY: e.clientY,
      origCenterX: rect.left + rect.width / 2,
      origBottomY: rect.bottom,
      containerRect: props.getContainerRect(),
      draftPos: null,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: JSX.TargetedPointerEvent<HTMLDivElement>) => {
    if (!e.isTrusted) return;
    const ds = dragState.current;
    if (ds.pointerId !== e.pointerId || !ds.containerRect) return;
    const dx = e.clientX - ds.startX;
    const dy = e.clientY - ds.startY;
    if (!ds.dragging) {
      if (Math.hypot(dx, dy) < DRAG_START_PX) return;
      ds.dragging = true;
      setDragging(true);
      props.onDraggingChange?.(true);
    }
    const rawXRatio = (ds.origCenterX + dx - ds.containerRect.left) / Math.max(1, ds.containerRect.width);
    const snapped = Math.abs(rawXRatio - 0.5) <= CENTER_SNAP_THRESHOLD;
    const xRatio = snapped ? 0.5 : rawXRatio;
    const rawBottomRatio = (ds.containerRect.bottom - (ds.origBottomY + dy)) / Math.max(1, ds.containerRect.height);
    const clamped = props.clampPos({ xRatio, bottomRatio: rawBottomRatio });
    ds.draftPos = clamped;
    setSnappedCenter(snapped);
    setDragStyle({
      left: `${(clamped.xRatio * 100).toFixed(2)}%`,
      bottom: `${(clamped.bottomRatio * 100).toFixed(2)}%`,
      top: "auto",
      transform: "translateX(-50%)",
    });
  };

  const handlePointerEnd = (e: JSX.TargetedPointerEvent<HTMLDivElement>) => {
    if (!e.isTrusted) return;
    const ds = dragState.current;
    if (ds.pointerId !== e.pointerId) return;
    ds.pointerId = null;
    if (!ds.dragging) return;
    ds.dragging = false;
    setDragging(false);
    setSnappedCenter(false);
    setDragStyle(null);
    props.onDraggingChange?.(false);
    if (ds.draftPos) {
      props.onDragCommit({
        xRatio: Number(ds.draftPos.xRatio.toFixed(4)),
        bottomRatio: Number(ds.draftPos.bottomRatio.toFixed(4)),
      });
    }
  };

  const handleDblClick = (e: JSX.TargetedMouseEvent<HTMLDivElement>) => {
    if (!e.isTrusted || (e.target as Element)?.closest("button")) return;
    props.onRecenter();
  };

  const rootClasses = [
    !props.visible && "pansub-hidden",
    props.subtitleStyle === "youtube" && "pansub-style-yt",
    props.subtitleStyle === "cinema" && "pansub-cinema",
    props.isX && "pansub-x",
    props.isX && props.isFullscreen && "pansub-full",
    props.isX && props.isShort && "pansub-short",
    props.docked && "pansub-docked",
    props.compact && "pansub-compact",
    (props.customPos || dragging) && "pansub-custom-pos",
  ]
    .filter(Boolean)
    .join(" ");

  const boxClasses = [
    "pansub-box",
    props.showBar && "pansub-show-bar",
    menuOpen && "pansub-menu-open",
    props.gap && "pansub-gap",
    dragging && "pansub-dragging",
    snappedCenter && "pansub-snapped-center",
  ]
    .filter(Boolean)
    .join(" ");

  const activePos = dragStyle || props.posStyle;
  const host = props.rootEl;
  useLayoutEffect(() => {
    if (!host) return;
    host.className = rootClasses;
    host.style.setProperty("--pansub-zh-size", `${props.zhSize}px`);
    host.style.setProperty("--pansub-src-size", `${Math.max(13, Math.round(props.zhSize * 0.76))}px`);
    host.style.setProperty("--pansub-bg-alpha", String(props.bgAlpha ?? 0.84));
    host.style.left = activePos.left || "";
    host.style.bottom = activePos.bottom || "";
    host.style.top = activePos.top || "";
    host.style.transform = activePos.transform || "";
  });

  const btn = (label: string, title: string, onClick: () => void, extra?: { className?: string; hidden?: boolean; disabled?: boolean }) => (
    <button
      type="button"
      class={`pansub-btn${extra?.className ? " " + extra.className : ""}`}
      title={title}
      hidden={extra?.hidden}
      disabled={extra?.disabled}
      onClick={(e) => {
        if (!e.isTrusted) return;
        e.stopPropagation();
        onClick();
      }}
    >
      {label}
    </button>
  );

  const menuItem = (label: string, title: string, onClick: () => void, extra?: { className?: string; keepOpen?: boolean }) => (
    <button
      type="button"
      class={`pansub-menu-item${extra?.className ? " " + extra.className : ""}`}
      title={title}
      onClick={(e) => {
        if (!e.isTrusted) return;
        e.stopPropagation();
        onClick();
        if (!extra?.keepOpen) setMenuOpen(false);
      }}
    >
      {label}
    </button>
  );

  const hasPartial = Boolean(props.partial?.text || props.partial?.translation);
  const isDialoguePair = props.recentSegments.length > 1 && props.recentSegments.every((s) => s.dialogue);
  const shortStatus = compactStatusText(props.statusText);

  return (
    <div class={boxClasses}>
        <div
          class="pansub-toolbar"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
          onLostPointerCapture={handlePointerEnd}
          onDblClick={handleDblClick}
        >
          <div class="pansub-status-group" title={`${props.statusText}（拖动可移动字幕，双击居中）`}>
            <span class="pansub-grip" aria-hidden="true">⋮⋮</span>
            <span class={`pansub-dot${props.dotClass ? " " + props.dotClass : ""}`} />
            <span class="pansub-status-label">{shortStatus}</span>
          </div>
          <span class="pansub-sep" aria-hidden="true" />
          <div class="pansub-actions">
            {btn(
              props.delayMs ? `${props.delayMs / 1000}s` : "实时",
              "切换前瞻缓冲和实时播放",
              props.onToggleDelay,
              { hidden: props.hasTimeline, disabled: !props.active, className: props.delayMs ? "active" : "" }
            )}
            {btn(MODE_LABELS[props.displayMode], "切换 双语/仅中文/仅原文", props.onCycleMode)}
            {btn(STYLE_LABELS[props.subtitleStyle] || "底框", "切换字幕样式：影院底框 → 逐行底条 → 纯字描边", props.onCycleStyle)}
            {btn(
              props.dubEnabled ? "配音" : "配音",
              "开启/关闭视频中文配音（OpenAI TTS）",
              props.onToggleDub,
              { hidden: !props.hasTimeline, className: props.dubEnabled ? "active" : "" }
            )}
            {btn(
              props.dubMode === "mute" ? "静音" : "压低",
              "切换原视频声音：压低原声 / 完全静音",
              props.onToggleDubMode,
              { hidden: !props.hasTimeline || !props.dubEnabled, className: props.dubMode === "mute" ? "active" : "" }
            )}
            {btn(
              props.pipOpen ? "已置顶" : "置顶",
              "弹出系统级置顶悬浮字幕窗（切到其他应用或后台时始终显示在最前）",
              props.onTogglePip,
              { hidden: !props.pipSupported, className: props.pipOpen ? "active" : "" }
            )}
            {btn("居中", "恢复底部居中默认位置", props.onRecenter, { hidden: !props.customPos })}
            {btn(props.starSaved ? "★" : "☆", "标为学习重点（记录当前前后字幕与时间戳）", props.onStar, {
              hidden: Boolean(props.incognito),
              className: props.starSaved ? "star-saved" : "icon-only",
            })}
            {btn("历史", "查看与导出双语记录", props.onOpenHistory)}
            <div class="pansub-menu-wrap" ref={menuWrapRef}>
              <button
                type="button"
                class={`pansub-btn icon-only${menuOpen ? " active" : ""}`}
                title="更多选项（字号 / 学习 / 日志 / 停止）"
                aria-expanded={menuOpen}
                onClick={(e) => {
                  if (!e.isTrusted) return;
                  e.stopPropagation();
                  setMenuOpen((v) => !v);
                }}
              >
                ⋯
              </button>
              <div class={`pansub-popover${menuOpen ? " open" : ""}`} role="menu">
                <div class="pansub-popover-status">{props.statusText}</div>
                <div class="pansub-popover-stepper">
                  <span>字号</span>
                  <div class="pansub-stepper-btns">
                    {menuItem("A-", "减小字号", props.onFontDown, { keepOpen: true, className: "stepper-btn" })}
                    <span class="pansub-stepper-val">{props.zhSize}</span>
                    {menuItem("A+", "增大字号", props.onFontUp, { keepOpen: true, className: "stepper-btn" })}
                  </div>
                </div>
                <div class="pansub-popover-divider" />
                <div class="pansub-popover-grid">
                  {!props.incognito && menuItem("学习复盘", "打开学习复盘台（高频生词 & 暂停重点）", props.onOpenLearning)}
                  {menuItem("调试日志", "查看实时调试日志", props.onOpenLogs)}
                  {menuItem("清空字幕", "清空当前字幕", props.onClear)}
                  {menuItem("停止识别", "停止字幕识别（保留字幕框）", props.onStop, { className: "danger" })}
                </div>
              </div>
            </div>
            {btn("✕", "关闭悬浮窗并停止识别", props.onClose, { className: "danger close-btn icon-only" })}
          </div>
        </div>

        <div class={`pansub-lines${isDialoguePair ? " pansub-dialogue-pair" : ""}`} ref={(el) => props.onLinesRef?.(el)}>
          {props.placeholderText ? (
            <div class="pansub-placeholder">{props.placeholderText}</div>
          ) : (
            <>
              {props.recentSegments.map((seg, idx) => (
                <SegmentRow
                  key={seg.key || seg.id || idx}
                  seg={seg}
                  older={!seg.dialogue && props.recentSegments.length > 1 && idx === 0}
                  displayMode={props.displayMode}
                />
              ))}
              {hasPartial && props.partial && (
                <div class="pansub-segment">
                  {props.partial.translation && (props.displayMode !== "src" || !props.partial.text) && (
                    <div class="pansub-partial-zh">
                      <span class="pansub-pill-text">{props.partial.translation}</span>
                    </div>
                  )}
                  {props.partial.text && (props.displayMode !== "zh" || !props.partial.translation) && (
                    <div class="pansub-partial">
                      <span class="pansub-pill-text">{props.partial.text}</span>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <button
          type="button"
          class="pansub-btn pansub-dvr"
          title="退回直播缓冲区"
          hidden={!props.dvrSec}
          onClick={(e) => {
            if (!e.isTrusted) return;
            e.stopPropagation();
            props.onRewindDvr();
          }}
        >
          {props.dvrSec ? `回退 ${props.dvrSec}s 启用${props.dvrSec >= 15 ? "长" : ""}前瞻` : "启用前瞻"}
        </button>

        <div class={`pansub-error-banner${props.error ? "" : " pansub-hidden"}`}>{props.error}</div>
      </div>
  );
}
