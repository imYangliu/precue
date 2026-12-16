import test from "node:test";
import assert from "node:assert/strict";
import { cleanCloudTranscript } from "../src/engine/prompts.ts";
import { downmixAndNormalizeAudio, segmentFuturePCM } from "../src/shared/subtitle-pipeline.ts";
import { Timeline } from "../src/content/timeline.ts";
import { resolveSiteAdapter } from "../src/adapters/index.ts";
import { createMemoryBridgeTransport, MainWorldBridgeClient } from "../src/content/bridge-client.ts";

const n = 16000;
const tone = (a) => Float32Array.from({ length: n }, (_, i) => a * Math.sin((880 * Math.PI * i) / n));
test("ordinary film dialogue survives filtering", () => {
  for (const s of ["Thank you.", "You!", "Bye.", "谢谢。", "待って、だめだめだめだめ、ここに来て！"])
    assert.equal(cleanCloudTranscript(s), s);
});
test("downmix avoids clipping, phase cancellation and weak stationary tones", () => {
  const l = tone(0.9),
    z = tone(0);
  assert.ok(Math.max(...downmixAndNormalizeAudio([l, l])) < 32767);
  assert.ok(Math.max(...downmixAndNormalizeAudio([l, tone(-0.9)])) > 1000);
  assert.ok(Math.max(...downmixAndNormalizeAudio([...Array(7).fill(z), l])) > 1000);
  assert.equal(segmentFuturePCM(downmixAndNormalizeAudio([tone(0.003)])).length, 0);
});
function timeline(sendRuntime = async () => ({ ok: true }), ports = {}) {
  const v = { currentTime: 0, duration: 600, paused: false, addEventListener() {}, removeEventListener() {} };
  const tl = new Timeline(
    { subtitleSource: "mse", sourceLanguage: "en", translationEnabled: true, pretranslateHorizonSec: 45 },
    {
      ...resolveSiteAdapter("example.org"),
      findVideo: () => v,
      getVideoId: () => "audit",
      getVideoSource: () => "blob:audit",
      isLive: () => false,
      isAdShowing: () => false,
    },
    {
      bridge: new MainWorldBridgeClient(createMemoryBridgeTransport().transport),
      sendRuntime,
      scheduleInterval: () => 1,
      clearInterval() {},
      scheduleTimeout: () => 2,
      clearTimeout() {},
      getVideoCount: () => 1,
      addPointerListener: () => () => {},
      isIncognito: () => true,
      ...ports,
    }
  );
  tl.start("mse", () => {});
  return tl;
}
test("empty ASR cannot poison done", async () => {
  let calls = 0;
  const tl = timeline(async (m) => {
    if (m.type === "TRANSCRIBE_PCM_CHUNK") calls++;
    return { ok: true, cues: [] };
  });
  tl.audio.push({ startSec: 0, pcm: new Int16Array(4 * n).fill(900) });
  await tl.runAsr(0);
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  assert.deepEqual(tl.cache.done, []);
});

import { TabSession } from "../src/background/tab-session.ts";
import { toRuntimeCloudConfig } from "../src/shared/config-store.ts";
import * as P from "../src/shared/subtitle-pipeline.ts";
import { mergeSubtitleSpansForMt } from "../src/engine/browser-mt.ts";
import { VideoDelayController } from "../src/content/video-delay.ts";
import { SubtitleSession } from "../src/content/subtitle-session.ts";
import { StereoDelay } from "../src/offscreen/worklets/delay-processor.ts";
import { CaptureTimeline } from "../src/offscreen/capture-timeline.ts";

