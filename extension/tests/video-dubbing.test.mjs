import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { normalizeStore, toRuntimeCloudConfig, videoDubbingSettings } from "../src/shared/config-store.ts";
import { synthesizeSpeechWithCloudAPI, resolveTtsVoice } from "../src/engine/index.ts";
import {
  TimelineDubbingController,
  computePlaybackFit,
  groupDubbingBatches,
  selectPrefetchCandidates,
} from "../src/content/video-dubbing.ts";

function makeMockVideo(initialVolume = 0.8) {
  const listeners = new Map();
  let volume = initialVolume;
  const video = {
    currentTime: 0,
    paused: false,
    ended: false,
    seeking: false,
    playbackRate: 1,
    get volume() { return volume; },
    set volume(v) {
      volume = Math.max(0, Math.min(1, Number(v)));
      video.dispatchEvent("volumechange");
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(type) {
      for (const fn of [...(listeners.get(type) || [])]) fn({ type, target: video });
    },
  };
  return video;
}

function makeMockAudioContext(durationSec = 2.0) {
  const startedSources = [];
  const ctx = {
    state: "running",
    currentTime: 10,
    destination: { kind: "destination" },
    resume: async () => { ctx.state = "running"; },
    close: () => { ctx.state = "closed"; },
    createGain() {
      return {
        gain: {
          value: 1,
          cancelScheduledValues() {},
          setValueAtTime(v) { this.value = v; },
          linearRampToValueAtTime(v) { this.value = v; },
        },
        connect() {},
        disconnect() {},
      };
    },
    createBufferSource() {
      const src = {
        buffer: null,
        playbackRate: { value: 1 },
        stopped: false,
        startedAt: null,
        onended: null,
        connect() {},
        disconnect() {},
        start(when = 0) {
          this.startedAt = when;
          startedSources.push(this);
        },
        stop() {
          this.stopped = true;
        },
      };
      return src;
    },
    async decodeAudioData(arrayBuffer) {
      return { duration: durationSec, byteLength: arrayBuffer.byteLength };
    },
    startedSources,
  };
  return ctx;
}

test("video dubbing config normalizes defaults, bounds, and runtime projection", () => {
  const def = normalizeStore();
  assert.equal(def.videoDubbingEnabled, false);
  assert.equal(def.videoDubbingMode, "duck");
  assert.equal(def.videoDubbingVoice, "coral");
  assert.equal(def.videoDubbingModel, "gpt-4o-mini-tts");
  assert.equal(def.videoDubbingOriginalVolume, 0.12);

  const custom = normalizeStore({
    videoDubbingEnabled: true,
    videoDubbingMode: "mute",
    videoDubbingVoice: "onyx",
    videoDubbingModel: "tts-1",
    videoDubbingOriginalVolume: 0.9, // clamped to 0.5
  });
  assert.equal(custom.videoDubbingEnabled, true);
  assert.equal(custom.videoDubbingMode, "mute");
  assert.equal(custom.videoDubbingVoice, "onyx");
  assert.equal(custom.videoDubbingModel, "tts-1");
  assert.equal(custom.videoDubbingOriginalVolume, 0.5);

  const invalid = videoDubbingSettings({
    videoDubbingEnabled: "yes",
    videoDubbingMode: "loud",
    videoDubbingVoice: "unknown",
    videoDubbingModel: "bad-model",
    videoDubbingOriginalVolume: -3,
  });
  assert.deepEqual(invalid, {
    videoDubbingEnabled: false,
    videoDubbingMode: "duck",
    videoDubbingVoice: "coral",
    videoDubbingModel: "gpt-4o-mini-tts",
    videoDubbingOriginalVolume: 0,
  });

  const runtime = toRuntimeCloudConfig(custom);
  assert.equal(runtime.videoDubbingEnabled, true);
  assert.equal(runtime.videoDubbingMode, "mute");
  assert.equal(runtime.videoDubbingVoice, "onyx");
  assert.equal(runtime.videoDubbingModel, "tts-1");
});

test("OpenAI TTS client rotates voices per speaker and retries without instructions on 400", async t => {
  assert.equal(resolveTtsVoice("coral", ""), "coral");
  assert.equal(resolveTtsVoice("coral", "A"), "coral");
  const voiceB = resolveTtsVoice("coral", "B");
  const voiceC = resolveTtsVoice("coral", "C");
  assert.notEqual(voiceB, "coral");
  assert.notEqual(voiceC, "coral");
  assert.notEqual(voiceB, voiceC);

  const requests = [];
  const fakeAudio = new Uint8Array(128).fill(7);
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, auth: init.headers.Authorization, body });
    if (requests.length === 1) {
      return new Response(JSON.stringify({ error: { message: "unknown_parameter: instructions" } }), { status: 400 });
    }
    return new Response(fakeAudio, { status: 200, headers: { "content-type": "audio/mpeg" } });
  });

  const res = await synthesizeSpeechWithCloudAPI({
    text: "欢迎回来，今天我们来测试中文配音。",
    speaker: "B",
    config: {
      openaiAsrBaseUrl: "https://api.example.test/v1/",
      openaiAsrApiKey: "sk-test-123",
      videoDubbingModel: "gpt-4o-mini-tts",
      videoDubbingVoice: "coral",
    },
  });

  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, "https://api.example.test/v1/audio/speech");
  assert.equal(requests[0].auth, "Bearer sk-test-123");
  assert.equal(requests[0].body.voice, voiceB);
  assert.ok(requests[0].body.instructions);
  assert.equal(requests[1].body.instructions, undefined);
  assert.equal(res.voice, voiceB);
  assert.equal(res.mimeType, "audio/mpeg");
  assert.equal(res.bytes, 128);
  assert.equal(Buffer.from(res.audioBase64, "base64").length, 128);

  await assert.rejects(
    () => synthesizeSpeechWithCloudAPI({ text: "测试", config: { openaiAsrApiKey: "" } }),
    /OpenAI API Key/
  );
});

