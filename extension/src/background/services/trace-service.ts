import { cachePageUrl } from "../../adapters/dom.ts";
import { broadcastRuntime } from "../../shared/protocol.ts";
import type { TraceRecord } from "../../shared/types.ts";
import { sendDevLog } from "../dev-log.ts";
import { redact, sanitizeLogText } from "../utils.ts";

const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TRACE_LIMIT = 120;
const MAX_TRACE_BYTES = 1_500_000;
const MAX_TRACE_FIELD_CHARS = 4000;
const MAX_TRACE_HISTORY_ITEMS = 8; // last 4 turns (user + assistant)

function capStr(s: string): string {
  return s.length > MAX_TRACE_FIELD_CHARS ? `${s.slice(0, MAX_TRACE_FIELD_CHARS)}…` : s;
}

function approxBytes(val: unknown): number {
  return new TextEncoder().encode(JSON.stringify(val)).byteLength;
}

function scrub<T>(data: T): T {
  return JSON.parse(JSON.stringify(data, (key, val) => {
    if (/(?:api[_-]?key|authorization|password|secret|access[_-]?token|^token$|cookie)/i.test(key)) return "***";
    if (typeof val === "string" && /^(?:url|videoId|pageUrl)$/i.test(key) && /^https?:\/\//i.test(val)) {
      return cachePageUrl(val);
    }
    return typeof val === "string" ? redact(val) : val;
  }));
}

function promptHash(str: string): string {
  let h = 2166136261;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return "p_" + (h >>> 0).toString(36) + "_" + s.length;
}

// Do not copy arbitrary metadata, error messages or nested objects in statistics mode.
function statistics(row: TraceRecord): TraceRecord {
  const meta = Object.fromEntries(Object.entries(row.meta || {}).filter(([key, value]) =>
    (["audioSec", "pcmBytes", "bytes", "attemptCount", "outputCueCount", "modelFallback", "parseFallback",
      "inputCount", "outputCount", "cueCount"].includes(key) && ["number", "boolean"].includes(typeof value)) ||
    (["requestedModel", "effectiveModel"].includes(key) && typeof value === "string")));
  const usage = row.usage && Object.fromEntries(Object.entries(row.usage).filter(([, v]) => typeof v === "number"));
  return {
    id: row.id, ts: row.ts, kind: row.kind, status: row.status, model: row.model, durationMs: row.durationMs,
    usage, meta, promptCacheKey: "", systemPromptHash: "", contextHistory: [],
    input: "", rawOutput: "", parsedOutput: null, error: "",
  };
}

function prunePrompts(traces: TraceRecord[], prompts: Record<string, string>) {
  const hashes = new Set(traces.map(t => t.systemPromptHash).filter(Boolean));
  for (const key of Object.keys(prompts)) if (!hashes.has(key)) delete prompts[key];
}

export class TraceService {
  private queue: Promise<unknown> = Promise.resolve();
  private serial = 0;

  private async read(checkDirty = false) {
    const saved = await chrome.storage.local.get(["llmTraces", "llmPrompts", "configStore"]);
    const bodyEnabled = saved.configStore?.traceBodyEnabled === true;
    const rows: TraceRecord[] = Array.isArray(saved.llmTraces) ? saved.llmTraces : [];
    const now = Date.now();
    const live = rows.filter(t => t && t.ts > now - TTL_MS && t.ts <= now).slice(-TRACE_LIMIT);
    const traces = bodyEnabled ? scrub(live) : live.map(statistics);
    const prompts: Record<string, string> = bodyEnabled ? scrub(saved.llmPrompts || {}) : {};
    prunePrompts(traces, prompts);
    const dirty = checkDirty && (JSON.stringify(rows) !== JSON.stringify(traces) ||
      JSON.stringify(saved.llmPrompts || {}) !== JSON.stringify(prompts));
    return { traces, prompts, bodyEnabled, dirty };
  }

  record(raw: Record<string, unknown>): Promise<TraceRecord> {
    raw = scrub(raw);
    const next = this.queue.catch(() => {}).then(async () => {
      const { traces, prompts, bodyEnabled } = await this.read();
      if (traces.length >= TRACE_LIMIT) {
        traces.splice(0, traces.length - (TRACE_LIMIT - 1));
      }

      let systemPromptHash = "";
      if (bodyEnabled && raw.systemPrompt) {
        systemPromptHash = promptHash(String(raw.systemPrompt));
        prompts[systemPromptHash] = String(raw.systemPrompt);
      }

      const rawHistory = Array.isArray(raw.contextHistory)
        ? (raw.contextHistory as { role?: unknown; content?: unknown }[]).slice(-MAX_TRACE_HISTORY_ITEMS)
        : [];
      const record: TraceRecord = {
        id: `tr_${Date.now().toString(36)}_${++this.serial}`,
        ts: Date.now(),
        kind: String(raw.kind || "unknown"),
        status: String(raw.status || "ok"),
        model: String(raw.model || ""),
        durationMs: Math.max(0, Math.round(Number(raw.durationMs) || 0)),
        meta: (raw.meta as Record<string, unknown>) || {},
        usage: (raw.usage as Record<string, unknown> | null) || null,
        promptCacheKey: String(raw.promptCacheKey || ""),
        systemPromptHash,
        contextHistory: rawHistory.map((m) => ({
          role: String(m.role || ""),
          content: capStr(String(m.content || "")),
        })),
        input: typeof raw.input === "string" ? capStr(raw.input) : raw.input ?? "",
        rawOutput: typeof raw.rawOutput === "string" ? capStr(raw.rawOutput) : "",
        parsedOutput: raw.parsedOutput ?? null,
        error: raw.error ? sanitizeLogText(raw.error) : "",
      };

      const entry = bodyEnabled ? record : statistics(record);
      traces.push(entry);
      while (traces.length > 1 && approxBytes(traces) > MAX_TRACE_BYTES) {
        traces.shift();
      }
      prunePrompts(traces, prompts);

      try {
        await chrome.storage.local.set({ llmTraces: traces, llmPrompts: prompts });
      } catch {
        // Storage quota safety: shed oldest half of traces so config/cache writes never fail
        if (traces.length > 4) {
          traces.splice(0, Math.floor(traces.length / 2));
          prunePrompts(traces, prompts);
          await chrome.storage.local.set({ llmTraces: traces, llmPrompts: prompts }).catch(() => {});
        }
      }
      sendDevLog({
        kind: "trace",
        ts: entry.ts,
        traceKind: entry.kind,
        status: entry.status,
        model: entry.model,
        durationMs: entry.durationMs,
        meta: entry.meta,
        error: entry.error,
      });
      broadcastRuntime({
        type: "TRACE_ADDED",
        trace: entry,
        systemPrompt: systemPromptHash ? prompts[systemPromptHash] : "",
      });
      return entry;
    });
    this.queue = next;
    return next;
  }

  getAll() {
    const next = this.queue.catch(() => {}).then(async () => {
      const { traces, prompts, bodyEnabled, dirty } = await this.read(true);
      if (dirty) await chrome.storage.local.set({ llmTraces: traces, llmPrompts: prompts });
      return { ok: true as const, traces, prompts, bodyEnabled };
    });
    this.queue = next;
    return next;
  }

  clear(): Promise<{ ok: true }> {
    const next = this.queue.catch(() => {}).then(async () => {
      await chrome.storage.local.set({ llmTraces: [], llmPrompts: {} });
      broadcastRuntime({ type: "TRACES_CLEARED" });
      return { ok: true as const };
    });
    this.queue = next;
    return next;
  }
}
