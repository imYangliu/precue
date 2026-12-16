#!/usr/bin/env node
/**
 * Real YouTube & X End-to-End Automated Verification Runner for PreCue.
 *
 * Loads the real unpacked MV3 bundle (`extension/dist/`) in Playwright's
 * Google Chrome for Testing (full H.264/AAC/VP9/MSE codec support) using a
 * persistent profile (`.e2e-profile/`), or attaches to an existing Chrome via CDP.
 *
 * Usage:
 *   npm run e2e:live
 *   npm run e2e:live -- --only yt-native,yt-mse
 *   npm run e2e:live -- --only yt-dubbing --headed
 *   npm run e2e:live -- --only x-video --x-url "https://x.com/..."
 *   npm run e2e:login
 *   npm run e2e:live -- --cdp http://127.0.0.1:9222
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const REPO_DIR = resolve(__dirname, "..");
const EXT_DIR = resolve(REPO_DIR, "extension");
const DIST_DIR = resolve(EXT_DIR, "dist");
const PROFILE_DIR = resolve(REPO_DIR, ".e2e-profile");
const LOCAL_CONFIG_PATH = resolve(REPO_DIR, ".e2e-live.json");
const ENV_LOCAL_PATH = resolve(REPO_DIR, ".env.local");
const MODELS_JSON_PATH = resolve(REPO_DIR, "shared/models.json");

// Permanent public English video with manual English captions & clear speech (3Blue1Brown).
const DEFAULT_YT_URL = "https://www.youtube.com/watch?v=aircAruvnKk";
// Public X video post fallback (override via --x-url or .e2e-live.json).
const DEFAULT_X_URL = "";
// Fast, semantic HTML English tech blog for immersive webpage translation verification.
const DEFAULT_BLOG_URL = "https://blog.rust-lang.org/";
// Real public English podcast episode (MP3/direct-media) for generic audio verification.
const DEFAULT_MEDIA_URL = "https://www.thisamericanlife.org/903/the-big-blob-of-compute";

const ALL_SCENARIOS = ["yt-auto", "yt-native", "yt-mse", "yt-dubbing", "x-video", "web-translate", "podcast"];

function parseArgs(argv) {
  const opts = {
    only: null,
    ytUrl: "",
    ytMseUrl: "",
    xUrl: "",
    blogUrl: "",
    mediaUrl: "",
    provider: "",
    headed: false,
    login: false,
    cdp: "",
    skipBuild: false,
    timeoutSec: 75,
    keepOpen: false,
    unmute: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i] ?? "";
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--only") opts.only = next().split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--yt-url") opts.ytUrl = next();
    else if (a === "--yt-mse-url") opts.ytMseUrl = next();
    else if (a === "--x-url") opts.xUrl = next();
    else if (a === "--blog-url") opts.blogUrl = next();
    else if (a === "--media-url" || a === "--podcast-url") opts.mediaUrl = next();
    else if (a === "--provider") opts.provider = next().trim().toLowerCase();
    else if (a === "--headed") opts.headed = true;
    else if (a === "--headless") opts.headed = false;
    else if (a === "--login") {
      opts.login = true;
      opts.headed = true;
    }
    else if (a === "--cdp") opts.cdp = next();
    else if (a === "--skip-build") opts.skipBuild = true;
    else if (a === "--timeout") opts.timeoutSec = Math.max(15, Number(next()) || 75);
    else if (a === "--keep-open") opts.keepOpen = true;
    else if (a === "--unmute") opts.unmute = true;
  }
  return opts;
}

function printHelp() {
  console.log(`PreCue Real YouTube & X E2E Verification Runner

Usage:
  npm run e2e:live [options]
  npm run e2e:login

Options:
  --only <list>        Comma-separated scenarios: yt-auto, yt-native, yt-mse, yt-dubbing,
                       x-video, web-translate, podcast, all
                       (default: yt-auto,yt-mse,yt-dubbing, plus x-video when --x-url is configured)
  --yt-url <url>       YouTube video URL for native/dubbing tests (default: 3Blue1Brown video)
  --yt-mse-url <url>   YouTube video URL for MSE test (defaults to --yt-url)
  --x-url <url>        X / Twitter video post or broadcast URL
  --blog-url <url>     Any blog / docs / article URL for webpage bilingual translation
  --media-url <url>    Any podcast / generic video or audio site URL (alias: --podcast-url)
  --provider <name>    Translation preset: openai | chatecnu | google | microsoft
                       (auto-detected from .env.local, falls back to google keyless)
  --headed             Run browser visibly
  --login              Open visible browser with .e2e-profile to sign into YouTube/X once
  --cdp <url>          Attach to an existing Chrome debugging endpoint (e.g. http://127.0.0.1:9222)
  --timeout <sec>      Per-scenario timeout in seconds (default: 75)
  --skip-build         Skip running 'npm run build' first
  --unmute             Do not pass --mute-audio to Chromium
  --keep-open          Keep headed browser open after run for manual inspection

Local overrides (optional, gitignored):
  .e2e-live.json       {"ytUrl":"...","ytMseUrl":"...","xUrl":"...","provider":"openai"}
`);
}

function loadPlaywright() {
  const req = createRequire(resolve(REPO_DIR, "extension/package.json"));
  try {
    return req("playwright-core");
  } catch (err) {
    for (const dir of (process.env.PATH || "").split(delimiter)) {
      if (!dir) continue;
      const cli = join(dir, "playwright-cli");
      if (existsSync(cli)) {
        return createRequire(realpathSync(cli))("playwright-core");
      }
    }
    throw new Error(
      `playwright-core not found (${err.message}). Install playwright-core or ensure playwright-cli is in PATH.`
    );
  }
}

function loadEnvLocal() {
  const env = {};
  if (!existsSync(ENV_LOCAL_PATH)) return env;
  const raw = readFileSync(ENV_LOCAL_PATH, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    env[key] = val;
  }
  return env;
}

function loadLocalOverrides() {
  if (!existsSync(LOCAL_CONFIG_PATH)) return {};
  try {
    return JSON.parse(readFileSync(LOCAL_CONFIG_PATH, "utf8")) || {};
  } catch {
    return {};
  }
}

function redactSecrets(text) {
  return String(text || "")
    .replace(/sk-[\w-]{5,}/gi, "sk-***")
    .replace(/\b(Bearer|Basic)\s+[\w.+/=-]+/gi, "$1 ***");
}

function buildConfigStore(env, providerChoice, overrides = {}) {
  const sharedModels = JSON.parse(readFileSync(MODELS_JSON_PATH, "utf8"));
  const presets = sharedModels.presets;
  const defaults = sharedModels.defaults;

  const openaiKey = process.env.PANSUB_DEFAULT_OPENAI_KEY || env.PANSUB_DEFAULT_OPENAI_KEY || "";
  const ecnuKey = process.env.PANSUB_DEFAULT_ECNU_KEY || env.PANSUB_DEFAULT_ECNU_KEY || "";
  const ecnuBaseUrl =
    process.env.PANSUB_DEFAULT_ECNU_BASE_URL || env.PANSUB_DEFAULT_ECNU_BASE_URL || presets.chatecnu.baseUrl;

  let translationPreset = providerChoice;
  if (!translationPreset) {
    if (openaiKey) translationPreset = "openai";
    else if (ecnuKey) translationPreset = "chatecnu";
    else translationPreset = "google";
  }

  return {
    configVersion: 2,
    runMode: "cloud",
    subtitleSource: "auto",
    sourceLanguage: "en",
    openaiAsrModel: defaults.asrModel,
    realtimeDubbingEnabled: false,
    translationEnabled: true,
    speakerDiarization: false,
    autoStartEnabled: false, // Explicit click in E2E so we verify real user trigger button
    autoStartSites: [],
    ruleSubscriptionUrl: "",
    reasoningEffort: "none",
    fastTranslationModel: defaults.fastTranslationModel,
    translationPreset,
    glossaryPrompt: "",
    customSystemPrompt: "",
    silenceCommitMs: 950,
    maxSegmentSec: 7.5,
    mlxModel: defaults.mlxModel,
    backendUrl: defaults.backendUrl,
    lookaheadEnabled: true,
    lookaheadDelaySec: 5,
    lookaheadAlign: "start",
    pretranslateHorizonSec: 45,
    avOffsetMs: 0,
    videoDubbingEnabled: false,
    videoDubbingMode: "duck",
    videoDubbingVoice: defaults.ttsVoice,
    videoDubbingModel: defaults.ttsModel,
    videoDubbingOriginalVolume: 0.12,
    providers: {
      openai: { baseUrl: presets.openai.baseUrl, model: presets.openai.model, apiKey: openaiKey },
      google: { baseUrl: presets.google.baseUrl, model: presets.google.model, apiKey: "" },
      microsoft: { baseUrl: presets.microsoft.baseUrl, model: presets.microsoft.model, apiKey: "" },
      chatecnu: { baseUrl: ecnuBaseUrl, model: presets.chatecnu.model, apiKey: ecnuKey },
      local_kobold: { baseUrl: presets.local_kobold.baseUrl, model: presets.local_kobold.model, apiKey: "" },
      local_llama: { baseUrl: presets.local_llama.baseUrl, model: presets.local_llama.model, apiKey: "" },
      custom: { baseUrl: presets.custom.baseUrl, model: presets.custom.model, apiKey: "" },
    },
    ...overrides,
  };
}

function nowStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Record crashes even when navigation rejects first, or the scenario would
// otherwise exit early as "blocked". Polls of the extension panel can succeed
// after a renderer dies, so check the crash independently of page.evaluate.
export function watchScenarioPage(page, panel, pageErrors) {
  let crash;
  const record = target => {
    crash ??= new Error(`Renderer crashed (${target === page ? "scenario tab" : "extension panel"}) at ${target.url().split(/[?#]/)[0]}`);
    pageErrors.push(crash.message);
  };
  page.on("crash", record);
  panel.on("crash", record);
  return {
    waitForCondition: (fn, options) => poll(() => crash, fn, options),
    finish(result) {
      page.off("crash", record);
      panel.off("crash", record);
      if (crash) {
        result.status = "fail";
        result.error = crash.message;
      }
    },
  };
}

async function poll(getCrash, fn, { timeoutMs = 30000, intervalMs = 500, label = "condition" } = {}) {
  const start = Date.now();
  let lastVal;
  let lastErr;
  while (Date.now() - start < timeoutMs) {
    if (getCrash()) throw getCrash();
    try {
      lastVal = await fn();
      if (lastVal) return lastVal;
      lastErr = null;
    } catch (e) {
      lastErr = e;
    }
    await sleep(intervalMs);
  }
  const detail = lastErr ? ` (last error: ${lastErr.message})` : "";
  throw new Error(`Timeout after ${timeoutMs}ms waiting for ${label}${detail}`);
}

/**
 * Helper panel opened on `chrome-extension://<id>/options.html` so we can call
 * trusted internal extension RPCs (`GET_STATE`, `GET_DEBUG_LOGS`, `SET_VIDEO_DUBBING`,
 * `STOP_CAPTURE`, `CLEAR_TRACES`) and query tabs cleanly.
 */
