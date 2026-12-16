/**
 * Immersive-Translate-grade viewport-first bilingual webpage translator.
 * - Honors KISS Translator & PanSub site rules (`selector`, `keepSelector`, `excludeSelector`)
 * - 5 native-feeling display styles:
 *   1. `elegant`   (简约对照: breathable native typography, subtle muted tint)
 *   2. `underline` (虚线下划线: Immersive Translate's signature dashed underline)
 *   3. `highlight` (柔和底色: gentle rounded highlight for study/docs)
 *   4. `blur`      (学习模糊: blurred Chinese translation revealed cleanly on hover)
 *   5. `only`      (仅看译文: hides source text for pure Chinese reading)
 * - Auto-adapts colors to light/dark webpages
 * - Instant 0-API-call toggle/restore via in-memory translation cache
 * - Sleek right-edge floating control dock while active
 */
import {
  CHINESE_PAGE_HINT,
  detectWebpageLanguage,
  isChineseUtterance,
  WEBPAGE_TRANS_STYLES,
  type PageTranslationRule,
  type PageTranslationState,
  type WebpageLanguage,
  type WebpageTransStyle,
} from "../shared/page-policy.ts";

export type { WebpageTransStyle };

const STYLE_ORDER: readonly WebpageTransStyle[] = WEBPAGE_TRANS_STYLES;
const STYLE_LABELS: Record<WebpageTransStyle, string> = {
  elegant: "简约",
  underline: "虚线",
  highlight: "底色",
  blur: "模糊",
  only: "仅译",
};


const STYLE_ID = "pansub-web-trans-style";
const TAG_NAME = "pansub-web-trans";
const DOCK_ID = "pansub-web-dock";
const DEFAULT_SELECTOR = "p, h1, h2, h3, h4, h5, h6, li, blockquote, figcaption, dt, dd, summary, td, th";
const SKIP_ANCESTORS =
  "script, style, noscript, code, pre, kbd, samp, var, svg, math, textarea, input, select, option, button, [contenteditable='true'], .notranslate, [translate='no'], #pansub-overlay-root, #pansub-drawer, #pansub-web-dock, pansub-web-trans";