const job = (startSec = 0, dur = 4) => ({ startSec, endSec: startSec + dur, pcm: new Int16Array(n * dur).fill(850) });
const speech = { ok: true, outcome: "speech", cues: [{ startSec: 0, endSec: 1, text: "Hello" }], asrMs: 100 };
const settle = () => new Promise(setImmediate);
async function asrSession(t, id, model = "gpt-transcribe", account = "test-account") {
  const traces = [];
  if (!globalThis.chrome) {
    globalThis.chrome = {
      storage: { session: { set: async () => {}, remove: async () => {} } },
      runtime: { sendMessage: async () => {} },
      tabs: { sendMessage: async () => {} },
    };
    t.after(() => delete globalThis.chrome);
  }
  const s = new TabSession(id, {
    traces: { record: async (x) => traces.push(x) },
    telemetry: { record: async () => {} },
  });
  const cfg = toRuntimeCloudConfig({
    openaiAsrModel: model,
    speakerDiarization: true,
    providers: { openai: { apiKey: account } },
  });
  await s.restore({ source: "mse", tabId: id, frameId: 0, videoId: "audit", documentId: "doc" }, cfg);
  const pcm = Buffer.from(job().pcm.buffer).toString("base64");
  return {
    traces,
    send: () =>
      s.handleTranscribeChunk({ tab: { id }, frameId: 0, documentId: "doc" }, false, {
        videoId: "audit",
        pcm,
        epoch: 3,
        jobId: 7,
        startSec: 3,
        endSec: 7,
      }),
  };
}

test("ASR classifies blank, invalid, filtered and speech, repairs timing, records only statistics", async (t) => {
  const samples = [
    { text: "" },
    { text: "..." },
    { error: "bad" },
    { segments: [null] },
    { segments: [{ text: "Good morning", start: 99, end: 99 }] },
    { text: "こんにちは", segments: [{ text: " " }] },
    { segments: [{ text: "ありがとう", start: 0, end: 0 }] },
  ];
  t.mock.method(globalThis, "fetch", async () => Response.json(samples.shift()));
  const cloud = await asrSession(t, 1);
  for (const outcome of ["empty_response", "filtered", "invalid_response", "invalid_response", "speech"]) {
    const r = await cloud.send();
    assert.equal(r.outcome, outcome);
    if (r.cues.length) assert.ok(r.cues[0].endSec > r.cues[0].startSec);
  }
  const diarize = await asrSession(t, 2, "gpt-4o-transcribe-diarize");
  assert.equal((await diarize.send()).cues[0].text, "こんにちは");
  assert.equal((await diarize.send()).cues[0].endSec, 4);
  assert.equal(cloud.traces.at(-1).meta.jobId, 7);
  assert.equal(cloud.traces[1].meta.reasons.punctuation, 1);
  assert.doesNotMatch(JSON.stringify(cloud.traces), /Good morning/);
});

test("daily 429 cooldown spans tabs and only one diarize probe runs, audio 400 never falls back", async (t) => {
  const seen = [];
  const model = "gpt-4o-transcribe-diarize";
  let error = 429;
  t.mock.method(globalThis, "fetch", async (_, init) => {
    const name = init.body.get("model");
    seen.push(name);
    if (name === model || error === 403)
      return Response.json(
        { error: { message: error === 429 ? "RPD limit" : "invalid audio" } },
        { status: error, headers: { "Retry-After": "1728" } }
      );
    return Response.json({ text: "Yes." });
  });
  const a = await asrSession(t, 3, model, "daily");
  const b = await asrSession(t, 4, model, "daily");
  const results = await Promise.all([a.send(), b.send()]);
  assert.equal(
    results.every((x) => x.model === "gpt-transcribe"),
    true
  );
  assert.equal(seen.filter((x) => x === model).length, 1);
  error = 400;
  const c = await asrSession(t, 5, model, "another");
  await assert.rejects(c.send(), (e) => e.status === 400);
  assert.equal(seen.length, 4);
});