class ExtensionControl {
  constructor(ctx, worker) {
    this.ctx = ctx;
    this.worker = worker;
    this.baseUrl = new URL("./", worker.url()).href;
    this.panel = null;
  }

  async init() {
    this.panel = await this.ctx.newPage();
    await this.panel.goto(new URL("options.html", this.baseUrl).href, { waitUntil: "domcontentloaded" });
  }

  async close() {
    if (this.panel && !this.panel.isClosed()) {
      await this.panel.close().catch(() => {});
    }
  }

  async backupStorage() {
    return this.panel.evaluate(() => chrome.storage.local.get(["configStore", "userConfig"]));
  }

  async restoreStorage(backup) {
    if (!backup) return;
    await this.panel.evaluate(async (b) => {
      if (b.configStore || b.userConfig) {
        await chrome.storage.local.set(b);
      }
    }, backup);
  }

  async setConfigStore(store) {
    await this.panel.evaluate(async (s) => {
      await chrome.storage.local.set({ configStore: s });
      await chrome.storage.local.remove("userConfig");
    }, store);
  }

  async clearTracesAndCache() {
    await this.panel.evaluate(async () => {
      await chrome.runtime.sendMessage({ type: "CLEAR_TRACES" }).catch(() => {});
      await chrome.runtime.sendMessage({ type: "CLEAR_TRANSLATION_CACHE", cacheKey: "" }).catch(() => {});
    });
  }

  async findTabIdByUrlPrefix(urlPrefix) {
    return this.panel.evaluate(async (prefix) => {
      const tabs = await chrome.tabs.query({});
      const match = tabs.find((t) => typeof t.url === "string" && t.url.startsWith(prefix));
      return match?.id ?? null;
    }, urlPrefix);
  }

  async rpc(message) {
    return this.panel.evaluate((m) => chrome.runtime.sendMessage(m), message);
  }

  async getState(tabId) {
    const res = await this.rpc({ type: "GET_STATE", tabId });
    return res?.state || null;
  }

  async getDebugLogs(tabId) {
    const res = await this.rpc({ type: "GET_DEBUG_LOGS", tabId });
    return Array.isArray(res?.logs) ? res.logs : [];
  }

  async getTraces() {
    const res = await this.rpc({ type: "GET_TRACES" });
    if (Array.isArray(res?.traces)) return res.traces;
    return this.panel.evaluate(async () => {
      const data = await chrome.storage.local.get("llmTraces");
      return Array.isArray(data.llmTraces) ? data.llmTraces : [];
    });
  }

  async getTranslationCache() {
    return this.panel.evaluate(async () => {
      const data = await chrome.storage.local.get("translationCacheV1");
      return data.translationCacheV1 || {};
    });
  }
}

async function detectPageBlock(page, site) {
  const info = await page.evaluate((s) => {
    const url = location.href;
    const title = document.title || "";
    const text = (document.body?.innerText || "").slice(0, 2500);
    if (s === "youtube") {
      if (/accounts\.google\.com|consent\.youtube\.com/i.test(url)) {
        return { blocked: true, reason: `Redirected to ${url}` };
      }
      if (/Sign in to confirm you.?re not a bot|登录以确认你不是机器人/i.test(text)) {
        return { blocked: true, reason: "YouTube requires sign-in / bot confirmation" };
      }
      if (/Video unavailable|无法播放此视频/i.test(text) && !document.querySelector("#movie_player video")) {
        return { blocked: true, reason: "YouTube video unavailable" };
      }
    } else if (s === "x") {
      if (/\/i\/flow\/login|\/login/i.test(url)) {
        return { blocked: true, reason: `Redirected to X login (${url})` };
      }
      if (/Something went wrong|出错了|Try again/i.test(text) && !document.querySelector("video")) {
        return { blocked: true, reason: "X returned an error / requires sign-in" };
      }
      if (/Sign in to X|登录 X|Log in to X/i.test(text) && !document.querySelector("video")) {
        return { blocked: true, reason: "X gated this page behind sign-in" };
      }
    }
    return { blocked: false, url, title };
  }, site);
  return info;
}

/**
 * Inspect the rendered PreCue subtitle overlay across both light DOM (YouTube)
 * and open Shadow DOM (X's `<pansub-player>`).
 */
