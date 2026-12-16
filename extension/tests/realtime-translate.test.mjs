import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { normalizeStore, toRuntimeCloudConfig } from "../src/shared/config-store.ts";
import { RealtimeTranslateEngine, CloudStreamingEngine, batchAsrModel } from "../src/engine/index.ts";
import { LatencyTelemetry } from "../src/shared/lookahead-core.ts";
const model = "gpt-realtime-translate";
const config = { openaiAsrModel:model, openaiAsrBaseUrl:"http://localhost:9001/custom/v1/",
  openaiAsrApiKey:"mock", sourceLanguage:"en", lookaheadEnabled:false };
const frame = new Int16Array(2400).fill(4000);
const encoded = Buffer.from(frame.buffer).toString("base64");

function mockService(t, rejectFormat=false) {
  const requests=[], sockets=[];
  t.mock.method(globalThis,"fetch",async (url,init)=>{
    requests.push({url,method:init.method,auth:init.headers.Authorization,body:JSON.parse(init.body)});
    if (rejectFormat && requests.length===1)
      return Response.json({error:{param:"session.audio.input.format"}},{status:400});
    return Response.json({value:"temporary"});
  });
  class Socket {
    static OPEN=1;
    constructor(url,protocols) {
      this.url=url;
      this.protocols=protocols;
      this.sent=[];
      this.readyState=0;
      sockets.push(this);
    }
    open(){this.readyState=1;this.onopen();}
    send(json){assert.equal(this.readyState,1);this.sent.push(JSON.parse(json));}
    event(type,delta,more={}){this.onmessage({data:JSON.stringify({type,delta,...more})});}
    close(){this.readyState=3;this.onclose?.();}
  }
  const saved=globalThis.WebSocket;
  globalThis.WebSocket=Socket;
  t.after(()=>{globalThis.WebSocket=saved;});
  return {requests,sockets};
}

test("the realtime translation model and opt-in dubbing survive normalization",()=>{
  assert.equal(normalizeStore().realtimeDubbingEnabled,false);
  assert.equal(normalizeStore({realtimeDubbingEnabled:"false"}).realtimeDubbingEnabled,false);
  const c=toRuntimeCloudConfig({...config,realtimeDubbingEnabled:true});
  assert.equal(c.openaiAsrModel,model);
  assert.equal(c.realtimeDubbingEnabled,true);
});

test("translation handshake, PCM, bilingual coalescing, overlapping timing and graceful close",async t=>{
  const {requests,sockets}=mockService(t);
  let now=10000, tick=200;
  t.mock.method(Date,"now",()=>now);
  t.mock.method(performance,"now",()=>tick);
  const events=[];
  const engine=new RealtimeTranslateEngine(config,e=>events.push(e));
  t.after(()=>engine.stop());
  await engine.start();
  assert.equal(requests.length,1);
  const req=requests[0], ws=sockets[0];
  assert.equal(req.url,config.openaiAsrBaseUrl+"realtime/translations/client_secrets");
  assert.equal(req.method,"POST");
  assert.equal(req.auth,"Bearer mock");
  assert.equal(req.body.session.model,model);
  assert.equal(req.body.session.audio.output.language,"zh");
  assert.deepEqual(req.body.session.audio.input.format,{type:"audio/pcm",rate:24000});
  assert.equal(ws.url,"ws://localhost:9001/custom/v1/realtime/translations");
  assert.deepEqual(ws.protocols,["realtime","openai-insecure-api-key.temporary"]);
  ws.open();
  assert.equal(ws.sent[0].type,"session.update");
  assert.equal(ws.sent[0].session.audio.output.language,"zh");
  assert.deepEqual(ws.sent[0].session.audio.input.format,req.body.session.audio.input.format);
  assert.equal(ws.sent[0].session.audio.input.transcription.language,"en");
  engine.feedPCM16(frame.buffer);
  assert.deepEqual(ws.sent[1],{type:"session.input_audio_buffer.append",audio:encoded});
  assert.ok(events.some(e=>e.type==="vad"&&e.speaking));
  ws.event("session.input_transcript.delta","Next");
  ws.event("session.input_transcript.delta"," up.");
  now+=200;
  ws.event("session.output_transcript.delta","接下来。");
  assert.equal(events.at(-1).translation,"接下来。");
  assert.equal(events.at(-1).text,"Next up.");
  assert.equal(events.at(-1).type,"partial");
  assert.equal(events.some(e=>e.type==="final"),false);
  tick+=300;
  now+=300;
  engine.feedPCM16(frame.buffer);
  ws.event("session.input_transcript.delta"," Here are our games.");
  ws.event("response.audio_transcript.delta","我们来看看");
  now+=300;
  ws.event("response.output_audio_transcript.delta","这次参展的几款游戏，以及它们的最新预告。");
  const finals=events.filter(e=>e.type==="final");
  assert.equal(finals.length,1);
  assert.equal(finals[0].text,"Next up. Here are our games.");
  assert.equal(finals[0].needs_translation,false);
  assert.ok(finals[0].speaker);
  const done=events.at(-1);
  assert.equal(done.type,"translation_final");
  assert.equal(done.id,finals[0].id);
  assert.equal(done.translation,"接下来。我们来看看这次参展的几款游戏，以及它们的最新预告。");
  assert.deepEqual([done.speech_start_ms,done.speech_end_ms,done.asr_done_ms,
    done.trans_first_delta_ms,done.trans_done_ms],[9900,10500,10500,10200,10800]);
  assert.ok(new LatencyTelemetry().add(done));
  engine.stop();
  assert.deepEqual(ws.sent.at(-1),{type:"session.close"});
  assert.equal(ws.readyState,3);
  assert.equal(requests.length,1);
});