test("base model retry-after survives RPC boundary and concurrent success", async (t) => {
  const { RpcRouter } = await import("../src/background/rpc-router.ts");
  const cloud = await asrSession(t, 6, "gpt-transcribe", "rpd-test");
  const mock = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: { message: "RPD limit" } }, { status: 429, headers: { "Retry-After": "1728" } })
  );
  const router = new RpcRouter();
  chrome.runtime.getURL = (path) => "chrome-extension://test/" + path;
  router.register("TRANSCRIBE_PCM_CHUNK", { scope: "any", handler: cloud.send });
  const r = await new Promise((resolve) =>
    router.dispatch({ type: "TRANSCRIBE_PCM_CHUNK" }, { url: chrome.runtime.getURL("popup.html") }, 6, resolve)
  );
  assert.equal(r.status, 429);
  assert.equal(r.limitType, "daily");
  assert.ok(r.retryAfterMs > 1727000);
  await assert.rejects(cloud.send(), (e) => e.status === 429);
  assert.equal(mock.mock.callCount(), 1);
  const late = Promise.withResolvers();
  let calls = 0;
  const tl = timeline(async (m) => (m.type !== "TRANSCRIBE_PCM_CHUNK" ? {} : ++calls === 1 ? r : late.promise));
  tl.firstPending = false;
  tl.jobs.push(job(), job(4));
  const both = [tl.runAsr(0), tl.runAsr(0)];
  await settle();
  const expires = tl.asrRateLimitUntil;
  late.resolve(speech);
  await Promise.all(both);
  assert.ok(expires > Date.now() + 1726000);
  assert.equal(tl.asrRateLimitUntil, expires);
  assert.equal(tl.asrLimit, 1);
});

test("empty and transport failures are bounded, authentication stops immediately", async () => {
  for (const kind of ["empty_response", "filtered", "invalid_response", "reject", 401, 403, 400]) {
    let now = 10000,
      calls = 0;
    const tl = timeline(
      async (m) => {
        if (m.type !== "TRANSCRIBE_PCM_CHUNK") return {};
        calls++;
        if (kind === "reject") throw Error("network");
        return typeof kind === "number"
          ? { ok: false, status: kind, error: "HTTP " + kind }
          : { ok: true, cues: [], outcome: kind };
      },
      { now: () => now }
    );
    tl.audio.push(job());
    for (let i = 0; i < 8; i++) {
      await tl.runAsr(0);
      now += 4000;
    }
    assert.deepEqual(tl.cache.done, []);
    assert.equal(calls, typeof kind === "number" ? 1 : 3);
    assert.match(tl.errors.asr, /暂停/);
  }
});

test("10 seeks submit only last stable burst then allow prefetch", async () => {
  let now = 1000;
  const sent = [],
    gate = Promise.withResolvers();
  const tl = timeline(
    async (m) => {
      if (m.type !== "TRANSCRIBE_PCM_CHUNK") return {};
      sent.push(m);
      return gate.promise;
    },
    { now: () => now }
  );
  const v = tl.adapter.findVideo();
  let pulls = 0;
  tl.pull = () => {
    pulls++;
    tl.nextPull = now + 900;
  };
  tl.lastAsrSec = 0.2;
  for (let i = 0; i < 10; i++) {
    v.currentTime = 30 * i;
    tl.onSeekingBound();
    tl.onSeekedBound();
    tl.audio.push(job(v.currentTime, 25));
    now += 150;
    tl.tick();
  }
  assert.equal(sent.length, 0);
  assert.equal(pulls, 0);
  now += 151;
  tl.tick();
  tl.tick();
  assert.equal(pulls, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].startSec, 270);
  assert.ok(sent[0].endSec <= 274.2);
  gate.resolve(speech);
  await settle();
  tl.tick();
  assert.equal(sent.length, 2);
});