async function readOverlaySnapshot(page) {
  return page.evaluate(() => {
    const shadowHost = document.querySelector("pansub-player");
    const root =
      shadowHost?.shadowRoot?.querySelector("#pansub-overlay-root") ||
      document.querySelector("#pansub-overlay-root");
    if (!root) return { mounted: false, visible: false };

    const box = root.querySelector(".pansub-box");
    const zhEls = [...root.querySelectorAll(".pansub-zh")];
    const srcEls = [...root.querySelectorAll(".pansub-src")];
    const zhTexts = zhEls.map((e) => (e.textContent || "").trim()).filter(Boolean);
    const srcTexts = srcEls.map((e) => (e.textContent || "").trim()).filter(Boolean);
    const statusLabel = (root.querySelector(".pansub-status-label")?.textContent || "").trim();
    const statusTitle = root.querySelector(".pansub-status-group")?.getAttribute("title") || "";
    const errorBanner = (root.querySelector(".pansub-error-banner:not(.pansub-hidden)")?.textContent || "").trim();

    const style = getComputedStyle(root);
    const boxRect = box ? box.getBoundingClientRect() : root.getBoundingClientRect();
    const visible =
      style.display !== "none" &&
      style.visibility !== "hidden" &&
      parseFloat(style.opacity || "1") > 0 &&
      boxRect.width > 0 &&
      boxRect.height > 0;

    const video =
      document.querySelector("#movie_player video, .html5-video-player video") ||
      document.querySelector('[data-testid="videoPlayer"] video, video');
    const videoRect = video ? video.getBoundingClientRect() : null;

    const hasChinese = zhTexts.some((t) => /[\u4e00-\u9fff]/.test(t) && !/^翻译中/.test(t));
    const translatingOnly = zhTexts.length > 0 && zhTexts.every((t) => /^翻译中/.test(t));

    return {
      mounted: true,
      visible,
      inShadowDom: Boolean(shadowHost?.shadowRoot?.contains(root)),
      statusLabel,
      statusTitle,
      errorBanner,
      zhTexts,
      srcTexts,
      hasChinese,
      translatingOnly,
      boxRect: { x: boxRect.x, y: boxRect.y, width: boxRect.width, height: boxRect.height },
      videoRect: videoRect
        ? { x: videoRect.x, y: videoRect.y, width: videoRect.width, height: videoRect.height }
        : null,
      videoState: video
        ? {
            currentTime: Number(video.currentTime.toFixed(2)),
            duration: Number.isFinite(video.duration) ? Number(video.duration.toFixed(2)) : null,
            paused: video.paused,
            muted: video.muted,
            volume: Number(video.volume.toFixed(3)),
            readyState: video.readyState,
          }
        : null,
    };
  });
}

function checkGeometry(snap, site) {
  const issues = [];
  if (!snap.boxRect || !snap.videoRect) return { ok: false, issues: ["missing boxRect or videoRect"] };
  const { boxRect: b, videoRect: v } = snap;
  if (b.width < 120 || b.height < 20) {
    issues.push(`overlay too small: ${Math.round(b.width)}x${Math.round(b.height)}`);
  }
  if (v.width > 0) {
    const ratio = b.width / v.width;
    if (site === "x" && ratio < 0.65) {
      issues.push(`X overlay shrunk relative to video (ratio=${ratio.toFixed(2)})`);
    }
    if (b.width > v.width + 24) {
      issues.push(`overlay wider than video (${Math.round(b.width)} > ${Math.round(v.width)})`);
    }
  }
  const margin = 40;
  if (b.x < v.x - margin || b.x + b.width > v.x + v.width + margin) {
    issues.push(`overlay horizontally outside video bounds`);
  }
  if (b.y < v.y - margin || b.y + b.height > v.y + v.height + margin) {
    issues.push(`overlay vertically outside video bounds`);
  }
  return { ok: issues.length === 0, issues };
}

async function ensureVideoPlaying(page, site, timeoutMs = 45000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const block = await detectPageBlock(page, site);
    if (block.blocked) return { ok: false, blocked: true, reason: block.reason };

    const st = await page.evaluate(async (s) => {
      const adShowing =
        s === "youtube" && Boolean(document.querySelector("#movie_player.ad-showing, .html5-video-player.ad-showing"));
      if (adShowing) {
        return { adShowing: true };
      }
      const v =
        s === "youtube"
          ? document.querySelector("#movie_player video, .html5-video-player video")
          : document.querySelector('[data-testid="videoPlayer"] video, video');
      if (!v) return { found: false };
      if (v.muted) v.muted = false;
      if (v.volume < 0.8) v.volume = 1;
      if (v.paused) {
        try {
          await v.play();
        } catch {}
      }
      return {
        found: true,
        adShowing: false,
        paused: v.paused,
        readyState: v.readyState,
        currentTime: v.currentTime,
        duration: v.duration,
        videoWidth: v.videoWidth,
        videoHeight: v.videoHeight,
      };
    }, site);

    if (st.adShowing) {
      // Dismiss YouTube skippable ads with a real trusted click (synthetic clicks are ignored by YT).
      const skipBtn = page
        .locator(".ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern")
        .first();
      if (await skipBtn.isVisible().catch(() => false)) {
        await skipBtn.click({ force: true }).catch(() => {});
      }
      await sleep(700);
      continue;
    }

    if (st.found && !st.adShowing && !st.paused && st.readyState >= 2 && st.currentTime > 0.2) {
      return { ok: true, state: st };
    }
    // If autoplay was blocked or video still paused, click the player once to initiate playback.
    if (st.found && !st.adShowing && st.paused) {
      const sel = site === "youtube" ? "#movie_player video" : '[data-testid="videoPlayer"] video, video';
      await page.locator(sel).first().click({ force: true }).catch(() => {});
    }
    await sleep(600);
  }
  return { ok: false, blocked: false, reason: "Video did not start playing within timeout" };
}

