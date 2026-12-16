/**
 * Pure media/subtitle pipeline utilities (WebM/fMP4 parsing, VTT/SRT/JSON3,
 * HLS subtitle playlists, PCM VAD chunking, semantic batch planning & cue alignment).
 * Safe for MAIN world, ISOLATED world, Service Worker, Offscreen, and Node.
 */

import { isChineseUtterance } from "./page-policy.ts";

export interface PipelineCue {
  id?: number | string;
  startSec: number;
  endSec: number;
  text: string;
  translation?: string;
  speaker?: string;
  language?: string;
  asrMs?: number;
  alreadyChinese?: boolean;
  needsTranslation?: boolean;
}

export interface CaptionTrackMeta {
  languageCode?: string;
  kind?: string;
  hasCues?: boolean;
  baseUrl?: string;
  isDefault?: boolean;
  name?: string;
  [key: string]: unknown;
}

export interface BatchBudget {
  targetBatchDur: number;
  safetySec: number;
  urgentSec: number;
  previewSec: number;
  refillSec: number;
  maxDur: number;
  maxSpans: number;
  maxChars: number;
  previewCount: number;
  burst: boolean;
}

const bytes = (data: ArrayBuffer | ArrayBufferView): Uint8Array =>
  ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);

function uint(b: Uint8Array, i: number, n: number): number | null {
  if (i < 0 || n < 1 || n > 8 || i + n > b.length) return null;
  let v = 0;
  for (let j = 0; j < n; j++) v = v * 256 + b[i + j];
  return Number.isSafeInteger(v) ? v : null;
}

function find(b: Uint8Array, id: number[], from = 0): number {
  for (let i = b.indexOf(id[0], from); i >= 0; i = b.indexOf(id[0], i + 1)) {
    if (id.every((v, j) => b[i + j] === v)) return i;
  }
  return -1;
}

const CLUSTER_ID = [0x1f, 0x43, 0xb6, 0x75];

function vint(b: Uint8Array, pos: number): { value: number; next: number } | null {
  if (!b[pos]) return null;
  const len = Math.clz32(b[pos]) - 23;
  if (pos + len > b.length) return null;
  let value = b[pos] & (255 >> len);
  for (let i = 1; i < len; i++) value = value * 256 + b[pos + i];
  return { value, next: pos + len };
}

export function webmScale(data: ArrayBuffer | ArrayBufferView): number {
  const b = bytes(data);
  const i = find(b, [0x2a, 0xd7, 0xb1]);
  const size = i >= 0 ? vint(b, i + 3) : null;
  return (size && uint(b, size.next, size.value)) || 1000000;
}

export function webmTimestamp(data: ArrayBuffer | ArrayBufferView, scale = 1000000): number | null {
  const b = bytes(data);
  const i = find(b, CLUSTER_ID);
  const header = i >= 0 ? vint(b, i + 4) : null;
  if (!header) return null;
  for (let p = header.next; p < Math.min(b.length, header.next + header.value); ) {
    const id = vint(b, p);
    const size = id ? vint(b, id.next) : null;
    if (!size) break;
    if (b[p] === 0xe7) {
      const time = uint(b, size.next, size.value);
      return time == null ? null : (time * scale) / 1e9;
    }
    p = size.next + size.value;
  }
  return null;
}

function* boxes(b: Uint8Array, start = 0, end = b.length) {
  for (let p = start; p + 8 <= end; ) {
    let size = uint(b, p, 4);
    let head = 8;
    if (size === 1) {
      size = uint(b, p + 8, 8);
      head = 16;
    } else if (!size) {
      size = end - p;
    }
    if (size == null || size < head) break;
    const type = String.fromCharCode(...b.subarray(p + 4, p + 8));
    yield { type, start: p, payload: p + head, end: p + size };
    p += size;
  }
}

function fullBox(data: ArrayBuffer | ArrayBufferView, name: string): Uint8Array | undefined {
  const b = bytes(data);
  function search(start: number, end: number, depth: number): Uint8Array | undefined {
    for (const box of boxes(b, start, end)) {
      const limit = Math.min(end, box.end);
      if (box.type === name) return b.subarray(box.payload, limit);
      if (depth < 4 && ["moov", "trak", "mdia", "moof", "traf"].includes(box.type)) {
        const found = search(box.payload, limit, depth + 1);
        if (found) return found;
      }
    }
    return undefined;
  }
  return search(0, b.length, 0);
}

export function mp4AudioTrackInfo(
  data: ArrayBuffer | ArrayBufferView
): { timescale: number | null; trackId: number | null; hasAudio: boolean } {
  const b = bytes(data);
  let fallbackScale: number | null = null;
  let fallbackTrackId: number | null = null;
  let sawAnyHandler = false;
  const findChild = (start: number, end: number, name: string): { payload: number; end: number } | undefined => {
    for (const box of boxes(b, start, end)) {
      if (box.type === name) return { payload: box.payload, end: Math.min(end, box.end) };
    }
    return undefined;
  };
  const moov = findChild(0, b.length, "moov");
  if (moov) {
    for (const trak of boxes(b, moov.payload, moov.end)) {
      if (trak.type !== "trak") continue;
      const limit = Math.min(moov.end, trak.end);
      const tkhd = findChild(trak.payload, limit, "tkhd");
      let trackId: number | null = null;
      if (tkhd && b[tkhd.payload] <= 1) {
        trackId = uint(b, tkhd.payload + (b[tkhd.payload] ? 20 : 12), 4);
      }
      const mdia = findChild(trak.payload, limit, "mdia");
      if (!mdia) continue;
      const mdhd = findChild(mdia.payload, mdia.end, "mdhd");
      const scale = mdhd && b[mdhd.payload] <= 1 ? uint(b, mdhd.payload + (b[mdhd.payload] ? 20 : 12), 4) : null;
      if (scale && fallbackScale == null) {
        fallbackScale = scale;
        fallbackTrackId = trackId;
      }
      const hdlr = findChild(mdia.payload, mdia.end, "hdlr");
      if (hdlr && hdlr.payload + 12 <= hdlr.end) {
        sawAnyHandler = true;
        const handler = String.fromCharCode(...b.subarray(hdlr.payload + 8, hdlr.payload + 12));
        if (handler === "soun" && scale) {
          return { timescale: scale, trackId, hasAudio: true };
        }
      }
    }
  }
  if (sawAnyHandler) {
    return { timescale: null, trackId: null, hasAudio: false };
  }
  if (fallbackScale != null) return { timescale: fallbackScale, trackId: fallbackTrackId, hasAudio: true };
  const mdhd = fullBox(b, "mdhd");
  const scale = mdhd && mdhd[0] <= 1 ? uint(mdhd, mdhd[0] ? 20 : 12, 4) : null;
  return { timescale: scale, trackId: null, hasAudio: scale != null };
}

export function mp4Timescale(data: ArrayBuffer | ArrayBufferView): number | null {
  return mp4AudioTrackInfo(data).timescale;
}

