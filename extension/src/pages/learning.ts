import * as L from "../shared/learning-core.ts";

interface LearningVideoRow extends L.LearningVideo {
  cacheKey: string;
  source: string;
}

interface LearningPageData {
  videos: LearningVideoRow[];
  events: L.FocusEvent[];
  vocabState: {
    mastered: string[];
    aiVocabNotes: Record<string, string>;
    aiHotspotNotes: Record<string, string>;
  };
  glossaryPrompt: string;
}

(() => {
  let data: LearningPageData = {
    videos: [],
    events: [],
    vocabState: { mastered: [], aiVocabNotes: {}, aiHotspotNotes: {} },
    glossaryPrompt: "",
  };
  let computedVocab: L.VocabItem[] = [];
  let computedHotspots: L.FocusHotspot[] = [];
  let toastTimer: ReturnType<typeof setTimeout> | undefined;

  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const toastEl = $<HTMLElement>("toast");

  function showToast(msg: string, isErr = false): void {
    toastEl.textContent = msg;
    toastEl.classList.toggle("err", isErr);
    toastEl.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.add("hidden"), 4000);
  }

  function downloadText(content: string, filename: string, mime: string): void {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function recompute(): void {
    computedVocab = L.analyzeVocabulary(data.videos, {
      mastered: data.vocabState.mastered || [],
      focusEvents: data.events || [],
      limit: 60,
    });
    computedHotspots = L.clusterFocusHotspots(data.events || [], data.videos);

    const totalCues = data.videos.reduce((acc, v) => acc + (v.cues?.length || 0), 0);
    $("statVideos").textContent = String(data.videos.length);
    $("statCues").textContent = String(totalCues);
    $("statVocab").textContent = String(computedVocab.length);
    $("statHotspots").textContent = String(computedHotspots.length);
    $("glossarySummary").textContent = data.glossaryPrompt
      ? `当前术语表：${data.glossaryPrompt.slice(0, 80)}${data.glossaryPrompt.length > 80 ? "…" : ""}`
      : "当前术语表为空（在「高频重要词汇」点 + 加入术语表即可自动强化后续翻译）";

    renderVocab();
    renderHotspots();
    renderVideos();
  }

  function makeJumpLink(url: string, sec: number, label: string): HTMLElement {
    const href = L.buildVideoJumpUrl(url, sec);
    if (!href) {
      const span = document.createElement("span");
      span.textContent = label;
      return span;
    }
    const a = document.createElement("a");
    a.className = "jump-link";
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = label;
    return a;
  }

  function renderVocab(): void {
    const container = $("vocabList");
    container.innerHTML = "";
    const q = ($<HTMLInputElement>("vocabSearch").value || "").toLowerCase().trim();
    const onlyPhrases = $<HTMLInputElement>("onlyPhrases").checked;
    const onlyFocus = $<HTMLInputElement>("onlyFocusVocab").checked;

    const list = computedVocab.filter((item) => {
      if (onlyPhrases && !item.isPhrase) return false;
      if (onlyFocus && !item.focusHits) return false;
      if (
        q &&
        !item.display.toLowerCase().includes(q) &&
        !(data.vocabState.aiVocabNotes?.[item.term] || "").toLowerCase().includes(q) &&
        !(item.examples || []).some(
          (e) => e.text.toLowerCase().includes(q) || (e.translation || "").toLowerCase().includes(q)
        )
      ) {
        return false;
      }
      return true;
    });

    if (!list.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = data.videos.length
        ? "当前筛选条件下暂无词汇。"
        : "还没有历史视频字幕记录。先用 PreCue 看一段英文视频（YouTube / DeepLearning.AI / 任意网页），翻译过的字幕会自动沉淀到这里。";
      container.appendChild(empty);
      return;
    }

    for (const item of list) {
      const card = document.createElement("div");
      card.className = "item-card";

      const top = document.createElement("div");
      top.className = "card-top";

      const left = document.createElement("div");
      const title = document.createElement("span");
      title.className = "term-title";
      title.textContent = item.display;

      const badges = document.createElement("span");
      badges.className = "badges";
      const typePill = document.createElement("span");
      typePill.className = item.isPhrase ? "pill phrase" : "pill";
      typePill.textContent = item.isPhrase ? "术语短语" : "高频词";
      const freqPill = document.createElement("span");
      freqPill.className = "pill accent";
      freqPill.textContent = `出现 ${item.count} 次 · 跨 ${item.videoCount} 视频`;
      badges.append(typePill, freqPill);
      if (item.focusHits > 0) {
        const hotPill = document.createElement("span");
        hotPill.className = "pill hot";
        hotPill.textContent = `🔥 暂停命中 ${item.focusHits} 次`;
        badges.appendChild(hotPill);
      }
      left.append(title, badges);

      const actions = document.createElement("div");
      actions.className = "card-actions";

      const aiBtn = document.createElement("button");
      aiBtn.className = "btn secondary sm";
      aiBtn.type = "button";
      aiBtn.textContent = data.vocabState.aiVocabNotes?.[item.term] ? "重新精讲" : "✨ AI 精讲";
      aiBtn.addEventListener("click", async () => {
        aiBtn.disabled = true;
        aiBtn.textContent = "解析中...";
        const res = (await chrome.runtime.sendMessage({ type: "ANALYZE_VOCAB_AI", items: [item] }).catch(() => null)) as {
          ok?: boolean;
          notes?: Record<string, string>;
          error?: string;
        } | null;
        if (res?.ok) {
          Object.assign(data.vocabState.aiVocabNotes, res.notes || {});
          showToast(`已完成「${item.display}」AI 精讲`);
          renderVocab();
        } else {
          showToast(res?.error || "AI 精讲失败", true);
          aiBtn.disabled = false;
          aiBtn.textContent = "✨ AI 精讲";
        }
      });

      const glossaryBtn = document.createElement("button");
      glossaryBtn.className = "btn secondary sm";
      glossaryBtn.type = "button";
      glossaryBtn.textContent = "+ 加入术语表";
      glossaryBtn.addEventListener("click", async () => {
        const note = data.vocabState.aiVocabNotes?.[item.term] || "";
        const shortMeaning = note.split(/[·。；;\n]/)[1]?.trim() || "";
        const res = (await chrome.runtime
          .sendMessage({ type: "ADD_VOCAB_TO_GLOSSARY", term: item.display, meaning: shortMeaning })
          .catch(() => null)) as { ok?: boolean; glossaryPrompt?: string; error?: string } | null;
        if (res?.ok) {
          data.glossaryPrompt = res.glossaryPrompt || "";
          showToast(`已将「${item.display}」加入 PreCue 术语表，后续翻译自动生效`);
          recompute();
        } else {
          showToast(res?.error || "加入术语表失败", true);
        }
      });

      const masterBtn = document.createElement("button");
      masterBtn.className = "btn ghost sm";
      masterBtn.type = "button";
      masterBtn.textContent = "✓ 已掌握";
      masterBtn.addEventListener("click", async () => {
        const res = (await chrome.runtime
          .sendMessage({ type: "MARK_VOCAB_MASTERED", term: item.term, mastered: true })
          .catch(() => null)) as { ok?: boolean; mastered?: string[] } | null;
        if (res?.ok) {
          data.vocabState.mastered = res.mastered || [];
          showToast(`已将「${item.display}」标记为已掌握`);
          recompute();
        }
      });

      actions.append(aiBtn, glossaryBtn, masterBtn);
      top.append(left, actions);
      card.appendChild(top);

      const noteText = data.vocabState.aiVocabNotes?.[item.term];
      if (noteText) {
        const noteEl = document.createElement("div");
        noteEl.className = "ai-note";
        noteEl.textContent = noteText;
        card.appendChild(noteEl);
      }

      const exBox = document.createElement("div");
      exBox.className = "examples";
      for (const ex of item.examples || []) {
        const row = document.createElement("div");
        row.className = "example-row";
        const meta = document.createElement("div");
        meta.className = "example-meta";
        meta.append(
          makeJumpLink(ex.url, ex.startSec, `▶ ${L.formatTimestamp(ex.startSec)}`),
          document.createTextNode(ex.title || ex.videoId)
        );
        const en = document.createElement("div");
        en.className = "example-en";
        en.textContent = ex.text;
        row.append(meta, en);
        if (ex.translation) {
          const zh = document.createElement("div");
          zh.className = "example-zh";
          zh.textContent = ex.translation;
          row.appendChild(zh);
        }
        exBox.appendChild(row);
      }
      card.appendChild(exBox);
      container.appendChild(card);
    }
  }

  function renderHotspots(): void {
    const container = $("hotspotList");
    container.innerHTML = "";
    const q = ($<HTMLInputElement>("hotspotSearch").value || "").toLowerCase().trim();
    const list = computedHotspots.filter((h) => {
      if (!q) return true;
      return (
        h.title.toLowerCase().includes(q) ||
        (h.contextCues || []).some(
          (c) => (c.text || "").toLowerCase().includes(q) || (c.translation || "").toLowerCase().includes(q)
        )
      );
    });

    if (!list.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent =
        "暂无暂停、回听或标星重点记录。看视频时暂停思考（3–120 秒）、往回拖进度条重听，或点击字幕条上的「★」，都会自动沉淀到这里。";
      container.appendChild(empty);
      return;
    }

    for (const h of list) {
      const card = document.createElement("div");
      card.className = "item-card";

      const top = document.createElement("div");
      top.className = "card-top";

      const left = document.createElement("div");
      const title = document.createElement("div");
      title.className = "term-title";
      title.style.fontSize = "15.5px";
      title.textContent = h.title;

      const badges = document.createElement("div");
      badges.className = "badges";
      badges.style.marginTop = "6px";
      badges.appendChild(makeJumpLink(h.url, h.anchorSec, `▶ 跳转 ${L.formatTimestamp(h.anchorSec)}`));
      if (h.counts.star) {
        const p = document.createElement("span");
        p.className = "pill hot";
        p.textContent = `★ 标星 ${h.counts.star}`;
        badges.appendChild(p);
      }
      if (h.counts.rewind) {
        const p = document.createElement("span");
        p.className = "pill phrase";
        p.textContent = `↺ 回退重听 ${h.counts.rewind}`;
        badges.appendChild(p);
      }
      if (h.counts.pause) {
        const p = document.createElement("span");
        p.className = "pill accent";
        p.textContent = `⏸ 暂停思考 ${h.counts.pause}`;
        badges.appendChild(p);
      }
      left.append(title, badges);

      const actions = document.createElement("div");
      actions.className = "card-actions";
      const aiBtn = document.createElement("button");
      aiBtn.className = "btn primary sm";
      aiBtn.type = "button";
      aiBtn.textContent = data.vocabState.aiHotspotNotes?.[h.id] ? "重新解析重点" : "✨ AI 提炼重点/难点";
      aiBtn.addEventListener("click", async () => {
        aiBtn.disabled = true;
        aiBtn.textContent = "解析中...";
        const res = (await chrome.runtime.sendMessage({ type: "ANALYZE_HOTSPOT_AI", hotspot: h }).catch(() => null)) as {
          ok?: boolean;
          note?: string;
          error?: string;
        } | null;
        if (res?.ok && res.note) {
          data.vocabState.aiHotspotNotes[h.id] = res.note;
          showToast("已完成重点解析");
          renderHotspots();
        } else {
          showToast(res?.error || "AI 解析失败", true);
          aiBtn.disabled = false;
          aiBtn.textContent = "✨ AI 提炼重点/难点";
        }
      });
      actions.appendChild(aiBtn);
      top.append(left, actions);
      card.appendChild(top);

      const noteText = data.vocabState.aiHotspotNotes?.[h.id];
      if (noteText) {
        const noteEl = document.createElement("div");
        noteEl.className = "ai-note";
        noteEl.textContent = noteText;
        card.appendChild(noteEl);
      }

      const exBox = document.createElement("div");
      exBox.className = "examples";
      for (const c of h.contextCues || []) {
        const row = document.createElement("div");
        row.className = "example-row";
        const en = document.createElement("div");
        en.className = "example-en";
        en.textContent = `[${L.formatTimestamp(c.startSec)}] ${c.translation || c.text}`;
        row.appendChild(en);
        if (c.translation && c.text) {
          const zh = document.createElement("div");
          zh.className = "example-zh";
          zh.textContent = c.text;
          row.appendChild(zh);
        }
        exBox.appendChild(row);
      }
      card.appendChild(exBox);
      container.appendChild(card);
    }
  }

  function renderVideos(): void {
    const container = $("videoList");
    container.innerHTML = "";
    const q = ($<HTMLInputElement>("videoSearch").value || "").toLowerCase().trim();
    const list = data.videos.filter(
      (v) => !q || (v.title || "").toLowerCase().includes(q) || (v.url || "").toLowerCase().includes(q)
    );

    if (!list.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "暂无已缓存的历史视频。";
      container.appendChild(empty);
      return;
    }

    for (const v of list) {
      const card = document.createElement("div");
      card.className = "item-card";

      const top = document.createElement("div");
      top.className = "card-top";
      const left = document.createElement("div");
      const title = document.createElement("div");
      title.className = "term-title";
      title.style.fontSize = "15px";
      title.textContent = v.title || v.videoId;
      const meta = document.createElement("div");
      meta.className = "badges";
      meta.style.marginTop = "5px";
      const countPill = document.createElement("span");
      countPill.className = "pill accent";
      countPill.textContent = `${v.cues.length} 条字幕 · ${v.source}`;
      const timePill = document.createElement("span");
      timePill.className = "pill";
      timePill.textContent = v.updatedAt ? new Date(v.updatedAt).toLocaleString() : "";
      meta.append(countPill, timePill);
      if (v.url) meta.appendChild(makeJumpLink(v.url, 0, "打开原视频"));
      left.append(title, meta);

      const delBtn = document.createElement("button");
      delBtn.className = "btn ghost danger sm";
      delBtn.type = "button";
      delBtn.textContent = "删除记录";
      delBtn.addEventListener("click", async () => {
        const res = (await chrome.runtime
          .sendMessage({ type: "CLEAR_TRANSLATION_CACHE", cacheKey: v.cacheKey })
          .catch(() => null)) as { ok?: boolean } | null;
        if (res?.ok) {
          showToast("已删除该视频缓存");
          void loadData();
        }
      });

      top.append(left, delBtn);
      card.appendChild(top);

      if (v.cues.length) {
        const det = document.createElement("details");
        det.className = "transcript-box";
        const sum = document.createElement("summary");
        sum.textContent = `展开双语字幕（共 ${v.cues.length} 句）`;
        const lines = document.createElement("div");
        lines.className = "transcript-lines";
        for (const c of v.cues.slice(0, 120)) {
          const row = document.createElement("div");
          row.className = "example-row";
          const zh = document.createElement("div");
          zh.className = "example-en";
          zh.textContent = `[${L.formatTimestamp(c.startSec)}] ${c.translation || c.text}`;
          row.appendChild(zh);
          if (c.translation && c.text) {
            const en = document.createElement("div");
            en.className = "example-zh";
            en.textContent = c.text;
            row.appendChild(en);
          }
          lines.appendChild(row);
        }
        det.append(sum, lines);
        card.appendChild(det);
      }

      container.appendChild(card);
    }
  }

  async function loadData(): Promise<void> {
    const res = (await chrome.runtime.sendMessage({ type: "GET_LEARNING_DATA" }).catch(() => null)) as
      | (LearningPageData & { ok?: boolean; error?: string })
      | null;
    if (!res?.ok) {
      showToast(res?.error || "读取学习数据失败", true);
      return;
    }
    data = res;
    recompute();
  }

  document.querySelectorAll<HTMLButtonElement>(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === `panel-${btn.dataset.tab}`));
    });
  });

  $("vocabSearch").addEventListener("input", renderVocab);
  $("onlyPhrases").addEventListener("change", renderVocab);
  $("onlyFocusVocab").addEventListener("change", renderVocab);
  $("hotspotSearch").addEventListener("input", renderHotspots);
  $("videoSearch").addEventListener("input", renderVideos);
  $("refreshBtn").addEventListener("click", () => void loadData());

  $("batchAiVocabBtn").addEventListener("click", async () => {
    const targets = computedVocab.filter((v) => !data.vocabState.aiVocabNotes?.[v.term]).slice(0, 10);
    if (!targets.length) {
      showToast("当前 Top 10 词汇均已有 AI 精讲");
      return;
    }
    const btn = $<HTMLButtonElement>("batchAiVocabBtn");
    btn.disabled = true;
    btn.textContent = `正在精讲 ${targets.length} 个词...`;
    const res = (await chrome.runtime.sendMessage({ type: "ANALYZE_VOCAB_AI", items: targets }).catch(() => null)) as {
      ok?: boolean;
      notes?: Record<string, string>;
      error?: string;
    } | null;
    btn.disabled = false;
    btn.textContent = "✨ AI 批量精讲 Top 10";
    if (res?.ok) {
      Object.assign(data.vocabState.aiVocabNotes, res.notes || {});
      showToast(`已完成 ${Object.keys(res.notes || {}).length} 个高频词 AI 精讲`);
      renderVocab();
    } else {
      showToast(res?.error || "批量 AI 精讲失败", true);
    }
  });

  $("restoreMasteredBtn").addEventListener("click", async () => {
    const res = (await chrome.runtime
      .sendMessage({ type: "CLEAR_LEARNING_DATA", scope: "mastered" })
      .catch(() => null)) as { ok?: boolean } | null;
    if (res?.ok) {
      showToast("已恢复所有已掌握词汇");
      void loadData();
    }
  });

  $("clearEventsBtn").addEventListener("click", async () => {
    const res = (await chrome.runtime
      .sendMessage({ type: "CLEAR_LEARNING_DATA", scope: "events" })
      .catch(() => null)) as { ok?: boolean } | null;
    if (res?.ok) {
      showToast("已清空暂停/回听/标星记录");
      void loadData();
    }
  });

  $("exportAnkiBtn").addEventListener("click", () => {
    if (!computedVocab.length) return showToast("暂无可导出的词汇", true);
    const csv = "\ufeff" + L.exportVocabAnkiCsv(computedVocab, data.vocabState.aiVocabNotes || {});
    downloadText(csv, `pansub-vocab-${new Date().toISOString().slice(0, 10)}.csv`, "text/csv;charset=utf-8");
    showToast(`已导出 ${computedVocab.length} 条 Anki CSV 词汇卡`);
  });

  $("exportMdBtn").addEventListener("click", () => {
    if (!computedVocab.length && !computedHotspots.length) return showToast("暂无可导出的学习笔记", true);
    const md = L.exportStudyMarkdown(
      computedHotspots,
      computedVocab.slice(0, 30),
      data.vocabState.aiVocabNotes || {},
      data.vocabState.aiHotspotNotes || {}
    );
    downloadText(md, `pansub-study-${new Date().toISOString().slice(0, 10)}.md`, "text/markdown;charset=utf-8");
    showToast("已导出 Markdown 学习复盘笔记");
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "LEARNING_UPDATED") void loadData();
  });

  void loadData();
})();
