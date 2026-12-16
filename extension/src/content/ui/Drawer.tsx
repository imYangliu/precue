import { useEffect, useRef } from "preact/hooks";
import { alignedStats } from "../../shared/lookahead-core.ts";
import { clockText } from "../exporters.ts";
import type { DrawerViewProps } from "./types.ts";

export function Drawer(props: DrawerViewProps) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const isLogs = props.tab === "logs";
  const query = props.query.toLowerCase().trim();

  useEffect(() => {
    const el = listRef.current;
    if (!el || !props.open) return;
    if (isLogs) {
      el.scrollTop = el.scrollHeight;
    } else if (!props.hasTimeline) {
      el.scrollTop = query ? 0 : el.scrollHeight;
    }
  }, [props.open, isLogs, props.segments.length, props.logs.length, query, props.hasTimeline]);

  const hasData = !props.hasTimeline && Boolean(props.stats?.count);
  const hasBatch = Boolean(props.stats?.batchCount);
  let statsSummary = "暂无延迟样本";
  if (props.hasTimeline && hasBatch && props.stats) {
    statsSummary = `${props.stats.timelineCount} 句 · ${props.stats.batchCount} 批 · 预译 P90 ${((props.stats.batchMs.p90 || 0) / 1000).toFixed(1)}s`;
  } else if (hasData && props.stats) {
    const { recommended } = alignedStats(props.stats, props.align);
    const sec = (ms: number | null) => ((ms || 0) / 1000).toFixed(1) + "s";
    statsSummary =
      `${props.stats.count} 句 · ASR P90 ${sec(props.stats.asrMs.p90)} · 翻译 P90 ${sec(props.stats.transMs.p90)}\n` +
      `句首总耗时 P90 ${sec(props.stats.e2eFromStartMs.p90)} · 推荐${props.align === "end" ? "句尾" : "句首"} ${(recommended || 0).toFixed(1)}s`;
  } else if (hasBatch && props.stats) {
    statsSummary = `${props.stats.timelineCount} 句 · ${props.stats.batchCount} 批 · 预译 P90 ${((props.stats.batchMs.p90 || 0) / 1000).toFixed(1)}s`;
  }

  const btn = (label: string, title: string, onClick: () => void, disabled = false) => (
    <button
      type="button"
      class="pansub-btn"
      title={title}
      disabled={disabled}
      onClick={(e) => {
        if (!e.isTrusted) return;
        e.stopPropagation();
        onClick();
      }}
    >
      {label}
    </button>
  );

  const pad = (n: number) => String(n).padStart(2, "0");

  if (!props.open) {
    return <div id="pansub-drawer" class="pansub-hidden" />;
  }

  return (
    <div id="pansub-drawer">
      <div class="pansub-drawer-header">
        <div class="pansub-drawer-title">{isLogs ? `实时调试日志 (${props.logs.length})` : "双语字幕记录"}</div>
        <div class="pansub-actions">
          {!chrome.extension?.inIncognitoContext && btn("学习复盘", "打开学习复盘台（高频词汇与暂停重点）", props.onOpenLearning)}
          {btn("观测台", "打开完整可观测性台（查看 Context / Prompt / 输入输出）", props.onOpenTraces)}
          {btn(isLogs ? "字幕" : "日志", "切换 字幕记录 / 调试日志", props.onSwitchTab)}
          {btn("复制", "复制当前面板内容", props.onCopy)}
          {btn(isLogs ? "清空日志" : "导出SRT", "下载 .srt 双语字幕文件", props.onExportOrClearLogs)}
          {btn("✕", "关闭记录抽屉", props.onClose)}
        </div>
      </div>

      <input
        type="search"
        value={props.query}
        placeholder={isLogs ? "过滤日志关键字..." : "搜索原文或译文"}
        onInput={(e) => props.onQueryChange((e.target as HTMLInputElement).value)}
        onKeyDown={(e) => e.stopPropagation()}
      />

      <div class="pansub-stats">
        <div>{statsSummary}</div>
        <div class="pansub-actions">
          {btn("应用推荐延迟", "按当前对齐方式立即应用", props.onApplyRecommendedDelay, !hasData)}
          {btn("导出延迟日志", "下载最近 300 句的时间记录", props.onExportLatency, !hasData && !hasBatch)}
        </div>
      </div>

      <div class="pansub-drawer-list" ref={listRef}>
        {isLogs ? (
          props.logs.length === 0 ? (
            <div class="pansub-placeholder">暂无调试日志。</div>
          ) : (
            props.logs
              .filter((l) => !query || `${l.scope} ${l.level} ${l.msg}`.toLowerCase().includes(query))
              .map((l, i) => {
                const d = new Date(l.ts || Date.now());
                return (
                  <div key={`${l.ts}-${i}`} class={`pansub-log-row pansub-log-${l.level || "info"}`}>
                    <span class="pansub-log-meta">
                      {`${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} [${l.scope}] `}
                    </span>
                    {l.msg || ""}
                  </div>
                );
              })
          )
        ) : props.segments.length === 0 ? (
          <div class="pansub-placeholder">暂无已完成的字幕记录。</div>
        ) : (
          props.segments
            .filter((seg) => !query || [seg.text, seg.translation].some((t) => t?.toLowerCase().includes(query)))
            .map((seg, i) => {
              const t = new Date((seg.timestamp || Date.now() / 1000) * 1000);
              const spk = seg.speaker ? ` · 说话人${seg.speaker}` : "";
              const metaText =
                seg.startSec != null && seg.endSec != null
                  ? `${clockText(seg.startSec)} → ${clockText(seg.endSec)}${spk}`
                  : `${t.toLocaleTimeString()}${spk} · ${seg.language || ""}`;
              return (
                <div
                  key={seg.key || seg.id || i}
                  class="pansub-drawer-item"
                  onClick={(e) => {
                    if (!e.isTrusted) return;
                    if (seg.startSec != null && !seg.capture) props.onJumpToSec(seg.startSec);
                  }}
                >
                  <div class="pansub-drawer-meta">{metaText}</div>
                  <div class="pansub-drawer-zh">{seg.translation || seg.text}</div>
                  {!seg.alreadyChinese && seg.translation && seg.text && (
                    <div class="pansub-drawer-src">{seg.text}</div>
                  )}
                </div>
              );
            })
        )}
      </div>
    </div>
  );
}
