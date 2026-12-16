/**
 * Service Worker CORS-free media fetcher for Tier 3 (One-For-All Direct Media pipeline).
 * Hardened against SSRF (blocks private/loopback/local hosts, credentials: "omit",
 * validates redirect targets), enforces streaming byte caps, verifies exact HTTP 206
 * Content-Range offsets, and caps total RPC payload well below Chrome's 64 MiB limit.
 */
import {
  alignMp3Frames,
  assembleMp4Audio,
  demuxMpegTsAudio,
  detectId3v2Size,
  findMoovCandidatesInTail,
  hlsAes128Iv,
  type HlsMediaPlaylist,
  locateMp4Moov,
  type Mp3AudioIndex,
  type Mp4AudioIndex,
  parseHlsMediaSegments,
  parseMp3AudioIndex,
  parseMp4AudioIndex,
  parseMpegTsProbeInfo,
  planMp3AudioRange,
  planMp4AudioRanges,
  planMpegTsRange,
  selectHlsAudioPlaylistUrl,
  type TsAudioIndex, type TsDemuxState, type HlsSegmentKey, scanMpegTsMeta, elementaryDuration,
} from "../../shared/direct-media-core.ts";

const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
const MAX_MOOV_BYTES = 16 * 1024 * 1024;
const MAX_ID3_SKIP_BYTES = 8 * 1024 * 1024;
const MAX_SEGMENT_BYTES = 8 * 1024 * 1024;
const MAX_WINDOW_BYTES = 12 * 1024 * 1024; // ~16 MiB base64 << Chrome 64 MiB RPC limit
const MAX_REDIRECTS = 10;
const FETCH_TIMEOUT_MS = 15_000;

export type DirectMediaSession =
  | {
      kind: "mp4";
      url: string;
      index: Mp4AudioIndex;
      totalSize: number;
    }
  | {
      kind: "mp3";
      url: string;
      index: Mp3AudioIndex;
      totalSize: number;
    }
  | {
      kind: "hls";
      audioTrack?: string;
      tsCarry?: { next: number; discontinuity: number; state: TsDemuxState };
      url: string;
      playlist: HlsMediaPlaylist;
      initBytes: Uint8Array | null;
      keyCache: Map<string, CryptoKey>;
    }
  | {
      kind: "ts";
      url: string;
      index: TsAudioIndex;
      totalSize: number;
    };

export function directSessionDurationSec(session: DirectMediaSession): number {
  return session.kind === "hls" ? session.playlist.totalDurationSec : session.index.durationSec;
}

export interface DirectAudioChunkPayload {
  id: number;
  startSec: number;
  endSec: number;
  dataBase64: string;
  discontinuity?:number;
}

export interface DirectAudioWindowResult {
  ok: true;
  kind: "mp4" | "mp3" | "hls" | "ts";
  initBase64: string;
  segments: DirectAudioChunkPayload[];
  durationSec: number;
  isLive: boolean;
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || !h.includes(".")) return true; // rejects localhost, intranet single-label names, IPv6 literals
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) {
    return true;
  }
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  }
  return false;
}

