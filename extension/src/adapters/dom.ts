// Index an open tree once, then inspect only newly inserted subtrees. Media
// events do not cross shadow boundaries, so listen on each root as well.
class MediaIndex {
  readonly media = new Set<HTMLMediaElement>();
  revision = 0;
  private readonly roots = new WeakSet<Document | ShadowRoot>();
  private readonly events = new AbortController();
  private readonly observer = new MutationObserver(records => this.update(records));
  private readonly resize = new ResizeObserver(() => this.changed());
  private notify?: () => void;

  constructor(root: Document | ShadowRoot) {
    this.observe(root);
  }

  private changed = () => {
    this.revision++;
    this.notify?.();
  };

  private observe(root: Document | ShadowRoot): void {
    if (this.roots.has(root)) {
      // A previously detached host may have returned with its media intact.
      this.scan(root);
      return;
    }
    this.roots.add(root);
    this.observer.observe(root, { childList: true, subtree: true });
    for (const name of ["loadedmetadata", "play", "playing", "emptied", "pause"]) {
      root.addEventListener(name, this.changed, { capture: true, signal: this.events.signal });
    }
    this.scan(root);
  }

  private scan(root: Document | ShadowRoot | Element): void {
    const walker = root.childElementCount ? document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT) : null;
    let node = root instanceof Element ? root : walker?.nextNode();
    for (; node; node = walker?.nextNode()) {
      const el = node as Element;
      if (el instanceof HTMLMediaElement && !this.media.has(el)) {
        this.media.add(el);
        if (this.notify && el instanceof HTMLVideoElement) this.resize.observe(el);
        this.changed();
      }
      if (el.shadowRoot) this.observe(el.shadowRoot);
    }
  }

  private update(records: MutationRecord[]): void {
    let removed = false;
    const added = new Set<Element>();
    for (const record of records) {
      removed ||= record.removedNodes.length > 0;
      for (const node of record.addedNodes) {
        if (node instanceof Element && node.isConnected) added.add(node);
      }
    }
    // Frameworks often populate a whole hierarchy in one mutation batch.
    for (const el of added) {
      let parent = el.parentElement;
      while (parent && !added.has(parent)) parent = parent.parentElement;
      if (!parent) this.scan(el);
    }
    if (removed) {
      for (const el of this.media) {
        if (el.isConnected) continue;
        this.resize.unobserve(el);
        this.media.delete(el);
        this.changed();
      }
    }
  }

  flush(): void {
    const records = this.observer.takeRecords();
    if (records.length) this.update(records);
  }

  watch(notify: () => void, signal: AbortSignal): void {
    // attachShadow() on an existing host does not produce a childList
    // mutation. Discover such trees on interaction without patching the page.
    const inspectPath = (event: Event) => {
      for (const item of event.composedPath()) {
        if (item instanceof Element && item.shadowRoot && !this.roots.has(item.shadowRoot)) {
          this.observe(item.shadowRoot);
        }
      }
    };
    document.addEventListener("pointerdown", inspectPath, { capture: true, passive: true, signal });
    document.addEventListener("focusin", inspectPath, { capture: true, signal });
    this.notify = notify;
    for (const el of this.media) if (el instanceof HTMLVideoElement) this.resize.observe(el);
    signal.addEventListener("abort", () => {
      this.observer.disconnect();
      this.resize.disconnect();
      this.events.abort();
      this.media.clear();
      this.notify = undefined;
    }, { once: true });
  }
}

let index: MediaIndex | undefined;
export function mediaIndex(): MediaIndex {
  index ??= new MediaIndex(document);
  index.flush();
  return index;
}

export function findAllMedia(root: Document | ShadowRoot = document): HTMLMediaElement[] {
  const elements = [...mediaIndex().media];
  return root === document ? elements : elements.filter(el => {
    let tree = el.getRootNode();
    while (tree instanceof ShadowRoot && tree !== root) tree = tree.host.getRootNode();
    return tree === root;
  });
}

export function findAllVideos(root: Document | ShadowRoot = document): HTMLVideoElement[] {
  return findAllMedia(root).filter((m): m is HTMLVideoElement => m instanceof HTMLVideoElement);
}

/** Only stable public video selectors belong in persisted URLs. */
export function cachePageUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (!["https:", "http:"].includes(u.protocol)) return "";
    const v = u.searchParams.get("v");
    const youtube = /(^|\.)youtube\.com$/.test(u.hostname) && u.pathname === "/watch";
    const selector = youtube && v && /^[\w-]{1,64}$/.test(v) ? "?v=" + v : "";
    return u.origin + u.pathname + selector;
  } catch {
    return "";
  }
}

