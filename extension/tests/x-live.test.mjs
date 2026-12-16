import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readFileSync, existsSync, realpathSync } from "node:fs";
import { join, delimiter } from "node:path";
import { buildDefaultStore } from "../src/shared/config-store.ts";
import { CaptureTimeline } from "../src/offscreen/capture-timeline.ts";

// Runs offline with playwright-core and its Chromium, or the installed Playwright CLI.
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
const root = "#pansub-overlay-root";
async function fixture(t, host = "x.com", pathname = "/i/broadcasts/fixtureLive01", mockMse = false) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1024, height: 640 } });
  page.setDefaultTimeout(3500);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: `<!doctype html>
    <style>
      body {margin:0}
      #player {position:relative; margin-left:224px; width:796px; height:448px;
        display:flex; flex-direction:column; overflow:hidden; transform:translateZ(0)}
      video {width:100%;height:100%;position:absolute}
    </style>
    <div id="player" data-testid="videoPlayer"><video></video></div>` }));
  await page.goto("https://" + host + pathname);
  await page.evaluate(css => {
    window.messages = [];
    window.orig = [fetch, XMLHttpRequest.prototype.open, history.pushState];
    window.chrome ||= {}; window.chrome.runtime = {
      id: "test", onMessage: {addListener: fn => window.receive = fn},
      sendMessage: async m => { messages.push(m); return m.type === "OVERLAY_CSS" ? css : {ok: true}; },
    };
    window.emit = event => receive({type: "SUBTITLE_EVENT", event});
    window.activate = (config = {}) => receive({type:"OVERLAY_STATE", active:true, config}, {}, () => {});
    window.live = v => Object.defineProperties(v, {
      paused: {value:false, configurable:true}, duration: {value:Infinity, configurable:true},
      readyState: {value:4, configurable:true}, currentTime: {value:72543, configurable:true, writable:true},
    });
    live(document.querySelector("video"));
  }, readFileSync(path("overlay.css"), "utf8"));
  if (mockMse) await page.evaluate(() => {
    window.SourceBuffer = class extends EventTarget {
      buffered = {length:1, start:()=>0, end:()=>5};
      remove() {}
      appendBuffer() { queueMicrotask(() => this.dispatchEvent(new Event("updateend"))); }
    };
    window.MediaSource = class { addSourceBuffer() { return new SourceBuffer(); } };
    let id = 0;
    URL.createObjectURL = () => "blob:test-" + ++id;
  });
  await page.addStyleTag({path:path("overlay.css")});
  for (const script of manifest.content_scripts) {
    for (const file of script.js) await page.addScriptTag({path:path(file)});
  }
  return page;
}
const caption = {type:"final", id:1, speaker:"A", translation:"我是说视觉风格。有没有你们比较喜欢的？",
  text:"Or I mean the visual direction. Anyone you kind of like? Any?"};
test("X broadcast fits the bilingual cue near the video's bottom", async t => {
  const page = await fixture(t);
  await page.evaluate(c => { activate(); emit(c); }, caption);
  const box = await page.locator(root).boundingBox();
  const video = await page.locator("video").boundingBox();
  const gap = video.y + video.height - box.y - box.height;
  t.diagnostic(JSON.stringify({box, video, gap}));
  assert.ok(box.width >= .8 * video.width && box.width <= video.width);
  assert.ok(gap >= 10 && gap <= 32);
  assert.ok(box.height <= video.height * .3);
});

test("transformed RN-style containers cannot shrink or restyle X captions", async t => {
  const page = await fixture(t, "twitter.com", "/home");
  await page.addStyleTag({content:`
    #player {transform:scale(.85); transform-origin:0 0; border:3px solid red}
    #player video {width:80%;height:84%;left:10%;top:5%}
    #player div, #player span {display:flex!important; max-width:120px!important;
      background:transparent!important; font:11px/1 serif!important; padding:0!important}
    #player pansub-player {max-width:100px;overflow:hidden}
  `});
  await page.evaluate(c => {activate(); emit(c);}, caption);
  const video = await page.locator("video").boundingBox();
  const box = await page.locator(".pansub-box").boundingBox();
  const style = await page.locator(".pansub-box").evaluate(el => {
    const s = getComputedStyle(el);
    return [s.backgroundColor, s.boxSizing, s.paddingLeft, el.getRootNode().host?.parentElement.id];
  });
  assert.deepEqual(style, ["rgba(16, 18, 22, 0.84)", "border-box", "12px", "player"]);
  assert.ok(Math.abs(box.width - video.width * .9) < 1);
  assert.ok(Math.abs(box.x + box.width / 2 - video.x - video.width / 2) < 1);
  assert.ok(Math.abs(box.y + box.height - (video.y + video.height - 10)) < 1);
  await page.locator(".pansub-box").hover();
  await page.locator('button[title^="切换字幕样式"]').click();
  await page.locator(".pansub-box").evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  const bg = sel => page.locator(sel).first().evaluate(el => getComputedStyle(el).backgroundColor);
  assert.equal(await bg(".pansub-box"), "rgba(0, 0, 0, 0)");
  assert.equal(await bg(".pansub-pill-text"), "rgba(14, 16, 20, 0.84)");
  await page.locator(".pansub-box").hover();
  await page.locator('button[title^="切换字幕样式"]').click();
  assert.equal(await bg(".pansub-pill-text"), "rgba(0, 0, 0, 0)");
});

test("visible bottom controls raise captions and hidden controls release space", async t => {
  const page = await fixture(t);
  await page.evaluate(c => {
    player.insertAdjacentHTML("beforeend", '<div role="slider" style="position:absolute;bottom:38px;height:6px;width:100%"></div>');
    activate(); emit(c);
  }, caption);
  const bottom = () => page.locator(root).evaluate(el => el.getBoundingClientRect().bottom);
  assert.equal(await bottom(), 398);
  await page.locator('[role="slider"]').evaluate(el => el.style.opacity = "0");
  await page.mouse.move(430, 210);
  await page.waitForFunction(() => document.querySelector("pansub-player").style.getPropertyValue("--pansub-inset") === "16px");
  assert.equal(await bottom(), 432);
});

test("Infinity/NaN live capture bounds final and partial lines, expires without losing history", async t => {
  const page = await fixture(t);
  await page.evaluate(c => {
    Object.defineProperty(document.querySelector("video"), "duration", {value:NaN});
    activate(); emit(c); emit({...c, id:2, text:"I mean.", translation:"我是说……"});
  }, caption);
  assert.equal(await page.locator(".pansub-segment").count(), 1);
  assert.equal(await page.locator(".pansub-src").textContent(), "I mean.");
  await page.evaluate(() => emit({type:"partial", id:3, text:"continuous ".repeat(100), translation:"一".repeat(300)}));
  assert.equal(await page.locator(".pansub-segment").count(), 1);
  assert.ok((await page.locator(root).boundingBox()).height < 150);
  await page.evaluate(() => {
    const now = Date.now();
    Date.now = () => now + 8000;
    emit({type:"vad", speaking:false});
  });
  await page.locator(".pansub-segment").waitFor({state:"detached"});
  await page.locator(".pansub-box").hover();
  await page.locator('button[title="查看与导出双语记录"]').click();
  assert.match(await page.locator("#pansub-drawer").textContent(), /visual direction/);
  await page.evaluate(() => emit({type:"final",id:4,text:"new caption"}));
  assert.match(await page.locator(".pansub-lines").textContent(), /new caption/);
});

test("feed selection ignores offscreen, transparent and muted competitors; rebinds after replacement and SPA", async t => {
  const page = await fixture(t, "mobile.twitter.com", "/home");
  await page.evaluate(c => {
    for (const style of ["top:900px", "opacity:0", "top:0"]) {
      const other = live(document.createElement("video"));
      other.muted = style === "top:0";
      other.style.cssText = "width:1000px;height:600px;" + style;
      document.body.prepend(other);
    }
    activate(); emit(c);
  }, caption);
  assert.equal(await page.evaluate(() => PanSubTimeline.video().parentElement.id), "player");
  await page.evaluate(() => {
    const next = live(document.createElement("video"));
    player.querySelector("video").replaceWith(next);
    player.querySelector("pansub-player").remove();
    next.dispatchEvent(new Event("play"));
  });
  assert.equal(await page.locator("#player .pansub-segment").count(), 0);
  assert.equal(await page.locator("#player .pansub-float-btn").count(), 1);
  await page.evaluate(c => {
    emit(c);
    history.pushState({}, "", "/i/broadcasts/next");
  }, caption);
  await page.locator(".pansub-segment").waitFor({state:"detached"});
  assert.ok(await page.evaluate(() => messages.some(m => m.type === "MEDIA_SYNC" && m.action === "flush")));
  await page.evaluate(c => emit(c), caption);
  assert.equal(await page.locator("#player .pansub-segment").count(), 1);
  await page.evaluate(() => receive({type:"OVERLAY_STATE",active:false}, {}, () => {}));
  assert.equal(await page.locator(root).isVisible(), false);
});

