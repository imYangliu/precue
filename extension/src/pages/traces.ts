import type { TraceRecord } from "../shared/types.ts";

const KIND_LABELS: Record<string, string> = {
  resegment_batch: "语义断句预译",
  batch_translate: "批量预译",
  single_translate: "单句翻译",
  asr_chunk: "MSE ASR 转写",
  realtime_turn: "Realtime 同传",
  tts_dub: "TTS 中文配音",
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const els = {
  kpiTotal: $<HTMLElement>("kpiTotal"),
  kpiAvg: $<HTMLElement>("kpiAvg"),
  kpiCache: $<HTMLElement>("kpiCache"),
  kpiErr: $<HTMLElement>("kpiErr"),
  refreshBtn: $<HTMLButtonElement>("refreshBtn"),
  exportAllBtn: $<HTMLButtonElement>("exportAllBtn"),
  clearBtn: $<HTMLButtonElement>("clearBtn"),
  searchInput: $<HTMLInputElement>("searchInput"),
  filterBar: $<HTMLElement>("filterBar"),
  traceList: $<HTMLElement>("traceList"),
  emptyState: $<HTMLElement>("emptyState"),
  detailView: $<HTMLElement>("detailView"),
  dKindBadge: $<HTMLElement>("dKindBadge"),
  dStatusBadge: $<HTMLElement>("dStatusBadge"),
  dModel: $<HTMLElement>("dModel"),
  dTraceId: $<HTMLElement>("dTraceId"),
  dMetaRow: $<HTMLElement>("dMetaRow"),
  dErrorBanner: $<HTMLElement>("dErrorBanner"),
  copyCurrentJsonBtn: $<HTMLButtonElement>("copyCurrentJsonBtn"),
  tabBar: $<HTMLElement>("tabBar"),
  tabContext: $<HTMLElement>("tabContext"),
  dInput: $<HTMLElement>("dInput"),
  parsedSection: $<HTMLElement>("parsedSection"),
  parsedTitle: $<HTMLElement>("parsedTitle"),
  dParsedTable: $<HTMLElement>("dParsedTable"),
  dRawOutput: $<HTMLElement>("dRawOutput"),
  contextSummary: $<HTMLElement>("contextSummary"),
  dContextList: $<HTMLElement>("dContextList"),
  systemSummary: $<HTMLElement>("systemSummary"),
  dSystemPrompt: $<HTMLElement>("dSystemPrompt"),
  dRawJson: $<HTMLElement>("dRawJson"),
};

let traces: TraceRecord[] = [];
let prompts: Record<string, string> = {};
let selectedId: string | null = null;
let activeFilter = "all";

function fmtTime(ts: number): string {
  const d = new Date(ts || Date.now());
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtSec(sec: number): string {
  if (!Number.isFinite(sec)) return "--:--";
  const m = Math.floor(sec / 60);
  const s = (sec % 60).toFixed(1).padStart(4, "0");
  return `${String(m).padStart(2, "0")}:${s}`;
}

function kindClass(kind: string): string {
  if (kind === "asr_chunk") return "kind-badge asr";
  if (kind === "realtime_turn") return "kind-badge realtime";
  return "kind-badge";
}

function resolveTrace(t: TraceRecord) {
  const systemPrompt = t.systemPromptHash ? prompts[t.systemPromptHash] || "" : "";
  const messages: { role: string; content: string }[] = [];
  if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
  for (const m of t.contextHistory || []) messages.push(m);
  if (typeof t.input === "string" && t.input) messages.push({ role: "user", content: t.input });
  return { ...t, systemPrompt, messages };
}

function matchesFilter(t: TraceRecord): boolean {
  if (activeFilter === "error" && t.status !== "error" && t.status !== "fallback") return false;
  if (activeFilter === "resegment_batch" && t.kind !== "resegment_batch" && t.kind !== "batch_translate") return false;
  if (activeFilter === "asr_chunk" && t.kind !== "asr_chunk") return false;
  if (activeFilter === "other" && !["single_translate", "realtime_turn", "tts_dub"].includes(t.kind)) return false;

  const q = els.searchInput.value.trim().toLowerCase();
  if (!q) return true;
  const hay = [t.model, t.kind, t.input, t.rawOutput, t.error, t.meta?.videoId, JSON.stringify(t.parsedOutput || "")]
    .join(" ")
    .toLowerCase();
  return hay.includes(q);
}

function renderKPIs(): void {
  els.kpiTotal.textContent = String(traces.length);
  const errs = traces.filter((t) => t.status === "error").length;
  els.kpiErr.textContent = String(errs);
  els.kpiErr.style.color = errs ? "#f87171" : "#34d399";

  const durs = traces.map((t) => t.durationMs).filter((v) => v > 0);
  els.kpiAvg.textContent = durs.length ? `${(durs.reduce((a, b) => a + b, 0) / durs.length / 1000).toFixed(2)}s` : "—";

  const hits = traces.map((t) => t.usage?.hitRate).filter((v): v is number => typeof v === "number");
  els.kpiCache.textContent = hits.length ? `${Math.round(hits.reduce((a, b) => a + b, 0) / hits.length)}%` : "—";
}

function renderList(): void {
  const filtered = traces.filter(matchesFilter).slice().reverse();
  els.traceList.innerHTML = "";
  if (!filtered.length) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.style.padding = "20px 10px";
    empty.style.textAlign = "center";
    empty.textContent = traces.length ? "没有匹配的 Trace 记录" : "暂无调用记录，请打开 YouTube 开始识别。";
    els.traceList.appendChild(empty);
    return;
  }

  for (const t of filtered) {
    const row = document.createElement("div");
    row.className = "trace-row" + (t.id === selectedId ? " selected" : "");
    row.onclick = () => {
      selectedId = t.id;
      renderList();
      renderDetail();
    };

    const top = document.createElement("div");
    top.className = "row-top";
    const left = document.createElement("div");
    left.className = "row-left";
    const dot = document.createElement("span");
    dot.className = `dot ${t.status || "ok"}`;
    const badge = document.createElement("span");
    badge.className = kindClass(t.kind);
    badge.textContent = KIND_LABELS[t.kind] || t.kind;
    left.append(dot, badge);

    const time = document.createElement("span");
    time.className = "row-time";
    time.textContent = fmtTime(t.ts);
    top.append(left, time);

    const preview = document.createElement("div");
    preview.className = "row-preview";
    const spanRange = t.meta?.spanRange as [number, number] | undefined;
    const spanTxt = Array.isArray(spanRange) ? `[${fmtSec(spanRange[0])}→${fmtSec(spanRange[1])}] ` : "";
    preview.textContent = t.error
      ? `✕ ${t.error}`
      : `${spanTxt}${String(t.rawOutput || t.input || "").replace(/\s+/g, " ").slice(0, 72)}`;

    const bottom = document.createElement("div");
    bottom.className = "row-bottom";
    const mSpan = document.createElement("span");
    mSpan.textContent = `${t.model || "—"} · ${(t.durationMs / 1000).toFixed(2)}s`;
    bottom.appendChild(mSpan);
    if (typeof t.usage?.hitRate === "number") {
      const cache = document.createElement("span");
      cache.className = "cache-tag";
      cache.textContent = `缓存 ${t.usage.hitRate}%`;
      bottom.appendChild(cache);
    } else if (t.meta?.outputCueCount) {
      const cnt = document.createElement("span");
      cnt.textContent = `${t.meta.outputCueCount} 条字幕`;
      bottom.appendChild(cnt);
    }

    row.append(top, preview, bottom);
    els.traceList.appendChild(row);
  }
}

function renderDetail(): void {
  const raw = traces.find((t) => t.id === selectedId);
  if (!raw) {
    els.emptyState.classList.remove("hidden");
    els.detailView.classList.add("hidden");
    return;
  }
  const t = resolveTrace(raw);
  els.emptyState.classList.add("hidden");
  els.detailView.classList.remove("hidden");

  els.dKindBadge.className = kindClass(t.kind);
  els.dKindBadge.textContent = KIND_LABELS[t.kind] || t.kind;
  els.dStatusBadge.className = `status-badge ${t.status || "ok"}`;
  els.dStatusBadge.textContent = t.status === "ok" ? "成功" : t.status === "fallback" ? "降级成功" : "异常";
  els.dModel.textContent = t.model || "unknown";
  els.dTraceId.textContent = `${t.id} · ${fmtTime(t.ts)}`;

  const spanRange = t.meta?.spanRange as [number, number] | undefined;
  const metaParts = [
    `耗时 ${t.durationMs}ms`,
    t.meta?.source ? `来源 ${t.meta.source}` : "",
    t.meta?.videoId ? `视频 ${t.meta.videoId}` : "",
    Array.isArray(spanRange) ? `时间段 ${fmtSec(spanRange[0])} → ${fmtSec(spanRange[1])}` : "",
    t.usage
      ? `Tokens ${t.usage.promptTokens} in (${t.usage.cachedTokens} cached · ${t.usage.hitRate}%) / ${t.usage.completionTokens} out`
      : "",
    t.contextHistory?.length ? `上下文 ${Math.floor(t.contextHistory.length / 2)} 轮` : "",
    t.promptCacheKey ? `CacheKey ${t.promptCacheKey}` : "",
  ].filter(Boolean);
  els.dMetaRow.textContent = metaParts.join(" · ");

  if (t.error) {
    els.dErrorBanner.textContent = t.error;
    els.dErrorBanner.classList.remove("hidden");
  } else {
    els.dErrorBanner.classList.add("hidden");
  }

  els.dInput.textContent = typeof t.input === "string" ? t.input : JSON.stringify(t.input, null, 2);
  els.dRawOutput.textContent = t.rawOutput || "(无原始输出)";

  els.dParsedTable.innerHTML = "";
  if (Array.isArray(t.parsedOutput) && t.parsedOutput.length) {
    els.parsedSection.classList.remove("hidden");
    els.parsedTitle.textContent = `解析与时间轴对齐结果 (${t.parsedOutput.length} 条)`;
    for (const c of t.parsedOutput as Record<string, unknown>[]) {
      const item = document.createElement("div");
      item.className = "cue-item";
      const tm = document.createElement("div");
      tm.className = "cue-time";
      tm.textContent = Number.isFinite(c.startSec as number)
        ? `${fmtSec(c.startSec as number)} → ${fmtSec(c.endSec as number)}`
        : `#${c.id ?? ""}`;
      const body = document.createElement("div");
      if (c.translation || c.zh) {
        const zh = document.createElement("div");
        zh.className = "cue-zh";
        zh.textContent = String(c.translation || c.zh);
        body.appendChild(zh);
      }
      if (c.text || c.en) {
        const en = document.createElement("div");
        en.className = "cue-en";
        en.textContent = String(c.text || c.en);
        body.appendChild(en);
      }
      item.append(tm, body);
      els.dParsedTable.appendChild(item);
    }
  } else {
    els.parsedSection.classList.add("hidden");
  }

  const ctx = t.contextHistory || [];
  els.tabContext.textContent = `上下文 Context (${Math.floor(ctx.length / 2)} 轮)`;
  els.contextSummary.textContent = ctx.length
    ? `本次请求共携带 ${ctx.length} 条历史消息（${Math.floor(ctx.length / 2)} 轮对话）作为前缀缓存上下文`
    : "本次调用未携带多轮历史上下文（首轮或非对话接口）";
  els.dContextList.innerHTML = "";
  if (!ctx.length) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = "无历史上下文消息。";
    els.dContextList.appendChild(empty);
  } else {
    ctx.forEach((m, idx) => {
      const card = document.createElement("div");
      card.className = `ctx-msg role-${m.role}`;
      const role = document.createElement("div");
      role.className = "ctx-role";
      role.textContent = `#${idx + 1} · ${m.role}`;
      const body = document.createElement("div");
      body.className = "ctx-body";
      body.textContent = m.content;
      card.append(role, body);
      els.dContextList.appendChild(card);
    });
  }

  const sp = t.systemPrompt || "";
  els.systemSummary.textContent = sp
    ? `System Prompt · ${sp.length} 字符（约 ${Math.round(sp.length * 0.7)} tokens）· Hash ${t.systemPromptHash}`
    : "本次调用不含 System Prompt（如 ASR / Realtime 端点）";
  els.dSystemPrompt.textContent = sp || "(无 System Prompt)";
  els.dRawJson.textContent = JSON.stringify(t, null, 2);
}

