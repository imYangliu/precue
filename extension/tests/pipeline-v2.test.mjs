import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { normalizeStore, buildDefaultStore, toRuntimeCloudConfig } from "../src/shared/config-store.ts";
import * as P from "../src/shared/subtitle-pipeline.ts";
import { CachedTranslationHistory, translateBatchWithCloudAPI } from "../src/engine/translator.ts";
import { VideoDelayController } from "../src/content/video-delay.ts";
import { StereoDelay } from "../src/offscreen/worklets/delay-processor.ts";
import * as PanSubLookahead from "../src/shared/lookahead-core.ts";

const old = "gpt-6-luna", model = "gpt-6.1-terra";

test("V2 defaults, legacy flat and nested stores, intentional downgrade and custom providers", () => {
  assert.equal(buildDefaultStore().providers.openai.model, model);
  assert.equal(toRuntimeCloudConfig({translationModel:old}).translationModel, model);
  const v2 = normalizeStore({providers:{openai:{model:old}, custom:{model:old}}});
  assert.equal(v2.configVersion,2);
  assert.equal(v2.providers.openai.model,model);
  assert.equal(v2.providers.custom.model,old);
  v2.providers.openai.model = old;
  assert.equal(toRuntimeCloudConfig(v2).translationModel, old);
  assert.equal(normalizeStore({providers:{openai:{model:"demo"}}}).providers.openai.model,"demo");
  assert.equal(v2.silenceCommitMs,950);
  assert.equal(v2.subtitleSource,"auto");
  assert.equal(v2.pretranslateHorizonSec,45);
  for (const subtitleSource of ["native","mse","auto","capture"]) {
    const cfg = toRuntimeCloudConfig({subtitleSource,pretranslateHorizonSec:99,avOffsetMs:-520});
    assert.equal(cfg.subtitleSource,subtitleSource);
    assert.equal(cfg.pretranslateHorizonSec,90);
    assert.equal(cfg.avOffsetMs,-500);
  }
  assert.equal(normalizeStore({subtitleSource:"junk"}).subtitleSource,"auto");
  assert.equal(normalizeStore({pretranslateHorizonSec:2}).pretranslateHorizonSec,15);
});

const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
function box(name,...items) {
  const data = Buffer.concat(items);
  return Buffer.concat([u32(data.length+8),Buffer.from(name),data]);
}
test("WebM EBML default/explicit scale, variable-length cluster and leading Void", () => {
  const init = Buffer.from([0x1a,0x45,0xdf,0xa3,0x80,0x18,0x53,0x80,0x67,0xff,
    0x15,0x49,0xa9,0x66,0x87,0x2a,0xd7,0xb1,0x83,0x1e,0x84,0x80]);
  const span = Buffer.from([0x1f,0x43,0xb6,0x75,0x40,0x06,0xec,0x80,0xe7,0x82,0x04,0xe2]);
  assert.equal(P.webmScale(init),2000000);
  assert.equal(P.webmScale([]),1000000);
  assert.equal(P.webmTimestamp(span),1.25);
  assert.equal(P.webmTimestamp(span,P.webmScale(init)),2.5);
  assert.equal(P.webmTimestamp(span.slice(0,-1)),null);
  const result = P.splitMedia(Buffer.concat([init,span,span,span.slice(0,6)]),true);
  assert.equal(result.init.length,init.length);
  assert.equal(result.spans.length,2);
  assert.equal(result.tail.length,6);
});

test("fragmented MP4 mdhd v0/v1, tfdt v0/v1 over 32 bits and split mdat", () => {
  for (const v of [0,1]) {
    const fields = Buffer.alloc(v?20:12);
    fields[0] = v;
    const init = box("moov",box("trak",box("mdia",box("mdhd",fields,u32(48000),Buffer.alloc(12)))));
    const time = v ? Buffer.concat([u32(1),u32(24000)]) : u32(24000);
    const moof = box("moof",box("traf",box("tfdt",u32(v<<24),time)));
    const fragment = Buffer.concat([moof,box("mdat",Buffer.alloc(8))]);
    assert.equal(P.mp4Timescale(init),48000);
    assert.equal(P.mp4Timestamp(fragment,48000),(v*2**32+24000)/48000);
    assert.equal(P.mp4Timestamp(moof.slice(0,-1),48000),null);
    const result=P.splitMedia(Buffer.concat([init,fragment,fragment.slice(0,-5)]),false);
    assert.equal(result.spans.length,1);
    assert.equal(result.tail.length,fragment.length-5);
  }
});

