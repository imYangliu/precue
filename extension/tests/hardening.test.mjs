import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
const dist=new URL('../dist/', import.meta.url);
test('extension bundles never contain local credentials',()=>{
  const env=new URL('../../.env.local',import.meta.url);
  const keys=existsSync(env)?readFileSync(env,'utf8').split(/\r?\n/).filter(l=>/^PANSUB_\w+_KEY=/.test(l)).map(l=>l.slice(l.indexOf('=')+1).trim().replace(/^['"]|['"]$/g,'')).filter(Boolean):[];
  for(const name of readdirSync(dist).filter(n=>n.endsWith('.js'))){
    const js=readFileSync(new URL(name,dist),'utf8');
    assert.equal(keys.some(k=>js.includes(k)),false,name);
  }
});

import { createOffscreenMessageHandler } from '../src/offscreen/index.ts';
import { CacheService } from '../src/background/services/cache-service.ts';
import { TraceService } from '../src/background/services/trace-service.ts';

function fixture(t) {
  const old=globalThis.chrome, data={};
  globalThis.chrome={
    runtime:{id:'unit',getURL:p=>'chrome-extension://unit/'+p,sendMessage:async()=>{}},
    storage:{local:{get:async()=>structuredClone(data),set:async obj=>Object.assign(data,structuredClone(obj))}},
  };
  t.after(()=>{globalThis.chrome=old});
  return data;
}
test('offscreen rejects page and popup commands before dispatch', t=>{
  fixture(t);
  const receive=createOffscreenMessageHandler();
  for(const sender of [{id:'unit',url:'https://example.org',tab:{id:2}},{id:'unit',url:chrome.runtime.getURL('popup.html')},{}]){
    let reply;
    receive({type:'OFFSCREEN_STOP',target:'offscreen',tabId:1,sessionId:'x'},sender,r=>reply=r);
    assert.equal(reply,undefined);
  }
});
test('cache measures UTF-8 bytes and rejects a single oversized record without eviction',async t=>{
  const data=fixture(t);
  const cache=new CacheService();
  const cue={startSec:0,endSec:1,text:'音'.repeat(1800)};
  await cache.save('test',{polished:[cue]});
  assert.equal((await cache.stats()).bytes,Buffer.byteLength(JSON.stringify(data.translationCacheV1)));
  assert.equal((await cache.save('too-large',{polished:Array(700).fill(cue)})).ok,false);
  assert.ok((await cache.get('test')).entry);
});
test('trace redaction covers nested context, metadata, prompts and output',async t=>{
  const data=fixture(t);
  data.configStore={traceBodyEnabled:true};
  const secret='Bearer sensitive-example';
  await new TraceService().record({rawOutput:secret,meta:{apiKey:'sensitive-example'},systemPrompt:secret,parsedOutput:[secret],contextHistory:[{content:secret}]});
  assert.equal(JSON.stringify(data).includes('sensitive-example'),false);
});

import { CachedTranslationHistory, dispatchTranslation } from "../src/engine/translator.ts";
import { LiveTranscribeEngine } from "../src/engine/live-transcribe.ts";
import { saveConfigStore, toRuntimeCloudConfig } from "../src/shared/config-store.ts";
import { syncLocalBackend } from "../src/background/services/backend-client.ts";
import { safeError } from "../src/background/utils.ts";

test("context reset aborts the old request and ignores a late response even if fetch ignores cancellation", async t=>{
  const historyManager = new CachedTranslationHistory(), events=[];
  let release, requestSignal;
  t.mock.method(globalThis,"fetch",(_,init)=>{
    requestSignal=init.signal;
    return new Promise(resolve=>{ release=resolve; });
  });
  dispatchTranslation({segId:1, speechStartMs:10, speechEndMs:20, asrDoneMs:25,
    text:"the original sentence", detectedLang:"en", config:{translationApiKey:"fixture"},
    historyManager, signal:new AbortController().signal, isClosed:()=>false, emit:e=>events.push(e)});
  historyManager.clear();
  assert.equal(requestSignal.aborted,true);
  release(Response.json({usage:{prompt_tokens:20},choices:[{message:{content:"过期"}}]}));
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(historyManager.snapshot(),[]);
  assert.deepEqual(events.map(e=>e.type),["final"]);
});

test("LiveTranscribe uses the configured endpoint for both credentials and the socket", async t=>{
  const urls=[];
  t.mock.method(globalThis,"fetch",async url=>{urls.push(url);return Response.json({value:"ephemeral"})});
  const old=globalThis.WebSocket;
  t.after(()=>{globalThis.WebSocket=old});
  globalThis.WebSocket=class {constructor(url){urls.push(url)}close(){}};
  const engine=new LiveTranscribeEngine({openaiAsrBaseUrl:"https://example.org/custom/v1/",openaiAsrApiKey:"fixture"},()=>{});
  engine.start();
  await new Promise(r=>setImmediate(r));
  engine.stop();
  assert.deepEqual(urls,["https://example.org/custom/v1/realtime/client_secrets","wss://example.org/custom/v1/realtime?intent=transcription"]);
});

test("MLX sync authenticates to loopback only and reports failures without a false live update", async t=>{
  const data=fixture(t);
  data.backendToken="fixture-token";
  const calls=[];
  chrome.runtime.sendMessage=async m=>{calls.push(m.type);return {ok:m.type!=="SYNC_LOCAL"}};
  await assert.rejects(saveConfigStore({runMode:"local"},1),/本地同步失败/);
  assert.deepEqual(calls,["SYNC_LOCAL"]);
  await saveConfigStore({runMode:"cloud"});
  assert.equal(calls.length,1);
  const cfg=toRuntimeCloudConfig({runMode:"local",sourceLanguage:"ja"});
  let request;
  t.mock.method(globalThis,"fetch",async (url,init)=>{request={url,init};return Response.json({})});
  await assert.rejects(syncLocalBackend({...cfg,backendUrl:"https://example.org"}));
  assert.equal(request,undefined);
  await syncLocalBackend(cfg);
  assert.equal(request.url,"http://127.0.0.1:8765/config");
  assert.equal(request.init.headers.Authorization,"Bearer fixture-token");
  assert.equal(request.init.redirect,"error");
  assert.equal(JSON.parse(request.init.body).source_language,"ja");
  assert.equal(safeError(new Error("HTTP 401 sensitive error body"),"请求失败"),"请求失败 (HTTP 401)");
});

import { cachePageUrl, normalizeCacheVideoId, timelineCacheKey } from "../src/adapters/dom.ts";
import { LearningService } from "../src/background/services/learning-service.ts";
import { localAudioProtocols } from "../src/offscreen/index.ts";
import { normalizeStore } from "../src/shared/config-store.ts";

test("page URLs, cache keys and legacy entries keep only stable video selectors", async t => {
  const data = fixture(t);
  const raw = "https://user:pass@www.youtube.com/watch?v=demoVid0001&token=private#fragment";
  const safe = "https://www.youtube.com/watch?v=demoVid0001";
  assert.equal(cachePageUrl(raw), safe);
  assert.equal(normalizeCacheVideoId(raw), safe);
  assert.equal(cachePageUrl("https://notyoutube.com/watch?v=private&session=abc"), "https://notyoutube.com/watch");
  assert.equal(cachePageUrl("data:text/plain,private"), "");
  assert.equal(cachePageUrl("https://youtube.com/watch?v=abc%26token%3Dprivate"), "https://youtube.com/watch");
  const cfg = toRuntimeCloudConfig({});
  const key = timelineCacheKey(raw, "native", cfg);
  assert.equal(key, timelineCacheKey(safe, "native", cfg));
  const row = {videoId:raw,url:raw,polished:[{startSec:0,endSec:1,text:"sample"}]};
  data.translationCacheV1 = {[raw + "/native/auto/model"]:row};
  const cache = new CacheService();
  assert.equal((await cache.get(safe + "/native/auto/model")).entry.url, safe);
  assert.equal((await cache.save(key, row)).saved, true);
  data.learningEventsV1 = [{type:"star",videoId:raw,url:raw}];
  const learning = new LearningService(cache, () => {});
  await learning.recordEvent({type:"pause", videoId:raw,url:raw,videoSec:3});
  assert.deepEqual(data.learningEventsV1.map(e => e.url), [safe,safe]);
  assert.doesNotMatch(JSON.stringify(data), /private|fragment|user:pass/);
});

test("trace bodies opt in, expire after seven days and are removed on opt out", async t => {
  const data = fixture(t);
  const svc = new TraceService();
  assert.equal(normalizeStore({}).autoStartEnabled, false);
  assert.equal(normalizeStore({autoStartEnabled:true}).autoStartEnabled, true);
  const row = {input:"private", systemPrompt:"private", contextHistory:[{content:"private"}],
    meta:{videoId:"private",audioSec:5},parsedOutput:["private"],rawOutput:"private",
    error:"private",usage:{promptTokens:42},promptCacheKey:"private"};
  const entry = await svc.record(row);
  assert.equal(entry.meta.audioSec,5);
  assert.doesNotMatch(JSON.stringify([entry,data]),/private/);
  data.configStore = normalizeStore({traceBodyEnabled:true});
  const full = await svc.record(row);
  assert.equal(full.input,"private");
  data.llmTraces.at(-1).ts -= 7 * 86400000;
  assert.equal((await new TraceService().getAll()).traces.length,1);
  assert.deepEqual(data.llmPrompts,{});
  await svc.record(row);
  data.configStore.traceBodyEnabled = false;
  assert.equal((await svc.getAll()).bodyEnabled,false);
  assert.doesNotMatch(JSON.stringify(data),/private/);
  assert.deepEqual(data.llmPrompts,{});
});

test("local audio offers paired browser protocols exclusively on loopback", () => {
  assert.deepEqual(localAudioProtocols("ws://127.0.0.1:8765/ws/audio","test"),
    ["precue.audio.v1","precue.auth.74657374"]);
  assert.throws(()=>localAudioProtocols("ws://localhost/ws/audio",""));
  assert.throws(()=>localAudioProtocols("wss://example.test/ws/audio","test"));
});
