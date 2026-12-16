import test from "node:test";
import assert from "node:assert/strict";
import { normalizeStore, buildDefaultStore, toRuntimeCloudConfig, lookaheadSettings } from "../src/shared/config-store.ts";
import { LatencyTelemetry, SubtitleScheduler, alignedStats } from "../src/shared/lookahead-core.ts";
import { StereoDelay } from "../src/offscreen/worklets/delay-processor.ts";
import { LiveTranscribeEngine, CloudStreamingEngine } from "../src/engine/index.ts";
import { VideoDelayController } from "../src/content/video-delay.ts";

test("legacy and structured settings retain providers and preserve zero", () => {
  const defaults = { lookaheadEnabled: true, lookaheadDelaySec: 5, lookaheadAlign: "start" };
  for (const config of [buildDefaultStore(), normalizeStore(), toRuntimeCloudConfig({})]) {
    for (const [k, v] of Object.entries(defaults)) assert.equal(config[k], v);
  }
  const legacy = normalizeStore({ translationPreset: "custom", translationModel: "demo" });
  assert.equal(legacy.providers.custom.model, "demo");
  const settings = { lookaheadEnabled: false, lookaheadDelaySec: 0, lookaheadAlign: "end" };
  const runtime = toRuntimeCloudConfig({ ...legacy, ...settings });
  assert.deepEqual(lookaheadSettings(runtime), settings);
  assert.equal(runtime.translationModel, "demo");
  for (const [value, expected] of [[-1,0], [12,12], [12.5,12.5], [59.75,60], [70,60], [4.25,4.5], [null,5], [NaN,5]]) {
    assert.equal(normalizeStore({ lookaheadDelaySec: value }).lookaheadDelaySec, expected);
  }
  assert.equal(normalizeStore({ lookaheadAlign: "other" }).lookaheadAlign, "start");
});

function sample(n) {
  return { id: n, speech_start_ms: 1000, speech_end_ms: 1000 + n * 100, asr_done_ms: 1000 + n * 150,
    trans_first_delta_ms: 1000 + n * 160, trans_done_ms: 1000 + n * 200, translation: "private" };
}

test("nearest-rank percentiles for all stages and both recommendation margins", () => {
  const log = new LatencyTelemetry();
  assert.equal(log.summary().recommendedDelayStartSec, null);
  for (let i = 20; i > 0; i--) assert.ok(log.add(sample(i)));
  const stats = log.summary();
  assert.equal(stats.count, 20);
  for (const [field, unit] of Object.entries({
    e2eFromStartMs: 200, e2eFromEndMs: 100, utteranceMs: 100, asrMs: 50, transMs: 50,
  })) {
    assert.deepEqual(stats[field], { p50: 10 * unit, p90: 18 * unit, p95: 19 * unit });
  }
  assert.equal(alignedStats(stats, "start").recommended, 4);
  assert.equal(alignedStats(stats, "end").recommended, 2.5);
  assert.equal(JSON.stringify(log.records).includes("private"), false);
});

test("telemetry validation, persistence bound and recommendation limits", () => {
  const log = new LatencyTelemetry();
  assert.equal(log.add({}), false);
  assert.equal(log.add({ ...sample(1), trans_done_ms: 1 }), false);
  log.add(sample(1));
  assert.equal(log.summary().recommendedDelayStartSec, 2);
  assert.equal(log.summary().recommendedDelayEndSec, 1.5);
  for (let i = 2; i <= 301; i++) log.add(sample(i));
  const restored = new LatencyTelemetry(JSON.parse(JSON.stringify(log.records)));
  assert.equal(restored.summary().count, 300);
  assert.equal(restored.records[0].id, 2);
  assert.equal(restored.summary().recommendedDelayStartSec, 55);
  assert.equal(restored.summary().recommendedDelayEndSec, 27.5);
});

function render(ring, left, right) {
  const out = [new Float32Array(left.length), new Float32Array(left.length)];
  ring.process(right ? [left, right] : [left], out);
  return out.map(ch => Array.from(ch));
}

test("audio passes stereo and mono at zero, handles absent channels and silence", () => {
  const ring = new StereoDelay(48000);
  assert.deepEqual(render(ring, [1,0,-1], [-1,0,1]), [[1,0,-1],[-1,0,1]]);
  assert.deepEqual(render(ring, [1, NaN]), [[1,0],[1,0]]);
  const out = [Float32Array.of(1,2), Float32Array.of(1,2)];
  ring.process([], out);
  assert.ok(out.every(channel => channel.every(v => v === 0)));
});

test("sample-accurate warmup and wrap across uneven blocks at 48kHz", () => {
  const rate = 48000;
  const ring = new StereoDelay(rate, .5);
  const n = rate * 16;
  const signal = Float32Array.from({ length: n }, (_, i) => (i % 97) / 97);
  for (let start = 0; start < n; start += 127) {
    const input = signal.subarray(start, start + 127);
    const [a,b] = render(ring, input, input.map(x => -x));
    for (let i = 0; i < a.length; i++) {
      const expected = signal[start + i - rate / 2] ?? 0;
      assert.ok(a[i] === expected && b[i] === -expected);
    }
  }
});