const WEB_TRANS_CSS = `
  @keyframes pansubWebFadeIn {
    from { opacity: 0; transform: translateY(2px); }
    to { opacity: 1; transform: translateY(0); }
  }
  @keyframes pansubWebPulse {
    0%, 100% { opacity: 0.35; }
    50% { opacity: 0.9; }
  }

  @keyframes pansubWebSpin {
    to { transform: rotate(360deg); }
  }

  /* Base bilingual block (inherits native page typography so it feels part of the article) */
  pansub-web-trans {
    display: block;
    margin-top: 0.45em;
    margin-bottom: 0.12em;
    font-family: inherit;
    font-size: 0.98em;
    line-height: inherit;
    font-weight: inherit;
    letter-spacing: 0.01em;
    color: inherit;
    word-break: break-word;
    white-space: pre-line;
    animation: pansubWebFadeIn 180ms cubic-bezier(0.23, 1, 0.32, 1);
  }

  pansub-web-trans .pansub-wt-inner {
    white-space: pre-line;
  }

  pansub-web-trans[data-inline="1"] {
    display: inline-block;
    margin-top: 0;
    margin-bottom: 0;
    margin-left: 0.48em;
    vertical-align: baseline;
  }

  /* Hover coupling: hovering translation softly highlights the source paragraph */
  [data-pansub-src="1"] {
    transition: background-color 160ms ease;
    border-radius: 4px;
  }

  /* 1. Elegant (default): Immersive Translate clean aligned bilingual block, zero border clutter */
  html[data-pansub-web-style="elegant"] pansub-web-trans {
    opacity: 0.94;
  }

  /* 2. Underline (Immersive Translate signature dashed underline!) */
  html[data-pansub-web-style="underline"] pansub-web-trans {
    opacity: 0.95;
  }
  html[data-pansub-web-style="underline"] pansub-web-trans .pansub-wt-inner {
    display: inline;
    padding-bottom: 1.5px;
    border-bottom: 1.5px dashed rgba(99, 102, 241, 0.55);
    box-decoration-break: clone;
    -webkit-box-decoration-break: clone;
  }
  html[data-pansub-web-style="underline"][data-pansub-web-theme="dark"] pansub-web-trans .pansub-wt-inner {
    border-bottom-color: rgba(56, 189, 248, 0.62);
  }

  /* 3. Highlight (soft warm/sky tint for technical docs & papers) */
  html[data-pansub-web-style="highlight"] pansub-web-trans .pansub-wt-inner {
    display: inline;
    padding: 0.08em 0.35em;
    border-radius: 5px;
    background: rgba(99, 102, 241, 0.09);
    box-decoration-break: clone;
    -webkit-box-decoration-break: clone;
  }
  html[data-pansub-web-style="highlight"][data-pansub-web-theme="dark"] pansub-web-trans .pansub-wt-inner {
    background: rgba(56, 189, 248, 0.14);
  }

  /* 4. Blur (language-learning mode: hover to reveal Chinese!) */
  html[data-pansub-web-style="blur"] pansub-web-trans .pansub-wt-inner {
    display: inline;
    filter: blur(4.5px);
    opacity: 0.72;
    cursor: pointer;
    transition: filter 180ms cubic-bezier(0.23, 1, 0.32, 1), opacity 180ms ease;
  }
  html[data-pansub-web-style="blur"] pansub-web-trans:hover .pansub-wt-inner,
  html[data-pansub-web-style="blur"] [data-pansub-src="1"]:hover pansub-web-trans .pansub-wt-inner {
    filter: blur(0);
    opacity: 1;
  }

  /* 5. Translation-only mode: smoothly hides original source while keeping Chinese crisp */
  html[data-pansub-web-style="only"] [data-pansub-src="1"][data-pansub-done="1"] {
    font-size: 0 !important;
    line-height: 0 !important;
  }
  html[data-pansub-web-style="only"] [data-pansub-src="1"][data-pansub-done="1"] > :not(pansub-web-trans) {
    display: none !important;
  }
  html[data-pansub-web-style="only"] [data-pansub-src="1"][data-pansub-done="1"] > pansub-web-trans {
    margin-top: 0;
    font-size: var(--pansub-orig-fs, 16px) !important;
    line-height: var(--pansub-orig-lh, 1.65) !important;
    opacity: 1;
  }

  /* Loading (inline spinner at end of source text — ZERO layout shift until translation arrives!) */
  pansub-web-trans[data-loading="1"] {
    display: inline-block !important;
    width: 0.82em;
    height: 0.82em;
    margin: 0 0 0 0.42em !important;
    padding: 0 !important;
    border: 1.6px solid rgba(148, 163, 184, 0.32) !important;
    border-top-color: #38bdf8 !important;
    border-radius: 50%;
    vertical-align: -0.1em;
    line-height: 1;
    font-size: 1em;
    opacity: 0.9;
    box-sizing: border-box;
    animation: pansubWebSpin 0.72s linear infinite !important;
  }
  pansub-web-trans[data-err="1"] {
    display: inline-block !important;
    margin: 0 0 0 0.45em !important;
    border: none !important;
    padding: 0 !important;
    color: #ef4444;
    font-size: 12px;
    cursor: pointer;
    vertical-align: baseline;
  }
  pansub-web-trans[data-err="1"]:hover {
    text-decoration: underline;
  }

  /* Sleek right-edge floating bilingual control dock */
  #pansub-web-dock {
    position: fixed;
    right: 16px;
    top: 50%;
    transform: translateY(-50%);
    z-index: 2147483638;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 6px;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI", sans-serif;
    user-select: none;
    pointer-events: auto;
  }
  #pansub-web-dock .pansub-wd-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    border-radius: 999px;
    background: rgba(15, 17, 23, 0.88);
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.38), inset 0 1px 0 rgba(255, 255, 255, 0.08);
    backdrop-filter: blur(14px) saturate(150%);
    -webkit-backdrop-filter: blur(14px) saturate(150%);
    color: #f1f5f9;
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
    opacity: 0.78;
    transition: opacity 150ms ease, transform 140ms cubic-bezier(0.23, 1, 0.32, 1), border-color 140ms ease;
  }
  #pansub-web-dock:hover .pansub-wd-pill {
    opacity: 1;
    border-color: rgba(255, 255, 255, 0.24);
  }
  #pansub-web-dock .pansub-wd-pill:active {
    transform: scale(0.96);
  }
  #pansub-web-dock .pansub-wd-dot {
    width: 6.5px;
    height: 6.5px;
    border-radius: 50%;
    background: #34d399;
    box-shadow: 0 0 8px rgba(52, 211, 153, 0.75);
    flex-shrink: 0;
  }
  #pansub-web-dock .pansub-wd-dot.busy {
    background: #38bdf8;
    box-shadow: 0 0 8px rgba(56, 189, 248, 0.85);
    animation: pansubWebPulse 1s ease-in-out infinite;
  }
  #pansub-web-dock .pansub-wd-panel {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 7px;
    border-radius: 12px;
    background: rgba(15, 17, 23, 0.94);
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5), inset 0 1px 0 rgba(255, 255, 255, 0.08);
    backdrop-filter: blur(16px) saturate(150%);
    -webkit-backdrop-filter: blur(16px) saturate(150%);
    opacity: 0;
    visibility: hidden;
    transform: translateX(4px) scale(0.96);
    transform-origin: right center;
    transition: opacity 140ms cubic-bezier(0.23, 1, 0.32, 1), transform 160ms cubic-bezier(0.23, 1, 0.32, 1), visibility 140ms linear;
  }
  #pansub-web-dock:hover .pansub-wd-panel {
    opacity: 1;
    visibility: visible;
    transform: translateX(0) scale(1);
  }
  #pansub-web-dock .pansub-wd-styles {
    display: flex;
    align-items: center;
    gap: 3px;
  }
  #pansub-web-dock .pansub-wd-btn {
    appearance: none;
    border: none;
    background: rgba(255, 255, 255, 0.06);
    color: rgba(226, 232, 240, 0.88);
    border-radius: 6px;
    padding: 4px 8px;
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
    transition: background-color 130ms ease, color 130ms ease, transform 130ms cubic-bezier(0.23, 1, 0.32, 1);
  }
  #pansub-web-dock .pansub-wd-btn:hover {
    background: rgba(255, 255, 255, 0.14);
    color: #ffffff;
  }
  #pansub-web-dock .pansub-wd-btn:active {
    transform: scale(0.95);
  }
  #pansub-web-dock .pansub-wd-btn.active {
    background: rgba(56, 189, 248, 0.24);
    color: #bae6fd;
  }
  #pansub-web-dock .pansub-wd-restore {
    width: 100%;
    text-align: center;
    color: #fca5a5;
    background: rgba(239, 68, 68, 0.12);
  }
  #pansub-web-dock .pansub-wd-restore:hover {
    background: rgba(239, 68, 68, 0.24);
    color: #fecaca;
  }
  @media (prefers-reduced-motion: reduce) {
    pansub-web-trans,
    #pansub-web-dock .pansub-wd-pill,
    #pansub-web-dock .pansub-wd-panel {
      animation: none !important;
      transition-duration: 0.01ms !important;
    }
  }
`;