test("json3 strips noise, caps rolling overlaps, derives missing ends and prefers human language", () => {
  const tracks=[{languageCode:"en",kind:"asr"},{languageCode:"zh-Hans"},{languageCode:"en-US"}];
  assert.equal(P.selectTrack(tracks,"en"),tracks[2]);
  assert.equal(P.selectTrack(tracks,"zh"),tracks[1]);
  assert.equal(P.selectTrack(tracks,"auto"),tracks[1]);
  const events=[{tStartMs:100,dDurationMs:8000,segs:[{utf8:"<b>A</b>\n"},{utf8:"B"}]},
    {tStartMs:150,segs:[{utf8:"\n"}]},{tStartMs:2000,segs:[{utf8:"C"}]},
    {tStartMs:4100,dDurationMs:330,segs:[{utf8:"D"}]}];
  assert.deepEqual(P.parseJson3({events}).map(c=>[c.startSec,c.endSec,c.text]),
    [[.1,2,"A B"],[2,4.1,"C"],[4.1,4.43,"D"]]);
});

test("rapid showcase, hard limits, speaker boundary, gap smoothing and long silence", () => {
  const raw=Array.from({length:12},(_,i)=>({startSec:i,endSec:i+.8,text:"Game "+i,speaker:"A"}));
  const out=P.mergeCaptionCues([...raw,{startSec:12,endSec:13,text:"Next",speaker:"B"},
    {startSec:15,endSec:16,text:"After",speaker:"B"}]);
  assert.equal(out.length,4);
  assert.match(out[0].text,/Game 0 Game 1/);
  assert.equal(out[0].endSec,6);
  assert.equal(out[1].endSec,12);
  assert.equal(out[2].text,"Next");
  assert.equal(out[2].endSec,13);
  assert.equal(raw[0].endSec,.8);
  assert.equal(P.mergeCaptionCues([{...raw[0],text:"a".repeat(104)},raw[1]]).length,2);
});

test("semantic re-segmentation parser & word-anchored timeline alignment", () => {
  const parsed = P.parseResegmentedBatchResponse('```json\n{"cues":[{"en":"Trevor Lawrence faces a tough test tonight.","zh":"特雷弗·劳伦斯今晚将面临严峻考验。"},{"en":"Both teams have top five scoring defenses.","zh":"两队都是联盟失分榜前五的防守。"}]}\n```');
  assert.equal(parsed.length, 2);
  assert.throws(() => P.parseResegmentedBatchResponse('{"cues":[]}'));

  const spans = [
    { startSec: 10.0, endSec: 18.0, text: "Trevor Lawrence faces a tough test tonight Both teams" },
    { startSec: 18.0, endSec: 25.0, text: "have top five scoring defenses" },
  ];
  const aligned = P.alignResegmentedCues(spans, parsed);
  assert.equal(aligned.length, 2);
  assert.equal(aligned[0].startSec, 10.0);
  assert.equal(aligned[1].endSec, 25.0);
  assert.ok(aligned[0].endSec <= aligned[1].startSec);
  // Word anchor should land cue[1] near "Both teams" (~16-18s, inside span 0's tail)
  assert.ok(aligned[1].startSec >= 15.0 && aligned[1].startSec <= 18.5, `unexpected split ${aligned[1].startSec}`);
});

test("PCM 20ms VAD preserves sample ranges and bridges a 1.2 second pause", () => {
  const rate=16000, x=new Int16Array(12*rate);
  assert.deepEqual(P.segmentFuturePCM(x),[]);
  x.fill(900,.5*rate,2*rate);
  x.fill(-900,3.2*rate,6*rate);
  x.fill(800,8*rate,11*rate);
  const chunks=P.segmentFuturePCM(x,100);
  assert.deepEqual(chunks.map(c=>[c.startSec,c.endSec,c.pcm.length]),[[100.5,106,88000],[108,111,48000]]);
  assert.equal(chunks[0].pcm[32000],0);
  assert.deepEqual(P.segmentFuturePCM(x.fill(900)).map(c=>c.endSec),[10,12]);
});