async function runYouTubeScenario({
  name,
  url,
  expectedSource,
  configOverrides,
  verifySeek = false,
  verifyDubbing = false,
  ctx,
  ext,
  env,
  opts,
  runDir,
}) {
  const startedAt = Date.now();
  const pageErrors = [];
  const consoleErrors = [];
  const result = {
    scenario: name,
    site: "youtube",
    url,
    expectedSource,
    status: "fail",
    durationMs: 0,
    metrics: {},
    assertions: [],
    error: null,
  };

  const store = buildConfigStore(env, opts.provider, configOverrides);
  if (expectedSource === "mse" && !store.providers.openai.apiKey) {
    result.status = "skipped";
    result.error = "Missing PANSUB_DEFAULT_OPENAI_KEY in .env.local (required for cloud MSE ASR)";
    return result;
  }
  if (verifyDubbing && !store.providers.openai.apiKey) {
    result.status = "skipped";
    result.error = "Missing PANSUB_DEFAULT_OPENAI_KEY in .env.local (required for OpenAI TTS dubbing)";
    return result;
  }

  await ext.setConfigStore(store);
  await ext.clearTracesAndCache();

  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const { waitForCondition, finish } = watchScenarioPage(page, ext.panel, pageErrors);
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  let tabId = null;
  try {
    let navRes;
    try {
      navRes = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    } catch (navErr) {
      if (/ERR_HTTP_RESPONSE_CODE_FAILURE|ERR_BLOCKED/i.test(navErr.message)) {
        result.status = "blocked";
        result.error =
          `YouTube rejected unauthenticated/headless request (${navErr.message.split("\n")[0]}) — ` +
          `run 'npm run e2e:login' once and re-run with '--headed' or '--cdp http://127.0.0.1:9222'`;
        return result;
      }
      throw navErr;
    }
    if (navRes && navRes.status() >= 400) {
      result.status = "blocked";
      result.error =
        `YouTube returned HTTP ${navRes.status()} — run 'npm run e2e:login' once and re-run with '--headed' or '--cdp http://127.0.0.1:9222'`;
      return result;
    }
    await page.bringToFront();

    const playRes = await ensureVideoPlaying(page, "youtube", 45000);
    if (!playRes.ok) {
      await page.screenshot({ path: join(runDir, `${name}.png`) }).catch(() => {});
      result.status = playRes.blocked ? "blocked" : "fail";
      result.error = playRes.reason;
      return result;
    }

    // For YouTube native captions, hover player and toggle CC so YouTube's player fetches
    // `/api/timedtext` with its own PoToken (`pot=`), letting yt-bridge intercept the real payload.
    if (expectedSource === "native") {
      await page.locator("#movie_player").hover({ force: true }).catch(() => {});
      const ccBtn = page.locator("#movie_player .ytp-subtitles-button").first();
      if (await ccBtn.count()) {
        const pressed = await ccBtn.getAttribute("aria-pressed").catch(() => null);
        const timedtextPromise = page
          .waitForResponse((r) => r.url().includes("/api/timedtext") && r.status() === 200, { timeout: 6000 })
          .catch(() => null);
        if (pressed === "true") {
          // Toggle off then on to force a fresh timedtext request after yt-bridge attached.
          await ccBtn.click({ force: true }).catch(() => {});
          await sleep(300);
        }
        await ccBtn.click({ force: true }).catch(() => {});
        const ttRes = await timedtextPromise;
        let ttInfo = "";
        let ttEmpty = false;
        if (ttRes) {
          const ct = ttRes.headers()["content-type"] || "";
          const bodyText = await ttRes.text().catch(() => "");
          const bodyPreview = bodyText.slice(0, 140).replace(/\s+/g, " ");
          const u = new URL(ttRes.url());
          ttEmpty = bodyText.trim().length === 0;
          ttInfo = `lang=${u.searchParams.get("lang")} fmt=${u.searchParams.get("fmt")} ct=${ct} len=${bodyText.length} preview=${bodyPreview}`;
          result.metrics.timedtext = ttInfo;
          result.metrics.timedtextEmpty = ttEmpty;
        }
        await sleep(800);
        result.assertions.push(
          ttRes ? `enabled YouTube CC (timedtext 200: ${ttInfo.slice(0, 80)})` : `toggled YouTube CC (was ${pressed})`
        );
      } else {
        result.assertions.push("YouTube CC button not found");
      }
    }

    // For MSE, give the player ~2.5s of playback to buffer initial audio fragments into yt-bridge.
    if (expectedSource === "mse") {
      await sleep(2500);
    }

    // Locate and click real PreCue player button next to CC.
    const ytpBtn = page.locator(".pansub-ytp-btn");
    await ytpBtn.waitFor({ state: "attached", timeout: 15000 });
    // Hover player to ensure controls are visible and clickable.
    await page.locator("#movie_player").hover({ force: true }).catch(() => {});
    const triggerAt = Date.now();
    await ytpBtn.click({ force: true });
    result.assertions.push("clicked .pansub-ytp-btn (trusted)");

    tabId = await waitForCondition(() => ext.findTabIdByUrlPrefix("https://www.youtube.com/watch"), {
      timeoutMs: 8000,
      label: "YouTube tabId",
    });

    // Wait for capturing + expected source (fail fast if PreCue overlay shows an error banner).
    const activeOutcome = await waitForCondition(
      async () => {
        const s = await ext.getState(tabId);
        if (s?.capturing && s?.source) return { state: s };
        const snap = await readOverlaySnapshot(page).catch(() => null);
        if (snap?.errorBanner) return { fatalError: snap.errorBanner };
        return null;
      },
      { timeoutMs: 25000, intervalMs: 400, label: `capturing state (${expectedSource})` }
    );
    if (activeOutcome.fatalError) {
      if (expectedSource === "native" && result.metrics.timedtextEmpty) {
        await page.screenshot({ path: join(runDir, `${name}.png`) }).catch(() => {});
        result.status = "blocked";
        result.error =
          "YouTube returned 0-byte /api/timedtext (anonymous headless PoToken gate). " +
          "Run 'npm run e2e:login' once or pass '--cdp http://127.0.0.1:9222' to test native captions with a signed-in Chrome session.";
        return result;
      }
      throw new Error(`PreCue overlay error: ${activeOutcome.fatalError}`);
    }
    const activeState = activeOutcome.state;
    result.metrics.source = activeState.source;
    result.metrics.videoId = activeState.videoId || "";
    result.metrics.probeMs = Date.now() - triggerAt;
    if (expectedSource && activeState.source !== expectedSource) {
      throw new Error(`Expected source="${expectedSource}", got "${activeState.source}"`);
    }
    result.assertions.push(`source=${activeState.source}`);

    // Wait for real translated Chinese subtitle rendered in #pansub-overlay-root.
    const subSnap = await waitForCondition(
      async () => {
        const snap = await readOverlaySnapshot(page);
        if (snap.visible && snap.hasChinese) return snap;
        return null;
      },
      { timeoutMs: opts.timeoutSec * 1000, intervalMs: 500, label: "bilingual Chinese subtitle in DOM" }
    );
    result.metrics.firstSubtitleMs = Date.now() - triggerAt;
    result.metrics.sampleZh = subSnap.zhTexts.join(" | ");
    result.metrics.sampleSrc = subSnap.srcTexts.join(" | ");
    result.assertions.push("rendered bilingual Chinese subtitle");

    const geo = checkGeometry(subSnap, "youtube");
    result.metrics.geometry = { box: subSnap.boxRect, video: subSnap.videoRect, ok: geo.ok, issues: geo.issues };
    if (!geo.ok) throw new Error(`Overlay geometry invalid: ${geo.issues.join("; ")}`);
    result.assertions.push("overlay geometry valid");

    // Capture proof screenshot right while subtitle is visible!
    await page.screenshot({ path: join(runDir, `${name}.png`) });

    // Verify traces recorded by background worker.
    const traces = await ext.getTraces();
    const asrOk = traces.filter((t) => t.kind === "asr_chunk" && t.status === "ok");
    const batchOk = traces.filter((t) => t.kind === "resegment_batch" && t.status === "ok");
    const traceErrors = traces.filter((t) => t.status === "error");
    result.metrics.traces = {
      total: traces.length,
      asrOk: asrOk.length,
      batchOk: batchOk.length,
      errors: traceErrors.length,
    };

    if (expectedSource === "mse") {
      if (asrOk.length < 1) throw new Error("MSE scenario expected at least 1 asr_chunk:ok trace");
      const firstAsr = asrOk[0];
      result.metrics.asrDurationMs = firstAsr.durationMs;
      result.metrics.asrAudioSec = firstAsr.meta?.audioSec;
      result.metrics.asrPcmBytes = firstAsr.meta?.pcmBytes;
      if (!(Number(firstAsr.meta?.pcmBytes) > 0)) {
        throw new Error(`Invalid MSE pcmBytes: ${firstAsr.meta?.pcmBytes}`);
      }
      result.assertions.push(`asr_chunk:ok (${firstAsr.meta?.audioSec}s, ${firstAsr.durationMs}ms)`);
    }

    if (batchOk.length < 1) {
      throw new Error(`Expected at least 1 resegment_batch:ok trace, got ${batchOk.length}`);
    }
    result.metrics.translateDurationMs = batchOk[0].durationMs;
    result.assertions.push(`resegment_batch:ok (${batchOk[0].durationMs}ms)`);

    // Optional: verify Seek + Cache hit + Pause.
    if (verifySeek) {
      const targetTime = Math.max(2, (subSnap.videoState?.currentTime || 12) - 4);
      await page.evaluate((t) => {
        const v = document.querySelector("#movie_player video");
        if (v) v.currentTime = t;
      }, targetTime);
      await sleep(1200);
      const afterSeek = await readOverlaySnapshot(page);
      if (!afterSeek.visible) throw new Error("Overlay disappeared unexpectedly after seek");
      const cache = await ext.getTranslationCache();
      const cacheKeys = Object.keys(cache);
      result.metrics.cacheEntries = cacheKeys.length;
      if (cacheKeys.length < 1) throw new Error("Expected translationCacheV1 to persist translated cues");
      result.assertions.push(`seek + cache persisted (${cacheKeys.length} entries)`);
    }

    // Optional: verify Video Dubbing (TTS synthesis + original video ducking + restore).
    if (verifyDubbing) {
      await ext.rpc({ type: "SET_VIDEO_DUBBING", tabId, enabled: true, mode: "duck" });
      const ttsTrace = await waitForCondition(
        async () => {
          const ts = await ext.getTraces();
          return ts.find((t) => t.kind === "tts_dub" && t.status === "ok") || null;
        },
        { timeoutMs: 30000, intervalMs: 500, label: "tts_dub:ok trace" }
      );
      result.metrics.ttsDurationMs = ttsTrace.durationMs;
      result.metrics.ttsBytes = ttsTrace.meta?.bytes;
      if (!(Number(ttsTrace.meta?.bytes) > 1000)) {
        throw new Error(`TTS audio too small: ${ttsTrace.meta?.bytes} bytes`);
      }
      result.assertions.push(`tts_dub:ok (${ttsTrace.meta?.bytes} bytes, ${ttsTrace.durationMs}ms)`);

      // Check ducking happened while playing.
      const duckedVol = await waitForCondition(
        async () => {
          const vol = await page.evaluate(() => {
            const v = document.querySelector("#movie_player video");
            return v ? v.volume : 1;
          });
          return vol <= 0.3 ? vol : null;
        },
        { timeoutMs: 12000, intervalMs: 300, label: "original video volume ducked <= 0.3" }
      ).catch(() => null);
      result.metrics.duckedVolume = duckedVol;
      if (duckedVol !== null) {
        result.assertions.push(`video volume ducked to ${duckedVol.toFixed(2)}`);
      }

      // Disable dubbing and confirm original volume restores!
      await ext.rpc({ type: "SET_VIDEO_DUBBING", tabId, enabled: false });
      const restoredVol = await waitForCondition(
        async () => {
          const vol = await page.evaluate(() => {
            const v = document.querySelector("#movie_player video");
            return v ? v.volume : 0;
          });
          return vol >= 0.8 ? vol : null;
        },
        { timeoutMs: 6000, intervalMs: 250, label: "original video volume restored >= 0.8" }
      );
      result.metrics.restoredVolume = restoredVol;
      result.assertions.push(`video volume restored to ${restoredVol.toFixed(2)}`);
      await page.screenshot({ path: join(runDir, `${name}-dubbing.png`) }).catch(() => {});
    }

    // Stop cleanly and confirm overlay hides.
    await ext.rpc({ type: "STOP_CAPTURE", tabId });
    await waitForCondition(
      async () => {
        const s = await ext.getState(tabId);
        return s && s.capturing === false;
      },
      { timeoutMs: 6000, intervalMs: 250, label: "capturing === false after stop" }
    );
    result.assertions.push("stopped cleanly");

    // Check extension debug logs for unexpected error entries.
    const logs = await ext.getDebugLogs(tabId);
    const errLogs = logs.filter((l) => l.level === "error");
    result.metrics.debugLogCount = logs.length;
    result.metrics.errorLogCount = errLogs.length;
    result.metrics.pageErrorCount = pageErrors.length;

    writeFileSync(
      join(runDir, `${name}-logs.json`),
      redactSecrets(JSON.stringify({ logs, traces, pageErrors, consoleErrors }, null, 2))
    );

    if (pageErrors.length > 0) {
      throw new Error(`Uncaught pageerror(s): ${pageErrors.join(" | ")}`);
    }
    if (traceErrors.length > 0) {
      throw new Error(`Trace error(s): ${traceErrors.map((e) => `${e.kind}:${e.error}`).join(" | ")}`);
    }

    result.status = "pass";
    return result;
  } catch (err) {
    result.status = result.status === "blocked" ? "blocked" : "fail";
    result.error = err.message;
    await page.screenshot({ path: join(runDir, `${name}-fail.png`) }).catch(() => {});
    const logs = tabId != null ? await ext.getDebugLogs(tabId).catch(() => []) : [];
    const traces = await ext.getTraces().catch(() => []);
    writeFileSync(
      join(runDir, `${name}-logs.json`),
      redactSecrets(JSON.stringify({ error: err.message, logs, traces, pageErrors, consoleErrors }, null, 2))
    );
    return result;
  } finally {
    result.durationMs = Date.now() - startedAt;
    if (tabId != null) await ext.rpc({ type: "STOP_CAPTURE", tabId }).catch(() => {});
    if (!opts.keepOpen) await page.close().catch(() => {});
    finish(result);
  }
}