test("pause freezes both pointers, ramps to silence, resumes at the next sample", () => {
  const ring = new StereoDelay(1000, .01);
  render(ring, [1,2,3,4,5,6,7,8,9,10,11]);
  ring.command({type:"pause"});
  const frozen = ring.write;
  const [muted] = render(ring, new Array(100).fill(99));
  assert.equal(ring.write, frozen);
  assert.ok(muted.slice(4).every(v => v === 0));
  assert.ok(muted[0] > muted[1] && muted[0] < 1);
  ring.command({type:"resume"});
  const [resumed] = render(ring, new Array(10).fill(0));
  assert.ok(resumed[0] > 0 && resumed[0] < 2);
  assert.deepEqual(resumed.slice(4), [6,7,8,9,10,11]);
});

test("seek, same delay, delay change, and realtime fallback invalidate only when needed", () => {
  const ring = new StereoDelay(1000, .01);
  render(ring, [1,2,3]);
  ring.command({type:"pause"});
  render(ring, [1,2,3]);
  ring.command({type:"resume"});
  ring.command({type:"configure", delaySec:.01});
  assert.equal(ring.filled, 3);
  ring.command({type:"flush"});
  assert.deepEqual(render(ring, Array(10).fill(1))[0], Array(10).fill(0));
  assert.equal(render(ring, Array(5).fill(1))[0][4], 1);
  ring.command({type:"configure", delaySec:.02});
  assert.equal(ring.filled, 0);
  assert.ok(render(ring, Array(20).fill(2))[0].slice(5).every(x => x === 0));
  assert.equal(render(ring, Array(5).fill(0))[0][4], 2);
  ring.command({type:"pause"});
  ring.command({type:"configure", delaySec:0});
  assert.deepEqual(render(ring,[4,5])[0], [4,5]);
});

test("scheduler promotes complete and late translations using the displayed frame", () => {
  const shown = [];
  const q = new SubtitleScheduler(seg => shown.push(seg));
  const seg = { id:1, speechStartMs:1000, speechEndMs:2000, timestampMs:3000 };
  q.configure(5, "start");
  q.enqueue({...seg}, 3000);
  q.scheduledSegments.get(1).translation = "完成";
  q.tick(999, 5999);
  assert.equal(shown.length, 0);
  q.tick(1000, 6000);
  assert.equal(shown[0].translation, "完成");
  q.configure(5,"end");
  q.enqueue(seg, 3100);
  q.tick(1999,6999);
  assert.equal(shown.length, 1);
  q.tick(2000,7000);
  assert.equal(shown[1].translation, undefined);
  seg.translation = "晚到";
  assert.equal(shown[1].translation, "晚到");
});

test("scheduler seek, timestamp fallback, stuck clock, toggle and passthrough", () => {
  const shown = [];
  const q = new SubtitleScheduler(seg => shown.push(seg.id));
  q.configure(3, "start");
  q.enqueue({ id:1, timestampMs:100 }, 100);
  q.clear();
  q.tick(200, 200);
  q.enqueue({ id:2, timestampMs:250 }, 200);
  q.tick(249, 249);
  assert.deepEqual(shown, []);
  q.tick(250, 250);
  q.enqueue({ id:3, timestampMs:300 }, 300);
  q.tick(250, 7300);
  q.enqueue({ id:4, timestampMs:9000 }, 7400);
  q.configure(0, "start");
  q.enqueue({ id:5 });
  assert.deepEqual(shown, [2,3,4,5]);
});

function verifyTiming(events) {
  const finals = events.filter(e => e.type === "final");
  assert.ok(finals.length);
  for (const ev of finals) {
    const done = events.find(e => e.type === "translation_final" && e.id === ev.id);
    assert.ok(done);
    for (const k of ["speech_start_ms","speech_end_ms","asr_done_ms"]) {
      assert.equal(done[k], ev[k]);
      assert.ok(Number.isInteger(ev[k]) && ev[k] > 0);
    }
    assert.ok(new LatencyTelemetry().add(done));
    assert.equal(done.asr_ms, ev.asr_done_ms - ev.speech_end_ms);
    assert.equal(done.e2e_from_start_ms, done.trans_done_ms - ev.speech_start_ms);
    assert.equal(done.e2e_from_end_ms, done.trans_done_ms - ev.speech_end_ms);
    if (done.skipped) assert.equal(done.trans_done_ms, done.asr_done_ms);
  }
  return finals;
}

test("live deltas split sentences and skip Chinese translation without losing timing", () => {
  const events = [];
  const live = new LiveTranscribeEngine({ translationEnabled:false }, e => events.push(e));
  live._handleRealtimeEvent({type:"conversation.item.input_audio_transcription.delta",
    delta:"A sentence that is complete. The remaining text"});
  live.flush();
  live.updateConfig({translationEnabled:true});
  live._handleRealtimeEvent({type:"conversation.item.input_audio_transcription.completed", transcript:"测试中文字幕"});
  live.stop();
  const rows = verifyTiming(events);
  assert.equal(rows.length, 3);
  assert.ok(rows[0].speech_start_ms < rows[1].speech_start_ms);
  assert.equal(rows[2].already_chinese, true);
});