const cues=Array.from({length:40},(_,id)=>({id,text:"Line "+id,startSec:id*5,endSec:id*5+5}));
test("bounded planning, preview only, buffer cap, forward/backward seek cache", () => {
  const done=new Set();
  const plan=P.planBatch(cues,0,45,done);
  assert.equal(plan.targets.length,8);
  assert.deepEqual(plan.preview,cues.slice(8,10));
  plan.targets.forEach(c=>done.add(c.id));
  assert.deepEqual(P.planBatch(cues,100,45,done,15).targets,cues.slice(20,23));
  assert.deepEqual(P.planBatch(cues,1,30,done).targets,[]);
  assert.deepEqual(P.planBatch(cues,0,45,done).targets,[cues[8]]);
});

test("batch JSON validates every ID, rejects duplicates/empty items, restores order", () => {
  const targets=cues.slice(0,2);
  const items=[{id:1,zh:"一"},{id:0,zh:"零"}];
  assert.deepEqual(P.parseBatchTranslationResponse({items},targets),items.slice().reverse());
  assert.deepEqual(P.parseBatchTranslationResponse(JSON.stringify(items),targets),items.slice().reverse());
  for (const invalid of ["junk",[],[items[0],items[0]],[items[1],{id:1,zh:" "}]])
    assert.throws(()=>P.parseBatchTranslationResponse(invalid,targets));
});

test("immutable prefix, append-only numbered history, preview and malformed batch fallback",async t=>{
  const calls=[];
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    const body=JSON.parse(init.body);
    calls.push(body);
    const content=calls.length===1 ? '{"items":[{"id":0,"zh":"零"},{"id":1,"zh":"一"}]}' :
      calls.length===2?'[{"id":2,"zh":"二"}]':"单条";
    return Response.json({choices:[{message:{content}}]});
  });
  const history=new CachedTranslationHistory(),config={translationApiKey:"mock"};
  const a=await translateBatchWithCloudAPI({config,history,targets:cues.slice(0,2),preview:cues.slice(2,4)});
  assert.equal(a.items[0].zh,"零");
  const b=await translateBatchWithCloudAPI({config,history,targets:cues.slice(2,4)});
  assert.equal(calls.length,4);
  assert.ok(calls[0].prompt_cache_key);
  assert.equal(calls[0].prompt_cache_key,calls[1].prompt_cache_key);
  assert.equal(calls[0].model,model);
  assert.deepEqual(calls[0].messages,calls[1].messages.slice(0,2));
  assert.match(calls[0].messages[1].content,/【下文参考，无需翻译】\nLine 2\nLine 3/);
  assert.deepEqual(b.items.map(i=>i.zh),["单条","单条"]);
});

test("timeline batch telemetry stays out of capture recommendations",()=>{
  const log=new PanSubLookahead.LatencyTelemetry();
  log.addBatch({source:"native",latencyMs:999,items:[{id:1,transMs:900,asrMs:0},{id:2,transMs:999,asrMs:0}]});
  assert.equal(log.summary().count,0);
  assert.equal(log.summary().timelineCount,2);
  assert.equal(log.summary().batchMs.p90,999);
  assert.equal(log.summary().recommendedDelayStartSec,null);
});

test("audio stays held through async configure until first video frame, resumes exactly once",async t=>{
  let capture;
  class Codec {
    static async isConfigSupported(){return {supported:true};}
    configure(){}
    encode(){}
  }
  const saved = {
    VideoFrame: globalThis.VideoFrame,
    VideoEncoder: globalThis.VideoEncoder,
    VideoDecoder: globalThis.VideoDecoder,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };
  globalThis.VideoFrame = class { close() {} };
  globalThis.VideoEncoder = Codec;
  globalThis.VideoDecoder = Codec;
  globalThis.requestAnimationFrame = () => {};
  t.after(() => Object.assign(globalThis, saved));
  const audio=new StereoDelay(1000,1);
  audio.command({type:"pause"});
  const actions=[];
  const ctrl=new VideoDelayController({sync:type=>{actions.push(type);audio.command({type});}});
  Object.assign(ctrl,{canvas:{width:2,height:2},ctx:{drawImage(){}},encoding:new Map(),queue:[],
    video:{requestVideoFrameCallback(fn){capture=fn;}}});
  await ctrl.initialize(ctrl.generation);
  const block=[new Float32Array(128)];
  audio.process(block,block);
  assert.equal(audio.filled,0);
  assert.deepEqual(actions,[]);
  capture(0,{mediaTime:0});
  capture(1,{mediaTime:.03});
  audio.process(block,block);
  assert.deepEqual(actions,["start"]);
  assert.equal(audio.filled,128);
});

