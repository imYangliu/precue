import test from "node:test";
import assert from "node:assert/strict";
import * as PanSubConfig from "../src/shared/config-store.ts";
import * as P from "../src/shared/subtitle-pipeline.ts";
import * as PanSubCloud from "../src/engine/index.ts";
test("Japanese with kanji, kana, hangul and other scripts never take the Chinese shortcut", () => {
  for (const text of ["始めましょう。","僕の母です。はじめまして。","誰ですか?妹です。","何歳ですか?7歳です。若いですね。",
      "ありがとう","猫ｶﾅ","新年ㇰ","先生 안녕하세요","中文 ㄱ","你 ᄒ","中文 мир","中文 العربية","中文 ไทย","Français","Über","español"]) {
    assert.equal(P.isMostlyChineseText(text,"zh"),false,text);
    assert.equal(P.isMostlyChineseText(text),false,text);
  }
  for(const lang of ["ja","ko","en","fr","de","es","ru"]){
    assert.equal(PanSubConfig.normalizeStore({sourceLanguage:lang}).sourceLanguage,lang);
    assert.equal(P.isMostlyChineseText("東京",lang),false);
  }
  assert.equal(P.isMostlyChineseText("大家好，今天聊聊 GPU"),true);
  assert.equal(P.isMostlyChineseText("彼得森 Jordan Peterson 昨天在节目里说得很对"),true);
  assert.equal(P.isMostlyChineseText("今天对比一下 ChatGPT 和 OpenAI 最新模型"),true);
  assert.equal(P.isMostlyChineseText("Welcome to the Jordan Peterson podcast 关于心理学"),false);
  assert.equal(P.isMostlyChineseText("僕の母です","ja","zh"),true);
  assert.equal(P.isMostlyChineseText("東京","zh","ja"),false);
});

test("Unicode cue anchors recover the next phrase after a pause",()=>{
  for(const [a,b] of [["母です","初めまして"],["우리 가족","안녕 친구"],["À bientôt","Été passé"],["Buenos días","¿Cómo estás?"],["Über alles","Äpfel mögen"],["Утро здесь","Добрый день"]]){
    const spans=[{startSec:0,endSec:2,text:a},{startSec:4,endSec:8,text:b}];
    const cues=P.alignResegmentedCues(spans,[{en:a,zh:"甲"},{en:b,zh:"乙"}]);
    assert.equal(cues[1].startSec,4,b);
    assert.equal(cues[1].endSec,8);
  }
});

test("file ASR sends explicit language only and respects source over model guess",async t=>{
  let sent;
  t.mock.method(globalThis,"fetch",async(_,opts)=>{
    sent=opts.body.get("language");
    return Response.json({text:"東京",language:"zh"});
  });
  for(const sourceLanguage of ["auto","ja","ko","fr","de","es","ru","zh"]){
    const events=[];
    const engine=new PanSubCloud.CloudStreamingEngine({sourceLanguage,openaiAsrApiKey:"fixture",openaiAsrModel:"gpt-transcribe",speakerDiarization:false,translationEnabled:false},ev=>events.push(ev));
    await engine.processFuturePCM(new Int16Array(16000),new AbortController().signal);
    engine.stop();
    assert.equal(sent,sourceLanguage==="auto"?null:sourceLanguage);
    assert.equal(events.find(e=>e.type==="final").already_chinese,["auto","zh"].includes(sourceLanguage));
  }
});

test("a gap after a one-second future utterance is not a forced drain",()=>{
  const rows=[{text:"誰ですか",startSec:12,endSec:13},{text:"妹です",startSec:19,endSec:21}];
  assert.equal(P.planSemanticBatch(rows,0,P.batchBudget(30)),null);
  assert.equal(P.planSemanticBatch(rows,11,P.batchBudget(30)).spans.length,1);
  assert.equal(P.mergeCaptionCues([{text:"東京",startSec:0,endSec:1},{text:"です",startSec:1,endSec:2}])[0].text,"東京です");
});
