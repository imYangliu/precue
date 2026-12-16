import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import * as PanSubConfig from "../src/shared/config-store.ts";
import * as P from "../src/shared/subtitle-pipeline.ts";
import { CaptureTimeline } from "../src/offscreen/capture-timeline.ts";
import { StereoDelay } from "../src/offscreen/worklets/delay-processor.ts";
import { VideoDelayController } from "../src/content/video-delay.ts";
import * as PanSubLookahead from "../src/shared/lookahead-core.ts";
import { createOffscreenMessageHandler } from "../src/offscreen/index.ts";

const code = file => readFileSync(new URL("../dist/" + file, import.meta.url), "utf8");
const settle = () => new Promise(resolve => setImmediate(resolve));
const long = { lookaheadEnabled:true, lookaheadDelaySec:30, translationEnabled:true, openaiAsrModel:"gpt-live-transcribe" };

test("both settings surfaces expose the full range, normalize legacy delays and cap recommended delays", () => {
  for (const file of ["options.html","popup.html"]) {
    const html = code(file);
    assert.match(html,/id="lookaheadDelaySec"[^>]*min="0" max="60" step="0.5"/);
    for (const n of [0,5,15,30,45,60]) assert.ok(html.includes('data-delay="'+n+'"'));
  }
  for (const n of [0, .5, 12, 15, 30, 45, 60]) {
    assert.equal(PanSubConfig.toRuntimeCloudConfig({lookaheadDelaySec:n}).lookaheadDelaySec,n);
  }
  const stats = new PanSubLookahead.LatencyTelemetry([{e2eFromStartMs:100000,e2eFromEndMs:85000}]).summary();
  assert.equal(stats.recommendedDelayStartSec,60);
  assert.equal(stats.recommendedDelayEndSec,60);
});

test("stereo delay allocates lazily, reuses 60 s capacity and flushes without clearing samples", () => {
  const ring = new StereoDelay(1000);
  assert.equal(ring.capacity,0);
  assert.equal(ring.left,null);
  const block = (n, x) => {
    const out = [new Float32Array(n),new Float32Array(n)];
    ring.process([new Float32Array(n).fill(x),new Float32Array(n).fill(-x)],out);
    return out;
  };
  for (const sec of [30,60]) {
    ring.command({type:"configure",delaySec:sec});
    assert.equal(ring.capacity,sec*1000);
    assert.ok(block(sec*1000,1)[0].subarray(ring.fade).every(x=>x===0));
    assert.equal(block(10,2)[1].at(-1),-1);
    const {write,left} = ring;
    ring.command({type:"pause"});
    block(200,4);
    assert.equal(ring.write,write);
    ring.command({type:"resume"});
    assert.equal(block(10,5)[0].at(-1),1);
    ring.command({type:"flush"});
    assert.equal(ring.left,left);
    assert.equal(ring.filled,0);
    assert.equal(left[0],2);
    assert.ok(block(sec*1000,3)[0].every(x=>!x));
  }
  const saved=ring.left;
  ring.command({type:"configure",delaySec:30});
  assert.equal(ring.left,saved);
  ring.command({type:"configure",delaySec:0});
  assert.equal(block(10,7)[1].at(-1),-7);
});

test("60 fps warm-up is bounded, tolerates offset and releases codecs, queues, callbacks and opacity", t => {
  const released=[];
  const savedRaf = globalThis.cancelAnimationFrame;
  globalThis.cancelAnimationFrame = () => released.push("raf");
  t.after(() => { globalThis.cancelAnimationFrame = savedRaf; });
  const ctrl = new VideoDelayController({});
  for(const sec of [30,60]) {
    Object.assign(ctrl,{delayMs:sec*1000,started:500,barrierOpen:true,avOffsetMs:500});
    assert.equal(ctrl.queueLimit(),(sec+15)*60);
    assert.equal(ctrl.stalled(500+sec*1000+2400),false);
    assert.equal(ctrl.stalled(500+sec*1000+3100),true);
  }
  Object.assign(ctrl,{video:{cancelVideoFrameCallback:()=>released.push("capture"),style:{setProperty:()=>released.push("opacity")}},
    savedOpacity:["1",""],canvas:{remove:()=>released.push("canvas")},queue:[{}],queuedBytes:50,frameId:0,
    encoder:{close:()=>released.push("encoder")},decoder:{close:()=>released.push("decoder")}});
  ctrl.clearFrames();
  assert.equal(ctrl.queue.length+ctrl.queuedBytes+ctrl.encoding.size+ctrl.decoding.size,0);
  assert.deepEqual(released,["raf","capture","encoder","decoder","canvas","opacity"]);
});

