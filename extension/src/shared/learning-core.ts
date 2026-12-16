/**
 * Pure TypeScript Learning Core for PanSub.
 * Consumes canonical common English word lists from shared/common-english.json.
 */
import commonEnglish from "../../../shared/common-english.json" with { type: "json" };

const COMMON_WORDS = new Set<string>(commonEnglish.commonWords);
const STOP_PHRASE_WORDS = new Set<string>(commonEnglish.stopPhraseWords);
const KEEP_ING_OR_S = new Set<string>(commonEnglish.keepIngOrS);

export interface LearningCue {
  startSec: number;
  endSec: number;
  text: string;
  translation?: string;
}

export interface LearningVideo {
  videoId: string;
  title?: string;
  url?: string;
  updatedAt?: number;
  cues: LearningCue[];
}

export interface FocusEvent {
  type: "pause" | "rewind" | "star" | "copy" | string;
  videoId: string;
  title?: string;
  url?: string;
  videoSec?: number;
  startSec?: number;
  durationSec?: number;
  deltaSec?: number;
  ts?: number;
  excerpt?: LearningCue[];
}

export interface VocabExample {
  videoId: string;
  title: string;
  url: string;
  startSec: number;
  text: string;
  translation: string;
}

export interface VocabItem {
  term: string;
  display: string;
  isPhrase: boolean;
  count: number;
  videoCount: number;
  focusHits: number;
  score: number;
  lastSeenAt: number;
  examples: VocabExample[];
}

export interface FocusHotspot {
  id: string;
  videoId: string;
  title: string;
  url: string;
  anchorSec: number;
  startSec: number;
  endSec: number;
  heatScore: number;
  eventCount: number;
  counts: { pause: number; rewind: number; star: number; copy: number };
  latestAt: number;
  contextCues: LearningCue[];
}