export function mp4Timestamp(data: ArrayBuffer | ArrayBufferView, scale: number, trackId?: number | null): number | null {
  if (!scale) return null;
  const b = bytes(data);
  if (trackId != null) {
    for (const moof of boxes(b)) {
      if (moof.type !== "moof") continue;
      const mEnd = Math.min(b.length, moof.end);
      for (const traf of boxes(b, moof.payload, mEnd)) {
        if (traf.type !== "traf") continue;
        const tEnd = Math.min(mEnd, traf.end);
        let id: number | null = null;
        let tfdt: Uint8Array | undefined;
        for (const child of boxes(b, traf.payload, tEnd)) {
          const cEnd = Math.min(tEnd, child.end);
          if (child.type === "tfhd") id = uint(b, child.payload + 4, 4);
          if (child.type === "tfdt") tfdt = b.subarray(child.payload, cEnd);
        }
        if (id === trackId && tfdt && tfdt[0] <= 1) {
          const value = uint(tfdt, 4, tfdt[0] ? 8 : 4);
          return value == null ? null : value / scale;
        }
      }
    }
    return null;
  }
  const tfdt = fullBox(b, "tfdt");
  if (!tfdt || !(tfdt[0] <= 1)) return null;
  const value = uint(tfdt, 4, tfdt[0] ? 8 : 4);
  return value == null ? null : value / scale;
}

// Read tfhd defaults and trun sizes/durations without assuming the first traf is audio.
export function fragmentLayout(b: Uint8Array, trackId?: number | null) {
  let required = 0,
    duration = 0,
    matched = false,
    payload = 0,
    dataEnd = 0;
  for (const moof of boxes(b)) {
    if (moof.type === "mdat") payload += moof.end - moof.payload;
    if (moof.type !== "moof") continue;
    for (const traf of boxes(b, moof.payload, Math.min(b.length, moof.end))) {
      if (traf.type !== "traf") continue;
      let defSize = 0,
        defDur = 0,
        selected = trackId == null;
      for (const box of boxes(b, traf.payload, Math.min(b.length, traf.end))) {
        if (box.end > b.length) break;
        const flags = uint(b, box.payload + 1, 3) || 0;
        let p = box.payload + 8;
        if (box.type === "tfhd") {
          selected = trackId == null || uint(b, box.payload + 4, 4) === trackId;
          matched ||= selected;
          p += (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0);
          if (flags & 8) {
            defDur = uint(b, p, 4) || 0;
            p += 4;
          }
          if (flags & 16) defSize = uint(b, p, 4) || 0;
        }
        if (box.type !== "trun") continue;
        const n = uint(b, box.payload + 4, 4) || 0;
        if (n > 500000) continue;
        const relative = flags & 1 ? (uint(b, p, 4) || 0) | 0 : 0;
        const before = required;
        p += (flags & 1 ? 4 : 0) + (flags & 4 ? 4 : 0);
        if (!(flags & 0xf00)) {
          required += n * defSize;
          if (selected) duration += n * defDur;
        } else
          for (let i = 0; i < n && p + 4 <= box.end; i++) {
            const dur = flags & 256 ? uint(b, p, 4) || 0 : defDur;
            if (selected) duration += dur;
            if (flags & 256) p += 4;
            required += flags & 512 ? uint(b, p, 4) || 0 : defSize;
            p += (flags & 512 ? 4 : 0) + (flags & 1024 ? 4 : 0) + (flags & 2048 ? 4 : 0);
          }
        if (relative > 0) dataEnd = Math.max(dataEnd, moof.start + relative + required - before);
      }
    }
  }
  return { required, payload, duration, matched, dataEnd };
}

export function splitMedia(
  data: ArrayBuffer | ArrayBufferView,
  webm: boolean
): { init: Uint8Array | null; spans: Uint8Array[]; tail: Uint8Array } {
  const b = bytes(data);
  const spans: Uint8Array[] = [];
  let initEnd = 0;
  let remainder = b.length;
  if (webm) {
    let i = find(b, CLUSTER_ID);
    if (uint(b, 0, 4) === 0x1a45dfa3) initEnd = i === -1 ? b.length : i;
    while (i >= 0) {
      const size = vint(b, i + 4);
      if (!size) {
        remainder = i;
        break;
      }
      const unknown = size.value === 2 ** (7 * (size.next - i - 4)) - 1;
      const next = unknown ? find(b, CLUSTER_ID, size.next) : size.next + size.value;
      if (next > b.length) {
        remainder = i;
        break;
      }
      spans.push(b.subarray(i, next < 0 ? b.length : next));
      i = next < 0 ? -1 : find(b, CLUSTER_ID, next);
      if (i < 0 && next >= 0 && next < b.length && b.length - next < 4) remainder = next;
    }
  } else {
    let moof = -1;
    let mdatEnd = -1;
    let consumed = 0;
    for (const box of boxes(b)) {
      if (box.end > b.length) break;
      if (moof >= 0 && mdatEnd >= 0 && box.type !== "mdat") {
        spans.push(b.subarray(moof, mdatEnd));
        moof = -1;
        mdatEnd = -1;
      }
      if (box.type === "moov") initEnd = box.end;
      if (box.type === "moof") {
        moof = box.start;
        mdatEnd = -1;
      }
      if (moof >= 0 && box.type === "mdat") {
        mdatEnd = box.end;
      }
      consumed = box.end;
    }
    if (moof >= 0 && mdatEnd >= 0) {
      const fragment = b.subarray(moof, mdatEnd);
      const { required, payload, dataEnd } = fragmentLayout(fragment);
      if (payload >= required && dataEnd <= fragment.length) {
        spans.push(fragment);
        // Unknown sizes: retain the moof for a following mdat, replacing the provisional span.
        if (required || (mdatEnd < b.length && b.length >= mdatEnd + 8 && uint(b, mdatEnd + 4, 4) !== 0x6d646174))
          moof = -1;
      }
    }
    remainder = moof >= 0 ? moof : consumed;
    if (!initEnd && !spans.length && uint(b, 4, 4) === 0x66747970) remainder = 0;
    // Discard mid-mdat continuation garbage that does not start with a valid ASCII MP4 box header.
    if (!spans.length && !initEnd && remainder === 0 && b.length >= 8) {
      const validFourCC =
        b[4] >= 0x20 &&
        b[4] <= 0x7e &&
        b[5] >= 0x20 &&
        b[5] <= 0x7e &&
        b[6] >= 0x20 &&
        b[6] <= 0x7e &&
        b[7] >= 0x20 &&
        b[7] <= 0x7e;
      if (!validFourCC) remainder = b.length;
    }
  }
  return { init: initEnd ? b.subarray(0, initEnd) : null, spans, tail: b.subarray(remainder) };
}

export function bufferedDelta(before: [number, number][], after: [number, number][]): number | null {
  for (const [start, end] of after) {
    let cursor = start;
    for (const [a, b] of before) {
      if (a > cursor + 0.001) break;
      cursor = Math.max(cursor, b);
    }
    if (cursor < end - 0.001) return cursor;
  }
  return null;
}

export function selectTrack<T extends CaptionTrackMeta>(tracks: T[], language?: string): T | undefined {
  if (!Array.isArray(tracks) || !tracks.length) return undefined;
  const norm = (s?: string) => String(s || "").toLowerCase().split(/[-_]/)[0];
  const target = norm(language);
  const matches = tracks.filter((t) => !target || target === "auto" || norm(t.languageCode) === target);
  const pool = matches.length ? matches : tracks.filter((t) => !t.languageCode || t.languageCode === "und");
  if (!pool.length) return undefined;
  const score = (t: T) =>
    (t.kind !== "asr" ? 8 : 0) + (t.hasCues ? 4 : 0) + (t.baseUrl ? 2 : 0) + (t.isDefault ? 1 : 0);
  return [...pool].sort((a, b) => score(b) - score(a))[0];
}