function switchTab(name: string): void {
  for (const btn of els.tabBar.querySelectorAll<HTMLElement>(".tab")) {
    btn.classList.toggle("active", btn.dataset.tab === name);
  }
  for (const pane of document.querySelectorAll<HTMLElement>(".pane")) {
    pane.classList.toggle("hidden", pane.id !== `pane-${name}`);
  }
}

async function copyText(str: string, btn: HTMLElement | null): Promise<void> {
  try {
    await navigator.clipboard.writeText(str);
    if (btn) {
      const old = btn.textContent;
      btn.textContent = "已复制 ✓";
      setTimeout(() => {
        btn.textContent = old;
      }, 1200);
    }
  } catch {}
}

els.tabBar.addEventListener("click", (e) => {
  const btn = (e.target as Element)?.closest<HTMLElement>(".tab");
  if (btn?.dataset.tab) switchTab(btn.dataset.tab);
});

els.filterBar.addEventListener("click", (e) => {
  const btn = (e.target as Element)?.closest<HTMLElement>(".chip");
  if (!btn?.dataset.filter) return;
  activeFilter = btn.dataset.filter;
  for (const c of els.filterBar.querySelectorAll(".chip")) c.classList.toggle("active", c === btn);
  renderList();
});

els.searchInput.addEventListener("input", renderList);

