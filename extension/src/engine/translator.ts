/**
 * Cloud translation layer:
 * - Append-only prefix-cached history (`CachedTranslationHistory`)
 * - Single-utterance streaming/non-streaming translation (`translateWithCloudAPI`)
 * - Numbered batch translation (`translateBatchWithCloudAPI`)
 * - Semantic re-segmentation + translation (`translateResegmentedBatchWithCloudAPI`)
 * - Streaming utterance dispatch (`dispatchTranslation`)
 */
import { MODEL_DEFAULTS, MODEL_PRESETS } from "../shared/config-store.ts";
import {
  isBrowserMtPreset,
  mergeSubtitleSpansForMt,
  translateBatchWithBrowserMt,
} from "./browser-mt.ts";
import { readHttpErrorDetail, resolveHttp, type HttpTransport } from "./http.ts";
import {
  alignResegmentedCues, coversTranscript,
  alignTextCuesWithPauses,
  isMostlyChineseText,
  parseBatchTranslationResponse,
  parseResegmentedBatchResponse,
  parseSegmentOnlyResponse,
  splitLongCueWithPauses,
  type PipelineCue,
} from "../shared/subtitle-pipeline.ts";
import type { ReasoningEffort, RuntimeCloudConfig, StreamEvent } from "../shared/types.ts";
import {
  batchSystemPrompt,
  buildImmutableSystemPrompt,
  formatUserUtterance,
  isModernReasoningModel,
  resegmentSystemPrompt,
  sanitizeTranslationText,
  segmentOnlySystemPrompt,
  stableHash,
} from "./prompts.ts";

const CACHE_EPOCH_MAX_TURNS = 28;
const CACHE_EPOCH_KEEP_TAIL = 4;

export interface HistoryTurn {
  userContent: string;
  assistantContent: string;
}

export interface UsageStats {
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  totalTokens: number;
  hitRate: number;
}

export interface TranslationTrace {
  model: string;
  promptCacheKey: string;
  systemPrompt: string;
  contextHistory: { role: string; content: string }[];
  input: string;
  rawOutput: string;
  usage: UsageStats | null;
  usedFallback?: boolean;
  parseError?: string;
  parsedOutput?: unknown;
}

export class CachedTranslationHistory {
  turns: HistoryTurn[] = [];
  epochId = 1;
  controller = new AbortController();

  clear(): void {
    this.turns = [];
    this.epochId += 1;
    this.controller.abort();
    this.controller = new AbortController();
  }

  snapshot(): HistoryTurn[] {
    return this.turns.slice();
  }

  record(userContent: string, assistantContent: string): void {
    if (!userContent || !assistantContent) return;
    this.turns.push({ userContent, assistantContent });
    if (this.turns.length >= CACHE_EPOCH_MAX_TURNS) {
      this.turns = this.turns.slice(-CACHE_EPOCH_KEEP_TAIL);
    }
  }
}

async function readApiErrorDetail(resp: Response): Promise<string> {
  return readHttpErrorDetail(resp, 140);
}

function parseWebpageBatchJson(rawOutput: string): { id: number; zh: string }[] {
  const cleaned = String(rawOutput || "")
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  const tryParse = (src: string): unknown => {
    try {
      return JSON.parse(src);
    } catch {
      return null;
    }
  };

  let parsed = tryParse(cleaned);
  if (parsed == null) {
    const objStart = cleaned.indexOf("{");
    const objEnd = cleaned.lastIndexOf("}");
    if (objStart >= 0 && objEnd > objStart) {
      parsed = tryParse(cleaned.slice(objStart, objEnd + 1));
    }
  }
  if (parsed == null) {
    const arrStart = cleaned.indexOf("[");
    const arrEnd = cleaned.lastIndexOf("]");
    if (arrStart >= 0 && arrEnd > arrStart) {
      parsed = tryParse(cleaned.slice(arrStart, arrEnd + 1));
    }
  }

  const rows = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { items?: unknown[] } | null)?.items)
      ? (parsed as { items: unknown[] }).items
      : [];

  const byId = new Map<number, string>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const id = Number(r.id);
    const zh = sanitizeTranslationText(String(r.t ?? r.zh ?? r.translation ?? r.text ?? ""));
    if (Number.isInteger(id) && zh) byId.set(id, zh);
  }
  if (byId.size > 0) {
    return [...byId.entries()].map(([id, zh]) => ({ id, zh }));
  }

  // Salvage individual valid JSON item objects when a long batch response was truncated or had one malformed entry
  const itemRe = /\{\s*"id"\s*:\s*"?(\d+)"?\s*,\s*"(?:t|zh|translation|text)"\s*:\s*"((?:\\.|[^"\\])*)"\s*\}/g;
  let m: RegExpExecArray | null;
  while ((m = itemRe.exec(cleaned)) !== null) {
    const id = Number(m[1]);
    try {
      const decoded = JSON.parse(`"${m[2]}"`) as string;
      const zh = sanitizeTranslationText(decoded);
      if (Number.isInteger(id) && zh) byId.set(id, zh);
    } catch {}
  }
  return [...byId.entries()].map(([id, zh]) => ({ id, zh }));
}