export function parseJson3(payload: { events?: { segs?: { utf8?: string }[]; tStartMs: number; dDurationMs?: number; aAppend?: number }[] }): PipelineCue[] {
  const rows: PipelineCue[] = [];
  for (const e of payload?.events || []) {
    const text = (e.segs?.map((s) => s.utf8 || "").join("") || "")
      .replace(/<\/?[^>]+>/g, "")
      .replace(/[\u200b-\u200f\ufeff]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    const startSec = e.tStartMs / 1000;
    if (!text || !Number.isFinite(startSec) || startSec < 0) continue;
    const prev = rows.at(-1);
    if (prev?.startSec === startSec && !e.aAppend) rows.pop();
    rows.push({
      startSec,
      endSec: startSec + (e.dDurationMs && e.dDurationMs > 0 ? e.dDurationMs / 1000 : 0),
      text,
    });
  }
  rows.sort((a, b) => a.startSec - b.startSec);
  rows.forEach((row, i) => {
    const next = rows[i + 1]?.startSec;
    if (row.endSec <= row.startSec) row.endSec = next ?? row.startSec + 3;
    if (next != null && next > row.startSec) row.endSec = Math.min(row.endSec, next);
  });
  return rows;
}

export function cueIdentity(c:PipelineCue) {
  return JSON.stringify([c.startSec,c.speaker||"",c.text]);
}
export function dialogueBoundary(prev:PipelineCue,next:PipelineCue) {
  return prev.endSec>next.startSec || (prev.speaker||"")!==(next.speaker||"") ||
    [prev.text,next.text].some(text=>/^(?:[-–—]|>>)\s*/.test(text.trim()));
}
export function mergeCaptionCues(rows: PipelineCue[]): PipelineCue[] {
  const out: PipelineCue[] = [];
  for (const row of [...rows].sort((a, b) => a.startSec - b.startSec)) {
    const text = row.text?.trim();
    if (!text || !Number.isFinite(row.startSec) || !Number.isFinite(row.endSec) || row.endSec <= row.startSec) continue;
    const prev = out.at(-1);
    if (prev) {
      const gap = row.startSec - prev.endSec;
      const joined =
        prev.text +
        (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]$/u.test(prev.text) &&
        /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]/u.test(text)
          ? ""
          : " ") +
        text;
      if (
        !dialogueBoundary(prev,row) &&
        gap <= 1.0 + 1e-6 &&
        (prev.speaker || "") === (row.speaker || "") &&
        (prev.text.length < 44 ||
          prev.endSec - prev.startSec < 2.2 ||
          (prev.text.length < 75 && !/[.!?。！？]["'”’)]?$/.test(prev.text))) &&
        joined.length <= 105 &&
        row.endSec - prev.startSec <= 6.2
      ) {
        prev.text = joined;
        prev.endSec = Math.max(prev.endSec, row.endSec);
        continue;
      }
      if (gap >= 0 && gap <= 0.650001 && row.startSec > prev.startSec) prev.endSec = row.startSec;
    }
    out.push({ ...row, text });
  }
  return out;
}

/**
 * Downmixes decoded WebAudio channels (including 5.1 surround movies where dialogue lives on
 * the Center channel ch[2]) to 16-bit mono PCM, applying gentle dialogue AGC with soft ceiling
 * so quiet cinema speech isn't dropped by VAD or ASR while true silence stays silent.
 */
export const audioFeatures = new WeakMap<
  Int16Array,
  {
    channels: number;
    rmsBefore: number;
    rmsAfter: number;
    peak: number;
    clippedPct: number;
    stationary: boolean;
  }
>();
export function downmixAndNormalizeAudio(channels: readonly Float32Array[]): Int16Array {
  const nCh = channels.length;
  const len = nCh > 0 ? channels[0].length : 0;
  if (!len) return new Int16Array(0);
  const mono = new Float32Array(len);
  // WebAudio order L R C LFE SL SR BL BR.
  const weights = nCh >= 6 ? [0.24, 0.24, 0.46, 0.035, 0.15, 0.15, 0.12, 0.12] : [];
  for (let i = 0; i < nCh; i++) {
    const gain = weights[i] ?? 1 / nCh;
    for (let j = 0; j < len; j++) mono[j] += channels[i][j] * gain;
  }
  if (nCh === 2) {
    let left = 0,
      right = 0,
      mix = 0;
    for (let i = 0; i < len; i++) {
      left += channels[0][i] ** 2;
      right += channels[1][i] ** 2;
      mix += mono[i] ** 2;
    }
    if (mix < 0.03 * Math.max(left, right)) mono.set(channels[left >= right ? 0 : 1]);
  }
  // Measure the 20ms envelope before AGC so weak stationary sounds stay below VAD.
  let peak = 0,
    energy = 0,
    low = Infinity,
    high = 0;
  for (let i = 0; i < len; i += 320) {
    let frame = 0;
    const end = Math.min(i + 320, len);
    for (let j = i; j < end; j++) {
      peak = Math.max(peak, Math.abs(mono[j]));
      frame += mono[j] ** 2;
    }
    energy += frame;
    if (end - i === 320) {
      low = Math.min(low, frame);
      high = Math.max(high, frame);
    }
  }
  const rmsBefore = Math.sqrt(energy / len);
  const stationary = len >= 3200 && rmsBefore < 0.004 && high <= low * 2.4;
  const gain = Math.min(
    0.96 / (peak || 1),
    stationary
      ? Math.min(1, 0.002 / (rmsBefore || 1))
      : peak < 0.001
        ? 1
        : Math.min(8, Math.max(1, 0.1 / Math.max(0.004, rmsBefore)))
  );
  const out = new Int16Array(len);
  let clipped = 0;
  for (let j = 0; j < len; j++) {
    out[j] = Math.round(mono[j] * gain * 32767);
    if (Math.abs(out[j]) >= 32767) clipped++;
  }
  audioFeatures.set(out, {
    channels: nCh,
    rmsBefore,
    rmsAfter: rmsBefore * gain,
    peak: peak * gain,
    clippedPct: (100 * clipped) / len,
    stationary,
  });
  return out;
}

export interface SegmentPcmOptions {
  /** Minimum 20ms RMS (int16 scale) to treat a frame as non-silent. Default 90 (~ -51 dBFS, skips only dead silence). */
  rmsThreshold?: number;
  /** Extra padding (seconds) kept on true silence edges to protect soft consonants and whispers. Default 0. */
  padSec?: number;
  /** When continuous audio exceeds maxSec, snap the split to the lowest-energy 40ms valley in the last 3s. Default true. */
  valleyCut?: boolean;
}

export function segmentFuturePCM(
  pcm: Int16Array,
  startSec = 0,
  rate = 16000,
  maxSec = 10,
  silenceSec = 1.2,
  opts: SegmentPcmOptions = {}
): { startSec: number; endSec: number; pcm: Int16Array }[] {
  const step = Math.round(rate * 0.02);
  const rmsThreshold = opts.rmsThreshold ?? 90;
  const energyFloor = rmsThreshold * rmsThreshold;
  const padSamples = Math.max(0, Math.round(rate * (opts.padSec ?? 0)));
  const valleyCut = opts.valleyCut !== false;
  const chunks: { startSec: number; endSec: number; pcm: Int16Array }[] = [];
  let start = -1;
  let end = 0;
  let prevCommitEnd = 0;
  let startFromForcedCut = false;

  const findValley = (from: number, to: number): number => {
    const winStep = Math.round(rate * 0.04);
    const searchFrom = Math.max(from + Math.round(rate * 4), to - Math.round(rate * 3));
    if (to - searchFrom < winStep * 3) return to;
    let minE = Infinity;
    let minPos = to;
    let sumE = 0;
    let count = 0;
    for (let p = searchFrom; p + winStep <= to; p += winStep) {
      let e = 0;
      for (let n = p; n < p + winStep; n++) e += pcm[n] * pcm[n];
      const meanE = e / winStep;
      sumE += meanE;
      count++;
      if (meanE < minE) {
        minE = meanE;
        minPos = p + (winStep >> 1);
      }
    }
    const avgE = count ? sumE / count : 0;
    return avgE > 0 && minE < avgE * 0.45 ? minPos : to;
  };

  function commit(forcedMaxCut: boolean): number {
    if (start >= 0 && end - start >= rate * 0.1) {
      const cutEnd = forcedMaxCut && valleyCut ? findValley(start, end) : end;
      const s = startFromForcedCut ? start : Math.max(prevCommitEnd, start - padSamples, cutEnd - Math.floor(rate * maxSec));
      const e = forcedMaxCut ? cutEnd : Math.min(pcm.length, s + Math.floor(rate * maxSec), cutEnd + padSamples);
      chunks.push({ startSec: startSec + s / rate, endSec: startSec + e / rate, pcm: pcm.slice(s, e) });
      prevCommitEnd = e;
      start = -1;
      startFromForcedCut = false;
      return cutEnd;
    }
    start = -1;
    startFromForcedCut = false;
    return end;
  }

  for (let i = 0; i < pcm.length; i += step) {
    const j = Math.min(i + step, pcm.length);
    let energy = 0;
    for (let n = i; n < j; n++) energy += pcm[n] * pcm[n];
    if (energy < (j - i) * energyFloor) continue;
    if (start >= 0) {
      if (i - end > rate * silenceSec) {
        commit(false);
      } else if (j - start > maxSec * rate) {
        const cutPos = commit(true);
        if (cutPos < i) {
          start = cutPos;
          startFromForcedCut = true;
        }
      }
    }
    if (start < 0) {
      start = i;
      startFromForcedCut = prevCommitEnd > 0 && i === prevCommitEnd;
    }
    end = j;
  }
  commit(false);
  return chunks;
}

export function parseBatchTranslationResponse(
  raw: unknown,
  targets: { id: number | string }[]
): { id: number | string; zh: string }[] {
  const data =
    typeof raw === "string"
      ? JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""))
      : raw;
  const rows = Array.isArray(data) ? data : (data as { items?: unknown[] })?.items;
  if (!Array.isArray(rows) || rows.length !== targets.length) throw new Error("批量译文数量不匹配");
  const byId = new Map(rows.map((row: { id: unknown; zh: unknown }) => [String(row.id), row.zh]));
  return targets.map(({ id }) => {
    const zh = byId.get(String(id));
    if (typeof zh !== "string" || !zh.trim()) throw new Error("批量译文缺失");
    return { id, zh: zh.trim() };
  });
}