export function normalizeCacheVideoId(id: string): string {
  return /^[a-z][\w+.-]*:/i.test(id.trim()) ? cachePageUrl(id) : id.split(/[?#]/, 1)[0];
}

export function timelineCacheKey(videoId: string, source: string, config: {
  sourceLanguage: string; translationModel: string; translationPreset?: string;
  openaiAsrModel?:string; runMode?:string; mlxModel?:string; speakerDiarization?:boolean;
}): string {
  const model = encodeURIComponent(config.translationModel);
  const preset = config.translationPreset || "openai";
  return [normalizeCacheVideoId(videoId), source, config.sourceLanguage,
    preset === "openai" ? model : preset + "/" + model,
    ...(source==="mse" ? [encodeURIComponent(config.runMode==="local" ? "local-"+config.mlxModel : config.openaiAsrModel || "default"),
      config.speakerDiarization?"speakers":"mono"] : [])].join("/");
}

const SVG_NS = "http://www.w3.org/2000/svg";
// Matches extension/public/icons/icon128.png (5-bar audio waveform inside blue squircle)
const BRAND_BARS: readonly [number, number, number, number][] = [
  [4.4, 9.0, 2.3, 6.0],
  [7.6, 6.3, 2.3, 11.4],
  [10.85, 4.3, 2.3, 15.4],
  [14.1, 6.8, 2.3, 10.4],
  [17.3, 8.8, 2.3, 6.4],
];
let brandIconUid = 0;

/**
 * Trusted-Types-safe PanSub brand icon SVG matching the extension toolbar icon
 * (rounded blue squircle + 5-bar audio waveform). Used across YouTube and all
 * non-YouTube video players for consistent, compact visual identity.
 */
export function createTranslateIconSvg(size = 24, opts: { badge?: boolean; className?: string } = {}): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  if (opts.className) svg.setAttribute("class", opts.className);

  const gradId = `pansub-brand-grad-${++brandIconUid}`;
  const defs = document.createElementNS(SVG_NS, "defs");
  const grad = document.createElementNS(SVG_NS, "linearGradient");
  grad.setAttribute("id", gradId);
  grad.setAttribute("x1", "0");
  grad.setAttribute("y1", "0");
  grad.setAttribute("x2", "24");
  grad.setAttribute("y2", "24");
  grad.setAttribute("gradientUnits", "userSpaceOnUse");
  const stop1 = document.createElementNS(SVG_NS, "stop");
  stop1.setAttribute("offset", "0%");
  stop1.setAttribute("stop-color", "#2563EB");
  const stop2 = document.createElementNS(SVG_NS, "stop");
  stop2.setAttribute("offset", "100%");
  stop2.setAttribute("stop-color", "#0284C7");
  grad.append(stop1, stop2);
  defs.appendChild(grad);
  svg.appendChild(defs);

  const bg = document.createElementNS(SVG_NS, "rect");
  bg.setAttribute("class", opts.badge ? "pansub-ytp-bg" : "pansub-brand-bg");
  bg.setAttribute("x", "1");
  bg.setAttribute("y", "1");
  bg.setAttribute("width", "22");
  bg.setAttribute("height", "22");
  bg.setAttribute("rx", "5.5");
  bg.setAttribute("fill", `url(#${gradId})`);
  bg.style.setProperty("--pansub-brand-grad", `url(#${gradId})`);
  svg.appendChild(bg);

  const g = document.createElementNS(SVG_NS, "g");
  g.setAttribute("class", "pansub-translate-glyph");
  g.setAttribute("fill", "currentColor");
  for (const [x, y, width, height] of BRAND_BARS) {
    const bar = document.createElementNS(SVG_NS, "rect");
    bar.setAttribute("x", String(x));
    bar.setAttribute("y", String(y));
    bar.setAttribute("width", String(width));
    bar.setAttribute("height", String(height));
    bar.setAttribute("rx", "0.85");
    g.appendChild(bar);
  }
  svg.appendChild(g);
  return svg;
}

/** Shared floating launcher button implementation used by X and Generic adapters. */
export function mountFloatingButton(
  host: ParentNode,
  existingBtn: HTMLButtonElement | null,
  onClick: () => void,
  state: { active: boolean; starting: boolean }
): HTMLButtonElement {
  let btn = existingBtn;
  if (!btn) {
    btn = document.createElement("button");
    btn.className = "pansub-float-btn";
    btn.type = "button";
    btn.appendChild(createTranslateIconSvg(22, { className: "pansub-float-icon" }));
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!e.isTrusted) return;
      onClick();
    });
  }
  if (btn.parentNode !== host) {
    host.appendChild(btn);
  }
  const label = state.starting
    ? "PreCue 双语字幕启动中…"
    : state.active
      ? "关闭 PreCue 双语字幕"
      : "开启 PreCue 双语字幕";
  if (btn.title === label && btn.disabled === state.starting) return btn;
  btn.title = label;
  btn.setAttribute("aria-label", label);
  btn.setAttribute("aria-pressed", String(state.active));
  btn.classList.toggle("pansub-float-starting", Boolean(state.starting));
  btn.disabled = state.starting;
  return btn;
}

export function defaultPageMediaTitle(): string {
  const h1 = document.querySelector("h1")?.textContent?.trim();
  if (h1 && h1.length >= 4 && h1.length <= 200) return h1;
  const og = document.querySelector('meta[property="og:title"]')?.getAttribute("content")?.trim();
  return og || document.title || "";
}