export function applyReasoningParams(
  body: Record<string, unknown>,
  model: string,
  baseMaxTokens: number,
  configuredEffort?: string
): void {
  const lower = model.toLowerCase();
  const effort = (configuredEffort || "none").toLowerCase();
  const isGpt5Plus = lower.startsWith("gpt-6") || lower.startsWith("gpt-5");
  const isOSeries = /^o[134](?:$|-)/.test(lower);
  const thinkingOn = effort !== "none";

  if (isModernReasoningModel(model)) {
    body.max_completion_tokens = thinkingOn ? Math.max(baseMaxTokens, 2048) + 2048 : baseMaxTokens;
    if (isGpt5Plus) {
      if (["none", "minimal", "low", "medium", "high"].includes(effort)) {
        body.reasoning_effort = effort;
      }
    } else if (isOSeries) {
      if (["low", "medium", "high"].includes(effort)) {
        body.reasoning_effort = effort;
      } else if (effort === "minimal") {
        body.reasoning_effort = "low";
      }
    }
  } else {
    body.max_tokens = baseMaxTokens;
    body.temperature = 0.2;
  }
}

export interface ResolvedBatchConfig {
  config: Partial<RuntimeCloudConfig>;
  isFastPath: boolean;
  swappedModel: boolean;
  model: string;
  reasoningEffort: ReasoningEffort;
}

/**
 * Resolves the effective translation model and reasoning effort for a batch.
 * On startup / seek / urgent catch-up (`fast: true`), forces non-thinking mode
 * (`reasoningEffort: "none"`) and switches OpenAI requests to the lightweight
 * fast model (default `gpt-6-luna`) to minimize first-subtitle latency.
 */
export function resolveBatchTranslationConfig(
  config: Partial<RuntimeCloudConfig>,
  fast = false
): ResolvedBatchConfig {
  const primaryModel = (config.translationModel || MODEL_DEFAULTS.translationModel).trim();
  const primaryEffort = (config.reasoningEffort || "none") as ReasoningEffort;
  if (!fast || isBrowserMtPreset(config.translationPreset)) {
    return {
      config,
      isFastPath: Boolean(fast),
      swappedModel: false,
      model: primaryModel,
      reasoningEffort: isBrowserMtPreset(config.translationPreset) ? "none" : primaryEffort,
    };
  }
  const baseUrl = (config.translationBaseUrl || MODEL_PRESETS.openai.baseUrl).toLowerCase();
  const isOpenAI = config.translationPreset === "openai" || baseUrl.includes("api.openai.com");
  const defaultFast = MODEL_DEFAULTS.fastTranslationModel;
  const configuredFast = (config.fastTranslationModel ?? defaultFast).trim();
  const fastLower = configuredFast.toLowerCase();
  if (fastLower === "google" || fastLower === "google-translate") {
    return {
      config: {
        ...config,
        translationPreset: "google",
        translationBaseUrl: MODEL_PRESETS.google.baseUrl,
        translationModel: MODEL_PRESETS.google.model,
        reasoningEffort: "none",
      },
      isFastPath: true,
      swappedModel: true,
      model: MODEL_PRESETS.google.model,
      reasoningEffort: "none",
    };
  }
  if (fastLower === "microsoft" || fastLower === "microsoft-edge-translate" || fastLower === "edge") {
    return {
      config: {
        ...config,
        translationPreset: "microsoft",
        translationBaseUrl: MODEL_PRESETS.microsoft.baseUrl,
        translationModel: MODEL_PRESETS.microsoft.model,
        reasoningEffort: "none",
      },
      isFastPath: true,
      swappedModel: true,
      model: MODEL_PRESETS.microsoft.model,
      reasoningEffort: "none",
    };
  }
  const canSwap =
    Boolean(configuredFast) &&
    (isOpenAI || (config.translationPreset === "custom" && configuredFast !== defaultFast));
  const fastModel = canSwap ? configuredFast : primaryModel;
  return {
    config: {
      ...config,
      translationModel: fastModel,
      reasoningEffort: "none",
    },
    isFastPath: true,
    swappedModel: fastModel !== primaryModel,
    model: fastModel,
    reasoningEffort: "none",
  };
}

