import test from "node:test";
import assert from "node:assert/strict";
import { SessionStateMachine } from "../src/background/session-machine.ts";
import { RpcRouter, UNHANDLED } from "../src/background/rpc-router.ts";
import { resolveSiteAdapter, YouTubeAdapter, XAdapter, GenericAdapter } from "../src/adapters/index.ts";
import { buildDefaultStore, normalizeStore, toRuntimeCloudConfig } from "../src/shared/config-store.ts";
import { batchAsrModel } from "../src/engine/index.ts";
import { LatencyTelemetry, telemetryPipelineKey } from "../src/shared/lookahead-core.ts";
import { mp4AudioTrackInfo, mp4Timescale, mp4Timestamp, splitMedia } from "../src/shared/subtitle-pipeline.ts";

test("SessionStateMachine enforces mutually exclusive states and auto-aborts in-flight work on transition", () => {
  const sm = new SessionStateMachine();
  const cfg = toRuntimeCloudConfig({});
  assert.equal(sm.state.kind, "idle");
  assert.equal(sm.isActive, false);
  assert.equal(sm.openCaptureBatch("b1"), null);

  // idle -> page_timeline
  const page = sm.enterPageTimeline({
    source: "native",
    tabId: 10,
    frameId: 0,
    documentId: "doc-a",
    videoId: "vid-1",
    config: cfg,
  });
  assert.equal(sm.state.kind, "page_timeline");
  assert.equal(sm.isActive, true);
  assert.equal(page.abort.signal.aborted, false);
  assert.equal(sm.openCaptureBatch("b1"), null); // cannot open capture batch in page_timeline

  // Sender isolation for page_timeline
  assert.equal(sm.isPageSenderAllowed({ tab: { id: 10 }, frameId: 0, documentId: "doc-a" }), true);
  assert.equal(sm.isPageSenderAllowed({ tab: { id: 10 }, frameId: 0, documentId: "doc-b" }), false);
  assert.equal(sm.isPageSenderAllowed({ tab: { id: 10 }, frameId: 2, documentId: "doc-a" }), false);
  assert.equal(sm.isPageSenderAllowed({ tab: { id: 11 }, frameId: 0, documentId: "doc-a" }), false);

  // resetPageContext aborts old AbortController and swaps in a fresh one
  const prevAbort = page.abort;
  assert.equal(sm.resetPageContext(), true);
  assert.equal(prevAbort.signal.aborted, true);
  assert.equal(sm.getPageTimeline().abort.signal.aborted, false);
  assert.notEqual(sm.getPageTimeline().abort, prevAbort);

  // page_timeline -> capture_realtime aborts page_timeline
  const pageAbort2 = sm.getPageTimeline().abort;
  sm.enterCaptureRealtime({ tabId: 10, frameId: 3, documentId: "cap-doc", runMode: "cloud", config: cfg });
  assert.equal(pageAbort2.signal.aborted, true);
  assert.equal(sm.state.kind, "capture_realtime");
  assert.equal(sm.getPageTimeline(), null);
  const owner = { tab: { id: 10 }, frameId: 3, documentId: "cap-doc" };
  assert.equal(sm.isSessionOwner(owner), true);
  assert.equal(sm.isSessionOwner({ ...owner, documentId: "another" }), false);
  assert.equal(sm.isSessionOwner({ tab: { id: 10 }, frameId: 0 }), false);

  // capture_realtime -> capture_long_lookahead -> rotated batch -> capture_realtime -> idle
  const batch1 = sm.openCaptureBatch("batch-1");
  assert.ok(batch1);
  assert.equal(sm.state.kind, "capture_long_lookahead");
  assert.equal(sm.getCaptureBatch("batch-1"), batch1);
  assert.equal(sm.isSessionOwner(owner), true);
  assert.equal(sm.isSessionOwner({ ...owner, documentId: "another" }), false);
  assert.equal(sm.getCaptureBatch("wrong"), null);

  const batch2 = sm.openCaptureBatch("batch-2");
  assert.equal(batch1.abort.signal.aborted, true);
  assert.equal(batch2.abort.signal.aborted, false);

  assert.equal(sm.closeCaptureBatch(), true);
  assert.equal(batch2.abort.signal.aborted, true);
  assert.equal(sm.isSessionOwner(owner), true);
  assert.equal(sm.state.kind, "capture_realtime");

  const prev = sm.resetToIdle();
  assert.equal(prev.kind, "capture_realtime");
  assert.equal(sm.state.kind, "idle");
  assert.equal(sm.isActive, false);
});

test("RpcRouter enforces trust boundaries and sanitizes error responses", async t => {
  const savedChrome = globalThis.chrome;
  globalThis.chrome = { runtime: { getURL: (p) => `chrome-extension://ext-id/${p}` } };
  t.after(() => { globalThis.chrome = savedChrome; });

  const router = new RpcRouter();
  router
    .register("GET_TRACES", {
      scope: "internal",
      failureMessage: "safe internal failure",
      handler: async () => ({ ok: true, traces: [] }),
    })
    .register("CAPTURE_BATCH_OPEN", {
      scope: "offscreen",
      handler: () => ({ ok: true }),
    })
    .register("TRANSLATE_BATCH", {
      scope: "content",
      failureMessage: "翻译失败",
      handler: async (msg) => {
        if (msg.videoId === "rate") throw new Error("HTTP 429 rate limited");
        if (msg.videoId === "secret") throw new Error("fetch failed for https://sk-secret-token");
        if (msg.videoId === "skip") return UNHANDLED;
        return { ok: true, items: [] };
      },
    })
    .register("OVERLAY_CSS", {
      scope: "any",
      handler: () => "body{}",
    });

  const popup = { url: "chrome-extension://ext-id/popup.html" };
  const offscreen = { url: "chrome-extension://ext-id/offscreen.html" };
  const content = { url: "https://example.com/watch", tab: { id: 1 }, frameId: 0 };
  const malformedContent = { url: "https://example.com/watch" }; // missing tab/frameId

  // Scope checks
  assert.equal(router.canAccess("internal", popup), true);
  assert.equal(router.canAccess("internal", offscreen), true);
  assert.equal(router.canAccess("internal", content), false);

  assert.equal(router.canAccess("offscreen", offscreen), true);
  assert.equal(router.canAccess("offscreen", popup), false);
  assert.equal(router.canAccess("offscreen", content), false);

  assert.equal(router.canAccess("content", content), true);
  assert.equal(router.canAccess("content", popup), false);
  assert.equal(router.canAccess("content", malformedContent), false);

  assert.equal(router.canAccess("any", popup), true);
  assert.equal(router.canAccess("any", content), true);
  assert.equal(router.canAccess("any", malformedContent), false);

  // Dispatching checks
  const call = (msg, sender) => {
    let handled = false;
    let syncRes;
    const p = new Promise((resolve) => {
      handled = router.dispatch(msg, sender, 1, (res) => {
        syncRes = res;
        resolve(res);
      });
      if (!handled) resolve(syncRes);
    });
    return p.then((res) => ({ handled, res }));
  };

  assert.deepEqual(await call({ type: "GET_TRACES" }, content), { handled: false, res: undefined });
  assert.deepEqual(await call({ type: "GET_TRACES" }, popup), { handled: true, res: { ok: true, traces: [] } });
  assert.deepEqual(await call({ type: "CAPTURE_BATCH_OPEN", batchId: "b1" }, popup), { handled: false, res: undefined });
  assert.deepEqual(await call({ type: "CAPTURE_BATCH_OPEN", batchId: "b1" }, offscreen), { handled: false, res: { ok: true } });

  // Safe error sanitization vs HTTP status passthrough vs UNHANDLED
  const rateErr = await call({ type: "TRANSLATE_BATCH", videoId: "rate", targets: [] }, content);
  assert.equal(rateErr.res.ok, false);
  assert.match(rateErr.res.error, /HTTP 429/);

  const secretErr = await call({ type: "TRANSLATE_BATCH", videoId: "secret", targets: [] }, content);
  assert.deepEqual(secretErr.res, { ok: false, error: "翻译失败" });
  assert.ok(!secretErr.res.error.includes("sk-secret"));

  const skipped = await call({ type: "TRANSLATE_BATCH", videoId: "skip", targets: [] }, content);
  assert.deepEqual(skipped, { handled: true, res: undefined });
});

test("resolveSiteAdapter selects the right adapter and site capability flags by hostname", () => {
  const yt = resolveSiteAdapter("www.youtube.com");
  assert.ok(yt instanceof YouTubeAdapter);
  assert.equal(yt.id, "youtube");
  assert.equal(yt.isYouTube, true);
  assert.equal(yt.isX, false);
  assert.equal(yt.patchNetworkRequests, true);
  assert.equal(yt.scopedMediaSource, true);

  for (const host of ["x.com", "www.x.com", "twitter.com", "mobile.twitter.com"]) {
    const x = resolveSiteAdapter(host);
    assert.ok(x instanceof XAdapter, host);
    assert.equal(x.id, "x");
    assert.equal(x.isX, true);
    assert.equal(x.isYouTube, false);
    assert.equal(x.patchNetworkRequests, false);
    assert.equal(x.scopedMediaSource, true);
  }

  for (const host of ["learn.deeplearning.ai", "www.bilibili.com", "example.org"]) {
    const generic = resolveSiteAdapter(host);
    assert.ok(generic instanceof GenericAdapter, host);
    assert.equal(generic.id, "generic");
    assert.equal(generic.isX, false);
    assert.equal(generic.isYouTube, false);
    assert.equal(generic.patchNetworkRequests, true);
    assert.equal(generic.scopedMediaSource, true);
  }
});

test("LatencyTelemetry isolates pipelines and prefers fresh samples over stale sessions", () => {
  const log = new LatencyTelemetry();
  const fastKey = telemetryPipelineKey({ runMode: "cloud", openaiAsrModel: "gpt-realtime-translate", singleStage: true });
  const twoStageKey = telemetryPipelineKey({ runMode: "cloud", openaiAsrModel: "gpt-live-transcribe", translationPreset: "openai" });
  const now = 10_000_000;

  // 10 fast realtime samples from earlier
  for (let i = 0; i < 10; i++) {
    log.add({
      id: `fast-${i}`,
      pipeline_key: fastKey,
      recorded_at_ms: now - 5_000,
      single_stage: true,
      speech_start_ms: 1000,
      speech_end_ms: 2000,
      asr_done_ms: 2000,
      trans_first_delta_ms: 1500,
      trans_done_ms: 2200, // 1.2s e2e from start
    });
  }
  // 20 stale two-stage samples from 2 hours ago (fast Wi-Fi: 2.5s)
  for (let i = 0; i < 20; i++) {
    log.add({
      id: `stale-${i}`,
      pipeline_key: twoStageKey,
      recorded_at_ms: now - 2 * 60 * 60 * 1000,
      speech_start_ms: 1000,
      speech_end_ms: 2000,
      asr_done_ms: 2500,
      trans_first_delta_ms: 2800,
      trans_done_ms: 3500, // 2.5s e2e from start
    });
  }
  // Before fresh samples arrive, two-stage uses its own stale bucket (not fastKey!)
  const cold = log.summary({ pipelineKey: twoStageKey, nowMs: now });
  assert.equal(cold.count, 20);
  assert.equal(cold.e2eFromStartMs.p90, 2500);

  // Once 3 fresh two-stage samples arrive on slower network (7s), stale samples stop pulling P90 down
  for (let i = 0; i < 3; i++) {
    log.add({
      id: `fresh-${i}`,
      pipeline_key: twoStageKey,
      recorded_at_ms: now - 10_000 + i * 1000,
      speech_start_ms: 1000,
      speech_end_ms: 3000,
      asr_done_ms: 5000,
      trans_first_delta_ms: 6000,
      trans_done_ms: 8000, // 7.0s e2e from start
    });
  }
  const warm = log.summary({ pipelineKey: twoStageKey, nowMs: now });
  assert.equal(warm.count, 3);
  assert.equal(warm.e2eFromStartMs.p90, 7000);
  assert.equal(warm.recommendedDelayStartSec, 7.5);

  // Fast realtime bucket remains isolated
  const fastStats = log.summary({ pipelineKey: fastKey, nowMs: now });
  assert.equal(fastStats.count, 10);
  assert.equal(fastStats.e2eFromStartMs.p90, 1200);
});

test("muxed fMP4 prefers the soun audio track timescale and matching traf tfdt", () => {
  const u32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const box = (name, ...parts) => {
    const body = Buffer.concat(parts);
    return Buffer.concat([u32(body.length + 8), Buffer.from(name), body]);
  };
  const mkTrak = (trackId, handler, timescale) => {
    const tkhd = Buffer.alloc(24);
    tkhd.writeUInt32BE(trackId, 12); // v0 track_ID at payload+12
    const mdhd = Buffer.alloc(24);
    mdhd.writeUInt32BE(timescale, 12); // v0 timescale at payload+12
    const hdlr = Buffer.alloc(16);
    hdlr.write(handler, 8, 4, "ascii"); // handler_type at payload+8
    return box("trak", box("tkhd", tkhd), box("mdia", box("mdhd", mdhd), box("hdlr", hdlr)));
  };
  const init = box("moov", mkTrak(1, "vide", 90000), mkTrak(2, "soun", 48000));
  assert.deepEqual(mp4AudioTrackInfo(init), { timescale: 48000, trackId: 2, hasAudio: true });
  assert.equal(mp4Timescale(init), 48000);

  // Video-only moov must report hasAudio: false so it is not misclassified as muxed audio
  const videoOnlyInit = box("moov", mkTrak(1, "vide", 90000));
  assert.deepEqual(mp4AudioTrackInfo(videoOnlyInit), { timescale: null, trackId: null, hasAudio: false });

  const mkTraf = (trackId, decodeTime) => {
    const tfhd = Buffer.alloc(8);
    tfhd.writeUInt32BE(trackId, 4);
    const tfdt = Buffer.alloc(8);
    tfdt.writeUInt32BE(decodeTime, 4);
    return box("traf", box("tfhd", tfhd), box("tfdt", tfdt));
  };
  // Video traf (track 1) at 900000 ticks (10s @ 90kHz) first, audio traf (track 2) at 480000 ticks (10s @ 48kHz) second
  const moof = box("moof", mkTraf(1, 900000), mkTraf(2, 480000));
  assert.equal(mp4Timestamp(moof, 48000, 2), 10);

  // Video-only moof must NOT fall back to video tfdt when audio trackId=2 is requested
  const videoOnlyMoof = box("moof", mkTraf(1, 900000));
  assert.equal(mp4Timestamp(videoOnlyMoof, 48000, 2), null);

  // Multiple consecutive mdat boxes following one moof stay attached to the same span
  const multiMdat = Buffer.concat([init, moof, box("mdat", Buffer.alloc(4)), box("mdat", Buffer.alloc(6))]);
  const split = splitMedia(multiMdat, false);
  assert.equal(split.spans.length, 1);
  assert.equal(split.spans[0].length, moof.length + 12 + 14);
});