export function parseResegmentedBatchResponse(
  raw: unknown
): { en: string; zh: string; speaker: string }[] {
  const cleaned =
    typeof raw === "string" ? raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "") : raw;
  const data = typeof cleaned === "string" ? JSON.parse(cleaned) : cleaned;
  const rows = Array.isArray(data)
    ? data
    : (data as { cues?: unknown[]; items?: unknown[] })?.cues || (data as { items?: unknown[] })?.items;
  if (!Array.isArray(rows) || !rows.length) throw new Error("语义断句结果为空");
  const out: { en: string; zh: string; speaker: string }[] = [];
  for (const row of rows as Record<string, unknown>[]) {
    const zh = typeof row?.zh === "string" ? row.zh.trim() : "";
    const en =
      typeof row?.en === "string" ? row.en.trim() : typeof row?.src === "string" ? row.src.trim() : "";
    if (!zh) {
      if (en) throw new Error("语义断句包含空译文条目");
      continue;
    }
    out.push({ en, zh, speaker: typeof row?.speaker === "string" ? row.speaker.trim() : "" });
  }
  if (!out.length) throw new Error("语义断句译文缺失");
  return out;
}

export function isMostlyChineseText(text: string, detected = "auto", source = "auto"): boolean {
  return isChineseUtterance(text, detected, source);
}

function normWords(text: string): string[] {
  return (
    String(text || "")
      .normalize("NFKC")
      .toLowerCase()
      .replace(/([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー])/gu, " $1 ")
      .match(/[\p{L}\p{M}\p{N}]+/gu) || []
  );
}