test("drag, player fullscreen, exit and recenter use the video rectangle", async t => {
  const page = await fixture(t);
  await page.evaluate(c => {activate(); emit(c);}, caption);
  await page.locator(".pansub-box").hover();
  const status = page.locator(".pansub-status-group");
  await status.waitFor({state:"visible"});
  await status.hover();
  await page.mouse.down();
  await page.mouse.move(620, 200, {steps:6});
  await page.mouse.up();
  const pos = () => page.locator(root).evaluate(el => {
    const r = el.getBoundingClientRect(), v = document.querySelector("video").getBoundingClientRect();
    return [(v.bottom - r.bottom) / v.height, r.width / v.width];
  });
  const [ratio] = await pos();
  assert.ok(ratio > .16);
  await page.evaluate(() => player.requestFullscreen());
  await page.waitForFunction(() => document.fullscreenElement === player &&
    document.querySelector("pansub-player").offsetWidth === player.offsetWidth);
  const [fs, width] = await pos();
  assert.ok(Math.abs(ratio - fs) < .005);
  assert.ok(Math.abs(width - .9) < .005);
  await page.evaluate(() => document.exitFullscreen());
  await page.waitForFunction(() => !document.fullscreenElement &&
    document.querySelector("pansub-player").offsetWidth === player.offsetWidth);
  assert.ok(Math.abs(ratio - (await pos())[0]) < .005);
  await page.locator(".pansub-box").hover();
  await page.locator('button[title="恢复底部居中默认位置"]').click();
  assert.ok((await pos())[0] < .05);
});

for (const host of ["x.com", "example.org"]) test(host + " video-only fullscreen uses a removable native cue, never DOM under video", async t => {
  const page = await fixture(t,host);
  await page.evaluate(c => {activate(); emit(c);}, caption);
  await page.evaluate(() => document.querySelector("video").requestFullscreen());
  await page.waitForFunction(() => document.querySelector("video").textTracks[0]?.mode === "showing");
  assert.equal(await page.locator("video " + root).count(), 0);
  assert.match(await page.evaluate(() => document.querySelector("video").textTracks[0].cues[0].text), /visual direction/);
  await page.evaluate(() => document.exitFullscreen());
  await page.locator(root).waitFor({state:"visible"});
  await page.waitForFunction(() => !document.fullscreenElement && document.querySelector("video").textTracks[0].mode === "disabled");
  assert.equal(await page.evaluate(() => document.querySelector("video").textTracks[0].mode), "disabled");
});

test("X bridge observes only selected native tracks, leaves fetch, XHR and history alone", async t => {
  const page = await fixture(t);
  const result = await page.evaluate(async () => {
    const v = document.querySelector("video");
    const tt = v.addTextTrack("captions", "English", "en");
    tt.mode = "hidden";
    tt.addCue(new VTTCue(72542, 72545, "now"));
    const settings = {subtitleSource:"native",sourceLanguage:"en",translationEnabled:false};
    const probe = await PanSubTimeline.probe(settings);
    let shown;
    const ok = PanSubTimeline.start(probe.source, probe.videoId, t => shown = t.current?.text);
    const first = shown;
    v.currentTime = NaN;
    await new Promise(resolve => setTimeout(resolve,150));
    PanSubTimeline.stop();
    return {ok, first, cleared:!shown, hooks:orig.every((fn,i) => fn === [fetch, XMLHttpRequest.prototype.open, history.pushState][i]),
      persisted:messages.some(m => m.type === "GET_TRANSLATION_CACHE")};
  });
  assert.deepEqual(result, {ok:true,first:"now",cleared:true,hooks:true,persisted:false});
});

for (const host of ["www.youtube.com","www.bilibili.com","example.org"]) {
  test(host + " keeps standard docking and history", async t => {
    const page = await fixture(t, host, "/watch?v=abc");
    await page.evaluate(c => {
      player.className = "html5-video-player";
      activate(); emit(c); emit({...c,id:2});
    }, caption);
    assert.equal(await page.locator("#player > .pansub-docked").count(), 1);
    assert.equal(await page.locator(".pansub-segment").count(), 2);
    assert.equal(await page.locator("pansub-player").count(), 0);
  });
}

test("X WebCodecs delay follows the visible video and releases captions with decoded frames", async t => {
  const page = await fixture(t);
  await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 180;
    const ctx = canvas.getContext("2d");
    setInterval(() => {
      ctx.fillStyle = Date.now() % 2 ? "#aab" : "#abb";
      ctx.fillRect(0, 0, 320, 180);
    }, 32);
    const v = document.createElement("video");
    v.muted = true;
    v.srcObject = canvas.captureStream(24);
    player.querySelector("video").replaceWith(v);
    await v.play();
    const other = live(document.createElement("video"));
    other.style.cssText = "width:1200px;height:700px;top:1000px";
    document.body.prepend(other);
    activate({lookaheadEnabled:true,lookaheadDelaySec:.5,lookaheadAlign:"start"});
    emit({type:"final", id:42, text:"synced", speech_start_ms:Date.now()});
  });
  assert.equal(await page.locator(".pansub-segment").count(),0);
  await page.waitForFunction(() => messages.some(m => m.action === "start"));
  await page.locator(".pansub-segment").waitFor();
  assert.equal(await page.locator(".pansub-segment").textContent(),"synced");
  assert.equal(await page.locator("#player video + canvas.pansub-delay-canvas").count(),1);
  assert.ok(await page.evaluate(() => !messages.some(m => m.action === "fallback_realtime")));
  await page.evaluate(() => receive({type:"OVERLAY_STATE",active:false}, {}, () => {}));
  assert.equal(await page.locator(".pansub-delay-canvas").count(),0);
  assert.equal(await page.locator("#player video").evaluate(v => v.style.opacity),"");
});

for (const host of ["x.com", "example.org"]) test(host + " MSE pull reads only the selected blob even when another source appended last", async t => {
  const page = await fixture(t, host, "/home", true);
  const segments = await page.evaluate(async () => {
    const v = player.querySelector("video");
    v.currentTime = 0;
    for (const tag of [7, 9]) {
      const media = new MediaSource();
      const url = URL.createObjectURL(media);
      if (tag === 7) Object.defineProperty(v, "currentSrc", {value:url});
      const sb = media.addSourceBuffer("audio/webm");
      sb.appendBuffer(Uint8Array.of(0x1a,0x45,0xdf,0xa3,0x80,0x1f,0x43,0xb6,0x75,0x84,0xe7,0x81,0,tag));
    }
    return new Promise(resolve => {
      window.addEventListener("message", e => {
        if (e.data?.type === "media") resolve(e.data.segments.map(s => s.data.at(-1)));
      });
      window.postMessage({channel:"PANSUB_YT_BRIDGE",type:"pull"}, location.origin);
    });
  });
  assert.deepEqual(segments,[7]);
});

test("example.org direct HTTPS video never pulls MSE audio belonging to another player", async t => {
  const page = await fixture(t, "example.org", "/watch", true);
  const segments = await page.evaluate(async () => {
    const v = player.querySelector("video");
    v.currentTime = 0;
    Object.defineProperty(v, "currentSrc", { value: "https://cdn.example.org/main.mp4" });
    const media = new MediaSource();
    URL.createObjectURL(media);
    const sb = media.addSourceBuffer("audio/webm");
    sb.appendBuffer(Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x1f, 0x43, 0xb6, 0x75, 0x84, 0xe7, 0x81, 0, 9));
    return new Promise(resolve => {
      window.addEventListener("message", e => {
        if (e.data?.type === "media") resolve(e.data.segments.map(s => s.data.at(-1)));
      });
      window.postMessage({ channel: "PANSUB_YT_BRIDGE", type: "pull" }, location.origin);
    });
  });
  assert.deepEqual(segments, []);
});

test("native X timeline stops on SPA removal and probes again after delayed insertion", async t => {
  const page = await fixture(t);
  await page.evaluate(async () => {
    const send = chrome.runtime.sendMessage;
    const settings = {subtitleSource:"native", sourceLanguage:"en", translationEnabled:false};
    window.attachTrack = (v, text) => {
      const tt = v.addTextTrack("captions", "English", "en");
      tt.mode = "hidden";
      tt.addCue(new VTTCue(72542,72545,text));
    };
    chrome.runtime.sendMessage = async m => {
      if (m.type === "STOP_CAPTURE") receive({type:"OVERLAY_STATE",active:false}, {}, () => {});
      if (m.type === "START_PAGE_SESSION") {
        const probe = await new Promise(resolve => receive({type:"PROBE_PAGE",settings}, {}, resolve));
        if (!probe.source) throw Error("probe failed");
        return new Promise(resolve => receive({type:"OVERLAY_STATE",active:true,config:settings,...probe}, {}, resolve));
      }
      return send(m);
    };
    attachTrack(player.querySelector("video"), "first stream");
    await chrome.runtime.sendMessage({type:"START_PAGE_SESSION"});
  });
  assert.equal(await page.locator(".pansub-lines").textContent(), "first stream");
  await page.evaluate(() => {
    history.pushState({}, "", "/i/broadcasts/next");
    player.querySelector("video").remove();
  });
  await page.waitForFunction(() => messages.some(m => m.type === "STOP_CAPTURE"));
  await page.evaluate(() => {
    const v = live(document.createElement("video"));
    attachTrack(v, "next stream");
    player.appendChild(v);
  });
  await page.getByText("next stream", {exact:true}).waitFor({state:"visible"});
  assert.equal(await page.locator(".pansub-lines").textContent(), "next stream");
  assert.equal(await page.evaluate(() => messages.filter(m => m.type === "STOP_CAPTURE").length),1);
});