test("LatencyTelemetry separates capture/timeline capacity, distinguishes models, and retains per-pipeline reserve", () => {
  const log = new LatencyTelemetry();
  const modelA = telemetryPipelineKey({ runMode: "cloud", openaiAsrModel: "gpt-live-transcribe", translationPreset: "custom", translationModel: "m-fast" });
  const modelB = telemetryPipelineKey({ runMode: "cloud", openaiAsrModel: "gpt-live-transcribe", translationPreset: "custom", translationModel: "m-slow" });
  assert.notEqual(modelA, modelB);

  const now = 50_000_000;
  // Seed untagged legacy sample + 10 modelA samples
  log.add({ id: "legacy", recorded_at_ms: now - 1000, speech_start_ms: 1000, speech_end_ms: 2000, asr_done_ms: 2500, trans_first_delta_ms: 2700, trans_done_ms: 3000 });
  for (let i = 0; i < 10; i++) {
    log.add({ id: `a-${i}`, pipeline_key: modelA, recorded_at_ms: now - 1000, speech_start_ms: 1000, speech_end_ms: 2000, asr_done_ms: 2500, trans_first_delta_ms: 2700, trans_done_ms: 3000 });
  }
  // Keyed lookup for modelB must NOT leak untagged legacy samples
  assert.equal(log.summary({ pipelineKey: modelB, nowMs: now }).count, 0);

  // Flooding 300 timeline batch cues must NOT evict capture records
  log.addBatch({
    source: "native",
    latencyMs: 900,
    items: Array.from({ length: 300 }, (_, i) => ({ id: i, transMs: 900, asrMs: 0 })),
  });
  assert.equal(log.summary({ pipelineKey: modelA, nowMs: now }).count, 10);

  // Flooding 350 modelB capture samples must NOT wipe out modelA's reserve
  for (let i = 0; i < 350; i++) {
    log.add({ id: `b-${i}`, pipeline_key: modelB, recorded_at_ms: now - 500, speech_start_ms: 1000, speech_end_ms: 3000, asr_done_ms: 5000, trans_first_delta_ms: 6000, trans_done_ms: 8000 });
  }
  assert.equal(log.summary({ pipelineKey: modelA, nowMs: now }).count, 10);
  assert.equal(log.summary({ pipelineKey: modelB, nowMs: now }).count, 40);
});

test("speakerDiarization defaults to false so MSE uses high-RPM gpt-transcribe unless opted in", () => {
  assert.equal(buildDefaultStore().speakerDiarization, false);
  assert.equal(normalizeStore().speakerDiarization, false);
  assert.equal(batchAsrModel(toRuntimeCloudConfig({})), "gpt-transcribe");
  assert.equal(normalizeStore({ speakerDiarization: true }).speakerDiarization, true);
  assert.equal(batchAsrModel(toRuntimeCloudConfig({ speakerDiarization: true })), "gpt-4o-transcribe-diarize");
});

