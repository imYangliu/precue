import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readFileSync, existsSync, realpathSync } from "node:fs";
import { join, delimiter } from "node:path";
import { detectWebpageLanguage } from "../src/shared/page-policy.ts";
import { watchScenarioPage } from "../../scripts/e2e-live.mjs";
import { buildDefaultStore } from "../src/shared/config-store.ts";

const require = createRequire(import.meta.url);
function playwright() {
  try { return require("playwright-core"); }
  catch (error) {
    for (const dir of process.env.PATH.split(delimiter)) {
      const cli = join(dir, "playwright-cli");
      if (existsSync(cli)) return createRequire(realpathSync(cli))("playwright-core");
    }
    throw error;
  }
}
const { chromium } = playwright();
const path = name => fileURLToPath(new URL("../dist/" + name, import.meta.url));
const manifest = JSON.parse(readFileSync(path("manifest.json")));
const zh = "今天更新浏览器之后，打开论坛帖子的时候页面就没有反应了。大家遇到过一样的问题吗？";
const quote = "The connection timed out. Please try again later.";
const english = "This article explains how to schedule work in a browser without blocking the main thread.";

for (const [label, signals, language] of [
  ["Discourse", { blocks: [zh, quote, "我也遇到了这个问题，重启以后正常了。"], title: "LINUX DO" }, "chinese"],
  ["wrong language attribute", { blocks: [zh], htmlLang: "en-US" }, "chinese"],
  ["English technical article", { blocks: [english, "中文注释", english], title: "教程", htmlLang: "zh-CN" }, "foreign"],
  ["Japanese", { blocks: ["東京都内交通機関利用者向けの最新情報です。"], htmlLang: "zh" }, "foreign"],
  ["Korean", { blocks: ["서울에서 사용할 수 있는 대중교통 이용 방법입니다."], title: "交通指南" }, "foreign"],
  ["Chinese title", { title: "科技资讯与讨论 - LINUX DO", htmlLang: "en" }, "chinese"],
  ...["zh-CN", "zh-Hans", "zh-TW"].map(htmlLang => [htmlLang, { htmlLang }, "chinese"]),
  ["empty", {}, "unknown"],
  ["minimal", { blocks: ["OK", "404!"] }, "unknown"],
]) test("webpage language: " + label, () => assert.equal(detectWebpageLanguage(signals), language));