export function coversTranscript(spans: PipelineCue[], texts: string[]) {
  const words = texts.flatMap(normWords);
  if (!words.length) return false;
  const bag = new Map<string, number>();
  for (const w of words) bag.set(w, (bag.get(w) || 0) + 1);
  for (const s of spans) {
    const src = normWords(s.text);
    let hits = 0;
    for (const w of src) {
      const count = bag.get(w) || 0;
      if (count) {
        hits++;
        bag.set(w, count - 1);
      }
    }
    if (hits < Math.ceil(src.length * 0.8)) return false;
  }
  return true;
}
export function alignResegmentedCues(
  rawSpans: PipelineCue[],
  llmCues: { en: string; zh: string; speaker?: string }[],
  pauses?: readonly number[]
): PipelineCue[] {
  const spans = [...rawSpans]
    .filter(
      (s) =>
        Number.isFinite(s.startSec) && Number.isFinite(s.endSec) && s.endSec > s.startSec && String(s.text || "").trim()
    )
    .sort((a, b) => a.startSec - b.startSec);
  if (!spans.length || !Array.isArray(llmCues) || !llmCues.length) return [];

  if (spans.some((s, i) => i > 0 && dialogueBoundary(spans[i - 1], s))) {
    // Map each explicit turn independently, including interruptions inside a long sentence.
    const turns: PipelineCue[] = [];
    let i = 0;
    for (const s of spans) {
      const start = i;
      while (i < llmCues.length) {
        const cue = llmCues[i++];
        if (s.speaker && cue.speaker && s.speaker !== cue.speaker) return [];
        if (
          coversTranscript(
            [s],
            llmCues.slice(start, i).map((c) => c.en)
          )
        )
          break;
      }
      const group = llmCues.slice(start, i);
      if (
        !coversTranscript(
          [s],
          group.map((c) => c.en)
        )
      )
        return [];
      const aligned = alignResegmentedCues([s], group, pauses);
      if (!aligned.length) return [];
      turns.push(...aligned);
    }
    return i === llmCues.length ? turns.sort((a, b) => a.startSec - b.startSec) : [];
  }
  const spanMeta: { startSec: number; endSec: number; wStart: number; wEnd: number }[] = [];
  const wordTimeline: { word: string; time: number }[] = [];
  let totalWeight = 0;
  for (const s of spans) {
    const txt = String(s.text).trim();
    const w = Math.max(1, txt.length);
    spanMeta.push({ startSec: s.startSec, endSec: s.endSec, wStart: totalWeight, wEnd: totalWeight + w });
    const words = normWords(txt);
    const dur = s.endSec - s.startSec;
    for (let i = 0; i < words.length; i++) {
      wordTimeline.push({ word: words[i], time: s.startSec + (dur * i) / Math.max(1, words.length) });
    }
    totalWeight += w;
  }

  const timeAtRatio = (ratio: number): number => {
    const target = Math.max(0, Math.min(1, ratio)) * totalWeight;
    for (const m of spanMeta) {
      if (target <= m.wEnd || m === spanMeta[spanMeta.length - 1]) {
        const frac = (target - m.wStart) / Math.max(1, m.wEnd - m.wStart);
        return m.startSec + Math.max(0, Math.min(1, frac)) * (m.endSec - m.startSec);
      }
    }
    return Math.max(...spans.map((s) => s.endSec));
  };

  const cueWeights = llmCues.map((c) => Math.max(4, c.en ? c.en.length : Math.round((c.zh || "").length * 3.2)));
  const cueTotal = cueWeights.reduce((a, b) => a + b, 0);
  const totalSpanDur = Math.max(...spans.map((s) => s.endSec)) - spans[0].startSec;

  if (llmCues.length > Math.max(1, Math.floor(totalSpanDur / 0.35))) return [];
  const starts = [spans[0].startSec];
  let accWeight = 0;
  let wordCursor = 0;
  for (let i = 1; i < llmCues.length; i++) {
    accWeight += cueWeights[i - 1];
    const propTime = timeAtRatio(accWeight / cueTotal);
    let chosen = propTime;

    const words = normWords(llmCues[i].en);
    if (words.length >= 2 && wordTimeline.length >= 4) {
      const win = Math.max(3.5, totalSpanDur * 0.28);
      let bestIdx = -1;
      let bestDist = Infinity;
      for (let k = wordCursor; k < wordTimeline.length - 1; k++) {
        const dt = Math.abs(wordTimeline[k].time - propTime);
        if (dt > win) continue;
        if (wordTimeline[k].word === words[0] && wordTimeline[k + 1].word === words[1]) {
          if (dt < bestDist) {
            bestDist = dt;
            bestIdx = k;
          }
        }
      }
      if (bestIdx >= 0 && wordTimeline[bestIdx].time > starts[i - 1] + 0.35) {
        chosen = wordTimeline[bestIdx].time;
        wordCursor = bestIdx + 1;
      }
    }

    const prevStart = starts[i - 1];
    const maxStart = Math.max(...spans.map((s) => s.endSec)) - 0.35 * (llmCues.length - i);
    if (pauses?.length && (spans.length === 1 || chosen === propTime)) {
      chosen = snapToNearestPause(chosen, pauses, prevStart + 0.35, maxStart, 0.55);
    }
    starts.push(Math.max(prevStart + 0.35, Math.min(maxStart, chosen)));
  }

  const batchEnd = Math.max(...spans.map((s) => s.endSec));
  return llmCues.map((c, i) => {
    const startSec = Number(starts[i].toFixed(3));
    const rawEnd = i < llmCues.length - 1 ? starts[i + 1] : batchEnd;
    const endSec = Number(Math.min(batchEnd, Math.max(startSec + 0.35, rawEnd)).toFixed(3));
    let fallbackSpeaker = "";
    for (let j = spans.length - 1; j >= 0; j--) {
      if (spans[j].startSec <= startSec + 0.001) {
        fallbackSpeaker = spans[j].speaker || "";
        break;
      }
    }
    return {
      startSec,
      endSec,
      text: c.en || "",
      translation: c.zh,
      speaker: c.speaker || fallbackSpeaker,
      alreadyChinese: false,
      needsTranslation: false,
    };
  });
}

/**
 * Extracts natural speech pause / breath valley timestamps (absolute seconds)
 * from 16 kHz mono Int16 PCM so long-chunk cue splits snap to real speaker pauses.
 */
export function extractSpeechPauses(pcm: Int16Array, startSec = 0, rate = 16000): number[] {
  const step = Math.round(rate * 0.02); // 20ms frame
  const frames = Math.floor(pcm.length / step);
  if (frames < 15) return [];
  const rms = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    const off = f * step;
    for (let j = 0; j < step; j++) {
      const s = pcm[off + j];
      sum += s * s;
    }
    rms[f] = Math.sqrt(sum / step);
  }
  const sorted = Float32Array.from(rms).sort();
  const floor = sorted[Math.floor(frames * 0.2)] || 0;
  const peak = sorted[Math.floor(frames * 0.92)] || 0;
  if (peak < 250) return [];
  const threshold = Math.max(220, Math.min(peak * 0.42, Math.max(floor * 1.9, 320)));

  const pauses: number[] = [];
  let runStart = -1;
  for (let f = 0; f < frames; f++) {
    if (rms[f] <= threshold) {
      if (runStart < 0) runStart = f;
    } else {
      if (runStart >= 0 && f - runStart >= 5) {
        let bestF = runStart;
        for (let k = runStart + 1; k < f; k++) {
          if (rms[k] < rms[bestF]) bestF = k;
        }
        const t = Number((startSec + (bestF + 0.5) * 0.02).toFixed(3));
        if (!pauses.length || t - pauses[pauses.length - 1] >= 0.35) {
          pauses.push(t);
        }
      }
      runStart = -1;
    }
  }
  return pauses;
}

export function snapToNearestPause(
  targetSec: number,
  pauses: readonly number[],
  minSec: number,
  maxSec: number,
  maxSnapSec = 0.55
): number {
  if (!pauses.length) return targetSec;
  let best = targetSec;
  let bestDist = maxSnapSec + 1e-6;
  for (const p of pauses) {
    if (p < minSec) continue;
    if (p > maxSec) break;
    const dist = Math.abs(p - targetSec);
    if (dist < bestDist) {
      bestDist = dist;
      best = p;
    }
  }
  return best;
}

function isCjkDominant(text: string): boolean {
  const cjk = (text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu) || []).length;
  return cjk >= Math.max(4, text.length * 0.28);
}