test("static feed fallback tracks scroll, compact line limits and short control clearance", async t => {
  const page = await fixture(t, "x.com", "/home");
  await page.addStyleTag({content:`
    #player {position:static;transform:none;width:320px;height:180px;margin-top:180px;}
    #player video {position:static}
    body {height:2000px}
  `});
  await page.evaluate(c => {
    activate(); emit({...c, translation:"句子".repeat(80), text:"source ".repeat(80)});
  }, caption);
  const layer = page.locator("body > pansub-player");
  await layer.waitFor();
  assert.equal(await layer.evaluate(el=>getComputedStyle(el).position),"fixed");
  assert.ok((await page.locator(root).boundingBox()).height < 60);
  await page.evaluate(() => scrollTo(0, 90));
  await page.waitForFunction(() => document.querySelector("pansub-player").getBoundingClientRect().top === 90);
  assert.equal(await page.locator(root).evaluate(el=>el.getBoundingClientRect().bottom),260);
});

test("X long capture follows displayed frames, holds one cue, exports sample time and falls back immediately", async t => {
  const page = await fixture(t);
  const config = {lookaheadEnabled:true,lookaheadDelaySec:30,translationEnabled:true};
  await page.evaluate(cfg => {
    // Only replace the codec clock and remote providers.
    window.wall = -Infinity;
    VideoDelayController.prototype.configure = function(sec) {
      this.delayMs = sec * 1000;
      window.controller = this;
    };
    VideoDelayController.prototype.getPlaybackWallMs = () => wall;
    activate(cfg);
    receive({type:"CAPTURE_BATCH_OPEN",batchId:"abc",delay:30});
  }, config);
  const emitted = [];
  const cap = new CaptureTimeline(config, async m => {
    if (m.type === "TRANSCRIBE_PCM_CHUNK") return { ok: true, cues: [{ startSec: 0, endSec: 3, text: "spoken words" }] };
    if (m.type === "RESEGMENT_TRANSLATE_BATCH") return { ok: true, cues: [
      { startSec: m.spans[0].startSec, endSec: m.spans[0].endSec, text: "spoken words", translation: "完整翻译" }
    ]};
    emitted.push(m);
    return { ok: true };
  }, message => { throw Error(message); });
  for (let i = 0; i < 30; i++) cap.feed(new Int16Array(1600).fill(3000), 1000 + i / 10);
  await new Promise(resolve => setTimeout(resolve, 10));
  cap.stop();
  await page.evaluate(msgs => {
    for (const m of msgs) receive({ ...m, batchId: "abc" });
  }, emitted);
  const line = page.locator(".pansub-segment");
  assert.equal(await line.count(),0);
  await page.evaluate(()=>window.wall=1000000);
  await line.waitFor({state:"visible"});
  assert.match(await line.textContent(),/完整翻译/);
  await page.evaluate(()=>window.wall=1004000);
  await page.waitForTimeout(120);
  assert.equal(await line.count(),1);
  await page.evaluate(()=>window.wall=1006000);
  await line.waitFor({state:"detached"});
  await page.locator(".pansub-box").hover();
  await page.locator('button[title="查看与导出双语记录"]').click();
  assert.match(await page.locator("#pansub-drawer").textContent(),/完整翻译/);
  await page.evaluate(()=>{
    URL.createObjectURL = blob=>{window.exported=blob;return "blob:test";};
    HTMLAnchorElement.prototype.click=()=>{};
  });
  await page.locator('button[title*=".srt"]').click();
  assert.match(await page.evaluate(()=>exported.text()),/00:00:00,000 --> 00:00:03,000\n完整翻译\nspoken words/);
  await page.evaluate(()=>{
    controller.fail("模拟视频编码失败");
    receive({type:"CAPTURE_BATCH_CUES",batchId:"abc",cues:[{startSec:1006,endSec:1010,offset:1000,text:"stale"}]});
    emit({type:"final",id:9,text:"live again"});
  });
  assert.ok(await page.evaluate(()=>messages.some(m=>m.action==="fallback_realtime")));
  assert.equal(await line.count(),1);
  assert.equal(await line.textContent(),"live again");
});

test("MSE live edge probes a past fragment, seeks once, respects user jump and rejected seek", async t => {
  const page=await fixture(t,"x.com","/i/broadcasts/dvr",true);
  const result=await page.evaluate(async()=>{
    const v=player.querySelector("video");
    const media=new MediaSource(), url=URL.createObjectURL(media);
    let pos=100,attempts=0,deny=false;
    const ranges={length:1,start:()=>0,end:()=>100};
    Object.defineProperties(v,{
      currentSrc:{value:url},seekable:{value:ranges},
      currentTime:{get:()=>pos,set:x=>{attempts++;if(!deny) pos=x;}},
    });
    window.OfflineAudioContext=class {
      async decodeAudioData(){return {numberOfChannels:1,length:48000,getChannelData:()=>new Float32Array(48000).fill(.2)};}
    };
    const sb=media.addSourceBuffer("audio/webm");
    sb.timestampOffset=70;
    sb.buffered=ranges;
    sb.appendBuffer(Uint8Array.of(0x1a,0x45,0xdf,0xa3,0x80,0x1f,0x43,0xb6,0x75,0x84,0xe7,0x81,0,7));
    const settings={subtitleSource:"mse",lookaheadEnabled:true,lookaheadDelaySec:30,pretranslateHorizonSec:60};
    const run=async()=>{
      const probe=await PanSubTimeline.probe(settings);
      if(probe.source!=="mse") throw Error("MSE probe failed");
      let timeline;
      PanSubTimeline.start(probe.source,probe.videoId,t=>timeline=t);
      timeline.tick();
      return timeline;
    };
    const timeline=await run();
    await new Promise(resolve=>setTimeout(resolve,400));
    timeline.tick();
    const jobs=messages.filter(m=>m.type==="TRANSCRIBE_PCM_CHUNK").map(m=>[m.startSec,m.endSec]);
    const initial=[attempts,pos];
    v.dispatchEvent(new Event("seeked"));
    pos=100;
    v.dispatchEvent(new Event("seeking"));
    v.dispatchEvent(new Event("seeked"));
    timeline.tick();
    const jump=[attempts,pos];
    timeline.ahead=0;
    timeline.rewindDvr();
    const manual=[attempts,pos];
    PanSubTimeline.stop();
    deny=true;pos=100;
    const rejected=await PanSubTimeline.probe(settings);
    const end=[attempts,pos,rejected.source];
    PanSubTimeline.stop();
    deny=false;
    Object.defineProperty(v,"duration",{value:100});
    const replay=await PanSubTimeline.probe(settings);
    if(replay.source) throw Error("historical PCM must not enable MSE");
    const finite=[attempts,pos];
    PanSubTimeline.stop();
    return {jobs,initial,jump,manual,end,finite};
  });
  assert.deepEqual(result,{jobs:[[70,73]],initial:[1,70],jump:[1,100],manual:[2,70],end:[3,100,null],finite:[3,100]});
});

test("native timeline starts with a burst then uses the shared 60s budget and keeps preview for the following batch", async t => {
  const page = await fixture(t);
  const batches = await page.evaluate(async () => {
    const v=player.querySelector("video");
    v.currentTime=0;
    const tt=v.addTextTrack("captions","English","en");
    tt.mode="hidden";
    for(let i=0;i<45;i++) tt.addCue(new VTTCue(i*2,i*2+2,"sentence "+i));
    const requests=[];
    const send=chrome.runtime.sendMessage;
    chrome.runtime.sendMessage=async m=>{
      if(m.type!=="RESEGMENT_TRANSLATE_BATCH") return send(m);
      requests.push([m.spans[0].startSec,m.spans.at(-1).endSec,m.preview.length]);
      return {ok:true,cues:m.spans.map(s=>({...s,translation:"译文"}))};
    };
    const probe=await PanSubTimeline.probe({subtitleSource:"native",sourceLanguage:"en",
      translationEnabled:true,pretranslateHorizonSec:60});
    let timeline;
    PanSubTimeline.start(probe.source,probe.videoId,t=>timeline=t);
    await Promise.resolve();
    await timeline.runTranslation(0);
    await timeline.runTranslation(0);
    if(requests.length!==2) throw Error("Incomplete batch at rolling horizon was not held");
    await timeline.runTranslation(28);
    PanSubTimeline.stop();
    return requests;
  });
  assert.deepEqual(batches[0],[0,4,0]);
  assert.deepEqual(batches[1],[4,40,6]);
  assert.equal(batches[2][0],40);
});