async function pageFixture(t, body, url = "https://forum.example.test/t/example/1") {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("crash", () => errors.push("renderer crashed"));
  page.on("pageerror", err => errors.push(err.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route("**/*", route => {
    const req = route.request();
    if (req.resourceType() === "document") return route.fulfill({
      contentType: "text/html; charset=utf-8", body: '<!doctype html><html lang="en"><title>LINUX DO</title><body>' + body,
    });
    if (req.url().endsWith(".vtt")) return route.fulfill({ contentType: "text/vtt",
      body: "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nNative text\n" });
    return route.fulfill({ contentType: "text/plain", body: "ok" });
  });
  await page.addInitScript({ content: `
    window.counts = { wildcard: 0, layout: 0, fullWalks: 0, messages: 0, observers: 0 };
    window.requests = [];
    window.xhrArgs = [];
    const nativeOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (...args) {
      xhrArgs.push([args.length, args[2]]);
      return nativeOpen.apply(this, args);
    };
    window.apis = () => [fetch, XMLHttpRequest.prototype.open, history.pushState, history.replaceState,
      URL.createObjectURL, MediaSource.prototype.addSourceBuffer, SourceBuffer.prototype.appendBuffer];
    window.originals = apis();
    for (const proto of [Document.prototype, ShadowRoot.prototype, Element.prototype]) {
      const query = proto.querySelectorAll;
      proto.querySelectorAll = function (selector) {
        if (selector === "*") counts.wildcard++;
        return query.apply(this, arguments);
      };
    }
    const walk = document.createTreeWalker;
    document.createTreeWalker = function(root) {
      if (root === document || root === document.body) counts.fullWalks++;
      return walk.apply(this, arguments);
    };
    const style = window.getComputedStyle;
    window.getComputedStyle = function (el) {
      if (el instanceof HTMLMediaElement) counts.layout++;
      return style.apply(this, arguments);
    };
    const rect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () {
      if (this instanceof HTMLMediaElement) counts.layout++;
      return rect.call(this);
    };
    const NativeObserver = MutationObserver;
    window.MutationObserver = class extends NativeObserver { constructor(cb) { super(cb); counts.observers++; } };
    addEventListener("message", e => { if (e.data?.channel === "PANSUB_YT_BRIDGE") counts.messages++; });
    window.chrome ||= {};
    chrome.runtime = {
      id: "test", onMessage: { addListener: fn => window.receive = fn },
      sendMessage: async msg => {
        requests.push(msg);
        if (msg.type === "GET_PAGE_TRANSLATION_RULES") return { ok: true, hasCreds: true };
        if (msg.type === "TRANSLATE_PAGE_BATCH") return { ok: true, items: msg.items.map(it => ({id: it.id, zh: "翻译结果"})) };
        return { ok: true };
      }
    };
    window.rpc = (type, force) => new Promise(resolve => receive({ type, force }, {}, resolve));
    ${readFileSync(path("yt-bridge.js"), "utf8")}
  ` });
  await page.goto(url);
  await page.addScriptTag({ path: path("content.js") });
  return page;
}

test("Chinese SPA skips rules, grant, observers and batches on toggle and Alt+T, allows explicit override", async t => {
  const page = await pageFixture(t, `<nav>${english.repeat(8)}</nav><main>
    <pre>${english.repeat(8)}</pre><code>${english.repeat(8)}</code><svg><text>${english.repeat(8)}</text></svg>
    <div style="display:none"><p>${english.repeat(8)}</p></div><p aria-hidden="true">${english.repeat(8)}</p>
    <article><p>${zh}</p><blockquote>${quote}</blockquote></article></main>`);
  const before = await page.evaluate(() => counts.observers);
  const initial = await page.evaluate(() => rpc("GET_PAGE_TRANSLATE_STATE"));
  assert.equal(initial.language, "chinese");
  assert.match(initial.hint, /当前页面为中文，无需翻译/);
  assert.equal(await page.locator("#pansub-web-hint").count(), 0);
  for (const force of [undefined, "true"]) {
    const state = await page.evaluate(f => rpc("TOGGLE_PAGE_TRANSLATE", f), force);
    assert.equal(state.active, false);
    assert.equal(state.totalCount, 0);
    assert.equal(state.error, "");
  }
  await page.keyboard.press("Alt+t");
  await page.locator("#pansub-web-hint").waitFor();
  assert.match(await page.locator("#pansub-web-hint").innerText(), /无需翻译/);
  assert.equal(await page.locator("#pansub-web-dock, [data-pansub-web-style], pansub-web-trans").count(), 0);
  assert.equal(await page.evaluate(() => counts.observers), before);
  assert.deepEqual(await page.evaluate(() => requests.filter(m => /PAGE_TRANSLATION_RULES|TRANSLATE_PAGE_BATCH/.test(m.type))), []);
  const forced = await page.evaluate(() => rpc("TOGGLE_PAGE_TRANSLATE", true));
  assert.equal(forced.active, true);
  assert.equal(forced.language, "chinese");
  await page.locator("blockquote pansub-web-trans .pansub-wt-inner").waitFor();
  assert.equal(await page.locator("#pansub-web-hint").count(), 0);
  assert.equal(await page.locator("article p pansub-web-trans").count(), 0);
  await page.evaluate(() => rpc("TOGGLE_PAGE_TRANSLATE"));
  await page.evaluate(text => {
    history.pushState({}, "", "/english");
    document.querySelector("main").innerHTML = "<p>" + text + "</p>";
  }, english);
  assert.equal((await page.evaluate(() => rpc("GET_PAGE_TRANSLATE_STATE"))).language, "foreign");
  await page.keyboard.press("Alt+t");
  await page.locator("main p pansub-web-trans .pansub-wt-inner").waitFor();
  assert.equal(await page.evaluate(() => requests.filter(m => m.type === "TRANSLATE_PAGE_BATCH").length), 2);
});

test("large Discourse thread: idle bridge leaves native APIs intact and does no layout or polling scans", async t => {
  const page = await pageFixture(t, `<main>${"<article><p>正文</p></article>".repeat(12000)}
    <div style="position:relative;width:800px;height:450px">
      <video width="800" height="450" preload="none" src="/lazy.mp4"></video>
      <video width="48" height="32" muted loop preload="none"></video>
      <audio preload="none" src="/sound.mp3"></audio>
    </div></main>`);
  const result = await page.evaluate(async () => {
    for (let i = 0; i < 75; i++) history.replaceState({i}, "", "/t/topic/" + i);
    const xhr = new XMLHttpRequest();
    xhr.open("GET", "/message-bus/poll", false);
    xhr.send();
    const text = xhr.responseText;
    xhr.open("GET", "/message-bus/poll");
    xhr.send();
    return [text, await (await fetch("/message-bus/poll")).text(), apis().every((fn, i) => originals[i] === fn)];
  });
  assert.deepEqual(result, ["ok", "ok", true]);
  await page.waitForTimeout(2700);
  const counters = await page.evaluate(() => counts);
  t.diagnostic(JSON.stringify(counters));
  assert.equal(counters.wildcard, 0);
  assert.equal(counters.layout, 0);
  assert.equal(counters.messages, 0);
  assert.deepEqual(await page.evaluate(() => requests), []);
  assert.ok(counters.fullWalks <= 1);
  assert.equal(await page.locator(".pansub-float-btn, #pansub-overlay-root").count(), 0);
  assert.deepEqual(await page.evaluate(() => xhrArgs), [[3, false], [2, undefined]]);
});

test("dynamic nested shadow player discovered, detached and replaced without full tree polling", async t => {
  const page = await pageFixture(t, "<main>test</main>");
  await page.evaluate(() => {
    window.addPlayer = () => {
      const host = document.createElement("div");
      const inner = document.createElement("section");
      inner.style.cssText = "display:block;position:relative;width:640px;height:360px";
      const video = document.createElement("video");
      video.width = 640;
      video.height = 360;
      Object.defineProperties(video, { readyState: { value: 4 }, paused: { value: false } });
      inner.attachShadow({mode:"open"}).append(video);
      host.attachShadow({mode:"open"}).append(inner);
      document.querySelector("main").replaceChildren(host);
      return video;
    };
    window.v = addPlayer();
  });
  await page.locator(".pansub-float-btn").waitFor({state:"attached"});
  assert.equal(await page.evaluate(() => PanSubTimeline.video() === v), true);
  assert.equal(await page.evaluate(() => { const next = addPlayer(); return PanSubTimeline.video() === next; }), true);
  assert.equal(await page.evaluate(() => PanSubTimeline.video() !== v && PanSubTimeline.video()?.isConnected), true);
  await page.evaluate(() => document.querySelector("main").replaceChildren());
  assert.equal(await page.evaluate(() => PanSubTimeline.video()), null);
  assert.equal(await page.evaluate(() => counts.wildcard), 0);
  assert.equal(await page.evaluate(() => counts.fullWalks), 1);
});

test("idle and negative cache entries invalidate on new media and playback, including late shadow attachment", async t => {
  const page = await pageFixture(t, '<div id="late" style="position:relative"></div>');
  const sizes = await page.evaluate(() => {
    const v = document.createElement("video");
    v.preload = "none";
    v.width = 48;
    v.height = 32;
    document.body.append(v);
    for (let i = 0; i < 20; i++) if (PanSubTimeline.video()) throw Error("unexpected tiny player");
    const negative = counts.layout;
    v.width = 640;
    v.height = 360;
    v.dispatchEvent(new Event("emptied"));
    for (let i = 0; i < 20; i++) if (PanSubTimeline.video() !== v) throw Error("missing paused player");
    const paused = counts.layout - negative;
    v.remove();
    const host = document.getElementById("late");
    host.attachShadow({mode:"open"}).append(v);
    Object.defineProperties(v, {readyState:{value:4},paused:{value:false}});
    v.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true,composed:true}));
    return [negative, paused, PanSubTimeline.video() === v];
  });
  assert.deepEqual(sizes, [1, 2, true]);
  await page.locator("#late > .pansub-float-btn").waitFor({state:"attached"});
});