test("semantic budget scales with lookahead, preview is read-only, urgent and burst never wait", () => {
  const rows = Array.from({length:40},(_,i)=>({startSec:100+i*2,endSec:102+i*2,text:"sentence "+i}));
  for (const [sec,target,preview] of [[15,8,2],[20,12,3],[30,18,6],[45,27,9],[60,36,12]]) {
    const budget = P.batchBudget(sec);
    assert.equal(budget.targetBatchDur,target);
    assert.equal(budget.previewSec,preview);
    assert.ok(target + preview + budget.safetySec <= sec);
    const batch=P.planSemanticBatch(rows,100-sec,budget);
    assert.ok(batch.spans.at(-1).endSec-100 <= budget.maxDur);
    assert.ok(batch.spans.length<=28 && batch.preview.length<=8);
    assert.equal(batch.preview[0],rows[batch.spans.length]);
    assert.equal(P.planSemanticBatch(rows.slice(0,1),100-sec,budget),null);
    assert.ok(P.planSemanticBatch(rows.slice(0,1),99,budget).urgent);
    const burst=P.planSemanticBatch(rows,100-sec,P.batchBudget(sec,{burst:true}));
    assert.ok(burst.urgent && burst.spans.length<=3 && !burst.preview.length);
  }
  assert.ok(P.batchBudget(30,{asrSec:8,translationSec:6}).targetBatchDur<18);
  assert.equal(P.batchBudget(90).targetBatchDur,36);
  assert.equal(P.cueAt(rows,-Infinity),null);
  assert.equal(P.cueAt(rows,102),rows[1]);
  assert.equal(P.cueAt(rows.slice(0,1),104),rows[0]);
  assert.equal(P.cueAt(rows.slice(0,1),107),null);
});

test("DVR clips to a contiguous live range, skips gaps and respects a manually shifted playhead", () => {
  const v={currentTime:100,seekable:{length:2,start:i=>[0,74.8][i],end:i=>[45,101][i]}};
  assert.equal(P.dvrBackSec(v,60,1),25);
  assert.equal(P.dvrBackSec(v,15,1),15);
  assert.equal(P.dvrBackSec(v,60,5),0);
  v.currentTime=82;
  assert.equal(P.dvrBackSec(v,60,1),0);
  v.currentTime=60;
  assert.equal(P.dvrBackSec(v,60,1),0);
});

test("PCM worklet timestamps are sample based and reset switches 24 to 16 kHz with a generation", () => {
  let Worklet;
  const packets=[];
  const env={AudioWorkletProcessor:class {port={postMessage:p=>packets.push(p)};},
    registerProcessor:(_,W)=>Worklet=W,currentFrame:480000,sampleRate:48000};
  runInNewContext(code("pcm-processor.js"),env);
  const node = new Worklet({processorOptions:{targetRate:24000}});
  node.process([[new Float32Array(4800)]]);
  assert.equal(packets[0].pcm.byteLength,4800);
  node.port.onmessage({data:{type:"flush",targetRate:16000,generation:5}});
  env.currentFrame+=4800;
  node.process([[new Float32Array(4800)]]);
  assert.equal(packets[1].generation,5);
  assert.ok(Math.abs(packets[1].startSec-10.1)<1e-8);
  assert.equal(packets[1].pcm.byteLength,3200);
});

test("capture PCM → timed ASR → semantic batches with preview, pause-safe offsets and stale request disposal", async () => {
  const calls=[], errors=[];
  const capture=new CaptureTimeline(long,async m=>{
    calls.push(m);
    if(m.type==="TRANSCRIBE_PCM_CHUNK") {
      const duration=Buffer.from(m.pcm,"base64").length/32000;
      return {ok:true,cues:[{text:"first long sentence",startSec:0,endSec:duration}],asrMs:1100};
    }
    if(m.type==="RESEGMENT_TRANSLATE_BATCH") {
      return {ok:true,latencyMs:900,cues:[{startSec:m.spans[0].startSec,endSec:m.spans.at(-1).endSec,text:"source",translation:"完整句"}]};
    }
  },e=>errors.push(e));
  const pcm=new Int16Array(1600).fill(3500);
  for(let i=0;i<320;i++) {
    capture.feed(pcm,1000+i*.1);
    if(i%10===9) await settle();
  }
  capture.pause(true);
  await settle();
  const batches=calls.filter(m=>m.type==="RESEGMENT_TRANSLATE_BATCH");
  assert.equal(batches[0].spans[0].startSec,1000);
  assert.equal(batches[0].spans[0].endSec,1003);
  assert.equal(batches[1].spans.length,3);
  assert.equal(batches[1].preview.length,1);
  assert.equal(batches[1].spans.at(-1).endSec,1021);
  assert.ok(calls.some(m=>m.replace && m.cues[0].translation==="完整句"));
  capture.feed(pcm,1040);
  capture.pause(false);
  for(let i=0;i<60;i++) capture.feed(pcm,1050+i*.1);
  await settle();
  const resumed=calls.find(m=>m.cues?.[0].startSec===1050).cues[0];
  assert.equal(resumed.startSec-resumed.offset,32);
  assert.deepEqual(errors,[]);
  let finish;
  const stale=[];
  const stopped=new CaptureTimeline(long,m=>{
    if(m.type==="TRANSCRIBE_PCM_CHUNK") return new Promise(r=>finish=r);
    stale.push(m);
  },assert.fail);
  for(let i=0;i<30;i++) stopped.feed(pcm,500+i*.1);
  stopped.stop();
  finish({ok:true,cues:[{startSec:0,endSec:3,text:"late"}]});
  await settle();
  assert.deepEqual(stale,[]);
});