test("codec lag EMA and manual offsets clamp, equal decoder descriptions do not reconfigure",()=>{
  const ctrl=new VideoDelayController({});
  ctrl.delayMs=5000;
  ctrl.measureLag(20,30);
  assert.equal(ctrl.dequeueDelay(),4950);
  ctrl.measureLag(2000,0);
  assert.equal(ctrl.codecLagMs,130);
  ctrl.avOffsetMs=-500;
  assert.equal(ctrl.dequeueDelay(),4370);
  ctrl.delayMs=100;
  assert.equal(ctrl.dequeueDelay(),0);
  let count=0;
  ctrl.decoder={state:"unconfigured",configure(){this.state="configured";count++;}};
  const cfg={codec:"avc",description:Uint8Array.of(1,2).buffer};
  ctrl.configureDecoder(cfg,true);
  ctrl.configureDecoder({...cfg,description:Uint8Array.of(4,1,2).subarray(1)},true);
  assert.equal(count,1);
  ctrl.configureDecoder({...cfg,description:Uint8Array.of(2,1)},true);
  ctrl.configureDecoder({...cfg,codec:"vp8"},true);
  assert.equal(count,3);
});

test("buffered delta handles seek holes, extension, unchanged ranges and timestamp zero", () => {
  assert.equal(P.bufferedDelta([], [[0,5]]),0);
  assert.equal(P.bufferedDelta([[0,5],[10,20]], [[0,20]]),5);
  assert.equal(P.bufferedDelta([[10,20]], [[4,20]]),4);
  assert.equal(P.bufferedDelta([[0,5]], [[0,5]]),null);
});

test("worker accepts only the active document, keeps provider credentials and endpoints private", async () => {
  const sent = [], network = [];
  const pageSender = {tab:{id:9},frameId:0,documentId:"correct",url:"https://www.youtube.com/watch?v=test"};
  let handler;
  const dispatch = (msg,sender=pageSender) => new Promise(resolve=>handler(msg,sender,resolve));
  const configStore = normalizeStore({providers:{openai:{apiKey:"fake-asr"},custom:{
    model:"test",baseUrl:"https://example.invalid/v1",apiKey:"fake-translation"}},translationPreset:"custom"});
  const store = { get:async key=>Array.isArray(key)?{configStore}:{}, set:async()=>{},remove:async()=>{},
    setAccessLevel({accessLevel}){ assert.equal(accessLevel,"TRUSTED_CONTEXTS"); } };
  const chrome = {
    runtime:{getURL:path=>"chrome-extension://test/"+path,onMessage:{addListener(fn){handler=fn;}},
      sendMessage:async()=>{}},
    storage:{local:store,session:store},
    action:{setBadgeText(){},setBadgeBackgroundColor(){}},
    tabs:{get:async()=>({url:pageSender.url}),onUpdated:{addListener(){}},onRemoved:{addListener(){}},
      async sendMessage(tab,msg){
        sent.push(msg);
        if(msg.type==="PROBE_PAGE")return {source:"native",videoId:"test"};
        if(msg.type==="OVERLAY_STATE"&&msg.active) await dispatch({type:"PAGE_READY"});
        return {ok:true};
      }},
  };
  const env={chrome,importScripts(){},AbortController,AbortSignal,performance,URL,console,
    fetch:async(url,init)=>{
      network.push(url);
      assert.equal(init.headers.Authorization,"Bearer fake-translation");
      return Response.json({choices:[{message:{content:'{"items":[{"id":1,"zh":"字幕"}]}'}}]});
    }};
  runInNewContext(await readFile(new URL("../dist/background.js",import.meta.url),"utf8"),env);
  const start=await dispatch({type:"START_PAGE_SESSION"});
  assert.equal(start.ok,true);
  const req={type:"TRANSLATE_BATCH",videoId:"test",targets:[cues[1]],preview:[],config:{translationBaseUrl:"https://wrong.invalid"}};
  assert.equal(await dispatch(req,{...pageSender,documentId:"other"}),undefined);
  assert.equal(await dispatch({...req,videoId:"other"}),undefined);
  const res=await dispatch(req);
  assert.equal(res.items[0].zh,"字幕");
  await dispatch({type:"STOP_CAPTURE"});
  assert.equal(await dispatch(req),undefined);
  assert.deepEqual(network,["https://example.invalid/v1/chat/completions"]);
  assert.doesNotMatch(JSON.stringify([start,sent,res]),/fake-asr|fake-translation|example\.invalid|ApiKey/);
});