test("rolling native and MSE horizons hold small tails, refill whole batches and flush EOF", async t=>{
  const page=await fixture(t,"example.org","/lesson");
  const result=await page.evaluate(async()=>{
    const v=player.querySelector("video");
    v.currentTime=0;
    Object.defineProperty(v,"duration",{value:710,configurable:true});
    const tt=v.addTextTrack("captions","Japanese","ja");
    tt.mode="hidden";
    tt.addCue(new VTTCue(0,2,"始めましょう。"));
    const settings={subtitleSource:"native",sourceLanguage:"ja",translationEnabled:false,pretranslateHorizonSec:45};
    const probe=await PanSubTimeline.probe(settings);
    let tl;
    PanSubTimeline.start(probe.source,probe.videoId,x=>tl=x);
    clearInterval(tl.timer);
    const batches=[];
    chrome.runtime.sendMessage=async m=>{
      if(m.type!=="RESEGMENT_TRANSLATE_BATCH") return {};
      batches.push([m.spans.length,m.preview.length]);
      return {ok:true,cues:m.spans.map(s=>({...s,translation:"译文"}))};
    };
    tl.settings.translationEnabled=true;
    tl.live=false;
    const row=i=>({text:"僕の母です。",language:"ja",startSec:2*i,endSec:2*i+2});
    // Simulate a track served in increments: raw.size alone cannot indicate EOF.
    tl.immediateTransBurst=false;
    tl.raw.clear();
    for(let i=0;i<70;i++){
      tl.raw.set(i,row(i+21));
      await tl.runTranslation(i*2);
    }
    const native=batches.splice(0);
    tl.raw.clear();tl.cache.covered=[];
    for(let i=0;i<355;i++) tl.raw.set(i,row(i));
    tl.immediateTransBurst=true;
    for(let now=0;now<140;now+=2) await tl.runTranslation(now);
    const full=batches.splice(0);
    tl.source="mse";tl.ahead=45;tl.raw.clear();tl.cache.covered=[];
    for(let i=0;i<70;i++){
      tl.raw.set(i,row(i+21));
      await tl.runTranslation(i*2);
    }
    const mse=batches.splice(0);
    tl.raw.clear();tl.cache.covered=[];
    tl.raw.set(0,row(354));
    tl.decodedEnd=710;
    await tl.runTranslation(680);
    const eof=batches.splice(0);
    tl.raw.clear();tl.raw.set(0,row(1));
    await tl.runTranslation(1);
    const urgent=batches.splice(0);
    tl.immediateAsrBurst=false;
    tl.jobs=[];tl.audio=[];
    for(let i=0;i<42;i++){
      tl.audio.push({startSec:10+i,pcm:new Int16Array(16000).fill(1000)});
      tl.schedule(0);
    }
    const jobs=tl.jobs.map(j=>j.pcm.length/16000);
    tl.schedule(50);
    const drain=tl.jobs.at(-1).pcm.length/16000;
    PanSubTimeline.stop();
    return {native,full,mse,eof,urgent,jobs,drain};
  });
  assert.deepEqual(result.full[0],[2,0]);
  t.diagnostic(JSON.stringify(result));
  for(const batches of [result.native,result.mse,result.full.slice(1)]){
    assert.ok(batches.length>=3 && batches.length<8,JSON.stringify(batches));
    assert.ok(batches.every(([n,p])=>n>=10 && p>0));
  }
  assert.deepEqual(result.eof,[[1,0]]);
  assert.deepEqual(result.urgent,[[1,0]]);
  assert.deepEqual(result.jobs,[20,20]);
  assert.equal(result.drain,2);
});

test("YouTube chooses a usable Japanese ASR track when the manual timedtext body is empty", async t=>{
  const page=await fixture(t,"www.youtube.com","/watch?v=demoVid0001");
  let requests=0;
  await page.route("**/api/timedtext*",r=>{
    requests++;
    const alt=new URL(r.request().url()).searchParams.has("kind");
    return r.fulfill({status:200,contentType:"application/json",body:alt?JSON.stringify({events:[
      {tStartMs:0,dDurationMs:3000,segs:[{utf8:"始めましょう。"}]}
    ]}):""});
  });
  const result=await page.evaluate(async()=>{
    player.id="movie_player";
    movie_player.querySelector("video").currentTime=0;
    const baseUrl=location.origin+"/api/timedtext?v=demoVid0001&lang=ja";
    movie_player.getPlayerResponse=()=>({captions:{playerCaptionsTracklistRenderer:{captionTracks:[
      {languageCode:"ja",vssId:".ja",baseUrl},{languageCode:"ja",vssId:"a.ja",kind:"asr",baseUrl:baseUrl+"&kind=asr"}
    ]}}});
    const probe=await PanSubTimeline.probe({subtitleSource:"auto",sourceLanguage:"auto"});
    let text;
    if(probe.source) PanSubTimeline.start(probe.source,probe.videoId,tl=>text=tl.current?.text);
    PanSubTimeline.stop();
    return [probe.source,text];
  });
  assert.deepEqual(result,["native","始めましょう。"]);
  assert.equal(requests,2);
});

test("YouTube SPA source reuse retains decoder init but never returns old video packets",async t=>{
  const page=await fixture(t,"www.youtube.com","/watch?v=first",true);
  const result=await page.evaluate(async()=>{
    player.id="movie_player";
    const v=movie_player.querySelector("video");
    v.currentTime=0;
    const media=new MediaSource();
    Object.defineProperty(v,"currentSrc",{value:URL.createObjectURL(media)});
    const sb=media.addSourceBuffer("audio/webm");
    const pull=()=>new Promise(resolve=>{
      function receive({data}){
        if(data?.type!=="media")return;
        removeEventListener("message",receive);
        resolve([data.videoId,data.segments.map(s=>s.data.at(-1))]);
      }
      addEventListener("message",receive);
      postMessage({channel:"PANSUB_YT_BRIDGE",type:"pull"},location.origin);
    });
    const cluster=tag=>[0x1f,0x43,0xb6,0x75,0x84,0xe7,0x81,0,tag];
    sb.appendBuffer(Uint8Array.of(0x1a,0x45,0xdf,0xa3,0x80,...cluster(7)));
    const first=await pull();
    history.pushState({},"","/watch?v=second");
    const empty=await pull();
    sb.appendBuffer(Uint8Array.of(...cluster(8)));
    return [first,empty,await pull()];
  });
  assert.deepEqual(result,[["first",[7]],["second",[]],["second",[8]]]);
});

test("YouTube waits for late MSE init and the first complete playable fragment", async t=>{
  const page=await fixture(t,"www.youtube.com","/watch?v=demoVid0001",true);
  const source=await page.evaluate(async()=>{
    player.id="movie_player";
    const v=movie_player.querySelector("video");
    v.currentTime=0;
    const media=new MediaSource();
    Object.defineProperty(v,"currentSrc",{value:URL.createObjectURL(media)});
    const sb=media.addSourceBuffer("audio/webm");
    window.OfflineAudioContext=class {
      async decodeAudioData(){return {numberOfChannels:1,length:16000,getChannelData:()=>new Float32Array(16000)};}
    };
    setTimeout(()=>sb.appendBuffer(Uint8Array.of(0x1a,0x45,0xdf,0xa3,0x80,0x1f,0x43,0xb6,0x75,0x84,0xe7,0x81,0,7)),3100);
    const probe=await PanSubTimeline.probe({subtitleSource:"auto",sourceLanguage:"auto"});
    PanSubTimeline.stop();
    return probe.source;
  });
  assert.equal(source,"mse");
});

async function unpackedExtension(t) {
  const dir = path("").replace(/\/$/, "");
  const ctx = await chromium.launchPersistentContext("", {
    channel:"chromium", headless:true,
    args:[`--load-extension=${dir}`, `--disable-extensions-except=${dir}`, "--mute-audio", "--autoplay-policy=no-user-gesture-required"],
  });
  t.after(() => ctx.close());
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker");
  return {ctx,worker};
}

test("unpacked MV3 extension runs native captions in two Chromium tabs and stops only the selected tab", async t => {
  const {ctx,worker} = await unpackedExtension(t);
  const cfg = Object.assign(buildDefaultStore(), {
    translationEnabled:false, subtitleSource:"native", sourceLanguage:"ja", videoDubbingEnabled:false,
  });
  await worker.evaluate(async store => {
    await chrome.storage.local.set({configStore:store});
  }, cfg);
  await ctx.route("https://example.org/**", route => route.fulfill({contentType:"text/html",
    body:'<!doctype html><div style="position:relative;width:800px;height:450px"><video width="800" height="450"></video></div>'}));
  const pages = [await ctx.newPage(), await ctx.newPage()];
  const lines = ["始めましょう。","僕の母です。"];
  for (const [i, page] of pages.entries()) {
    page.setDefaultTimeout(5000);
    await page.goto("https://example.org/watch-" + i);
    await page.evaluate(text => {
      const v = document.querySelector("video");
      Object.defineProperties(v, {paused:{value:false}, duration:{value:120}, currentTime:{value:1}, readyState:{value:4}});
      const tt = v.addTextTrack("captions", "Japanese", "ja");
      tt.mode = "hidden";
      tt.addCue(new VTTCue(0, 4, text));
    }, lines[i]);
    await page.locator(".pansub-float-btn").click();
    await page.getByText(lines[i], {exact:true}).first().waitFor();
  }
  const panel = await ctx.newPage();
  await panel.goto(new URL("popup.html", worker.url()).href);
  const states = await panel.evaluate(async () => {
    const [a,b] = (await chrome.tabs.query({url:"https://example.org/*"})).sort((a,b) => a.url.localeCompare(b.url));
    const state = async tab => (await chrome.runtime.sendMessage({type:"GET_STATE",tabId:tab.id})).state.capturing;
    const before = [await state(a), await state(b)];
    await chrome.runtime.sendMessage({type:"STOP_CAPTURE",tabId:b.id});
    return [before, [await state(a), await state(b)]];
  });
  assert.deepEqual(states, [[true,true],[true,false]]);
  assert.ok(await pages[0].getByText(lines[0], {exact:true}).first().isVisible());
  await pages[1].getByText(lines[1], {exact:true}).first().waitFor({state:"hidden"});
});