async function runXScenario({ name, url, ctx, ext, env, opts, runDir }) {
  const startedAt = Date.now();
  const pageErrors = [];
  const consoleErrors = [];
  const result = {
    scenario: name,
    site: "x",
    url,
    status: "fail",
    durationMs: 0,
    metrics: {},
    assertions: [],
    error: null,
  };

  if (!url) {
    result.status = "skipped";
    result.error = "No X URL configured. Pass --x-url <url> or set xUrl in .e2e-live.json";
    return result;
  }

  const store = buildConfigStore(env, opts.provider, {
    subtitleSource: "auto",
    sourceLanguage: "auto",
  });
  await ext.setConfigStore(store);
  await ext.clearTracesAndCache();

  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const { waitForCondition, finish } = watchScenarioPage(page, ext.panel, pageErrors);
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  let tabId = null;
  try {
    let navRes;
    try {
      navRes = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    } catch (navErr) {
      if (/ERR_HTTP_RESPONSE_CODE_FAILURE|ERR_BLOCKED/i.test(navErr.message)) {
        result.status = "blocked";
        result.error =
          `X rejected unauthenticated/headless request (${navErr.message.split("\n")[0]}) — ` +
          `run 'npm run e2e:login' once and re-run with '--headed' or '--cdp http://127.0.0.1:9222'`;
        return result;
      }
      throw navErr;
    }
    if (navRes && navRes.status() >= 400) {
      result.status = "blocked";
      result.error =
        `X returned HTTP ${navRes.status()} — run 'npm run e2e:login' once and re-run with '--headed' or '--cdp http://127.0.0.1:9222'`;
      return result;
    }
    await page.bringToFront();

    const playRes = await ensureVideoPlaying(page, "x", 25000);
    if (!playRes.ok) {
      await page.screenshot({ path: join(runDir, `${name}.png`) }).catch(() => {});
      result.status = playRes.blocked ? "blocked" : "fail";
      result.error = playRes.blocked
        ? `${playRes.reason} — run 'npm run e2e:login' once to sign into X in .e2e-profile`
        : playRes.reason;
      return result;
    }

    // Give X MSE/HLS buffers a moment to initialize.
    await sleep(2000);

    const floatBtn = page.locator(".pansub-float-btn").first();
    await floatBtn.waitFor({ state: "attached", timeout: 15000 });
    const triggerAt = Date.now();
    await floatBtn.click({ force: true });
    result.assertions.push("clicked .pansub-float-btn (trusted)");

    tabId = await waitForCondition(
      async () =>
        (await ext.findTabIdByUrlPrefix("https://x.com/")) ??
        (await ext.findTabIdByUrlPrefix("https://twitter.com/")),
      { timeoutMs: 8000, label: "X tabId" }
    );

    // Wait for extension to pick a page source (native/mse/direct) OR explain that tabCapture is required.
    const stateOrNotice = await waitForCondition(
      async () => {
        const s = await ext.getState(tabId);
        if (s?.capturing && s?.source) return { kind: "capturing", state: s };
        const logs = await ext.getDebugLogs(tabId);
        const needCapture = logs.find((l) => /标签页捕获|tabCapture|弹窗授权/.test(l.msg || ""));
        if (needCapture) return { kind: "needs_capture", msg: needCapture.msg };
        return null;
      },
      { timeoutMs: 20000, intervalMs: 500, label: "X session start" }
    );

    if (stateOrNotice.kind === "needs_capture") {
      await page.screenshot({ path: join(runDir, `${name}.png`) });
      result.status = "blocked";
      result.error = `X video has no accessible subtitle/MSE/direct stream; requires popup tabCapture authorization (${stateOrNotice.msg})`;
      return result;
    }

    result.metrics.source = stateOrNotice.state.source;
    result.metrics.probeMs = Date.now() - triggerAt;
    result.assertions.push(`source=${stateOrNotice.state.source}`);

    const subSnap = await waitForCondition(
      async () => {
        const snap = await readOverlaySnapshot(page);
        if (snap.visible && snap.hasChinese) return snap;
        return null;
      },
      { timeoutMs: opts.timeoutSec * 1000, intervalMs: 500, label: "bilingual Chinese subtitle in X Shadow DOM" }
    );
    result.metrics.firstSubtitleMs = Date.now() - triggerAt;
    result.metrics.inShadowDom = subSnap.inShadowDom;
    result.metrics.sampleZh = subSnap.zhTexts.join(" | ");
    result.metrics.sampleSrc = subSnap.srcTexts.join(" | ");
    if (!subSnap.inShadowDom) {
      throw new Error("Expected X overlay to be isolated inside <pansub-player> Shadow DOM");
    }
    result.assertions.push("isolated inside <pansub-player> Shadow DOM");

    const geo = checkGeometry(subSnap, "x");
    result.metrics.geometry = { box: subSnap.boxRect, video: subSnap.videoRect, ok: geo.ok, issues: geo.issues };
    if (!geo.ok) throw new Error(`X overlay geometry invalid: ${geo.issues.join("; ")}`);
    result.assertions.push("X overlay geometry valid");

    await page.screenshot({ path: join(runDir, `${name}.png`) });

    const traces = await ext.getTraces();
    const traceErrors = traces.filter((t) => t.status === "error");
    result.metrics.traces = { total: traces.length, errors: traceErrors.length };

    await ext.rpc({ type: "STOP_CAPTURE", tabId });
    const logs = await ext.getDebugLogs(tabId);
    writeFileSync(
      join(runDir, `${name}-logs.json`),
      redactSecrets(JSON.stringify({ logs, traces, pageErrors, consoleErrors }, null, 2))
    );

    if (pageErrors.length > 0) throw new Error(`Uncaught pageerror(s): ${pageErrors.join(" | ")}`);
    if (traceErrors.length > 0) {
      throw new Error(`Trace error(s): ${traceErrors.map((e) => `${e.kind}:${e.error}`).join(" | ")}`);
    }

    result.status = "pass";
    return result;
  } catch (err) {
    result.status = result.status === "blocked" ? "blocked" : "fail";
    result.error = err.message;
    await page.screenshot({ path: join(runDir, `${name}-fail.png`) }).catch(() => {});
    const logs = tabId != null ? await ext.getDebugLogs(tabId).catch(() => []) : [];
    const traces = await ext.getTraces().catch(() => []);
    writeFileSync(
      join(runDir, `${name}-logs.json`),
      redactSecrets(JSON.stringify({ error: err.message, logs, traces, pageErrors, consoleErrors }, null, 2))
    );
    return result;
  } finally {
    result.durationMs = Date.now() - startedAt;
    if (tabId != null) await ext.rpc({ type: "STOP_CAPTURE", tabId }).catch(() => {});
    if (!opts.keepOpen) await page.close().catch(() => {});
    finish(result);
  }
}