test("parseVttOrSrt handles WebVTT headers, cue settings, tags, speakers, and SRT commas", () => {
  const vtt = [
    "\ufeffWEBVTT",
    "Kind: captions",
    "Language: en",
    "",
    "NOTE course intro",
    "",
    "00:01.200 --> 00:04.500 align:start position:10%",
    "<v Andrew>Welcome to <c>Building</c> &amp; testing!",
    "",
    "00:04.000 --> 00:06.800",
    "Let&apos;s explore computer use.",
  ].join("\n");
  const vttCues = P.parseVttOrSrt(vtt);
  assert.equal(vttCues.length, 2);
  assert.equal(vttCues[0].startSec, 1.2);
  assert.equal(vttCues[0].endSec, 4.5);
  assert.equal(vttCues[0].speaker, "Andrew");
  assert.equal(vttCues[0].text, "Welcome to Building & testing!");
  assert.equal(vttCues[1].text, "Let's explore computer use.");

  const srt = "1\r\n00:00:10,500 --> 00:00:13,250\r\n<i>First line</i>\r\nsecond line\r\n";
  const srtCues = P.parseVttOrSrt(srt);
  assert.deepEqual(srtCues, [{ startSec: 10.5, endSec: 13.25, text: "First line second line" }]);
});

test("worker supports non-YouTube video sites and embedded iframe players", async () => {
  const sent = [];
  const lessonUrl = "https://learn.deeplearning.ai/courses/building-toward-computer-use-with-anthropic/lesson/a6k0z/introduction";
  const iframeSender = { tab: { id: 12 }, frameId: 5, documentId: "iframe-doc", url: "https://player.example.com/embed/1" };
  let handler;
  const dispatch = (msg, sender = iframeSender) => new Promise(resolve => handler(msg, sender, resolve));
  const configStore = normalizeStore({ providers: { openai: { apiKey: "fake-key" } }, translationPreset: "openai" });
  const store = { get: async key => Array.isArray(key) ? { configStore } : {}, set: async () => {}, remove: async () => {}, setAccessLevel() {} };
  const chrome = {
    runtime: { getURL: path => "chrome-extension://test/" + path, onMessage: { addListener(fn) { handler = fn; } }, sendMessage: async () => {} },
    storage: { local: store, session: store },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    tabs: {
      get: async () => ({ incognito:false,url: lessonUrl }),
      onUpdated: { addListener() {} },
      onRemoved: { addListener() {} },
      async sendMessage(tab, msg, opts) {
        sent.push({ msg, frameId: opts?.frameId ?? 0 });
        if (msg.type === "PROBE_PAGE") return { source: "native", videoId: lessonUrl };
        if (msg.type === "OVERLAY_STATE" && msg.active) await dispatch({ type: "PAGE_READY" });
        return { ok: true };
      },
    },
  };
  const env = { crypto, TextEncoder, chrome, importScripts() {}, AbortController, AbortSignal, performance, URL, console, fetch: async () => Response.json({}) };
  runInNewContext(await readFile(new URL("../dist/background.js", import.meta.url), "utf8"), env);

  const start = await dispatch({ type: "START_PAGE_SESSION" });
  assert.equal(start.ok, true);
  assert.equal(sent.some(s => s.msg.type === "OVERLAY_STATE" && s.msg.active && s.frameId === 5), true);
  // Reject messages from a different frame in the same tab
  assert.equal(await dispatch({ type: "TRANSLATE_BATCH", videoId: lessonUrl, targets: [cues[1]], preview: [] }, { ...iframeSender, frameId: 0 }), undefined);
  await dispatch({ type: "STOP_CAPTURE" });
});