function splitTextBalanced(text: string, maxChars: number): string[] {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (!trimmed || trimmed.length <= maxChars) return trimmed ? [trimmed] : [];
  const cjk = isCjkDominant(trimmed);
  const targetPieces = Math.max(2, Math.ceil(trimmed.length / Math.max(8, Math.floor(maxChars * 0.85))));
  const ideal = trimmed.length / targetPieces;

  const sentenceUnits = trimmed
    .split(/(?<=[。！？.!?…]["'”’」』)\]]*)\s*/u)
    .map((s) => s.trim())
    .filter(Boolean);

  const pieces: string[] = [];
  const pushOrSplit = (unit: string) => {
    if (unit.length <= maxChars) {
      pieces.push(unit);
      return;
    }
    const clauses = unit
      .split(/(?<=[，；、,;：:])\s*/u)
      .map((s) => s.trim())
      .filter(Boolean);
    if (clauses.length > 1) {
      let buf = "";
      for (const cl of clauses) {
        const sep = !buf || cjk ? "" : " ";
        if (buf && buf.length + sep.length + cl.length > maxChars) {
          pushOrSplit(buf);
          buf = cl;
        } else {
          buf = buf ? `${buf}${sep}${cl}` : cl;
        }
      }
      if (buf) pushOrSplit(buf);
      return;
    }
    const mid = Math.floor(unit.length / 2);
    const minCut = Math.max(4, Math.floor(unit.length * 0.3));
    const maxCut = Math.min(unit.length - 4, Math.ceil(unit.length * 0.72));
    const connRe = cjk
      ? /(?:但是|不过|所以|因为|而且|然后|其实|如果|或者|就是|那么|于是|虽然|另外|同时)/g
      : /\b(?:and|but|so|because|however|while|when|which|that|then|although|where)\b/gi;
    let bestCut = -1;
    let bestDist = Infinity;
    for (const m of unit.matchAll(connRe)) {
      const idx = m.index ?? -1;
      if (idx >= minCut && idx <= maxCut) {
        const d = Math.abs(idx - mid);
        if (d < bestDist) {
          bestDist = d;
          bestCut = idx;
        }
      }
    }
    if (bestCut < 0 && !cjk) {
      for (let d = 0; d <= maxCut - minCut; d++) {
        if (mid + d <= maxCut && unit[mid + d] === " ") {
          bestCut = mid + d;
          break;
        }
        if (mid - d >= minCut && unit[mid - d] === " ") {
          bestCut = mid - d;
          break;
        }
      }
    }
    if (bestCut < 0) bestCut = mid;
    const left = unit.slice(0, bestCut).trim();
    const right = unit.slice(bestCut).trim();
    if (!left || !right) {
      pieces.push(unit);
      return;
    }
    pushOrSplit(left);
    pushOrSplit(right);
  };

  for (const u of sentenceUnits) pushOrSplit(u);

  const packed: string[] = [];
  for (const p of pieces) {
    const prev = packed.at(-1);
    const sep = cjk ? "" : " ";
    if (
      prev &&
      (prev.length < Math.max(5, ideal * 0.4) || p.length < Math.max(5, ideal * 0.35)) &&
      prev.length + sep.length + p.length <= maxChars
    ) {
      packed[packed.length - 1] = `${prev}${sep}${p}`;
    } else {
      packed.push(p);
    }
  }
  return packed.length ? packed : [trimmed];
}

/**
 * Splits overly long subtitle cues (e.g., 20s unsegmented `gpt-transcribe` blobs,
 * fast talking-head Chinese videos, or runaway LLM outputs) into crisp single-line
 * cues aligned to PCM speech pauses when available.
 */
export function splitLongCueWithPauses(
  cue: PipelineCue,
  pauses?: readonly number[],
  opts: { maxCjkChars?: number; maxLatinChars?: number; maxDurationSec?: number } = {}
): PipelineCue[] {
  const maxCjk = opts.maxCjkChars ?? 22;
  const maxLatin = opts.maxLatinChars ?? 76;
  const maxDur = opts.maxDurationSec ?? 5.2;

  const text = String(cue.text || "").trim();
  const zh = String(cue.translation || "").trim();
  const dur = cue.endSec - cue.startSec;
  if (!Number.isFinite(dur) || dur <= 0.6) return [cue];

  const hasZh = Boolean(zh);
  const zhLimit = hasZh && isCjkDominant(zh) ? maxCjk : maxLatin;
  const zhLong = hasZh && zh.length > zhLimit;
  const srcLimit = isCjkDominant(text) ? maxCjk : maxLatin;
  const srcLong = text.length > srcLimit;
  const durLong = dur > maxDur && (hasZh ? zh.length > (isCjkDominant(zh) ? 14 : 42) : text.length > (isCjkDominant(text) ? 14 : 42));
  if (!zhLong && !srcLong && !durLong) return [cue];

  const primary = hasZh ? zh : text;
  const primaryLimit = hasZh ? zhLimit : srcLimit;
  const primaryParts = splitTextBalanced(primary, primaryLimit);
  if (primaryParts.length <= 1) return [cue];

  const srcParts = hasZh && text ? splitTextBalanced(text, Math.max(24, Math.ceil(text.length / primaryParts.length) + 8)) : null;

  const weights = primaryParts.map((p) => Math.max(3, p.length));
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const starts: number[] = [cue.startSec];
  let acc = 0;
  for (let i = 1; i < primaryParts.length; i++) {
    acc += weights[i - 1];
    const prop = cue.startSec + (acc / totalWeight) * dur;
    const minSec = starts[i - 1] + 0.4;
    const maxSec = cue.endSec - 0.4 * (primaryParts.length - i);
    const snapped = pauses?.length ? snapToNearestPause(prop, pauses, minSec, maxSec, 0.55) : prop;
    starts.push(Math.max(minSec, Math.min(maxSec, snapped)));
  }

  return primaryParts.map((part, i) => {
    const s = Number(starts[i].toFixed(3));
    const e = Number((i < primaryParts.length - 1 ? starts[i + 1] : cue.endSec).toFixed(3));
    let mappedSrc = part;
    if (hasZh) {
      if (srcParts && srcParts.length === primaryParts.length) {
        mappedSrc = srcParts[i];
      } else if (srcParts && srcParts.length > 0) {
        const from = Math.floor((i * srcParts.length) / primaryParts.length);
        const to = Math.max(from + 1, Math.floor(((i + 1) * srcParts.length) / primaryParts.length));
        mappedSrc = srcParts.slice(from, to).join(isCjkDominant(text) ? "" : " ");
      } else {
        mappedSrc = text;
      }
    }
    return {
      ...cue,
      startSec: s,
      endSec: Math.max(s + 0.35, e),
      text: mappedSrc,
      translation: hasZh ? part : "",
    };
  });
}

export function parseSegmentOnlyResponse(raw: unknown): string[] {
  const cleaned =
    typeof raw === "string" ? raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "") : raw;
  const data = typeof cleaned === "string" ? JSON.parse(cleaned) : cleaned;
  const rows = Array.isArray(data)
    ? data
    : (data as { cues?: unknown[]; items?: unknown[] })?.cues || (data as { items?: unknown[] })?.items;
  if (!Array.isArray(rows) || !rows.length) throw new Error("AI 断句结果为空");
  const out: string[] = [];
  for (const row of rows) {
    if (typeof row === "string") {
      const t = row.trim();
      if (t) out.push(t);
    } else if (row && typeof row === "object") {
      const obj = row as Record<string, unknown>;
      const t = String(obj.text ?? obj.en ?? obj.zh ?? obj.t ?? "").trim();
      if (t) out.push(t);
    }
  }
  if (!out.length) throw new Error("AI 断句结果为空");
  return out;
}

export function alignTextCuesWithPauses(
  spans: PipelineCue[],
  segmentedTexts: string[],
  pauses?: readonly number[],
  alreadyChinese = false
): PipelineCue[] {
  if (!spans.length || !segmentedTexts.length) return [];
  const aligned = alignResegmentedCues(
    spans,
    segmentedTexts.map((t) => ({ en: t, zh: t })),
    pauses
  );
  if (!aligned.length) {
    if(spans.some((s,i)=>i>0 && dialogueBoundary(spans[i-1],s))) return spans.map(s=>({...s,translation:"",alreadyChinese}));
    const startSec = spans[0].startSec;
    const endSec = Math.max(...spans.map(s => s.endSec));
    const dur = Math.max(0.4, endSec - startSec);
    const weights = segmentedTexts.map((t) => Math.max(3, t.length));
    const total = weights.reduce((a, b) => a + b, 0);
    const starts = [startSec];
    let acc = 0;
    for (let i = 1; i < segmentedTexts.length; i++) {
      acc += weights[i - 1];
      const prop = startSec + (acc / total) * dur;
      const minSec = starts[i - 1] + 0.35;
      const maxSec = endSec - 0.35 * (segmentedTexts.length - i);
      const snapped = pauses?.length ? snapToNearestPause(prop, pauses, minSec, maxSec, 0.55) : prop;
      starts.push(Math.max(minSec, Math.min(maxSec, snapped)));
    }
    return segmentedTexts.map((text, i) => ({
      startSec: Number(starts[i].toFixed(3)),
      endSec: Number((i < segmentedTexts.length - 1 ? starts[i + 1] : endSec).toFixed(3)),
      text,
      translation: "",
      speaker: spans[0].speaker || "",
      language: spans[0].language,
      alreadyChinese,
      needsTranslation: false,
    }));
  }
  return aligned.map((c) => ({
    ...c,
    translation: "",
    language: spans[0].language,
    alreadyChinese,
    needsTranslation: false,
  }));
}

export function batchBudget(
  ahead: number,
  { burst = false, asrSec = 0, translationSec = 0 }: { burst?: boolean; asrSec?: number; translationSec?: number } = {}
): BatchBudget {
  const seconds = Math.max(0, Math.min(60, Number(ahead) || 0));
  const safetySec = Math.max(5, seconds * 0.2, asrSec + translationSec + 1);
  const urgentSec = Math.max(3, translationSec + 1, safetySec - Math.max(2, asrSec + 0.5));
  const usable = Math.max(0, seconds - safetySec);
  const targetBatchDur = Math.min(burst ? 4 : 38, usable * 0.8, seconds * 0.6);
  const previewSec = burst ? 0 : Math.min(12, usable - targetBatchDur);
  return {
    targetBatchDur,
    safetySec,
    urgentSec,
    previewSec,
    refillSec: Math.max(urgentSec, seconds - targetBatchDur),
    maxDur: burst ? 5 : Math.min(40, Math.max(6, targetBatchDur + 2)),
    maxSpans: burst ? 3 : Math.min(28, Math.max(4, Math.ceil(seconds * 0.55))),
    maxChars: burst ? 240 : Math.min(1500, Math.max(300, Math.round(seconds * 30))),
    previewCount: burst ? 0 : Math.min(8, Math.ceil(previewSec * 0.65)),
    burst,
  };
}

export function planSemanticBatch<T extends PipelineCue>(
  rows: T[],
  now: number,
  budget: BatchBudget,
  drain = false
): { spans: T[]; preview: T[]; urgent: boolean } | null {
  if (!rows.length) return null;
  const spans: T[] = [];
  const preview: T[] = [];
  const first = rows[0].startSec;
  const urgent = budget.burst || first - now <= budget.urgentSec;
  let chars = 0;
  let full = false;
  for (const row of rows) {
    const prev = spans.at(-1);
    if (
      prev &&
      (row.startSec - prev.endSec > 3 ||
        row.endSec - first > budget.maxDur ||
        spans.length >= budget.maxSpans ||
        chars + row.text.length > budget.maxChars)
    ) {
      full = true;
      break;
    }
    spans.push(row);
    chars += row.text.length;
    if (row.endSec - first >= budget.targetBatchDur) {
      full = true;
      break;
    }
  }
  const end = Math.max(...spans.map(s => s.endSec));
  let previewChars = 0;
  for (const row of rows.slice(spans.length)) {
    if (
      preview.length >= budget.previewCount ||
      row.startSec >= end + budget.previewSec ||
      previewChars + row.text.length > 800
    ) {
      break;
    }
    preview.push(row);
    previewChars += row.text.length;
  }
  const contextReady =
    rows.some(row => row.endSec >= end + budget.previewSec) ||
    preview.length >= budget.previewCount ||
    (rows[spans.length] != null && rows[spans.length].startSec > end + 3);
  if (!urgent && !drain && (!full || !contextReady || end - first < Math.min(3, budget.targetBatchDur))) return null;
  return { spans, preview, urgent };
}

const cueEnds = new WeakMap<PipelineCue[], number[]>();
function firstPossibleCue(cues: PipelineCue[], now: number) {
  let prefix = cueEnds.get(cues);
  if (!prefix || prefix.length !== cues.length) {
    prefix = [];
    for (const c of cues) prefix.push(Math.max(prefix.at(-1) ?? -Infinity, c.endSec));
    cueEnds.set(cues, prefix);
  }
  let lo = 0,
    hi = prefix.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (prefix[mid] <= now) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
export function cueAt<T extends PipelineCue>(cues: T[], now: number): T | null {
  if (!Number.isFinite(now) || !cues.length) return null;
  // Binary search for the rightmost cue with startSec <= now
  let lo = 0;
  let hi = cues.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid].startSec <= now) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (idx < 0) return null;
  // Check idx and a small window backwards for any active overlapping cue (earliest startSec <= now with endSec > now)
  let active: T | null = null;
  const minScan = firstPossibleCue(cues, now);
  for (let i = minScan; i <= idx; i++) {
    if (cues[i].endSec > now) {
      active = cues[i];
      break;
    }
  }
  if (active) return active;
  const last = cues[idx];
  const readSec = Math.min(6.5, Math.max(3.2, (last.translation || last.text || "").length * 0.14));
  return now <= Math.max(last.endSec + 2.5, last.startSec + readSec) ? last : null;
}

const DIALOGUE_DASH_RE = /^(?:[-–—]|>>)\s*/;

/**
 * Cinema dual-line cue selector: returns up to `max` (default 2) simultaneously active
 * overlapping cues — or a rapid speaker-switch / `- ` dialogue volley — in stable
 * chronological order so overlapping arguments display cleanly without vertical jumping.
 * For normal single-speaker speech, returns `[cueAt(cues, now)]` (or `[]`).
 */
export function activeCuesAt<T extends PipelineCue>(cues: T[], now: number, max = 2): T[] {
  if (!Number.isFinite(now) || !cues.length || max <= 0) return [];
  if (max === 1) {
    const single = cueAt(cues, now);
    return single ? [single] : [];
  }

  let lo = 0;
  let hi = cues.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid].startSec <= now) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (idx < 0) return [];

  const minScan = firstPossibleCue(cues,now);
  const overlapping: { cue: T; index: number }[] = [];
  for (let i = minScan; i <= idx; i++) {
    const c = cues[i];
    if (c.endSec > now) {
      const dup = overlapping.some(
        (o) => o.cue.speaker===c.speaker && Math.abs(o.cue.startSec - c.startSec) < 0.05 && (o.cue.translation || o.cue.text) === (c.translation || c.text)
      );
      if (!dup) overlapping.push({ cue: c, index: i });
    }
  }

  // 1. True simultaneous overlap (e.g. argument / interruption): keep latest `max` in stable startSec order
  if (overlapping.length >= 2) {
    return overlapping.slice(-max).map((o) => o.cue);
  }

  // 2. Single active cue: check for rapid back-and-forth dialogue volley right after a different speaker or `- ` cue
  if (overlapping.length === 1) {
    const { cue: cur, index: curIdx } = overlapping[0];
    if (curIdx > 0) {
      const prev = cues[curIdx - 1];
      const gapBetween = cur.startSec - prev.endSec;
      const sincePrevEnded = now - prev.endSec;
      const sameSpeaker = Boolean(prev.speaker && cur.speaker && prev.speaker === cur.speaker);
      const speakerSwitched = Boolean(prev.speaker && cur.speaker && prev.speaker !== cur.speaker);
      const hasDialogueDash =
        DIALOGUE_DASH_RE.test(cur.translation || "") ||
        DIALOGUE_DASH_RE.test(cur.text || "") ||
        DIALOGUE_DASH_RE.test(prev.translation || "") ||
        DIALOGUE_DASH_RE.test(prev.text || "");
      const isVolley = speakerSwitched || (!sameSpeaker && hasDialogueDash);
      if (gapBetween <= 0.8 && sincePrevEnded >= 0 && sincePrevEnded <= 2.4 && isVolley) {
        return [prev, cur];
      }
    }
    return [cur];
  }

  // 3. No active overlap: hold the most recent cue briefly for reading comfort (identical to cueAt)
  const fallback = cueAt(cues, now);
  return fallback ? [fallback] : [];
}