test("two Chromium AudioWorklet pipelines route independent PCM and survive closing one source", async t => {
  const {ctx,worker} = await unpackedExtension(t);
  const cfg = Object.assign(buildDefaultStore(), {
    runMode:"local", subtitleSource:"capture", sourceLanguage:"ja",
    translationEnabled:false, lookaheadEnabled:false, lookaheadDelaySec:0,
  });
  await worker.evaluate(async store => {
    await chrome.storage.local.set({configStore:store,backendToken:"test"});
    // Open the actual extension document as a visible page to instrument its inputs.
    chrome.runtime.getContexts = async () => [{}];
  }, cfg);
  const off = await ctx.newPage();
  off.setDefaultTimeout(6000);
  await off.goto(new URL("offscreen.html", worker.url()).href);
  await off.evaluate(() => {
    window.inputs = {};
    window.sockets = [];
    navigator.mediaDevices.getUserMedia = async constraints => {
      const key = constraints.audio.mandatory.chromeMediaSourceId;
      const ctx = new AudioContext(), osc = ctx.createOscillator(), out = ctx.createMediaStreamDestination();
      osc.frequency.value = key === "one" ? 350 : 700;
      osc.connect(out);
      osc.start();
      inputs[key] = {ctx,track:out.stream.getAudioTracks()[0]};
      return out.stream;
    };
    window.WebSocket = class {
      static OPEN = 1;
      readyState = 1;
      frames = 0;
      constructor(url, protocols) { this.url=url; this.protocols=protocols; sockets.push(this); }
      send(pcm) {
        if (!(pcm instanceof ArrayBuffer) || pcm.byteLength !== 3200) return;
        if (!new Int16Array(pcm).some(v=>v)) return;
        this.frames++;
      }
      close() { this.readyState=3; }
    };
  });
  const panel = await ctx.newPage();
  await panel.goto(new URL("popup.html",worker.url()).href);
  const pages = [await ctx.newPage(), await ctx.newPage()];
  for (const [i,page] of pages.entries()) {
    await page.route("**/*",r=>r.fulfill({contentType:"text/html",
      body:'<!doctype html><div style="position:relative;width:800px;height:450px"><video width="800" height="450"></video></div>'}));
    await page.goto("https://example.org/audio-" + i);
    await page.bringToFront();
    await page.locator(".pansub-float-btn").waitFor({state:"attached",timeout:5000});
    const result = await panel.evaluate(async streamId => {
      const [{id}] = await chrome.tabs.query({active:true,currentWindow:true});
      const response = await chrome.runtime.sendMessage({type:"START_CAPTURE",streamId,tabId:id});
      return {ok:response.ok,error:response.error};
    }, i ? "two" : "one");
    assert.ok(result.ok,result.error);
  }
  await off.waitForFunction(()=>sockets.length===2 && sockets.every(s=>s.frames>0));
  assert.ok(await off.evaluate(()=>sockets.every(s=>s.url.includes("language=ja&translate=false"))));
  assert.ok(await off.evaluate(()=>sockets.every(s=>!s.url.includes("test") &&
    s.protocols.join(",")==="precue.audio.v1,precue.auth.74657374")));
  const frames = await off.evaluate(()=>sockets[1].frames);
  await pages[0].close();
  await off.waitForFunction(n => inputs.one.track.readyState==="ended" && sockets[1].frames > n,frames);
  assert.deepEqual(await off.evaluate(()=>sockets.map(s=>s.readyState)),[3,1]);
  await pages[1].bringToFront();
  // Reload the popup in the background so its initial query selects the active source.
  await panel.reload();
  await panel.waitForFunction(()=>document.getElementById("toggleBtn").textContent==="停止识别",null,{timeout:5000});
  await off.evaluate(() => sockets[1].onmessage({ data: JSON.stringify({
    type:"final", id:77, text:"last utterance", translation:"最后一句", timestamp:123
  }) }));
  await pages[1].getByText("最后一句", {exact:true}).first().waitFor({timeout:3000});
  await panel.locator("#toggleBtn").click();
  await off.waitForFunction(()=>inputs.two.track.readyState==="ended" && sockets[1].readyState===3);
  const history = await worker.evaluate(async () => Object.values((await chrome.storage.local.get("translationCacheV1")).translationCacheV1 || {}));
  assert.ok(history.some(entry => entry.source === "capture" && entry.polished.at(-1).text === "last utterance"));
});

test("synthetic overlay clicks are ignored", async t=>{
  const page=await fixture(t);
  await page.evaluate(c=>{activate();emit(c);},caption);
  await page.locator('button[title="查看与导出双语记录"]').evaluate(b=>b.click());
  assert.equal(await page.locator("#pansub-drawer").isVisible(),false);
});

test("late successful translation after a seek cannot repopulate the timeline", async t=>{
  const page=await fixture(t,"example.org","/lesson");
  const saved=await page.evaluate(async()=>{
    const v=player.querySelector("video");
    v.currentTime=0;
    const tt=v.addTextTrack("captions","English","en");
    tt.mode="hidden";
    for(let i=0;i<10;i++)tt.addCue(new VTTCue(i*2,i*2+2,"sentence "+i));
    const probe=await PanSubTimeline.probe({subtitleSource:"native",sourceLanguage:"en",
      translationEnabled:false,translationModel:"test",pretranslateHorizonSec:45});
    let tl,release;
    PanSubTimeline.start(probe.source,probe.videoId,x=>tl=x);
    clearInterval(tl.timer);
    await new Promise(r=>setTimeout(r,0));
    chrome.runtime.sendMessage=async m=>m.type==="RESEGMENT_TRANSLATE_BATCH" ?
      new Promise(resolve=>{release=()=>resolve({ok:true,cues:[{...m.spans[0],translation:"旧译文"}]})}) : {};
    tl.settings.translationEnabled=true;
    const request=tl.runTranslation(0);
    v.currentTime=80;
    v.dispatchEvent(new Event("seeking"));
    release();
    await request;
    PanSubTimeline.stop();
    return [tl.cache.polished.length,tl.cache.covered.length];
  });
  assert.deepEqual(saved,[0,0]);
});

test("installed settings persist defaults and trace viewer handles untrusted text and failed clear", async t=>{
  const {ctx,worker}=await unpackedExtension(t);
  const page=await ctx.newPage();
  page.setDefaultTimeout(4000);
  const errors=[];
  page.on("pageerror",err=>errors.push(err.message));
  await page.goto(new URL("options.html",worker.url()).href);
  await page.locator("#sourceLanguage").selectOption("ja");
  assert.equal(await page.locator("#traceBodyEnabled").isChecked(),false);
  assert.equal(await page.locator("#autoStartEnabled").isChecked(),false);
  await page.locator('label[for="traceBodyEnabled"] .switch-track').click();
  await page.locator("#saveAllBtn").click();
  await page.locator("#globalToast").waitFor();
  assert.match(await page.locator("#globalToast").textContent(),/默认配置/);
  assert.equal(await worker.evaluate(async()=>(await chrome.storage.local.get("configStore")).configStore.traceBodyEnabled),true);
  assert.equal(await worker.evaluate(async()=>(await chrome.storage.local.get("configStore")).configStore.sourceLanguage),"ja");
  await worker.evaluate(async()=>chrome.storage.local.set({llmTraces:[{
    id:"fixture",kind:"single_translate",status:"ok",ts:Date.now(),durationMs:100,meta:{videoId:"<strong>demo</strong>"},
    contextHistory:[],input:"example",rawOutput:"example"
  }]}));
  await page.goto(new URL("traces.html",worker.url()).href);
  await page.locator(".trace-row").waitFor();
  assert.match(await page.locator("#dMetaRow").textContent(),/<strong>demo<\/strong>/);
  assert.equal(await page.locator("#dMetaRow strong").count(),0);
  assert.match(await page.locator("#bodyMode").textContent(), /已开启/);
  const settings = await ctx.newPage();
  await settings.goto(new URL("options.html", worker.url()).href);
  await settings.waitForFunction(() => document.querySelector("#traceBodyEnabled").checked);
  await settings.locator('label[for="traceBodyEnabled"] .switch-track').click();
  await settings.locator("#saveAllBtn").click();
  await page.waitForFunction(() => document.querySelector("#bodyMode").textContent.includes("正文已关闭"));
  assert.equal(await worker.evaluate(async () => (await chrome.storage.local.get("llmTraces")).llmTraces[0].input), "");
  assert.ok(await worker.evaluate(async () => Boolean(await chrome.alarms.get("precue-trace-expiry"))));
  await settings.close();
  await page.evaluate(()=>{
    const orig=chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage=m=>m.type==="CLEAR_TRACES"?Promise.resolve({ok:false}):orig(m);
    window.alert=msg=>window.lastAlert=msg;
  });
  await page.locator("#clearBtn").click();
  await page.waitForFunction(()=>window.lastAlert?.includes("失败"));
  assert.equal(await page.locator(".trace-row").count(),1);
  await page.reload();
  await page.locator(".trace-row").waitFor();
  await page.locator("#clearBtn").click();
  await page.locator(".trace-row").waitFor({state:"detached"});
  assert.deepEqual(errors,[]);
});