test("HLS subtitle playlist parsing and thumbnail/chapter VTT filtering", () => {
  const base = "https://video.deeplearning.ai/upv2/course/sc-Anthropic-C1-L0/1784080801-master.m3u8";
  const master = [
    "#EXTM3U",
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",DEFAULT=YES,LANGUAGE="en-Us",URI="subtitle/eng/1784080801-eng.m3u8"',
  ].join("\n");
  const subs = P.parseHlsMasterSubtitles(master, base);
  assert.equal(subs.length, 1);
  assert.equal(subs[0].languageCode, "en-us");
  assert.equal(subs[0].isDefault, true);
  assert.equal(subs[0].uri, "https://video.deeplearning.ai/upv2/course/sc-Anthropic-C1-L0/subtitle/eng/1784080801-eng.m3u8");

  const subM3u8 = "#EXTM3U\n#EXT-X-TARGETDURATION:190\n#EXTINF:189.0,\n1784080801-eng.vtt\n#EXT-X-ENDLIST\n";
  assert.deepEqual(P.parseHlsSubtitlePlaylist(subM3u8, subs[0].uri), [
    "https://video.deeplearning.ai/upv2/course/sc-Anthropic-C1-L0/subtitle/eng/1784080801-eng.vtt",
  ]);

  assert.equal(P.isNonSubtitleUrl("/upv2/course/thumbnails/thumbnail-123.vtt"), true);
  assert.equal(P.isNonSubtitleUrl("/upv2/course/chapters/chapter-123.vtt"), true);
  assert.equal(P.isNonSubtitleUrl("/upv2/course/subtitle/eng/1784080801-eng.vtt"), false);

  const spriteVtt = "WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nthumbnail.jpg#xywh=0,0,160,90\n";
  assert.deepEqual(P.parseVttOrSrt(spriteVtt), []);
});

test("persistent translation cache saves, reloads across refreshes, and clears cleanly", async () => {
  const lessonUrl = "https://learn.deeplearning.ai/courses/building-toward-computer-use-with-anthropic/lesson/a6k0z/introduction";
  const sender = { tab: { id: 21 }, frameId: 0, documentId: "doc-1", url: lessonUrl };
  const internalSender = { url: "chrome-extension://test/options.html" };
  let handler;
  const dispatch = (msg, s = sender) => new Promise(resolve => handler(msg, s, resolve));
  const backing = { configStore: normalizeStore({ providers: { openai: { apiKey: "fake-key" } } }) };
  const store = {
    get: async key => {
      if (Array.isArray(key)) return Object.fromEntries(key.map(k => [k, backing[k]]));
      if (typeof key === "string") return { [key]: backing[key] };
      return { ...backing };
    },
    set: async obj => { Object.assign(backing, obj); },
    remove: async k => { delete backing[k]; },
    setAccessLevel() {},
  };
  const chrome = {
    runtime: { getURL: path => "chrome-extension://test/" + path, onMessage: { addListener(fn) { handler = fn; } }, sendMessage: async () => {} },
    storage: { local: store, session: store },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    tabs: {
      get: async () => ({ incognito:false,url: lessonUrl }),
      onUpdated: { addListener() {} },
      onRemoved: { addListener() {} },
      async sendMessage(tab, msg) {
        if (msg.type === "PROBE_PAGE") return { source: "native", videoId: lessonUrl };
        if (msg.type === "OVERLAY_STATE" && msg.active) await dispatch({ type: "PAGE_READY" });
        return { ok: true };
      },
    },
  };
  const env = { crypto, TextEncoder, chrome, importScripts() {}, AbortController, AbortSignal, performance, URL, console, fetch: async () => Response.json({}) };
  runInNewContext(await readFile(new URL("../dist/background.js", import.meta.url), "utf8"), env);

  await dispatch({ type: "START_PAGE_SESSION" });
  const cacheKey = `${lessonUrl}/native/auto/gpt-6.1-terra`;
  const saveRes = await dispatch({
    type: "SAVE_TRANSLATION_CACHE",
    videoId: lessonUrl,
    cacheKey,
    entry: {
      videoId: lessonUrl,
      source: "native",
      polished: [{ startSec: 0, endSec: 3.2, text: "Welcome to the course.", translation: "欢迎来到本课程。" }],
      covered: [[0, 3.2]],
    },
  });
  assert.equal(saveRes.ok, true);
  assert.equal(saveRes.saved, true);

  // Simulate refresh: stop and start a new document session
  await dispatch({ type: "STOP_CAPTURE" });
  const refreshedSender = { ...sender, documentId: "doc-2" };
  await dispatch({ type: "START_PAGE_SESSION" }, refreshedSender);
  const loaded = await dispatch({ type: "GET_TRANSLATION_CACHE", videoId: lessonUrl, cacheKey }, refreshedSender);
  assert.equal(loaded.ok, true);
  assert.equal(loaded.entry.polished[0].translation, "欢迎来到本课程。");

  const stats = await dispatch({ type: "GET_TRANSLATION_CACHE_STATS" }, internalSender);
  assert.equal(stats.count, 1);
  await dispatch({ type: "CLEAR_TRANSLATION_CACHE" }, internalSender);
  const afterClear = await dispatch({ type: "GET_TRANSLATION_CACHE_STATS" }, internalSender);
  assert.equal(afterClear.count, 0);
});