export function dvrBackSec(
  v: { seekable?: TimeRanges; ended?: boolean; seeking?: boolean; currentTime: number } | null | undefined,
  requested: number,
  ahead: number
): number {
  if (!v?.seekable || v.ended || v.seeking || !Number.isFinite(v.currentTime) || ahead >= 4) return 0;
  for (let i = 0; i < v.seekable.length; i++) {
    const end = v.seekable.end(i);
    const start = v.seekable.start(i);
    if (v.currentTime < start || v.currentTime > end + 0.25 || end - v.currentTime >= 4) continue;
    const room = Math.floor((v.currentTime - start) * 2) / 2;
    return room >= Math.min(4, requested) ? Math.min(room, requested) : 0;
  }
  return 0;
}

export function planBatch<T extends PipelineCue>(
  cues: T[],
  now: number,
  horizon = 45,
  cache: Map<unknown, unknown> = new Map(),
  bufferedAhead = Infinity
): { targets: T[]; preview: T[] } {
  const limit = now + Math.min(90, horizon, bufferedAhead);
  const targets: T[] = [];
  let last = -1;
  for (let i = 0; i < cues.length && cues[i].startSec < limit; i++) {
    const c = cues[i];
    if (c.endSec <= now || c.translation || c.alreadyChinese || cache.has(c.id)) continue;
    targets.push(c);
    last = i;
    if (targets.length === 8) break;
  }
  return { targets, preview: last < 0 ? [] : cues.slice(last + 1, last + 3) };
}