export function isAllowedMediaUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return false;
    if (u.username || u.password) return false;
    if (isPrivateOrLocalHost(u.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

function bytesToBase64(b: Uint8Array): string {
  if (!b.length) return "";
  let str = "";
  for (let i = 0; i < b.length; i += 8192) {
    str += String.fromCharCode(...b.subarray(i, i + 8192));
  }
  return btoa(str);
}

function parseContentRange(header: string | null): { start: number; end: number; total: number } | null {
  if (!header) return null;
  const m = header.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = m[3] === "*" ? end + 1 : Number(m[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || !Number.isSafeInteger(total)) {
    return null;
  }
  return { start, end, total };
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
  const cl = Number(res.headers.get("content-length") || 0);
  if (cl > maxBytes) {
    try { await res.body?.cancel(); } catch {}
    throw new Error("媒体分片超出安全体积上限");
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error("媒体分片超出安全体积上限");
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("媒体分片超出安全体积上限");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function fetchBytes(
  initialUrl: string,
  { range, signal, maxBytes }: { range?: [number, number]; signal: AbortSignal; maxBytes: number }
): Promise<{ data: Uint8Array; status: number; totalSize: number; rangeStart: number; finalUrl: string }> {
  let url = initialUrl;
  const combined = AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isAllowedMediaUrl(url)) {
      throw new Error("拒绝访问非公开媒体地址");
    }
    const headers: Record<string, string> = {};
    if (range) headers.Range = `bytes=${range[0]}-${range[1]}`;
    const res = await fetch(url, {
      method: "GET",
      headers,
      credentials: "omit",
      redirect: "manual",
      signal: combined,
    });
    if (res.url && !isAllowedMediaUrl(res.url)) {
      try {
        await res.body?.cancel();
      } catch {}
      throw new Error("拒绝访问非公开媒体地址");
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      try {
        await res.body?.cancel();
      } catch {}
      if (!loc || hop === MAX_REDIRECTS) throw new Error(`HTTP ${res.status}`);
      url = new URL(loc, url).href;
      continue;
    }
    const resolvedUrl = res.url && isAllowedMediaUrl(res.url) ? res.url : url;
    if (!res.ok && res.status !== 206) {
      try {
        await res.body?.cancel();
      } catch {}
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await readBoundedBytes(res, maxBytes);
    const cr = parseContentRange(res.headers.get("content-range"));
    if (range && res.status === 206) {
      if (!cr || cr.start !== range[0] || data.byteLength !== cr.end - cr.start + 1) {
        throw new Error("Range 响应区间不匹配");
      }
      const expectedEnd = Math.min(range[1], cr.total - 1);
      if (cr.end < expectedEnd) {
        throw new Error("Range 响应数据不完整");
      }
      return { data, status: 206, totalSize: cr.total, rangeStart: cr.start, finalUrl: resolvedUrl };
    }
    const cl = Number(res.headers.get("content-length") || 0);
    return {
      data,
      status: res.status,
      totalSize: cr?.total || (cl > 0 ? cl : data.byteLength),
      rangeStart: cr?.start ?? 0,
      finalUrl: resolvedUrl,
    };
  }
  throw new Error("重定向次数超限");
}

async function fetchText(url: string, signal: AbortSignal): Promise<{ text: string; finalUrl: string }> {
  const { data, finalUrl } = await fetchBytes(url, { signal, maxBytes: MAX_PLAYLIST_BYTES });
  return { text: new TextDecoder("utf-8").decode(data), finalUrl };
}

async function decryptHls(
  data: Uint8Array,
  key: HlsSegmentKey,
  seq: number,
  cache: Map<string, CryptoKey>,
  signal: AbortSignal
) {
  const cached = cache.get(key.uri);
  for (let attempt = 0; ; attempt++) {
    let cryptoKey = cache.get(key.uri);
    if (!cryptoKey) {
      const res = await fetchBytes(key.uri, { signal, maxBytes: 64 });
      if (res.data.length !== 16) throw new Error("HLS AES-128 密钥长度异常");
      cryptoKey = await crypto.subtle.importKey("raw", new Uint8Array(res.data), "AES-CBC", false, ["decrypt"]);
      if (cache.size >= 16) cache.delete(cache.keys().next().value!);
      cache.set(key.uri, cryptoKey);
    }
    try {
      return new Uint8Array(
        await crypto.subtle.decrypt(
          { name: "AES-CBC", iv: new Uint8Array(hlsAes128Iv(key, seq)) },
          cryptoKey,
          new Uint8Array(data)
        )
      );
    } catch (err) {
      cache.delete(key.uri);
      if (!cached || attempt) throw err;
    }
  }
}
async function probeHls(
  url: string,
  signal: AbortSignal,
  language?: string,
  track?: string
): Promise<DirectMediaSession | null> {
  if (!isAllowedMediaUrl(url)) return null;
  let { text, finalUrl: targetUrl } = await fetchText(url, signal);
  if (!text.trimStart().startsWith("#EXTM3U")) return null;

  let audioTrack = "";
  if (/#EXT-X-STREAM-INF:|#EXT-X-MEDIA:/i.test(text)) {
    const child = selectHlsAudioPlaylistUrl(text, targetUrl, language, track, (label) => {
      audioTrack = label;
    });
    if (!child || !isAllowedMediaUrl(child)) return null;
    const childRes = await fetchText(child, signal);
    targetUrl = childRes.finalUrl;
    text = childRes.text;
    if (!text.trimStart().startsWith("#EXTM3U")) return null;
  }

  const playlist = parseHlsMediaSegments(text, targetUrl);
  // Reject live sliding windows, unsupported DRM (SAMPLE-AES etc.), and BYTERANGE playlists.
  // Standard AES-128 HLS and #EXT-X-DISCONTINUITY VOD playlists are supported.
  if (
    playlist.unsupportedEncryption ||
    playlist.isLive ||
    playlist.hasByterange ||
    playlist.segments.some((s) => s.map && !isAllowedMediaUrl(s.map.uri)) ||
    !playlist.segments.length
  ) {
    return null;
  }

  const keyCache = new Map<string, CryptoKey>();
  const first = playlist.segments[0].map;
  let initBytes: Uint8Array | null = null;
  if (first) {
    const { data } = await fetchBytes(first.uri, { signal, maxBytes: MAX_MOOV_BYTES });
    initBytes = first.key ? await decryptHls(data, first.key, 0, keyCache, signal) : data;
  }
  return { kind: "hls", url: targetUrl, playlist, initBytes, keyCache, audioTrack };
}

async function probeMp4(url: string, signal: AbortSignal): Promise<DirectMediaSession | null> {
  if (!isAllowedMediaUrl(url)) return null;
  const head = await fetchBytes(url, { range: [0, 65535], signal, maxBytes: MAX_MOOV_BYTES });
  const located = locateMp4Moov(head.data, head.totalSize);
  if (located.status === "invalid") return null;

  let index: Mp4AudioIndex | null = null;
  if (located.status === "found") {
    const moovLen = located.end - located.start;
    if (moovLen > MAX_MOOV_BYTES) return null;
    const moovBytes =
      located.end <= head.data.length
        ? head.data.subarray(located.start, located.end)
        : (
            await fetchBytes(head.finalUrl, {
              range: [located.start, located.end - 1],
              signal,
              maxBytes: MAX_MOOV_BYTES,
            })
          ).data;
    index = parseMp4AudioIndex(moovBytes);
  } else {
    // moov is at the tail (after mdat): try candidates from end backwards to ignore false hits in mdat
    let tailData: Uint8Array;
    let tailOffset: number;
    if (head.status !== 206 && head.totalSize <= head.data.length) {
      tailData = head.data;
      tailOffset = 0;
    } else {
      const wantStart = Math.max(0, Math.min(located.hintStart, head.totalSize - 512 * 1024));
      tailOffset = head.totalSize - wantStart > MAX_MOOV_BYTES ? Math.max(0, head.totalSize - 512 * 1024) : wantStart;
      const tailRes = await fetchBytes(head.finalUrl, {
        range: [tailOffset, head.totalSize - 1],
        signal,
        maxBytes: MAX_MOOV_BYTES,
      });
      tailData = tailRes.data;
    }

    const candidates = findMoovCandidatesInTail(tailData, tailOffset, head.totalSize);
    for (const cand of candidates) {
      if (cand.end - cand.start > MAX_MOOV_BYTES) continue;
      let moovBytes: Uint8Array;
      if (cand.start >= tailOffset && cand.end <= tailOffset + tailData.length) {
        moovBytes = tailData.subarray(cand.start - tailOffset, cand.end - tailOffset);
      } else {
        const exact = await fetchBytes(head.finalUrl, {
          range: [cand.start, cand.end - 1],
          signal,
          maxBytes: MAX_MOOV_BYTES,
        });
        moovBytes = exact.data;
      }
      index = parseMp4AudioIndex(moovBytes);
      if (index) break;
    }
  }

  if (!index || !index.chunks.length) return null;
  return { kind: "mp4", url: head.finalUrl, index, totalSize: head.totalSize };
}

async function probeMp3(url: string, signal: AbortSignal): Promise<DirectMediaSession | null> {
  if (!isAllowedMediaUrl(url)) return null;
  const head = await fetchBytes(url, { range: [0, 65535], signal, maxBytes: MAX_SEGMENT_BYTES });
  if (head.totalSize < 8192) return null;

  let index = parseMp3AudioIndex(head.data, 0, head.totalSize);
  if (!index) {
    const id3Size = detectId3v2Size(head.data);
    if (id3Size >= head.data.length && id3Size < head.totalSize - 4096 && id3Size <= MAX_ID3_SKIP_BYTES) {
      const afterId3End = Math.min(head.totalSize - 1, id3Size + 32767);
      const afterId3 = await fetchBytes(head.finalUrl, {
        range: [id3Size, afterId3End],
        signal,
        maxBytes: MAX_SEGMENT_BYTES,
      });
      if (afterId3.status === 206 || afterId3.rangeStart === id3Size) {
        index = parseMp3AudioIndex(afterId3.data, afterId3.rangeStart, head.totalSize);
      }
    }
  }
  if (!index) return null;
  return { kind: "mp3", url: head.finalUrl, index, totalSize: head.totalSize };
}

async function probeTs(url: string, signal: AbortSignal): Promise<DirectMediaSession | null> {
  if (!isAllowedMediaUrl(url)) return null;
  const head = await fetchBytes(url, { range: [0, 131071], signal, maxBytes: MAX_SEGMENT_BYTES });
  if (head.totalSize < 188 * 4) return null;
  let tailData: Uint8Array | null = null;
  if (head.status === 206 && head.totalSize > head.data.length) {
    const tailStart = Math.max(0, head.totalSize - 131072);
    try {
      const tailRes = await fetchBytes(head.finalUrl, {
        range: [tailStart, head.totalSize - 1],
        signal,
        maxBytes: MAX_SEGMENT_BYTES,
      });
      tailData = tailRes.data;
    } catch {}
  }
  const index = parseMpegTsProbeInfo(head.data, tailData, head.totalSize);
  if (!index) return null;
  return { kind: "ts", url: head.finalUrl, index, totalSize: head.totalSize };
}

export class DirectMediaService {
  private inflight = new WeakMap<DirectMediaSession, Promise<DirectAudioWindowResult>>();

  async probe(
    candidates: { mediaUrl?: string; hlsUrl?: string; language?: string; track?: string },
    signal: AbortSignal
  ): Promise<DirectMediaSession | null> {
    const hlsUrl = candidates.hlsUrl?.trim() || "";
    const mediaUrl = candidates.mediaUrl?.trim() || "";

    const playlistCandidate = hlsUrl || (/\.m3u8(?:$|[?#])/i.test(mediaUrl) ? mediaUrl : "");
    if (playlistCandidate) {
      try {
        const hls = await probeHls(playlistCandidate, signal, candidates.language, candidates.track);
        if (hls) return hls;
      } catch {
        if (signal.aborted) return null;
      }
    }

    if (mediaUrl && !/\.m3u8(?:$|[?#])/i.test(mediaUrl)) {
      const preferMp3 = /\.mp3(?:$|[?#&/])/i.test(mediaUrl);
      const preferTs = /\.ts(?:$|[?#&])/i.test(mediaUrl);
      const order = preferTs
        ? [probeTs, probeMp4, probeMp3]
        : preferMp3
          ? [probeMp3, probeMp4, probeTs]
          : [probeMp4, probeMp3, probeTs];
      for (const fn of order) {
        try {
          const session = await fn(mediaUrl, signal);
          if (session) return session;
        } catch {
          if (signal.aborted) return null;
        }
      }
    }

    return null;
  }

  async fetchWindow(
    session: DirectMediaSession,
    fromSec: number,
    toSec: number,
    signal: AbortSignal
  ): Promise<DirectAudioWindowResult> {
    // Serialize concurrent window fetches per session to bound bandwidth and SW memory
    const prev = this.inflight.get(session);
    const run = (prev?.catch(() => {}) || Promise.resolve()).then(() => {
      signal.throwIfAborted();
      return this._fetchWindowInner(session, fromSec, toSec, signal);
    });
    this.inflight.set(session, run);
    try {
      return await run;
    } finally {
      if (this.inflight.get(session) === run) this.inflight.delete(session);
    }
  }

  private async _fetchWindowInner(
    session: DirectMediaSession,
    fromSec: number,
    toSec: number,
    signal: AbortSignal
  ): Promise<DirectAudioWindowResult> {
    const windowSignal = AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);
    const maxSpanSec = session.kind === "mp3" ? 24 : 12;
    const windowEnd = Math.min(toSec, fromSec + maxSpanSec);

    if (session.kind === "mp3") {
      const range = planMp3AudioRange(session.index, fromSec, windowEnd);
      if (!range) {
        return {
          ok: true,
          kind: "mp3",
          initBase64: "",
          segments: [],
          durationSec: session.index.durationSec,
          isLive: false,
        };
      }
      const expectedLen = range.end - range.start + 1;
      if (expectedLen > MAX_WINDOW_BYTES) throw new Error("直链音频区间过大");
      const res = await fetchBytes(session.url, {
        range: [range.start, range.end],
        signal: windowSignal,
        maxBytes: Math.min(MAX_SEGMENT_BYTES, expectedLen),
      });
      if (res.status !== 206 && range.start > 0) {
        throw new Error("媒体服务器不支持 HTTP Range 局部读取");
      }
      const aligned = alignMp3Frames(res.data, res.rangeStart, session.index);
      if (!aligned) {
        throw new Error("MP3 音频帧对齐失败");
      }
      return {
        ok: true,
        kind: "mp3",
        initBase64: "",
        segments: [
          {
            id: aligned.id,
            startSec: aligned.startSec,
            endSec: aligned.endSec,
            dataBase64: bytesToBase64(aligned.audio),
          },
        ],
        durationSec: session.index.durationSec,
        isLive: false,
      };
    }

    if (session.kind === "mp4") {
      const { chunks, ranges } = planMp4AudioRanges(session.index, fromSec, windowEnd, { maxRanges: 12 });
      if (!chunks.length || !ranges.length) {
        return {
          ok: true,
          kind: "mp4",
          initBase64: "",
          segments: [],
          durationSec: session.index.durationSec,
          isLive: false,
        };
      }
      const totalPlanned = ranges.reduce((acc, r) => acc + (r.end - r.start + 1), 0);
      if (totalPlanned > MAX_WINDOW_BYTES) {
        throw new Error("直链音频区间过大");
      }

      const fetched: { start: number; data: Uint8Array }[] = new Array(ranges.length);
      let actualTotalBytes = 0;
      let cursor = 0;
      const worker = async () => {
        while (cursor < ranges.length) {
          const idx = cursor++;
          const r = ranges[idx];
          const expectedLen = r.end - r.start + 1;
          const res = await fetchBytes(session.url, {
            range: [r.start, r.end],
            signal: windowSignal,
            maxBytes: Math.min(MAX_SEGMENT_BYTES, expectedLen),
          });
          if (res.status !== 206 && r.start > 0) {
            throw new Error("媒体服务器不支持 HTTP Range 局部读取");
          }
          if (res.data.byteLength < expectedLen) {
            throw new Error("Range 音频分片不完整");
          }
          actualTotalBytes += res.data.byteLength;
          if (actualTotalBytes > MAX_WINDOW_BYTES) {
            throw new Error("直链音频窗口体积超限");
          }
          fetched[idx] = { start: res.rangeStart, data: res.data };
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, ranges.length) }, () => worker()));

      const assembled = assembleMp4Audio(session.index, chunks, fetched, fromSec, windowEnd);
      if (!assembled) {
        throw new Error("直链音频拼接失败");
      }
      return {
        ok: true,
        kind: "mp4",
        initBase64: "",
        segments: [
          {
            id: assembled.firstSampleKey,
            startSec: assembled.startSec,
            endSec: assembled.endSec,
            dataBase64: bytesToBase64(assembled.audio),
          },
        ],
        durationSec: session.index.durationSec,
        isLive: false,
      };
    }

    if (session.kind === "ts") {
      const range = planMpegTsRange(session.index, fromSec, windowEnd, Math.min(MAX_SEGMENT_BYTES, 6 * 1024 * 1024));
      if (!range) {
        return {
          ok: true,
          kind: "ts",
          initBase64: "",
          segments: [],
          durationSec: session.index.durationSec,
          isLive: false,
        };
      }
      const idx = session.index;
      const anchors = (idx.anchors ??= []);
      let start = Math.max(0, range.start - 188 * 128);
      const size = Math.min(6 * 1024 * 1024, Math.max(256 * 1024, range.end - start + 1));
      let low = 0,
        high = idx.totalSize;
      for (let attempt = 0; attempt < 9; attempt++) {
        const end = Math.min(idx.totalSize - 1, start + size - 1);
        const res = await fetchBytes(session.url, {
          range: [start, end],
          signal: windowSignal,
          maxBytes: MAX_SEGMENT_BYTES,
        });
        if (res.status !== 206 && start) throw new Error("媒体服务器不支持 HTTP Range 局部读取");
        const { firstPts } = scanMpegTsMeta(res.data, idx.audioPid);
        if (firstPts == null && start) throw new Error("缺少音频 PTS，无法可靠定位");
        const wrap = 8589934592 / 90000;
        const t = firstPts == null ? 0 : (firstPts - idx.firstPtsSec + wrap) % wrap;
        if (t > 0 && t < idx.durationSec && !anchors.some((p) => p.byte === start || p.time === t)) {
          if (anchors.length >= 128) anchors.splice(1, 1);
          anchors.push({ time: t, byte: start });
          anchors.sort((a, b) => a.time - b.time);
        }
        const state: TsDemuxState = {};
        let audio = demuxMpegTsAudio(res.data, idx.audioPid, state);
        if (
          t <= fromSec + 0.25 &&
          (state.pes?.length || state.residual?.length || state.tail?.length) &&
          end + 1 < idx.totalSize
        ) {
          const next = await fetchBytes(session.url, {
            range: [end + 1, Math.min(idx.totalSize - 1, end + 131072)],
            signal: windowSignal,
            maxBytes: 131072,
          });
          const more = demuxMpegTsAudio(next.data, idx.audioPid, state);
          if (more) {
            const full = new Uint8Array((audio?.length || 0) + more.length);
            if (audio) full.set(audio);
            full.set(more, full.length - more.length);
            audio = full;
          }
        }
        const until = t + (audio ? elementaryDuration(audio) : 0);
        if (audio && t <= fromSec + 0.25 && until > fromSec) {
          return {
            ok: true,
            kind: "ts",
            initBase64: "",
            durationSec: idx.durationSec,
            isLive: false,
            segments: [
              { id: 1 + Math.floor(start / 188), startSec: t, endSec: until, dataBase64: bytesToBase64(audio) },
            ],
          };
        }
        if (t > fromSec) high = start;
        else low = start + 188;
        if (low >= high) break;
        start = Math.floor((low + high) / 376) * 188;
      }
      throw new Error("无法按音频 PTS 定位 TS 分片");
    }

    // HLS VOD mode (clear + AES-128 encrypted + discontinuity-tolerant)
    const matching = session.playlist.segments
      .filter((s) => s.endSec > fromSec + 0.001 && s.startSec < windowEnd)
      .slice(0, 3);
    if (!matching.length) {
      return {
        ok: true,
        kind: "hls",
        initBase64: "",
        segments: [],
        durationSec: session.playlist.totalDurationSec,
        isLive: false,
      };
    }

    const out: DirectAudioChunkPayload[] = [];
    const first = matching[0];
    let initBytes = session.initBytes;
    if (first.map !== session.playlist.segments[0].map) {
      initBytes = null;
      if (first.map) {
        const { data } = await fetchBytes(first.map.uri, { signal: windowSignal, maxBytes: MAX_MOOV_BYTES });
        initBytes = first.map.key ? await decryptHls(data, first.map.key, 0, session.keyCache, windowSignal) : data;
      }
    }
    let accumulatedPayloadBytes = initBytes?.byteLength || 0;
    const carry = session.tsCarry;
    let state: TsDemuxState | undefined =
      carry?.next === first.index && carry.discontinuity === first.discontinuity
        ? { ...carry.state, pes: carry.state.pes?.slice() }
        : undefined;
    let pendingStart: number | undefined;
    for (const seg of matching) {
      if (seg.discontinuity !== first.discontinuity || seg.map !== first.map) break;
      if (!isAllowedMediaUrl(seg.uri)) throw new Error("拒绝分片地址");
      const res = await fetchBytes(seg.uri, { signal: windowSignal, maxBytes: MAX_SEGMENT_BYTES });
      const rawSeg = seg.key ? await decryptHls(res.data, seg.key, seg.seq, session.keyCache, windowSignal) : res.data;
      let audioBytes: Uint8Array | null = null;
      if (initBytes) {
        audioBytes = rawSeg;
      } else if (state || (rawSeg.length >= 188 && rawSeg[0] === 0x47)) {
        audioBytes = demuxMpegTsAudio(rawSeg, -1, (state ??= {}));
        if (!audioBytes && (state.pes?.length || state.tail?.length || state.residual?.length)) {
          pendingStart ??= seg.startSec;
          continue;
        }
      } else {
        audioBytes = rawSeg;
      }
      if (!audioBytes?.length) break;
      {
        if (accumulatedPayloadBytes + audioBytes.byteLength > MAX_WINDOW_BYTES) break;
        if (state)
          session.tsCarry = {
            next: seg.index + 1,
            discontinuity: seg.discontinuity,
            state: { ...state, pes: state.pes?.slice() },
          };
        accumulatedPayloadBytes += audioBytes.byteLength;
        out.push({
          id: seg.index + 1,
          discontinuity: seg.discontinuity,
          startSec: pendingStart ?? seg.startSec,
          endSec: seg.endSec,
          dataBase64: bytesToBase64(audioBytes),
        });
        pendingStart = undefined;
      }
    }

    return {
      ok: true,
      kind: "hls",
      initBase64: initBytes ? bytesToBase64(initBytes) : "",
      segments: out,
      durationSec: session.playlist.totalDurationSec,
      isLive: false,
    };
  }
}