test("capture pins overlay, events, config, media sync and stop to one frame including frame zero", async () => {
  for (const owner of [0, 5]) {
    const sent = [], actions = [];
    let sessionId;
    let handler;
    const popup = {url:"chrome-extension://test/popup.html"};
    const frame = frameId => ({tab:{id:23}, frameId, url:"https://x.com/home"});
    const dispatch = (msg, sender = popup) => new Promise(resolve => handler(msg, sender, resolve));
    const store = {get:async()=>({}), set:async()=>{}, remove:async()=>{}, setAccessLevel(){}};
    const chrome = {
      runtime:{getURL:p=>"chrome-extension://test/"+p, onMessage:{addListener(fn){handler=fn;}},
        getContexts:async()=>[{}], sendMessage:async m=>{actions.push(m.type); if(m.type==="OFFSCREEN_START")sessionId=m.sessionId; return {ok:true};}},
      storage:{local:store,session:store}, action:{setBadgeText(){},setBadgeBackgroundColor(){}},
      scripting:{executeScript:async()=>[{frameId:0,result:owner===0},{frameId:5,result:true}]},
      tabs:{get:async()=>({url:"https://x.com/home"}),onUpdated:{addListener(){}},onRemoved:{addListener(){}},
        async sendMessage(tab,msg,opts){
          sent.push([msg.type, opts?.frameId, msg.active]);
          if (msg.type === "PROBE_PAGE") return {preferCapture:opts?.frameId === 0};
          return {ok:true};
        }},
    };
    const env = {crypto,TextEncoder,chrome,importScripts(){},AbortController,AbortSignal,performance,URL,console};
    runInNewContext(await readFile(new URL("../dist/background.js",import.meta.url),"utf8"),env);
    if (owner === 0) {
      const result = await dispatch({type:"START_PAGE_SESSION",tabId:23});
      assert.ok(result.captureRequired);
      assert.equal(sent.filter(([type])=>type==="PROBE_PAGE").length,1);
    }
    assert.ok((await dispatch({type:"START_CAPTURE",tabId:23,streamId:"test"})).ok);
    await dispatch({type:"STREAM_EVENT",sessionId,tabId:23,event:{type:"final",id:1,text:"hello"}},{url:chrome.runtime.getURL("offscreen.html")});
    await dispatch({type:"UPDATE_CLOUD_CONFIG"});
    await dispatch({type:"MEDIA_SYNC",action:"pause"},frame(5-owner));
    assert.equal(actions.includes("OFFSCREEN_MEDIA_SYNC"),false);
    assert.ok((await dispatch({type:"MEDIA_SYNC",action:"start"},frame(owner))).ok);
    assert.equal(actions.filter(a => a === "OFFSCREEN_MEDIA_SYNC").length,1);
    assert.equal(await dispatch({type:"STOP_CAPTURE"},frame(5-owner)),undefined);
    assert.ok((await dispatch({type:"GET_STATE"})).state.capturing);
    assert.ok((await dispatch({type:"STOP_CAPTURE"},frame(owner))).ok);
    for (const type of ["PING_OVERLAY","SUBTITLE_EVENT","LOOKAHEAD_CONFIG"])
      assert.ok(sent.some(([name])=>name===type),type);
    assert.deepEqual(sent.filter(([type])=>type==="OVERLAY_STATE").map(row=>row[2]),[true,false]);
    assert.ok(sent.every(([,id])=>id===owner), JSON.stringify(sent));
  }
});