export interface WebpageTranslateState extends PageTranslationState {
  style: WebpageTransStyle;
}

// Bound both DOM work and text size. Do not read body.innerText or clone article subtrees.
function pageLanguage(): WebpageLanguage {
  const blocks = new Map<Element, string>();
  const root = document.querySelector("main, [role=main]") || document.body;
  if (root) {
    const skip = SKIP_ANCESTORS + ", nav, aside, footer, header, [role=navigation], [hidden], [aria-hidden=true], #pansub-web-hint";
    let budget = 1800;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) => {
      if (--budget <= 0) return NodeFilter.FILTER_ACCEPT;
      if (node instanceof Element) return node.matches(skip) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
      return NodeFilter.FILTER_ACCEPT;
    });
    for (let node = walker.nextNode(); node && budget > 0 && blocks.size < 48; node = walker.nextNode()) {
      const parent = node.parentElement;
      const text = node.nodeValue?.slice(0, 300).trim();
      if (!parent || !text || !parent.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const block = parent.closest("p, li, h1, h2, h3, blockquote, td, div, article") || parent;
      blocks.set(block, ((blocks.get(block) || "") + " " + text).slice(0, 240));
    }
  }
  return detectWebpageLanguage({ blocks: [...blocks.values()], title: document.title, htmlLang: document.documentElement.lang });
}

interface TrackedNode {
  el: HTMLElement;
  sourceText: string;
  inline: boolean;
  placeholder: HTMLElement | null;
  status: "pending" | "queued" | "done" | "error";
  retried?: boolean;
}

function normalizeSourceText(raw: string): string {
  // Preserve intentional line breaks (\n) so multi-line comments/lists stay line-aligned
  // while collapsing horizontal whitespace and excessive blank lines.
  const lines = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim());
  const out: string[] = [];
  for (const line of lines) {
    if (!line) {
      if (out.length && out[out.length - 1] !== "") out.push("");
    } else {
      out.push(line);
    }
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  return out.join("\n").trim();
}

