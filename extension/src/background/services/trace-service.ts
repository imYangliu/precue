import { broadcastRuntime } from "../../shared/protocol.ts";
import type { TraceRecord } from "../../shared/types.ts";
import { sendDevLog } from "../dev-log.ts";
import { redact, sanitizeLogText } from "../utils.ts";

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

export class TraceService {
  private queue: Promise<unknown> = Promise.resolve();
  private serial = 0;
  private memTraces: TraceRecord[] | null = null;
  private memPrompts: Record<string, string> | null = null;

  private async ensureLoaded(): Promise<{ traces: TraceRecord[]; prompts: Record<string, string> }> {
    if (this.memTraces && this.memPrompts) {
      return { traces: this.memTraces, prompts: this.memPrompts };
    }
    const saved = scrub(await chrome.storage.local.get(["llmTraces", "llmPrompts"]));
    this.memTraces = Array.isArray(saved.llmTraces)
      ? (saved.llmTraces as TraceRecord[]).slice(-TRACE_LIMIT)
      : [];
    this.memPrompts =
      saved.llmPrompts && typeof saved.llmPrompts === "object"
        ? { ...(saved.llmPrompts as Record<string, string>) }
        : {};
    return { traces: this.memTraces, prompts: this.memPrompts };
  }

  record(raw: Record<string, unknown>): Promise<TraceRecord> {
    raw = scrub(raw);
    const next = this.queue.catch(() => {}).then(async () => {
      const { traces, prompts } = await this.ensureLoaded();
      if (traces.length >= TRACE_LIMIT) {
        traces.splice(0, traces.length - (TRACE_LIMIT - 1));
      }

      let systemPromptHash = "";
      if (raw.systemPrompt) {
        systemPromptHash = promptHash(String(raw.systemPrompt));
        prompts[systemPromptHash] = String(raw.systemPrompt);
      }

      const rawHistory = Array.isArray(raw.contextHistory)
        ? (raw.contextHistory as { role?: unknown; content?: unknown }[]).slice(-MAX_TRACE_HISTORY_ITEMS)
        : [];
      const entry: TraceRecord = {
        id: `tr_${Date.now().toString(36)}_${++this.serial}`,
        ts: Number(raw.ts) || Date.now(),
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

      traces.push(entry);
      while (traces.length > 1 && approxBytes(traces) > MAX_TRACE_BYTES) {
        traces.shift();
      }
      const liveHashes = new Set(traces.map((t) => t.systemPromptHash).filter(Boolean));
      for (const k of Object.keys(prompts)) {
        if (!liveHashes.has(k)) delete prompts[k];
      }

      try {
        await chrome.storage.local.set({ llmTraces: traces, llmPrompts: prompts });
      } catch {
        // Storage quota safety: shed oldest half of traces so config/cache writes never fail
        if (traces.length > 4) {
          traces.splice(0, Math.floor(traces.length / 2));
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

  async getAll(): Promise<{ ok: true; traces: TraceRecord[]; prompts: Record<string, string> }> {
    const res = scrub(await chrome.storage.local.get(["llmTraces", "llmPrompts"]));
    return {
      ok: true,
      traces: Array.isArray(res?.llmTraces) ? (res.llmTraces as TraceRecord[]) : [],
      prompts: (res?.llmPrompts as Record<string, string>) || {},
    };
  }

  clear(): Promise<{ ok: true }> {
    const next = this.queue.catch(() => {}).then(async () => {
      this.memTraces = [];
      this.memPrompts = {};
      await chrome.storage.local.set({ llmTraces: [], llmPrompts: {} });
      broadcastRuntime({ type: "TRACES_CLEARED" });
      return { ok: true as const };
    });
    this.queue = next;
    return next;
  }
}