test("a playing podcast still gets a single fixed launcher, a short notification does not", async t => {
  const page = await pageFixture(t, '<audio preload="none" src="/episode.mp3"></audio>');
  await page.evaluate(() => {
    const a = document.querySelector("audio");
    Object.defineProperties(a, {readyState:{value:4}, paused:{value:false}, duration:{value:1, configurable:true}});
    a.dispatchEvent(new Event("playing"));
  });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.locator(".pansub-float-btn").count(), 0);
  await page.evaluate(() => {
    const a = document.querySelector("audio");
    Object.defineProperty(a, "duration", {value:1800});
    a.dispatchEvent(new Event("playing"));
  });
  await page.locator(".pansub-float-btn.pansub-float-fixed").waitFor({state:"attached"});
  assert.equal(await page.locator(".pansub-float-btn").count(), 1);
});

test("generic playback observes VTT, preserves XHR overloads and ignores MessageBus fetch responses", async t => {
  const page = await pageFixture(t, '<video width="640" height="360" controls></video>');
  const result = await page.evaluate(async () => {
    const v = document.querySelector("video");
    Object.defineProperties(v, {readyState:{value:4}, paused:{value:false}});
    v.dispatchEvent(new Event("playing"));
    const xhr = new XMLHttpRequest();
    xhr.open("GET", "/poll", false);
    xhr.send();
    const sync = xhr.responseText;
    xhr.open("GET", "/poll");
    xhr.send();
    let clones = 0;
    const clone = Response.prototype.clone;
    Response.prototype.clone = function () { clones++; return clone.call(this); };
    await fetch("/message-bus/poll");
    await (await fetch("/en.vtt")).text();
    await new Promise(r => setTimeout(r, 100));
    const status = await new Promise(resolve => {
      addEventListener("message", e => { if (e.data?.type === "status") resolve(e.data); });
      postMessage({channel:"PANSUB_YT_BRIDGE",type:"probe",source:"native",language:"en"}, location.origin);
    });
    return { sync, xhrArgs, clones, tracks: status.tracks.map(t => t.languageCode), history: history.replaceState === originals[3] };
  });
  assert.deepEqual(result, { sync: "ok", xhrArgs: [[3,false],[2,undefined]], clones: 1, tracks:["en"], history:true });
});