export function normalizeToken(raw: string): string {
  let w = String(raw || "")
    .toLowerCase()
    .replace(/^['’`-]+|['’`-]+$/g, "");
  w = w.replace(/['’]s$/, "");
  if (!/^[a-z][a-z-]{2,32}$/.test(w)) return "";
  if (KEEP_ING_OR_S.has(w)) return w;
  if (w.length > 5 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length > 5 && /(?:ches|shes|xes|zes|sses)$/.test(w)) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && !w.endsWith("is") && !w.endsWith("ics")) {
    return w.slice(0, -1);
  }
  if (w.length > 6 && w.endsWith("ed") && !w.endsWith("eed")) {
    const base = w.endsWith("ied") ? w.slice(0, -3) + "y" : w.slice(0, -2);
    if (COMMON_WORDS.has(base)) return base;
  }
  return w;
}

export function extractSentenceTokens(text: string): { raw: string; lower: string; norm: string }[] {
  const cleaned = String(text || "").replace(/https?:\/\/\S+/gi, " ");
  const matches = cleaned.match(/[A-Za-z][A-Za-z'’-]{1,32}/g) || [];
  const tokens: { raw: string; lower: string; norm: string }[] = [];
  for (const raw of matches) {
    const lower = raw
      .toLowerCase()
      .replace(/['’]s$/, "")
      .replace(/^['’`-]+|['’`-]+$/g, "");
    if (!/^[a-z][a-z'-]{1,32}$/.test(lower)) continue;
    const norm = normalizeToken(lower);
    tokens.push({ raw, lower, norm });
  }
  return tokens;
}

function buildFocusLookup(focusEvents?: FocusEvent[]) {
  const byVideo = new Map<string, { start: number; end: number }[]>();
  for (const ev of focusEvents || []) {
    if (!ev || !ev.videoId) continue;
    const sec = Number(ev.videoSec ?? ev.startSec ?? 0);
    if (!Number.isFinite(sec)) continue;
    if (!byVideo.has(ev.videoId)) byVideo.set(ev.videoId, []);
    byVideo.get(ev.videoId)!.push({ start: sec - 10, end: sec + 10 });
  }
  return (videoId: string, cue: LearningCue): boolean => {
    const ranges = byVideo.get(videoId);
    if (!ranges?.length) return false;
    const s = Number(cue.startSec ?? 0);
    const e = Number(cue.endSec ?? s + 3);
    return ranges.some((r) => s <= r.end && e >= r.start);
  };
}

export function analyzeVocabulary(
  videos: LearningVideo[],
  options: { mastered?: string[]; limit?: number; focusEvents?: FocusEvent[]; minCount?: number } = {}
): VocabItem[] {
  const mastered = new Set(
    [...(options.mastered || [])].map((s) => String(s || "").trim().toLowerCase()).filter(Boolean)
  );
  const limit = Math.max(5, Number(options.limit) || 40);
  const inFocus = buildFocusLookup(options.focusEvents);
  const entries = new Map<
    string,
    {
      term: string;
      display: string;
      isPhrase: boolean;
      count: number;
      videoIds: Set<string>;
      focusHits: number;
      examples: VocabExample[];
      lastSeenAt: number;
    }
  >();

  const record = (key: string, display: string, isPhrase: boolean, video: LearningVideo, cue: LearningCue, focusHit: boolean) => {
    if (!key || mastered.has(key)) return;
    let item = entries.get(key);
    if (!item) {
      item = { term: key, display, isPhrase, count: 0, videoIds: new Set(), focusHits: 0, examples: [], lastSeenAt: 0 };
      entries.set(key, item);
    }
    item.count += 1;
    item.videoIds.add(video.videoId);
    if (focusHit) item.focusHits += 1;
    item.lastSeenAt = Math.max(item.lastSeenAt, Number(video.updatedAt) || 0);
    const cueText = String(cue.text || "").trim();
    if (cueText && item.examples.length < 3 && !item.examples.some((ex) => ex.text === cueText)) {
      item.examples.push({
        videoId: video.videoId,
        title: video.title || video.videoId,
        url: video.url || "",
        startSec: Number(cue.startSec) || 0,
        text: cueText,
        translation: String(cue.translation || "").trim(),
      });
    }
  };

  const validVideos = (videos || []).filter((v) => v && Array.isArray(v.cues) && v.cues.length);
  for (const video of validVideos) {
    for (const cue of video.cues) {
      const text = String(cue?.text || "").trim();
      if (!text || !/[A-Za-z]{3}/.test(text)) continue;
      const focusHit = inFocus(video.videoId, cue);
      const tokens = extractSentenceTokens(text);

      for (const t of tokens) {
        if (!t.norm || t.norm.length < 4) continue;
        if (COMMON_WORDS.has(t.lower) || COMMON_WORDS.has(t.norm) || STOP_PHRASE_WORDS.has(t.lower)) continue;
        record(t.norm, t.norm, false, video, cue, focusHit);
      }

      for (let i = 0; i < tokens.length - 1; i++) {
        const a = tokens[i];
        const b = tokens[i + 1];
        if (!a.norm || !b.norm || a.norm.length < 3 || b.norm.length < 3) continue;
        if (STOP_PHRASE_WORDS.has(a.lower) || STOP_PHRASE_WORDS.has(b.lower)) continue;
        const aCommon = COMMON_WORDS.has(a.lower) || COMMON_WORDS.has(a.norm);
        const bCommon = COMMON_WORDS.has(b.lower) || COMMON_WORDS.has(b.norm);
        if (aCommon && bCommon) continue;
        const phrase = `${a.lower} ${b.lower}`;
        record(phrase, phrase, true, video, cue, focusHit);
      }
    }
  }

  const totalCues = validVideos.reduce((acc, v) => acc + v.cues.length, 0);
  const minSingleCount = options.minCount != null ? options.minCount : totalCues >= 25 ? 2 : 1;

  const scored: VocabItem[] = [];
  for (const item of entries.values()) {
    if (item.isPhrase && item.count < 2) continue;
    if (!item.isPhrase && item.count < minSingleCount && item.focusHits === 0) continue;
    const videoCount = item.videoIds.size;
    const rarity = item.isPhrase
      ? 1.55
      : item.term.includes("-")
        ? 1.35
        : item.term.length >= 9
          ? 1.3
          : item.term.length >= 7
            ? 1.15
            : 1.0;
    const score = Number(
      (Math.log1p(item.count) * (1 + 0.65 * videoCount) * rarity * (1 + 0.45 * Math.min(item.focusHits, 4))).toFixed(3)
    );
    scored.push({
      term: item.term,
      display: item.display,
      isPhrase: item.isPhrase,
      count: item.count,
      videoCount,
      focusHits: item.focusHits,
      score,
      lastSeenAt: item.lastSeenAt,
      examples: item.examples,
    });
  }

  scored.sort((a, b) => b.score - a.score || b.count - a.count || a.term.localeCompare(b.term));
  return scored.slice(0, limit);
}

const EVENT_WEIGHTS: Record<string, number> = { star: 3, copy: 2.5, rewind: 2, pause: 1 };

export function isValidFocusEvent(ev: FocusEvent): boolean {
  if (!ev || !ev.videoId || !EVENT_WEIGHTS[ev.type]) return false;
  if (ev.type === "pause") {
    const d = Number(ev.durationSec);
    return Number.isFinite(d) && d >= 3 && d <= 120;
  }
  if (ev.type === "rewind") {
    const delta = Math.abs(Number(ev.deltaSec));
    return Number.isFinite(delta) && delta >= 3 && delta <= 30;
  }
  return true;
}

export function clusterFocusHotspots(events: FocusEvent[], videos: LearningVideo[]): FocusHotspot[] {
  const videoMap = new Map<string, LearningVideo>();
  for (const v of videos || []) {
    if (v?.videoId) videoMap.set(v.videoId, v);
  }

  const byVideo = new Map<string, FocusEvent[]>();
  for (const ev of events || []) {
    if (!isValidFocusEvent(ev)) continue;
    if (!byVideo.has(ev.videoId)) byVideo.set(ev.videoId, []);
    byVideo.get(ev.videoId)!.push(ev);
  }

  const hotspots: FocusHotspot[] = [];
  for (const [videoId, list] of byVideo.entries()) {
    const sorted = [...list].sort((a, b) => (Number(a.videoSec) || 0) - (Number(b.videoSec) || 0));
    const clusters: { startSec: number; endSec: number; events: FocusEvent[] }[] = [];
    for (const ev of sorted) {
      const sec = Math.max(0, Number(ev.videoSec) || 0);
      const last = clusters.at(-1);
      if (last && sec - last.endSec <= 18) {
        last.endSec = Math.max(last.endSec, sec);
        last.events.push(ev);
      } else {
        clusters.push({ startSec: sec, endSec: sec, events: [ev] });
      }
    }

    const video = videoMap.get(videoId);
    for (const cluster of clusters) {
      const counts = { pause: 0, rewind: 0, star: 0, copy: 0 };
      let heatScore = 0;
      let latestAt = 0;
      let fallbackExcerpt: LearningCue[] = [];
      for (const ev of cluster.events) {
        if (ev.type in counts) counts[ev.type as keyof typeof counts] += 1;
        heatScore += EVENT_WEIGHTS[ev.type] || 1;
        latestAt = Math.max(latestAt, Number(ev.ts) || 0);
        if (!fallbackExcerpt.length && Array.isArray(ev.excerpt) && ev.excerpt.length) {
          fallbackExcerpt = ev.excerpt;
        }
      }
      if (cluster.events.length > 1) {
        heatScore *= 1 + Math.min(0.6, (cluster.events.length - 1) * 0.2);
      }

      const anchorSec = cluster.startSec;
      const winStart = Math.max(0, cluster.startSec - 10);
      const winEnd = cluster.endSec + 10;
      let contextCues: LearningCue[] = [];
      if (video?.cues?.length) {
        contextCues = video.cues
          .filter((c) => c.endSec >= winStart && c.startSec <= winEnd)
          .slice(0, 6)
          .map((c) => ({
            startSec: c.startSec,
            endSec: c.endSec,
            text: c.text || "",
            translation: c.translation || "",
          }));
      }
      if (!contextCues.length && fallbackExcerpt.length) {
        contextCues = fallbackExcerpt.slice(0, 6);
      }

      const firstEv = cluster.events[0];
      hotspots.push({
        id: `${videoId}@${Math.round(anchorSec)}`,
        videoId,
        title: video?.title || firstEv?.title || videoId,
        url: video?.url || firstEv?.url || "",
        anchorSec: Number(anchorSec.toFixed(1)),
        startSec: Number(cluster.startSec.toFixed(1)),
        endSec: Number(cluster.endSec.toFixed(1)),
        heatScore: Number(heatScore.toFixed(2)),
        eventCount: cluster.events.length,
        counts,
        latestAt,
        contextCues,
      });
    }
  }

  hotspots.sort((a, b) => b.heatScore - a.heatScore || b.latestAt - a.latestAt);
  return hotspots;
}

export function formatTimestamp(sec: number): string {
  const total = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export function buildVideoJumpUrl(rawUrl: string, sec: number): string {
  if (!rawUrl || !/^https?:\/\//.test(rawUrl)) return "";
  try {
    const u = new URL(rawUrl);
    const t = Math.max(0, Math.floor(Number(sec) || 0));
    if (/(^|\.)youtube\.com$|youtu\.be$/.test(u.hostname) && t > 0) {
      u.searchParams.set("t", `${t}s`);
    }
    return u.href;
  } catch {
    return rawUrl;
  }
}

export function appendTermToGlossary(currentGlossary: string, term: string, meaning = ""): string {
  const cleanTerm = String(term || "").trim();
  if (!cleanTerm) return String(currentGlossary || "").trim();
  const parts = String(currentGlossary || "")
    .split(/[\n,，]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const lowerTarget = cleanTerm.toLowerCase();
  const exists = parts.some((p) => p.split("=")[0].trim().toLowerCase() === lowerTarget);
  if (exists) return parts.join(", ");
  const cleanMeaning = String(meaning || "")
    .replace(/[\r\n,，]+/g, " ")
    .trim()
    .slice(0, 40);
  parts.push(cleanMeaning ? `${cleanTerm}=${cleanMeaning}` : cleanTerm);
  return parts.join(", ");
}

function csvCell(val: unknown): string {
  const s = String(val ?? "");
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function exportVocabAnkiCsv(items: VocabItem[], aiNotes: Record<string, string> = {}): string {
  const header = "Front,Back,Examples,Tags";
  const rows = (items || []).map((item) => {
    const note = aiNotes[item.term] || "";
    const ex = (item.examples || [])
      .map((e) => `${e.text}${e.translation ? " — " + e.translation : ""}`)
      .join(" | ");
    const back = note || item.examples?.[0]?.translation || "";
    const tags = item.isPhrase ? "pansub phrase" : "pansub vocab";
    return [item.display, back, ex, tags].map(csvCell).join(",");
  });
  return [header, ...rows].join("\n");
}

export function exportStudyMarkdown(
  hotspots: FocusHotspot[],
  vocab: VocabItem[],
  aiVocabNotes: Record<string, string> = {},
  aiHotspotNotes: Record<string, string> = {}
): string {
  const lines = ["# PreCue 学习复盘笔记", ""];
  if (vocab?.length) {
    lines.push("## 高频重要词汇与术语", "");
    for (const v of vocab) {
      const meta = `出现 ${v.count} 次 · 跨 ${v.videoCount} 个视频${v.focusHits ? ` · 暂停命中 ${v.focusHits} 次` : ""}`;
      lines.push(`### ${v.display}（${meta}）`);
      if (aiVocabNotes[v.term]) lines.push(aiVocabNotes[v.term], "");
      for (const ex of v.examples || []) {
        lines.push(`- [${formatTimestamp(ex.startSec)}] ${ex.text}`);
        if (ex.translation) lines.push(`  - ${ex.translation}`);
      }
      lines.push("");
    }
  }
  if (hotspots?.length) {
    lines.push("## 暂停与回听重点热区", "");
    for (const h of hotspots) {
      const badges: string[] = [];
      if (h.counts.star) badges.push(`★ 标星 ${h.counts.star}`);
      if (h.counts.rewind) badges.push(`回退 ${h.counts.rewind}`);
      if (h.counts.pause) badges.push(`暂停 ${h.counts.pause}`);
      lines.push(`### ${h.title} @ ${formatTimestamp(h.anchorSec)}（${badges.join(" · ")}）`);
      if (h.url) lines.push(`> 链接：${buildVideoJumpUrl(h.url, h.anchorSec)}`, "");
      if (aiHotspotNotes[h.id]) lines.push(aiHotspotNotes[h.id], "");
      for (const c of h.contextCues || []) {
        lines.push(`- **${formatTimestamp(c.startSec)}** ${c.translation || c.text}`);
        if (c.translation && c.text) lines.push(`  - ${c.text}`);
      }
      lines.push("");
    }
  }
  return lines.join("\n").trim() + "\n";
}
