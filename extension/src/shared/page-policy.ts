/**
 * Pure in-process PagePolicy module.
 * Single source of truth for:
 * 1. Unicode script classification (utterance, media content, and webpage language)
 * 2. Auto-start site allowlists, route eligibility, and media auto-start decisions
 * 3. KISS Translator / PanSub webpage rule parsing and matching
 * 4. Translation credential readiness across SW, Popup, and Options
 * 5. Canonical verification-frame / small-subframe exclusion rules
 */
import type { ConfigStore, TranslationPreset } from "./types.ts";

// --- 1. Shared Unicode script classification ---

export type WebpageLanguage = "chinese" | "foreign" | "unknown";
export type DetectedContentLanguage = "chinese" | "foreign" | "unknown";
export type WebpageTransStyle = "elegant" | "underline" | "highlight" | "blur" | "only";
export const WEBPAGE_TRANS_STYLES: readonly WebpageTransStyle[] = ["elegant", "underline", "highlight", "blur", "only"];

export interface PageTranslationState {
  active: boolean;
  translating: boolean;
  translatedCount: number;
  totalCount: number;
  language: WebpageLanguage;
  hint: string;
  error: string;
  style?: WebpageTransStyle;
}

export const CHINESE_PAGE_HINT = "当前页面为中文，无需翻译";

interface ScriptCounts {
  letters: number;
  han: number;
  latinWords: number;
  latinChars: number;
  kanaOrHangul: number;
  otherForeignLetters: number;
}