test("stopping a subtitle probe cancels the outstanding HLS segment and stops the queue",async t=>{
  const page=await fixture(t,"example.org","/lesson");
  let release;
  const gate=new Promise(r=>{release=r});
  const segments=[];
  await page.route("**/*.m3u8",r=>r.fulfill({contentType:"application/vnd.apple.mpegurl",
    body:"#EXTM3U\n#EXTINF:3,\nfirst.vtt\n#EXTINF:3,\nsecond.vtt\n#EXT-X-ENDLIST"}));
  await page.route("**/*.vtt",async r=>{
    segments.push(r.request().url());
    await gate;
    await r.fulfill({contentType:"text/vtt",body:"WEBVTT\n\n00:00:00.000 --> 00:00:03.000\nexample"}).catch(()=>{});
  });
  try {
    const started=page.waitForRequest("**/first.vtt");
    await page.evaluate(()=>{
      const track=document.createElement("track");
      track.src="/subtitles.m3u8";
      track.kind="subtitles";
      track.srclang="en";
      player.querySelector("video").append(track);
      window.postMessage({channel:"PANSUB_YT_BRIDGE",type:"probe",source:"native",language:"en"},location.origin);
    });
    await started;
    const failed=page.waitForEvent("requestfailed",{predicate:r=>r.url().endsWith("first.vtt")});
    await page.evaluate(()=>window.postMessage({channel:"PANSUB_YT_BRIDGE",type:"stop"},location.origin));
    await failed;
    assert.equal(segments.length,1);
  } finally { release(); }
});

test("installed stale Popup preserves parallel Options edits and reads only the active endpoint's models", async (t) => {
  const { ctx, worker } = await unpackedExtension(t);
  const cfg = buildDefaultStore();
  cfg.providers.openai = { model: "endpoint-model", baseUrl: "https://example.test/Case", apiKey: "first-key" };
  cfg.lookaheadEnabled = false;
  await worker.evaluate(
    async (configStore) =>
      chrome.storage.local.set({
        configStore,
        cachedModelsByPreset: {
          openai: ["legacy"],
          "openai:https://example.test/Case": ["endpoint-model", "second-model"],
        },
      }),
    cfg
  );
  const popup = await ctx.newPage();
  await popup.goto(new URL("popup.html", worker.url()).href);
  await popup.waitForFunction(() => document.querySelector("#translationModel").value === "endpoint-model");
  const options = await ctx.newPage();
  await options.goto(new URL("options.html", worker.url()).href);
  await options.waitForFunction(() => document.querySelector("#openaiApiKey").value === "first-key");
  for (const [page, selector] of [
    [popup, "#modelPicker"],
    [options, "#openaiModelPicker"],
  ]) {
    const ids = await page.locator(selector).evaluate((el) => [...el.options].map((o) => o.value));
    assert.ok(ids.includes("second-model"));
    assert.ok(!ids.includes("legacy"));
  }
  await options.locator("#glossaryPrompt").fill("concurrent glossary");
  await options.locator("#openaiApiKey").fill("replacement-key");
  await options.locator("#saveAllBtn").click();
  await options.locator("#dirtyBadge").waitFor({ state: "hidden" });
  await popup.bringToFront();
  await popup.evaluate(() => {
    document.querySelector("#translationModel").value = "second-model";
    document.querySelector("#saveBtn").click();
  });
  await popup.getByText("配置已保存！").waitFor();
  const saved = await worker.evaluate(async () => (await chrome.storage.local.get("configStore")).configStore);
  assert.equal(saved.providers.openai.model, "second-model");
  assert.equal(saved.providers.openai.apiKey, "replacement-key");
  assert.equal(saved.glossaryPrompt, "concurrent glossary");
  assert.equal(saved.lookaheadDelaySec, cfg.lookaheadDelaySec);
});

test("YouTube MSE bridge keeps first cluster after init when player registers updateend first, recovers seek after partial tail, and tolerates small A/V buffer offset", async (t) => {
  const page = await fixture(t, "www.youtube.com", "/watch?v=seekbug1", true);
  const result = await page.evaluate(async () => {
    player.id = "movie_player";
    const v = movie_player.querySelector("video");
    v.currentTime = 0;
    const media = new MediaSource();
    const url = URL.createObjectURL(media);
    Object.defineProperty(v, "currentSrc", { value: url, configurable: true });
    const sb = media.addSourceBuffer('audio/webm; codecs="opus"');
    const ranges = { length: 1, start: () => 0, end: () => 20 };
    sb.buffered = ranges;

    const pull = () =>
      new Promise((resolve) => {
        const onMsg = (e) => {
          if (e.data?.channel === "PANSUB_YT_BRIDGE" && e.data?.type === "media") {
            removeEventListener("message", onMsg);
            resolve({
              ahead: e.data.bufferedAheadSec,
              segs: (e.data.segments || []).map((s) => ({ startSec: s.startSec, tag: s.data.at(-1), len: s.data.length })),
            });
          }
        };
        addEventListener("message", onMsg);
        postMessage({ channel: "PANSUB_YT_BRIDGE", type: "pull", horizon: 45, seen: [] }, location.origin);
      });

    const ebmlInit = Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3, 0x80);
    const makeCluster = (sec, tag, pad = 0) => {
      const ms = Math.round(sec * 1000);
      const body = new Uint8Array(6 + pad);
      body[0] = 0xe7;
      body[1] = 0x83; // 3-byte timestamp (supports >65s like 526s = 526000ms)
      body[2] = (ms >> 16) & 0xff;
      body[3] = (ms >> 8) & 0xff;
      body[4] = ms & 0xff;
      body[5 + pad] = tag;
      const len = body.length;
      const out = new Uint8Array(4 + 3 + len);
      out.set([0x1f, 0x43, 0xb6, 0x75, 0x20 | ((len >> 16) & 0x1f), (len >> 8) & 0xff, len & 0xff]);
      out.set(body, 7);
      return out;
    };

    // 1. Player registers its own updateend listener FIRST (just like YouTube!), chaining init -> cluster1 synchronously
    const chain = [ebmlInit, makeCluster(0, 11)];
    sb.addEventListener("updateend", () => {
      if (chain.length) sb.appendBuffer(chain.shift());
    });
    sb.appendBuffer(chain.shift());
    await new Promise((r) => setTimeout(r, 30));
    const initial = await pull();

    // 2. Append an incomplete Cluster at t=20s (simulating streaming abort/seek without sb.abort()),
    // then seek to t=526s with audio buffer starting at 526.6s (0.6s A/V offset) and re-append init -> cluster(526) chained in updateend!
    sb.appendBuffer(makeCluster(20, 22, 400).subarray(0, 100));
    await new Promise((r) => setTimeout(r, 20));
    v.currentTime = 526;
    sb.buffered = { length: 1, start: () => 526.6, end: () => 560 };
    // Append fresh 526s cluster directly after stale partial tail (no sb.abort)
    sb.appendBuffer(makeCluster(526, 33, 60));
    await new Promise((r) => setTimeout(r, 30));
    const afterSeekNoAbort = await pull();

    // 3. ABR re-init at t=600s chained synchronously in player's updateend -> cluster(600)
    v.currentTime = 600;
    sb.buffered = { length: 1, start: () => 600, end: () => 630 };
    chain.push(ebmlInit, makeCluster(600, 44, 60));
    sb.appendBuffer(chain.shift());
    await new Promise((r) => setTimeout(r, 30));
    const afterAbrReinit = await pull();

    return { initial, afterSeekNoAbort, afterAbrReinit };
  });

  assert.deepEqual(
    result.initial.segs.map((s) => s.tag),
    [11],
    "First cluster chained in player updateend after init must not be dropped"
  );
  assert.deepEqual(
    result.afterSeekNoAbort.segs.map((s) => [s.startSec, s.tag]),
    [[526, 33]],
    "Fresh seeked cluster must survive stale partial tail and 0.6s A/V buffer offset"
  );
  assert.deepEqual(
    result.afterAbrReinit.segs.map((s) => [s.startSec, s.tag]),
    [[600, 44]],
    "First cluster chained after ABR re-init on seek must not be dropped"
  );
});