function shouldSkipText(text: string): boolean {
  if (text.length < 3 || text.length > 4000) return true;
  if (/^https?:\/\/\S+$/i.test(text)) return true;
  // Skip @handles, #tags, and single-token user/channel IDs (e.g. @Victor-tl4dk, user_123)
  if (/^[@#][^\s]+$/.test(text)) return true;
  if (/^[A-Za-z0-9_.-]+$/.test(text) && /[\d_-]/.test(text)) return true;
  // Strip mentions, hashtags, cashtags, and URLs to avoid sending mention/link-only tweets to MT/LLM
  const meaningful = text
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/(?:^|\s)[@#$][^\s]+/g, " ")
    .trim();
  if (meaningful.length < 2) return true;
  if (/^[\d\s.,:%$€£¥+\-*/=<>()[\]{}|~^@#&!?'"`]+$/.test(meaningful)) return true;
  if (isChineseUtterance(meaningful)) return true;
  const foreignChars = meaningful.match(/[A-Za-z\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0e00-\u0e7f]/g);
  return !foreignChars || foreignChars.length < 2;
}

function isDuplicateTranslation(source: string, translated: string): boolean {
  const norm = (s: string) => s.replace(/[\s\p{P}]+/gu, "").toLowerCase();
  const a = norm(source);
  const b = norm(translated);
  return Boolean(a) && a === b;
}

function extractCleanText(el: HTMLElement, keepSelector?: string): string {
  // Fast path: avoid costly cloneNode(true) when element has no ignored descendants, <br>, or keepSelector
  const hasSpecial = Boolean(el.querySelector("pansub-web-trans, script, style, noscript, svg, br"));
  let hasKeep = false;
  if (keepSelector) {
    try {
      hasKeep = Boolean(el.querySelector(keepSelector));
    } catch {}
  }
  if (!hasSpecial && !hasKeep) {
    return normalizeSourceText(el.textContent || "");
  }
  const clone = el.cloneNode(true) as HTMLElement;
  clone.querySelectorAll("pansub-web-trans, script, style, noscript, svg").forEach((n) => n.remove());
  clone.querySelectorAll("br").forEach((br) => br.replaceWith("\n"));
  if (keepSelector && hasKeep) {
    try {
      clone.querySelectorAll(keepSelector).forEach((n) => n.remove());
    } catch {}
  }
  return normalizeSourceText(clone.textContent || "");
}

function isElementVisible(el: HTMLElement): boolean {
  const style = getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 || r.height > 0;
}

function detectPageDarkTheme(): boolean {
  try {
    const bg = getComputedStyle(document.body || document.documentElement).backgroundColor;
    const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
    if (m && (m[4] === undefined || Number(m[4]) > 0.2)) {
      const lum = (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255;
      return lum < 0.45;
    }
    return window.matchMedia?.("(prefers-color-scheme: dark)")?.matches || false;
  } catch {
    return false;
  }
}

const MAX_WEB_CACHE_ENTRIES = 2000;
const MAX_WEB_CACHE_CHARS = 500_000;

function emitWebLog(level: "info" | "warn" | "error", msg: string): void {
  try {
    chrome.runtime.sendMessage({ type: "DEBUG_LOG", scope: "web", level, msg }).catch(() => {});
  } catch {}
}

export class WebpageTranslator {
  private active = false;
  private language: WebpageLanguage = "unknown";
  private notice: HTMLElement | null = null;
  private sessionId = 0;
  private style: WebpageTransStyle = "elegant";
  private rule: PageTranslationRule | null = null;
  private cacheEngineKey = "";
  private tracked = new WeakMap<HTMLElement, TrackedNode>();
  private activeElements = new Set<HTMLElement>();
  private cache = new Map<string, string>();
  private cacheChars = 0;
  private queue: TrackedNode[] = [];
  private inflightLanes = 0;
  private abort: AbortController | null = null;
  private io: IntersectionObserver | null = null;
  private mo: MutationObserver | null = null;
  private pendingScanRoots = new Set<HTMLElement>();
  private scanTimer: ReturnType<typeof setTimeout> | null = null;
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimers = new Set<ReturnType<typeof setTimeout>>();
  private dockEl: HTMLDivElement | null = null;
  private lastError = "";
  private totalCount = 0;
  private translatedCount = 0;

  private putCache(src: string, zh: string): void {
    const prev = this.cache.get(src);
    if (prev !== undefined) {
      this.cacheChars -= src.length + prev.length;
      this.cache.delete(src);
    }
    this.cache.set(src, zh);
    this.cacheChars += src.length + zh.length;
    while ((this.cache.size > MAX_WEB_CACHE_ENTRIES || this.cacheChars > MAX_WEB_CACHE_CHARS) && this.cache.size > 1) {
      const oldKey = this.cache.keys().next().value;
      if (oldKey === undefined) break;
      const oldVal = this.cache.get(oldKey) || "";
      this.cache.delete(oldKey);
      this.cacheChars = Math.max(0, this.cacheChars - oldKey.length - oldVal.length);
    }
  }

  private cleanupDetachedNode(el: HTMLElement): void {
    const node = this.tracked.get(el);
    if (node) {
      node.placeholder?.remove();
      node.placeholder = null;
      this.tracked.delete(el);
    }
    this.io?.unobserve(el);
    this.activeElements.delete(el);
  }

  private pruneDetachedNodes(): void {
    for (const el of this.activeElements) {
      if (!el.isConnected) this.cleanupDetachedNode(el);
    }
  }

  get isActive(): boolean {
    return this.active;
  }

  getState(): WebpageTranslateState {
    // Re-sample on demand after SPA navigation. Never count our own translations.
    if (!this.active) this.language = pageLanguage();
    return this.snapshot();
  }

  private snapshot(): WebpageTranslateState {
    return {
      language: this.language,
      hint: !this.active && this.language === "chinese" ? CHINESE_PAGE_HINT : "",
      active: this.active,
      translating: this.inflightLanes > 0 || this.queue.length > 0,
      translatedCount: this.translatedCount,
      totalCount: this.totalCount,
      style: this.style,
      error: this.lastError,
    };
  }

  setStyle(next: WebpageTransStyle, syncBackground = true): void {
    if (!STYLE_ORDER.includes(next)) return;
    this.style = next;
    document.documentElement.setAttribute("data-pansub-web-style", next);
    this.updateDock();
    if (syncBackground) {
      try {
        chrome.runtime.sendMessage({ type: "SET_PAGE_TRANSLATE_STYLE", style: next }).catch(() => {});
      } catch {}
    }
  }

  async toggle(options: { providerId?:string; force?: boolean; style?: WebpageTransStyle } = {}): Promise<WebpageTranslateState> {
    if (options.style && STYLE_ORDER.includes(options.style)) {
      this.setStyle(options.style, false);
    }
    if (this.active) {
      this.stop();
      return this.getState();
    }
    await this.start(options);
    return this.snapshot();
  }

  async start({ force = false,providerId }: { providerId?:string;force?: boolean } = {}): Promise<void> {
    if (this.active) return;
    this.notice?.remove();
    this.notice = null;
    this.language = pageLanguage();
    this.lastError = "";
    if (this.language === "chinese" && force !== true) {
      const notice = document.createElement("div");
      notice.id = "pansub-web-hint";
      notice.setAttribute("role", "status");
      notice.textContent = CHINESE_PAGE_HINT + "。可在扩展弹窗中选择翻译外文段落。";
      notice.style.cssText = "position:fixed;bottom:24px;right:20px;z-index:2147483647;background:#172033;color:white;padding:12px 16px;border-radius:10px;font:14px/1.5 system-ui;max-width:80vw;pointer-events:none";
      document.body.append(notice);
      this.notice = notice;
      setTimeout(() => {
        notice.remove();
        if (this.notice === notice) this.notice = null;
      }, 4000);
      return;
    }
    const mySession = ++this.sessionId;
    this.active = true;
    this.translatedCount = 0;
    this.totalCount = 0;
    this.inflightLanes = 0;
    this.abort = new AbortController();

    this.ensureStyle();
    document.documentElement.setAttribute("data-pansub-web-style", this.style);
    document.documentElement.setAttribute("data-pansub-web-theme", detectPageDarkTheme() ? "dark" : "light");

    try {
      const res = (await chrome.runtime.sendMessage({
        type: "GET_PAGE_TRANSLATION_RULES",
        url: location.href,
        userInitiated: true,providerId,
      })) as { ok?: boolean; rule?: PageTranslationRule | null; style?:WebpageTransStyle; hasCreds?: boolean; engineKey?: string; error?: string };
      if (!this.active || mySession !== this.sessionId) return;
      if (!res?.ok) {
        this.lastError = res?.error || "网页翻译初始化失败，请刷新页面后重试。";
        this.active = false;
        return;
      }
      if (res.hasCreds === false) {
        this.lastError = "未配置翻译 API Key，请先在 PreCue 设置中填写（或切换 Google / 微软免费翻译）。";
        this.active = false;
        return;
      }
      const nextEngineKey = String(res.engineKey || "");
      if (nextEngineKey && this.cacheEngineKey && nextEngineKey !== this.cacheEngineKey) {
        this.cache.clear();
        this.cacheChars = 0;
      }
      if (nextEngineKey) this.cacheEngineKey = nextEngineKey;
      this.rule = res.rule || null;
      this.setStyle(this.rule?.transOnly ? "only" : res.style || this.style,false);
    } catch (err) {
      if (!this.active || mySession !== this.sessionId) return;
      this.lastError = err instanceof Error ? err.message : "网页翻译服务连接失败，请刷新页面重试。";
      this.active = false;
      return;
    }

    if (!this.active || mySession !== this.sessionId) return;
    this.mountDock();

    this.io = new IntersectionObserver(
      (entries) => {
        if (!this.active || mySession !== this.sessionId) return;
        let added = false;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const node = this.tracked.get(entry.target as HTMLElement);
          if (!node || node.status !== "pending") continue;
          this.io?.unobserve(node.el);
          this.enqueueNode(node);
          added = true;
        }
        if (added) {
          this.updateDock();
          this.schedulePump(mySession);
        }
      },
      { rootMargin: "380px 0px" }
    );

    const initialScan = this.scanDom();
    this.updateDock();
    if (initialScan.added === 0) {
      emitWebLog("warn", `当前页面未发现可翻译的外语正文段落 (${location.hostname})`);
    } else {
      emitWebLog(
        "info",
        `扫描完成: 共 ${initialScan.added} 段待译 (缓存命中 ${initialScan.cacheHits} 段 · 样式 ${STYLE_LABELS[this.style]})`
      );
    }

    this.mo = new MutationObserver((records) => {
      if (!this.active || mySession !== this.sessionId) return;
      let removedAny = false;
      const mutatedTracked = new Set<HTMLElement>();
      for (const r of records) {
        const targetEl = r.target instanceof Element ? r.target : null;
        if (targetEl && (targetEl.tagName.toLowerCase() === TAG_NAME || targetEl.closest(`${TAG_NAME}, #${DOCK_ID}`))) {
          continue;
        }
        const trackedAncestor = targetEl?.closest<HTMLElement>('[data-pansub-src="1"]') || null;
        if (trackedAncestor && this.tracked.has(trackedAncestor)) {
          mutatedTracked.add(trackedAncestor);
        }
        for (const n of r.removedNodes) {
          if (n.nodeType !== 1) continue;
          const el = n as HTMLElement;
          if (el.tagName.toLowerCase() === TAG_NAME || el.id === DOCK_ID) continue;
          removedAny = true;
          if (this.activeElements.has(el)) this.cleanupDetachedNode(el);
        }
        for (const n of r.addedNodes) {
          if (n.nodeType !== 1) continue;
          const el = n as HTMLElement;
          if (el.tagName.toLowerCase() === TAG_NAME || el.id === DOCK_ID) continue;
          if (el.closest(`${TAG_NAME}, #${DOCK_ID}`)) continue;
          this.pendingScanRoots.add(el);
        }
      }
      if (removedAny && this.activeElements.size > 0) {
        this.pruneDetachedNodes();
      }
      // Handle X/Twitter "Show more" expanding text inside an already-tracked [data-testid="tweetText"]
      let requeued = false;
      for (const el of mutatedTracked) {
        if (!el.isConnected) continue;
        const node = this.tracked.get(el);
        if (!node || node.status === "queued") continue;
        const freshText = extractCleanText(el, this.rule?.keepSelector);
        if (freshText && freshText !== node.sourceText && !shouldSkipText(freshText)) {
          if (node.status === "done") this.translatedCount = Math.max(0, this.translatedCount - 1);
          node.sourceText = freshText;
          node.retried = false;
          this.enqueueNode(node);
          requeued = true;
        }
      }
      if (requeued) {
        this.updateDock();
        this.schedulePump(mySession);
      }
      if (!this.pendingScanRoots.size) return;
      if (this.scanTimer) clearTimeout(this.scanTimer);
      this.scanTimer = setTimeout(() => {
        this.scanTimer = null;
        if (!this.active || mySession !== this.sessionId) return;
        const roots = [...this.pendingScanRoots];
        this.pendingScanRoots.clear();
        this.scanDom(roots);
        this.updateDock();
      }, 320);
    });
    this.mo.observe(document.body, { childList: true, subtree: true });
  }

  stop(): void {
    this.sessionId++;
    this.active = false;
    this.abort?.abort();
    this.abort = null;
    this.io?.disconnect();
    this.io = null;
    this.mo?.disconnect();
    this.mo = null;
    this.pendingScanRoots.clear();
    if (this.scanTimer) clearTimeout(this.scanTimer);
    this.scanTimer = null;
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    this.pumpTimer = null;
    for (const t of this.retryTimers) clearTimeout(t);
    this.retryTimers.clear();
    this.queue = [];
    this.inflightLanes = 0;

    for (const el of this.activeElements) {
      const node = this.tracked.get(el);
      node?.placeholder?.remove();
      el.removeAttribute("data-pansub-src");
      el.removeAttribute("data-pansub-done");
      el.style.removeProperty("--pansub-orig-fs");
      el.style.removeProperty("--pansub-orig-lh");
      this.tracked.delete(el);
    }
    this.activeElements.clear();
    document.querySelectorAll(TAG_NAME).forEach((el) => el.remove());
    this.dockEl?.remove();
    this.dockEl = null;
    document.documentElement.removeAttribute("data-pansub-web-style");
    document.documentElement.removeAttribute("data-pansub-web-theme");
    this.translatedCount = 0;
    this.totalCount = 0;
    chrome.runtime.sendMessage({ type: "STOP_PAGE_TRANSLATE" }).catch(() => {});
  }

  private ensureStyle(): void {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = WEB_TRANS_CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  private mountDock(): void {
    this.dockEl?.remove();
    const dock = document.createElement("div");
    dock.id = DOCK_ID;

    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = "pansub-wd-pill";
    pill.title = "点击还原原文（悬停可切换双语样式 · 快捷键 Alt+T）";
    const dot = document.createElement("span");
    dot.className = "pansub-wd-dot";
    const lbl = document.createElement("span");
    lbl.className = "pansub-wd-label";
    lbl.textContent = "双语译";
    pill.append(dot, lbl);
    pill.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      e.stopPropagation();
      this.stop();
    });

    const panel = document.createElement("div");
    panel.className = "pansub-wd-panel";
    const stylesRow = document.createElement("div");
    stylesRow.className = "pansub-wd-styles";
    for (const st of STYLE_ORDER) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "pansub-wd-btn";
      b.dataset.webStyle = st;
      b.textContent = STYLE_LABELS[st];
      b.addEventListener("click", (e) => {
        if (!e.isTrusted) return;
        e.stopPropagation();
        this.setStyle(st);
      });
      stylesRow.appendChild(b);
    }

    const restoreBtn = document.createElement("button");
    restoreBtn.type = "button";
    restoreBtn.className = "pansub-wd-btn pansub-wd-restore";
    restoreBtn.textContent = "还原原文 (Alt+T)";
    restoreBtn.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      e.stopPropagation();
      this.stop();
    });

    panel.append(stylesRow, restoreBtn);
    dock.append(pill, panel);
    (document.body || document.documentElement).appendChild(dock);
    this.dockEl = dock;
    this.updateDock();
  }

  private updateDock(): void {
    if (!this.dockEl) return;
    const busy = this.inflightLanes > 0 || this.queue.length > 0;
    const dot = this.dockEl.querySelector<HTMLElement>(".pansub-wd-dot");
    const label = this.dockEl.querySelector<HTMLElement>(".pansub-wd-label");
    if (dot) dot.classList.toggle("busy", busy);
    if (label) {
      label.textContent = busy
        ? `译 ${this.translatedCount}/${this.totalCount || "…"}`
        : `${STYLE_LABELS[this.style]} · ${this.translatedCount}`;
    }
    this.dockEl.querySelectorAll<HTMLButtonElement>("[data-web-style]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.webStyle === this.style);
    });
  }

  private collectCandidates(scopeRoots?: HTMLElement[]): HTMLElement[] {
    const customSelector = this.rule?.selector;
    const excludeSelector = this.rule?.excludeSelector;
    let raw: HTMLElement[] = [];

    if (scopeRoots && scopeRoots.length) {
      const sel = customSelector || DEFAULT_SELECTOR;
      for (const root of scopeRoots) {
        if (!root.isConnected) continue;
        try {
          if (root.matches(sel)) raw.push(root);
          raw.push(...root.querySelectorAll<HTMLElement>(sel));
        } catch {}
      }
    } else {
      if (customSelector) {
        try {
          raw = [...document.querySelectorAll<HTMLElement>(customSelector)];
        } catch {
          raw = [];
        }
      }
      if (!raw.length) {
        const mainRoots = [...document.querySelectorAll<HTMLElement>("main, [role='main']")];
        const articleRoots = mainRoots.length ? [] : [...document.querySelectorAll<HTMLElement>("article")];
        const containers = mainRoots.length ? mainRoots : articleRoots;
        if (containers.length) {
          const collected = new Set<HTMLElement>();
          // Include top-level h1 outside main/article (common in blog/news headers)
          for (const h1 of document.querySelectorAll<HTMLElement>("h1")) collected.add(h1);
          for (const root of containers) {
            for (const el of root.querySelectorAll<HTMLElement>(DEFAULT_SELECTOR)) collected.add(el);
          }
          raw = [...collected];
        }
        // Fallback to full body when semantic containers don't hold enough translatable blocks
        if (raw.length < 2 && document.body) {
          raw = [...document.body.querySelectorAll<HTMLElement>(DEFAULT_SELECTOR)];
        }
      }
    }

    const picked = new Set<HTMLElement>();
    const out: HTMLElement[] = [];
    for (const el of raw) {
      if (this.tracked.has(el) || picked.has(el)) continue;
      if (el.closest(SKIP_ANCESTORS)) continue;
      if (excludeSelector) {
        try {
          if (el.matches(excludeSelector) || el.closest(excludeSelector)) continue;
        } catch {}
      }
      if (!customSelector) {
        let ancestor = el.parentElement;
        let skipNested = false;
        while (ancestor && ancestor !== document.body) {
          if (picked.has(ancestor) || this.tracked.has(ancestor)) {
            skipNested = true;
            break;
          }
          ancestor = ancestor.parentElement;
        }
        if (skipNested) continue;
        if (el.querySelector("p, li, blockquote, h1, h2, h3, h4, h5, h6")) continue;
      }
      if (!isElementVisible(el)) continue;
      picked.add(el);
      out.push(el);
    }
    return out;
  }

  private scanDom(scopeRoots?: HTMLElement[]): { added: number; cacheHits: number } {
    const candidates = this.collectCandidates(scopeRoots);
    // Phase 1: Pure DOM reads (avoid interleaving reads & writes that cause layout thrashing)
    const prepared: { el: HTMLElement; sourceText: string; inline: boolean; fs: string; lh: string }[] = [];
    for (const el of candidates) {
      const sourceText = extractCleanText(el, this.rule?.keepSelector);
      if (shouldSkipText(sourceText)) continue;
      const inline = /^(?:a|span|strong|em|label)$/i.test(el.tagName);
      let fs = "16px";
      let lh = "1.65";
      if (!inline) {
        const cs = getComputedStyle(el);
        fs = cs.fontSize || "16px";
        lh = cs.lineHeight || "1.65";
      }
      prepared.push({ el, sourceText, inline, fs, lh });
    }

    // Phase 2: Pure DOM writes
    let cacheHits = 0;
    for (const { el, sourceText, inline, fs, lh } of prepared) {
      if (!inline) {
        el.style.setProperty("--pansub-orig-fs", fs);
        el.style.setProperty("--pansub-orig-lh", lh);
      }
      el.setAttribute("data-pansub-src", "1");

      const node: TrackedNode = {
        el,
        sourceText,
        inline,
        placeholder: null,
        status: "pending",
      };
      this.tracked.set(el, node);
      this.activeElements.add(el);
      this.totalCount++;

      // Instant 0-API restore from in-memory LRU cache
      const cached = this.cache.get(sourceText);
      if (cached) {
        this.renderTranslation(node, cached);
        node.status = "done";
        this.translatedCount++;
        cacheHits++;
      } else {
        this.io?.observe(el);
      }
    }
    return { added: prepared.length, cacheHits };
  }

  private enqueueNode(node: TrackedNode): void {
    const cached = this.cache.get(node.sourceText);
    if (cached) {
      this.renderTranslation(node, cached);
      node.status = "done";
      this.translatedCount++;
      return;
    }
    node.status = "queued";
    this.renderLoading(node);
    this.queue.push(node);
  }

  private renderLoading(node: TrackedNode): void {
    if (!node.placeholder) {
      const tag = document.createElement(TAG_NAME);
      if (node.inline) tag.setAttribute("data-inline", "1");
      if (node.inline) node.el.after(tag);
      else node.el.appendChild(tag);
      node.placeholder = tag;
    }
    node.placeholder.removeAttribute("data-err");
    node.placeholder.removeAttribute("title");
    node.placeholder.setAttribute("data-loading", "1");
    node.placeholder.setAttribute("aria-label", "翻译中");
    node.placeholder.textContent = "";
    node.placeholder.onclick = null;
  }

  private renderError(node: TrackedNode, message: string, sessionId: number): void {
    if (!node.placeholder) {
      const tag = document.createElement(TAG_NAME);
      if (node.inline) tag.setAttribute("data-inline", "1");
      if (node.inline) node.el.after(tag);
      else node.el.appendChild(tag);
      node.placeholder = tag;
    }
    node.placeholder.removeAttribute("data-loading");
    node.placeholder.setAttribute("data-err", "1");
    node.placeholder.title = message || "点击重试";
    node.placeholder.textContent = "翻译失败 · 点击重试";
    node.placeholder.onclick = (e) => {
      if (!e.isTrusted || !this.active || sessionId !== this.sessionId) return;
      e.stopPropagation();
      e.preventDefault();
      if (node.status !== "error") return;
      node.retried = false;
      this.enqueueNode(node);
      this.updateDock();
      void this.pumpQueue(sessionId);
    };
  }

  private renderTranslation(node: TrackedNode, zh: string): void {
    if (!node.placeholder) {
      const tag = document.createElement(TAG_NAME);
      if (node.inline) tag.setAttribute("data-inline", "1");
      if (node.inline) node.el.after(tag);
      else node.el.appendChild(tag);
      node.placeholder = tag;
    }
    node.placeholder.removeAttribute("data-loading");
    node.placeholder.removeAttribute("data-err");
    node.placeholder.removeAttribute("title");
    node.placeholder.removeAttribute("aria-label");
    node.placeholder.onclick = null;
    const inner = document.createElement("span");
    inner.className = "pansub-wt-inner";
    inner.textContent = zh;
    node.placeholder.replaceChildren(inner);
    if (!node.inline) node.el.setAttribute("data-pansub-done", "1");
  }

  private schedulePump(sessionId: number): void {
    if (!this.active || sessionId !== this.sessionId) return;
    if (this.queue.length >= 8) {
      if (this.pumpTimer) {
        clearTimeout(this.pumpTimer);
        this.pumpTimer = null;
      }
      void this.pumpQueue(sessionId);
      return;
    }
    if (this.pumpTimer) return;
    // Coalesce rapidly-entering viewport items (e.g. X/Twitter timeline scroll) into fewer larger batches
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = null;
      if (this.active && sessionId === this.sessionId) {
        void this.pumpQueue(sessionId);
      }
    }, 90);
  }

  private async pumpQueue(sessionId: number): Promise<void> {
    while (this.active && sessionId === this.sessionId && this.inflightLanes < 2 && this.queue.length > 0) {
      const batch: TrackedNode[] = [];
      let chars = 0;
      while (this.queue.length > 0 && batch.length < 10) {
        const next = this.queue[0];
        if (batch.length > 0 && chars + next.sourceText.length > 3600) break;
        this.queue.shift();
        if (!next.el.isConnected) {
          this.cleanupDetachedNode(next.el);
          continue;
        }
        batch.push(next);
        chars += next.sourceText.length;
      }
      if (!batch.length) continue;
      this.inflightLanes++;
      this.updateDock();
      void this.runBatch(batch, sessionId).finally(() => {
        if (sessionId !== this.sessionId) return;
        this.inflightLanes = Math.max(0, this.inflightLanes - 1);
        this.updateDock();
        if (this.active && this.queue.length > 0) void this.pumpQueue(sessionId);
      });
    }
  }

  private async runBatch(batch: TrackedNode[], sessionId: number): Promise<void> {
    const signal = this.abort?.signal;
    try {
      const payload = batch.map((n, i) => ({ id: i, text: n.sourceText }));
      const res = (await chrome.runtime.sendMessage({
        type: "TRANSLATE_PAGE_BATCH",
        items: payload,
      })) as { ok?: boolean; items?: { id: number; zh: string }[]; error?: string };

      if (!this.active || sessionId !== this.sessionId || signal?.aborted) return;
      if (!res?.ok || !Array.isArray(res.items)) {
        throw new Error(res?.error || "网页翻译失败");
      }
      const byId = new Map<number, string>();
      for (const item of res.items) byId.set(item.id, item.zh);

      let missingCount = 0;
      for (let i = 0; i < batch.length; i++) {
        const node = batch[i];
        if (!node.el.isConnected) {
          this.cleanupDetachedNode(node.el);
          continue;
        }
        const zh = byId.get(i);
        if (zh) {
          if (isDuplicateTranslation(node.sourceText, zh)) {
            node.placeholder?.remove();
            node.placeholder = null;
            node.status = "done";
            this.translatedCount++;
            continue;
          }
          this.putCache(node.sourceText, zh);
          this.renderTranslation(node, zh);
          node.status = "done";
          this.translatedCount++;
        } else {
          missingCount++;
          this.renderError(node, "该段未返回译文，点击重试", sessionId);
          node.status = "error";
        }
      }
      if (missingCount > 0) {
        emitWebLog("warn", `网页批次有 ${missingCount}/${batch.length} 段未返回译文，已标注点击重试`);
      }
      this.lastError = "";
    } catch (err) {
      if (!this.active || sessionId !== this.sessionId || signal?.aborted) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      const isTransient = /429|503|频繁|timeout|超时|temporar|overloaded/i.test(errMsg);
      const retryable = isTransient ? batch.filter((n) => n.el.isConnected && !n.retried) : [];
      if (retryable.length > 0) {
        emitWebLog("warn", `网页批次触发瞬时限流 (${retryable.length} 段)，2.2s 后自动重试: ${errMsg}`);
        for (const node of retryable) {
          node.retried = true;
          this.renderLoading(node);
        }
        const timer = setTimeout(() => {
          this.retryTimers.delete(timer);
          if (!this.active || sessionId !== this.sessionId) return;
          for (const node of retryable) {
            if (!node.el.isConnected) {
              this.cleanupDetachedNode(node.el);
              continue;
            }
            this.queue.push(node);
          }
          this.updateDock();
          this.schedulePump(sessionId);
        }, 2200);
        this.retryTimers.add(timer);
        return;
      }
      this.lastError = errMsg;
      emitWebLog("error", `网页批次渲染失败 (${batch.length} 段): ${this.lastError}`);
      for (const node of batch) {
        if (!node.el.isConnected) {
          this.cleanupDetachedNode(node.el);
          continue;
        }
        this.renderError(node, this.lastError, sessionId);
        node.status = "error";
      }
    }
  }
}