async function runWebTranslateScenario({ name, url, ctx, ext, env, opts, runDir }) {
  const startedAt = Date.now();
  const pageErrors = [];
  const consoleErrors = [];
  const result = {
    scenario: name,
    site: "web",
    url,
    status: "fail",
    durationMs: 0,
    metrics: {},
    assertions: [],
    error: null,
  };

  const store = buildConfigStore(env, opts.provider, {
    translationEnabled: true,
    autoStartEnabled: false,
  });
  await ext.setConfigStore(store);
  await ext.clearTracesAndCache();

  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const { waitForCondition, finish } = watchScenarioPage(page, ext.panel, pageErrors);
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  let tabId = null;
  try {
    let navRes;
    try {
      navRes = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    } catch (navErr) {
      if (/ERR_HTTP_RESPONSE_CODE_FAILURE|ERR_BLOCKED/i.test(navErr.message)) {
        result.status = "blocked";
        result.error = `Site rejected request (${navErr.message.split("\n")[0]})`;
        return result;
      }
      throw navErr;
    }
    if (navRes && navRes.status() >= 400) {
      result.status = "blocked";
      result.error = `Site returned HTTP ${navRes.status()}`;
      return result;
    }
    await page.bringToFront();
    await sleep(600);

    const urlOriginPath = new URL(url).origin + new URL(url).pathname;
    tabId = await waitForCondition(() => ext.findTabIdByUrlPrefix(urlOriginPath), {
      timeoutMs: 8000,
      label: "blog/web tabId",
    });

    const triggerAt = Date.now();
    // Trigger webpage bilingual translation via the exact same RPC as the popup button.
    const toggleOn = await ext.rpc({ type: "TOGGLE_PAGE_TRANSLATE", tabId });
    const isActive = Boolean(toggleOn?.active ?? toggleOn?.state?.active);
    if (!isActive) {
      throw new Error(`TOGGLE_PAGE_TRANSLATE did not activate: ${JSON.stringify(toggleOn)}`);
    }
    result.assertions.push("activated TOGGLE_PAGE_TRANSLATE");

    // Wait for floating dock + real Chinese `<pansub-web-trans>` blocks in the article DOM.
    const domSnap = await waitForCondition(
      async () => {
        const snap = await page.evaluate(() => {
          const dock = document.querySelector("#pansub-web-dock");
          const nodes = [...document.querySelectorAll("pansub-web-trans")];
          const texts = nodes.map((n) => (n.textContent || "").trim()).filter(Boolean);
          const zhTexts = texts.filter((t) => /[\u4e00-\u9fff]/.test(t) && !/^翻译中/.test(t));
          const firstNode = nodes.find((n) => /[\u4e00-\u9fff]/.test(n.textContent || ""));
          const firstSrc = (firstNode?.previousSibling?.textContent || firstNode?.parentElement?.childNodes?.[0]?.textContent || "")
            .trim()
            .slice(0, 120);
          return {
            hasDock: Boolean(dock),
            totalNodes: nodes.length,
            zhCount: zhTexts.length,
            sampleZh: zhTexts[0] || "",
            sampleSrc: firstSrc,
            style: document.documentElement.getAttribute("data-pansub-web-style") || "",
          };
        });
        if (snap.hasDock && snap.zhCount >= 2) return snap;
        return null;
      },
      { timeoutMs: opts.timeoutSec * 1000, intervalMs: 500, label: "bilingual <pansub-web-trans> nodes" }
    );

    result.metrics.firstSubtitleMs = Date.now() - triggerAt;
    result.metrics.translatedNodes = domSnap.zhCount;
    result.metrics.totalNodes = domSnap.totalNodes;
    result.metrics.style = domSnap.style;
    result.metrics.sampleZh = domSnap.sampleZh;
    result.metrics.sampleSrc = domSnap.sampleSrc;
    result.assertions.push(`rendered ${domSnap.zhCount} bilingual blocks (dock visible, style=${domSnap.style})`);

    await page.screenshot({ path: join(runDir, `${name}.png`) });

    // Verify trace recorded (if using an LLM provider; keyless google/microsoft also records web_translate).
    const traces = await ext.getTraces();
    const webOk = traces.filter((t) => t.kind === "web_translate" && t.status === "ok");
    const traceErrors = traces.filter((t) => t.status === "error");
    result.metrics.traces = { total: traces.length, webOk: webOk.length, errors: traceErrors.length };
    if (webOk.length >= 1) {
      result.assertions.push(`web_translate:ok (${webOk.length} batches, ${webOk[0].durationMs}ms)`);
    }

    // Toggle OFF and verify clean restoration (zero leftover `<pansub-web-trans>` nodes).
    await ext.rpc({ type: "TOGGLE_PAGE_TRANSLATE", tabId });
    await waitForCondition(
      () => page.evaluate(() => document.querySelectorAll("pansub-web-trans").length === 0),
      { timeoutMs: 5000, intervalMs: 200, label: "clean DOM restore on toggle off" }
    );
    result.assertions.push("toggled off & restored DOM cleanly");

    // Toggle ON a second time to verify instant 0-API-call memory cache re-render!
    const cacheStart = Date.now();
    await ext.rpc({ type: "TOGGLE_PAGE_TRANSLATE", tabId });
    await waitForCondition(
      () => page.evaluate(() => document.querySelectorAll("pansub-web-trans").length >= 2),
      { timeoutMs: 3000, intervalMs: 150, label: "instant cached re-render" }
    );
    result.metrics.cachedRestoreMs = Date.now() - cacheStart;
    result.assertions.push(`instant cache restore (${result.metrics.cachedRestoreMs}ms)`);
    await ext.rpc({ type: "TOGGLE_PAGE_TRANSLATE", tabId });

    writeFileSync(
      join(runDir, `${name}-logs.json`),
      redactSecrets(JSON.stringify({ traces, pageErrors, consoleErrors }, null, 2))
    );

    if (pageErrors.length > 0) throw new Error(`Uncaught pageerror(s): ${pageErrors.join(" | ")}`);
    if (traceErrors.length > 0) {
      throw new Error(`Trace error(s): ${traceErrors.map((e) => `${e.kind}:${e.error}`).join(" | ")}`);
    }

    result.status = "pass";
    return result;
  } catch (err) {
    result.status = result.status === "blocked" ? "blocked" : "fail";
    result.error = err.message;
    await page.screenshot({ path: join(runDir, `${name}-fail.png`) }).catch(() => {});
    const traces = await ext.getTraces().catch(() => []);
    writeFileSync(
      join(runDir, `${name}-logs.json`),
      redactSecrets(JSON.stringify({ error: err.message, traces, pageErrors, consoleErrors }, null, 2))
    );
    return result;
  } finally {
    result.durationMs = Date.now() - startedAt;
    if (!opts.keepOpen) await page.close().catch(() => {});
    finish(result);
  }
}