export async function translateWithCloudAPI(params: {
  text: string;
  speaker?: string;
  config: Partial<RuntimeCloudConfig>;
  history?: (HistoryTurn | [string, string])[];
  onDelta?: ((partialZh: string) => void) | null;
  onUsage?: ((stats: UsageStats) => void) | null;
  signal?: AbortSignal | null;
  batch?: boolean | "resegment" | "segment";
  http?: HttpTransport;
}): Promise<{ translation: string; userContent: string; latencyMs: number; trace: TranslationTrace }> {
  const {
    text,
    speaker = "",
    config,
    history = [],
    onDelta = null,
    onUsage = null,
    signal = null,
    batch = false,
    http,
  } = params;

  const baseUrl = (config.translationBaseUrl || MODEL_PRESETS.openai.baseUrl).replace(/\/+$/, "");
  const model = (config.translationModel || MODEL_DEFAULTS.translationModel).trim();

  if (isBrowserMtPreset(config.translationPreset)) {
    const t0 = performance.now();
    const userContent = formatUserUtterance(text, speaker);
    const [translated] = await translateBatchWithBrowserMt(config.translationPreset, [text], {
      sourceLanguage: config.sourceLanguage,
      baseUrl: config.translationBaseUrl || MODEL_PRESETS[config.translationPreset].baseUrl,
      signal,
      http,
    });
    const cleaned = sanitizeTranslationText(translated || "");
    if (!cleaned && !batch) {
      throw new Error(`免费翻译返回空内容 (${model})`);
    }
    if (onDelta && cleaned) onDelta(cleaned);
    return {
      translation: cleaned,
      userContent,
      latencyMs: Math.round(performance.now() - t0),
      trace: {
        model: MODEL_PRESETS[config.translationPreset].model,
        promptCacheKey: "",
        systemPrompt: `[${config.translationPreset} built-in translator]`,
        contextHistory: [],
        input: userContent,
        rawOutput: cleaned,
        usage: null,
      },
    };
  }

  const apiKey = (
    config.translationApiKey ||
    (config.translationPreset === "openai"
      ? config.openaiAsrApiKey
      : "") ||
    ""
  ).trim();

  if (!apiKey && !baseUrl.includes("127.0.0.1") && !baseUrl.includes("localhost")) {
    throw new Error("未配置翻译 API Key，请在插件面板中填写 OpenAI 或 ChatECNU Key。");
  }

  const systemPrompt =
    batch === "resegment"
      ? resegmentSystemPrompt(config)
      : batch === "segment"
        ? segmentOnlySystemPrompt(config)
        : batch
          ? batchSystemPrompt(config)
          : buildImmutableSystemPrompt(config);
  const messages: { role: string; content: string }[] = [{ role: "system", content: systemPrompt }];

  for (const item of history) {
    if (Array.isArray(item)) {
      messages.push({ role: "user", content: item[0] });
      messages.push({ role: "assistant", content: item[1] });
    } else if (item && item.userContent && item.assistantContent) {
      messages.push({ role: "user", content: item.userContent });
      messages.push({ role: "assistant", content: item.assistantContent });
    }
  }

  const userContent = formatUserUtterance(text, speaker);
  messages.push({ role: "user", content: userContent });

  const isOpenAIEndpoint = baseUrl.includes("api.openai.com");
  const isStreaming = Boolean(onDelta);

  const body: Record<string, unknown> = {
    model,
    messages,
    stream: isStreaming,
  };

  if (isOpenAIEndpoint) {
    body.prompt_cache_key = `pansub-imm-${stableHash(model + "|" + systemPrompt)}`;
    if (isStreaming) {
      body.stream_options = { include_usage: true };
    }
  }

  applyReasoningParams(
    body,
    model,
    batch === "resegment" ? 4096 : batch ? 2048 : 256,
    config.reasoningEffort
  );

  const t0 = performance.now();
  const resp = await resolveHttp(http)(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey || "local"}`,
    },
    body: JSON.stringify(body),
    signal: signal ?? undefined,
  });

  if (!resp.ok) {
    const detail = await readApiErrorDetail(resp);
    throw new Error(`HTTP ${resp.status} (${model})${detail ? `: ${detail}` : ""}`);
  }

  let lastUsage: UsageStats | null = null;
  const reportUsage = (usage: Record<string, unknown> | undefined) => {
    if (!usage) return;
    const promptTokens = Number(usage.prompt_tokens || 0);
    const details = usage.prompt_tokens_details as { cached_tokens?: number } | undefined;
    const cachedTokens = Number(details?.cached_tokens || 0);
    const completionTokens = Number(usage.completion_tokens || 0);
    const totalTokens = Number(usage.total_tokens || promptTokens + completionTokens);
    if (promptTokens > 0 || completionTokens > 0) {
      lastUsage = {
        promptTokens,
        cachedTokens,
        completionTokens,
        totalTokens,
        hitRate: promptTokens > 0 ? Math.round((cachedTokens / promptTokens) * 100) : 0,
      };
      if (onUsage && promptTokens > 0) {
        onUsage(lastUsage);
      }
    }
  };

  const buildTrace = (rawOutput: string): TranslationTrace => ({
    model,
    promptCacheKey: String(body.prompt_cache_key || ""),
    systemPrompt,
    contextHistory: messages.slice(1, -1),
    input: userContent,
    rawOutput: String(rawOutput || ""),
    usage: lastUsage,
  });

  const contentType = (resp.headers.get("content-type") || "").toLowerCase();
  if (!isStreaming || contentType.includes("application/json")) {
    const data = (await resp.json()) as {
      usage?: Record<string, unknown>;
      choices?: { message?: { content?: string } }[];
    };
    reportUsage(data?.usage);
    const content = data?.choices?.[0]?.message?.content || "";
    const cleaned = sanitizeTranslationText(content);
    if (!cleaned && !batch) {
      throw new Error(`翻译接口返回空内容 (${model})`);
    }
    return {
      translation: cleaned,
      userContent,
      latencyMs: Math.round(performance.now() - t0),
      trace: buildTrace(content),
    };
  }

  const reader = resp.body!.getReader();
  const decoder = new TextDecoder("utf-8");
  let sseBuffer = "";
  let accumulated = "";

  const processSseLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    try {
      const parsed = JSON.parse(payload) as {
        usage?: Record<string, unknown>;
        choices?: { delta?: { content?: string } }[];
      };
      if (parsed?.usage) reportUsage(parsed.usage);
      const delta = parsed?.choices?.[0]?.delta?.content;
      if (delta) {
        accumulated += delta;
        onDelta!(sanitizeTranslationText(accumulated));
      }
    } catch {}
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    sseBuffer += decoder.decode(value, { stream: true });

    let lineEnd: number;
    while ((lineEnd = sseBuffer.indexOf("\n")) !== -1) {
      const line = sseBuffer.slice(0, lineEnd);
      sseBuffer = sseBuffer.slice(lineEnd + 1);
      processSseLine(line);
    }
  }
  sseBuffer += decoder.decode();
  if (sseBuffer.trim()) {
    for (const trailing of sseBuffer.split("\n")) processSseLine(trailing);
  }

  const finalTranslation = sanitizeTranslationText(accumulated);
  if (!finalTranslation) {
    return translateWithCloudAPI({
      text,
      speaker,
      config,
      history,
      onDelta: null,
      onUsage,
      signal,
    });
  }

  return {
    translation: finalTranslation,
    userContent,
    latencyMs: Math.round(performance.now() - t0),
    trace: buildTrace(accumulated),
  };
}

/**
 * Fast AI semantic segmentation without translation (for Chinese talking-head videos,
 * original-only mode, or pre-segmenting before Google/Microsoft MT).
 * Uses fast non-thinking model (default `gpt-6-luna`), and automatically falls back
 * to punctuation + conjunction + PCM pause-valley splitting when keyless or on error.
 */
export async function segmentOnlyWithCloudAPI(params: {
  spans: PipelineCue[];
  preview?: PipelineCue[];
  config: Partial<RuntimeCloudConfig>;
  pauses?: readonly number[];
  alreadyChinese?: boolean;
  signal?: AbortSignal | null;
  http?: HttpTransport;
}): Promise<{ cues: PipelineCue[]; latencyMs: number; model: string; usedAi: boolean; trace: TranslationTrace | null }> {
  const { spans, preview = [], config, pauses, alreadyChinese = false, signal, http } = params;
  const start = Date.now();
  const localFallback = () => {
    const cues = spans.flatMap((s) =>
      splitLongCueWithPauses(
        { ...s, translation: "", alreadyChinese, needsTranslation: false },
        pauses,
        { maxCjkChars: 22, maxLatinChars: 76, maxDurationSec: 5.2 }
      )
    );
    return {
      cues,
      latencyMs: Date.now() - start,
      model: "local-pause-splitter",
      usedAi: false,
      trace: null,
    };
  };

  let segCfg: Partial<RuntimeCloudConfig> | null = null;
  if (isBrowserMtPreset(config.translationPreset)) {
    if (config.openaiAsrApiKey) {
      segCfg = {
        ...config,
        translationPreset: "openai",
        translationBaseUrl: config.openaiAsrBaseUrl || MODEL_PRESETS.openai.baseUrl,
        translationApiKey: config.openaiAsrApiKey,
        translationModel: (config.fastTranslationModel || MODEL_DEFAULTS.fastTranslationModel).trim() || MODEL_DEFAULTS.fastTranslationModel,
        reasoningEffort: "none",
      };
    }
  } else {
    const resolved = resolveBatchTranslationConfig(config, true);
    const baseUrl = (resolved.config.translationBaseUrl || MODEL_PRESETS.openai.baseUrl).toLowerCase();
    const isLocal = baseUrl.includes("127.0.0.1") || baseUrl.includes("localhost");
    const hasKey = Boolean(
      resolved.config.translationApiKey ||
        (resolved.config.translationPreset === "openai" ? resolved.config.openaiAsrApiKey : "")
    );
    if (isLocal || hasKey) {
      segCfg = resolved.config;
    }
  }

  if (!segCfg) return localFallback();

  let lastSpk = "";
  const joinedText = spans
    .map((s) => {
      const t = String(s.text || "").trim();
      if (!t) return "";
      const spk = String(s.speaker || "").trim();
      if (spk && spk !== lastSpk) {
        lastSpk = spk;
        return `[说话人${spk}] ${t}`;
      }
      return t;
    })
    .filter(Boolean)
    .join(spans.some((s) => s.speaker) ? "\n" : " ")
    .replace(/[ \t]+/g, " ")
    .trim();
  const lines = ["【本段】", joinedText];
  if (preview.length) {
    lines.push(
      "【下文参考，无需输出】",
      preview
        .slice(0, 6)
        .map((s) => String(s.text || "").trim())
        .filter(Boolean)
        .join(" ")
    );
  }
  const text = lines.join("\n");
  try {
    const res = await translateWithCloudAPI({
      text,
      batch: "segment",
      config: segCfg,
      signal,
      http,
    });
    const parsed = parseSegmentOnlyResponse(res.translation);
    const aligned = alignTextCuesWithPauses(spans, parsed, pauses, alreadyChinese);
    if (!aligned.length) throw new Error("AI 断句对齐失败");
    const cues = aligned.flatMap((c) =>
      splitLongCueWithPauses(c, pauses, { maxCjkChars: 26, maxLatinChars: 88, maxDurationSec: 6.0 })
    );
    signal?.throwIfAborted();
    return {
      cues,
      latencyMs: Date.now() - start,
      model: res.trace.model,
      usedAi: true,
      trace: {
        ...res.trace,
        usedFallback: false,
        parseError: "",
        parsedOutput: cues,
      },
    };
  } catch (err) {
    if ((err as Error)?.name === "AbortError" || signal?.aborted) throw err;
    const fb = localFallback();
    return {
      ...fb,
      trace: {
        model: String(segCfg.translationModel || MODEL_DEFAULTS.fastTranslationModel),
        promptCacheKey: "",
        systemPrompt: segmentOnlySystemPrompt(segCfg),
        contextHistory: [],
        input: text,
        rawOutput: "",
        usage: null,
        usedFallback: true,
        parseError: err instanceof Error ? err.message : String(err),
        parsedOutput: fb.cues,
      },
    };
  }
}

export async function translateResegmentedBatchWithCloudAPI(params: {
  spans: PipelineCue[];
  preview?: PipelineCue[];
  config: Partial<RuntimeCloudConfig>;
  history: CachedTranslationHistory;
  pauses?: readonly number[];
  signal?: AbortSignal | null;
  onUsage?: ((stats: UsageStats) => void) | null;
  http?: HttpTransport;
}): Promise<{ cues: PipelineCue[]; latencyMs: number; trace: TranslationTrace }> {
  const { spans, preview = [], config, history, pauses, signal, onUsage, http } = params;
  const start = Date.now();
  if (isBrowserMtPreset(config.translationPreset)) {
    const mtModel = MODEL_PRESETS[config.translationPreset].model;
    // Keep browser MT 100% free, keyless, and ultra-low latency: use deterministic
    // sentence merging + PCM speech-pause splitting instead of secretly calling OpenAI.
    const merged = mergeSubtitleSpansForMt(spans).flatMap((s) =>
      splitLongCueWithPauses(s, pauses, { maxCjkChars: 22, maxLatinChars: 76, maxDurationSec: 5.2 })
    );
    const toTranslate: { idx: number; text: string }[] = [];
    for (let i = 0; i < merged.length; i++) {
      if (!isMostlyChineseText(merged[i].text, merged[i].language, config.sourceLanguage)) {
        toTranslate.push({ idx: i, text: merged[i].text });
      }
    }
    const translated = toTranslate.length
      ? await translateBatchWithBrowserMt(
          config.translationPreset,
          toTranslate.map((x) => x.text),
          {
            sourceLanguage: config.sourceLanguage,
            baseUrl: config.translationBaseUrl || MODEL_PRESETS[config.translationPreset].baseUrl,
            signal,
            http,
          }
        )
      : [];
    const zhByIdx = new Map<number, string>();
    for (let i = 0; i < toTranslate.length; i++) {
      const cleaned = sanitizeTranslationText(translated[i] || "");
      if (!cleaned) {
        throw new Error(`免费翻译返回缺失译文 (${mtModel})`);
      }
      zhByIdx.set(toTranslate[i].idx, cleaned);
    }
    const cues: PipelineCue[] = merged.flatMap((cue, idx) => {
      const zh = zhByIdx.get(idx);
      const alreadyChinese = !zhByIdx.has(idx);
      const item: PipelineCue = {
        ...cue,
        translation: alreadyChinese ? "" : zh || "",
        alreadyChinese,
        needsTranslation: false,
      };
      return config.aiSegmentationEnabled !== false
        ? splitLongCueWithPauses(item, pauses, { maxCjkChars: 28, maxLatinChars: 96, maxDurationSec: 6.5 })
        : [item];
    });
    signal?.throwIfAborted();
    return {
      cues,
      latencyMs: Date.now() - start,
      trace: {
        model: mtModel,
        promptCacheKey: "",
        systemPrompt: `[${config.translationPreset} built-in translator]`,
        contextHistory: [],
        input: merged.map((m) => m.text).join("\n"),
        rawOutput: cues.map((c) => c.translation || c.text).join("\n"),
        usage: null,
        usedFallback: false,
        parseError: "",
        parsedOutput: cues,
      },
    };
  }
  let lastSpk = "";
  const joinedText = spans
    .map((s) => {
      const t = String(s.text || "").trim();
      if (!t) return "";
      const spk = String(s.speaker || "").trim();
      if (spk && spk !== lastSpk) {
        lastSpk = spk;
        return `[说话人${spk}] ${t}`;
      }
      return t;
    })
    .filter(Boolean)
    .join(spans.some((s) => s.speaker) ? "\n" : " ")
    .replace(/[ \t]+/g, " ")
    .trim();
  const lines = ["【本段】", joinedText];
  if (preview.length) {
    lines.push(
      "【下文参考，无需翻译】",
      preview
        .slice(0, 8)
        .map((s) => String(s.text || "").trim())
        .filter(Boolean)
        .join(" ")
    );
  }
  const text = lines.join("\n");
  const result = await translateWithCloudAPI({
    text,
    batch: "resegment",
    config,
    history: history.snapshot(),
    signal,
    onUsage,
    http,
  });

  let cues: PipelineCue[];
  let usedFallback = false;
  let parseError = "";
  const reusable = new Map<PipelineCue, string>();
  try {
    const parsed = parseResegmentedBatchResponse(result.translation);
    if (
      !coversTranscript(
        spans,
        parsed.map((c) => c.en)
      )
    ) {
      // Reuse one-to-one matches only. Each output row can satisfy a single input turn.
      const remaining = [...parsed];
      const key = (text: string) =>
        text
          .normalize("NFKC")
          .trim()
          .replace(/^(?:-|>>)\s*/, "");
      for (const span of spans) {
        const i = remaining.findIndex(
          (c) => key(c.en) === key(span.text) && (!c.speaker || !span.speaker || c.speaker === span.speaker)
        );
        if (i >= 0) reusable.set(span, remaining.splice(i, 1)[0].zh);
      }
      throw new Error("译文未覆盖所有原句");
    }
    cues = alignResegmentedCues(spans, parsed, pauses);
    if (!cues.length) throw new Error("对齐失败");
    if (config.aiSegmentationEnabled !== false) {
      cues = cues.flatMap((c) =>
        splitLongCueWithPauses(c, pauses, { maxCjkChars: 28, maxLatinChars: 96, maxDurationSec: 6.5 })
      );
    }
  } catch (err) {
    usedFallback = true;
    parseError = err instanceof Error ? err.message : String(err);
    cues = [];
    for (const s of spans) {
      const translated = reusable.get(s);
      const single = translated
        ? { translation: translated }
        : await translateWithCloudAPI({
            text: s.text,
            speaker: s.speaker || "",
            config,
            signal,
            onUsage,
            http,
            history: cues.slice(-4).map((c) => ({ userContent: c.text, assistantContent: c.translation || "" })),
          });
      cues.push({
        startSec: s.startSec,
        endSec: s.endSec,
        text: s.text,
        translation: single.translation,
        speaker: s.speaker || "",
        alreadyChinese: false,
        needsTranslation: false,
      });
    }
  }

  signal?.throwIfAborted();
  history.record(
    text,
    JSON.stringify({
      cues: cues.map(({ text: en, translation: zh, speaker }) => (speaker ? { en, zh, speaker } : { en, zh })),
    })
  );
  return {
    cues,
    latencyMs: Date.now() - start,
    trace: {
      ...(result.trace || {}),
      usedFallback,
      parseError,
      parsedOutput: cues,
    },
  };
}

export async function translateBatchWithCloudAPI(params: {
  targets: { id: number | string; text: string; speaker?: string }[];
  preview?: { id?: number | string; text: string; speaker?: string }[];
  config: Partial<RuntimeCloudConfig>;
  history: CachedTranslationHistory;
  signal?: AbortSignal | null;
  onUsage?: ((stats: UsageStats) => void) | null;
  http?: HttpTransport;
}): Promise<{
  items: { id: number | string; zh: string; latencyMs?: number }[];
  latencyMs: number;
  trace: TranslationTrace;
}> {
  const { targets, preview = [], config, history, signal, onUsage, http } = params;
  const start = Date.now();
  if (isBrowserMtPreset(config.translationPreset)) {
    const mtModel = MODEL_PRESETS[config.translationPreset].model;
    const translated = await translateBatchWithBrowserMt(
      config.translationPreset,
      targets.map((t) => t.text),
      {
        sourceLanguage: config.sourceLanguage,
        baseUrl: config.translationBaseUrl || MODEL_PRESETS[config.translationPreset].baseUrl,
        signal,
        http,
      }
    );
    signal?.throwIfAborted();
    const latencyMs = Date.now() - start;
    const items = targets.map((t, i) => {
      const zh = sanitizeTranslationText(translated[i] || "");
      if (!zh && t.text.trim()) {
        throw new Error(`免费翻译返回缺失译文 (${mtModel})`);
      }
      return { id: t.id, zh, latencyMs };
    });
    return {
      items,
      latencyMs,
      trace: {
        model: mtModel,
        promptCacheKey: "",
        systemPrompt: `[${config.translationPreset} built-in translator]`,
        contextHistory: [],
        input: targets.map((t) => `[${t.id}] ${t.text}`).join("\n"),
        rawOutput: items.map((x) => `[${x.id}] ${x.zh}`).join("\n"),
        usage: null,
        usedFallback: false,
        parseError: "",
        parsedOutput: items,
      },
    };
  }
  const lines = targets.map((c) => "[" + c.id + "] " + formatUserUtterance(c.text, c.speaker));
  if (preview.length) lines.push("【下文参考，无需翻译】", ...preview.slice(0, 2).map((c) => c.text));
  const text = "【本批】\n" + lines.join("\n");
  const result = await translateWithCloudAPI({
    text,
    batch: true,
    config,
    history: history.snapshot(),
    signal,
    onUsage,
    http,
  });

  let items: { id: number | string; zh: string; latencyMs?: number }[];
  let usedFallback = false;
  let parseError = "";
  try {
    items = parseBatchTranslationResponse(result.translation, targets);
  } catch (err) {
    usedFallback = true;
    parseError = err instanceof Error ? err.message : String(err);
    items = [];
    for (const cue of targets) {
      const single = await translateWithCloudAPI({
        text: cue.text,
        speaker: cue.speaker,
        config,
        signal,
        onUsage,
        http,
        history: items.map((item, i) => [targets[i].text, item.zh] as [string, string]),
      });
      items.push({ id: cue.id, zh: single.translation, latencyMs: single.latencyMs });
    }
  }
  signal?.throwIfAborted();
  history.record(text, JSON.stringify({ items: items.map(({ id, zh }) => ({ id, zh })) }));
  return {
    items,
    latencyMs: Date.now() - start,
    trace: {
      ...(result.trace || {}),
      usedFallback,
      parseError,
      parsedOutput: items,
    },
  };
}

const WEBPAGE_TRANSLATE_SYSTEM_PROMPT =
  "你是专业双语网页翻译助手。将输入 JSON 数组中的每一段外语网页文本自然、准确地翻译成简体中文。保留代码、人名、产品名、数字与专有名词，严格保留原文的换行符(\\n)和项目符号(-/•/编号)格式使译文与原文逐行对齐，语气符合原文语境（新闻/技术文档/帖子/评论），不要添加额外解释。只输出严格合法的 JSON，格式为 {\"items\":[{\"id\":0,\"t\":\"中文译文\"}]}，必须完整覆盖每个输入 id。";

/**
 * Batch-translate webpage DOM text blocks into Chinese using the user's configured
 * translation provider (OpenAI / ChatECNU / Local / Custom) with prompt caching.
 */
export async function translateWebpageBatchWithCloudAPI(params: {
  items: { id: number; text: string }[];
  config: Partial<RuntimeCloudConfig>;
  signal?: AbortSignal | null;
  http?: HttpTransport;
}): Promise<{
  items: { id: number; zh: string }[];
  latencyMs: number;
  trace: TranslationTrace;
}> {
  const { items, config, signal, http } = params;
  const presetKey = (config.translationPreset || "openai") as keyof typeof MODEL_PRESETS;
  const presetDef = MODEL_PRESETS[presetKey] || MODEL_PRESETS.openai;
  const baseUrl = (config.translationBaseUrl || presetDef.baseUrl).replace(/\/+$/, "");
  const model = (config.translationModel || presetDef.model || MODEL_DEFAULTS.translationModel).trim();

  if (isBrowserMtPreset(config.translationPreset)) {
    const t0 = performance.now();
    const translated = await translateBatchWithBrowserMt(
      config.translationPreset,
      items.map((x) => x.text),
      {
        // Always auto-detect webpage language so video sourceLanguage="zh" never breaks webpage translation
        sourceLanguage: "auto",
        baseUrl: config.translationBaseUrl || MODEL_PRESETS[config.translationPreset].baseUrl,
        signal,
        http,
      }
    );
    const out = items
      .map((x, i) => ({ id: x.id, zh: sanitizeTranslationText(translated[i] || "") }))
      .filter((x) => Boolean(x.zh));
    if (!out.length) {
      throw new Error(`免费翻译返回空内容 (${MODEL_PRESETS[config.translationPreset].model})`);
    }
    return {
      items: out,
      latencyMs: Math.round(performance.now() - t0),
      trace: {
        model: MODEL_PRESETS[config.translationPreset].model,
        promptCacheKey: "",
        systemPrompt: `[${config.translationPreset} built-in translator]`,
        contextHistory: [],
        input: JSON.stringify({ items: items.map((x) => ({ id: x.id, text: x.text })) }),
        rawOutput: JSON.stringify({ items: out }),
        usage: null,
        parsedOutput: out,
      },
    };
  }

  const apiKey = (
    config.translationApiKey ||
    (presetKey === "openai" ? config.openaiAsrApiKey : "") ||
    ""
  ).trim();
  const isLocal = presetKey === "local_kobold" || presetKey === "local_llama";
  if (!isLocal && !apiKey) {
    throw new Error("未配置翻译 API Key，请在插件设置中填写。");
  }

  const glossary = config.glossaryPrompt?.trim()
    ? `\n参考术语表：${config.glossaryPrompt.trim().slice(0, 600)}`
    : "";
  const systemPrompt = WEBPAGE_TRANSLATE_SYSTEM_PROMPT + glossary;

  const sleepWithSignal = (ms: number) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });

  const callBatch = async (
    subItems: { id: number; text: string }[],
    allowRetry429 = true
  ): Promise<{
    rows: { id: number; zh: string }[];
    rawOutput: string;
    userContent: string;
    promptCacheKey: string;
    usage: UsageStats | null;
  }> => {
    const userContent = JSON.stringify({ items: subItems.map((x) => ({ id: x.id, text: x.text })) });
    const body: Record<string, unknown> = {
      model,
      stream: false,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userContent },
      ],
    };
    const isOpenAIHost = baseUrl.includes("api.openai.com");
    if (isOpenAIHost) {
      body.prompt_cache_key = `pansub-web-${stableHash(model + "|" + systemPrompt)}`;
      body.response_format = { type: "json_object" };
    }
    const tokenBudget = Math.max(3072, Math.min(8192, Math.ceil(userContent.length * 1.8)));
    applyReasoningParams(body, model, tokenBudget, config.reasoningEffort);

    const resp = await resolveHttp(http)(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey || "local"}`,
      },
      body: JSON.stringify(body),
      signal: signal ?? undefined,
    });
    if ((resp.status === 429 || resp.status === 503) && allowRetry429) {
      const retryAfterSec = Number(resp.headers.get("retry-after"));
      const delayMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? Math.min(4000, Math.round(retryAfterSec * 1000))
        : 1500;
      await sleepWithSignal(delayMs);
      return callBatch(subItems, false);
    }
    if (!resp.ok) {
      const detail = await readApiErrorDetail(resp);
      throw new Error(`HTTP ${resp.status} (${model})${detail ? `: ${detail}` : ""}`);
    }
    const data = (await resp.json()) as {
      usage?: Record<string, unknown>;
      choices?: { message?: { content?: string } }[];
    };
    const rawOutput = String(data?.choices?.[0]?.message?.content || "");
    const parsedRows = parseWebpageBatchJson(rawOutput);
    const promptTokens = Number(data?.usage?.prompt_tokens || 0);
    const cachedTokens = Number(
      (data?.usage?.prompt_tokens_details as { cached_tokens?: number } | undefined)?.cached_tokens || 0
    );
    const completionTokens = Number(data?.usage?.completion_tokens || 0);
    const usage: UsageStats | null =
      promptTokens > 0 || completionTokens > 0
        ? {
            promptTokens,
            cachedTokens,
            completionTokens,
            totalTokens: Number(data?.usage?.total_tokens || promptTokens + completionTokens),
            hitRate: promptTokens > 0 ? Math.round((cachedTokens / promptTokens) * 100) : 0,
          }
        : null;
    return {
      rows: parsedRows,
      rawOutput,
      userContent,
      promptCacheKey: String(body.prompt_cache_key || ""),
      usage,
    };
  };

  const t0 = performance.now();
  const primary = await callBatch(items);
  signal?.throwIfAborted();
  const byId = new Map<number, string>(primary.rows.map((r) => [r.id, r.zh]));

  // Automatically retry missing items once (e.g. LLM skipped a short/emoji tweet or truncated the tail)
  const missing = items.filter((it) => !byId.has(it.id));
  if (missing.length > 0 && items.length > 1 && missing.length < items.length) {
    try {
      const retry = await callBatch(missing, false);
      for (const r of retry.rows) {
        if (!byId.has(r.id) && r.zh) byId.set(r.id, r.zh);
      }
    } catch (err) {
      signal?.throwIfAborted();
      if ((err as Error)?.name === "AbortError") throw err;
    }
  }

  signal?.throwIfAborted();
  const mapped = items
    .filter((it) => byId.has(it.id))
    .map((it) => ({ id: it.id, zh: byId.get(it.id)! }));
  if (!mapped.length) {
    throw new Error(`网页批量翻译返回格式异常 (${model})`);
  }

  return {
    items: mapped,
    latencyMs: Math.round(performance.now() - t0),
    trace: {
      model,
      promptCacheKey: primary.promptCacheKey,
      systemPrompt,
      contextHistory: [],
      input: primary.userContent,
      rawOutput: primary.rawOutput,
      parsedOutput: mapped,
      usage: primary.usage,
    },
  };
}