test("playback rate fitting borrows silence, caps speed-up, scales by video rate, and filters Chinese cues", () => {
  // Fits naturally: never slows down below 1.0x
  const easy = computePlaybackFit({ audioDuration: 1.8, cueStart: 10, cueEnd: 13, nextCueStart: 14, now: 10, videoRate: 1 });
  assert.equal(easy.fitRate, 1.0);
  assert.equal(easy.playbackRate, 1.0);

  // Slightly longer than cue but borrows gap before next cue
  const borrow = computePlaybackFit({ audioDuration: 2.4, cueStart: 10, cueEnd: 12, nextCueStart: 12.6, now: 10, videoRate: 1 });
  assert.ok(borrow.slotSec > 2.4 && borrow.fitRate === 1.0);

  // Much longer than slot: clamps fitRate to 1.38x and scales by video playbackRate
  const tight = computePlaybackFit({ audioDuration: 4.5, cueStart: 10, cueEnd: 12, nextCueStart: 12.05, now: 10, videoRate: 1.5 });
  assert.equal(tight.fitRate, 1.38);
  assert.ok(Math.abs(tight.playbackRate - 1.38 * 1.5) < 0.001);

  const cues = [
    { startSec: 0, endSec: 2, translation: "已过去", alreadyChinese: false },
    { startSec: 11, endSec: 13, translation: "第二句", alreadyChinese: false },
    { startSec: 9.5, endSec: 11, translation: "第一句", alreadyChinese: false },
    { startSec: 13, endSec: 15, translation: "原生中文", alreadyChinese: true },
    { startSec: 15, endSec: 17, translation: "", alreadyChinese: false },
    { startSec: 40, endSec: 42, translation: "超出前瞻窗口", alreadyChinese: false },
  ];
  const picked = selectPrefetchCandidates(cues, 10, 20);
  assert.deepEqual(picked.map(c => c.translation), ["第一句", "第二句"]);
});