test("closed 400ms utterance, padded ceiling, silence, pause limit and interval subtraction", async () => {
  const tl = timeline();
  const pcm = new Int16Array(9 * n).fill(900);
  pcm.fill(0, 0.4 * n, 3 * n);
  tl.audio.push({ startSec: 0, pcm });
  tl.schedule(0);
  assert.equal(tl.jobs[0].startSec, 0);
  assert.ok(tl.jobs[0].endSec < 1.2);
  assert.ok(P.segmentFuturePCM(pcm, 0, n, 4.2, 1.2, { padSec: 0.24 }).every((j) => j.pcm.length <= 4.2 * n));
  const second = timeline();
  second.immediateAsrBurst = false;
  second.lastAsrSec = 8;
  second.jobs.push(job(2, 1));
  second.pendingAsr.add(job(4, 1));
  second.cache.done = [[6, 7]];
  second.audio.push(job(0, 8), job(0, 8));
  second.schedule(0);
  assert.deepEqual(
    second.jobs.map((j) => [j.startSec, j.endSec]),
    [
      [2, 3],
      [0, 2],
      [3, 4],
      [5, 6],
      [7, 8],
    ]
  );
  const sent = [];
  const paused = timeline(async (m) => {
    if (m.type === "TRANSCRIBE_PCM_CHUNK") sent.push(m);
    return speech;
  });
  paused.adapter.findVideo().paused = true;
  paused.cues = [{ startSec: 320, endSec: 325, translation: "远处" }];
  paused.jobs.push(job(0, 20));
  paused.tick();
  assert.equal(sent[0].endSec, 15);
  const silent = timeline();
  silent.audio.push({ startSec: 0, pcm: new Int16Array(16000) });
  silent.schedule(0);
  assert.equal(silent.jobs.length, 0);
});

test("ingest clips long PCM, rejects stale decode, and retries a leading gap", async () => {
  const seg = (id) => ({
    id,
    startSec: id - 1,
    endSec: id,
    data: Uint8Array.of(id),
    dataBase64: btoa(String.fromCharCode(id)),
  });
  const gate = Promise.withResolvers();
  const tl = timeline(undefined, { decodeAudio: () => gate.promise });
  const old = tl.ingest({ init: new Uint8Array(), segments: [seg(1)] });
  tl.resetDirectUpgradeState();
  gate.resolve(job().pcm);
  await old;
  assert.equal(tl.audio.length, 0);
  assert.equal(tl.seen.size, 0);
  await tl.ingest({ init: new Uint8Array(), segments: [seg(1)] });
  assert.equal(tl.decodedEnd, 1);
  let first = true;
  const direct = timeline(
    async (m) => (m.type === "FETCH_DIRECT_AUDIO" ? { ok: true, segments: [1, 2, 3].map(seg) } : {}),
    {
      decodeAudio: async (_, d) => {
        if (d[0] === 1 && first) {
          first = false;
          throw Error("gap");
        }
        return job(0, 1).pcm;
      },
    }
  );
  direct.directAudio = { durationSec: 10, kind: "hls" };
  await direct.pullDirect();
  assert.equal(direct.directPulledUntil, 0);
  assert.ok(direct.errors.decode);
  await direct.pullDirect();
  assert.equal(direct.directPulledUntil, 3);
  assert.equal(direct.errors.decode, undefined);
});

test("VTT preserves simultaneous voices, MT turns, interrupted speakers and long active cues", () => {
  const rows = P.parseVttOrSrt(
    "WEBVTT\n\n00:01.000 --> 00:08.000\n<v A>You lied!\n<v B>No!\n\n00:02.000 --> 00:03.000\n<v C>Stop."
  );
  assert.deepEqual(
    rows.map((s) => [s.startSec, s.endSec, s.speaker]),
    [
      [1, 8, "A"],
      [1, 8, "B"],
      [2, 3, "C"],
    ]
  );
  assert.equal(P.parseTextTrackCue("- Yes\n>> No", 1, 4).length, 2);
  const aligned = P.alignResegmentedCues(
    rows,
    rows.map((x) => ({ en: x.text, zh: "译", speaker: x.speaker }))
  );
  assert.deepEqual(
    aligned.map((s) => s.endSec),
    [8, 8, 3]
  );
  assert.equal(P.alignResegmentedCues(rows, [{ en: "You lied!", zh: "译" }]).length, 0);
  assert.equal(
    mergeSubtitleSpansForMt([
      { text: "- Yes", startSec: 0, endSec: 1 },
      { text: ">> No", startSec: 1, endSec: 2 },
    ]).length,
    2
  );
  const long = [
    { text: "Long", startSec: 0, endSec: 50 },
    ...Array.from({ length: 20 }, (_, i) => ({ startSec: i + 1, endSec: i + 1.5, text: "word" })),
  ];
  assert.equal(P.activeCuesAt(long, 21)[0].text, "Long");
});