function countScriptChars(text: string, webpage = false): ScriptCounts {
  const letters = text.match(/\p{L}/gu)?.length || 0;
  const han = text.match(/\p{Script=Han}/gu)?.length || 0;
  const kanaOrHangul = webpage
    ? text.match(/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length || 0
    : text.match(/[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/gu)?.length || 0;
  const latinRuns = text.match(/[A-Za-z]+/g) || [];
  let latinChars = 0;
  for (const w of latinRuns) latinChars += w.length;
  const otherForeignLetters = Math.max(0, letters - han - latinChars - kanaOrHangul);
  return {
    letters,
    han,
    latinWords: latinRuns.length,
    latinChars,
    kanaOrHangul,
    otherForeignLetters,
  };
}

/**
 * Classifies whether a single subtitle/paragraph utterance is already Chinese
 * and should skip Chinese translation.
 */
export function isChineseUtterance(text: string, detected = "auto", source = "auto"): boolean {
  if (source !== "auto") return source === "zh";
  const hint = (detected || "auto").toLowerCase().split(/[-_]/)[0];
  if (!["auto", "unknown", "und", "zh", "chinese", "cmn"].includes(hint)) return false;
  const s = String(text || "").trim();
  if (!s) return true;
  const c = countScriptChars(s);
  if (c.kanaOrHangul > 0) return false;
  if (!c.han || c.otherForeignLetters > 0) return false;
  return (
    !c.latinWords ||
    (c.han >= 4 && c.latinWords <= 2 && c.latinChars <= 8) ||
    (c.han >= 6 && c.han >= c.latinWords * 2 && c.han * 2 >= c.latinChars)
  );
}

const SITE_SUFFIX_RE =
  /\s*[-–—|·]\s*(?:YouTube|Twitch|TED|Vimeo|Coursera|This American Life|NPR|Apple Podcasts|Substack|X|Twitter)\s*$/i;

export function isChineseLanguageCode(code?: string): boolean {
  return /^zh(?:$|[-_])/i.test(String(code || "").trim());
}

export function hasChineseCaptionTrack(tracks?: readonly { languageCode?: string; kind?: string }[]): boolean {
  if (!Array.isArray(tracks) || !tracks.length) return false;
  return tracks.some((t) => isChineseLanguageCode(t?.languageCode));
}

export interface ContentLanguageSignals {
  tracks?: readonly { languageCode?: string; kind?: string }[];
  title?: string;
  htmlLang?: string;
  sourceLanguage?: string;
}

/**
 * Classifies whether the currently playing video/podcast is Chinese or non-Chinese
 * using local page signals (caption track spoken language > title script > html lang).
 */
export function detectContentLanguage(signals: ContentLanguageSignals): DetectedContentLanguage {
  const srcLang = String(signals.sourceLanguage || "auto").toLowerCase();
  if (srcLang === "zh") return "chinese";
  if (srcLang && srcLang !== "auto") return "foreign";

  // 1. Caption track spoken language (strongest signal: immune to YouTube auto-translated titles)
  const tracks = Array.isArray(signals.tracks) ? signals.tracks : [];
  const asrTrack = tracks.find((t) => t?.kind === "asr" && t.languageCode);
  if (asrTrack?.languageCode) {
    return /^zh\b/i.test(asrTrack.languageCode) ? "chinese" : "foreign";
  }
  const uniqueLangs = [...new Set(tracks.map((t) => String(t?.languageCode || "").toLowerCase()).filter(Boolean))];
  if (uniqueLangs.length === 1) {
    return /^zh\b/i.test(uniqueLangs[0]) ? "chinese" : "foreign";
  }

  // 2. Clean title script heuristic
  const title = String(signals.title || "").replace(SITE_SUFFIX_RE, "").trim();
  if (title) {
    const c = countScriptChars(title);
    if (c.kanaOrHangul > 0) return "foreign";
    if (c.otherForeignLetters >= 3 && c.han < 2) return "foreign";
    if (c.han >= 2 && (c.latinChars === 0 || c.han / (c.han + c.latinChars) >= 0.22)) return "chinese";
    if (c.latinChars >= 4) return "foreign";
  }

  // 3. Fallback to document <html lang>
  const htmlLang = String(signals.htmlLang || "").trim().toLowerCase();
  if (htmlLang) {
    if (/^zh\b/.test(htmlLang)) return "chinese";
    if (/^[a-z]{2,3}\b/.test(htmlLang)) return "foreign";
  }

  return "unknown";
}

export interface WebpageLanguageSignals {
  blocks?: readonly string[];
  title?: string;
  htmlLang?: string;
}

/**
 * Classifies a webpage's primary language. Prefers visible prose over metadata;
 * caps each block so a single long foreign quote cannot dominate a Chinese thread.
 */
export function detectWebpageLanguage({
  blocks = [],
  title = "",
  htmlLang = "",
}: WebpageLanguageSignals): WebpageLanguage {
  const lang = htmlLang.trim().toLowerCase().split(/[-_]/)[0];
  const body = countScriptChars(
    blocks
      .slice(0, 48)
      .map((b) => b.slice(0, 240).replace(/https?:\/\/\S+/gi, ""))
      .join(" "), true
  );
  const heading = countScriptChars(title.slice(0, 240), true);
  if (body.kanaOrHangul || heading.kanaOrHangul || lang === "ja" || lang === "ko") return "foreign";
  if (body.han >= 8 && body.han / body.letters >= 0.26) return "chinese";
  if (body.letters >= 24 && body.han / body.letters < 0.15) return "foreign";
  if (body.han >= 4 && body.han / body.letters >= 0.5) return "chinese";
  if (heading.han >= 3 && heading.han / heading.letters >= 0.25) return "chinese";
  if (lang === "zh") return "chinese";
  if (body.letters >= 12 || heading.letters >= 5 || (/^[a-z]{2,3}$/.test(lang) && lang !== "und")) return "foreign";
  return "unknown";
}

// --- 2. Auto-start site allowlist & route eligibility ---

export const DEFAULT_AUTO_START_SITES: readonly string[] = [
  // Video & Streaming
  "youtube.com",
  "twitch.tv",
  "vimeo.com",
  "dailymotion.com",
  "nebula.tv",
  "netflix.com",
  "primevideo.com",
  "disneyplus.com",
  "max.com",
  "hulu.com",
  "tv.apple.com",
  "kick.com",
  "rumble.com",
  "nicovideo.jp",
  "abema.tv",
  "tver.jp",
  // MOOC & Developer Talks
  "ted.com",
  "coursera.org",
  "udemy.com",
  "edx.org",
  "khanacademy.org",
  "deeplearning.ai",
  "skillshare.com",
  "masterclass.com",
  "frontendmasters.com",
  "egghead.io",
  "developer.apple.com",
  "laracasts.com",
  "udacity.com",
  "ocw.mit.edu",
  // News & Documentary
  "bbc.co.uk",
  "bbc.com",
  "bloomberg.com",
  "cnn.com",
  "reuters.com",
  "theguardian.com",
  "nytimes.com",
  "wsj.com",
  "nhk.or.jp",
  "pbs.org",
  // Podcasts
  "thisamericanlife.org",
  "npr.org",
  "podcasts.apple.com",
  "substack.com",
  "overcast.fm",
  "pocketcasts.com",
  "pca.st",
  "transistor.fm",
  "simplecast.com",
  "podbean.com",
];

export function normalizeHostEntry(raw: string): string {
  let s = String(raw || "").trim().toLowerCase();
  if (!s) return "";
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(s)) {
    try {
      s = new URL(s).hostname.toLowerCase();
    } catch {
      return "";
    }
  } else {
    s = s.split(/[/?#]/)[0].split(":")[0];
  }
  s = s.replace(/^\*\./, "").replace(/^(?:www|m)\./, "").replace(/\.+$/, "");
  if (!s || !s.includes(".") || !/^[a-z0-9.-]+$/.test(s)) return "";
  return s;
}

export function normalizeSiteList(input: unknown): string[] {
  const items = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? input.split(/[\n,;]+/)
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const host = normalizeHostEntry(String(raw || ""));
    if (!host || seen.has(host)) continue;
    seen.add(host);
    out.push(host);
    if (out.length >= 200) break;
  }
  return out;
}

export function matchesAutoStartSite(hostname: string, sites: readonly string[]): boolean {
  const h = normalizeHostEntry(hostname);
  if (!h || !Array.isArray(sites) || !sites.length) return false;
  for (const raw of sites) {
    const entry = normalizeHostEntry(raw);
    if (!entry) continue;
    if (h === entry || h.endsWith("." + entry)) return true;
  }
  return false;
}

/** Avoid auto-starting on browse/feed/search pages where previews autoplay in feeds. */
export function isAutoStartEligibleRoute(hostname: string, pathname: string): boolean {
  const h = normalizeHostEntry(hostname);
  const p = String(pathname || "/").toLowerCase();
  if (h === "youtube.com" || h.endsWith(".youtube.com")) {
    return /^\/(?:watch|live\/|shorts\/|embed\/)/.test(p);
  }
  if (h === "twitch.tv" || h.endsWith(".twitch.tv")) {
    if (p === "/" || /^\/(?:directory|search|downloads|settings|subscriptions|inventory|wallet|drops)\b/.test(p)) {
      return false;
    }
    return true;
  }
  if (h === "x.com" || h === "twitter.com") {
    return /\/status\/\d+|\/i\/broadcasts\//.test(p);
  }
  return true;
}

export interface MediaAutoStartDecision {
  eligible: boolean;
  reason: "disabled" | "site_not_listed" | "route_excluded" | "has_chinese_subtitles" | "non_foreign" | "ok";
  language?: DetectedContentLanguage;
}

export function evaluateMediaAutoStart(params: {
  enabled: boolean;
  hostname: string;
  pathname: string;
  sites: readonly string[];
  signals?: ContentLanguageSignals;
}): MediaAutoStartDecision {
  if (!params.enabled) return { eligible: false, reason: "disabled" };
  if (!matchesAutoStartSite(params.hostname, params.sites)) return { eligible: false, reason: "site_not_listed" };
  if (!isAutoStartEligibleRoute(params.hostname, params.pathname)) return { eligible: false, reason: "route_excluded" };
  if (!params.signals) return { eligible: true, reason: "ok" };
  const h = normalizeHostEntry(params.hostname);
  if ((h === "youtube.com" || h.endsWith(".youtube.com")) && hasChineseCaptionTrack(params.signals.tracks)) {
    return { eligible: false, reason: "has_chinese_subtitles", language: "chinese" };
  }
  const language = detectContentLanguage(params.signals);
  if (language !== "foreign") return { eligible: false, reason: "non_foreign", language };
  return { eligible: true, reason: "ok", language };
}

// --- 3. KISS Translator / PanSub webpage rules ---

export interface PageTranslationRule {
  pattern: string;
  selector?: string;
  keepSelector?: string;
  excludeSelector?: string;
  transOpen?: boolean;
  transOnly?: boolean;
}

export interface ParsedRuleSubscription {
  autoStartSites: string[];
  pageRules: PageTranslationRule[];
}

export const BUILTIN_PAGE_RULES: readonly PageTranslationRule[] = [
  {
    pattern: "://news.ycombinator.com/",
    selector: ".titleline > a, .commtext, .toptext",
    excludeSelector: ".reply, .age, .hnuser",
  },
  {
    pattern: "://github.com/",
    selector:
      ".markdown-body p, .markdown-body li, .markdown-body h1, .markdown-body h2, .markdown-body h3, .markdown-body blockquote, .comment-body p, .comment-body li, .f4.my-3",
    keepSelector: "code, pre, kbd, .highlight",
  },
  {
    pattern: "://www.youtube.com/",
    selector:
      "#content-text, h1.ytd-watch-metadata yt-formatted-string, #description-inline-expander yt-attributed-string",
    excludeSelector:
      "#header-author, #author-text, ytd-video-owner-renderer, #channel-name, .published-time-text, #published-time-text, #toolbar",
  },
  {
    pattern: "://x.com/, ://twitter.com/",
    selector:
      '[data-testid="tweetText"], [data-testid="twitterArticleRichTextView"] p, [data-testid="twitterArticleRichTextView"] h1, [data-testid="twitterArticleRichTextView"] h2, [data-testid="twitterArticleRichTextView"] li',
  },
  {
    pattern: "://www.reddit.com/, ://old.reddit.com/",
    selector: 'h1, [slot="text-body"] p, [slot="comment"] p, .md p, .md li',
  },
  {
    pattern: "://arxiv.org/",
    selector: "h1.title, blockquote.abstract, .ltx_p, .ltx_title",
    keepSelector: "math, .ltx_Math",
  },
  {
    pattern: "://stackoverflow.com/, ://stackexchange.com/",
    selector: "h1 a, .s-prose p, .s-prose li, .s-prose blockquote, .comment-copy",
    keepSelector: "code, pre",
  },
  {
    pattern: "://en.wikipedia.org/",
    selector: "#firstHeading, #mw-content-text p, #mw-content-text li, #mw-content-text h2, #mw-content-text h3",
    keepSelector: "sup.reference, .mwe-math-element, code, pre",
  },
];

function cleanSelector(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined;
  const s = val.trim().slice(0, 500);
  return s || undefined;
}

function parseBoolFlag(val: unknown): boolean | undefined {
  if (typeof val === "boolean") return val;
  if (val === "true") return true;
  if (val === "false") return false;
  return undefined;
}

function parseRuleEntry(raw: unknown): PageTranslationRule | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const pattern = typeof r.pattern === "string" ? r.pattern.trim().slice(0, 400) : "";
  if (!pattern) return null;
  const rule: PageTranslationRule = { pattern };
  const selector = cleanSelector(r.selector);
  const keepSelector = cleanSelector(r.keepSelector);
  const excludeSelector = cleanSelector(r.excludeSelector);
  const transOpen = parseBoolFlag(r.transOpen);
  const transOnly = parseBoolFlag(r.transOnly);
  if (selector) rule.selector = selector;
  if (keepSelector) rule.keepSelector = keepSelector;
  if (excludeSelector) rule.excludeSelector = excludeSelector;
  if (transOpen !== undefined) rule.transOpen = transOpen;
  if (transOnly !== undefined) rule.transOnly = transOnly;
  return rule;
}

export function parseRuleSubscriptionPayload(raw: unknown): ParsedRuleSubscription {
  const autoStartSites: string[] = [];
  const pageRules: PageTranslationRule[] = [];

  if (Array.isArray(raw)) {
    const stringEntries = raw.filter((x) => typeof x === "string");
    if (stringEntries.length === raw.length && stringEntries.length > 0) {
      return { autoStartSites: normalizeSiteList(stringEntries), pageRules: [] };
    }
    for (const item of raw) {
      const rule = parseRuleEntry(item);
      if (rule) {
        pageRules.push(rule);
        if (pageRules.length >= 400) break;
      }
    }
    return { autoStartSites, pageRules };
  }

  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (obj.autoStartSites) {
      autoStartSites.push(...normalizeSiteList(obj.autoStartSites));
    }
    const rawRules = Array.isArray(obj.pageRules) ? obj.pageRules : Array.isArray(obj.rules) ? obj.rules : [];
    for (const item of rawRules) {
      const rule = parseRuleEntry(item);
      if (rule) {
        pageRules.push(rule);
        if (pageRules.length >= 400) break;
      }
    }
  }

  return { autoStartSites, pageRules };
}

