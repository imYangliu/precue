import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import * as L from "../src/shared/learning-core.ts";
import { normalizeStore } from "../src/shared/config-store.ts";

test("analyzeVocabulary surfaces high-frequency uncommon terms, 2-gram phrases, and pause boosts", () => {
  const videos = [
    {
      videoId: "vid-1",
      title: "Building AI Agents",
      url: "https://www.youtube.com/watch?v=vid1",
      updatedAt: 1000,
      cues: [
        { startSec: 10, endSec: 14, text: "Prompt caching helps amortize latency across repeated calls.", translation: "提示词缓存有助于分摊重复调用的延迟。" },
        { startSec: 15, endSec: 20, text: "Good agent scaffolding makes tool calls idempotent and reliable.", translation: "良好的智能体脚手架让工具调用保持幂等且可靠。" },
        { startSec: 22, endSec: 26, text: "Actually people really think prompt caching is very important.", translation: "其实大家真的觉得提示词缓存很重要。" },
      ],
    },
    {
      videoId: "vid-2",
      title: "Production LLM Systems",
      url: "https://learn.deeplearning.ai/lesson/2",
      updatedAt: 2000,
      cues: [
        { startSec: 5, endSec: 9, text: "Always design idempotent retries when using prompt caching.", translation: "使用提示词缓存时一定要设计幂等重试。" },
        { startSec: 12, endSec: 16, text: "Scaffolding reduces hallucination in multi-step workflows.", translation: "脚手架能减少多步工作流中的幻觉。" },
      ],
    },
  ];

  const events = [
    { type: "pause", videoId: "vid-1", videoSec: 17, durationSec: 12 },
    { type: "rewind", videoId: "vid-2", videoSec: 6, deltaSec: 8 },
  ];

  const vocab = L.analyzeVocabulary(videos, { mastered: ["scaffolding"], focusEvents: events, minCount: 2 });
  const terms = vocab.map(v => v.term);

  // Common everyday words and mastered terms must be excluded
  assert.ok(!terms.includes("actually"));
  assert.ok(!terms.includes("people"));
  assert.ok(!terms.includes("important"));
  assert.ok(!terms.includes("scaffolding"));

  // Uncommon high-frequency words and 2-gram domain phrases must surface
  assert.ok(terms.includes("prompt caching"));
  assert.ok(terms.includes("idempotent"));
  const idempotent = vocab.find(v => v.term === "idempotent");
  assert.equal(idempotent.count, 2);
  assert.equal(idempotent.videoCount, 2);
  assert.equal(idempotent.focusHits, 2);
  assert.equal(idempotent.examples.length, 2);
});

test("clusterFocusHotspots filters noise, clusters nearby pause/rewind/star events, and extracts context", () => {
  const videos = [
    {
      videoId: "yt123",
      title: "Stanford CS329Z",
      url: "https://www.youtube.com/watch?v=yt123",
      cues: [
        { startSec: 40, endSec: 45, text: "First we define the verifier loop.", translation: "首先我们定义验证器循环。" },
        { startSec: 46, endSec: 52, text: "This makes evaluation deterministic.", translation: "这让评估变得可确定。" },
        { startSec: 120, endSec: 125, text: "Later we discuss deployment.", translation: "稍后我们讨论部署。" },
      ],
    },
  ];
  const events = [
    { type: "pause", videoId: "yt123", videoSec: 10, durationSec: 1.2, ts: 1 },     // too short -> ignore
    { type: "pause", videoId: "yt123", videoSec: 12, durationSec: 300, ts: 2 },     // walked away -> ignore
    { type: "rewind", videoId: "yt123", videoSec: 44, deltaSec: 6, ts: 100 },       // valid rewind
    { type: "pause", videoId: "yt123", videoSec: 49, durationSec: 15, ts: 110 },    // valid pause within 18s -> cluster
    { type: "star", videoId: "yt123", videoSec: 122, ts: 200 },                     // separate star hotspot
  ];

  const hotspots = L.clusterFocusHotspots(events, videos);
  assert.equal(hotspots.length, 2);
  // Clustered rewind+pause (weight (2+1)*1.2 = 3.6) outranks single star (3.0)
  assert.equal(hotspots[0].counts.rewind, 1);
  assert.equal(hotspots[0].counts.pause, 1);
  assert.equal(hotspots[0].contextCues.length, 2);
  assert.equal(hotspots[1].counts.star, 1);
  assert.equal(L.buildVideoJumpUrl(hotspots[0].url, hotspots[0].anchorSec), "https://www.youtube.com/watch?v=yt123&t=44s");
});