test("rejected input options retry once each; delayed mode commits clean Chinese without a source",async t=>{
  const {sockets,requests}=mockService(t,true);
  const events=[];
  const engine=new RealtimeTranslateEngine({...config,lookaheadEnabled:true,lookaheadDelaySec:5},e=>events.push(e));
  t.after(()=>engine.stop());
  await engine.start();
  const ws=sockets[0];
  ws.open();
  assert.equal(requests.length,2);
  assert.equal(requests[1].body.session.audio.input.format,undefined);
  assert.ok(ws.sent[0].session.audio.input.transcription);
  ws.event("error",null,{error:{message:"Unknown parameter: audio.input.transcription"}});
  assert.equal(ws.sent[1].type,"session.update");
  assert.equal(ws.sent[1].session.audio.input.transcription,undefined);
  assert.equal(ws.sent[1].session.audio.output.language,"zh");
  ws.event("session.output_transcript.delta","大家好！");
  engine.flush();
  assert.ok(!events.some(e=>["partial","error"].includes(e.type)));
  const final=events.find(e=>e.type==="final");
  assert.equal(final.text,"大家好！");
  assert.equal(final.translation,final.text);
  assert.equal(final.already_chinese,true);
  assert.equal(final.needs_translation,false);
  assert.ok(requests.every(r=>!r.url.includes("chat/completions")));
});

test("Chinese-only partial, pause commit and audio variants respect live config",async t=>{
  const {sockets}=mockService(t);
  const events=[], audio=[];
  const engine=new RealtimeTranslateEngine(config,e=>events.push(e),pcm=>audio.push(pcm));
  t.after(()=>engine.stop());
  await engine.start();
  const ws=sockets[0];
  ws.open();
  t.mock.timers.enable({apis:["setTimeout"]});
  ws.event("session.output_transcript.delta","新作。");
  assert.equal(events.at(-1).translation,"新作。");
  t.mock.timers.tick(1000);
  assert.equal(events.at(-1).type,"partial");
  t.mock.timers.tick(300);
  assert.equal(events.at(-1).type,"translation_final");
  ws.event("session.output_audio.delta",encoded);
  assert.equal(audio.length,0);
  engine.updateConfig({realtimeDubbingEnabled:true});
  for(const name of ["session.output_audio.delta","response.output_audio.delta","response.translation_audio.delta"])
    ws.event(name,encoded);
  assert.equal(audio.length,3);
  assert.deepEqual(audio[0],frame);
  engine.updateConfig({realtimeDubbingEnabled:false});
  ws.event("session.output_audio.delta",encoded);
  assert.equal(audio.length,3);
  assert.equal(sockets.length,1);
});