document.addEventListener("click", (e) => {
  const btn = (e.target as Element)?.closest<HTMLElement>("[data-copy]");
  if (!btn) return;
  const raw = traces.find((t) => t.id === selectedId);
  if (!raw) return;
  const t = resolveTrace(raw);
  const map: Record<string, string> = {
    input: typeof t.input === "string" ? t.input : JSON.stringify(t.input, null, 2),
    parsed: JSON.stringify(t.parsedOutput, null, 2),
    raw: t.rawOutput || "",
    system: t.systemPrompt || "",
    json: JSON.stringify(t, null, 2),
  };
  void copyText(map[btn.dataset.copy || ""] || "", btn);
});

els.copyCurrentJsonBtn.addEventListener("click", () => {
  const raw = traces.find((t) => t.id === selectedId);
  if (raw) void copyText(JSON.stringify(resolveTrace(raw), null, 2), els.copyCurrentJsonBtn);
});

els.exportAllBtn.addEventListener("click", () => {
  const full = traces.map(resolveTrace);
  const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), count: full.length, traces: full }, null, 2)], {
    type: "application/json",
  });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  a.download = `pansub-traces-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

els.clearBtn.addEventListener("click", async () => {
  const reply = await chrome.runtime.sendMessage({ type: "CLEAR_TRACES" }).catch(() => null);
  if (!reply?.ok) {
    window.alert("清空记录失败，原记录已保留。");
    return;
  }
  traces = [];
  prompts = {};
  selectedId = null;
  renderKPIs();
  renderList();
  renderDetail();
});

async function load(): Promise<void> {
  const res = (await chrome.runtime.sendMessage({ type: "GET_TRACES" }).catch(() => null)) as {
    ok?: boolean;
    traces?: TraceRecord[];
    prompts?: Record<string, string>;
  } | null;
  if (res?.ok) {
    traces = res.traces || [];
    prompts = res.prompts || {};
    if (!selectedId && traces.length) selectedId = traces[traces.length - 1].id;
    renderKPIs();
    renderList();
    renderDetail();
  }
}

els.refreshBtn.addEventListener("click", () => void load());

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (sender.id !== chrome.runtime.id || sender.tab || sender.url !== chrome.runtime.getURL("background.js")) return;
  if (msg?.type === "TRACE_ADDED" && typeof msg.trace?.id === "string" && typeof msg.trace.kind === "string") {
    if (msg.trace.systemPromptHash && msg.systemPrompt) {
      prompts[msg.trace.systemPromptHash] = msg.systemPrompt;
    }
    const wasLatest = !selectedId || (traces.length > 0 && selectedId === traces[traces.length - 1].id);
    traces.push(msg.trace);
    if (traces.length > 120) traces.shift();
    if (wasLatest) selectedId = msg.trace.id;
    renderKPIs();
    renderList();
    renderDetail();
  } else if (msg?.type === "TRACES_CLEARED") {
    traces = [];
    prompts = {};
    selectedId = null;
    renderKPIs();
    renderList();
    renderDetail();
  }
});

void load();