function escapeRegex(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

function matchSinglePattern(url: string, rawPattern: string): boolean {
  const pat = rawPattern.trim();
  if (!pat) return false;
  if (pat === "*") return true;
  const lowerUrl = url.toLowerCase();
  const lowerPat = pat.toLowerCase();
  if (!lowerPat.includes("*")) {
    return lowerUrl.includes(lowerPat);
  }
  const regexStr = lowerPat.split("*").map(escapeRegex).join(".*");
  try {
    return new RegExp(regexStr).test(lowerUrl);
  } catch {
    return false;
  }
}

export function matchesKissPattern(url: string, pattern: string): boolean {
  if (!url || !pattern) return false;
  for (const part of pattern.split(/[\n,]+/)) {
    if (matchSinglePattern(url, part)) return true;
  }
  return false;
}

export function resolvePageRule(
  url: string,
  remoteRules: readonly PageTranslationRule[] = [],
  builtinRules: readonly PageTranslationRule[] = BUILTIN_PAGE_RULES
): PageTranslationRule | null {
  const combined = [...remoteRules, ...builtinRules];
  let wildcardMatch: PageTranslationRule | null = null;
  for (const rule of combined) {
    if (!matchesKissPattern(url, rule.pattern)) continue;
    if (rule.pattern.trim() === "*") {
      wildcardMatch ||= rule;
      continue;
    }
    return rule;
  }
  return wildcardMatch;
}

// --- 4. Canonical credential readiness ---

export function isKeylessPreset(preset?: string): boolean {
  return preset === "google" || preset === "microsoft" || preset === "local_kobold" || preset === "local_llama";
}

export type CredentialCheckMode = "webpage" | "media-auto-start" | "active-provider";

/**
 * Single credential-readiness truth shared across Service Worker, Popup, and Options.
 */
export function hasTranslationCredentials(
  store: Pick<ConfigStore, "runMode" | "translationPreset" | "providers">,
  mode: CredentialCheckMode = "webpage",
  override?: { translationPreset?: TranslationPreset; openaiApiKey?: string }
): boolean {
  const preset = override?.translationPreset || store.translationPreset || "openai";
  const openaiKey = String(override?.openaiApiKey ?? store.providers.openai?.apiKey ?? "").trim();
  const activeKey = String(
    preset === "openai" ? openaiKey : store.providers[preset]?.apiKey ?? ""
  ).trim();
  if (isKeylessPreset(preset)) return true;
  if (mode === "media-auto-start") {
    return store.runMode === "local" || Boolean(activeKey) || Boolean(openaiKey);
  }
  if (mode === "active-provider") {
    return Boolean(activeKey);
  }
  // webpage translation
  return Boolean(activeKey) || (preset === "openai" && Boolean(openaiKey));
}

export function evaluateWebpageTranslation(params: {
  url: string;
  store: Pick<ConfigStore, "runMode" | "translationPreset" | "providers">;
  remoteRules?: readonly PageTranslationRule[];
  pageSignals?: WebpageLanguageSignals;
  force?: boolean;
}): {
  allowed: boolean;
  hasCredentials: boolean;
  language: WebpageLanguage;
  rule: PageTranslationRule | null;
  engineKey: string;
  hint: string;
} {
  const preset = params.store.translationPreset || "openai";
  const active = params.store.providers[preset] || params.store.providers.openai;
  const hasCredentials = hasTranslationCredentials(params.store, "webpage");
  const rule = resolvePageRule(params.url, params.remoteRules || []);
  const language = params.pageSignals ? detectWebpageLanguage(params.pageSignals) : "unknown";
  const blockedChinese = language === "chinese" && !params.force;
  return {
    allowed: hasCredentials && !blockedChinese,
    hasCredentials,
    language,
    rule,
    engineKey: `${preset}:${active?.model || ""}`,
    hint: blockedChinese ? CHINESE_PAGE_HINT : "",
  };
}

// --- 5. Canonical verification-frame & small-subframe exclusion ---

/** Must match `content_scripts[*].exclude_matches` in extension/public/manifest.json. */
export const VERIFICATION_FRAME_EXCLUDE_MATCHES: readonly string[] = [
  "*://challenges.cloudflare.com/*",
  "*://*/cdn-cgi/challenge-platform/*",
  "*://*.hcaptcha.com/*",
  "*://www.google.com/recaptcha/*",
  "*://www.recaptcha.net/recaptcha/*",
];

export function isVerificationFrameLocation(hostname: string, pathname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === "challenges.cloudflare.com" ||
    pathname.startsWith("/cdn-cgi/challenge-platform/") ||
    (/^(?:www\.)?(?:google\.com|recaptcha\.net)$/.test(h) && pathname.startsWith("/recaptcha/")) ||
    /(^|\.)hcaptcha\.com$/.test(h)
  );
}

/** Guards programmatic injection, which bypasses manifest exclude_matches. */
export function isVerificationFrame(): boolean {
  return isVerificationFrameLocation(location.hostname, location.pathname);
}

export function isSmallSubframe(): boolean {
  return window !== window.top && (innerWidth < 220 || innerHeight < 100);
}