async function runGenericMediaScenario({ name, url, ctx, ext, env, opts, runDir }) {
  const startedAt = Date.now();
  const pageErrors = [];
  const consoleErrors = [];
  const result = {
    scenario: name,
    site: "generic-media",
    url,
    status: "fail",
    durationMs: 0,
    metrics: {},
    assertions: [],
    error: null,
  };

  const store = buildConfigStore(env, opts.provider, {
    subtitleSource: "auto",
    sourceLanguage: "en",
    autoStartEnabled: false,
  });
  if (!store.providers.openai.apiKey) {
    result.status = "skipped";
    result.error = "Missing PANSUB_DEFAULT_OPENAI_KEY in .env.local (required for podcast/media cloud ASR)";
    return result;
  }

  await ext.setConfigStore(store);
  await ext.clearTracesAndCache();

  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const { waitForCondition, finish } = watchScenarioPage(page, ext.panel, pageErrors);
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  let tabId = null;
  try {
    let navRes;
    try {
      navRes = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    } catch (navErr) {
      if (/ERR_HTTP_RESPONSE_CODE_FAILURE|ERR_BLOCKED/i.test(navErr.message)) {
        result.status = "blocked";
        result.error = `Site rejected request (${navErr.message.split("\n")[0]})`;
        return result;
      }
      throw navErr;
    }
    if (navRes && navRes.status() >= 400) {
      result.status = "blocked";
      result.error = `Site returned HTTP ${navRes.status()}`;
      return result;
    }
    await page.bringToFront();
    await sleep(1500);
    // Dismiss common site newsletter/subscribe modals cleanly if present.
    await page.keyboard.press("Escape").catch(() => {});
    const closeModal = page
      .locator('[aria-label*="close" i], button.close, .modal-close, .close-button, [class*="close" i]')
      .first();
    if (await closeModal.isVisible().catch(() => false)) {
      await closeModal.click({ force: true }).catch(() => {});
      await sleep(400);
    }

    // Start playback on either <video> or <audio>, clicking a visible site play trigger if media isn't playing yet.
    const mediaState = await waitForCondition(
      async () => {
        const st = await page.evaluate(async () => {
          const media = [...document.querySelectorAll("video, audio")].find((m) => {
            const src = m.currentSrc || m.src || m.querySelector("source[src]")?.src;
            return Boolean(src || m.srcObject || m.readyState > 0);
          });
          if (media) {
            if (media.muted) media.muted = false;
            if (media.paused) {
              try {
                await media.play();
              } catch {}
            }
            if (!media.paused && media.readyState >= 2 && media.currentTime > 0.1) {
              return {
                playing: true,
                tag: media.tagName.toLowerCase(),
                src: (media.currentSrc || media.src || "").slice(0, 120),
                duration: Number.isFinite(media.duration) ? Math.round(media.duration) : null,
              };
            }
          }
          return { playing: false, hasMedia: Boolean(media) };
        });
        if (st.playing) return st;

        // Try clicking a visible Play button on podcast/media pages (e.g. This American Life, SoundCloud, etc.).
        const playBtn = page
          .locator(
            'a.play, button.play, [data-type="play"], button[aria-label*="play" i], a[aria-label*="play" i], [data-testid*="play" i], .play-button, button:has-text("Listen"), a:has-text("Play")'
          )
          .first();
        if (await playBtn.isVisible().catch(() => false)) {
          await playBtn.click({ force: true }).catch(() => {});
        }
        return null;
      },
      { timeoutMs: 25000, intervalMs: 900, label: "generic <audio>/<video> playback" }
    );
    result.metrics.media = mediaState;
    result.assertions.push(`playing <${mediaState.tag}> (${mediaState.duration ?? "?"}s)`);

    const urlPrefix = new URL(url).origin + new URL(url).pathname;
    tabId = await waitForCondition(() => ext.findTabIdByUrlPrefix(urlPrefix), {
      timeoutMs: 8000,
      label: "generic media tabId",
    });

    const triggerAt = Date.now();
    // Prefer clicking real `.pansub-float-btn` if mounted; otherwise start via popup's `START_PAGE_SESSION` RPC.
    const floatBtn = page.locator(".pansub-float-btn").first();
    if (await floatBtn.isVisible().catch(() => false)) {
      await floatBtn.click({ force: true });
      result.assertions.push("clicked .pansub-float-btn (trusted)");
    } else {
      const startRes = await ext.rpc({ type: "START_PAGE_SESSION", tabId });
      if (!startRes?.ok) {
        throw new Error(`START_PAGE_SESSION failed: ${startRes?.error || JSON.stringify(startRes)}`);
      }
      result.assertions.push("triggered START_PAGE_SESSION via extension RPC");
    }

    const activeOutcome = await waitForCondition(
      async () => {
        const s = await ext.getState(tabId);
        if (s?.capturing && s?.source) return { state: s };
        const snap = await readOverlaySnapshot(page).catch(() => null);
        if (snap?.errorBanner) return { fatalError: snap.errorBanner };
        return null;
      },
      { timeoutMs: 25000, intervalMs: 400, label: "generic media capturing state" }
    );
    if (activeOutcome.fatalError) {
      throw new Error(`PreCue overlay error: ${activeOutcome.fatalError}`);
    }
    result.metrics.source = activeOutcome.state.source;
    result.metrics.probeMs = Date.now() - triggerAt;
    result.assertions.push(`source=${activeOutcome.state.source}`);

    const subSnap = await waitForCondition(
      async () => {
        const snap = await readOverlaySnapshot(page);
        if (snap.visible && snap.hasChinese) return snap;
        return null;
      },
      { timeoutMs: opts.timeoutSec * 1000, intervalMs: 500, label: "bilingual Chinese subtitle on generic media page" }
    );
    result.metrics.firstSubtitleMs = Date.now() - triggerAt;
    result.metrics.sampleZh = subSnap.zhTexts.join(" | ");
    result.metrics.sampleSrc = subSnap.srcTexts.join(" | ");
    result.assertions.push("rendered bilingual Chinese subtitle");

    await page.screenshot({ path: join(runDir, `${name}.png`) });

    const traces = await ext.getTraces();
    const asrOk = traces.filter((t) => t.kind === "asr_chunk" && t.status === "ok");
    const batchOk = traces.filter((t) => t.kind === "resegment_batch" && t.status === "ok");
    const traceErrors = traces.filter((t) => t.status === "error");
    result.metrics.traces = {
      total: traces.length,
      asrOk: asrOk.length,
      batchOk: batchOk.length,
      errors: traceErrors.length,
    };
    if (asrOk.length >= 1) {
      result.assertions.push(`asr_chunk:ok (${asrOk[0].meta?.audioSec}s, ${asrOk[0].durationMs}ms)`);
    }
    if (batchOk.length >= 1) {
      result.assertions.push(`resegment_batch:ok (${batchOk[0].durationMs}ms)`);
    }

    await ext.rpc({ type: "STOP_CAPTURE", tabId });
    result.assertions.push("stopped cleanly");

    const logs = await ext.getDebugLogs(tabId);
    writeFileSync(
      join(runDir, `${name}-logs.json`),
      redactSecrets(JSON.stringify({ logs, traces, pageErrors, consoleErrors }, null, 2))
    );

    if (pageErrors.length > 0) throw new Error(`Uncaught pageerror(s): ${pageErrors.join(" | ")}`);
    if (traceErrors.length > 0) {
      throw new Error(`Trace error(s): ${traceErrors.map((e) => `${e.kind}:${e.error}`).join(" | ")}`);
    }

    result.status = "pass";
    return result;
  } catch (err) {
    result.status = result.status === "blocked" ? "blocked" : "fail";
    result.error = err.message;
    await page.screenshot({ path: join(runDir, `${name}-fail.png`) }).catch(() => {});
    const logs = tabId != null ? await ext.getDebugLogs(tabId).catch(() => []) : [];
    const traces = await ext.getTraces().catch(() => []);
    writeFileSync(
      join(runDir, `${name}-logs.json`),
      redactSecrets(JSON.stringify({ error: err.message, logs, traces, pageErrors, consoleErrors }, null, 2))
    );
    return result;
  } finally {
    result.durationMs = Date.now() - startedAt;
    if (tabId != null) await ext.rpc({ type: "STOP_CAPTURE", tabId }).catch(() => {});
    if (!opts.keepOpen) await page.close().catch(() => {});
    finish(result);
  }
}

