import { render as preactRender } from "preact";
import type { DisplayMode, OverlaySegment } from "./types.ts";

interface DocumentPictureInPictureApi {
  requestWindow(options?: {
    width?: number;
    height?: number;
    disallowReturnToOpener?: boolean;
  }): Promise<Window>;
  readonly window?: Window | null;
}

declare global {
  interface Window {
    documentPictureInPicture?: DocumentPictureInPictureApi;
  }
}

export function isDocumentPipSupported(): boolean {
  return typeof window !== "undefined" && typeof window.documentPictureInPicture?.requestWindow === "function";
}

export interface PipViewProps {
  dotClass: string;
  statusText: string;
  error: string;
  displayMode: DisplayMode;
  zhSize: number;
  hasTimeline: boolean;
  dubEnabled: boolean;
  paused: boolean;
  recentSegments: OverlaySegment[];
  partial: { id?: number | string; text: string; translation: string } | null;
  placeholderText: string | null;
  onCycleMode: () => void;
  onFontDown: () => void;
  onFontUp: () => void;
  onToggleDub: () => void;
  onTogglePlay: () => void;
  onSeekDelta: (deltaSec: number) => void;
  onClosePip: () => void;
}

const MODE_LABELS: Record<DisplayMode, string> = { bilingual: "双语", zh: "仅中", src: "原文" };

const PIP_STYLES = `
  :root {
    --ease-out: cubic-bezier(0.23, 1, 0.32, 1);
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: #0c0e14;
    color: #ffffff;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
    user-select: text;
  }
  .pip-shell {
    position: relative;
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
    justify-content: center;
    align-items: center;
    padding: 30px 18px 14px;
    background: radial-gradient(ellipse at top, rgba(56, 189, 248, 0.08), transparent 65%), #0c0e14;
  }
  .pip-bar {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    height: 30px;
    padding: 0 10px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    background: rgba(12, 14, 20, 0.86);
    border-bottom: 1px solid rgba(255, 255, 255, 0.07);
    backdrop-filter: blur(12px);
    opacity: 0.72;
    transition: opacity 150ms var(--ease-out);
    user-select: none;
  }
  .pip-shell:hover .pip-bar { opacity: 1; }
  .pip-status {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: rgba(203, 213, 225, 0.85);
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .pip-dot {
    width: 6.5px;
    height: 6.5px;
    border-radius: 50%;
    background: #64748b;
    flex-shrink: 0;
  }
  .pip-dot.listening { background: #34d399; box-shadow: 0 0 8px rgba(52, 211, 153, 0.7); }
  .pip-dot.speaking { background: #38bdf8; box-shadow: 0 0 8px rgba(56, 189, 248, 0.85); }
  .pip-dot.loading { background: #fbbf24; box-shadow: 0 0 8px rgba(251, 191, 36, 0.7); }
  .pip-dot.error { background: #f87171; }
  .pip-actions {
    display: flex;
    align-items: center;
    gap: 2px;
    flex-shrink: 0;
  }
  .pip-btn {
    appearance: none;
    border: none;
    background: transparent;
    color: rgba(226, 232, 240, 0.86);
    border-radius: 6px;
    padding: 3px 7px;
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    transition: background-color 130ms ease, color 130ms ease, transform 130ms var(--ease-out);
  }
  .pip-btn:hover { background: rgba(255, 255, 255, 0.12); color: #ffffff; }
  .pip-btn:active { transform: scale(0.94); }
  .pip-btn.active { background: rgba(56, 189, 248, 0.22); color: #7dd3fc; }
  .pip-lines {
    width: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    text-align: center;
  }
  .pip-lines.dialogue-pair {
    width: fit-content;
    max-width: 100%;
    margin: 0 auto;
    align-items: flex-start;
    text-align: left;
    gap: 6px;
  }
  .pip-lines.dialogue-pair .pip-seg {
    align-items: flex-start;
    gap: 2px;
  }
  .pip-dialogue-dash {
    opacity: 0.78;
    margin-right: 4px;
    font-weight: 600;
  }
  .pip-seg {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    max-width: 100%;
  }
  .pip-seg.older { opacity: 0.58; }
  .pip-zh {
    font-size: var(--pip-zh-size, 22px);
    font-weight: 560;
    line-height: 1.38;
    letter-spacing: 0.015em;
    color: #ffffff;
    text-wrap: balance;
    word-break: break-word;
  }
  .pip-zh.translating {
    font-size: calc(var(--pip-zh-size, 22px) * 0.76);
    color: rgba(203, 213, 225, 0.75);
  }
  .pip-src {
    font-size: var(--pip-src-size, 16px);
    font-weight: 400;
    line-height: 1.36;
    color: rgba(226, 232, 240, 0.8);
    text-wrap: balance;
    word-break: break-word;
  }
  .pip-partial-zh {
    font-size: calc(var(--pip-zh-size, 22px) * 0.94);
    font-weight: 500;
    color: rgba(254, 240, 138, 0.94);
  }
  .pip-partial {
    font-size: calc(var(--pip-src-size, 16px) * 0.94);
    font-style: italic;
    color: rgba(186, 230, 253, 0.9);
  }
  .pip-spk {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-right: 7px;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 0.56em;
    font-weight: 600;
    vertical-align: 0.12em;
    background: rgba(255, 255, 255, 0.1);
    color: rgba(241, 245, 249, 0.88);
  }
  .pip-placeholder {
    font-size: 13.5px;
    color: rgba(148, 163, 184, 0.85);
  }
  .pip-error {
    margin-top: 6px;
    font-size: 11.5px;
    color: #fca5a5;
    background: rgba(127, 29, 29, 0.45);
    border: 1px solid rgba(248, 113, 113, 0.35);
    border-radius: 7px;
    padding: 4px 9px;
  }
`;

