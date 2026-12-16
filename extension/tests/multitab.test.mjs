import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
const code = name=>readFileSync(new URL("../dist/"+name+".js",import.meta.url),"utf8");
const pause=()=>new Promise(resolve=>setImmediate(resolve));

function store(data={}) {
  return {data,get:async()=>structuredClone(data),set:async patch=>Object.assign(data,structuredClone(patch)),
    remove:async key=>{delete data[key];},setAccessLevel(){}};
}
function worker({earlyEvent=false}={}){
  let handler,remove,active=1,open=false,created=0,closed=0;
  const sent=[],audio=[],prompts=[],session=store();
  const chrome={
    runtime:{getURL:p=>"chrome-extension://fixture/"+p,onMessage:{addListener(fn){handler=fn;}},
      getContexts:async()=>open?[{}]:[],sendMessage:async m=>{if(m.target==="offscreen")audio.push(m);
        if (m.type==="OFFSCREEN_START" && earlyEvent) {
          await new Promise(resolve=>handler({type:"STREAM_EVENT",tabId:m.tabId,sessionId:m.sessionId,
              event:{type:"ws_state",connected:true}},{url:chrome.runtime.getURL("offscreen.html")},resolve));
        }
        if(m.type==="OFFSCREEN_LIST")return {sessions:audio.filter(x=>x.type==="OFFSCREEN_START")};
        return {ok:true};}},
    scripting:{executeScript:async ({target})=>[{frameId:0,documentId:"doc"+target.tabId,result:true}]},
    offscreen:{async createDocument(){created++;open=true;},async closeDocument(){closed++;open=false;}},
    storage:{local:store({configStore:{configVersion:2,openaiAsrApiKey:"fixture",sourceLanguage:"ja",lookaheadDelaySec:30}}),session},
    action:{setBadgeText(){},setBadgeBackgroundColor(){}},
    tabs:{get:async()=>({incognito:false,url:"https://www.youtube.com/watch?v=test"}),query:async()=>[{id:active}],
      onUpdated:{addListener(){}},onRemoved:{addListener(fn){remove=fn;}},
      sendMessage:async(tabId,m,options)=>{
        sent.push({tabId,...m,options});
        if(m.type==="PROBE_PAGE")return {source:tabId===1?"native":"mse",videoId:"v"+tabId};
        return {ok:true};
      }}
  };
  function load(){
    const env={crypto,TextEncoder,chrome,console,URL,AbortSignal,AbortController,performance,importScripts(){},
      fetch:async(_,opts)=>{
        const body=JSON.parse(opts.body);prompts.push(body.messages);
        return Response.json({choices:[{message:{content:JSON.stringify({cues:[{en:body.messages.at(-1).content.split("【本段】\n").at(-1).trim(),zh:"译文"}]})}}]});
      }};
    runInNewContext(code("background"),env);
  }
  load();
  const popup={url:chrome.runtime.getURL("popup.html")};
  const frame=id=>({url:"https://www.youtube.com/watch?v=v"+id,tab:{id},frameId:0,documentId:"doc"+id});
  const send=(type,extra={},sender=popup)=>new Promise(r=>handler({type,...extra},sender,r));
  const translate=(id,text)=>send("RESEGMENT_TRANSLATE_BATCH",{videoId:"v"+id,spans:[{text,startSec:0,endSec:2}]},frame(id));
  return {send,translate,frame,load,storage:chrome.storage,remove:id=>remove(id),active:id=>active=id,
    sent,audio,prompts,session,documents:()=>[created,closed]};
}

test("two page sessions keep independent histories, logs, active popup, configuration and worker restore",async()=>{
  const w=worker();
  for(const tabId of [1,2])assert.ok((await w.send("START_PAGE_SESSION",{tabId})).ok);
  assert.equal((await w.send("GET_STATE")).state.source,"native");
  assert.ok((await w.translate(1,"始めましょう。")).ok);
  assert.ok((await w.translate(2,"妹です。")).ok);
  assert.ok((await w.translate(1,"こんにちは。")).ok);
  assert.equal(w.prompts.length,3);
  assert.ok(!JSON.stringify(w.prompts[1]).includes("始めましょう"));
  assert.ok(JSON.stringify(w.prompts[2]).includes("始めましょう"));
  await w.send("DEBUG_LOG",{msg:"private-one",tabId:2},w.frame(1));
  w.active(2);
  assert.ok(!(await w.send("GET_DEBUG_LOGS")).logs.some(l=>l.msg==="private-one"));
  await w.send("LOOKAHEAD_CONFIG",{config:{lookaheadDelaySec:60}});
  assert.deepEqual(w.sent.filter(m=>m.type==="PAGE_CONFIG").map(m=>m.tabId),[2]);
  assert.equal((await w.send("GET_STATE",{tabId:1})).state.lookaheadDelaySec,30);
  w.load();
  assert.equal((await w.send("GET_STATE")).state.source,"mse");
  assert.equal((await w.send("GET_STATE",{tabId:1})).state.lookaheadDelaySec,30);
  assert.ok((await w.send("GET_DEBUG_LOGS",{tabId:1})).logs.some(l=>l.msg==="private-one"));
  await w.send("STOP_CAPTURE");
  assert.ok((await w.translate(1,"残っています。")).ok);
  assert.ok(JSON.stringify(w.prompts.at(-1)).includes("こんにちは"));
  assert.ok(!JSON.stringify(w.prompts.at(-1)).includes("妹です"));
  assert.equal(await w.translate(2,"終了"),undefined);
  w.remove(1);await pause();
  assert.equal((await w.send("GET_STATE",{tabId:1})).state.capturing,false);
});