test("TimelineDubbingController prefetches, ducks/mutes original video, restores on pause/disable, and handles seek/ratechange", async () => {
  const video = makeMockVideo(0.8);
  const ctx = makeMockAudioContext(2.0);
  const synthesized = [];
  const sampleAudio = Buffer.alloc(128, 3).toString("base64");

  const ctrl = new TimelineDubbingController({
    synthesize: async (req) => {
      synthesized.push(req);
      return { ok: true, audioBase64: sampleAudio, mimeType: "audio/mpeg" };
    },
    createAudioContext: () => ctx,
  });

  const cues = [
    { startSec: 10, endSec: 12.5, translation: "第一句中文配音", speaker: "A", alreadyChinese: false },
    { startSec: 13, endSec: 15.5, translation: "第二句中文配音", speaker: "B", alreadyChinese: false },
  ];

  ctrl.attachVideo(video);
  ctrl.configure({
    videoDubbingEnabled: true,
    videoDubbingMode: "duck",
    videoDubbingVoice: "coral",
    videoDubbingModel: "gpt-4o-mini-tts",
    videoDubbingOriginalVolume: 0.12,
  });

  // First sync prefetches ahead
  video.currentTime = 9.0;
  ctrl.sync(cues, video, 9.0, false);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(synthesized.length, 2);
  assert.equal(ctrl.getStatus().bufferedCount, 2);
  assert.equal(ctx.startedSources.length, 0);

  // Reach cue 1 -> plays dubbing and ducks original video volume
  video.currentTime = 10.02;
  ctrl.sync(cues, video, 10.02, false);
  assert.equal(ctx.startedSources.length, 1);
  assert.equal(ctrl.getStatus().speaking, true);
  await new Promise(r => setTimeout(r, 150));
  assert.ok(video.volume <= 0.12, `expected ducked volume <= 0.12, got ${video.volume}`);

  // Video speed change updates active dubbing playbackRate immediately
  video.playbackRate = 1.5;
  video.dispatchEvent("ratechange");
  assert.ok(Math.abs(ctx.startedSources[0].playbackRate.value - 1.5) < 0.01);

  // Switch to mute mode -> silences original video
  ctrl.configure({ videoDubbingMode: "mute" });
  await new Promise(r => setTimeout(r, 150));
  assert.equal(video.volume, 0);

  // Pause stops active playback and restores original baseVolume (0.8)
  video.paused = true;
  video.dispatchEvent("pause");
  assert.equal(ctx.startedSources[0].stopped, true);
  assert.ok(Math.abs(video.volume - 0.8) < 0.01, `expected restored baseVolume 0.8, got ${video.volume}`);

  // Resume + seek back to cue 1 replays cleanly from cache without extra TTS API calls
  video.paused = false;
  video.dispatchEvent("play");
  ctrl.onSeek();
  video.currentTime = 10.05;
  ctrl.sync(cues, video, 10.05, false);
  assert.equal(ctx.startedSources.length, 2);
  assert.equal(synthesized.length, 2); // served from cache!

  // Disable dubbing stops playback and restores volume
  ctrl.configure({ videoDubbingEnabled: false });
  assert.equal(ctx.startedSources[1].stopped, true);
  assert.ok(Math.abs(video.volume - 0.8) < 0.01);

  ctrl.stop();
});