test("AI segmentation coverage cannot lock translation and short Chinese prefix cannot block it", async () => {
  const types = [];
  const tl = timeline(async (m) => {
    if (!m.spans) return {};
    types.push(m.type);
    const only = m.type === "RESEGMENT_ONLY_BATCH";
    return { ok: true, cues: m.spans.map((c) => ({ ...c, translation: only ? "" : "译文" })) };
  });
  tl.ahead = 30;
  tl.settings.translationEnabled = false;
  tl.raw.set(0, { text: "A long English sentence.", language: "en", startSec: 0, endSec: 8 });
  await tl.runTranslation(0);
  assert.equal(tl.cache.covered.length, 0);
  tl.updateSettings({ translationEnabled: true });
  tl.raw.set("prefix", { text: "你好", language: "zh", startSec: -0.1, endSec: 0.2 });
  await tl.runTranslation(0);
  assert.deepEqual(types, ["RESEGMENT_ONLY_BATCH", "RESEGMENT_TRANSLATE_BATCH"]);
  assert.ok(tl.cues.some((c) => c.translation === "译文"));
  tl.updateSettings({ translationEnabled: false });
  assert.ok(!tl.cues.some((c) => c.translation));
});

test("partial translation cannot suppress missing original", async () => {
  const tl = timeline(async (m) => (m.spans ? { ok: true, cues: [{ ...m.spans[0], translation: "第一句" }] } : {}));
  tl.ahead = 20;
  tl.immediateTransBurst = false;
  for (const [i, text] of ["hello everyone", "second sentence"].entries())
    tl.raw.set(i, { text, startSec: i, endSec: i + 1, language: "en" });
  tl.rebuild();
  await tl.runTranslation(0);
  assert.equal(tl.cache.covered.length, 0);
  assert.ok(tl.cues.some((c) => c.text.includes("second sentence")));
});

test("short cuts use the capture clock at four playback rates and rebuild restores configured delay", async () => {
  for (const rate of [0.5, 1, 1.5, 2]) {
    const ring = new StereoDelay(100, 15);
    ring.filled = 1500;
    const calls = [];
    const c = new VideoDelayController({
      adapter: resolveSiteAdapter("example.org"),
      sync: (type, delaySec) => {
        calls.push([type, delaySec]);
        ring.command({ type, delaySec });
      },
      onBuffer() {},
      onFallback() {},
      onFlush() {},
    });
    Object.assign(c, {
      delayMs: 15000,
      activeDelayMs: 15000,
      displayedMediaTime: 100 - 15 * rate,
      lastMediaTime: 100,
      ready: true,
      clock: () => 30000,
    });
    c.queue = Array.from({ length: 15 }, (_, i) => ({
      chunk: { byteLength: 10, type: "key" },
      clock: 15000 + i * 1000,
      captureWallMs: 15000 + i * 1000,
      mediaTime: 100 - (15 - i) * rate,
    }));
    c.audioReadableMs = 9000;
    assert.equal(c.seekInBuffer(100 - 10 * rate), false);
    c.audioReadableMs = 15000;
    assert.ok(c.seekInBuffer(100 - 10 * rate));
    assert.equal(c.activeDelayMs, 10000);
    assert.equal(ring.filled, 1000);
    for (const type of ["pause", "resume", "configure"]) ring.command({ type, delaySec: 15 });
    assert.equal(ring.delay, 1000);
    assert.equal(ring.filled, 1000);
    ring.command({ type: "start" });
    assert.equal(ring.delay, 1500);
    assert.equal(ring.filled, 0);
  }
  const video = { currentTime: 100, duration: 200 };
  const session = new SubtitleSession(resolveSiteAdapter("example.org"), {
    videoDelay: { displayedMediaTime: 85, seekInBuffer: () => false },
  });
  session.seekRelative(video, -5);
  assert.equal(video.currentTime, 80);
  const batch = new CaptureTimeline(
    { lookaheadDelaySec: 15 },
    async () => ({}),
    () => {}
  );
  let calls = 0;
  batch.translate = async () => {
    calls++;
  };
  batch.setEffectiveDelay(3);
  assert.equal(batch.delay, 3);
  assert.equal(calls, 1);
});