test("installed MV3 popup reports Chinese, sends force only on the secondary action and skips verification frames", async t => {
  const dir = path("").replace(/\/$/, "");
  const ctx = await chromium.launchPersistentContext("", {
    channel: "chromium", headless: true,
    args: [`--load-extension=${dir}`, `--disable-extensions-except=${dir}`],
  });
  t.after(() => ctx.close());
  ctx.setDefaultTimeout(6000);
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker");
  await worker.evaluate(async store => {
    await chrome.storage.local.set({configStore:store});
    self.batches = [];
    self.fetch = async (url, init) => {
      if (!String(url).includes("edge.microsoft.com/translate/translatetext")) throw new Error("unexpected URL");
      const items = JSON.parse(init.body);
      self.batches.push(items);
      return Response.json(items.map(() => ({translations:[{text:"引文译文",to:"zh-Hans"}]})));
    };
  }, {...buildDefaultStore(), translationPreset:"microsoft"});
  await ctx.route("https://**/*", route => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: route.request().url().includes("forum.example.test/t/")
      ? `<!doctype html><html lang="en"><main><p>${zh}</p><blockquote>${quote}</blockquote></main>
          <iframe src="https://challenges.cloudflare.com/turnstile/test"></iframe>
          <iframe src="https://forum.example.test/cdn-cgi/challenge-platform/test"></iframe>
          <iframe width="120" height="60" src="https://embed.example.org/small"></iframe>`
      : '<!doctype html><div style="position:relative"><video controls width="640" height="360"></video></div>',
  }));
  const panel = await ctx.newPage();
  const page = await ctx.newPage();
  await page.goto("https://forum.example.test/t/topic/42");
  await page.bringToFront();
  for (const frame of page.frames().slice(1)) {
    if (frame.url().includes("embed.example.org")) {
      await frame.evaluate(() => {
        const v = document.querySelector("video");
        Object.defineProperties(v, {readyState:{value:4},paused:{value:false}});
        v.dispatchEvent(new Event("playing"));
      });
    } else {
      assert.equal(await frame.evaluate(() => window.__PANSUB_BRIDGE_INITIALIZED__), undefined);
    }
  }
  await panel.goto(new URL("popup.html", worker.url()).href);
  const primary = panel.locator("#translatePageBtn");
  const force = panel.locator("#forcePageBtn");
  await force.waitFor({state:"visible"});
  assert.match(await primary.innerText(), /当前页面为中文，无需翻译/);
  await primary.click();
  await page.locator("#pansub-web-hint").waitFor({state:"attached"});
  assert.deepEqual(await worker.evaluate(() => self.batches), []);
  assert.deepEqual(await worker.evaluate(async () => (await chrome.storage.session.get("pansub:webgrants"))["pansub:webgrants"] || []), []);
  for (const frame of page.frames().slice(1)) assert.equal(await frame.locator(".pansub-float-btn").count(), 0);
  await force.click();
  await page.locator("blockquote pansub-web-trans .pansub-wt-inner").waitFor();
  assert.deepEqual(await worker.evaluate(() => self.batches), [[quote]]);
  assert.equal(await force.isVisible(), false);
  await primary.click();
  await page.locator("#pansub-web-dock").waitFor({state:"detached"});
  await force.waitFor({state:"visible"});
});

test("live E2E renderer crash takes precedence over polling timeouts and blocked results", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const panel = await ctx.newPage();
  const errors = [];
  const initialListeners = panel.listenerCount("crash");
  const { waitForCondition, finish } = watchScenarioPage(page, panel, errors);
  const crash = page.waitForEvent("crash", {timeout:5000});
  const cdp = await ctx.newCDPSession(page);
  void cdp.send("Page.crash").catch(() => {});
  await crash;
  await assert.rejects(waitForCondition(() => true), /Renderer crashed/);
  const result = { status:"blocked", error:"timeout" };
  finish(result);
  assert.equal(result.status, "fail");
  assert.match(result.error, /Renderer crashed .*scenario tab/);
  assert.deepEqual(errors, [result.error]);
  assert.equal(panel.listenerCount("crash"), initialListeners);
});
