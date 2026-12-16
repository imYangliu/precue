import { cachePageUrl, normalizeCacheVideoId } from "../../adapters/dom.ts";
import { loadConfigStore, MODEL_DEFAULTS, MODEL_PRESETS, patchConfigStore, toRuntimeCloudConfig } from "../../shared/config-store.ts";
import { appendTermToGlossary } from "../../shared/learning-core.ts";
import { broadcastRuntime } from "../../shared/protocol.ts";
import type { CacheService } from "./cache-service.ts";

const LEARNING_EVENTS_KEY = "learningEventsV1";
const LEARNING_STATE_KEY = "learningVocabStateV1";
const MAX_LEARNING_EVENTS = 400;

export interface LearningVocabState {
  mastered: string[];
  aiVocabNotes: Record<string, string>;
  aiHotspotNotes: Record<string, string>;
}

function cleanEventLinks(events: unknown) {
  if (!Array.isArray(events)) return [];
  return events.filter(e => e && typeof e === "object").map(e => ({
    ...e,
    url: cachePageUrl(String(e.url || "")),
    videoId: normalizeCacheVideoId(String(e.videoId || "")),
  }));
}

function sanitizeLearningEvent(raw: unknown) {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const type = String(r.type || "");
  if (!["pause", "rewind", "star", "copy"].includes(type)) return null;
  const videoId = normalizeCacheVideoId(String(r.videoId || "")).slice(0, 500);
  if (!videoId) return null;
  const videoSec = Math.max(0, Number(r.videoSec) || 0);
  const excerpt = Array.isArray(r.excerpt)
    ? r.excerpt
        .filter((c): c is Record<string, unknown> => Boolean(c && (typeof c.text === "string" || typeof c.translation === "string")))
        .slice(0, 6)
        .map((c) => ({
          startSec: Number.isFinite(c.startSec as number) ? Number(Number(c.startSec).toFixed(2)) : videoSec,
          endSec: Number.isFinite(c.endSec as number) ? Number(Number(c.endSec).toFixed(2)) : videoSec + 3,
          text: String(c.text || "").slice(0, 1200),
          translation: String(c.translation || "").slice(0, 1200),
        }))
    : [];
  return {
    id: `le_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    ts: Number(r.ts) || Date.now(),
    type,
    videoId,
    title: String(r.title || "").slice(0, 240),
    url: cachePageUrl(String(r.url || "")).slice(0, 600),
    videoSec: Number(videoSec.toFixed(2)),
    durationSec: Number.isFinite(r.durationSec as number) ? Number(Number(r.durationSec).toFixed(1)) : undefined,
    deltaSec: Number.isFinite(r.deltaSec as number) ? Number(Number(r.deltaSec).toFixed(1)) : undefined,
    excerpt,
  };
}

export class LearningService {
  private queue: Promise<unknown> = Promise.resolve();
  private cacheService: CacheService;
  private onGlossaryUpdated: (glossary: string) => void;

  constructor(cacheService: CacheService, onGlossaryUpdated: (glossary: string) => void) {
    this.cacheService = cacheService;
    this.onGlossaryUpdated = onGlossaryUpdated;
  }

  private serialize<T>(op: () => Promise<T>): Promise<T> {
    const next = this.queue.catch(() => {}).then(op);
    this.queue = next;
    return next;
  }

  private async readState(): Promise<LearningVocabState> {
    const saved = await chrome.storage.local.get(LEARNING_STATE_KEY);
    const raw = saved?.[LEARNING_STATE_KEY] as Partial<LearningVocabState> | undefined;
    return {
      mastered: Array.isArray(raw?.mastered) ? raw.mastered : [],
      aiVocabNotes: raw?.aiVocabNotes && typeof raw.aiVocabNotes === "object" ? raw.aiVocabNotes : {},
      aiHotspotNotes: raw?.aiHotspotNotes && typeof raw.aiHotspotNotes === "object" ? raw.aiHotspotNotes : {},
    };
  }

  recordEvent(raw: unknown): Promise<{ ok: boolean; count?: number }> {
    const ev = sanitizeLearningEvent(raw);
    if (!ev) return Promise.resolve({ ok: false });
    return this.serialize(async () => {
      const saved = await chrome.storage.local.get(LEARNING_EVENTS_KEY);
      const list = cleanEventLinks(saved?.[LEARNING_EVENTS_KEY]);
      list.push(ev);
      const trimmed = list.slice(-MAX_LEARNING_EVENTS);
      await chrome.storage.local.set({ [LEARNING_EVENTS_KEY]: trimmed });
      broadcastRuntime({ type: "LEARNING_UPDATED" });
      return { ok: true, count: trimmed.length };
    });
  }

  getData() {
    return Promise.all([this.cacheService.whenIdle(), this.queue.catch(() => {})]).then(async () => {
      const [cacheMap, eventsSaved, vocabState, configStore] = await Promise.all([
        this.cacheService.readMap(),
        chrome.storage.local.get(LEARNING_EVENTS_KEY),
        this.readState(),
        loadConfigStore(),
      ]);
      const videos = Object.entries(cacheMap)
        .map(([cacheKey, entry]) => ({
          cacheKey,
          videoId: entry.videoId || cacheKey,
          title: entry.title || entry.videoId || cacheKey,
          url: entry.url || (/^https?:\/\//.test(entry.videoId || "") ? entry.videoId : ""),
          source: entry.source || "native",
          updatedAt: entry.updatedAt || 0,
          cues: Array.isArray(entry.polished) ? entry.polished : [],
        }))
        .sort((a, b) => b.updatedAt - a.updatedAt);
      const events = cleanEventLinks(eventsSaved?.[LEARNING_EVENTS_KEY]);
      return {
        ok: true,
        videos,
        events,
        vocabState,
        glossaryPrompt: configStore?.glossaryPrompt || "",
      };
    });
  }

  setVocabMastered(term: string, mastered = true): Promise<{ ok: boolean; mastered?: string[] }> {
    const key = String(term || "").trim().toLowerCase();
    if (!key) return Promise.resolve({ ok: false });
    return this.serialize(async () => {
      const st = await this.readState();
      const set = new Set(st.mastered.map((s) => String(s).toLowerCase()));
      if (mastered) set.add(key);
      else set.delete(key);
      st.mastered = [...set].slice(-2000);
      await chrome.storage.local.set({ [LEARNING_STATE_KEY]: st });
      return { ok: true, mastered: st.mastered };
    });
  }

  async addVocabToGlossary(term: string, meaning = ""): Promise<{ ok: true; glossaryPrompt: string }> {
    const { store } = await patchConfigStore((latest) => ({
      ...latest,
      glossaryPrompt: appendTermToGlossary(latest.glossaryPrompt || "", term, meaning),
    }));
    const nextGlossary = store.glossaryPrompt;
    this.onGlossaryUpdated(nextGlossary);
    return { ok: true, glossaryPrompt: nextGlossary };
  }

  private async runLLM(systemPrompt: string, userPrompt: string, maxTokens = 900): Promise<{ content: string; model: string }> {
    const store = await loadConfigStore();
    const cfg = toRuntimeCloudConfig(store);
    const baseUrl = (cfg.translationBaseUrl || MODEL_PRESETS.openai.baseUrl).replace(/\/+$/, "");
    const model = (cfg.translationModel || MODEL_DEFAULTS.translationModel).trim();
    const apiKey = (
      cfg.translationApiKey ||
      (cfg.translationPreset === "openai" ? cfg.openaiAsrApiKey : "") ||
      ""
    ).trim();
    if (!apiKey && !baseUrl.includes("127.0.0.1") && !baseUrl.includes("localhost")) {
      throw new Error("未配置翻译 API Key，请先在扩展设置中填写。");
    }
    const body: Record<string, unknown> = {
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      stream: false,
    };
    if (/^(?:gpt-5|gpt-6|o1|o3|o4)/i.test(model)) {
      body.max_completion_tokens = maxTokens;
      if (/^(?:gpt-5|gpt-6)/i.test(model)) body.reasoning_effort = "none";
    } else {
      body.max_tokens = maxTokens;
      body.temperature = 0.2;
    }
    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey || "local"}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(28000),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status} (${model})`);
    const data = (await resp.json()) as { choices?: { message?: { content?: string } }[] };
    const content = String(data?.choices?.[0]?.message?.content || "").trim();
    if (!content) throw new Error("模型返回空内容");
    return { content, model };
  }

  async analyzeVocabAI(items: unknown[]): Promise<{ ok: true; notes: Record<string, string>; model: string }> {
    const list = (Array.isArray(items) ? items.slice(0, 12) : []) as {
      term: string;
      display: string;
      count: number;
      examples?: { text: string; translation?: string }[];
    }[];
    if (!list.length) throw new Error("没有可分析的词汇");
    const prompt = list
      .map((it, idx) => {
        const ex = (it.examples || [])
          .slice(0, 2)
          .map((e) => `例句: ${e.text}${e.translation ? " / " + e.translation : ""}`)
          .join("；");
        return `${idx + 1}. ${it.display}（出现${it.count}次） ${ex}`;
      })
      .join("\n");
    const system = [
      "你是资深双语学习与专业术语教练。根据用户看过的视频真实例句，为每个词或短语给出精炼的中文精讲。",
      "严格输出 JSON 对象，key 为原词/短语的小写形式，value 为简洁中文说明（格式：词性/领域 · 核心语境释义 · 常见搭配或记忆点，控制在 55 字以内）。",
      "不要输出 markdown 代码块外的多余说明。",
    ].join("\n");
    const { content, model } = await this.runLLM(system, prompt, 1100);
    const cleaned = content.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
    let parsed: Record<string, string> = {};
    try {
      parsed = JSON.parse(cleaned);
    } catch {
      if (list.length === 1) parsed = { [list[0].term]: content };
      else throw new Error("AI 返回格式无法解析，请重试");
    }
    const updates: Record<string, string> = {};
    for (const it of list) {
      const val = parsed[it.term] || parsed[it.display] || parsed[it.display?.toLowerCase?.()];
      if (typeof val === "string" && val.trim()) updates[it.term] = val.trim();
    }
    await this.serialize(async () => {
      const st = await this.readState();
      Object.assign(st.aiVocabNotes, updates);
      await chrome.storage.local.set({ [LEARNING_STATE_KEY]: st });
    });
    return { ok: true, notes: updates, model };
  }

  async analyzeHotspotAI(hotspot: Record<string, unknown>): Promise<{ ok: true; id: string; note: string; model: string }> {
    const id = String(hotspot?.id || "");
    if (!id) throw new Error("缺少重点片段数据");
    const cues = (hotspot.contextCues as { startSec?: number; text?: string; translation?: string }[]) || [];
    const dialogue = cues
      .map((c) => `[${Math.floor(c.startSec || 0)}s] ${c.text || ""}${c.translation ? " => " + c.translation : ""}`)
      .join("\n");
    if (!dialogue) throw new Error("该暂停点缺少字幕上下文");
    const system = [
      "你是高效学习助手。用户在看外语视频时在这个片段反复暂停、回听或标星。",
      "请用清晰简洁的中文输出 3 个部分（总字数控制在 220 字以内）：",
      "1) 核心重点：这段话最关键的知识点或观点；",
      "2) 难点/表达：可能造成卡壳的术语、熟词僻义、句式或口语表达；",
      "3) 一句话总结：方便复习记忆。",
    ].join("\n");
    const user = `视频：${hotspot.title || hotspot.videoId}\n片段上下文：\n${dialogue}`;
    const { content, model } = await this.runLLM(system, user, 600);
    await this.serialize(async () => {
      const st = await this.readState();
      st.aiHotspotNotes[id] = content;
      await chrome.storage.local.set({ [LEARNING_STATE_KEY]: st });
    });
    return { ok: true, id, note: content, model };
  }

  clear(scope: "events" | "mastered" | "all" = "events"): Promise<{ ok: true }> {
    return this.serialize(async () => {
      if (scope === "all") {
        await chrome.storage.local.set({
          [LEARNING_EVENTS_KEY]: [],
          [LEARNING_STATE_KEY]: { mastered: [], aiVocabNotes: {}, aiHotspotNotes: {} },
        });
      } else if (scope === "mastered") {
        const st = await this.readState();
        st.mastered = [];
        await chrome.storage.local.set({ [LEARNING_STATE_KEY]: st });
      } else {
        await chrome.storage.local.set({ [LEARNING_EVENTS_KEY]: [] });
      }
      return { ok: true as const };
    });
  }
}