test("MSE remains active on invalid direct audio, restored after repeated failure", async () => {
  let ok = false;
  const tl = timeline(
    async (m) =>
      m.type === "FETCH_DIRECT_AUDIO"
        ? { ok: true, initBase64: "", segments: ok ? [{ id: 1, startSec: 0, endSec: 1, dataBase64: "AQ==" }] : [] }
        : {},
    { decodeAudio: async () => job(0, 1).pcm }
  );
  const direct = { kind: "hls", durationSec: 600 };
  await tl.tryDirectUpgrade(direct);
  assert.equal(tl.directAudio, null);
  ok = true;
  await tl.tryDirectUpgrade(direct);
  assert.equal(tl.directAudio, direct);
  ok = false;
  for (let i = 0; i < 3; i++) await tl.pullDirect();
  assert.equal(tl.directAudio, null);
  assert.equal(tl.sourceEpoch, 2);
});

test("streamed fMP4 respects trun sizes across multiple mdat boxes", () => {
  const uint = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const box = (name, ...data) =>
    Buffer.concat([uint(8 + data.reduce((a, x) => a + x.length, 0)), Buffer.from(name), ...data]);
  const moof = box(
    "moof",
    box(
      "traf",
      box("tfhd", uint(0), uint(2)),
      box("trun", uint(0x300), uint(2), uint(1000), uint(4), uint(1000), uint(6))
    )
  );
  const first = Buffer.concat([moof, box("mdat", Buffer.alloc(4))]);
  const end = box("mdat", Buffer.alloc(6));
  const split = P.splitMedia(first, false);
  assert.equal(split.spans.length, 0);
  const full = P.splitMedia(Buffer.concat([split.tail, end]), false);
  assert.deepEqual(full.spans, P.splitMedia(Buffer.concat([first, end]), false).spans);
  assert.equal(P.fragmentLayout(full.spans[0], 2).duration, 2000);
});

test("partial batch only pays for the missing translation", async () => {
  const { translateResegmentedBatchWithCloudAPI, CachedTranslationHistory } = await import(
    "../src/engine/translator.ts"
  );
  const calls = [];
  const result = await translateResegmentedBatchWithCloudAPI({
    spans: [
      { startSec: 0, endSec: 1, text: "Good morning." },
      { startSec: 1, endSec: 2, text: "Ready?" },
    ],
    config: toRuntimeCloudConfig({
      translationPreset: "openai",
      translationApiKey: "mock",
      translationModel: "gpt-6-luna",
    }),
    history: new CachedTranslationHistory(),
    http: async (_, init) => {
      calls.push(JSON.parse(init.body).messages.at(-1).content);
      const content =
        calls.length === 1 ? JSON.stringify({ cues: [{ en: "Good morning.", zh: "早上好。" }] }) : "准备好了吗？";
      return Response.json({ choices: [{ message: { content } }] });
    },
  });
  assert.equal(calls.length, 2);
  assert.match(calls[1], /Ready/);
  assert.deepEqual(
    result.cues.map((c) => c.translation),
    ["早上好。", "准备好了吗？"]
  );
});

test("capture authentication error stops submissions until a new session", async () => {
  let requests = 0;
  const errors = [];
  const timeline = new CaptureTimeline(
    { lookaheadDelaySec: 15 },
    async (m) => {
      if (m.type === "TRANSCRIBE_PCM_CHUNK") requests++;
      return { ok: false, status: 403, error: "HTTP 403" };
    },
    (e) => errors.push(e)
  );
  for (let i = 0; i < 4; i++) {
    timeline.feed(job(0, 3).pcm, 3 * i);
    await settle();
  }
  assert.equal(requests, 1);
  assert.deepEqual(errors, ["HTTP 403"]);
});