async function runLoginSession(chromium) {
  mkdirSync(PROFILE_DIR, { recursive: true });
  console.log(`\nOpening persistent test profile: ${PROFILE_DIR}`);
  console.log("Sign into YouTube and/or X in the browser window, then close the browser to save your session.\n");

  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    channel: "chromium",
    headless: false,
    viewport: { width: 1360, height: 860 },
    args: [
      `--load-extension=${DIST_DIR}`,
      `--disable-extensions-except=${DIST_DIR}`,
      "--disable-blink-features=AutomationControlled",
    ],
  });

  const p1 = ctx.pages()[0] || (await ctx.newPage());
  await p1.goto("https://www.youtube.com/", { waitUntil: "domcontentloaded" }).catch(() => {});
  const p2 = await ctx.newPage();
  await p2.goto("https://x.com/home", { waitUntil: "domcontentloaded" }).catch(() => {});

  await new Promise((resolveDone) => ctx.on("close", resolveDone));
  console.log("Session saved to .e2e-profile/. You can now run: npm run e2e:live\n");
}

function formatReport(results, runDir) {
  const icon = { pass: "PASS", fail: "FAIL", blocked: "BLOCKED", skipped: "SKIP" };
  const lines = ["", "=== PreCue Live E2E Verification Report ===", `Artifacts: ${runDir}`, ""];
  for (const r of results) {
    const firstSub = r.metrics.firstSubtitleMs ? ` firstSub=${r.metrics.firstSubtitleMs}ms` : "";
    const src = r.metrics.source ? ` source=${r.metrics.source}` : "";
    lines.push(`[${icon[r.status] || r.status}] ${r.scenario} (${(r.durationMs / 1000).toFixed(1)}s)${src}${firstSub}`);
    if (r.metrics.sampleZh) lines.push(`       ZH: ${r.metrics.sampleZh.slice(0, 90)}`);
    if (r.metrics.sampleSrc) lines.push(`       EN: ${r.metrics.sampleSrc.slice(0, 90)}`);
    if (r.assertions.length) lines.push(`       Checks: ${r.assertions.join(" · ")}`);
    if (r.error) lines.push(`       Reason: ${r.error}`);
  }
  lines.push("");
  return lines.join("\n");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const localCfg = loadLocalOverrides();
  const env = loadEnvLocal();
  const ytUrl = opts.ytUrl || process.env.PANSUB_E2E_YT_URL || localCfg.ytUrl || DEFAULT_YT_URL;
  const ytMseUrl = opts.ytMseUrl || process.env.PANSUB_E2E_YT_MSE_URL || localCfg.ytMseUrl || ytUrl;
  const xUrl = opts.xUrl || process.env.PANSUB_E2E_X_URL || localCfg.xUrl || DEFAULT_X_URL;
  const blogUrl = opts.blogUrl || process.env.PANSUB_E2E_BLOG_URL || localCfg.blogUrl || DEFAULT_BLOG_URL;
  const mediaUrl = opts.mediaUrl || process.env.PANSUB_E2E_MEDIA_URL || localCfg.mediaUrl || DEFAULT_MEDIA_URL;
  opts.provider = opts.provider || process.env.PANSUB_E2E_PROVIDER || localCfg.provider || "";

  if (!opts.skipBuild && !opts.cdp) {
    console.log("Building extension/dist...");
    execFileSync("npm", ["--prefix", EXT_DIR, "run", "build"], { stdio: "inherit" });
  }

  const { chromium } = loadPlaywright();

  if (opts.login) {
    await runLoginSession(chromium);
    return;
  }

  let selected = opts.only;
  if (!selected) {
    selected = xUrl ? ["yt-auto", "yt-mse", "yt-dubbing", "x-video"] : ["yt-auto", "yt-mse", "yt-dubbing"];
  } else if (selected.includes("all")) {
    selected = [...ALL_SCENARIOS];
  }

  const runDir = resolve(REPO_DIR, ".dev-logs/e2e-live", nowStamp());
  mkdirSync(runDir, { recursive: true });
  mkdirSync(PROFILE_DIR, { recursive: true });

  let ctx;
  let browser = null;
  if (opts.cdp) {
    console.log(`Attaching to existing Chrome via CDP: ${opts.cdp}`);
    browser = await chromium.connectOverCDP(opts.cdp);
    ctx = browser.contexts()[0];
    if (!ctx) throw new Error("No browser context found on CDP endpoint");
  } else {
    const args = [
      `--load-extension=${DIST_DIR}`,
      `--disable-extensions-except=${DIST_DIR}`,
      "--autoplay-policy=no-user-gesture-required",
      "--disable-blink-features=AutomationControlled",
    ];
    if (!opts.unmute) args.push("--mute-audio");
    ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
      channel: "chromium",
      headless: !opts.headed,
      locale: "en-US",
      viewport: { width: 1360, height: 860 },
      args,
    });
  }

  const worker =
    ctx.serviceWorkers().find((w) => w.url().endsWith("/background.js")) ||
    (await ctx.waitForEvent("serviceworker", {
      predicate: (w) => w.url().endsWith("/background.js"),
      timeout: 10000,
    }));

  const ext = new ExtensionControl(ctx, worker);
  await ext.init();
  const storageBackup = await ext.backupStorage();

  const results = [];
  try {
    for (const sc of selected) {
      console.log(`\n▶ Running scenario: ${sc} ...`);
      if (sc === "yt-auto") {
        results.push(
          await runYouTubeScenario({
            name: "yt-auto",
            url: ytUrl,
            expectedSource: null,
            configOverrides: { subtitleSource: "auto", sourceLanguage: "en" },
            verifySeek: true,
            ctx,
            ext,
            env,
            opts,
            runDir,
          })
        );
      } else if (sc === "yt-native") {
        results.push(
          await runYouTubeScenario({
            name: "yt-native",
            url: ytUrl,
            expectedSource: "native",
            configOverrides: { subtitleSource: "native", sourceLanguage: "en" },
            verifySeek: true,
            ctx,
            ext,
            env,
            opts,
            runDir,
          })
        );
      } else if (sc === "yt-mse") {
        results.push(
          await runYouTubeScenario({
            name: "yt-mse",
            url: ytMseUrl,
            expectedSource: "mse",
            configOverrides: { subtitleSource: "mse", sourceLanguage: "en" },
            ctx,
            ext,
            env,
            opts,
            runDir,
          })
        );
      } else if (sc === "yt-dubbing") {
        results.push(
          await runYouTubeScenario({
            name: "yt-dubbing",
            url: ytUrl,
            expectedSource: null,
            configOverrides: { subtitleSource: "auto", sourceLanguage: "en", videoDubbingEnabled: false },
            verifyDubbing: true,
            ctx,
            ext,
            env,
            opts,
            runDir,
          })
        );
      } else if (sc === "x-video") {
        results.push(
          await runXScenario({
            name: "x-video",
            url: xUrl,
            ctx,
            ext,
            env,
            opts,
            runDir,
          })
        );
      } else if (sc === "web-translate" || sc === "blog") {
        results.push(
          await runWebTranslateScenario({
            name: "web-translate",
            url: blogUrl,
            ctx,
            ext,
            env,
            opts,
            runDir,
          })
        );
      } else if (sc === "podcast" || sc === "generic-media") {
        results.push(
          await runGenericMediaScenario({
            name: "podcast",
            url: mediaUrl,
            ctx,
            ext,
            env,
            opts,
            runDir,
          })
        );
      } else {
        results.push({
          scenario: sc,
          status: "fail",
          durationMs: 0,
          metrics: {},
          assertions: [],
          error: `Unknown scenario "${sc}". Valid: ${ALL_SCENARIOS.join(", ")}`,
        });
      }
    }
  } finally {
    await ext.restoreStorage(storageBackup).catch(() => {});
    await ext.close();
    if (!opts.keepOpen) {
      if (browser) await browser.close().catch(() => {});
      else await ctx.close().catch(() => {});
    }
  }

  const summary = formatReport(results, runDir);
  console.log(summary);
  writeFileSync(join(runDir, "report.json"), redactSecrets(JSON.stringify(results, null, 2)));
  writeFileSync(join(runDir, "summary.txt"), redactSecrets(summary));

  const hasFail = results.some((r) => r.status === "fail");
  const hasBlocked = results.some((r) => r.status === "blocked");
  if (hasFail) process.exitCode = 1;
  else if (hasBlocked) process.exitCode = 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((err) => {
  console.error("[e2e-live] Fatal:", err.message || err);
  process.exit(1);
});