test("CloudStreamingEngine includes sanitized HTTP 429 detail and retry-after header", async () => {
  const { CloudStreamingEngine } = await import("../src/engine/chunked-asr.ts");
  const prevFetch = globalThis.fetch;
  const events = [];
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ error: { code: "rate_limit_exceeded", message: "Too many requests for diarize" } }),
      { status: 429, headers: { "retry-after": "12", "content-type": "application/json" } }
    );
  try {
    const engine = new CloudStreamingEngine(
      {
        openaiAsrApiKey: "sk-test-fixture",
        openaiAsrModel: "gpt-4o-transcribe-diarize",
        speakerDiarization: true,
        translationEnabled: false,
      },
      (ev) => events.push(ev)
    );
    await engine.processFuturePCM(new Int16Array(1600));
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "error");
    assert.match(events[0].message, /HTTP 429/);
    assert.match(events[0].message, /retry-after=12s/);
    assert.match(events[0].message, /rate_limit_exceeded: Too many requests for diarize/);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("TabSession.transcribeChunk auto-falls back from diarize to gpt-transcribe on HTTP 429", async () => {
  const { TabSession } = await import("../src/background/tab-session.ts");
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;
  const seenModels = [];
  globalThis.chrome = {
    storage: { session: { set: async () => {}, remove: async () => {} } },
    runtime: { sendMessage: () => Promise.resolve() },
    tabs: { sendMessage: () => Promise.resolve() },
  };
  globalThis.fetch = async (_url, init) => {
    const model = init?.body?.get?.("model");
    seenModels.push(model);
    if (model === "gpt-4o-transcribe-diarize") {
      return new Response(
        JSON.stringify({ error: { code: "rate_limit_exceeded", message: "diarize RPM exceeded" } }),
        { status: 429, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({ text: "Hello fallback world", language: "en" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const session = new TabSession(1, {
      offscreen: {},
      traces: { record: async () => ({}) },
      telemetry: { record: async () => {} },
    });
    const cfg = toRuntimeCloudConfig({
      openaiAsrModel: "gpt-live-transcribe",
      speakerDiarization: true,
      providers: { openai: { apiKey: "sk-test-fixture" } },
    });
    const sender = {tab: {id: 1}, frameId: 0, documentId: "doc"};
    const videoId = "vid-diarize-429";
    await session.restore({source:"mse", tabId: 1, frameId: 0, documentId: "doc", videoId}, cfg);
    const pcm = new Int16Array(1600);
    const silent = await session.handleTranscribeChunk(sender, false, { videoId, pcm: Buffer.from(pcm.buffer).toString("base64") });
    assert.equal(silent.outcome, "confirmed_silence");
    assert.equal(seenModels.length, 0);
    pcm.fill(1024);
    const b64 = Buffer.from(pcm.buffer).toString("base64");
    const res = await session.handleTranscribeChunk(sender, false, {videoId, pcm: b64});
    assert.equal(res.ok, true);
    assert.deepEqual(seenModels, ["gpt-4o-transcribe-diarize", "gpt-transcribe"]);
    assert.equal(session.activeConfig.speakerDiarization, false);
    assert.equal(res.cues.length, 1);
    assert.equal(res.cues[0].text, "Hello fallback world");
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
  }
});

test("auto-start site allowlist & non-Chinese detector handles YouTube translated titles, podcasts, and feed exclusions", async () => {
  const {
    DEFAULT_AUTO_START_SITES,
    detectContentLanguage,
    evaluateMediaAutoStart,
    evaluateWebpageTranslation,
    hasTranslationCredentials,
    isAutoStartEligibleRoute,
    isVerificationFrameLocation,
    matchesAutoStartSite,
    normalizeSiteList,
    VERIFICATION_FRAME_EXCLUDE_MATCHES,
  } = await import("../src/shared/page-policy.ts");
  const { buildDefaultStore } = await import("../src/shared/config-store.ts");
  const { readFileSync } = await import("node:fs");
  const manifest = JSON.parse(readFileSync(new URL("../public/manifest.json", import.meta.url), "utf8"));
  for (const cs of manifest.content_scripts) {
    assert.deepEqual(cs.exclude_matches, [...VERIFICATION_FRAME_EXCLUDE_MATCHES]);
  }
  assert.equal(isVerificationFrameLocation("challenges.cloudflare.com", "/turnstile"), true);
  assert.equal(isVerificationFrameLocation("linux.do", "/cdn-cgi/challenge-platform/h/b"), true);
  assert.equal(isVerificationFrameLocation("linux.do", "/t/topic/1"), false);

  // Unified credential check covers ChatECNU / custom / keyless / local consistently
  const ecnuStore = buildDefaultStore();
  ecnuStore.translationPreset = "chatecnu";
  ecnuStore.providers.chatecnu.apiKey = "ecnu-secret";
  assert.equal(hasTranslationCredentials(ecnuStore, "media-auto-start"), true);
  assert.equal(hasTranslationCredentials(ecnuStore, "webpage"), true);
  assert.equal(hasTranslationCredentials(ecnuStore, "active-provider"), true);

  const emptyStore = buildDefaultStore();
  assert.equal(hasTranslationCredentials(emptyStore, "media-auto-start"), false);
  assert.equal(hasTranslationCredentials(emptyStore, "webpage"), false);
  assert.equal(
    evaluateMediaAutoStart({
      enabled: true,
      hostname: "www.youtube.com",
      pathname: "/watch",
      sites: DEFAULT_AUTO_START_SITES,
      signals: { tracks: [{ languageCode: "en", kind: "asr" }], title: "Demo" },
    }).eligible,
    true
  );
  assert.equal(
    evaluateWebpageTranslation({
      url: "https://linux.do/t/1",
      store: ecnuStore,
      pageSignals: { blocks: ["这是一个中文技术社区的讨论帖内容，讨论浏览器插件架构深化。"] },
    }).allowed,
    false
  );

  // Domain normalization & matching
  assert.equal(matchesAutoStartSite("www.youtube.com", DEFAULT_AUTO_START_SITES), true);
  assert.equal(matchesAutoStartSite("www.thisamericanlife.org", DEFAULT_AUTO_START_SITES), true);
  assert.equal(matchesAutoStartSite("notyoutube.com", DEFAULT_AUTO_START_SITES), false);
  assert.deepEqual(normalizeSiteList("https://www.bbc.co.uk/sounds\n*.NPR.org\nbbc.co.uk"), ["bbc.co.uk", "npr.org"]);

  // Feed/home exclusion
  assert.equal(isAutoStartEligibleRoute("www.youtube.com", "/"), false);
  assert.equal(isAutoStartEligibleRoute("www.youtube.com", "/watch"), true);
  assert.equal(isAutoStartEligibleRoute("www.twitch.tv", "/directory"), false);
  assert.equal(isAutoStartEligibleRoute("www.twitch.tv", "/videos/2958965011"), true);
  assert.equal(isAutoStartEligibleRoute("www.thisamericanlife.org", "/903/the-big-blob-of-compute"), true);

  // Spoken ASR caption track overrides YouTube auto-translated Chinese title
  assert.equal(
    detectContentLanguage({
      tracks: [{ languageCode: "en", kind: "asr" }],
      title: "乔丹彼得森深度访谈 - YouTube",
    }),
    "foreign"
  );
  // Spoken Chinese video is skipped even with English words in title
  assert.equal(
    detectContentLanguage({
      tracks: [{ languageCode: "zh-Hans", kind: "asr" }],
      title: "Jordan Peterson 为什么火了 - YouTube",
    }),
    "chinese"
  );
  // Podcasts / Twitch without caption tracks use title script
  assert.equal(detectContentLanguage({ title: "903: The Big Blob of Compute - This American Life" }), "foreign");
  assert.equal(detectContentLanguage({ title: "【熟肉】今天聊聊大模型推理优化" }), "chinese");
  assert.equal(detectContentLanguage({ title: "日本語のポッドキャスト第1回" }), "foreign");

  // YouTube videos that already offer Chinese subtitle options are skipped even when spoken audio / sourceLanguage is English
  const ytWithZhSub = evaluateMediaAutoStart({
    enabled: true,
    hostname: "www.youtube.com",
    pathname: "/watch",
    sites: DEFAULT_AUTO_START_SITES,
    signals: {
      tracks: [
        { languageCode: "en", kind: "asr" },
        { languageCode: "zh-Hans", kind: "" },
      ],
      title: "Building Agentic Coding Workflows",
      sourceLanguage: "en",
    },
  });
  assert.equal(ytWithZhSub.eligible, false);
  assert.equal(ytWithZhSub.reason, "has_chinese_subtitles");

  const ytWithZhTw = evaluateMediaAutoStart({
    enabled: true,
    hostname: "m.youtube.com",
    pathname: "/watch",
    sites: DEFAULT_AUTO_START_SITES,
    signals: {
      tracks: [{ languageCode: "zh-TW", kind: "" }],
      title: "Tech Talk",
    },
  });
  assert.equal(ytWithZhTw.eligible, false);
  assert.equal(ytWithZhTw.reason, "has_chinese_subtitles");
});

test("KISS-compatible rule parser, pattern matcher, and webpage batch translator work end-to-end", async () => {
  const {
    matchesKissPattern,
    parseRuleSubscriptionPayload,
    resolvePageRule,
  } = await import("../src/shared/page-policy.ts");
  const { translateWebpageBatchWithCloudAPI } = await import("../src/engine/translator.ts");

  // 1. KISS Translator array format
  const kiss = parseRuleSubscriptionPayload([
    { pattern: "://news.ycombinator.com/", selector: ".titleline > a, .commtext", transOpen: "true" },
    { pattern: "://*.notion.site/", selector: ".notion-page-content p", keepSelector: "code" },
    { pattern: "*", selector: "article p" },
  ]);
  assert.equal(kiss.pageRules.length, 3);
  assert.equal(kiss.pageRules[0].transOpen, true);
  assert.equal(matchesKissPattern("https://myteam.notion.site/Roadmap", "://*.notion.site/"), true);
  assert.equal(matchesKissPattern("https://example.org/foo", "://*.notion.site/"), false);

  // Specific remote rule wins over wildcard "*"
  const resolved = resolvePageRule("https://myteam.notion.site/Roadmap", kiss.pageRules);
  assert.equal(resolved?.selector, ".notion-page-content p");
  assert.equal(resolved?.keepSelector, "code");

  // 2. PanSub combined JSON bundle format
  const bundle = parseRuleSubscriptionPayload({
    autoStartSites: ["https://www.bbc.co.uk/sounds", "overcast.fm"],
    pageRules: [{ pattern: "://docs.example.test/", selector: "main p" }],
  });
  assert.deepEqual(bundle.autoStartSites, ["bbc.co.uk", "overcast.fm"]);
  assert.equal(bundle.pageRules.length, 1);

  // 3. Webpage batch LLM translation parses strict JSON & maps IDs accurately
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [{ message: { content: '```json\n{"items":[{"id":0,"t":"你好世界"},{"id":1,"t":"双语网页翻译"}]}\n```' } }],
        usage: { prompt_tokens: 100, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 80 } },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  try {
    const res = await translateWebpageBatchWithCloudAPI({
      items: [
        { id: 0, text: "Hello world" },
        { id: 1, text: "Bilingual webpage translation" },
      ],
      config: {
        translationPreset: "openai",
        translationBaseUrl: "https://api.openai.com/v1",
        translationModel: "gpt-6.1-terra",
        translationApiKey: "sk-test-fixture",
      },
    });
    assert.deepEqual(res.items, [
      { id: 0, zh: "你好世界" },
      { id: 1, zh: "双语网页翻译" },
    ]);
    assert.equal(res.trace.usage?.hitRate, 80);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("OpenAI model filter ranks chat models cleanly and reasoningEffort adapts per model family", async () => {
  const { filterAndSortProviderModels } = await import("../src/background/services/backend-client.ts");
  const { applyReasoningParams } = await import("../src/engine/translator.ts");

  const sorted = filterAndSortProviderModels(
    ["whisper-1", "dall-e-3", "gpt-4o-mini", "gpt-6.1-terra", "gpt-5-mini", "o3-mini", "gpt-4o-2024-08-06", "tts-1", "gpt-4.1"],
    true
  );
  assert.deepEqual(sorted, ["gpt-6.1-terra", "gpt-5-mini", "gpt-4.1", "gpt-4o-mini", "gpt-4o-2024-08-06", "o3-mini"]);

  const bodyNone = {};
  applyReasoningParams(bodyNone, "gpt-6.1-terra", 2048, "none");
  assert.equal(bodyNone.reasoning_effort, "none");
  assert.equal(bodyNone.max_completion_tokens, 2048);

  const bodyMedium = {};
  applyReasoningParams(bodyMedium, "gpt-6.1-terra", 2048, "medium");
  assert.equal(bodyMedium.reasoning_effort, "medium");
  assert.equal(bodyMedium.max_completion_tokens, 4096);

  // o-series omits unsupported "none" and passes "high" cleanly
  const bodyONone = {};
  applyReasoningParams(bodyONone, "o3-mini", 2048, "none");
  assert.equal(bodyONone.reasoning_effort, undefined);
  const bodyOHigh = {};
  applyReasoningParams(bodyOHigh, "o3-mini", 2048, "high");
  assert.equal(bodyOHigh.reasoning_effort, "high");

  // Non-reasoning model uses max_tokens + temperature
  const bodyLegacy = {};
  applyReasoningParams(bodyLegacy, "gpt-4o-mini", 2048, "medium");
  assert.equal(bodyLegacy.max_tokens, 2048);
  assert.equal(bodyLegacy.temperature, 0.2);
  assert.equal(bodyLegacy.reasoning_effort, undefined);
});

test("fast startup/seek batches use gpt-6-luna with reasoning_effort=none and fall back gracefully on error", async () => {
  const { resolveBatchTranslationConfig } = await import("../src/engine/translator.ts");
  const { TabSession } = await import("../src/background/tab-session.ts");
  const { toRuntimeCloudConfig } = await import("../src/shared/config-store.ts");

  const openaiCfg = toRuntimeCloudConfig({
    reasoningEffort: "medium",
    providers: { openai: { model: "gpt-6.1-terra", apiKey: "sk-test-fast" } },
  });
  const normal = resolveBatchTranslationConfig(openaiCfg, false);
  assert.equal(normal.isFastPath, false);
  assert.equal(normal.model, "gpt-6.1-terra");
  assert.equal(normal.reasoningEffort, "medium");

  const fastOpenai = resolveBatchTranslationConfig(openaiCfg, true);
  assert.equal(fastOpenai.isFastPath, true);
  assert.equal(fastOpenai.swappedModel, true);
  assert.equal(fastOpenai.model, "gpt-6-luna");
  assert.equal(fastOpenai.reasoningEffort, "none");

  // Non-OpenAI provider keeps its own model instead of forcing gpt-6-luna, still disables thinking
  const ecnuCfg = toRuntimeCloudConfig({
    translationPreset: "chatecnu",
    reasoningEffort: "high",
    providers: { chatecnu: { apiKey: "ecnu-key" } },
  });
  const fastEcnu = resolveBatchTranslationConfig(ecnuCfg, true);
  assert.equal(fastEcnu.swappedModel, false);
  assert.equal(fastEcnu.model, "ecnu-plus");
  assert.equal(fastEcnu.reasoningEffort, "none");

  // Explicit empty fastTranslationModel disables model swap while still turning off thinking
  const disabledFastCfg = toRuntimeCloudConfig({
    reasoningEffort: "high",
    fastTranslationModel: "",
    providers: { openai: { model: "gpt-6.1-terra", apiKey: "sk-test-fast" } },
  });
  const fastNoSwap = resolveBatchTranslationConfig(disabledFastCfg, true);
  assert.equal(fastNoSwap.swappedModel, false);
  assert.equal(fastNoSwap.model, "gpt-6.1-terra");
  assert.equal(fastNoSwap.reasoningEffort, "none");

  // End-to-end TabSession.resegmentTranslateBatch: fast -> gpt-6-luna (none), normal -> gpt-6.1-terra (medium), plus 404 fallback
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;
  const seen = [];
  let failLuna = false;
  globalThis.chrome = {
    storage: { session: { set: async () => {}, remove: async () => {} } },
    runtime: { sendMessage: () => Promise.resolve() },
    tabs: { sendMessage: () => Promise.resolve() },
  };
  globalThis.fetch = async (_url, init) => {
    const req = JSON.parse(String(init?.body || "{}"));
    seen.push({ model: req.model, effort: req.reasoning_effort });
    if (failLuna && req.model === "gpt-6-luna") {
      return new Response(JSON.stringify({ error: { message: "model not found" } }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ cues: [{ en: "Hello world.", zh: "你好世界。" }] }) } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };
  try {
    const recorded = [];
    const session = new TabSession(2, {
      offscreen: {},
      traces: { record: async row => recorded.push(row) },
      telemetry: { record: async () => {} },
    });
    const sender = {tab: {id: 2}, frameId: 0, documentId: "doc"};
    const videoId = "vid-fast-path";
    await session.restore({source:"native", tabId: 2, frameId: 0, documentId: "doc", videoId}, openaiCfg);
    const spans = [{ startSec: 0, endSec: 2, text: "Hello world." }];
    await session.handleResegmentTranslateBatch(sender, false, { videoId, spans, fast: true });
    await session.handleResegmentTranslateBatch(sender, false, { videoId, spans, fast: false });
    failLuna = true;
    const fallbackRes = await session.handleResegmentTranslateBatch(sender, false, { videoId, spans, fast: true });
    assert.equal(fallbackRes.ok, true);
    const last = recorded.at(-1);
    assert.equal(last.status, "fallback");
    assert.equal(last.meta.requestedModel, "gpt-6-luna");
    assert.equal(last.meta.effectiveModel, "gpt-6.1-terra");
    assert.equal(last.meta.modelFallback, true);
    assert.equal(last.meta.attemptCount, 2);
    assert.equal(last.meta.parseFallback, false);
    assert.deepEqual(seen, [
      { model: "gpt-6-luna", effort: "none" },
      { model: "gpt-6.1-terra", effort: "medium" },
      { model: "gpt-6-luna", effort: "none" },
      { model: "gpt-6.1-terra", effort: "none" },
    ]);
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
  }
});

test("Google and Microsoft Edge built-in free translators work across single, subtitle batch, and webpage batch with zero API key", async () => {
  const { mergeSubtitleSpansForMt } = await import("../src/engine/browser-mt.ts");
  const {
    CachedTranslationHistory,
    resolveBatchTranslationConfig,
    translateResegmentedBatchWithCloudAPI,
    translateWebpageBatchWithCloudAPI,
    translateWithCloudAPI,
  } = await import("../src/engine/translator.ts");
  const { toRuntimeCloudConfig } = await import("../src/shared/config-store.ts");

  // Sentence merger joins mid-sentence fragments and respects sentence boundaries/gaps
  const merged = mergeSubtitleSpansForMt([
    { startSec: 0, endSec: 2, text: "So today we talk about" },
    { startSec: 2.1, endSec: 4, text: "neural networks." },
    { startSec: 4.2, endSec: 6, text: "Next topic begins here." },
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].text, "So today we talk about neural networks.");
  assert.equal(merged[0].startSec, 0);
  assert.equal(merged[0].endSec, 4);
  assert.equal(merged[1].text, "Next topic begins here.");

  // Fast-path preserves browser MT preset instead of swapping to gpt-6-luna
  const googleCfg = toRuntimeCloudConfig({ translationPreset: "google" });
  const msCfg = toRuntimeCloudConfig({ translationPreset: "microsoft" });
  assert.equal(resolveBatchTranslationConfig(googleCfg, true).model, "google-translate");
  assert.equal(resolveBatchTranslationConfig(msCfg, true).model, "microsoft-edge-translate");

  const prevFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    requests.push({ url: u, body: String(init?.body || "") });
    if (u.includes("translate.googleapis.com")) {
      const qs = new URLSearchParams(String(init?.body || "")).getAll("q");
      if (u.includes("/translate_a/t")) {
        return new Response(JSON.stringify(qs.map((part) => [`谷歌:${part}`, "en"])), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const q = qs[0] || "";
      const translated = q
        .split("\n\n")
        .map((part) => `谷歌:${part}`)
        .join("\n\n");
      return new Response(JSON.stringify([[[translated, q]]]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.includes("edge.microsoft.com/translate/translatetext")) {
      const arr = JSON.parse(String(init?.body || "[]"));
      return new Response(
        JSON.stringify(arr.map((t) => ({ translations: [{ text: `微软:${t}`, to: "zh-Hans" }] }))),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    throw new Error("unexpected url: " + u);
  };
  try {
    // 1. Single utterance (Google, zero API key)
    const gSingle = await translateWithCloudAPI({ text: "Hello world", config: googleCfg });
    assert.equal(gSingle.translation, "谷歌:Hello world");

    // 2. Subtitle timeline resegment batch (Microsoft Edge, zero API key)
    const msSub = await translateResegmentedBatchWithCloudAPI({
      spans: [
        { startSec: 0, endSec: 2, text: "Hello" },
        { startSec: 2.2, endSec: 4, text: "world." },
        { startSec: 4.5, endSec: 6, text: "第二句。" },
      ],
      config: msCfg,
      history: new CachedTranslationHistory(),
    });
    assert.equal(msSub.cues.length, 2);
    assert.equal(msSub.cues[0].translation, "微软:Hello world.");
    assert.equal(msSub.cues[1].alreadyChinese, true);

    // 3. Webpage bilingual batch (Google & Microsoft Edge, zero API key)
    const gWeb = await translateWebpageBatchWithCloudAPI({
      items: [
        { id: 0, text: "First paragraph" },
        { id: 1, text: "Second paragraph" },
      ],
      config: googleCfg,
    });
    assert.deepEqual(gWeb.items, [
      { id: 0, zh: "谷歌:First paragraph" },
      { id: 1, zh: "谷歌:Second paragraph" },
    ]);

    const msWeb = await translateWebpageBatchWithCloudAPI({
      items: [
        { id: 0, text: "Alpha" },
        { id: 1, text: "Beta" },
      ],
      config: msCfg,
    });
    assert.deepEqual(msWeb.items, [
      { id: 0, zh: "微软:Alpha" },
      { id: 1, zh: "微软:Beta" },
    ]);
    assert.ok(requests.some((r) => r.url.includes("translate.googleapis.com")));
    assert.ok(requests.some((r) => r.url.includes("edge.microsoft.com/translate/translatetext")));
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("security & resilience fixes: URL-key binding, MLX >10s auto-split, cache coverage pruning, MediaObserver TTL, RuleSync clear", async () => {
  const { filterAndSortProviderModels, listProviderModels } = await import("../src/background/services/backend-client.ts");
  const { sanitizeCacheEntry } = await import("../src/background/services/cache-service.ts");
  const { MediaObserver } = await import("../src/background/services/media-observer.ts");
  const { RuleSyncService } = await import("../src/background/services/rule-sync-service.ts");
  const { TabSession } = await import("../src/background/tab-session.ts");
  const { toRuntimeCloudConfig } = await import("../src/shared/config-store.ts");

  // P2-9: OpenAI model filter never falls back to returning whisper/tts
  assert.deepEqual(filterAndSortProviderModels(["whisper-1", "tts-1", "dall-e-3"], true), []);

  // P1-7: Truncated polished/asr arrays prune earlier covered/done intervals so early subtitles remain re-translatable
  const manyCues = Array.from({ length: 2505 }, (_, i) => ({
    startSec: i * 2,
    endSec: i * 2 + 1.8,
    text: `Line ${i}`,
    translation: `第${i}行`,
  }));
  const sanitized = sanitizeCacheEntry({
    videoId: "long-pod",
    source: "mse",
    polished: manyCues,
    asr: manyCues.map(({ startSec, endSec, text }) => ({ startSec, endSec, text })),
    covered: [[0, 20], [5000, 5020]],
    done: [[0, 20], [5000, 5020]],
  });
  assert.ok(sanitized);
  assert.equal(sanitized.polished.length, 2500);
  assert.equal(sanitized.polished[0].startSec, 10);
  assert.equal(sanitized.covered[0][0], 10); // [0, 20] clamped to [10, 20]!
  assert.equal(sanitized.done[0][0], 10);

  // P1-9: MediaObserver expires stale candidates in getCandidate()
  const mo = new MediaObserver();
  const realNow = Date.now;
  try {
    let fakeNow = 1_000_000;
    Date.now = () => fakeNow;
    mo.observe(7, "https://cdn.example.com/audio.mp3", [{ name: "content-type", value: "audio/mpeg" }]);
    assert.ok(mo.getCandidate(7)?.mediaUrl);
    fakeNow += 11 * 60 * 1000;
    assert.equal(mo.getCandidate(7), null);
  } finally {
    Date.now = realNow;
  }

  // P1-1 & P1-2 & P2-14: URL-key binding in listProviderModels, MLX 20s PCM auto-split, and RuleSync empty-URL clear
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;
  const mlxChunkBytes = [];
  let leakedAuthToNewHost = false;
  globalThis.chrome = {
    storage: {
      local: {
        get: async () => ({
          backendToken: "test",
          configStore: {
            configVersion: 2,
            providers: { openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-6.1-terra", apiKey: "sk-original-secret" } },
          },
        }),
        set: async () => {},
        remove: async () => {},
      },
      session: { set: async () => {}, remove: async () => {} },
    },
    runtime: { sendMessage: () => Promise.resolve() },
    tabs: { sendMessage: () => Promise.resolve() },
  };
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("evil-proxy.example")) {
      leakedAuthToNewHost = Boolean(init?.headers?.Authorization);
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }
    if (u.includes("/transcribe-pcm")) {
      const byteLen = init?.body?.byteLength ?? 0;
      assert.equal(init.headers.Authorization, "Bearer test");
      assert.equal(init.redirect, "error");
      mlxChunkBytes.push(byteLen);
      if (byteLen > 320000) return new Response("too large", { status: 413 });
      return new Response(JSON.stringify({ text: "mlx ok", language: "en" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error("unexpected url: " + u);
  };
  try {
    await assert.rejects(
      () => listProviderModels("openai", { baseUrl: "https://evil-proxy.example/v1" }),
      /服务地址已更改/
    );
    assert.equal(leakedAuthToNewHost, false);

    // P2-14: Clearing subscription URL stops returning stale remote rules
    const rs = new RuleSyncService();
    assert.equal(await rs.maybeRefreshInBackground(""), null);

    // P1-2: 20s PCM (640,000 bytes) in local MLX mode splits into two <=320,000-byte slices instead of hitting HTTP 413
    const session = new TabSession(9, {
      offscreen: {},
      traces: { record: async () => ({}) },
      telemetry: { record: async () => {} },
    });
    const localCfg = toRuntimeCloudConfig({ runMode: "local" });
    const sender = {tab: {id: 9}, frameId: 0, documentId: "doc"};
    const videoId = "mlx-20s";
    await session.restore({source:"mse", tabId: 9, frameId: 0, documentId: "doc", videoId}, localCfg);
    const pcm20s = new Int16Array(320000).fill(850); // 20s @ 16kHz = 640,000 bytes
    const b64 = Buffer.from(pcm20s.buffer).toString("base64");
    const res = await session.handleTranscribeChunk(sender, false, {videoId, pcm: b64});
    assert.equal(res.ok, true);
    assert.deepEqual(mlxChunkBytes, [320000, 320000]);
    assert.equal(res.cues.length, 2);
    assert.equal(res.cues[0].startSec, 0);
    assert.equal(res.cues[1].startSec, 10);
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
  }
});

test("AI segmentation splits 20s fast talking-head chunks using gpt-6-luna + PCM pause valleys and falls back cleanly when keyless", async () => {
  const {
    extractSpeechPauses,
    splitLongCueWithPauses,
  } = await import("../src/shared/subtitle-pipeline.ts");
  const { segmentOnlyWithCloudAPI } = await import("../src/engine/translator.ts");
  const { toRuntimeCloudConfig } = await import("../src/shared/config-store.ts");

  // 1. PCM pause extraction locates a 300ms silence valley around t=2.0s in 4s speech
  const pcm = new Int16Array(16000 * 4);
  for (let i = 0; i < pcm.length; i++) {
    const t = i / 16000;
    const quiet = t >= 1.85 && t <= 2.15;
    pcm[i] = quiet ? 40 : Math.round(Math.sin(i * 0.15) * 6000);
  }
  const pauses = extractSpeechPauses(pcm, 10.0, 16000);
  assert.ok(pauses.some((p) => Math.abs(p - 12.0) < 0.2), `expected pause near 12.0s, got ${JSON.stringify(pauses)}`);

  // 2. Local smart splitter breaks a long 20s Chinese talking-head blob into short single-line cues snapped to pauses
  const longZh =
    "大家好今天咱们聊聊为什么很多快节奏口播视频字幕会特别长，其实核心原因是模型一次吃进去了二十秒的音频但是没有做句级时间戳，所以我们必须在客户端结合音频换气点再切短。";
  const split = splitLongCueWithPauses({ startSec: 0, endSec: 20, text: longZh, alreadyChinese: true }, [6.2, 13.4]);
  assert.ok(split.length >= 4, `expected >=4 cues, got ${split.length}`);
  for (const c of split) {
    assert.ok(c.text.length <= 24, `expected <=24 chars, got ${c.text.length}: ${c.text}`);
    assert.ok(c.endSec > c.startSec);
  }

  // 3. Keyless fallback skips LLM cleanly and still returns crisp short cues
  const keylessCfg = toRuntimeCloudConfig({ translationPreset: "google" });
  const localRes = await segmentOnlyWithCloudAPI({
    spans: [{ startSec: 0, endSec: 20, text: longZh }],
    config: keylessCfg,
    pauses: [6.2, 13.4],
    alreadyChinese: true,
  });
  assert.equal(localRes.usedAi, false);
  assert.ok(localRes.cues.length >= 4);
  assert.equal(localRes.cues[0].alreadyChinese, true);

  // 4. With OpenAI key, segmentOnlyWithCloudAPI invokes fast non-thinking gpt-6-luna and snaps to PCM pauses
  const prevFetch = globalThis.fetch;
  let seenReq = null;
  const fourPartZh =
    "大家好今天咱们聊聊口播字幕为什么快节奏视频字幕会特别长因为一次识别了整整二十秒音频加上AI断句和气口对齐就清爽了";
  globalThis.fetch = async (_url, init) => {
    seenReq = JSON.parse(String(init?.body || "{}"));
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                cues: [
                  "大家好，今天咱们聊聊口播字幕。",
                  "为什么快节奏视频字幕会特别长？",
                  "因为一次识别了整整二十秒音频。",
                  "加上AI断句和气口对齐就清爽了。",
                ],
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };
  try {
    const oaCfg = toRuntimeCloudConfig({
      reasoningEffort: "medium",
      providers: { openai: { model: "gpt-6.1-terra", apiKey: "sk-seg-test" } },
    });
    const aiRes = await segmentOnlyWithCloudAPI({
      spans: [{ startSec: 0, endSec: 20, text: fourPartZh }],
      config: oaCfg,
      pauses: [4.8, 10.1, 15.0],
      alreadyChinese: true,
    });
    assert.equal(aiRes.usedAi, true);
    assert.equal(seenReq.model, "gpt-6-luna");
    assert.equal(seenReq.reasoning_effort, "none");
    assert.equal(aiRes.cues.length, 4);
    assert.ok(Math.abs(aiRes.cues[1].startSec - 4.8) <= 0.1, `expected snapped pause 4.8s, got ${aiRes.cues[1].startSec}`);
    assert.equal(aiRes.cues[0].alreadyChinese, true);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("production background bundle strips all dev-reload and dev-log hooks", async () => {
  const { readFileSync } = await import("node:fs");
  const bg = readFileSync(new URL("../dist/background.js", import.meta.url), "utf8");
  assert.equal(bg.includes(".dev-reload"), false);
  assert.equal(bg.includes("127.0.0.1:18765"), false);
  assert.equal(bg.includes("/dev-log"), false);
});

test("ConfigRepository serializes partial patches, enforces endpoint-key safety, and syncs through injected storage adapter", async () => {
  const { ConfigRepository, createMemoryConfigStorage } = await import("../src/shared/config-store.ts");
  const mem = createMemoryConfigStorage({
    backendToken: "tok-init",
    configStore: {
      configVersion: 2,
      translationPreset: "openai",
      glossaryPrompt: "GPU=显卡",
      providers: {
        openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-6.1-terra", apiKey: "sk-secret-1" },
      },
    },
  });
  let localSyncs = 0;
  let tabUpdates = [];
  const repo = new ConfigRepository(mem, {
    syncLocal: async () => {
      localSyncs++;
      return { ok: true };
    },
    updateTab: async (id) => {
      tabUpdates.push(id);
      return { ok: true };
    },
  });

  const changes = [];
  const unsub = repo.subscribe((c) => changes.push(c));

  // Concurrent partial patches serialize without clobbering each other
  await Promise.all([
    repo.patch({ glossaryPrompt: "GPU=显卡, LLM=大模型" }),
    repo.patch({ translationPreset: "google" }, { tabId: 42 }),
  ]);
  const loaded = await repo.load();
  assert.equal(loaded.glossaryPrompt, "GPU=显卡, LLM=大模型");
  assert.equal(loaded.translationPreset, "google");
  assert.deepEqual(tabUpdates, [42]);
  assert.equal(mem.data.userConfig.translationPreset, "google");

  // Endpoint-key safety rejects changing baseUrl while keeping old apiKey
  await assert.rejects(
    () =>
      repo.patch(
        (latest) => ({
          ...latest,
          providers: {
            ...latest.providers,
            openai: { ...latest.providers.openai, baseUrl: "https://evil.example/v1" },
          },
        }),
        { checkEndpointKeySafety: true }
      ),
    /服务地址已更改/
  );

  // Token & cached models go through repository seam
  assert.equal(await repo.getBackendToken(), "tok-init");
  await repo.saveCachedModels("openai", "https://api.openai.com/v1", ["gpt-6.1-terra", "gpt-6-luna"], false);
  const models = await repo.getCachedModels();
  assert.deepEqual(models.openai, ["gpt-6.1-terra", "gpt-6-luna"]);

  // Reset clears store + token
  await repo.reset();
  assert.equal(await repo.getBackendToken(), "");
  assert.equal((await repo.load()).providers.openai.apiKey, "");
  assert.deepEqual(changes.map(c => [c.configStore?.translationPreset, c.configStore?.glossaryPrompt, c.backendToken,
    c.cachedModelsByPreset?.openai]), [
    ["openai", "GPU=显卡, LLM=大模型", undefined, undefined],
    ["google", "GPU=显卡, LLM=大模型", undefined, undefined],
    [undefined, undefined, undefined, ["gpt-6.1-terra", "gpt-6-luna"]],
    ["openai", "", "", undefined],
  ]);
  assert.equal(localSyncs, 0);
  unsub();
  await repo.patch({glossaryPrompt:"after unsubscribe"});
  assert.equal(changes.length, 4);
});

test("TranslationEngine hides provider dispatch, fast-model fallback, and input validation behind injected HTTP transport", async () => {
  const { CachedTranslationHistory, TranslationEngine } = await import("../src/engine/index.ts");
  const { toRuntimeCloudConfig } = await import("../src/shared/config-store.ts");

  const calls = [];
  const mockHttp = async (url, init) => {
    const u = String(url);
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ u, body });
    if (u.includes("translate.googleapis.com")) {
      return new Response(JSON.stringify([["你好世界", "en"]]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    const req = JSON.parse(body);
    if (req.model === "gpt-6-luna") {
      return new Response(JSON.stringify({ error: { message: "fast model overloaded" } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }
    if (req.response_format?.type === "json_object") {
      return new Response(
        JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items: [{ id: 0, t: "网页段落" }] }) } }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ items: [{ id: 1, zh: "回退译文" }] }) } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  const engine = new TranslationEngine(mockHttp);
  const oaCfg = toRuntimeCloudConfig({
    translationPreset: "openai",
    reasoningEffort: "medium",
    providers: { openai: { model: "gpt-6.1-terra", apiKey: "sk-engine-test" } },
  });

  // 1. Subtitle batch auto-falls back from fast gpt-6-luna to primary model (reasoning_effort=none) without global fetch patch
  const fallbacks = [];
  const batchRes = await engine.translateSubtitleBatch({
    targets: [{ id: 1, text: "Hello world" }],
    config: oaCfg,
    history: new CachedTranslationHistory(),
    fast: true,
    onFastFallback: (info) => fallbacks.push(info),
  });
  assert.equal(fallbacks.length, 1);
  assert.equal(fallbacks[0].fastModel, "gpt-6-luna");
  assert.equal(batchRes.items[0].zh, "回退译文");
  assert.deepEqual(batchRes.attempt, {requestedModel: "gpt-6-luna", effectiveModel: "gpt-6.1-terra",
    modelFallback: true, attemptCount: 2});
  assert.deepEqual(calls.map(c => JSON.parse(c.body)).map(r => [r.model, r.reasoning_effort]),
    [["gpt-6-luna", "none"], ["gpt-6.1-terra", "none"]]);

  // 2. Webpage batch works through same mock HTTP adapter
  const webRes = await engine.translateWebpageBatch({
    items: [{ id: 0, text: "Web paragraph" }],
    config: oaCfg,
  });
  assert.equal(webRes.items[0].zh, "网页段落");

  // 3. Built-in Google MT uses the same injected HTTP transport
  const googleCfg = toRuntimeCloudConfig({ translationPreset: "google" });
  const mtRes = await engine.translateUtterance({ text: "Hello world", config: googleCfg });
  assert.equal(mtRes.translation, "你好世界");

  // 4. Input validation rejects oversized/invalid batches cleanly
  await assert.rejects(() => engine.translateWebpageBatch({ items: [], config: oaCfg }), /无效翻译批次/);
  assert.equal(calls.length, 4);
});

test("createBackgroundCoordinator enforces declarative ownership & webpage grants directly without vm bundle execution", async () => {
  const prevChrome = globalThis.chrome;
  const localData = {
    configStore: {
      configVersion: 2,
      translationPreset: "google",
      providers: { openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-6.1-terra", apiKey: "" } },
    },
  };
  const sessionData = {};
  globalThis.chrome = {
    runtime: {
      getURL: (p) => `chrome-extension://coord-test/${p}`,
      sendMessage: async () => ({ ok: true }),
      getContexts: async () => [],
    },
    storage: {
      local: {
        get: async (keys) => {
          if (keys == null) return structuredClone(localData);
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const k of list) if (k in localData) out[k] = structuredClone(localData[k]);
          return out;
        },
        set: async (patch) => Object.assign(localData, structuredClone(patch)),
        remove: async () => {},
      },
      session: {
        get: async (keys) => {
          if (keys == null) return structuredClone(sessionData);
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const k of list) if (k in sessionData) out[k] = structuredClone(sessionData[k]);
          return out;
        },
        set: async (patch) => Object.assign(sessionData, structuredClone(patch)),
        remove: async (keys) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) delete sessionData[k];
        },
      },
    },
    tabs: {
      query: async () => [{ id: 10 }],
      get: async () => ({ id: 10, incognito: false, url: "https://blog.example.test/post" }),
      sendMessage: async () => ({ ok: true }),
    },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
  };
  try {
    const { TranslationEngine } = await import("../src/engine/index.ts");
    const { createBackgroundCoordinator } = await import("../src/background/coordinator.ts");
    const mockHttp = async () =>
      new Response(JSON.stringify([["双语测试", "en"]]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const coordinator = createBackgroundCoordinator({
      translationEngine: new TranslationEngine(mockHttp),
      attachWebRequest: false,
    });
    const dispatch = (msg, sender) =>
      new Promise((resolve) => {
        coordinator.handleMessage(msg, sender, resolve);
      });

    const contentSender = { url: "https://blog.example.test/post", tab: { id: 10 }, frameId: 0, documentId: "doc-10" };
    const popupSender = { url: "chrome-extension://coord-test/popup.html" };

    // 1. Content script without session or webpage grant is blocked from owner-only DEBUG_LOG / SAVE_PREFS
    assert.equal(await dispatch({ type: "SAVE_PREFS", prefs: { zhSize: 20 } }, contentSender), undefined);
    assert.equal(await dispatch({ type: "DEBUG_LOG", scope: "web", level: "info", msg: "unauth" }, contentSender), undefined);

    // 2. Granting webpage translation enables both TRANSLATE_PAGE_BATCH and scoped web DEBUG_LOG
    const rules = await dispatch(
      { type: "GET_PAGE_TRANSLATION_RULES", url: "https://blog.example.test/post", userInitiated: true },
      contentSender
    );
    assert.equal(rules.ok, true);
    assert.equal(rules.hasCreds, true);

    const logRes = await dispatch({ type: "DEBUG_LOG", scope: "web", level: "info", msg: "authorized-web" }, contentSender);
    assert.equal(logRes.ok, true);

    const batchRes = await dispatch({ type: "TRANSLATE_PAGE_BATCH", items: [{ id: 0, text: "Hello" }] }, contentSender);
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.items[0].zh, "双语测试");

    // 3. Popup can read the tab's logs; cross-origin navigation revokes the webpage grant
    const logs = await dispatch({ type: "GET_DEBUG_LOGS", tabId: 10 }, popupSender);
    assert.ok(logs.logs.some((l) => l.msg === "authorized-web"));
    coordinator.handleTabUpdated(10, { status: "loading", url: "https://other-origin.test/" });
    const denied = await dispatch({ type: "TRANSLATE_PAGE_BATCH", items: [{ id: 0, text: "After nav" }] }, contentSender);
    assert.equal(denied.ok, false);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test("SiteAdapter runtime policies encapsulate site differences without identity leaks in content/", async () => {
  const yt = resolveSiteAdapter("www.youtube.com");
  const x = resolveSiteAdapter("x.com");
  const generic = resolveSiteAdapter("www.bilibili.com");

  assert.ok(yt instanceof YouTubeAdapter);
  assert.ok(x instanceof XAdapter);
  assert.ok(generic instanceof GenericAdapter);

  // Bridge policies
  assert.equal(yt.bridge.earlyHook("www.youtube.com"), true);
  assert.equal(x.bridge.earlyHook("x.com"), true);
  assert.equal(generic.bridge.earlyHook("www.bilibili.com"), true);
  assert.equal(generic.bridge.earlyHook("news.ycombinator.com"), false);
  assert.equal(yt.bridge.usesYouTubeApi, true);
  assert.equal(x.bridge.usesYouTubeApi, false);
  assert.equal(x.bridge.strictTrackOwnership, true);
  assert.equal(generic.bridge.allowSingleActiveFallback, true);
  assert.equal(generic.bridge.allowDirectAndHlsProbe, true);

  // Timeline policies
  let scans = 0;
  const count = () => ++scans;
  assert.equal(yt.timeline.isCacheable(count), true);
  assert.equal(x.timeline.isCacheable(count), false);
  assert.equal(scans, 0);
  assert.equal(generic.timeline.isCacheable(count), true);
  assert.equal(generic.timeline.isCacheable(count), false);
  assert.equal(scans, 2);
  const liveVideo = { duration: Infinity };
  const vodVideo = { duration: 120 };
  assert.equal(yt.timeline.allowAutoDvrRewind(vodVideo), true);
  assert.equal(x.timeline.allowAutoDvrRewind(liveVideo), true);
  assert.equal(x.timeline.allowAutoDvrRewind(vodVideo), false);

  // Overlay policies
  assert.equal(yt.overlay.liveCaptionExpiryMs, 0);
  assert.equal(yt.overlay.usesIsolatedSurface, false);
  assert.ok(x.overlay.liveCaptionExpiryMs > 0);
  assert.equal(x.overlay.usesIsolatedSurface, true);

  // Ensure zero site-identity leaks remain in content/{index.tsx,timeline.ts,yt-bridge.ts}
  const fs = await import("node:fs");
  const path = await import("node:path");
  const leakPattern = /adapter\.(isYouTube|isX)\b|adapter\.id\s*===|instanceof\s+(YouTube|X|Generic)Adapter\b/;
  for (const rel of ["../src/content/index.tsx", "../src/content/timeline.ts", "../src/content/yt-bridge.ts"]) {
    const filePath = path.resolve(path.dirname(new URL(import.meta.url).pathname), rel);
    const src = fs.readFileSync(filePath, "utf8");
    assert.equal(leakPattern.test(src), false, `Found site-identity branch leak in ${rel}`);
  }
});

test("MainWorldBridgeClient and SubtitleSession unify playback modes & Timeline seek-epoch races in pure Node", async () => {
  const { BRIDGE_CHANNEL } = await import("../src/shared/protocol.ts");
  const { MainWorldBridgeClient, createMemoryBridgeTransport } = await import("../src/content/bridge-client.ts");
  const { SubtitleSession } = await import("../src/content/subtitle-session.ts");
  const { clearTimelineMemoryCaches } = await import("../src/content/timeline.ts");

  clearTimelineMemoryCaches();

  // 1. MainWorldBridgeClient typed transport & peekMeta
  const mem = createMemoryBridgeTransport();
  const client = new MainWorldBridgeClient(mem.transport);
  const received = [];
  const off = client.onVideoMessage("vid-A", (m) => received.push(m.type));
  mem.emit({ type: "status", videoId: "vid-B", mse: true });
  mem.emit({ type: "status", videoId: "vid-A", mse: true });
  assert.deepEqual(received, ["status"]);
  off();
  assert.equal(mem.subscriberCount(), 0);

  const metaPromise = client.peekMeta("vid-A", 500);
  assert.equal(mem.sent.at(-1)?.channel, BRIDGE_CHANNEL);
  assert.equal(mem.sent.at(-1)?.type, "peekMeta");
  mem.emit({ type: "meta", videoId: "vid-A", tracks: [{ languageCode: "en", kind: "asr" }] });
  const tracks = await metaPromise;
  assert.deepEqual(tracks, [{ languageCode: "en", kind: "asr" }]);
  assert.equal(mem.subscriberCount(), 0);

  // 2. SubtitleSession unified modes (capture_live -> capture_track -> timeline) without DOM
  let wallMs = 10_000;
  let playbackWallMs = 5_000;
  const mediaListeners = new Map();
  const fakeVideo = {
    currentTime: 2,
    duration: 120,
    paused: false,
    ended: false,
    seeking: false,
    addEventListener(ev, fn) {
      if (!mediaListeners.has(ev)) mediaListeners.set(ev, new Set());
      mediaListeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) {
      mediaListeners.get(ev)?.delete(fn);
    },
    emit(ev) {
      for (const fn of [...(mediaListeners.get(ev) || [])]) fn();
    },
  };
  const fakeAdapter = {
    ...resolveSiteAdapter("www.youtube.com"),
    getVideoId: () => "vid-node-test",
    findVideo: () => fakeVideo,
    findPlayer: () => null,
    getDockablePlayer: () => null,
    isLive: () => false,
    getVideoSource: () => "blob:test",
    isAdShowing: () => false,
    getMediaTitle: () => "Node Test Video",
  };
  const fakeVideoDelay = {
    pausedAt: null,
    video: fakeVideo,
    avOffsetMs: 0,
    clock: (w) => w,
    getPlaybackWallMs: () => playbackWallMs,
    configure() {},
    fail() {},
    restart() {},
    discover() {},
    stop() {},
  };

  let resolveSlowTranslate;
  let ready = true;
  const runtimeCalls = [];
  const fakeSendRuntime = async (msg) => {
    runtimeCalls.push(msg);
    if (msg.type === "PAGE_READY") return { ok: ready };
    if (msg.type === "GET_TRANSLATION_CACHE") return { entry: null };
    if (msg.type === "SAVE_TRANSLATION_CACHE") return { ok: true };
    if (msg.type === "RESEGMENT_TRANSLATE_BATCH") {
      return new Promise((resolve) => {
        resolveSlowTranslate = resolve;
      });
    }
    return { ok: true };
  };

  let serial = 0, scans = 0;
  const intervals = new Map(), timeouts = new Set(), pointers = new Set();
  const timerPorts = {
    scheduleInterval(fn, ms) { intervals.set(serial, ms); return serial++; },
    clearInterval(id) { assert.ok(intervals.delete(id)); },
  };
  function assertReleased() {
    assert.equal(mem.subscriberCount(), 0);
    assert.equal(intervals.size, 0);
    assert.equal(timeouts.size, 0);
    assert.equal(pointers.size, 0);
    for (const listeners of mediaListeners.values()) assert.equal(listeners.size, 0);
    assert.equal(session.active, false);
    assert.equal(session.mode, "idle");
    assert.equal(session.current, null);
    assert.equal(session.timeline, null);
    assert.equal(session.delayMs, 0);
  }
  const session = new SubtitleSession(fakeAdapter, {
    bridge: client,
    sendRuntime: fakeSendRuntime,
    now: () => wallMs,
    ...timerPorts,
    getDocumentTitle: () => "Node Test Video",
    getLocationHref: () => "https://www.youtube.com/watch?v=vid-node-test",
    videoDelay: fakeVideoDelay,
    timelinePorts: {
      ...timerPorts,
      scheduleTimeout(fn, ms) {
        const id = setTimeout(() => { timeouts.delete(id); fn(); }, ms);
        timeouts.add(id);
        return id;
      },
      clearTimeout(id) { clearTimeout(id); timeouts.delete(id); },
      getVideoCount: () => ++scans,
      addPointerListener(handler) {
        pointers.add(handler);
        return () => pointers.delete(handler);
      },
    },
  });

  // 2a. capture_live mode
  assert.equal(session.mode, "idle");
  session.handleOverlayState({
    active: true,
    sessionId: "sess-1",
    source: "capture",
    config: { lookaheadEnabled: false, lookaheadDelaySec: 5, lookaheadAlign: "start" },
  });
  assert.equal(session.mode, "capture_live");
  session.handleSubtitleEvent({ type: "ws_state", connected: true });
  session.handleSubtitleEvent({ type: "final", id: 1, text: "Hello world", translation: "你好世界", timestamp: 10 });
  const liveVm = session.getViewModel({ maxVisible: 2 });
  assert.equal(liveVm.mode, "capture_live");
  assert.equal(liveVm.recentSegments.length, 1);
  assert.equal(liveVm.recentSegments[0].translation, "你好世界");

  // 2b. capture_track mode (>=15s lookahead batch)
  session.configure({ lookaheadEnabled: true, lookaheadDelaySec: 20, lookaheadAlign: "start" }, true);
  session.acceptCaptureBatch({ type: "CAPTURE_BATCH_OPEN", batchId: "b1", delay: 20 });
  assert.equal(session.mode, "capture_track");
  // Live events are ignored while captureTrack owns playback
  assert.equal(session.handleSubtitleEvent({ type: "partial", id: 9, text: "ignored" }), false);
  session.acceptCaptureBatch({
    type: "CAPTURE_BATCH_CUES",
    batchId: "b1",
    cues: [{ startSec: 4, endSec: 8, offset: 0, text: "Batch cue", translation: "批量字幕" }],
  });
  const trackVm = session.getViewModel({ maxVisible: 2 });
  assert.equal(trackVm.mode, "capture_track");
  assert.equal(trackVm.recentSegments[0]?.translation, "批量字幕");

  // 2c. timeline mode + seek-epoch race guard in pure Node
  const publicCfg = {
    subtitleSource: "native",
    sourceLanguage: "en",
    translationEnabled: true,
    translationModel: "gpt-test",
    pretranslateHorizonSec: 45,
    aiSegmentationEnabled: true,
    lookaheadEnabled: false,
    lookaheadDelaySec: 5,
    lookaheadAlign: "start",
    videoDubbingEnabled: false,
    videoDubbingMode: "duck",
  };
  const probePromise = session.probe(publicCfg);
  mem.emit({
    type: "captions",
    videoId: "vid-node-test",
    languageCode: "en",
    cues: [
      { startSec: 0, endSec: 5, text: "First sentence in English." },
      { startSec: 5, endSec: 10, text: "Second sentence in English." },
    ],
  });
  const probeRes = await probePromise;
  assert.equal(probeRes.source, "native");

  // Capture stops after successful probe and before Timeline activation.
  await session.handleOverlayState({active:false});
  assert.equal(mem.subscriberCount(), 1);
  const startOk = await session.handleOverlayState({
    active: true,
    sessionId: "sess-2",
    source: "native",
    videoId: "vid-node-test",
    config: publicCfg,
  });
  assert.equal(startOk, true);
  assert.equal(session.start("native", "vid-node-test"), true);
  assert.deepEqual([...intervals.values()], [75]);
  assert.equal(pointers.size, 1);
  assert.ok(mediaListeners.get("seeking")?.size);
  assert.equal(scans, 0);
  assert.equal(session.mode, "timeline");

  // Wait a microtask for cache hydration (returns null) -> runTranslation starts in-flight batch
  await new Promise((r) => setImmediate(r));
  assert.equal(typeof resolveSlowTranslate, "function");

  // Simulate user seeking to 60s before the slow translation returns
  fakeVideo.currentTime = 60;
  fakeVideo.emit("seeking");

  // Resolve the stale pre-seek translation batch -> must be dropped by seekEpoch guard!
  resolveSlowTranslate({
    ok: true,
    cues: [{ startSec: 0, endSec: 5, text: "First sentence in English.", translation: "过期译文" }],
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(
    session.timeline?.cues.some((c) => c.translation === "过期译文"),
    false,
    "Late translation response from prior seekEpoch must be discarded"
  );

  // Clean shutdown stops timeline & clears bridge subscribers
  session.handleOverlayState({ active: false });
  assert.equal(session.mode, "idle");
  assert.equal(mem.subscriberCount(), 0);
  session.dispose();
  assertReleased();

  const probe = async () => {
    const pending = session.probe(publicCfg);
    mem.emit({type:"captions", videoId:"vid-node-test", cues:[{startSec:0,endSec:5,text:"hello"}]});
    assert.equal((await pending).source, "native");
  };
  await probe();
  fakeAdapter.getVideoId = () => "new-video";
  assert.equal(session.start("native", "vid-node-test"), false);
  assertReleased();
  fakeAdapter.getVideoId = () => "vid-node-test";
  const interrupted = session.probe(publicCfg);
  session.dispose();
  assert.equal((await interrupted).source, null);
  assertReleased();
  const savedTimeout = fakeAdapter.probeTimeoutMs;
  fakeAdapter.probeTimeoutMs = 0;
  assert.equal((await session.probe(publicCfg)).source, null);
  assertReleased();
  fakeAdapter.probeTimeoutMs = savedTimeout;
  fakeAdapter.timeline = resolveSiteAdapter("x.com").timeline;
  await probe();
  const activation = {active:true, source:"native", videoId:"vid-node-test", config:publicCfg};
  ready = false;
  assert.equal(await session.handleOverlayState(activation), false);
  assertReleased();
  ready = true;
  await probe();
  const delayed = session.handleOverlayState(activation);
  session.dispose();
  assert.equal(await delayed, false);
  assertReleased();
  await probe();
  assert.equal(await session.handleOverlayState(activation), true);
  assert.equal(scans, 0);
  session.dispose();
  assertReleased();
  session.handleOverlayState({active:true, sessionId:"new", config:{lookaheadEnabled:true,lookaheadDelaySec:20,lookaheadAlign:"start"}});
  session.acceptCaptureBatch({type:"CAPTURE_BATCH_OPEN", batchId:"after", delay:20});
  assert.equal(session.mode,"capture_track");
  session.dispose();
  assertReleased();
  assert.equal(session.getViewModel({maxVisible:2}).hasTimeline,false);
});

test("Repositories share migration, commit and cache ordering and classify failures by phase", async () => {
  const { ConfigRepository, createMemoryConfigStorage, getModelsForEndpoint, endpointIdentity } = await import(
    "../src/shared/config-store.ts"
  );
  const mem = createMemoryConfigStorage({ userConfig: { translationApiKey: "fixture", translationPreset: "openai" } });
  const a = new ConfigRepository(mem);
  const b = new ConfigRepository(mem, {
    syncLocal: async () => {
      throw Error("offline");
    },
  });
  const official = "https://api.openai.com/v1";
  const changed = "https://api.openai.com/V1";
  const migrated = [];
  a.subscribe((change) => {
    if (change.configStore) migrated.push(change.configStore.glossaryPrompt);
  });
  await Promise.all([
    a.load(),
    b.loadWithMetadata(),
    a.patch({ glossaryPrompt: "retained" }),
    b.patch({ translationPreset: "google" }),
    a.saveCachedModels("openai", official, ["official"], false),
    b.saveCachedModels("openai", changed, ["custom"], false),
    a.saveCachedModels("chatecnu", "https://example.com/test", ["ecnu"], true),
  ]);
  assert.deepEqual(migrated, ["", "retained", "retained"]);
  const { store, cachedModels } = await a.loadWithMetadata();
  assert.equal(store.translationPreset, "google");
  assert.equal(store.providers.openai.apiKey, "fixture");
  assert.equal(mem.data.userConfig.glossaryPrompt, "retained");
  assert.equal(endpointIdentity("HTTPS://API.OPENAI.COM/v1///"), official);
  assert.notEqual(endpointIdentity(changed), official);
  assert.deepEqual(getModelsForEndpoint(cachedModels, "openai", changed), ["custom"]);
  assert.deepEqual(getModelsForEndpoint(cachedModels, "openai", official), ["official"]);
  assert.deepEqual(getModelsForEndpoint(cachedModels, "chatecnu", "https://example.com/test"), ["ecnu"]);
  assert.deepEqual(getModelsForEndpoint({ openai: ["legacy"] }, "openai", official), ["legacy"]);
  assert.deepEqual(getModelsForEndpoint({ openai: ["legacy"] }, "openai", changed), []);
  for (const options of [{}, { checkEndpointKeySafety: true }]) {
    await assert.rejects(
      b.patch((draft) => {
        draft.providers.openai.baseUrl = changed;
        return draft;
      }, options),
      { kind: "validation", message: /服务地址已更改/ }
    );
  }
  store.providers.openai.baseUrl = changed;
  await assert.rejects(a.save(store), { kind: "validation" });
  assert.equal((await b.load()).providers.openai.baseUrl, official);
  const original = mem.set;
  mem.set = async () => {
    throw Error("quota");
  };
  await assert.rejects(b.patch({ glossaryPrompt: "unsaved" }), { kind: "storage" });
  mem.set = original;
  assert.equal((await b.load()).glossaryPrompt, "retained");
  await assert.rejects(b.patch({ runMode: "local", glossaryPrompt: "saved" }, { syncLocal: true }), { kind: "sync" });
  assert.equal((await a.load()).glossaryPrompt, "saved");
});

test("Webpage script detection separates common middle dots, rare Han, half-width kana and Hangul", async () => {
  const { detectWebpageLanguage } = await import("../src/shared/page-policy.ts");
  for (const [sample, expected] of [
    ["中文技术社区・浏览器扩展使用指南", "chinese"],
    ["𠀀𠮷𠀁𠀂・繁體使用說明", "chinese"],
    ["中文社区・ｶﾀｶﾅ", "foreign"],
    ["中文社区・こんにちは", "foreign"],
    ["中文社区・한국어", "foreign"],
    ["中文社区・テスト・한국어", "foreign"],
  ]) {
    assert.equal(detectWebpageLanguage({ blocks: [sample], htmlLang: "zh-CN" }), expected);
    assert.equal(detectWebpageLanguage({ title: sample }), expected);
  }
});

async function backgroundFixture(t, sessionData = {}, store = { translationPreset: "google" }) {
  const old = globalThis.chrome;
  t.after(() => {
    globalThis.chrome = old;
  });
  const { createMemoryConfigStorage } = await import("../src/shared/config-store.ts");
  const local = createMemoryConfigStorage({ configStore: normalizeStore(store) });
  const sent = [],
    offscreen = [];
  const runtime = {
    getURL: (path) => "chrome-extension://fixture/" + path,
    getContexts: async () => [{}],
    async sendMessage(msg) {
      if (msg.target === "offscreen") offscreen.push(msg);
      if (msg.type === "OFFSCREEN_LIST") return { sessions: offscreen.filter((m) => m.type === "OFFSCREEN_START") };
      return { ok: true };
    },
  };
  const session = {
    get: async () => structuredClone(sessionData),
    set: async (obj) => Object.assign(sessionData, structuredClone(obj)),
    remove: async (keys) => {
      for (const key of [keys].flat()) delete sessionData[key];
    },
  };
  const tabs = {
    query: async () => [{ id: 42 }],
    sendMessage: async (tabId, msg, target) => {
      sent.push({ tabId, msg, target });
      return { ok: true };
    },
  };
  globalThis.chrome = {
    runtime,
    storage: { local, session },
    tabs,
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    scripting: {
      executeScript: async () => [
        { frameId: 0, result: false, documentId: "main" },
        { frameId: 5, result: true, documentId: "original" },
      ],
    },
  };
  const { createBackgroundCoordinator } = await import("../src/background/coordinator.ts");
  const popup = { url: runtime.getURL("popup.html") },
    options = { url: runtime.getURL("options.html") };
  const sender = { tab: { id: 42 }, frameId: 5, documentId: "original", url: "https://site.test/post" };
  const boot = () => {
    const coordinator = createBackgroundCoordinator({ attachWebRequest: false });
    const send = (msg, from = popup) => new Promise((resolve) => coordinator.handleMessage(msg, from, resolve));
    return { coordinator, send };
  };
  return { boot, popup, options, sender, local, session, tabs, sent, offscreen };
}

test("Stale Popup, Options and parallel playback RPCs merge leaves through the worker only", async (t) => {
  const { boot, popup, options, sender, local } = await backgroundFixture(t);
  const { send } = boot();
  const { configDelta } = await import("../src/shared/config-store.ts");
  const { store } = await send({ type: "CONFIG_READ" }, popup);
  const updated = structuredClone(store);
  updated.glossaryPrompt = "GPU";
  updated.providers.openai.apiKey = "new-key";
  const stale = structuredClone(store);
  stale.translationPreset = "openai";
  stale.providers.openai.model = "new-model";
  const endpoints = { openai: store.providers.openai.baseUrl };
  const write = { type: "CONFIG_WRITE", delta: configDelta(store, updated), endpoints };
  assert.deepEqual(configDelta(store, stale), {
    translationPreset: "openai",
    providers: { openai: { model: "new-model" } },
  });
  for (const from of [sender, { url: chrome.runtime.getURL("traces.html") }]) {
    assert.equal(await send(write, from), undefined);
    assert.equal(await send({ type: "CONFIG_READ" }, from), undefined);
  }
  const responses = await Promise.all([
    send(write, options),
    send({ type: "CONFIG_WRITE", delta: configDelta(store, stale), endpoints }, popup),
    send({ type: "LOOKAHEAD_CONFIG", config: { lookaheadDelaySec: 33 } }, options),
    send({ type: "LOOKAHEAD_CONFIG", config: { avOffsetMs: 250 } }, popup),
  ]);
  for (const response of responses) assert.equal(response.ok, true);
  const saved = local.data.configStore;
  assert.equal(saved.translationPreset, "openai");
  assert.equal(saved.glossaryPrompt, "GPU");
  assert.equal(saved.providers.openai.apiKey, "new-key");
  assert.equal(saved.providers.openai.model, "new-model");
  assert.equal(saved.lookaheadDelaySec, 33);
  assert.equal(saved.avOffsetMs, 250);
  const delta = { providers: { openai: { baseUrl: "https://api.openai.com/V1" } } };
  const denied = await send({ type: "CONFIG_WRITE", delta, endpoints, checkEndpointKeySafety: false }, options);
  assert.equal(denied.kind, "validation");
  const { listProviderModels, testTranslationPreset } = await import("../src/background/services/backend-client.ts");
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    throw Error("unexpected request");
  });
  const override = { ...delta.providers.openai, apiKey: "new-key" };
  await assert.rejects(listProviderModels("openai", override), /服务地址已更改/);
  await assert.rejects(testTranslationPreset("openai", {}, override), /服务地址已更改/);
  assert.equal(requests, 0);
});

test("Cold restore replays navigation and removal before authorizing either document", async (t) => {
  const key = "pansub:webgrants";
  const saved = { [key]: [42, 43, 44].map((id) => ({ key: id + ":5:original", origin: "https://site.test" })) };
  const { boot, session, sender } = await backgroundFixture(t, saved);
  const gate = Promise.withResolvers();
  session.get = () => gate.promise;
  const { coordinator, send } = boot();
  const pending = send({ type: "GET_PAGE_TRANSLATION_RULES", url: sender.url, userInitiated: true }, sender);
  coordinator.handleTabUpdated(42, { status: "loading", url: "https://other.test/" });
  coordinator.handleTabRemoved(43);
  gate.resolve(structuredClone(saved));
  assert.equal((await pending).ok, false);
  const log = { type: "DEBUG_LOG", scope: "web", msg: "probe" };
  for (const from of [sender, { ...sender, documentId: "new" }, { ...sender, tab: { id: 43 } }]) {
    assert.equal(await send(log, from), undefined);
  }
  assert.equal((await send(log, { ...sender, tab: { id: 44 } })).ok, true);
  assert.deepEqual(
    saved[key].map((g) => g.key),
    ["44:5:original"]
  );
});

test("Rules generation, origin fallback, stop and navigation cancel pending authorization and in-flight HTTP", async (t) => {
  const { sender } = await backgroundFixture(t);
  const { WebpageTranslationController } = await import("../src/background/webpage-translation.ts");
  const { TranslationEngine } = await import("../src/engine/index.ts");
  let started = Promise.withResolvers();
  const rules = Promise.withResolvers(),
    reached = Promise.withResolvers();
  const engine = new TranslationEngine(async (_url, { signal }) => {
    started.resolve(signal);
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const controller = new WebpageTranslationController({
    ruleSync: {
      maybeRefreshInBackground: () => {
        reached.resolve();
        return rules.promise;
      },
    },
    traces: { record: async () => {} },
    translationEngine: engine,
    log() {},
  });
  controller.restore([]);
  const get = (from) => controller.getRules({ url: from.url, userInitiated: true }, from, 42);
  const pending = get(sender);
  await reached.promise;
  controller.stop(sender, 42);
  rules.resolve(null);
  await assert.rejects(pending);
  assert.equal(controller.hasGrant(sender), false);
  const legacy = { ...sender, documentId: undefined };
  await get(legacy);
  assert.equal(controller.hasGrant(legacy), true);
  assert.equal(controller.hasGrant({ ...legacy, url: "https://other.test/" }), false);
  await get(sender);
  assert.equal(controller.hasGrant({ ...sender, documentId: "new" }), false);
  const batch = controller.translateBatch({ items: [{ id: 0, text: "demo" }] }, sender, 42);
  const signal = await started.promise;
  controller.stop(sender, 42);
  assert.equal(signal.aborted, true);
  await assert.rejects(batch, { name: "AbortError" });
  started = Promise.withResolvers();
  const second = controller.translateBatch({ items: [{ id: 0, text: "demo" }] }, legacy, 42);
  const secondSignal = await started.promise;
  controller.revokeTab(42);
  assert.equal(secondSignal.aborted, true);
  await assert.rejects(second, { name: "AbortError" });
  assert.equal(controller.hasGrant(legacy), false);
});

test("Capture pins iframe handshake, restart, controls and events to one document and stops on reload", async (t) => {
  const saved = {};
  const { boot, sender, sent, tabs, offscreen } = await backgroundFixture(t, saved);
  const first = boot();
  const result = await first.send({ type: "START_CAPTURE", tabId: 42, streamId: "stream" });
  assert.equal(result.ok, true);
  const route = saved["pansub:session:42"];
  assert.equal(route.documentId, "original");
  assert.equal(route.frameId, 5);
  assert.ok(sent.some(({ msg }) => msg.type === "PING_OVERLAY"));
  assert.ok(sent.some(({ msg }) => msg.type === "OVERLAY_STATE" && msg.active));
  const { send, coordinator } = boot();
  const prefs = { type: "SAVE_PREFS", prefs: { zhSize: 22 } };
  assert.equal((await send(prefs, sender)).ok, true);
  for (const from of [
    { ...sender, documentId: "replacement" },
    { ...sender, documentId: undefined },
    { ...sender, frameId: 0 },
  ]) {
    for (const msg of [
      prefs,
      { type: "MEDIA_SYNC", action: "pause" },
      { type: "GET_DEBUG_LOGS" },
      { type: "STOP_CAPTURE" },
    ]) {
      assert.equal(await send(msg, from), undefined);
    }
  }
  await send(
    { type: "STREAM_EVENT", tabId: 42, sessionId: route.sessionId, event: { type: "final", id: 1, text: "Hi" } },
    { url: chrome.runtime.getURL("offscreen.html") }
  );
  assert.ok(sent.some(({ msg }) => msg.type === "SUBTITLE_EVENT"));
  for (const { target } of sent) assert.deepEqual(target, { frameId: 5, documentId: "original" });
  tabs.sendMessage = async (_tab, _msg, target) => {
    if (target.documentId === "original") throw Error("old document gone");
    return { ok: true };
  };
  coordinator.handleTabUpdated(42, { status: "loading" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await send({ type: "GET_STATE" })).state.capturing, false);
  assert.equal(offscreen.filter((m) => m.type === "OFFSCREEN_STOP").length, 1);
  assert.equal(saved["pansub:session:42"], undefined);
});

test("Worker rejects a stored model and history after an endpoint path change", async (t) => {
  const route = {
    source: "native",
    tabId: 42,
    documentId: "old",
    videoId: "vid",
    settings: {
      translationPreset: "openai",
      translationBaseUrl: "https://api.openai.com/V1",
      translationModel: "old-model",
    },
    history: [{ userContent: "old", assistantContent: "history" }],
  };
  const saved = { "pansub:session:42": route };
  const { boot } = await backgroundFixture(t, saved);
  const { send } = boot();
  assert.equal((await send({ type: "GET_STATE" })).state.capturing, false);
  assert.equal(saved["pansub:session:42"], undefined);
});

test("Invalid batch rows produce one safe error trace each, without a second read of untrusted input", async (t) => {
  const { sender } = await backgroundFixture(t);
  const { TabSession } = await import("../src/background/tab-session.ts");
  const traces = [];
  const tab = new TabSession(42, { traces: { record: async (row) => traces.push(row) } });
  await tab.restore(
    { tabId: 42, frameId: 5, documentId: "original", source: "native", videoId: "v" },
    toRuntimeCloudConfig({})
  );
  await assert.rejects(tab.handleTranslateBatch(sender, { videoId: "v", targets: [null] }), /无效翻译条目/);
  await assert.rejects(
    tab.handleResegmentTranslateBatch(sender, false, { videoId: "v", spans: [null] }),
    /无效字幕片段/
  );
  assert.deepEqual(
    traces.map((r) => [
      r.status,
      r.kind,
      r.meta.errorKind,
      r.meta.attemptCount,
      r.meta.targetCount ?? r.meta.spanCount,
      r.input,
    ]),
    [
      ["error", "batch_translate", "validation", 0, 1, undefined],
      ["error", "resegment_batch", "validation", 0, 1, undefined],
    ]
  );
});

test("Webpage missing-item retry propagates AbortError and an aborted signal even when transport resolves", async () => {
  const { TranslationEngine } = await import("../src/engine/index.ts");
  for (const abortController of [false, true]) {
    const controller = new AbortController();
    const requests = [];
    const engine = new TranslationEngine(async (_url, init) => {
      const items = JSON.parse(JSON.parse(init.body).messages.at(-1).content).items;
      requests.push(items.map((r) => r.id));
      if (requests.length === 2) {
        if (!abortController) throw new DOMException("cancelled", "AbortError");
        controller.abort();
      }
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ items: [{ id: 0, t: "第一项" }] }) } }],
      });
    });
    await assert.rejects(
      engine.translateWebpageBatch({
        items: [
          { id: 0, text: "first" },
          { id: 1, text: "second" },
        ],
        signal: controller.signal,
        config: toRuntimeCloudConfig({ openaiAsrApiKey: "fixture" }),
      }),
      { name: "AbortError" }
    );
    assert.deepEqual(requests, [[0, 1], [1]]);
  }
});

test("Model fallback trace includes first failure latency, preserves per-path timeout budgets and never retries cancellation", async (t) => {
  const { sender, local } = await backgroundFixture(t);
  const { TabSession } = await import("../src/background/tab-session.ts");
  const { TraceService } = await import("../src/background/services/trace-service.ts");
  const { TranslationEngine, CachedTranslationHistory } = await import("../src/engine/index.ts");
  const config = toRuntimeCloudConfig({
    openaiAsrApiKey: "fixture",
    fastTranslationModel: "gpt-6-luna",
    translationModel: "gpt-6.1-terra",
    reasoningEffort: "medium",
  });
  const timeouts = [],
    requests = [];
  const realTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms) => {
    timeouts.push(ms);
    return realTimeout(ms);
  });
  const engine = new TranslationEngine(async (_url, init) => {
    const { model, reasoning_effort } = JSON.parse(init.body);
    requests.push([model, reasoning_effort]);
    if (requests.length === 1) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      throw new DOMException("timeout", "TimeoutError");
    }
    if (requests.length === 2)
      return Response.json({ choices: [{ message: { content: '{"items":[{"id":1,"zh":"你好"}]}' } }] });
    throw new DOMException("cancelled", "AbortError");
  });
  const tab = new TabSession(42, {
    traces: new TraceService(),
    telemetry: { record: async () => {} },
    translationEngine: engine,
  });
  await tab.restore({ source: "native", tabId: 42, frameId: 5, documentId: "original", videoId: "v" }, config);
  await tab.handleTranslateBatch(sender, { videoId: "v", targets: [{ id: 1, text: "Hello" }], fast: true });
  await new Promise((resolve) => setImmediate(resolve));
  const row = local.data.llmTraces.at(-1);
  assert.equal(row.status, "fallback");
  assert.equal(row.meta.requestedModel, "gpt-6-luna");
  assert.equal(row.meta.effectiveModel, "gpt-6.1-terra");
  assert.equal(row.meta.modelFallback, true);
  assert.equal(row.meta.parseFallback, false);
  assert.equal(row.meta.attemptCount, 2);
  assert.ok(row.durationMs >= 25);
  const args = {
    config,
    history: new CachedTranslationHistory(),
    spans: [{ startSec: 0, endSec: 2, text: "hello" }],
    fast: true,
  };
  await assert.rejects(engine.resegmentSubtitleBatch(args), { name: "AbortError" });
  assert.deepEqual(requests, [
    ["gpt-6-luna", "none"],
    ["gpt-6.1-terra", "none"],
    ["gpt-6-luna", "none"],
  ]);
  assert.deepEqual(timeouts, [28000, 28000, 12000]);
  const failed = new TranslationEngine(async () => {
    throw Error("network");
  });
  await assert.rejects(failed.resegmentSubtitleBatch(args), /network/);
  assert.deepEqual(timeouts.slice(-2), [12000, 20000]);
});

test("Both bridge directions reject malformed wire payloads before dispatch", async () => {
  const { isBridgeToMainMessage, isBridgeFromMainMessage } = await import("../src/shared/protocol.ts");
  const { createMemoryBridgeTransport, MainWorldBridgeClient } = await import("../src/content/bridge-client.ts");
  const mem = createMemoryBridgeTransport(),
    received = [];
  const off = new MainWorldBridgeClient(mem.transport).onMessage((m) => received.push(m.type));
  const segment = { id: 1, startSec: 0, endSec: 2, data: new Uint8Array([2]) };
  const valid = { type: "media", videoId: "v", init: null, segments: [segment] };
  for (const msg of [
    valid,
    { type: "navigation", videoId: "v" },
    { type: "captionMiss", videoId: "v", languageCode: "ja", kind: "asr" },
  ]) {
    assert.equal(isBridgeFromMainMessage(msg), true);
    mem.emit(msg);
  }
  for (const msg of [
    null,
    { type: "unknown", videoId: "v" },
    { ...valid, init: {} },
    { ...valid, segments: [null] },
    { ...valid, segments: [{ ...segment, startSec: NaN }] },
    { ...valid, segments: [{ ...segment, endSec: undefined }] },
    { type: "status", videoId: "v", tracks: [null] },
    { type: "captions", videoId: "v", cues: [null] },
  ]) {
    assert.equal(isBridgeFromMainMessage(msg), false);
    mem.emit(msg);
  }
  assert.deepEqual(received, ["media", "navigation", "captionMiss"]);
  off();
  assert.equal(isBridgeToMainMessage({ type: "pull", seen: [1, 2] }), true);
  for (const msg of [
    { type: "probe", language: [] },
    { type: "pull", seen: [null] },
    { type: "finishProbe", source: "other" },
  ])
    assert.equal(isBridgeToMainMessage(msg), false);
});

test("PiP close invalidates a pending requestWindow and closes the late window without installing a timer", async (t) => {
  const { build } = await import("esbuild");
  const { fileURLToPath } = await import("node:url");
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("../src/content/ui/PipOverlay.tsx", import.meta.url))],
    bundle: true,
    write: false,
    format: "esm",
    jsx: "automatic",
    jsxImportSource: "preact",
  });
  const { PipSubtitleWindow } = await import(
    "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
  );
  const old = globalThis.window;
  t.after(() => {
    if (old === undefined) delete globalThis.window;
    else globalThis.window = old;
  });
  const gate = Promise.withResolvers();
  globalThis.window = { documentPictureInPicture: { requestWindow: () => gate.promise } };
  const pip = new PipSubtitleWindow();
  let closed = 0,
    timers = 0;
  const pending = pip.open({});
  pip.close();
  gate.resolve({
    close() {
      closed++;
    },
    setInterval() {
      timers++;
    },
  });
  assert.equal(await pending, false);
  assert.equal(pip.isOpen, false);
  assert.equal(closed, 1);
  assert.equal(timers, 0);
});

test("splitMedia discards raw mid-cluster WebM and mid-fragment MP4 continuation bytes instead of emitting corrupt spans", () => {
  const midWebm = new Uint8Array(16384).fill(0x55);
  const webmRes = splitMedia(midWebm, true);
  assert.equal(webmRes.init, null);
  assert.equal(webmRes.spans.length, 0);
  assert.equal(webmRes.tail.length, 0);

  const midMp4 = new Uint8Array(16384).fill(0xaa);
  const mp4Res = splitMedia(midMp4, false);
  assert.equal(mp4Res.init, null);
  assert.equal(mp4Res.spans.length, 0);
  assert.equal(mp4Res.tail.length, 0);
});

test("downmixAndNormalizeAudio preserves 5.1 center dialogue, boosts quiet speech without amplifying silence, and Timeline avoids 0.3s burst burn & 16s movie stalls", async () => {
  const { downmixAndNormalizeAudio, segmentFuturePCM } = await import("../src/shared/subtitle-pipeline.ts");
  const { Timeline } = await import("../src/content/timeline.ts");
  const { createMemoryBridgeTransport, MainWorldBridgeClient } = await import("../src/content/bridge-client.ts");

  // 1. 5.1 surround quiet dialogue on Center (ch[2], amplitude 0.025 -> would be 0.0041 = 136 int16 under naive /6, dropped by VAD 300!)
  const n = 16000;
  const zero = new Float32Array(n);
  const center = new Float32Array(n);
  for (let i = 0; i < n; i++) center[i] = 0.025 * Math.sin((2 * Math.PI * 440 * i) / 16000);
  const pcm51 = downmixAndNormalizeAudio([zero, zero, center, zero, zero, zero]);
  const chunks51 = segmentFuturePCM(pcm51, 0, 16000);
  assert.equal(chunks51.length, 1, "5.1 quiet center-channel speech must survive downmix + VAD");

  // True silence must stay silent (not amplified)
  const silent = downmixAndNormalizeAudio([new Float32Array(n).fill(0.0002), new Float32Array(n).fill(0.0002)]);
  assert.equal(segmentFuturePCM(silent, 0, 16000).length, 0, "Digital silence floor must not be amplified into VAD");

  // Ultra-low VAD catches soft whispers (~120 int16), keeps ±0.24s edge padding, and snaps forced cuts to energy valleys
  const whisper = new Int16Array(4 * n);
  whisper.fill(120, Math.round(1.0 * n), Math.round(2.5 * n));
  const whisperChunks = segmentFuturePCM(whisper, 0, n, 10, 1.2, { rmsThreshold: 90, padSec: 0.24 });
  assert.equal(whisperChunks.length, 1);
  assert.ok(whisperChunks[0].startSec <= 0.77 && whisperChunks[0].endSec >= 2.73, "Edge padding should protect soft speech");

  // Continuous 12s audio with a quiet valley at 8.5s should cut near 8.5s instead of slicing blindly at 10.0s
  const continuous = new Int16Array(12 * n).fill(2000);
  continuous.fill(200, Math.round(8.4 * n), Math.round(8.7 * n));
  const valleyChunks = segmentFuturePCM(continuous, 0, n, 10, 1.2, { rmsThreshold: 90, padSec: 0.24, valleyCut: true });
  assert.equal(valleyChunks.length, 2);
  assert.ok(valleyChunks[0].endSec >= 8.3 && valleyChunks[0].endSec <= 8.8, `Expected valley cut near 8.5s, got ${valleyChunks[0].endSec}`);

  // 2. Timeline post-seek 0.3s sliver must NOT burn immediateAsrBurst, and 20s chunk + confirmed ASR silence must translate immediately
  const mem = createMemoryBridgeTransport();
  const bridge = new MainWorldBridgeClient(mem.transport);
  const fakeVideo = {
    currentTime: 444,
    duration: 3600,
    paused: false,
    ended: false,
    seeking: false,
    addEventListener() {},
    removeEventListener() {},
  };
  const fakeAdapter = {
    ...resolveSiteAdapter("example.org"),
    getVideoId: () => "movie-test-1",
    findVideo: () => fakeVideo,
    getVideoSource: () => "blob:movie-1",
    isLive: () => false,
    isAdShowing: () => false,
  };
  let translatedCalls = 0;
  const tl = new Timeline(
    {
      subtitleSource: "mse",
      sourceLanguage: "en",
      translationEnabled: true,
      translationModel: "gpt-test",
      pretranslateHorizonSec: 45,
      aiSegmentationEnabled: true,
      lookaheadEnabled: false,
      lookaheadDelaySec: 5,
      lookaheadAlign: "start",
      videoDubbingEnabled: false,
      videoDubbingMode: "duck",
    },
    fakeAdapter,
    {
      bridge,
      sendRuntime: async (m) => {
        if (m.type === "GET_TRANSLATION_CACHE") return { entry: null };
        if (m.type === "RESEGMENT_TRANSLATE_BATCH") {
          translatedCalls++;
          return { ok: true, cues: m.spans.map((s) => ({ ...s, translation: "电影译文" })) };
        }
        return { ok: true };
      },
      scheduleInterval: () => 1,
      clearInterval: () => {},
      scheduleTimeout: () => 2,
      clearTimeout: () => {},
      getVideoCount: () => 1,
      addPointerListener: () => () => {},
    }
  );
  tl.start("mse", () => {});
  await new Promise((r) => setImmediate(r));

  // Feed a 0.3s sliver right at playhead 444s -> must NOT emit 0.3s job or burn immediateAsrBurst
  tl.audio.push({ startSec: 444, pcm: new Int16Array(4800).fill(2000) });
  tl.schedule(444);
  assert.equal(tl.jobs.length, 0, "0.3s sliver must be held, not sent to ASR");
  assert.equal(tl.immediateAsrBurst, true, "0.3s sliver must preserve immediateAsrBurst");

  // Once the next 2.0s arrives, fast-burst fires cleanly with >= 1.2s
  tl.audio.push({ startSec: 444.3, pcm: new Int16Array(32000).fill(2000) });
  tl.schedule(444);
  assert.equal(tl.jobs.length, 1);
  assert.ok(tl.jobs[0].endSec - tl.jobs[0].startSec >= 2.0);
  assert.equal(tl.immediateAsrBurst, false);

  // A 20s MSE chunk at +15s followed by ASR-confirmed silence in cache.done must translate immediately (not wait until urgentSec)
  tl.immediateTransBurst = false;
  tl.ahead = 45;
  tl.raw.clear();
  tl.raw.set(459, { startSec: 459, endSec: 479, text: "Movie dialogue line after a quiet scene." });
  tl.cache.done = [[459, 499]];
  await tl.runTranslation(444);
  assert.equal(translatedCalls, 1, "20s MSE chunk followed by ASR-confirmed silence must translate immediately");

  tl.stop();
});

test("cinema dual-line dialogue: activeCuesAt, Timeline.currentCues, and SubtitleSession projection", async () => {
  const { activeCuesAt } = await import("../src/shared/subtitle-pipeline.ts");
  const { Timeline } = await import("../src/content/timeline.ts");
  const { SubtitleSession } = await import("../src/content/subtitle-session.ts");
  const { MainWorldBridgeClient, createMemoryBridgeTransport } = await import("../src/content/bridge-client.ts");

  // 1a. True simultaneous overlap (argument / interruption): returns both in ascending startSec order, capped at 2
  const overlappingCues = [
    { startSec: 1.0, endSec: 4.0, text: "You lied to me!", translation: "你骗了我！", speaker: "A" },
    { startSec: 1.8, endSec: 4.5, text: "I had no choice!", translation: "我别无选择！", speaker: "B" },
    { startSec: 2.2, endSec: 4.8, text: "Calm down both of you!", translation: "你们俩都冷静点！", speaker: "C" },
  ];
  assert.deepEqual(
    activeCuesAt(overlappingCues, 2.0, 2).map((c) => c.speaker),
    ["A", "B"]
  );
  assert.deepEqual(
    activeCuesAt(overlappingCues, 2.5, 2).map((c) => c.speaker),
    ["B", "C"],
    "When 3 cues overlap, keep latest 2 in chronological order"
  );

  // 1b. Rapid speaker-switch volley: keeps previous speaker smoothly (<=2.4s) for reading comfort, then drops it
  const volleyCues = [
    { startSec: 10.0, endSec: 11.0, text: "Where is he?", translation: "他在哪？", speaker: "A" },
    { startSec: 11.2, endSec: 14.5, text: "He left already.", translation: "他已经走了。", speaker: "B" },
  ];
  assert.deepEqual(
    activeCuesAt(volleyCues, 12.5, 2).map((c) => c.speaker),
    ["A", "B"]
  );
  assert.deepEqual(
    activeCuesAt(volleyCues, 13.8, 2).map((c) => c.speaker),
    ["B"]
  );

  // Same speaker continuing even with dash must NOT falsely pair as 2 speakers
  const sameSpeakerCues = [
    { startSec: 15.0, endSec: 16.0, text: "- First point.", translation: "- 第一点。", speaker: "A" },
    { startSec: 16.1, endSec: 18.0, text: "- Second point.", translation: "- 第二点。", speaker: "A" },
  ];
  assert.deepEqual(
    activeCuesAt(sameSpeakerCues, 16.5, 2).map((c) => c.text),
    ["- Second point."]
  );

  // 1c. Rapid `- ` or YouTube `>> ` dialogue without speaker tags (matches translation OR source text)
  const dashCues = [
    { startSec: 20.0, endSec: 21.0, text: "- Wait!", translation: "- 等等！" },
    { startSec: 21.2, endSec: 23.0, text: "- Don't follow me.", translation: "- 别跟着我。" },
  ];
  assert.equal(activeCuesAt(dashCues, 21.6, 2).length, 2);

  const ytArrowCues = [
    { startSec: 22.0, endSec: 23.0, text: ">> You lied!" },
    { startSec: 23.1, endSec: 25.0, text: ">> No I didn't!" },
  ];
  const { mergeCaptionCues } = await import("../src/shared/subtitle-pipeline.ts");
  assert.equal(mergeCaptionCues(ytArrowCues).length, 2, "YouTube >> speaker turns must not be merged into one cue");
  assert.equal(activeCuesAt(ytArrowCues, 23.8, 2).length, 2);

  // 1e. translateResegmentedBatchWithCloudAPI forwards [说话人X] tags to LLM and preserves speaker output
  const { translateResegmentedBatchWithCloudAPI, CachedTranslationHistory } = await import("../src/engine/translator.ts");
  let capturedPrompt = "";
  const resegRes = await translateResegmentedBatchWithCloudAPI({
    spans: [
      { startSec: 0, endSec: 2, text: "You never listen!", speaker: "A" },
      { startSec: 2, endSec: 4, text: "That's not true!", speaker: "B" },
    ],
    config: toRuntimeCloudConfig({
      translationPreset: "openai",
      translationApiKey: "sk-test",
      translationModel: "gpt-6-luna",
    }),
    history: new CachedTranslationHistory(),
    http: async (_url, init) => {
      const parsed = JSON.parse(String(init?.body || "{}"));
      capturedPrompt = parsed.messages?.at(-1)?.content || "";
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  cues: [
                    { en: "- You never listen!", zh: "- 你从不听我说！", speaker: "A" },
                    { en: "- That's not true!", zh: "- 根本不是那样！", speaker: "B" },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    },
  });
  assert.match(capturedPrompt, /\[说话人A\].*You never listen!/);
  assert.match(capturedPrompt, /\[说话人B\].*That's not true!/);
  assert.deepEqual(
    resegRes.cues.map((c) => c.speaker),
    ["A", "B"]
  );

  const srcDashOnlyCues = [
    { startSec: 25.0, endSec: 26.0, text: "- Stop right there.", translation: "站住别动。" },
    { startSec: 26.1, endSec: 28.0, text: "- Make me.", translation: "有本事你来。" },
  ];
  assert.equal(activeCuesAt(srcDashOnlyCues, 26.5, 2).length, 2);

  // 1d. Normal single-speaker consecutive lines stay single-line
  const monoCues = [
    { startSec: 30.0, endSec: 32.0, text: "First sentence.", translation: "第一句。" },
    { startSec: 32.1, endSec: 34.0, text: "Second sentence.", translation: "第二句。" },
  ];
  assert.deepEqual(
    activeCuesAt(monoCues, 32.5, 2).map((c) => c.text),
    ["Second sentence."]
  );

  // 2. Timeline + SubtitleSession projection (standard player -> 2 dialogue lines; compact X live -> 1 line)
  const fakeVideo = {
    currentTime: 2.0,
    duration: 120,
    paused: false,
    ended: false,
    seeking: false,
    addEventListener() {},
    removeEventListener() {},
  };
  const fakeAdapter = {
    ...resolveSiteAdapter("www.youtube.com"),
    getVideoId: () => "dual-line-vid",
    findVideo: () => fakeVideo,
    getVideoSource: () => "blob:dual-line",
    isLive: () => false,
    isAdShowing: () => false,
  };
  const mem = createMemoryBridgeTransport();
  const bridge = new MainWorldBridgeClient(mem.transport);
  const publicCfg = {
    subtitleSource: "native",
    sourceLanguage: "en",
    translationEnabled: false,
    translationModel: "gpt-test",
    pretranslateHorizonSec: 45,
    aiSegmentationEnabled: false,
    lookaheadEnabled: false,
    lookaheadDelaySec: 5,
    lookaheadAlign: "start",
    videoDubbingEnabled: false,
    videoDubbingMode: "duck",
  };
  const makeSession = (adapter) =>
    new SubtitleSession(adapter, {
      bridge,
      sendRuntime: async (m) => (m.type === "GET_TRANSLATION_CACHE" ? { entry: null } : { ok: true }),
      scheduleInterval: () => 1,
      clearInterval: () => {},
      getDocumentTitle: () => "Dual Line Test",
      getLocationHref: () => "https://www.youtube.com/watch?v=dual-line-vid",
      videoDelay: { configure() {}, start() {}, stop() {}, fail() {}, reset() {}, clock: (t) => t, isActive: () => false },
      timelinePorts: {
        scheduleInterval: () => 1,
        clearInterval: () => {},
        scheduleTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (id) => clearTimeout(id),
        getVideoCount: () => 1,
        addPointerListener: () => () => {},
      },
    });

  const session = makeSession(fakeAdapter);
  const p1 = session.probe(publicCfg);
  mem.emit({
    type: "captions",
    videoId: "dual-line-vid",
    languageCode: "en",
    cues: [
      { startSec: 1.0, endSec: 4.0, text: "You lied!" },
      { startSec: 1.5, endSec: 4.2, text: "No I didn't!" },
    ],
  });
  assert.equal((await p1).source, "native");
  await session.handleOverlayState({ active: true, sessionId: "s-dual-1", source: "native", videoId: "dual-line-vid", config: publicCfg });
  assert.equal(session.start("native", "dual-line-vid"), true);
  await new Promise((r) => setImmediate(r));
  session.timeline?.tick();
  assert.equal(session.timeline?.currentCues.length, 2);
  assert.equal(session.timeline?.current?.text, "No I didn't!");

  const vm = session.getViewModel({ maxVisible: 2 });
  assert.equal(vm.recentSegments.length, 2);
  assert.equal(vm.recentSegments.every((s) => s.dialogue === true), true);
  assert.deepEqual(
    vm.recentSegments.map((s) => s.text),
    ["You lied!", "No I didn't!"]
  );
  session.dispose();

  // Compact X live surface stays single-line so small inline cards do not overflow
  const xAdapter = {
    ...resolveSiteAdapter("x.com"),
    getVideoId: () => "dual-line-vid",
    findVideo: () => fakeVideo,
    getVideoSource: () => "blob:dual-line",
    isLive: () => true,
    isAdShowing: () => false,
  };
  const xSession = makeSession(xAdapter);
  const p2 = xSession.probe(publicCfg);
  mem.emit({
    type: "captions",
    videoId: "dual-line-vid",
    languageCode: "en",
    cues: [
      { startSec: 1.0, endSec: 4.0, text: "You lied!" },
      { startSec: 1.5, endSec: 4.2, text: "No I didn't!" },
    ],
  });
  assert.equal((await p2).source, "native");
  await xSession.handleOverlayState({ active: true, sessionId: "s-dual-2", source: "native", videoId: "dual-line-vid", config: publicCfg });
  assert.equal(xSession.start("native", "dual-line-vid"), true);
  await new Promise((r) => setImmediate(r));
  xSession.setSurfaceLive(true);
  xSession.timeline?.tick();
  const xVm = xSession.getViewModel({ maxVisible: 2 });
  assert.equal(xVm.recentSegments.length, 1);
  assert.equal(xVm.recentSegments[0].dialogue, undefined);
  xSession.dispose();
});

test("SAVE_PREFS persists subtitleStyle globally across tabs and SET_PAGE_TRANSLATE_STYLE syncs Popup & page styles", async () => {
  const { readFileSync } = await import("node:fs");
  const { createBackgroundCoordinator } = await import("../src/background/coordinator.ts");

  const localStore = { configStore: buildDefaultStore() };
  const sessionStore = {};
  const tabMessages = [];
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: {
      id: "prefs-test",
      getURL: (p) => `chrome-extension://prefs-test/${p}`,
      sendMessage: async () => ({ ok: true }),
      getContexts: async () => [],
    },
    storage: {
      local: {
        get: async (k) => {
          if (typeof k === "string") return { [k]: localStore[k] };
          return { ...localStore };
        },
        set: async (obj) => {
          Object.assign(localStore, obj);
        },
        remove: async (keys) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) delete localStore[k];
        },
      },
      session: {
        get: async (k) => (typeof k === "string" ? { [k]: sessionStore[k] } : { ...sessionStore }),
        set: async (obj) => {
          Object.assign(sessionStore, obj);
        },
        remove: async (keys) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) delete sessionStore[k];
        },
      },
    },
    tabs: {
      get: async (id) => ({ id, incognito:id===99, url: "https://example.org/article" }),
      sendMessage: async (tabId, msg) => {
        tabMessages.push({ tabId, msg });
        if (msg?.type === "PROBE_PAGE") return { source: "native", videoId: "1" };
        if (msg?.type === "SET_PAGE_TRANSLATE_STYLE") {
          return { active: true, translating: false, translatedCount: 5, totalCount: 5, language: "foreign", hint: "", error: "", style: msg.style };
        }
        if (msg?.type === "GET_PAGE_TRANSLATE_STATE") {
          return { active: false, translating: false, translatedCount: 0, totalCount: 0, language: "foreign", hint: "", error: "" };
        }
        return { ok: true };
      },
    },
    scripting: { executeScript: async () => [], insertCSS: async () => {} },
    action: { setBadgeText: () => {}, setBadgeBackgroundColor: () => {} },
  };
  try {
    const coord = createBackgroundCoordinator({ attachWebRequest: false });
    const dispatch = (msg, sender) =>
      new Promise((resolve) => {
        coord.handleMessage(msg, sender, resolve);
      });

    const popupSender = { url: "chrome-extension://prefs-test/popup.html" };
    const tab1Sender = { tab: { id: 1 }, frameId: 0, documentId: "doc-1", url: "https://www.youtube.com/watch?v=1" };
    const tab2Sender = { tab: { id: 2 }, frameId: 0, documentId: "doc-2", url: "https://www.youtube.com/watch?v=2" };

    // 1. Unauthorized tab cannot SAVE_PREFS
    assert.equal(await dispatch({ type: "SAVE_PREFS", prefs: { subtitleStyle: "youtube" } }, tab1Sender), undefined);

    // 2. Authorized owner tab persists subtitleStyle directly to chrome.storage.local (survives new tabs & restart)
    const startRes = await dispatch({ type: "START_PAGE_SESSION", tabId: 1 }, tab1Sender);
    assert.equal(startRes.ok, true);
    const saveRes = await dispatch(
      { type: "SAVE_PREFS", prefs: { displayMode: "zh", subtitleStyle: "youtube", zhSize: 28, bgAlpha: 0.72, customPos: { xRatio: 0.5, bottomRatio: 0.12 } } },
      tab1Sender
    );
    assert.equal(saveRes.ok, true);
    assert.equal(localStore.overlayPrefs.subtitleStyle, "youtube");
    assert.equal(localStore.overlayPrefs.displayMode, "zh");
    assert.equal(localStore.overlayPrefs.zhSize, 28);

    // Another tab calling GET_PREFS immediately gets the persisted subtitleStyle
    const tab2Prefs = await dispatch({ type: "GET_PREFS" }, tab2Sender);
    assert.equal(tab2Prefs.overlayPrefs.subtitleStyle, "youtube");
    assert.equal(tab2Prefs.overlayPrefs.zhSize, 28);

    // 3. SET_PAGE_TRANSLATE_STYLE blocks ungranted content scripts, allows Popup, persists globally & pushes to tab
    assert.equal(await dispatch({ type: "SET_PAGE_TRANSLATE_STYLE", style: "blur" }, tab2Sender), undefined);
    const setRes = await dispatch({ type: "SET_PAGE_TRANSLATE_STYLE", style: "underline", tabId: 2 }, popupSender);
    assert.equal(setRes.ok, true);
    assert.equal(setRes.style, "underline");
    assert.equal(localStore.webTransStyle, "underline");
    assert.ok(tabMessages.some((m) => m.tabId === 2 && m.msg.type === "SET_PAGE_TRANSLATE_STYLE" && m.msg.style === "underline"));

    const stateRes = await dispatch({ type: "GET_PAGE_TRANSLATE_STATE", tabId: 2 }, popupSender);
    assert.equal(stateRes.state.style, "underline");

    // 4. Popup HTML exposes all 5 webpage translation styles
    const popupHtml = readFileSync(new URL("../public/popup.html", import.meta.url), "utf8");
    for (const s of ["elegant", "underline", "highlight", "blur", "only"]) {
      assert.ok(popupHtml.includes(`data-web-style="${s}"`), `popup.html missing style ${s}`);
    }

    // 5. Incognito tab disables learning events, cache persistence, and traces while keeping translation working
    const incognitoSender = {
      tab: { id: 99, incognito: true },
      frameId: 0,
      documentId: "doc-incog",
      url: "https://example.org/private-video",
    };
    assert.equal((await dispatch({ type: "START_PAGE_SESSION", tabId: 99 }, incognitoSender)).ok, true);
    const incogLearn = await dispatch(
      {
        type: "RECORD_LEARNING_EVENT",
        event: { type: "star", videoId: "priv-1", title: "Secret Video", url: "https://example.org/private-video", videoSec: 12, excerpt: [] },
      },
      incognitoSender
    );
    assert.equal(incogLearn.ok, true);
    assert.equal(localStore.learningEventsV1, undefined, "Incognito must never write learningEventsV1");

    const incogSaveCache = await dispatch(
      {
        type: "SAVE_TRANSLATION_CACHE",
        videoId: "1",
        cacheKey: "1/native/en/gpt-6.1-terra",
        entry: { videoId: "1", title: "Secret", url: "https://example.org/private-video", source: "native", polished: [], covered: [], done: [], asr: [] },
      },
      incognitoSender
    );
    assert.equal(incogSaveCache.ok, true);
    assert.equal(localStore.translationCacheV1, undefined, "Incognito must never persist translation cache");
    const incogGetCache = await dispatch(
      { type: "GET_TRANSLATION_CACHE", videoId: "1", cacheKey: "1/native/en/gpt-6.1-terra" },
      incognitoSender
    );
    assert.equal(incogGetCache.entry, null);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test("StereoDelay and VideoDelayController support instant in-buffer short seek without re-buffering 15s", async () => {
  const { StereoDelay } = await import("../src/offscreen/worklets/delay-processor.ts");
  const { VideoDelayController } = await import("../src/content/video-delay.ts");

  // 1. StereoDelay: fill 15s at 100 Hz (1500 samples, value = sample index), then seek forward 5s (remaining delay = 10s)
  const rate = 100;
  const ring = new StereoDelay(rate, 15);
  const inL = new Float32Array(1500);
  const inR = new Float32Array(1500);
  for (let i = 0; i < 1500; i++) inL[i] = inR[i] = i + 1;
  const outL = new Float32Array(1500);
  const outR = new Float32Array(1500);
  ring.process([inL, inR], [outL, outR]);
  assert.equal(ring.filled, 1500);

  ring.command({ type: "seek_in_buffer", delaySec: 10 });
  assert.equal(ring.delay, 1000);
  assert.equal(ring.filled, 1000, "In-buffer seek must NOT reset filled to 0");

  // Next 10 samples immediately output audio starting at index 500 (5.0s forward), NOT silence!
  const probeIn = [new Float32Array(10).fill(9999), new Float32Array(10).fill(9999)];
  const probeOut = [new Float32Array(10), new Float32Array(10)];
  ring.process(probeIn, probeOut);
  assert.ok(probeOut[0][9] >= 505 && probeOut[0][9] <= 515, `Expected audio jumped to ~510, got ${probeOut[0][9]}`);

  // 2. VideoDelayController: 15s buffer [85s..100s] seeking forward to 90s keeps remaining 10s without flush
  const syncCalls = [];
  const bufferCalls = [];
  let flushCount = 0;
  const ctrl = new VideoDelayController({
    sync: (action, delaySec) => syncCalls.push({ action, delaySec }),
    onBuffer: (buf, target) => bufferCalls.push([buf, target]),
    onFallback: () => {},
    onFlush: () => flushCount++,
  });
  ctrl.delayMs = 15000;
  ctrl.activeDelayMs = 15000;
  ctrl.ready = true;
  ctrl.displayedMediaTime = 85;
  ctrl.lastMediaTime = 100;
  // Populate synthetic encoded queue from 85.0s..100.0s with keyframes every 2s
  ctrl.queue = Array.from({ length: 16 }, (_, i) => ({
    chunk: { type: i % 2 === 0 ? "key" : "delta", timestamp: (85 + i) * 1e6, byteLength: 1000 },
    encodeMs: 5,
    submitted: 0,
    captureWallMs: 1_000_000 + i * 1000,
    clock: 1_000_000 + i * 1000,
    mediaTime: 85 + i,
  }));
  ctrl.queuedBytes = 16_000;
  ctrl.clock=()=>1_015_000;

  assert.equal(ctrl.seekInBuffer(90), true, "Seeking inside [85..100] must hit in-buffer fast path");
  assert.equal(flushCount, 0, "In-buffer seek must NOT flush subtitles");
  assert.equal(ctrl.activeDelayMs, 10000);
  assert.deepEqual(syncCalls, [{ action: "seek_in_buffer", delaySec: 10 }]);
  assert.equal(ctrl.queue[0].mediaTime, 89, "Nearest keyframe at/before 90s (89s) preserved for clean decode");
  assert.equal(ctrl.queue[0].skipDraw, true, "Pre-target reference keyframe marked skipDraw");
  assert.equal(ctrl.queue[1].mediaTime, 90);
  assert.equal(ctrl.queue[1].skipDraw, undefined);

  // Seeking outside buffered window (e.g. backward to 40s) returns false so normal full re-buffer runs
  assert.equal(ctrl.seekInBuffer(40), false);
});

test("capture privacy survives MV3 worker restart, unknown tab and late completion after removal", async (t) => {
  const saved = {};
  const { boot, tabs, local, sender } = await backgroundFixture(t, saved);
  tabs.get = async (id) => ({ id, incognito: true });
  const first = boot();
  assert.ok((await first.send({ type: "START_CAPTURE", tabId: 42, streamId: "test" })).ok);
  const route = saved["pansub:session:42"];
  assert.equal(route.incognito, true);
  const emit = async ({ send }, text) =>
    send(
      {
        type: "STREAM_EVENT",
        tabId: 42,
        sessionId: route.sessionId,
        event: { type: "translation_final", single_stage: true, translation: text, text: "secret" },
      },
      { url: chrome.runtime.getURL("offscreen.html") }
    );
  await emit(first, "private1");
  const second = boot();
  await emit(second, "private2");
  await second.send({ type: "DEBUG_LOG", msg: "private2" }, { ...sender, tab: { id: 42, incognito: true } });
  assert.doesNotMatch(JSON.stringify(await second.send({ type: "GET_DEBUG_LOGS", tabId: 42 })), /private2/);
  assert.equal(
    (await second.send({ type: "OPEN_LEARNING_PAGE" }, { ...sender, tab: { id: 42, incognito: true } })).ok,
    false
  );
  await second.send({ type: "SAVE_PREFS", prefs: { zhSize: 37 } }, { ...sender, tab: { id: 42, incognito: true } });
  await second.send({ type: "SET_PAGE_TRANSLATE_STYLE", style: "only", tabId: 42 });
  assert.equal(local.data.overlayPrefs, undefined);
  assert.equal(local.data.webTransStyle, undefined);
  delete route.incognito;
  tabs.get = async () => {
    throw Error("gone");
  };
  const third = boot();
  await emit(third, "private3");
  third.coordinator.handleTabRemoved(42);
  await emit(third, "private4");
  await new Promise(setImmediate);
  assert.equal(local.data.llmTraces, undefined);
  assert.equal(local.data.latencyTelemetry, undefined);
  assert.doesNotMatch(JSON.stringify(saved), /private[1234]|secret/);
});

test("two tabs save independent preferences and revoked webpage endpoint never receives the next batch", async (t) => {
  const { boot, tabs, local, sender } = await backgroundFixture(t);
  tabs.get = async (id) => ({ id, incognito: false });
  const { send } = boot();
  await Promise.all([
    send({ type: "SAVE_PREFS", tabId: 42, prefs: { subtitleStyle: "cinema" } }),
    send({ type: "SAVE_PREFS", tabId: 43, prefs: { zhSize: 31 } }),
  ]);
  assert.equal(local.data.overlayPrefs.zhSize, 31);
  assert.equal(local.data.overlayPrefs.subtitleStyle, "cinema");
  const { WebpageTranslationController } = await import("../src/background/webpage-translation.ts");
  let sent = 0;
  const controller = new WebpageTranslationController({
    ruleSync: { maybeRefreshInBackground: async () => null },
    traces: { record: async () => {} },
    translationEngine: {
      translateWebpageBatch: async () => {
        sent++;
        throw Error("unexpected");
      },
    },
    log() {},
  });
  controller.restore([]);
  await controller.getRules({ url: sender.url, userInitiated: true }, sender, 42);
  assert.ok(controller.hasGrant(sender));
  local.data.configStore = normalizeStore({ translationPreset: "microsoft" });
  await assert.rejects(controller.translateBatch({ items: [{ id: 0, text: "test" }] }, sender, 42), /服务已变更/);
  assert.equal(sent, 0);
  assert.equal(controller.hasGrant(sender), false);
});