test("YouTube peekMeta detects Chinese CC tracklist/active selection without baseUrl and ignores stale video_id", async (t) => {
  const page = await fixture(t, "www.youtube.com", "/watch?v=ytzh001", false);
  const res = await page.evaluate(async () => {
    player.id = "movie_player";
    const peek = () =>
      new Promise((resolve) => {
        const onMsg = (e) => {
          if (e.data?.channel === "PANSUB_YT_BRIDGE" && e.data?.type === "meta") {
            removeEventListener("message", onMsg);
            resolve(e.data.tracks || []);
          }
        };
        addEventListener("message", onMsg);
        postMessage({ channel: "PANSUB_YT_BRIDGE", type: "peekMeta" }, location.origin);
      });

    // 1. Tracklist entry for current video without baseUrl (modern YouTube player.getOption shape)
    movie_player.getVideoData = () => ({ video_id: "ytzh001" });
    movie_player.getOption = (mod, opt) => {
      if (mod === "captions" && opt === "tracklist") {
        return [
          { languageCode: "en", kind: "asr" },
          { languageCode: "zh-Hans", kind: "" },
        ];
      }
      return undefined;
    };
    const withZhTracklist = await peek();

    // 2. Active track with Chinese translationLanguage selected by user
    movie_player.getOption = (mod, opt) => {
      if (mod === "captions" && opt === "track") {
        return { languageCode: "en", kind: "asr", translationLanguage: { languageCode: "zh-Hant" } };
      }
      return undefined;
    };
    const withZhActive = await peek();

    // 3. Stale player video_id must NOT leak Chinese tracklist onto the next SPA video
    movie_player.getVideoData = () => ({ video_id: "oldVideoId" });
    movie_player.getOption = (mod, opt) => {
      if (mod === "captions" && opt === "tracklist") return [{ languageCode: "zh-CN", kind: "" }];
      return undefined;
    };
    const stalePlayer = await peek();

    return { withZhTracklist, withZhActive, stalePlayer };
  });

  assert.equal(res.withZhTracklist.some((t) => t.languageCode === "zh-Hans"), true);
  assert.equal(res.withZhActive.some((t) => t.languageCode === "zh-Hant"), true);
  assert.equal(res.stalePlayer.some((t) => t.languageCode === "zh-CN"), false);
});

test("OverlayRoot renders overlapping cues as cinema dual-line dialogue without dimming row 0", async (t) => {
  const page = await fixture(t, "example.org", "/watch-dual", false);
  await page.evaluate(async () => {
    const v = document.querySelector("video");
    Object.defineProperties(v, {
      paused: { value: false, configurable: true },
      duration: { value: 120, configurable: true },
      currentTime: { value: 2, writable: true, configurable: true },
      readyState: { value: 4, configurable: true },
    });
    const tt = v.addTextTrack("captions", "English", "en");
    tt.mode = "hidden";
    tt.addCue(new VTTCue(0, 5, "You lied to me!"));
    tt.addCue(new VTTCue(1, 5, "I had no choice!"));
    tt.addCue(new VTTCue(8, 12, "Single narrator line."));

    const cfg = {
      translationEnabled: false,
      aiSegmentationEnabled: false,
      subtitleSource: "native",
      sourceLanguage: "en",
      videoDubbingEnabled: false,
    };
    const probe = await new Promise((r) => receive({ type: "PROBE_PAGE", settings: cfg }, {}, r));
    if (probe?.source !== "native") throw new Error("Expected native probe, got " + JSON.stringify(probe));
    await new Promise((r) =>
      receive({ type: "OVERLAY_STATE", active: true, source: "native", videoId: probe.videoId, config: cfg }, {}, r)
    );
  });

  await page.locator(".pansub-lines.pansub-dialogue-pair").waitFor();

  const dualState = await page.evaluate(() => {
    const lines = document.querySelector(".pansub-lines");
    const segs = Array.from(document.querySelectorAll(".pansub-segment"));
    const dashes = Array.from(document.querySelectorAll(".pansub-dialogue-dash")).map((el) => el.textContent);
    return {
      isPair: lines?.classList.contains("pansub-dialogue-pair"),
      textAlign: lines ? getComputedStyle(lines).textAlign : "",
      count: segs.length,
      olderCount: segs.filter((s) => s.classList.contains("pansub-older")).length,
      texts: segs.map((s) => s.textContent?.trim()),
      dashes,
    };
  });
  assert.equal(dualState.isPair, true);
  assert.equal(dualState.textAlign, "left");
  assert.equal(dualState.count, 2);
  assert.equal(dualState.olderCount, 0, "Neither active speaker line should be dimmed as older");
  assert.deepEqual(dualState.dashes, ["- ", "- "]);
  assert.deepEqual(dualState.texts, ["- You lied to me!", "- I had no choice!"]);

  // Advance to single-speaker section: returns to normal single centered line without dialogue dash
  await page.evaluate(() => {
    document.querySelector("video").currentTime = 9;
  });
  await page.getByText("Single narrator line.", { exact: true }).first().waitFor();
  const monoState = await page.evaluate(() => {
    const lines = document.querySelector(".pansub-lines");
    return {
      isPair: lines?.classList.contains("pansub-dialogue-pair"),
      textAlign: lines ? getComputedStyle(lines).textAlign : "",
      count: document.querySelectorAll(".pansub-segment").length,
      dashCount: document.querySelectorAll(".pansub-dialogue-dash").length,
    };
  });
  assert.equal(monoState.isPair, false);
  assert.equal(monoState.textAlign, "center");
  assert.equal(monoState.count, 1);
  assert.equal(monoState.dashCount, 0);
});

test("MSE video/mp2t demuxes audio and behind-live-edge DVR streams enter 0-wait MSE mode without falling back to tabCapture", async (t) => {
  const page = await fixture(t, "example.org", "/live-dvr", true);
  const res = await page.evaluate(async () => {
    // Build a valid 3-packet MPEG-TS buffer (PAT -> PMT -> AAC audio PES)
    const mkPkt = (pid, pusi, payload) => {
      const p = new Uint8Array(188).fill(0xff);
      p[0] = 0x47;
      p[1] = (pusi ? 0x40 : 0) | ((pid >> 8) & 0x1f);
      p[2] = pid & 0xff;
      p[3] = 0x10;
      p.set(payload, 4);
      return p;
    };
    const pat = mkPkt(
      0x0000,
      true,
      Uint8Array.of(0x00, 0x00, 0xb0, 0x0d, 0, 1, 0xc1, 0, 0, 0, 1, 0xe1, 0x00, 0, 0, 0, 0)
    );
    const pmt = mkPkt(
      0x0100,
      true,
      Uint8Array.of(
        0x00,
        0x02,
        0xb0,
        0x12,
        0,
        1,
        0xc1,
        0,
        0,
        0xe1,
        0x01,
        0xf0,
        0,
        0x0f,
        0xe1,
        0x01,
        0xf0,
        0,
        0,
        0,
        0,
        0
      )
    );
    const adts = Uint8Array.of(0xff, 0xf1, 0x50, 0x80, 0x01, 0x7f, 0xfc, 0x42, 0x42, 0x42, 0x42);
    const pes = new Uint8Array(9 + adts.length);
    pes.set([0x00, 0x00, 0x01, 0xc0, 0x00, adts.length + 3, 0x80, 0x00, 0x00], 0);
    pes.set(adts, 9);
    const audioPkt = mkPkt(0x0101, true, pes);
    const tsBuf = new Uint8Array(188 * 3);
    tsBuf.set(pat, 0);
    tsBuf.set(pmt, 188);
    tsBuf.set(audioPkt, 376);

    const v = document.querySelector("video");
    const media = new MediaSource();
    const url = URL.createObjectURL(media);
    // Simulate a live stream where user is 25s behind live edge (seekable 0..200, currentTime 175, ahead 0s right after seek)
    Object.defineProperties(v, {
      currentSrc: { value: url, configurable: true },
      duration: { value: Infinity, configurable: true },
      paused: { value: false, configurable: true },
      currentTime: { value: 175, writable: true, configurable: true },
      seekable: { value: { length: 1, start: () => 0, end: () => 200 }, configurable: true },
    });
    window.OfflineAudioContext = class {
      async decodeAudioData(buf) {
        return {
          numberOfChannels: 1,
          length: 16000,
          getChannelData: () => new Float32Array(16000).fill(0.2),
          byteLen: buf.byteLength,
        };
      }
    };
    const sb = media.addSourceBuffer("video/mp2t");
    sb.buffered = { length: 1, start: () => 170, end: () => 175 };
    sb.appendBuffer(tsBuf);
    await new Promise((r) => setTimeout(r, 30));

    const pullStarts = () =>
      new Promise((resolve) => {
        const onMessage = ({ data }) => {
          if (data?.channel !== "PANSUB_YT_BRIDGE" || data.type !== "media") return;
          removeEventListener("message", onMessage);
          resolve(data.segments.map((s) => s.startSec));
        };
        addEventListener("message", onMessage);
        postMessage({ channel: "PANSUB_YT_BRIDGE", type: "pull", horizon: 45, seen: [] }, location.origin);
      });
    const history = await pullStarts();
    for (let i = 0; i < 21; i++) {
      sb.appendBuffer(tsBuf);
      sb.buffered = { length: 1, start: () => 170, end: () => 176 + i };
      await Promise.resolve();
    }
    const starts = await pullStarts();
    const probe = await PanSubTimeline.probe({
      subtitleSource: "auto",
      sourceLanguage: "ja",
      lookaheadEnabled: false,
      lookaheadDelaySec: 0,
    });
    PanSubTimeline.stop();
    sb.remove(175, 196);
    v.currentTime = 196;
    sb.appendBuffer(tsBuf);
    sb.buffered = { length: 1, start: () => 196, end: () => 197 };
    await Promise.resolve();
    const afterRemove = await pullStarts();
    return { source: probe.source, starts, history, afterRemove };
  });
  assert.deepEqual(res.history, []);
  assert.deepEqual(res.afterRemove, [196]);
  assert.deepEqual(
    res.starts,
    Array.from({ length: 21 }, (_, i) => 175 + i)
  );
  assert.equal(res.source, "mse", "Behind-live-edge DVR stream with video/mp2t MSE must enter 0-wait MSE mode");
});