test("glossary helper and Anki/Markdown exporters format cleanly without duplicates", () => {
  let g = L.appendTermToGlossary("NVIDIA=英伟达", "prompt caching", "提示词缓存");
  assert.equal(g, "NVIDIA=英伟达, prompt caching=提示词缓存");
  assert.equal(L.appendTermToGlossary(g, "Prompt Caching", "重复"), g);

  const csv = L.exportVocabAnkiCsv(
    [{ term: "idempotent", display: "idempotent", isPhrase: false, examples: [{ text: "Keep it idempotent.", translation: "保持幂等。" }] }],
    { idempotent: "形容词 · 幂等的" }
  );
  assert.match(csv, /^Front,Back,Examples,Tags\nidempotent,形容词 · 幂等的,/);

  const md = L.exportStudyMarkdown(
    [{ id: "v@10", title: "Demo", url: "https://example.com/v", anchorSec: 10, counts: { star: 1, rewind: 0, pause: 0 }, contextCues: [{ startSec: 10, text: "Hello", translation: "你好" }] }],
    [{ term: "idempotent", display: "idempotent", count: 3, videoCount: 2, focusHits: 1, examples: [{ startSec: 10, text: "Keep it idempotent.", translation: "保持幂等。" }] }],
    { idempotent: "幂等的" },
    { "v@10": "核心重点：幂等性" }
  );
  assert.match(md, /# PreCue 学习复盘笔记/);
  assert.match(md, /核心重点：幂等性/);
});

test("background learning handlers persist events, update glossary, and cache AI notes", async () => {
  const internalSender = { url: "chrome-extension://test/learning.html" };
  const pageSender = { tab: { id: 30 }, frameId: 0, documentId: "doc-30", url: "https://learn.deeplearning.ai/lesson/1" };
  let handler;
  const dispatch = (msg, s = internalSender) => new Promise(resolve => handler(msg, s, resolve));
  const backing = {};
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
      get: async () => ({ incognito:false,url: pageSender.url }),
      onUpdated: { addListener() {} },
      onRemoved: { addListener() {} },
      async sendMessage(tab, msg) {
        if (msg.type === "PROBE_PAGE") return { source: "native", videoId: pageSender.url };
        if (msg.type === "OVERLAY_STATE" && msg.active) await dispatch({ type: "PAGE_READY" }, pageSender);
        return { ok: true };
      },
    },
  };
  const env = {
    chrome,
    importScripts() {},
    AbortController,
    AbortSignal,
    performance,
    URL,
    console,
    fetch: async () => Response.json({ choices: [{ message: { content: '{"idempotent":"形容词 · 幂等的 · 重复调用结果一致"}' } }] }),
  };
  runInNewContext(await readFile(new URL("../dist/background.js", import.meta.url), "utf8"), env);
  backing.configStore = normalizeStore({ providers: { openai: { apiKey: "fake-key" } } });

  await dispatch({ type: "START_PAGE_SESSION" }, pageSender);
  await dispatch({
    type: "RECORD_LEARNING_EVENT",
    event: { type: "star", videoId: pageSender.url, title: "Lesson 1", url: pageSender.url, videoSec: 12, excerpt: [{ startSec: 10, endSec: 14, text: "Keep retries idempotent.", translation: "保持重试幂等。" }] },
  }, pageSender);

  const gRes = await dispatch({ type: "ADD_VOCAB_TO_GLOSSARY", term: "idempotent", meaning: "幂等的" });
  assert.equal(gRes.ok, true);
  assert.match(gRes.glossaryPrompt, /idempotent=幂等的/);

  const aiRes = await dispatch({
    type: "ANALYZE_VOCAB_AI",
    items: [{ term: "idempotent", display: "idempotent", count: 2, examples: [{ text: "Keep retries idempotent.", translation: "保持重试幂等。" }] }],
  });
  assert.equal(aiRes.ok, true);
  assert.match(aiRes.notes.idempotent, /幂等/);

  const mRes = await dispatch({ type: "MARK_VOCAB_MASTERED", term: "idempotent", mastered: true });
  assert.equal(mRes.ok, true);
  assert.ok(mRes.mastered.includes("idempotent"));

  const full = await dispatch({ type: "GET_LEARNING_DATA" });
  assert.equal(full.ok, true);
  assert.equal(full.events.length, 1);
  assert.ok(full.vocabState.aiVocabNotes.idempotent.includes("幂等"));
});