export function dispatchTranslation(params: {
  segId: number;
  speechStartMs: number;
  speechEndMs: number;
  asrDoneMs: number;
  text: string;
  speaker?: string;
  detectedLang: string;
  config: Partial<RuntimeCloudConfig>;
  historyManager: CachedTranslationHistory;
  signal: AbortSignal;
  isClosed: () => boolean;
  emit: (event: StreamEvent) => void;
}): void {
  const {
    segId,
    speechStartMs,
    speechEndMs,
    asrDoneMs,
    text,
    speaker = "",
    detectedLang,
    config,
    historyManager,
    signal,
    isClosed,
    emit,
  } = params;

  const translationEnabled = config.translationEnabled !== false;
  const alreadyChinese = isMostlyChineseText(text, detectedLang, config.sourceLanguage);
  const needsTranslation = translationEnabled && !alreadyChinese;

  const timing = {
    speech_start_ms: speechStartMs,
    speech_end_ms: speechEndMs,
    asr_done_ms: asrDoneMs,
    asr_ms: asrDoneMs - speechEndMs,
  };
  let firstDeltaMs: number | undefined;

  function finish(translation: string, skipped: boolean): void {
    const done = skipped ? asrDoneMs : Math.max(Date.now(), firstDeltaMs ?? asrDoneMs);
    emit({
      type: "translation_final",
      id: segId,
      translation,
      skipped,
      ...timing,
      trans_first_delta_ms: firstDeltaMs ?? done,
      trans_done_ms: done,
      latency_ms: done - asrDoneMs,
      e2e_from_start_ms: done - speechStartMs,
      e2e_from_end_ms: done - speechEndMs,
    });
  }

  emit({
    type: "final",
    ...timing,
    id: segId,
    text,
    speaker: speaker || "",
    language: detectedLang,
    already_chinese: alreadyChinese,
    needs_translation: needsTranslation,
    timestamp: Date.now() / 1000,
  });

  if (!needsTranslation) {
    if (alreadyChinese && translationEnabled) {
      historyManager.record(formatUserUtterance(text, speaker), text);
    }
    finish(alreadyChinese ? text : "", true);
    return;
  }

  const epoch = historyManager.epochId;
  const stale = () => isClosed() || epoch !== historyManager.epochId;
  const historySnapshot = historyManager.snapshot();
  translateWithCloudAPI({
    text,
    speaker,
    config,
    history: historySnapshot,
    signal: signal ? AbortSignal.any([signal, historyManager.controller.signal]) : historyManager.controller.signal,
    onDelta: (partialZh) => {
      firstDeltaMs ??= Math.max(asrDoneMs, Date.now());
      if (!stale() && partialZh) {
        emit({
          type: "translation_delta",
          id: segId,
          translation: partialZh,
          is_partial: false,
        });
      }
    },
    onUsage: (stats) => {
      if (!stale()) {
        emit({
          type: "cache_stats",
          prompt_tokens: stats.promptTokens,
          cached_tokens: stats.cachedTokens,
          hit_rate: stats.hitRate,
        });
      }
    },
  })
    .then((tr) => {
      if (stale()) return;
      if (tr.translation) {
        historyManager.record(tr.userContent, tr.translation);
      }
      if (tr.trace) {
        emit({
          type: "llm_trace",
          trace: {
            kind: "single_translate",
            status: "ok",
            durationMs: tr.latencyMs,
            ...tr.trace,
            parsedOutput: tr.translation,
          },
        });
      }
      finish(tr.translation, false);
    })
    .catch((err) => {
      if (!stale() && err?.name !== "AbortError") {
        emit({
          type: "translation_error",
          id: segId,
          message: `翻译失败: ${err?.message || err}`,
        });
      }
    });
}