const PIP_DIALOGUE_DASH_RE = /^[-–—]\s*/;
const PIP_YT_SPEAKER_RE = /^>>\s*/;

function formatPipCue(text: string | undefined, speaker: string | undefined): string {
  const s = String(text || "");
  if (speaker) return s.replace(PIP_YT_SPEAKER_RE, "").replace(PIP_DIALOGUE_DASH_RE, "");
  return s.replace(PIP_YT_SPEAKER_RE, "- ");
}

function PipDialogueDash({ active, speaker, text }: { active?: boolean; speaker?: string; text?: string }) {
  if (!active || speaker || !text || PIP_DIALOGUE_DASH_RE.test(text)) return null;
  return <span class="pip-dialogue-dash">- </span>;
}

function PipView(props: PipViewProps) {
  const showZh = props.displayMode === "bilingual" || props.displayMode === "zh";
  const showSrc = props.displayMode === "bilingual" || props.displayMode === "src";
  const hasPartial = Boolean(props.partial?.text || props.partial?.translation);
  const isDialoguePair = props.recentSegments.length > 1 && props.recentSegments.every((s) => s.dialogue);

  return (
    <div
      class="pip-shell"
      style={{
        "--pip-zh-size": `${props.zhSize}px`,
        "--pip-src-size": `${Math.max(13, Math.round(props.zhSize * 0.74))}px`,
      }}
    >
      <div class="pip-bar">
        <div class="pip-status" title={props.statusText}>
          <span class={`pip-dot${props.dotClass ? " " + props.dotClass : ""}`} />
          <span>{props.statusText || "PreCue 置顶字幕"}</span>
        </div>
        <div class="pip-actions">
          {props.hasTimeline && (
            <>
              <button type="button" class="pip-btn" title="快退 5 秒 (←)" onClick={() => props.onSeekDelta(-5)}>
                ↺5s
              </button>
              <button
                type="button"
                class="pip-btn"
                title={props.paused ? "继续播放 (Space)" : "暂停播放 (Space)"}
                onClick={props.onTogglePlay}
              >
                {props.paused ? "▶" : "❚❚"}
              </button>
              <button
                type="button"
                class={`pip-btn${props.dubEnabled ? " active" : ""}`}
                title="开启/关闭中文配音"
                onClick={props.onToggleDub}
              >
                配音
              </button>
            </>
          )}
          <button type="button" class="pip-btn" title="切换 双语/仅中/原文" onClick={props.onCycleMode}>
            {MODE_LABELS[props.displayMode]}
          </button>
          <button type="button" class="pip-btn" title="减小字号" onClick={props.onFontDown}>
            A-
          </button>
          <button type="button" class="pip-btn" title="增大字号" onClick={props.onFontUp}>
            A+
          </button>
          <button type="button" class="pip-btn" title="收回字幕到原网页" onClick={props.onClosePip}>
            收回
          </button>
        </div>
      </div>

      <div class={`pip-lines${isDialoguePair ? " dialogue-pair" : ""}`}>
        {props.placeholderText ? (
          <div class="pip-placeholder">{props.placeholderText}</div>
        ) : (
          <>
            {props.recentSegments.map((seg, idx) => {
              const srcDisplay = formatPipCue(seg.text, seg.speaker);
              const zhDisplay = seg.translation ? formatPipCue(seg.translation, seg.speaker) : "";
              return (
                <div key={seg.key || seg.id || idx} class={`pip-seg${!seg.dialogue && props.recentSegments.length > 1 && idx === 0 ? " older" : ""}`}>
                  {seg.alreadyChinese || (!seg.translation && !seg.needsTranslation) ? (
                    <div class="pip-zh">
                      {seg.speaker && <span class="pip-spk">说话人{seg.speaker}</span>}
                      <PipDialogueDash active={seg.dialogue} speaker={seg.speaker} text={srcDisplay} />
                      {srcDisplay}
                    </div>
                  ) : (
                    <>
                      {showZh && (
                        <div class={zhDisplay ? "pip-zh" : "pip-zh translating"}>
                          {seg.speaker && <span class="pip-spk">说话人{seg.speaker}</span>}
                          <PipDialogueDash active={seg.dialogue} speaker={seg.speaker} text={zhDisplay || "翻译中…"} />
                          {zhDisplay || "翻译中…"}
                        </div>
                      )}
                      {showSrc && srcDisplay && (
                        <div class="pip-src">
                          {!showZh && seg.speaker && <span class="pip-spk">说话人{seg.speaker}</span>}
                          {!showZh && <PipDialogueDash active={seg.dialogue} speaker={seg.speaker} text={srcDisplay} />}
                          {srcDisplay}
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })}
            {hasPartial && props.partial && (
              <div class="pip-seg">
                {props.partial.translation && (props.displayMode !== "src" || !props.partial.text) && (
                  <div class="pip-partial-zh">{props.partial.translation}</div>
                )}
                {props.partial.text && (props.displayMode !== "zh" || !props.partial.translation) && (
                  <div class="pip-partial">{props.partial.text}</div>
                )}
              </div>
            )}
          </>
        )}
        {props.error && <div class="pip-error">{props.error}</div>}
      </div>
    </div>
  );
}

/**
 * OS-level Always-on-Top floating subtitle window backed by Chrome's Document Picture-in-Picture API.
 * Floats above all other desktop apps even when Chrome is in the background.
 */
export class PipSubtitleWindow {
  private win: Window | null = null;
  private mount: HTMLDivElement | null = null;
  private keepAliveTimer: number | null = null;
  private lastProps: PipViewProps | null = null;
  private openGen = 0;

  get isOpen(): boolean {
    return Boolean(this.win && !this.win.closed);
  }

  async open(callbacks: {
    onTick: () => void;
    onClose: () => void;
    onTogglePlay: () => void;
    onSeekDelta: (deltaSec: number) => void;
  }): Promise<boolean> {
    if (!isDocumentPipSupported()) return false;
    if (this.isOpen) {
      try {
        this.win?.focus();
      } catch {}
      return true;
    }

    const gen = ++this.openGen;
    const pipWin = await window.documentPictureInPicture!.requestWindow({
      width: 660,
      height: 226,
      disallowReturnToOpener: false,
    });
    if (gen !== this.openGen) {
      try {
        pipWin.close();
      } catch {}
      return false;
    }

    pipWin.document.title = "PreCue 置顶字幕";
    const style = pipWin.document.createElement("style");
    style.textContent = PIP_STYLES;
    pipWin.document.head.appendChild(style);

    const root = pipWin.document.createElement("div");
    root.style.cssText = "width:100%;height:100%";
    pipWin.document.body.appendChild(root);

    this.win = pipWin;
    this.mount = root;

    // Visible PiP window runs timers at full rate even when main Chrome tab is in background
    this.keepAliveTimer = pipWin.setInterval(() => {
      try {
        callbacks.onTick();
      } catch {}
    }, 120);

    pipWin.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.code === "Space") {
        e.preventDefault();
        callbacks.onTogglePlay();
      } else if (e.code === "ArrowLeft") {
        e.preventDefault();
        callbacks.onSeekDelta(-5);
      } else if (e.code === "ArrowRight") {
        e.preventDefault();
        callbacks.onSeekDelta(5);
      }
    });

    pipWin.addEventListener("pagehide", () => {
      if (this.win !== pipWin) return;
      this._cleanup();
      callbacks.onClose();
    });

    if (this.lastProps) {
      preactRender(<PipView {...this.lastProps} />, root);
    }
    return true;
  }

  render(props: PipViewProps): void {
    this.lastProps = props;
    if (!this.isOpen || !this.mount) return;
    preactRender(<PipView {...props} />, this.mount);
    const box=this.mount.firstElementChild as HTMLElement|null;
    if(box) {
      for(let size=props.zhSize;size>12 && box.scrollHeight>box.clientHeight;size--) {
        box.style.setProperty("--pip-zh-size",(size-1)+"px");
        box.style.setProperty("--pip-src-size",Math.max(11,Math.round(size*.72))+"px");
      }
    }
  }

  close(): void {
    const w = this.win;
    this._cleanup();
    if (w && !w.closed) {
      try {
        w.close();
      } catch {}
    }
  }

  private _cleanup(): void {
    ++this.openGen;
    if (this.keepAliveTimer != null && this.win) {
      try {
        this.win.clearInterval(this.keepAliveTimer);
      } catch {}
    }
    this.keepAliveTimer = null;
    if (this.mount) {
      try {
        preactRender(null, this.mount);
      } catch {}
    }
    this.mount = null;
    this.win = null;
  }
}