test("MSE uploads gpt-transcribe even when capture uses the translation socket",async t=>{
  const calls=[];
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    calls.push([url,init.body.get("model")]);
    return Response.json({text:"Test audio."});
  });
  for(const speakerDiarization of [true,false]){
    assert.equal(batchAsrModel({...config,speakerDiarization}),"gpt-transcribe");
  }
  const engine=new CloudStreamingEngine({...config,translationEnabled:false},()=>{});
  await engine.processFuturePCM(new Int16Array(16000),new AbortController().signal);
  engine.stop();
  assert.deepEqual(calls,[[config.openaiAsrBaseUrl+"audio/transcriptions","gpt-transcribe"]]);
});

test("offscreen uses 24 kHz and contiguous audio scheduling, cancels queued speech and restores gain live",async t=>{
  const {sockets}=mockService(t);
  const messages=[], nodes=[], worklets=[], gainEvents=[];
  let handle;
  const chrome={runtime:{id:"unit",getURL:f=>f,onMessage:{addListener(fn){handle=fn;}},
    sendMessage:async m=>{messages.push(m);}}};
  class Node { connect(dest){this.destination=dest;return dest;} disconnect(){} }
  class Context {
    constructor(){this.currentTime=5;this.destination={};this.audioWorklet={addModule:async()=>{}};}
    createMediaStreamSource(){return new Node();}
    createGain(){return Object.assign(new Node(),{gain:{
      cancelScheduledValues(...args){gainEvents.push(["cancel",...args]);},
      setTargetAtTime(...args){gainEvents.push(["target",...args]);},
      setValueAtTime(...args){gainEvents.push(["set",...args]);}
    }});}
    createBuffer(channels,n,rate){
      assert.equal(channels,1);assert.equal(rate,24000);
      return {duration:n/rate,getChannelData:()=>new Float32Array(n)};
    }
    createBufferSource(){
      const node=Object.assign(new Node(),{start(s){this.startTime=s;},stop(){this.stopped=true;}});
      nodes.push(node);return node;
    }
    async close(){}
  }
  class Worklet extends Node {
    constructor(ctx,name,opts){super();this.name=name;this.opts=opts;this.port={postMessage(){},close(){}};worklets.push(this);}
  }
  const env={chrome,AudioContext:Context,AudioWorkletNode:Worklet,
    ArrayBuffer,Uint8Array,Int16Array,Float32Array,DataView,URL,console,Date,performance,
    setTimeout,clearTimeout,atob,btoa,crypto,AbortController,AbortSignal,Response,
    fetch:(...args)=>globalThis.fetch(...args),
    WebSocket:globalThis.WebSocket,
    navigator:{mediaDevices:{getUserMedia:async()=>({getAudioTracks:()=>[],getTracks:()=>[]})}}};
  runInNewContext(await readFile(new URL("../dist/offscreen.js",import.meta.url),"utf8"),env);
  const send=(type,extra={})=>new Promise(resolve=>handle({target:"offscreen",type,tabId:1,sessionId:"test",...extra},{id:"unit",url:"background.js"},resolve));
  assert.equal((await send("OFFSCREEN_START",{cloudConfig:config,runMode:"cloud",tabId:1})).ok,true);
  await new Promise(resolve=>setImmediate(resolve));
  const ws=sockets[0];
  ws.open();
  const pcm=worklets.find(w=>w.name==="pcm-16k-processor");
  assert.equal(pcm.opts.processorOptions.targetRate,24000);
  pcm.port.onmessage({data:frame.buffer});
  assert.equal(ws.sent.at(-1).type,"session.input_audio_buffer.append");
  await send("OFFSCREEN_DUBBING",{enabled:true});
  ws.event("session.output_audio.delta",encoded);
  ws.event("session.output_audio.delta",encoded);
  assert.equal(nodes[1].startTime,nodes[0].startTime+.1);
  assert.ok(gainEvents.some(([action,v])=>action==="target"&&v===.22));
  await send("OFFSCREEN_UPDATE_CONFIG",{cloudConfig:{...config,realtimeDubbingEnabled:false}});
  assert.ok(nodes.every(n=>n.stopped));
  assert.deepEqual(gainEvents.at(-1),["set",1,5]);
  await send("OFFSCREEN_DUBBING",{enabled:true});
  ws.event("session.output_audio.delta",encoded);
  await send("OFFSCREEN_STOP");
  assert.equal(nodes.length,3);
  assert.ok(nodes.every(n=>n.stopped));
  assert.equal(sockets.length,1);
  assert.equal(ws.sent.at(-1).type,"session.close");
  assert.equal(JSON.stringify(messages).includes(encoded),false);
});