test("worker shares cloud and MLX ASR, accepts 28+8 with history and rejects stale capture sessions", async () => {
  for (const runMode of ["local","cloud"]) {
    const pages=[],requests=[],texts=[];
    let handler;
    const configStore={configVersion:2,...long,runMode,openaiAsrApiKey:"fixture-key",speakerDiarization:false};
    const backing={configStore,backendToken:"test"};
    const store={get:async()=>({...backing}),set:async obj=>Object.assign(backing,obj),
      remove:async key=>{delete backing[key];},setAccessLevel(){}};
    const chrome={
      runtime:{getURL:p=>"chrome-extension://test/"+p,onMessage:{addListener:fn=>handler=fn},
        getContexts:async()=>[{}],sendMessage:async m=>m.type==="OFFSCREEN_LIST" ?
          {sessions:[backing["pansub:session:8"]]} : {ok:true}},
      storage:{local:store,session:store},action:{setBadgeText(){},setBadgeBackgroundColor(){}},
      tabs:{onUpdated:{addListener(){}},onRemoved:{addListener(){}},sendMessage:async(_,m)=>{
        pages.push(m);return {ok:true};
      }},
    };
    const env={crypto,TextEncoder,chrome,importScripts(){},AbortController,AbortSignal,URL,performance,console,atob,Blob,FormData,
      fetch:async(url,opts)=>{
        requests.push(url);
        if(!url.endsWith("/chat/completions")) return Response.json({text:"spoken words"});
        texts.push(JSON.parse(opts.body).messages);
        const source=texts.length===1 ? Array.from({length:28},(_,i)=>"spoken words "+i) : Array.from({length:8},(_,i)=>"spoken words "+(28+i));
        const content=JSON.stringify({cues:[{en:source.join(" "),zh:"完整句"}]});
        return Response.json({choices:[{message:{content}}]});
      }};
    function loadWorker() {
      const context={...env};
      runInNewContext(code("background.js"),context);
    }
    loadWorker();
    const dispatch=(m,sender="offscreen")=>new Promise(resolve=>handler({tabId:8,sessionId:backing["pansub:session:8"]?.sessionId,...m},
      {url:chrome.runtime.getURL(sender+".html")},resolve));
    assert.ok((await dispatch({type:"START_CAPTURE",streamId:"test"},"popup")).ok);
    const batchId="batch-1";
    assert.ok((await dispatch({type:"CAPTURE_BATCH_OPEN",batchId})).ok);
    assert.equal(backing["pansub:session:8"].batchId,batchId);
    assert.ok(!JSON.stringify(backing["pansub:session:8"]).includes("fixture-key"));
    loadWorker(); // worker suspension during a long pause
    assert.equal((await dispatch({type:"GET_STATE"},"popup")).state.source,"capture");
    const pcm=Buffer.alloc(32000,1).toString("base64");
    const asr=await dispatch({type:"TRANSCRIBE_PCM_CHUNK",batchId,pcm});
    assert.equal(asr.ok,true,asr.error);
    assert.equal(asr.cues[0].startSec,0);
    assert.equal(asr.cues[0].endSec,1);
    assert.match(requests[0],runMode==="local"?/transcribe-pcm/:/audio\/transcriptions/);
    const spans=Array.from({length:36},(_,i)=>({text:"spoken words "+i,startSec:i,endSec:i+1}));
    const message={type:"RESEGMENT_TRANSLATE_BATCH",batchId,spans:spans.slice(0,28),preview:spans.slice(28)};
    const translated=await dispatch(message);
    assert.ok(translated.ok,translated.error);
    assert.equal(translated.cues[0].translation,"完整句");
    assert.equal(translated.cues[0].endSec,28);
    assert.match(texts[0].at(-1).content,/下文参考[\s\S]*spoken words 35/);
    assert.ok((await dispatch({...message,spans:spans.slice(28),preview:[]})).ok);
    assert.ok(texts[1].some(m=>m.role==="assistant" && m.content.includes("完整句")));
    assert.equal((await dispatch({...message,spans:spans.slice(0,29)})).ok,false);
    assert.ok((await dispatch({type:"CAPTURE_BATCH_CUES",batchId,cues:translated.cues})).ok);
    assert.ok(pages.some(m=>m.type==="CAPTURE_BATCH_CUES"));
    assert.ok(!JSON.stringify(pages).includes("fixture-key"));
    await dispatch({type:"CAPTURE_BATCH_CLOSE",batchId});
    assert.equal(await dispatch(message),undefined);
    assert.equal(texts.length,2);
    await dispatch({type:"STOP_CAPTURE"},"popup");
    assert.equal(backing["pansub:session:8"],undefined);
  }
});