test("streaming translation records first delta before completion", async t => {
  const events = [];
  const enc = new TextEncoder();
  let controller;
  const stream = new ReadableStream({ start(c) { controller = c; } });
  t.mock.method(globalThis, "fetch", async () => new Response(stream));
  let finish;
  const wait = new Promise(resolve => { finish = resolve; });
  const live = new LiveTranscribeEngine({translationBaseUrl:"http://localhost"}, e => {
    events.push(e);
    if (e.type === "translation_delta") {
      setTimeout(() => controller.close(), 10);
    }
    if (e.type === "translation_final" || e.type === "translation_error") finish();
  });
  live._commitSentence("Translate this sentence.");
  controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"译文"}}]}\n\n'));
  await wait;
  live.stop();
  verifyTiming(events);
  const done = events.find(e=>e.type==="translation_final");
  assert.ok(done.trans_first_delta_ms < done.trans_done_ms);
});

test("chunk timing includes PCM pre-roll and carries exact split time", async t => {
  const events = [];
  let wall = 100000;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(globalThis,"fetch",async()=>Response.json({text:"An example sentence."}));
  const engine = new CloudStreamingEngine({openaiAsrApiKey:"mock",translationEnabled:false,
    speakerDiarization:false, maxSegmentSec:1}, e=>events.push(e));
  for (let i=0; i<10; i++) {
    wall += 100;
    engine.feedPCM16(new Int16Array(1600).fill(i < 3 ? 0 : 8000).buffer);
  }
  const tailStart = engine.speechStartMs;
  assert.ok(engine.speechSamples > 0);
  wall += 450;
  await engine.pendingQueue;
  const [ev] = verifyTiming(events);
  assert.equal(ev.speech_start_ms,100000);
  assert.equal(ev.speech_end_ms,tailStart);
  assert.equal(ev.asr_done_ms,101450);
  engine.stop();
});

test("diarized offsets are relative to the captured chunk, even after waiting for ASR", async t => {
  const events = [];
  t.mock.method(globalThis,"fetch",async()=>Response.json({segments:[
    { speaker:"1", start:.1,end:.4,text:"First speaker" },
    { speaker:"2", start:.5,end:.8,text:"Second speaker" },
  ]}));
  const engine = new CloudStreamingEngine({openaiAsrApiKey:"mock",translationEnabled:false,
    openaiAsrModel:"gpt-4o-transcribe-diarize"}, e=>events.push(e));
  await engine._processChunk(new Int16Array(16000), 10000, 11000);
  const rows = verifyTiming(events);
  assert.deepEqual(rows.map(e=>[e.speech_start_ms,e.speech_end_ms]), [[10100,10400],[10500,10800]]);
  engine.stop();
});

test("video clock freezes through long pauses and keeps displayed frame epoch after resume", async t => {
  const actions = [];
  const controller = new VideoDelayController({ sync: command => actions.push(command) });
  let now = 10000;
  t.mock.method(Date, "now", () => now);
  controller.delayMs = 5000;
  controller.canvas = {};
  controller.ready = true;
  controller.displayed = 4980;
  controller.pause(true);
  now += 30000;
  assert.equal(controller.clock(now), 10000);
  assert.equal(controller.getPlaybackWallMs(), 4980);
  controller.pause(false);
  now += 6000;
  controller.displayed = 40990;
  assert.equal(controller.getPlaybackWallMs(), 40990);
  assert.equal(controller.clock(now), 16000);
  assert.deepEqual(actions, ["pause", "resume"]);
});

test("a blocked video frame triggers realtime fallback and restores source opacity", async t => {
  const actions = [];
  const saved = {
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    document: globalThis.document,
    window: globalThis.window,
    VideoFrame: globalThis.VideoFrame,
  };
  globalThis.cancelAnimationFrame = () => {};
  globalThis.document = { removeEventListener() {} };
  globalThis.window = { removeEventListener() {} };
  globalThis.VideoFrame = class { constructor() { throw new DOMException("blocked","SecurityError"); } };
  t.after(() => Object.assign(globalThis, saved));
  const controller = new VideoDelayController({
    sync: action => actions.push(action), onFallback: reason => actions.push(reason),
  });
  controller.video = {style:{ setProperty: (...args) => actions.push(args) }};
  controller.delayMs = 5000;
  controller.savedOpacity = [".8","important"];
  controller.canvas = {remove: () => actions.push("removed")};
  const gen = controller.generation;
  await controller.initialize(gen).catch(error => controller.codecError(gen, error));
  assert.equal(controller.delayMs, 0);
  assert.equal(controller.canvas, null);
  assert.deepEqual(actions, ["removed",["opacity",".8","important"],"fallback_realtime","视频受版权或跨域限制"]);
  controller.codecError(gen, new Error());
  assert.equal(actions.length, 4);
});