test("short cut discards in-flight decode and does not swallow an immediate second user seek", async (t) => {
  const commands = [],
    draws = [];
  const globals = {
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    VideoFrame: class {
      close() {}
    },
    VideoEncoder: class {
      static async isConfigSupported() {
        return { supported: true };
      }
      configure() {}
      close() {}
    },
    VideoDecoder: class {
      static async isConfigSupported() {
        return { supported: true };
      }
      constructor({ output }) {
        this.output = output;
      }
      close() {}
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else delete globalThis[key];
    });
  }
  const v = Object.assign(new EventTarget(), {
    readyState: 0,
    currentTime: 100,
    requestVideoFrameCallback: () => 2,
    cancelVideoFrameCallback() {},
  });
  const c = new VideoDelayController({
    adapter: resolveSiteAdapter("example.org"),
    sync: (a) => commands.push(a),
    onBuffer() {},
    onFlush() {},
    onFallback() {},
  });
  c.attach(v);
  Object.assign(c, {
    canvas: { width: 320, height: 180, remove() {} },
    ctx: { drawImage: (f) => draws.push(f.timestamp) },
    delayMs: 15000,
    activeDelayMs: 15000,
    displayedMediaTime: 85,
    lastMediaTime: 100,
    ready: true,
    clock: () => 30000,
  });
  await c.initialize(c.generation);
  c.decoding.set(42, { cut: c.cutGeneration, mediaTime: 85, skipDraw: false });
  c.queue = [{ chunk: { type: "key", byteLength: 10 }, clock: 20000, mediaTime: 90, captureWallMs: 20000 }];
  v.currentTime = 90;
  v.dispatchEvent(new Event("seeking"));
  assert.equal(v.currentTime, 100);
  assert.equal(c.activeDelayMs, 10000);
  c.decoder.output({ timestamp: 42, close() {} });
  assert.equal(draws.length, 1);
  assert.equal(c.displayedMediaTime, 90);
  v.dispatchEvent(new Event("seeking"));
  assert.equal(commands.at(-1), "seek_in_buffer");
  v.currentTime = 55;
  v.dispatchEvent(new Event("seeking"));
  assert.equal(c.seeking, true);
  assert.equal(commands.at(-1), "pause");
  assert.equal(c.activeDelayMs, 15000);
  c.detach();
});

test("worker restart restores a hashed model cooldown without submitting PCM twice", async (t) => {
  const saved = {};
  globalThis.chrome = {
    storage: { session: { get: async () => saved, set: async (patch) => Object.assign(saved, patch) } },
    runtime: { sendMessage: async () => {} },
    tabs: { sendMessage: async () => {} },
  };
  t.after(() => delete globalThis.chrome);
  const request = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: { message: "rate limit" } }, { status: 429, headers: { "Retry-After": "1728" } })
  );
  for (const i of [1, 2]) {
    const { TabSession } = await import("../src/background/tab-session.ts?worker=" + i);
    const s = new TabSession(i, {
      privateSession: () => false,
      traces: { record: async () => {} },
      telemetry: { record: async () => {} },
    });
    const cfg = toRuntimeCloudConfig({
      openaiAsrModel: "gpt-transcribe",
      speakerDiarization: false,
      providers: { openai: { apiKey: "test-worker-secret" } },
    });
    await s.restore({ source: "mse", tabId: i, frameId: 0, videoId: "audit", documentId: "doc" }, cfg);
    const pcm = Buffer.from(job().pcm.buffer).toString("base64");
    await assert.rejects(
      s.handleTranscribeChunk({ tab: { id: i }, frameId: 0, documentId: "doc" }, false, { videoId: "audit", pcm }),
      (e) => e.status === 429 && e.retryAfterMs > 1726000
    );
  }
  assert.equal(request.mock.callCount(), 1);
  assert.ok(Object.keys(saved).some((k) => k.startsWith("pansub:quota:")));
  assert.doesNotMatch(JSON.stringify(saved), /test-worker-secret/);
});