function decodeHtmlEntities(str: string): string {
  return String(str || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function parseCueTimestamp(raw: string): number | null {
  const m = String(raw || "")
    .trim()
    .match(/^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/);
  if (!m) return null;
  const h = m[1] ? Number(m[1]) : 0;
  const min = Number(m[2]);
  const sec = Number(m[3]);
  const ms = m[4] ? Number(m[4].padEnd(3, "0")) : 0;
  const total = h * 3600 + min * 60 + sec + ms / 1000;
  return Number.isFinite(total) && total >= 0 ? total : null;
}

export function isNonSubtitleUrl(urlLike: string): boolean {
  const s = String(urlLike || "").toLowerCase();
  return /(?:^|[/?&._-])(?:thumbnails?|chapters?|sprites?|storyboards?|previews?|trickplay|bif)(?:$|[/?&._-])/i.test(
    s
  );
}

function looksLikeSpriteCue(text: string): boolean {
  const t = String(text || "").trim();
  return (
    /#xywh=\d+,\d+,\d+,\d+/i.test(t) ||
    /^(?:https?:\/\/|\/|\.\.?\/)?[^\s]+\.(?:jpe?g|png|webp|gif)(?:[?#][^\s]*)?$/i.test(t)
  );
}

export function parseHlsMasterSubtitles(
  m3u8Text: string,
  baseUrl: string
): { languageCode: string; name: string; uri: string; isDefault: boolean }[] {
  const text = String(m3u8Text || "");
  if (!text.includes("#EXTM3U")) return [];
  const out: { languageCode: string; name: string; uri: string; isDefault: boolean }[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("#EXT-X-MEDIA:")) continue;
    if (!/\bTYPE=SUBTITLES\b/i.test(line)) continue;
    const attrs: Record<string, string> = {};
    for (const m of line.matchAll(/([A-Z0-9-]+)=("([^"]*)"|[^,]*)/gi)) {
      attrs[m[1].toUpperCase()] = m[3] !== undefined ? m[3] : m[2];
    }
    if (!attrs.URI) continue;
    let href = attrs.URI;
    try {
      href = new URL(attrs.URI, baseUrl).href;
    } catch {}
    out.push({
      languageCode: (attrs.LANGUAGE || "und").toLowerCase(),
      name: attrs.NAME || attrs.LANGUAGE || "Subtitles",
      uri: href,
      isDefault: /^YES$/i.test(attrs.DEFAULT || ""),
    });
  }
  return out;
}

export function parseHlsSubtitlePlaylist(m3u8Text: string, baseUrl: string): string[] {
  const text = String(m3u8Text || "");
  if (!text.includes("#EXTM3U")) return [];
  const uris: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (!/\.(?:vtt|webvtt|srt)(?:$|[?#])/i.test(line) && !/subtitle|caption|text/i.test(line)) continue;
    try {
      const href = new URL(line, baseUrl).href;
      if (!uris.includes(href)) uris.push(href);
    } catch {}
  }
  return uris;
}

export function parseTextTrackCue(text:string,startSec:number,endSec:number) {
  return parseVttOrSrt("00:00.000 --> 00:01.000\n"+text).map(c=>({...c,startSec,endSec}));
}
export function parseVttOrSrt(payload: string): PipelineCue[] {
  const raw = String(payload || "")
    .replace(/^\ufeff/, "")
    .replace(/\r\n?/g, "\n");
  if (!raw.trim()) return [];
  const blocks = raw.split(/\n{2,}/);
  const rows: PipelineCue[] = [];
  let spriteCount = 0;
  for (const block of blocks) {
    const lines = block
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) continue;
    if (/^(?:WEBVTT\b|NOTE\b|STYLE\b|REGION\b)/i.test(lines[0])) continue;
    const arrowIdx = lines.findIndex((l) => l.includes("-->"));
    if (arrowIdx < 0) continue;
    const timeLine = lines[arrowIdx];
    const parts = timeLine.split("-->");
    if (parts.length < 2) continue;
    const startSec = parseCueTimestamp(parts[0].trim());
    const endToken = parts[1].trim().split(/\s+/)[0];
    const endSec = parseCueTimestamp(endToken);
    if (startSec == null || endSec == null || endSec <= startSec) continue;
    const textLines = lines.slice(arrowIdx + 1);
    if (!textLines.length) continue;
    for (const rawText of textLines.join("\n").split(/(?:\n(?=(?:[-–—]|>>)\s*)|(?=<v(?:\.[^>\s]+)*\s+))/i)) {
      const voiceMatch = rawText.trim().match(/^<v(?:\.[^>\s]+)*\s+([^>]+)>/i);
      const speaker = voiceMatch ? voiceMatch[1].trim().slice(0, 20) : "";
      const text = decodeHtmlEntities(
        rawText
          .replace(/<\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}>/g, "")
          .replace(/<\/?[^>]+>/g, "")
          .replace(/\{\\[^}]+\}/g, "")
      )
        .replace(/[\u200b-\u200f\ufeff]/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (!text) continue;
      if (looksLikeSpriteCue(text)) {
        spriteCount++;
        continue;
      }
      const prev = rows.at(-1);
      if (prev && Math.abs(prev.startSec - startSec) < 0.02 && (prev.speaker || "") === speaker && prev.text === text) {
        prev.endSec = Math.max(prev.endSec, endSec);
        continue;
      }
      rows.push(speaker ? { startSec, endSec, text, speaker } : { startSec, endSec, text });
    }
  }
  if (spriteCount > 0 && rows.length === 0) return [];
  rows.sort((a, b) => a.startSec - b.startSec);
  return rows;
}