test("two concurrent captures share one offscreen document and coexist with native page",async()=>{
  const w=worker();
  await w.send("START_PAGE_SESSION",{tabId:1});
  await Promise.all([2,3].map(tabId=>w.send("START_CAPTURE",{tabId,streamId:"stream"+tabId})));
  assert.deepEqual(w.documents(),[1,0]);
  for(const tabId of [1,2,3])assert.ok((await w.send("GET_STATE",{tabId})).state.capturing);
  w.active(3);
  await w.send("SET_DUBBING",{enabled:true});
  await w.send("MEDIA_SYNC",{action:"pause",tabId:3},w.frame(2));
  assert.deepEqual(w.audio.filter(m=>m.type==="OFFSCREEN_DUBBING").map(m=>m.tabId),[3]);
  assert.deepEqual(w.audio.filter(m=>m.type==="OFFSCREEN_MEDIA_SYNC").map(m=>m.tabId),[2]);
  w.load();
  await w.send("GET_STATE");
  w.remove(2);await pause();
  assert.deepEqual(w.documents(),[1,0]);
  assert.ok((await w.send("GET_STATE")).state.capturing);
  await w.send("STOP_CAPTURE");
  assert.deepEqual(w.audio.filter(m=>m.type==="OFFSCREEN_STOP").map(m=>m.tabId),[2,3]);
  assert.deepEqual(w.documents(),[1,1]);
  assert.ok((await w.translate(1,"続きです。")).ok);
});

test("capture accepts early events, rejects stale sessions and discards missing streams on restore",async()=>{
  const w=worker({earlyEvent:true});
  const start=await w.send("START_CAPTURE",{tabId:2,streamId:"fixture"});
  assert.equal(start.state.wsConnected,true);
  const msg={type:"ws_state",connected:false};
  await w.send("STREAM_EVENT",{tabId:2,event:msg,sessionId:"stale"},{url:"chrome-extension://fixture/offscreen.html"});
  assert.equal((await w.send("GET_STATE",{tabId:2})).state.wsConnected,true);
  w.audio.length=0;
  w.load();
  assert.equal((await w.send("GET_STATE",{tabId:2})).state.capturing,false);
  assert.equal(w.session.data["pansub:session:2"],undefined);
});

test("restoration failure cannot disable unrelated RPC and owner scopes",async()=>{
  const w=worker();
  w.session.get=async()=>{throw Error("storage unavailable")};
  w.load();
  assert.equal((await w.send("GET_STATE")).ok,true);
  assert.ok((await w.send("LATENCY_STATS")).stats);
  assert.equal(await w.send("SAVE_PREFS",{prefs:{zhSize:10}},w.frame(1)),undefined);
  assert.ok((await w.send("START_PAGE_SESSION",{tabId:1})).ok);
  assert.equal(await w.send("CLEAR_LATENCY",{},w.frame(1)),undefined);
  assert.equal(await w.send("CLEAR_TRANSLATION_CACHE",{cacheKey:""},w.frame(1)),undefined);
  assert.equal(await w.send("GET_TRANSLATION_CACHE",{videoId:"v1",cacheKey:"v2/native/ja/test"},w.frame(1)),undefined);
  assert.equal(await w.send("SAVE_TRANSLATION_CACHE",{videoId:"v1",cacheKey:"x",entry:{videoId:"v2",source:"native"}},w.frame(1)),undefined);
  await w.send("LOOKAHEAD_CONFIG",{config:{lookaheadDelaySec:55}},w.frame(1));
  assert.equal(w.storage.local.data.configStore.lookaheadDelaySec,30);
});

test("switching language flushes the page and probes a new track with a separate cache",async()=>{
  const w=worker();
  await w.send("START_PAGE_SESSION",{tabId:1});
  w.storage.local.data.configStore.sourceLanguage="ko";
  const updated=await w.send("UPDATE_CLOUD_CONFIG",{tabId:1});
  assert.ok(updated.ok);
  assert.deepEqual(w.sent.filter(m=>m.type==="PROBE_PAGE").map(m=>m.settings.sourceLanguage),["ja","ko"]);
  assert.deepEqual(w.sent.filter(m=>m.type==="OVERLAY_STATE").map(m=>m.active),[true,false,true]);
  assert.equal(await w.send("GET_TRANSLATION_CACHE",{videoId:"v1",cacheKey:"v1/native/ja/gpt-6.1-terra"},w.frame(1)),undefined);
});