test("installed Popup serializes rapid toggle intents and preserves the key being typed", async (t) => {
  const { ctx, worker } = await unpackedExtension(t);
  const cfg = buildDefaultStore();
  cfg.translationEnabled = true;
  await worker.evaluate((configStore) => chrome.storage.local.set({ configStore }), cfg);
  const popup = await ctx.newPage();
  await popup.goto(new URL("popup.html", worker.url()).href);
  await popup.waitForFunction(() => document.querySelector("#webProvider").textContent.includes("openai"));
  await popup.evaluate(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    window.patches = [];
    chrome.runtime.sendMessage = async (m) => {
      if (m.type === "CONFIG_WRITE") {
        window.patches.push(m.delta);
        await new Promise((r) => setTimeout(r, 70));
      }
      return send(m);
    };
    const box = document.querySelector("#translationEnabled");
    box.click();
    box.click();
    document.querySelector("#openaiApiKey").value = "still-editing";
  });
  await popup.waitForFunction(() => window.patches.length === 2);
  await popup.waitForFunction(
    async () => (await chrome.storage.local.get("configStore")).configStore.translationEnabled === true
  );
  assert.deepEqual(await popup.evaluate(() => window.patches.map((p) => p.translationEnabled)), [false, true]);
  assert.equal(await popup.locator("#openaiApiKey").inputValue(), "still-editing");
  assert.equal(await popup.locator("#translationEnabled").isChecked(), true);
});

test("real TS through the MSE bridge and HTTP Range decodes to the FFmpeg reference PCM", async (t) => {
  const { execFileSync, spawnSync } = await import("node:child_process");
  if (spawnSync("ffmpeg", ["-version"]).error?.code === "ENOENT") return t.skip("optional FFmpeg integration");
  const { DirectMediaService } = await import("../src/background/services/direct-media-service.ts");
  const { demuxMpegTsAudio } = await import("../src/shared/direct-media-core.ts");
  const page = await fixture(t, "example.org", "/real-ts", true);
  const pcm = (input) =>
    execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"], {
      input,
    });
  for (const codec of ["aac", "mp3"]) {
    const ts = execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=520:sample_rate=16000:duration=4",
      "-c:a",
      codec,
      "-b:a",
      "64k",
      "-f",
      "mpegts",
      "pipe:1",
    ]);
    const reference = pcm(ts);
    const pieces = [],
      state = {};
    for (let at = 0; at < ts.length; at += 911) {
      const out = demuxMpegTsAudio(ts.subarray(at, at + 911), -1, state);
      if (out) pieces.push(out);
    }
    const mse = await page.evaluate(
      async ({ data, duration }) => {
        const media = new MediaSource();
        const v = document.querySelector("video");
        Object.defineProperties(v, {
          currentSrc: { value: URL.createObjectURL(media), configurable: true },
          duration: { value: duration, configurable: true },
        });
        v.currentTime = 0;
        const sb = media.addSourceBuffer("video/mp2t");
        sb.buffered = { length: 0 };
        sb.appendBuffer(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
        sb.buffered = { length: 1, start: () => 0, end: () => duration };
        await Promise.resolve();
        return new Promise((resolve) => {
          const listener = ({ data }) => {
            if (data?.channel !== "PANSUB_YT_BRIDGE" || data.type !== "media") return;
            removeEventListener("message", listener);
            const seg = data.segments[0];
            resolve(
              seg && {
                start: seg.startSec,
                end: seg.endSec,
                epoch: data.epoch,
                bytes: btoa(String.fromCharCode(...seg.data)),
              }
            );
          };
          addEventListener("message", listener);
          postMessage({ channel: "PANSUB_YT_BRIDGE", type: "pull", epoch: 11, seen: [] }, location.origin);
        });
      },
      { data: ts.toString("base64"), duration: reference.length / 32000 }
    );
    assert.equal(mse.epoch, 11);
    assert.equal(mse.start, 0);
    assert.equal(mse.end, reference.length / 32000);
    const bytes = Buffer.from(mse.bytes, "base64");
    assert.ok(Buffer.concat(pieces).equals(bytes));
    assert.ok(reference.equals(pcm(bytes)));
    const original = globalThis.fetch;
    try {
      globalThis.fetch = async (_, opts) => {
        const [l, r] = new Headers(opts.headers).get("range").match(/\d+/g).map(Number);
        const end = Math.min(r, ts.length - 1);
        return new Response(ts.subarray(l, end + 1), {
          status: 206,
          headers: { "Content-Range": `bytes ${l}-${end}/${ts.length}`, "Content-Type": "video/mp2t" },
        });
      };
      const service = new DirectMediaService(),
        signal = AbortSignal.timeout(5000);
      const session = await service.probe({ mediaUrl: "https://media.example.org/media.ts" }, signal);
      assert.ok(Math.abs(session.index.durationSec - reference.length / 32000) < 0.005);
      const win = await service.fetchWindow(session, 0, 4, signal);
      assert.equal(win.segments[0].startSec, 0);
      assert.ok(Buffer.from(win.segments[0].dataBase64, "base64").equals(bytes));
    } finally {
      globalThis.fetch = original;
    }
  }
});

test("muxed fMP4 anchors sequence and timestamp offsets to the appended buffered range", async (t) => {
  const page = await fixture(t, "example.org", "/sequence", true);
  const u32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const box = (name, ...values) => {
    const bytes = Buffer.concat(values);
    return Buffer.concat([u32(bytes.length + 8), Buffer.from(name), bytes]);
  };
  const track = (id, type, scale) =>
    box(
      "trak",
      box("tkhd", Buffer.alloc(12), u32(id)),
      box("mdia", box("mdhd", Buffer.alloc(12), u32(scale)), box("hdlr", Buffer.alloc(8), Buffer.from(type)))
    );
  const init = box("moov", track(1, "vide", 90000), track(2, "soun", 48000));
  const fragment = (pts) =>
    Buffer.concat([
      box(
        "moof",
        box(
          "traf",
          box("tfhd", u32(0), u32(2)),
          box("tfdt", u32(0), u32(pts)),
          box("trun", u32(0x300), u32(1), u32(48000), u32(4))
        )
      ),
      box("mdat", u32(42)),
    ]);
  for (const mode of ["sequence", "segments"]) {
    const rows = await page.evaluate(
      async ({ mode, parts }) => {
        const v = player.querySelector("video"),
          media = new MediaSource();
        Object.defineProperty(v, "currentSrc", { value: URL.createObjectURL(media), configurable: true });
        v.currentTime = 25;
        const sb = media.addSourceBuffer("video/mp4");
        sb.mode = mode;
        sb.timestampOffset = 3;
        sb.buffered = { length: 0 };
        for (const [i, data] of parts.entries()) {
          sb.appendBuffer(Uint8Array.from(data));
          if (i) sb.buffered = { length: 1, start: () => 25, end: () => 25 + i };
          await Promise.resolve();
        }
        return new Promise((resolve) => {
          const listener = ({ data }) => {
            if (data?.channel !== "PANSUB_YT_BRIDGE" || data.type !== "media") return;
            removeEventListener("message", listener);
            resolve(data.segments.map((s) => [s.startSec, s.endSec]));
          };
          addEventListener("message", listener);
          postMessage({ channel: "PANSUB_YT_BRIDGE", type: "pull", seen: [] }, location.origin);
        });
      },
      { mode, parts: [init, fragment(0), fragment(mode === "sequence" ? 0 : 48000)].map((b) => [...b]) }
    );
    assert.deepEqual(rows, [
      [25, 26],
      [26, 27],
    ]);
  }
});