test("background worker guards SYNTHESIZE_TTS to active page and pushes secret-free PAGE_CONFIG on SET_VIDEO_DUBBING", async () => {
  const storage = {
    configStore: normalizeStore({
      providers: { openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-6.1-terra", apiKey: "sk-secret-key-999" } },
    }),
  };
  let onMessage = null;
  const tabMessages = [];
  const fetchCalls = [];
  const fakeMp3 = new Uint8Array(96).fill(9);

  const env = {
    console, URL, URLSearchParams, TextEncoder, TextDecoder, AbortController, AbortSignal,
    setTimeout, clearTimeout, Date, Math, JSON, Number, String, Boolean, Array, Object, Map, Set, Promise, Error, RegExp, Uint8Array, Int16Array, Float32Array,
    btoa, atob, Response,
    fetch: async (url, init) => {
      fetchCalls.push({ url, auth: init?.headers?.Authorization, body: init?.body ? JSON.parse(init.body) : null });
      return new Response(fakeMp3, { status: 200, headers: { "content-type": "audio/mpeg" } });
    },
    importScripts: () => {},
    chrome: {
      storage: {
        local: {
          setAccessLevel: () => {},
          get: async () => ({ ...storage }),
          set: async (obj) => Object.assign(storage, obj),
        },
        session: {
          get: async () => ({}),
          set: async () => {},
          remove: async () => {},
        },
      },
      runtime: {
        getURL: (p) => `chrome-extension://testid/${p}`,
        sendMessage: async () => ({ ok: true }),
        onMessage: { addListener: (fn) => { onMessage = fn; } },
      },
      tabs: {
        get: async (id) => ({ id, url: "https://www.youtube.com/watch?v=abc123" }),
        sendMessage: async (tabId, msg) => {
          tabMessages.push({ tabId, msg });
          if (msg.type === "PROBE_PAGE") return { source: "native", videoId: "abc123" };
          return { ok: true };
        },
        onUpdated: { addListener: () => {} },
        onRemoved: { addListener: () => {} },
      },
      webNavigation: null,
      scripting: { executeScript: async () => {} },
      action: { setBadgeText: () => {}, setBadgeBackgroundColor: () => {} },
    },
  };
  env.globalThis = env;
  const src = await readFile(new URL("../dist/background.js", import.meta.url), "utf8");
  runInNewContext(src, env);

  const send = (msg, sender) => new Promise(resolve => {
    onMessage(msg, sender, resolve);
  });

  const activeSender = { tab: { id: 7 }, frameId: 0, documentId: "doc-1", url: "https://www.youtube.com/watch?v=abc123" };
  const otherSender = { tab: { id: 8 }, frameId: 0, documentId: "doc-2", url: "https://evil.example/" };

  // Start page session
  const started = await send({ type: "START_PAGE_SESSION" }, activeSender);
  assert.equal(started.ok, true);

  // Reject SYNTHESIZE_TTS from non-active tab and wrong videoId
  const rejectedTab = await send({ type: "SYNTHESIZE_TTS", videoId: "abc123", text: "你好" }, otherSender);
  assert.equal(rejectedTab, undefined);
  const rejectedVid = await send({ type: "SYNTHESIZE_TTS", videoId: "wrong", text: "你好" }, activeSender);
  assert.equal(rejectedVid, undefined);

  assert.equal(await send({ type: "SYNTHESIZE_TTS", videoId: "abc123", text: "你好" }, activeSender), undefined);
  await send({type:"SET_VIDEO_DUBBING",enabled:true}, activeSender);
  assert.equal(storage.configStore.videoDubbingEnabled,false);
  // Active tab succeeds and fetches OpenAI speech with private key
  const ttsRes = await send({ type: "SYNTHESIZE_TTS", videoId: "abc123", text: "你好世界", speaker: "A" }, activeSender);
  assert.equal(ttsRes.ok, true);
  assert.equal(ttsRes.mimeType, "audio/mpeg");
  assert.equal(Buffer.from(ttsRes.audioBase64, "base64").length, 96);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, "https://api.openai.com/v1/audio/speech");
  assert.equal(fetchCalls[0].auth, "Bearer sk-secret-key-999");

  // SET_VIDEO_DUBBING persists and sends secret-free PAGE_CONFIG to active tab
  const dubSet = await send({ type: "SET_VIDEO_DUBBING", enabled: true, mode: "mute", tabId:7 }, {url:"chrome-extension://testid/popup.html"});
  assert.equal(dubSet.ok, true);
  assert.equal(storage.configStore.videoDubbingEnabled, true);
  assert.equal(storage.configStore.videoDubbingMode, "mute");
  const pageCfgMsg = tabMessages.findLast(m => m.msg.type === "PAGE_CONFIG");
  assert.ok(pageCfgMsg);
  assert.equal(pageCfgMsg.msg.config.videoDubbingEnabled, true);
  assert.equal(pageCfgMsg.msg.config.videoDubbingMode, "mute");
  assert.equal(pageCfgMsg.msg.config.openaiAsrApiKey, undefined);
  assert.equal(pageCfgMsg.msg.config.translationApiKey, undefined);
});