test("offscreen switches 16/24 kHz on live changes and fallback, isolates pause/reset, keeps realtime dubbing streaming", async t => {
  const nodes=[],calls=[],stream=[],tracks=[];
  const mockChrome={runtime:{id:"test",getURL:s=>s,sendMessage:async m=>{
    calls.push(m);
    if(m.type==="TRANSCRIBE_PCM_CHUNK") return {ok:true,cues:[{startSec:0,endSec:3,text:"spoken words"}]};
    if(m.type==="RESEGMENT_TRANSLATE_BATCH") return {ok:true,cues:[{...m.spans[0],translation:"完整句"}]};
    return {ok:true};
  }}};
  class MockAudioWorkletNode {
    port={log:[],postMessage(m){this.log.push(m);},close(){}};
    constructor(){nodes.push(this);}
    connect(){return this;}
    disconnect(){}
  }
  class MockAudioContext {
    currentTime=0;
    audioWorklet={addModule(){}};
    createMediaStreamSource(){return {connect:n=>n};}
    createGain(){return {connect(){},disconnect(){},gain:{cancelScheduledValues(){},setValueAtTime(){}}};}
    close(){}
  }
  class Stream {
    constructor(cfg){this.model=cfg.openaiAsrModel;}
    start(){stream.push(this.model);}
    feedPCM16(data){stream.push(data.byteLength);}
    stop(){} flush(){} updateConfig(){}
  }
  const saved = {
    chrome: globalThis.chrome,
    AudioWorkletNode: globalThis.AudioWorkletNode,
    AudioContext: globalThis.AudioContext,
    WebSocket: globalThis.WebSocket,
    navigatorDesc: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
  };
  globalThis.chrome = mockChrome;
  globalThis.AudioWorkletNode = MockAudioWorkletNode;
  globalThis.AudioContext = MockAudioContext;
  globalThis.WebSocket = { OPEN: 1 };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          const track = { stopped: false, stop() { this.stopped = true; } };
          tracks.push(track);
          return { getAudioTracks: () => [track], getTracks: () => [track] };
        },
      },
    },
  });
  t.after(() => {
    globalThis.chrome = saved.chrome;
    globalThis.AudioWorkletNode = saved.AudioWorkletNode;
    globalThis.AudioContext = saved.AudioContext;
    globalThis.WebSocket = saved.WebSocket;
    if (saved.navigatorDesc) Object.defineProperty(globalThis, "navigator", saved.navigatorDesc);
  });
  const handler = createOffscreenMessageHandler({
    LiveTranscribeEngine: Stream,
    RealtimeTranslateEngine: Stream,
  });
  const dispatch=(type,rest={})=>new Promise(resolve=>handler({type,target:"offscreen",sessionId:"fixture",tabId:8,...rest},{id:"test",url:"background.js"},resolve));
  const start=cloudConfig=>dispatch("OFFSCREEN_START",{tabId:8,cloudConfig});
  const sync=action=>dispatch("OFFSCREEN_MEDIA_SYNC",{action});
  const update=sec=>dispatch("OFFSCREEN_UPDATE_CONFIG",{cloudConfig:{lookaheadDelaySec:sec}});
  const count=(type,tabId=8)=>calls.filter(m=>m.type===type && m.tabId===tabId).length;
  assert.ok((await start(long)).ok);
  const port=nodes[1].port;
  const cmd=()=>port.log.at(-1);
  const feed=(n,generation=cmd().generation)=>{
    for(let i=0;i<n;i++) port.onmessage({data:{generation,startSec:i/10,pcm:new Int16Array(cmd().targetRate/10).fill(3000).buffer}});
  };
  feed(30);
  assert.equal(count("TRANSCRIBE_PCM_CHUNK"),0);
  await sync("start");
  assert.equal(cmd().targetRate,16000);
  feed(30); await settle();
  assert.equal(count("RESEGMENT_TRANSLATE_BATCH"),1);
  assert.equal(count("CAPTURE_BATCH_CUES"),2);
  await dispatch("OFFSCREEN_MEDIA_SYNC", {action:"seek_in_buffer", delaySec:10});
  assert.deepEqual(nodes[0].port.log.at(-1),{type:"seek_in_buffer",delaySec:10});
  const afterCut=nodes[0].port.log.length;
  await update(30);
  assert.equal(nodes[0].port.log.length,afterCut,"ordinary config refresh preserves the short cut");
  assert.ok((await dispatch("OFFSCREEN_START",{tabId:9,cloudConfig:long})).ok);
  await dispatch("OFFSCREEN_MEDIA_SYNC",{tabId:9,action:"start"});
  await sync("pause");
  feed(30);
  const other=nodes[3].port;
  for(let i=0;i<30;i++) other.onmessage({data:{generation:other.log.at(-1).generation,startSec:i/10,
    pcm:new Int16Array(1600).fill(3000).buffer}});
  await settle();
  assert.equal(count("TRANSCRIBE_PCM_CHUNK"),1);
  assert.equal(count("RESEGMENT_TRANSLATE_BATCH",9),1);
  assert.equal(new Set(calls.filter(m=>m.type==="CAPTURE_BATCH_OPEN").map(m=>m.batchId)).size,2);
  await dispatch("OFFSCREEN_STOP",{tabId:9});
  assert.equal(other.onmessage,null);
  assert.deepEqual(tracks.map(t=>t.stopped),[false,true]);
  await dispatch("OFFSCREEN_RESET_CONTEXT");
  await sync("resume");
  assert.equal(count("CAPTURE_BATCH_OPEN"),2);
  feed(30); await settle();
  assert.equal(count("TRANSCRIBE_PCM_CHUNK"),2);
  const previous=cmd().generation;
  await sync("fallback_realtime");
  assert.equal(cmd().targetRate,24000);
  feed(1,previous);feed(1);
  assert.deepEqual(stream,["gpt-live-transcribe",4800]);
  assert.equal(nodes[0].port.log.at(-1).delaySec,0);
  await update(0);
  await update(30);
  await sync("start");
  assert.equal(cmd().targetRate,16000);
  assert.equal(count("CAPTURE_BATCH_OPEN"),3);
  await update(0);
  feed(1);
  assert.equal(stream.at(-1),4800);
  await update(8);
  await sync("start");
  feed(1);
  assert.equal(stream.at(-1),4800);
  await dispatch("OFFSCREEN_STOP");
  assert.ok((await start({...long,openaiAsrModel:"gpt-realtime-translate",realtimeDubbingEnabled:true})).ok);
  await sync("start");
  assert.equal(stream.at(-1),"gpt-realtime-translate");
  await update(0);
  await update(60);
  await sync("start");
  assert.equal(stream.filter(m=>m==="gpt-realtime-translate").length,1);
  assert.equal(nodes.at(-1).port.log.at(-1).targetRate,24000);
  assert.equal(count("CAPTURE_BATCH_OPEN"),3);
  await dispatch("OFFSCREEN_STOP");
});

test("original-only capture leaves the startup burst and skips translation and silent windows", async () => {
  const durations=[], rows=[];
  const capture=new CaptureTimeline({...long,translationEnabled:false},async m=>{
    if(m.type==="TRANSCRIBE_PCM_CHUNK"){
      const duration=Buffer.from(m.pcm,"base64").length/32000;
      durations.push(duration);
      return {ok:true,cues:[{startSec:0,endSec:duration,text:"source only"}]};
    }
    assert.equal(m.type,"CAPTURE_BATCH_CUES");
    rows.push(...m.cues);
  },assert.fail);
  for(let i=0;i<150;i++) {
    capture.feed(new Int16Array(1600).fill(i<90?3000:0),2000+i*.1);
    if(i%10===9) await settle();
  }
  assert.deepEqual(durations,[3,6]);
  assert.equal(rows.length,2);
  assert.ok(rows.every(r=>!r.needsTranslation));
  capture.stop();
});