test("disabled dubbing never overwrites muted or user-adjusted volume",()=>{
  for(const volume of [0,0.24]){
    const video=makeMockVideo(volume);
    const ctrl=new TimelineDubbingController({});
    ctrl.attachVideo(video);
    video.dispatchEvent("pause");
    assert.equal(video.volume,volume);
    video.volume=0.36;
    video.dispatchEvent("pause");
    ctrl.stop();
    assert.equal(video.volume,0.36);
  }
});

test("batch dubbing merges contiguous lines, locks single narrator voice, seals committed batches, and never cuts off slow speech mid-sentence", async () => {
  // 1. Contiguous same-speaker cues merge into one paragraph batch; long pause (>1.2s) splits
  const batches = groupDubbingBatches([
    { startSec: 0, endSec: 3, translation: "第一句先铺垫一下", alreadyChinese: false },
    { startSec: 3.2, endSec: 6.5, translation: "第二句紧接着往下讲。", alreadyChinese: false },
    { startSec: 6.7, endSec: 9.5, translation: "第三句收个尾。", alreadyChinese: false },
    { startSec: 12.0, endSec: 15.0, translation: "停顿很久之后的下一段。", alreadyChinese: false },
  ]);
  assert.equal(batches.length, 2);
  assert.equal(batches[0].cueCount, 3);
  assert.equal(batches[0].text, "第一句先铺垫一下，第二句紧接着往下讲。第三句收个尾。");
  assert.equal(batches[1].cueCount, 1);

  // 2. Single narrator voice lock + sealed batch stability + no mid-sentence hard cutoff
  const video = makeMockVideo(0.8);
  const ctx = makeMockAudioContext(4.2); // slow 4.2s TTS audio for a 2.5s slot
  const synthCalls = [];
  const sampleAudio = Buffer.alloc(128, 5).toString("base64");

  const ctrl = new TimelineDubbingController({
    synthesize: async (req) => {
      synthCalls.push(req);
      return { ok: true, audioBase64: sampleAudio, mimeType: "audio/mpeg" };
    },
    createAudioContext: () => ctx,
  });
  ctrl.attachVideo(video);
  ctrl.configure({
    videoDubbingEnabled: true,
    videoDubbingMode: "duck",
    videoDubbingVoice: "coral",
    videoDubbingModel: "gpt-4o-mini-tts",
  });

  const cues = [
    { startSec: 10, endSec: 12.5, translation: "第一段慢速中文配音。", speaker: "A", alreadyChinese: false },
    { startSec: 14.5, endSec: 17.0, translation: "第二段紧跟其后。", speaker: "B", alreadyChinese: false },
  ];

  // Prefetch both batches -> locked to single narrator voice (speaker: "")
  ctrl.sync(cues, video, 9.5, false);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(synthCalls.length, 2);
  assert.deepEqual(synthCalls.map((c) => c.speaker), ["", ""]);

  // Append a later cue right after batch 2 -> sealed batch 2 must NOT re-synthesize
  const extended = [...cues, { startSec: 17.2, endSec: 19.5, translation: "后续新增字幕。", speaker: "B", alreadyChinese: false }];
  ctrl.sync(extended, video, 10.02, false);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(synthCalls.length, 3); // only 1 new call for the newly arrived cue, not re-synthesizing batch 2
  assert.equal(ctx.startedSources.length, 1);

  // Video reaches batch 2 at 14.6s while batch 1 still has >1s remaining -> must NOT hard-cut batch 1!
  ctrl.sync(extended, video, 14.6, false);
  assert.equal(ctx.startedSources[0].stopped, false);
  assert.equal(ctx.startedSources.length, 1);

  // Once batch 1 finishes naturally, next sync immediately starts batch 2 cleanly
  ctx.startedSources[0].onended();
  ctrl.sync(extended, video, 14.7, false);
  assert.equal(ctx.startedSources.length, 2);

  ctrl.stop();
});
