/**
 * Pure binary media extractors for Tier 3 (Direct MP4 Range audio extraction &
 * HLS MPEG-TS -> ADTS AAC / MP3 demuxing). Zero DOM / extension dependencies.
 */

export interface Mp4BoxHeader {
  type: string;
  start: number;
  size: number;
  headerSize: number;
  end: number;
}

export interface AacAudioConfig {
  codec: "aac" | "mp3";
  audioObjectType: number;
  samplingFrequencyIndex: number;
  channelConfiguration: number;
}

export interface Mp4AudioChunk {
  index: number;
  offset: number;
  size: number;
  startSec: number;
  endSec: number;
  sampleSizes: number[];
  sampleEndSecs: number[];
}

export interface Mp4AudioIndex {
  timescale: number;
  durationSec: number;
  audioConfig: AacAudioConfig;
  chunks: Mp4AudioChunk[];
}

export interface ByteRange {
  start: number;
  end: number; // inclusive HTTP byte offset
}

export interface HlsSegmentKey {
  method: "AES-128";
  uri: string;
  iv: Uint8Array | null;
}

export interface HlsMap { uri:string; key:HlsSegmentKey|null }
export interface HlsMediaSegment {
  map?: HlsMap;
  discontinuity: number;
  index: number;
  seq: number;
  uri: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  key?: HlsSegmentKey;
}

export interface HlsMediaPlaylist {
  segments: HlsMediaSegment[];
  initUri: string | null;
  encrypted: boolean;
  unsupportedEncryption: boolean;
  isLive: boolean;
  hasByterange: boolean;
  hasDiscontinuity: boolean;
  hasMultiMap: boolean;
  totalDurationSec: number;
}

export interface TsAudioIndex {
  anchors?: {time:number; byte:number}[];
  audioPid: number;
  firstPtsSec: number;
  durationSec: number;
  bytesPerSec: number;
  totalSize: number;
}

const ADTS_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];
const MAX_MP4_SAMPLES = 500_000;
const MAX_MP4_CHUNKS = 200_000;
const MAX_ADTS_PAYLOAD_BYTES = 8184; // 13-bit ADTS frame_length max (8191) - 7-byte header

function u16(b: Uint8Array, i: number): number {
  return i >= 0 && i + 2 <= b.length ? (b[i] << 8) | b[i + 1] : 0;
}

function u32(b: Uint8Array, i: number): number {
  if (i < 0 || i + 4 > b.length) return 0;
  return ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
}

function u64(b: Uint8Array, i: number): number | null {
  if (i < 0 || i + 8 > b.length) return null;
  const hi = u32(b, i);
  const lo = u32(b, i + 4);
  const val = hi * 2 ** 32 + lo;
  return Number.isSafeInteger(val) ? val : null;
}

function boxType(b: Uint8Array, i: number): string {
  return String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
}

function* iterBoxes(b: Uint8Array, start = 0, end = b.length, allowTruncated = false): Generator<Mp4BoxHeader> {
  const limit = Math.min(b.length, end);
  for (let p = start; p + 8 <= limit; ) {
    let size = u32(b, p);
    let headerSize = 8;
    if (size === 1) {
      if (p + 16 > limit) break;
      const large = u64(b, p + 8);
      if (large == null || large < 16) break;
      size = large;
      headerSize = 16;
    } else if (size === 0) {
      size = limit - p;
    }
    if (size < headerSize) break;
    const boxEnd = p + size;
    if (boxEnd > limit && !allowTruncated) break;
    const type = boxType(b, p + 4);
    yield { type, start: p, size, headerSize, end: boxEnd };
    if (boxEnd > limit) break;
    p = boxEnd;
  }
}

function findChildBox(b: Uint8Array, start: number, end: number, type: string): Mp4BoxHeader | null {
  for (const box of iterBoxes(b, start, end, false)) {
    if (box.type === type) return box;
  }
  return null;
}

/**
 * Inspects the first bytes (e.g. 64 KB) of a progressive MP4 to confirm it is an MP4
 * and locate the `moov` box (either at the head or after `mdat` at the tail).
 */
export function locateMp4Moov(
  headBuf: Uint8Array,
  totalFileSize: number
):
  | { status: "invalid" }
  | { status: "found"; start: number; end: number }
  | { status: "tail"; hintStart: number } {
  if (headBuf.length < 16) return { status: "invalid" };
  let sawFtyp = false;
  let maxEnd = 0;
  for (const box of iterBoxes(headBuf, 0, headBuf.length, true)) {
    if (box.type === "ftyp") sawFtyp = true;
    if (box.type === "moov") {
      if (box.end > totalFileSize) return { status: "invalid" };
      return { status: "found", start: box.start, end: box.end };
    }
    maxEnd = Math.max(maxEnd, box.end);
    if (box.end > headBuf.length) break;
  }
  if (!sawFtyp) return { status: "invalid" };
  const hintStart = maxEnd > 0 && maxEnd < totalFileSize ? maxEnd : Math.max(0, totalFileSize - 512 * 1024);
  return { status: "tail", hintStart };
}

/**
 * Scans a tail buffer (fetched from `tailOffset` in the file) and returns all candidate
 * top-level `moov` box ranges (ordered from last to first so real trailing moov wins over false hits in mdat).
 */
export function findMoovCandidatesInTail(
  tailBuf: Uint8Array,
  tailOffset: number,
  totalFileSize: number
): { start: number; end: number }[] {
  const candidates: { start: number; end: number }[] = [];
  for (let i = 4; i + 4 <= tailBuf.length; i++) {
    if (
      tailBuf[i] === 0x6d && // m
      tailBuf[i + 1] === 0x6f && // o
      tailBuf[i + 2] === 0x6f && // o
      tailBuf[i + 3] === 0x76 // v
    ) {
      const boxStart = i - 4;
      const rawSize = u32(tailBuf, boxStart);
      let size = rawSize;
      let headerSize = 8;
      if (rawSize === 1) {
        const large = u64(tailBuf, boxStart + 8);
        if (large == null || large < 16) continue;
        size = large;
        headerSize = 16;
      } else if (rawSize === 0) {
        size = totalFileSize - (tailOffset + boxStart);
      }
      if (size >= 32 && tailOffset + boxStart + size <= totalFileSize + 16) {
        const childOff = boxStart + headerSize;
        if (childOff + 8 <= tailBuf.length) {
          const ct = boxType(tailBuf, childOff + 4);
          if (["mvhd", "trak", "udta", "mvex", "meta", "pssh"].includes(ct)) {
            candidates.push({ start: tailOffset + boxStart, end: Math.min(totalFileSize, tailOffset + boxStart + size) });
          }
        }
      }
    }
  }
  return candidates.reverse();
}

export function findMoovInTail(
  tailBuf: Uint8Array,
  tailOffset: number,
  totalFileSize: number
): { start: number; end: number } | null {
  return findMoovCandidatesInTail(tailBuf, tailOffset, totalFileSize)[0] || null;
}

function samplingIndexForRate(rate: number): number | null {
  const exact = ADTS_SAMPLE_RATES.indexOf(rate);
  return exact >= 0 ? exact : null;
}

function readDescriptorLen(b: Uint8Array, offset: number, limit: number): { length: number; next: number } | null {
  let length = 0;
  let p = offset;
  for (let i = 0; i < 4; i++) {
    if (p >= limit) return null;
    const byte = b[p++];
    length = (length << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) return { length, next: p };
  }
  return { length, next: p };
}

function parseAudioConfigFromStsd(
  b: Uint8Array,
  stsd: Mp4BoxHeader,
  fallbackRate: number
): AacAudioConfig | null {
  const payload = stsd.start + stsd.headerSize;
  const end = Math.min(b.length, stsd.end);
  if (payload + 16 > end) return null;
  const entryCount = u32(b, payload + 4);
  if (entryCount < 1) return null;
  const entry = findChildBox(b, payload + 8, end, "mp4a") || findChildBox(b, payload + 8, end, ".mp3");
  if (!entry) return null;

  const entryEnd = Math.min(end, entry.end);
  const entryPayload = entry.start + entry.headerSize;
  if (entry.type === ".mp3") {
    return {
      codec: "mp3",
      audioObjectType: 0,
      samplingFrequencyIndex: samplingIndexForRate(fallbackRate) ?? 3,
      channelConfiguration: 2,
    };
  }
  if (entryPayload + 28 > entryEnd) return null;
  const soundVersion = u16(b, entryPayload + 8);
  const channelCount = u16(b, entryPayload + 16) || 2;
  const sampleRate = u16(b, entryPayload + 24) || fallbackRate;
  const childStart = entryPayload + 28 + (soundVersion === 1 ? 16 : soundVersion === 2 ? 36 : 0);
  if (childStart > entryEnd) return null;

  let codec: "aac" | "mp3" = "aac";
  let audioObjectType = 2;
  let samplingFrequencyIndex = samplingIndexForRate(sampleRate);
  let channelConfiguration = channelCount >= 1 && channelCount <= 7 ? channelCount : 2;
  let parsedEsds = false;

  let esds = findChildBox(b, childStart, entryEnd, "esds");
  if (!esds) {
    const wave = findChildBox(b, childStart, entryEnd, "wave");
    if (wave) esds = findChildBox(b, wave.start + wave.headerSize, wave.end, "esds");
  }

  if (esds) {
    const esdsEnd = Math.min(entryEnd, esds.end);
    let p = esds.start + esds.headerSize + 4; // skip version+flags
    while (p + 2 <= esdsEnd) {
      const tag = b[p++];
      const lenInfo = readDescriptorLen(b, p, esdsEnd);
      if (!lenInfo) return null;
      p = lenInfo.next;
      if (p + lenInfo.length > esdsEnd) return null;
      if (tag === 0x03) {
        if (p + 3 > esdsEnd) return null;
        const flags = b[p + 2];
        p += 3;
        if (flags & 0x80) p += 2;
        if (flags & 0x40) {
          if (p >= esdsEnd) return null;
          p += 1 + b[p];
        }
        if (flags & 0x20) p += 2;
      } else if (tag === 0x04) {
        if (p + 13 > esdsEnd) return null;
        const oti = b[p];
        if (oti === 0x6b || oti === 0x69) {
          codec = "mp3";
          parsedEsds = true;
          break;
        }
        if (oti !== 0x40) return null; // unsupported audio codec in mp4a
        p += 13;
      } else if (tag === 0x05) {
        if (lenInfo.length < 2 || p + 2 > esdsEnd) return null;
        const b0 = b[p];
        const b1 = b[p + 1];
        const aot = (b0 >> 3) & 0x1f;
        const sfi = ((b0 & 0x07) << 1) | ((b1 >> 7) & 0x01);
        const ch = (b1 >> 3) & 0x0f;
        // ADTS 2-bit profile only encodes AOT 1..4 (Main, LC, SSR, LTP) and standard 0..12 sample rates
        if (aot < 1 || aot > 4) return null;
        if (sfi >= ADTS_SAMPLE_RATES.length) return null;
        if (ch < 1 || ch > 7) return null;
        audioObjectType = aot;
        samplingFrequencyIndex = sfi;
        channelConfiguration = ch;
        parsedEsds = true;
        break;
      } else {
        p += lenInfo.length;
      }
    }
  }

  if (codec === "mp3") {
    return { codec: "mp3", audioObjectType: 0, samplingFrequencyIndex: samplingFrequencyIndex ?? 3, channelConfiguration };
  }
  if (!parsedEsds && samplingFrequencyIndex == null) return null;
  if (samplingFrequencyIndex == null) return null;
  return { codec: "aac", audioObjectType, samplingFrequencyIndex, channelConfiguration };
}

/**
 * Parses an MP4 `moov` box and builds a bounded, verified chunk-level byte-offset index
 * for the `soun` audio track. Rejects malformed, truncated, or DoS-sized tables.
 */
export function parseMp4AudioIndex(data: Uint8Array): Mp4AudioIndex | null {
  const moov = findChildBox(data, 0, data.length, "moov");
  const moovStart = moov ? moov.start + moov.headerSize : 0;
  const moovEnd = moov ? Math.min(data.length, moov.end) : data.length;

  for (const trak of iterBoxes(data, moovStart, moovEnd, false)) {
    if (trak.type !== "trak") continue;
    const trakEnd = Math.min(moovEnd, trak.end);
    const mdia = findChildBox(data, trak.start + trak.headerSize, trakEnd, "mdia");
    if (!mdia) continue;
    const mdiaStart = mdia.start + mdia.headerSize;
    const mdiaEnd = Math.min(trakEnd, mdia.end);

    const hdlr = findChildBox(data, mdiaStart, mdiaEnd, "hdlr");
    if (!hdlr || hdlr.start + hdlr.headerSize + 12 > mdiaEnd) continue;
    const handler = boxType(data, hdlr.start + hdlr.headerSize + 8);
    if (handler !== "soun") continue;

    const mdhd = findChildBox(data, mdiaStart, mdiaEnd, "mdhd");
    if (!mdhd) continue;
    const mdhdPayload = mdhd.start + mdhd.headerSize;
    const mdhdVer = data[mdhdPayload];
    if (mdhdVer > 1) continue;
    const timescale = u32(data, mdhdPayload + (mdhdVer ? 20 : 12));
    if (!timescale) continue;

    const minf = findChildBox(data, mdiaStart, mdiaEnd, "minf");
    if (!minf) continue;
    const stbl = findChildBox(data, minf.start + minf.headerSize, Math.min(mdiaEnd, minf.end), "stbl");
    if (!stbl) continue;
    const stblStart = stbl.start + stbl.headerSize;
    const stblEnd = Math.min(mdiaEnd, stbl.end);

    const stsd = findChildBox(data, stblStart, stblEnd, "stsd");
    const stts = findChildBox(data, stblStart, stblEnd, "stts");
    const stsc = findChildBox(data, stblStart, stblEnd, "stsc");
    const stsz = findChildBox(data, stblStart, stblEnd, "stsz");
    const stco = findChildBox(data, stblStart, stblEnd, "stco");
    const co64 = findChildBox(data, stblStart, stblEnd, "co64");
    if (!stsd || !stts || !stsc || !stsz || (!stco && !co64)) continue;

    const audioConfig = parseAudioConfigFromStsd(data, stsd, timescale);
    if (!audioConfig) continue;

    // 1. Parse chunk offsets (stco / co64) with strict length validation
    const chunkOffsets: number[] = [];
    if (stco) {
      const p = stco.start + stco.headerSize;
      if (p + 8 > stco.end) return null;
      const count = u32(data, p + 4);
      if (count === 0 || count > MAX_MP4_CHUNKS || p + 8 + count * 4 > stco.end) return null;
      for (let i = 0; i < count; i++) chunkOffsets.push(u32(data, p + 8 + i * 4));
    } else if (co64) {
      const p = co64.start + co64.headerSize;
      if (p + 8 > co64.end) return null;
      const count = u32(data, p + 4);
      if (count === 0 || count > MAX_MP4_CHUNKS || p + 8 + count * 8 > co64.end) return null;
      for (let i = 0; i < count; i++) {
        const off = u64(data, p + 8 + i * 8);
        if (off == null) return null;
        chunkOffsets.push(off);
      }
    }

    // 2. Parse sample sizes (stsz) with strict memory/count cap BEFORE allocation
    const stszP = stsz.start + stsz.headerSize;
    if (stszP + 12 > stsz.end) return null;
    const fixedSize = u32(data, stszP + 4);
    const sampleCount = u32(data, stszP + 8);
    if (sampleCount === 0 || sampleCount > MAX_MP4_SAMPLES) return null;
    if (fixedSize === 0 && stszP + 12 + sampleCount * 4 > stsz.end) return null;
    const sampleSizes = new Uint32Array(sampleCount);
    if (fixedSize > 0) {
      sampleSizes.fill(fixedSize);
    } else {
      for (let i = 0; i < sampleCount; i++) {
        sampleSizes[i] = u32(data, stszP + 12 + i * 4);
      }
    }

    // 3. Parse sample durations (stts) and verify total sample coverage
    const sttsP = stts.start + stts.headerSize;
    if (sttsP + 8 > stts.end) return null;
    const sttsCount = u32(data, sttsP + 4);
    if (sttsCount === 0 || sttsCount > MAX_MP4_SAMPLES || sttsP + 8 + sttsCount * 8 > stts.end) return null;
    const sttsEntries: { count: number; delta: number }[] = [];
    let sttsSampleTotal = 0;
    for (let i = 0; i < sttsCount; i++) {
      const count = u32(data, sttsP + 8 + i * 8);
      const delta = u32(data, sttsP + 12 + i * 8);
      sttsEntries.push({ count, delta });
      sttsSampleTotal += count;
    }
    if (sttsSampleTotal < sampleCount) return null;

    // 4. Parse sample-to-chunk runs (stsc) with monotonic firstChunk & non-zero samplesPerChunk checks
    const stscP = stsc.start + stsc.headerSize;
    if (stscP + 8 > stsc.end) return null;
    const stscCount = u32(data, stscP + 4);
    if (stscCount === 0 || stscCount > MAX_MP4_CHUNKS || stscP + 8 + stscCount * 12 > stsc.end) return null;
    const stscEntries: { firstChunk: number; samplesPerChunk: number }[] = [];
    for (let i = 0; i < stscCount; i++) {
      const firstChunk = u32(data, stscP + 8 + i * 12);
      const samplesPerChunk = u32(data, stscP + 12 + i * 12);
      if (firstChunk < 1 || samplesPerChunk < 1) return null;
      if (i > 0 && firstChunk <= stscEntries[i - 1].firstChunk) return null;
      stscEntries.push({ firstChunk, samplesPerChunk });
    }
    if (stscEntries[0].firstChunk !== 1) return null;

    // 5. Walk chunks, recording exact per-sample sizes and cumulative end timestamps
    const chunks: Mp4AudioChunk[] = [];
    let sampleIdx = 0;
    let sttsIdx = 0;
    let sttsRemain = sttsEntries[0].count;
    let curTicks = 0;
    let stscIdx = 0;

    for (let chunkNum = 1; chunkNum <= chunkOffsets.length && sampleIdx < sampleCount; chunkNum++) {
      while (stscIdx + 1 < stscEntries.length && stscEntries[stscIdx + 1].firstChunk <= chunkNum) {
        stscIdx++;
      }
      const nSamples = Math.min(stscEntries[stscIdx].samplesPerChunk, sampleCount - sampleIdx);
      if (nSamples <= 0) return null;

      const chunkStartTicks = curTicks;
      const sizes: number[] = [];
      const endSecs: number[] = [];
      let totalSize = 0;
      for (let s = 0; s < nSamples; s++) {
        const sz = sampleSizes[sampleIdx++];
        if (audioConfig.codec === "aac" && sz > MAX_ADTS_PAYLOAD_BYTES) return null;
        sizes.push(sz);
        totalSize += sz;
        while (sttsRemain <= 0) {
          sttsIdx++;
          if (sttsIdx >= sttsEntries.length) return null;
          sttsRemain = sttsEntries[sttsIdx].count;
        }
        curTicks += sttsEntries[sttsIdx].delta;
        sttsRemain--;
        endSecs.push(curTicks / timescale);
      }
      if (totalSize > 0) {
        chunks.push({
          index: chunkNum - 1,
          offset: chunkOffsets[chunkNum - 1],
          size: totalSize,
          startSec: chunkStartTicks / timescale,
          endSec: curTicks / timescale,
          sampleSizes: sizes,
          sampleEndSecs: endSecs,
        });
      }
    }

    if (sampleIdx === sampleCount && chunks.length) {
      return {
        timescale,
        durationSec: curTicks / timescale,
        audioConfig,
        chunks,
      };
    }
  }
  return null;
}

/**
 * Synthesizes a standard 7-byte ISO/IEC 13818-7 ADTS header for a raw AAC frame.
 * Returns null if payload exceeds the 13-bit ADTS frame length limit (8184 bytes).
 */
export function buildAdtsHeader(framePayloadLen: number, cfg: AacAudioConfig): Uint8Array | null {
  if (!Number.isInteger(framePayloadLen) || framePayloadLen <= 0 || framePayloadLen > MAX_ADTS_PAYLOAD_BYTES) {
    return null;
  }
  const frameLen = framePayloadLen + 7;
  const profile = Math.max(0, Math.min(3, (cfg.audioObjectType || 2) - 1));
  const freqIdx = Math.max(0, Math.min(12, cfg.samplingFrequencyIndex));
  const chanCfg = Math.max(1, Math.min(7, cfg.channelConfiguration));
  const h = new Uint8Array(7);
  h[0] = 0xff;
  h[1] = 0xf1;
  h[2] = (profile << 6) | (freqIdx << 2) | ((chanCfg >> 2) & 0x01);
  h[3] = ((chanCfg & 0x03) << 6) | ((frameLen >> 11) & 0x03);
  h[4] = (frameLen >> 3) & 0xff;
  h[5] = ((frameLen & 0x07) << 5) | 0x1f;
  h[6] = 0xfc;
  return h;
}

/**
 * Plans minimal coalesced HTTP Byte Ranges covering audio chunks in `[fromSec, toSec]`.
 */
export function planMp4AudioRanges(
  index: Mp4AudioIndex,
  fromSec: number,
  toSec: number,
  { maxGapBytes = 49152, maxRangeBytes = 1024 * 1024, maxRanges = 12 } = {}
): { chunks: Mp4AudioChunk[]; ranges: ByteRange[] } {
  const matching = index.chunks.filter((c) => c.endSec > fromSec + 0.001 && c.startSec < toSec);
  if (!matching.length) return { chunks: [], ranges: [] };

  const selectedChunks: Mp4AudioChunk[] = [];
  const ranges: ByteRange[] = [];

  for (const c of matching) {
    // Only take the exact sample byte slice overlapping [fromSec, toSec]
    let sliceByteStart = c.offset;
    let sliceByteEnd = c.offset;
    let prevEnd = c.startSec;
    let cursor = c.offset;
    let found = false;
    for (let i = 0; i < c.sampleSizes.length; i++) {
      const sz = c.sampleSizes[i];
      const sEnd = c.sampleEndSecs[i];
      if (sEnd > fromSec + 0.001 && prevEnd < toSec) {
        if (!found) {
          sliceByteStart = cursor;
          found = true;
        }
        sliceByteEnd = cursor + sz;
      }
      cursor += sz;
      prevEnd = sEnd;
    }
    if (!found || sliceByteEnd <= sliceByteStart) continue;

    const start = sliceByteStart;
    const end = sliceByteEnd - 1;
    const prev = ranges[ranges.length - 1];
    if (prev && start >= prev.start && start <= prev.end + 1 + maxGapBytes && Math.max(prev.end, end) - prev.start + 1 <= maxRangeBytes) {
      prev.end = Math.max(prev.end, end);
      selectedChunks.push(c);
    } else if (ranges.length < maxRanges) {
      ranges.push({ start, end });
      selectedChunks.push(c);
    } else {
      break;
    }
  }
  return { chunks: selectedChunks, ranges };
}

/**
 * Slices exact audio samples overlapping `[fromSec, toSec]` from fetched byte-range buffers
 * and wraps AAC samples in ADTS frames. Returns `null` if ANY required sample is missing!
 */
export function assembleMp4Audio(
  index: Mp4AudioIndex,
  chunks: Mp4AudioChunk[],
  fetchedRanges: { start: number; data: Uint8Array }[],
  fromSec = 0,
  toSec = Infinity
): { startSec: number; endSec: number; audio: Uint8Array; firstSampleKey: number } | null {
  if (!chunks.length || !fetchedRanges.length) return null;
  const isAac = index.audioConfig.codec === "aac";
  const parts: Uint8Array[] = [];
  let totalLen = 0;
  let actualStartSec: number | null = null;
  let actualEndSec = 0;
  let firstSampleKey = 0;

  for (const c of chunks) {
    let prevEnd = c.startSec;
    let sampleOffset = c.offset;
    for (let i = 0; i < c.sampleSizes.length; i++) {
      const sampleSize = c.sampleSizes[i];
      const sStart = prevEnd;
      const sEnd = c.sampleEndSecs[i];
      prevEnd = sEnd;
      const curOffset = sampleOffset;
      sampleOffset += sampleSize;

      if (!(sEnd > fromSec + 0.001 && sStart < toSec)) continue;
      if (sampleSize <= 0) continue;

      const range = fetchedRanges.find(
        (r) => curOffset >= r.start && curOffset + sampleSize <= r.start + r.data.length
      );
      // Never splice discontinuous audio if any sample is missing from the fetched ranges
      if (!range) return null;

      if (actualStartSec == null) {
        actualStartSec = sStart;
        firstSampleKey = c.index * 10000 + i + 1;
      }
      actualEndSec = Math.max(actualEndSec, sEnd);

      const rel = curOffset - range.start;
      if (isAac) {
        const hdr = buildAdtsHeader(sampleSize, index.audioConfig);
        if (!hdr) return null;
        parts.push(hdr);
        totalLen += hdr.length;
      }
      parts.push(range.data.subarray(rel, rel + sampleSize));
      totalLen += sampleSize;
    }
  }
  if (!totalLen || actualStartSec == null) return null;

  const out = new Uint8Array(totalLen);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return {
    startSec: actualStartSec,
    endSec: actualEndSec,
    audio: out,
    firstSampleKey,
  };
}

/**
 * Parses an HLS master playlist and picks:
 * 1. Dedicated `#EXT-X-MEDIA:TYPE=AUDIO` rendition (if URI present), OR
 * 2. Twitch / VOD `audio_only` stream variant, OR
 * 3. Lowest-bandwidth stream variant that carries an audio codec (never a video-only variant).
 */
export function selectHlsAudioPlaylistUrl(
  masterText: string,
  baseUrl: string,
  preferred = "",
  track = "",
  selected?: (label: string) => void
): string | null {
  const lines = String(masterText || "").split(/\r?\n/);
  const audioTracks: { language: string; name: string; groupId: string; uri: string; isDefault: boolean }[] = [];
  const audioOnlyGroupIds = new Set<string>();
  const variants: {
    uri: string;
    bandwidth: number;
    audioGroup: string;
    isAudioOnly: boolean;
    hasAudioCodec: boolean;
  }[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (/^#EXT-X-MEDIA:/i.test(line)) {
      const groupId = line.match(/GROUP-ID="([^"]+)"/i)?.[1] || "";
      const name = line.match(/NAME="([^"]+)"/i)?.[1] || "";
      if (/TYPE=AUDIO/i.test(line)) {
        const uriMatch = line.match(/URI="([^"]+)"/i);
        if (uriMatch?.[1]) {
          try {
            audioTracks.push({
              name,
              language: line.match(/LANGUAGE="([^"]+)"/i)?.[1]?.toLowerCase() || "",
              groupId,
              uri: new URL(uriMatch[1], baseUrl).href,
              isDefault: /DEFAULT=YES/i.test(line),
            });
          } catch {}
        }
      } else if (/audio_only/i.test(groupId) || /audio_only/i.test(name)) {
        if (groupId) audioOnlyGroupIds.add(groupId);
      }
    } else if (/^#EXT-X-STREAM-INF:/i.test(line)) {
      const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
      const bandwidth = bwMatch ? Number(bwMatch[1]) : Number.MAX_SAFE_INTEGER;
      const audioGroup = line.match(/AUDIO="([^"]+)"/i)?.[1] || "";
      const videoGroup = line.match(/VIDEO="([^"]+)"/i)?.[1] || "";
      const codecs = line.match(/CODECS="([^"]+)"/i)?.[1] || "";
      const hasAudioCodec = !codecs || /(mp4a|aac|mp3|opus|ac-3|ec-3|vorbis)/i.test(codecs);
      let j = i + 1;
      while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith("#"))) j++;
      if (j < lines.length) {
        try {
          const uri = new URL(lines[j].trim(), baseUrl).href;
          const isAudioOnly =
            /audio_only/i.test(videoGroup) || audioOnlyGroupIds.has(videoGroup) || /audio[-_]?only/i.test(uri);
          variants.push({ uri, bandwidth, audioGroup, isAudioOnly, hasAudioCodec });
        } catch {}
        i = j;
      }
    }
  }

  // 1. Separate AUDIO rendition (pure audio segments)
  if (audioTracks.length) {
    const lang = preferred.toLowerCase().split("-")[0];
    const choice =
      audioTracks.find((t) => track && t.name === track) ||
      audioTracks.find((t) => lang && t.language.split("-")[0] === lang) ||
      audioTracks.find((t) => t.isDefault) ||
      audioTracks[0];
    selected?.([choice.language, choice.name].filter(Boolean).join(" ").slice(0, 80));
    return choice.uri;
  }

  // 2. Twitch-style `audio_only` variant (pure AAC in TS, ~160kbps!)
  const audioOnly = variants.find((v) => v.isAudioOnly);
  if (audioOnly) return audioOnly.uri;

  // 3. Lowest-bandwidth variant with audio codec (reject video-only variants whose audio is external)
  const muxed = variants.filter((v) => v.hasAudioCodec && !v.audioGroup);
  if (muxed.length) {
    muxed.sort((a, b) => a.bandwidth - b.bandwidth);
    return muxed[0].uri;
  }
  return null;
}

function parseHexIv16(raw: string): Uint8Array | null {
  const hex = raw.replace(/^0x/i, "").trim();
  if (!/^[0-9a-f]{1,32}$/i.test(hex)) return null;
  const padded = hex.padStart(32, "0");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Derive 16-byte AES-128-CBC IV per RFC 8216 (explicit IV attribute or big-endian media sequence number). */
export function hlsAes128Iv(key: HlsSegmentKey, seq: number): Uint8Array {
  if (key.iv && key.iv.length === 16) return key.iv;
  const iv = new Uint8Array(16);
  let n = Math.max(0, Math.floor(seq));
  for (let i = 15; i >= 8 && n > 0; i--) {
    iv[i] = n & 0xff;
    n = Math.floor(n / 256);
  }
  return iv;
}

/**
 * Parses an HLS media playlist (`.m3u8`) into timed segment entries, detecting AES-128 keys,
 * unsupported DRM encryption, live sliding windows, BYTERANGE, discontinuity, and CMAF init maps.
 */
export function parseHlsMediaSegments(mediaText: string, baseUrl: string): HlsMediaPlaylist {
  const lines = String(mediaText || "").split(/\r?\n/);
  const segments: HlsMediaSegment[] = [];
  let initUri: string | null = null;
  let mapCount = 0;
  let map: HlsMap | undefined;
  let discontinuity = 0;
  let encrypted = false;
  let unsupportedEncryption = false;
  let isLive = true;
  let hasByterange = false;
  let hasDiscontinuity = false;
  let mediaSequence = 0;
  let activeKey: HlsSegmentKey | null = null;
  let nextDuration = 0;
  let cursor = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^#EXT-X-ENDLIST\b/i.test(line)) {
      isLive = false;
      continue;
    }
    if (/^#EXT-X-MEDIA-SEQUENCE:/i.test(line)) {
      const seq = Number.parseInt(line.slice(22).trim(), 10);
      if (Number.isFinite(seq) && seq >= 0) mediaSequence = seq;
      continue;
    }
    if (/^#EXT-X-BYTERANGE:/i.test(line)) {
      hasByterange = true;
      continue;
    }
    if (/^#EXT-X-DISCONTINUITY-SEQUENCE:/i.test(line)) {
      discontinuity = Number(line.split(":")[1]) || 0;
      continue;
    }
    if (/^#EXT-X-DISCONTINUITY$/i.test(line)) {
      discontinuity++;
      hasDiscontinuity = true;
      continue;
    }
    if (/^#EXT-X-KEY:/i.test(line)) {
      const method = line.match(/METHOD=([^,\s]+)/i)?.[1]?.toUpperCase();
      if (!method) unsupportedEncryption = true;
      if (!method || method === "NONE") {
        activeKey = null;
      } else if (method === "AES-128") {
        encrypted = true;
        const uriMatch = line.match(/URI="([^"]+)"/i);
        const attrs = line.replace(/URI="[^"]*"/gi, "");
        const ivMatch = attrs.match(/(?:,|:)\s*IV\s*=([^,]*)/i);
        if ((ivMatch && !/^0x[0-9a-f]{1,32}$/i.test(ivMatch[1])) ||
          (/\bKEYFORMAT\s*=/i.test(attrs) && !/\bKEYFORMAT="identity"(?:,|$)/i.test(attrs))) unsupportedEncryption = true;
        if (uriMatch?.[1]) {
          try {
            activeKey = {
              method: "AES-128",
              uri: new URL(uriMatch[1], baseUrl).href,
              iv: ivMatch?.[1] ? parseHexIv16(ivMatch[1]) : null,
            };
          } catch {
            unsupportedEncryption = true;
            activeKey = null;
          }
        } else {
          unsupportedEncryption = true;
          activeKey = null;
        }
      } else {
        encrypted = true;
        unsupportedEncryption = true;
        activeKey = null;
      }
      continue;
    }
    if (/^#EXT-X-MAP:/i.test(line)) {
      if (/BYTERANGE=/i.test(line)) hasByterange = true;
      if (activeKey && !activeKey.iv) unsupportedEncryption = true;
      const uriMatch = line.match(/URI="([^"]+)"/i);
      if (uriMatch?.[1]) {
        try {
          const resolved = new URL(uriMatch[1], baseUrl).href;
          if (initUri && initUri !== resolved) mapCount++;
          else if (!initUri) mapCount = 1;
          initUri = resolved;
          map = {uri:resolved,key:activeKey};
        } catch { unsupportedEncryption = true; }
      } else unsupportedEncryption = true;
      continue;
    }
    if (/^#EXTINF:/i.test(line)) {
      const dur = parseFloat(line.slice(8).split(",")[0]);
      nextDuration = Number.isFinite(dur) && dur > 0 ? dur : 0;
      continue;
    }
    if (line.startsWith("#")) continue;
    if (nextDuration > 0) {
      try {
        const uri = new URL(line, baseUrl).href;
        segments.push({
          index: segments.length,
          seq: mediaSequence + segments.length, discontinuity, ...(map ? {map} : {}),
          uri,
          startSec: cursor,
          endSec: cursor + nextDuration,
          durationSec: nextDuration,
          ...(activeKey ? { key: activeKey } : {}),
        });
        cursor += nextDuration;
      } catch {}
      nextDuration = 0;
    }
  }

  return {
    segments,
    initUri,
    encrypted,
    unsupportedEncryption,
    isLive,
    hasByterange,
    hasDiscontinuity,
    hasMultiMap: mapCount > 1,
    totalDurationSec: cursor,
  };
}

function findTsSync(tsBytes: Uint8Array): number {
  for (let i = 0; i + 188 <= tsBytes.length && i < 188 * 4; i++) {
    if (tsBytes[i] === 0x47 && (i + 188 >= tsBytes.length || tsBytes[i + 188] === 0x47)) {
      return i;
    }
  }
  return -1;
}

function parsePesPtsSec(pes: Uint8Array): number | null {
  if (pes.length < 14 || pes[0] !== 0x00 || pes[1] !== 0x00 || pes[2] !== 0x01) return null;
  const ptsDtsFlags = (pes[7] >> 6) & 0x03;
  if (ptsDtsFlags < 2) return null;
  const p0 = pes[9], p1 = pes[10], p2 = pes[11], p3 = pes[12], p4 = pes[13];
  const pts33 =
    (p0 & 0x0e) * 536870912 +
    (p1 << 22) +
    ((p2 & 0xfe) << 14) +
    (p3 << 7) +
    (p4 >> 1);
  return pts33 / 90000;
}

export function scanMpegTsMeta(tsBytes: Uint8Array, knownAudioPid = -1): { audioPid: number; firstPts: number | null; lastPts: number | null; lastOffset: number } {
  const sync = findTsSync(tsBytes);
  if (sync < 0) return { audioPid: knownAudioPid, firstPts: null, lastPts: null, lastOffset: -1 };
  let pmtPid = -1;
  let audioPid = knownAudioPid;
  let firstPts: number | null = null;
  let lastPts: number | null = null;
  let lastOffset = -1;

  for (let p = sync; p + 188 <= tsBytes.length; p += 188) {
    if (tsBytes[p] !== 0x47) continue;
    if (((tsBytes[p + 3] >> 6) & 0x03) !== 0) continue;
    const pusi = (tsBytes[p + 1] & 0x40) !== 0;
    const pid = ((tsBytes[p + 1] & 0x1f) << 8) | tsBytes[p + 2];
    const afc = (tsBytes[p + 3] >> 4) & 0x03;
    if ((afc & 0x01) === 0) continue;
    let off = p + 4;
    if (afc & 0x02) off += 1 + tsBytes[off];
    const packetEnd = p + 188;
    if (off >= packetEnd) continue;

    if (pid === 0x0000 && pusi && pmtPid < 0) {
      const ptr = tsBytes[off];
      const sec = off + 1 + ptr;
      if (sec + 12 <= packetEnd && tsBytes[sec] === 0x00) {
        const secLen = ((tsBytes[sec + 1] & 0x0f) << 8) | tsBytes[sec + 2];
        const secEnd = Math.min(packetEnd, sec + 3 + secLen - 4);
        for (let q = sec + 8; q + 4 <= secEnd; q += 4) {
          const progNum = u16(tsBytes, q);
          const candidatePid = ((tsBytes[q + 2] & 0x1f) << 8) | tsBytes[q + 3];
          if (progNum !== 0) {
            pmtPid = candidatePid;
            break;
          }
        }
      }
    } else if (pid === pmtPid && pusi && audioPid < 0) {
      const ptr = tsBytes[off];
      const sec = off + 1 + ptr;
      if (sec + 12 <= packetEnd && tsBytes[sec] === 0x02) {
        const secLen = ((tsBytes[sec + 1] & 0x0f) << 8) | tsBytes[sec + 2];
        const progInfoLen = ((tsBytes[sec + 10] & 0x0f) << 8) | tsBytes[sec + 11];
        const secEnd = Math.min(packetEnd, sec + 3 + secLen - 4);
        for (let q = sec + 12 + progInfoLen; q + 5 <= secEnd; ) {
          const streamType = tsBytes[q];
          const esPid = ((tsBytes[q + 1] & 0x1f) << 8) | tsBytes[q + 2];
          const esInfoLen = ((tsBytes[q + 3] & 0x0f) << 8) | tsBytes[q + 4];
          if (streamType === 0x0f || streamType === 0x03 || streamType === 0x04) {
            audioPid = esPid;
            break;
          }
          q += 5 + esInfoLen;
        }
      }
    } else if (pusi && pid === audioPid) {
      const pts = parsePesPtsSec(tsBytes.subarray(off, packetEnd));
      if (pts != null) {
        if (firstPts == null) firstPts = pts;
        lastPts = pts;
        lastOffset = p;
      }
    }
  }
  return { audioPid, firstPts, lastPts, lastOffset };
}

/**
 * Probe a standalone bare `.ts` file from its head (and optional tail) slice to build a
 * packet-aligned HTTP Range audio index.
 */
export function parseMpegTsProbeInfo(
  head: Uint8Array,
  tail: Uint8Array | null,
  totalSize: number
): TsAudioIndex | null {
  if (totalSize < 188 * 4 || findTsSync(head) < 0) return null;
  const headMeta = scanMpegTsMeta(head);
  if (headMeta.audioPid < 0) return null;
  const tailMeta = tail ? scanMpegTsMeta(tail, headMeta.audioPid) : null;
  const firstPts = headMeta.firstPts ?? 0;
  const lastPts = tailMeta?.lastPts ?? (head.length >= totalSize ? headMeta.lastPts : null);
  let durationSec = 0;
  if (headMeta.firstPts != null && lastPts != null) {
    let diff = lastPts - firstPts;
    if (diff < 0 && diff + 8589934592 / 90000 > 0) diff += 8589934592 / 90000; // 33-bit PTS wrap
    if (diff > 0.5) {
      // The final PTS marks the beginning of the last PES, not the end of its audio.
      const offset = (tailMeta ?? headMeta).lastOffset;
      const last = demuxMpegTsAudio((tail ?? head).subarray(offset), headMeta.audioPid);
      durationSec = diff + (last ? elementaryDuration(last) : 0);
    }
  }
  if (!(durationSec > 0.5)) {
    // Only a complete file can be read without a trustworthy time index.
    if (head.length < totalSize) return null;
    const audio = demuxMpegTsAudio(head, headMeta.audioPid);
    if (!audio) return null;
    durationSec = elementaryDuration(audio);
    if (!durationSec) return null;
  }
  return {
    audioPid: headMeta.audioPid,
    firstPtsSec: firstPts,
    durationSec,
    bytesPerSec: totalSize / durationSec,
    totalSize,
  };
}

export function planMpegTsRange(index: TsAudioIndex, fromSec: number, toSec: number, maxBytes = 6 * 1024 * 1024): ByteRange | null {
  if (fromSec >= index.durationSec || toSec <= fromSec) return null;
  const points = [{time:0,byte:0},...(index.anchors || []),{time:index.durationSec,byte:index.totalSize}];
  const i = points.findIndex(p=>p.time > fromSec);
  const lo = points[i-1], hi = points[i];
  const rawStart = Math.floor(lo.byte+(hi.byte-lo.byte)*(fromSec-lo.time)/(hi.time-lo.time));
  const rawEnd = Math.ceil(Math.min(index.durationSec, toSec) * index.bytesPerSec);
  const start = Math.max(0, Math.floor(rawStart / 188) * 188);
  const end = Math.min(index.totalSize - 1, Math.max(start + 188 * 64 - 1, Math.min(rawEnd, start + maxBytes - 1)));
  if (end <= start) return null;
  return { start, end };
}

/**
 * Pure MPEG-TS (188-byte packet) audio demuxer.
 * Extracts raw ADTS AAC (stream_type 0x0F) or MPEG-1/2 MP3 (0x03/0x04) elementary stream,
 * skipping scrambled packets and honoring declared PES packet lengths.
 * Optional `knownAudioPid` enables mid-file HTTP Range slices where PAT/PMT isn't repeated.
 */
export interface TsDemuxState {
  tail?:Uint8Array; pes?:Uint8Array[]; pmt?:number; pid?:number; residual?:Uint8Array;
}
function frameInfo(b:Uint8Array, i:number) {
  if (b[i] === 255 && (b[i+1] & 0xf6) === 0xf0 && i+7 <= b.length) {
    const length = ((b[i+3]&3)<<11) | (b[i+4]<<3) | (b[i+5]>>5);
    const rate = ADTS_SAMPLE_RATES[(b[i+2]>>2)&15];
    if (length >= 7 && rate) return {length, duration:1024*((b[i+6]&3)+1)/rate};
  }
  const mp3 = parseMp3FrameHeader(b,i);
  return mp3 ? {length:mp3.frameLength,duration:mp3.samplesPerFrame/mp3.sampleRate} : null;
}
export function elementaryDuration(b:Uint8Array) {
  let time=0;
  for (let i=0;i<b.length;) {
    const f=frameInfo(b,i);
    if (!f || i+f.length>b.length) break;
    time+=f.duration;
    i+=f.length;
  }
  return time;
}
export function demuxMpegTsAudio(tsBytes: Uint8Array, knownAudioPid = -1, state?: TsDemuxState): Uint8Array | null {
  if (state?.tail?.length) {
    const joined = new Uint8Array(state.tail.length+tsBytes.length);
    joined.set(state.tail); joined.set(tsBytes,state.tail.length); tsBytes=joined;
  }
  const sync = findTsSync(tsBytes);
  if (state) state.tail = tsBytes.slice(sync < 0 ? -187 : tsBytes.length - (tsBytes.length-sync)%188);
  if (sync < 0) return null;
  let pmtPid = state?.pmt ?? -1;
  let audioPid = state?.pid ?? knownAudioPid;
  const pesChunks: Uint8Array[] = state?.pes || [];
  const audioFrames: Uint8Array[] = [];
  let totalAudioLen = 0;

  const flushPes = (boundary = false) => {
    if (!pesChunks.length) return;
    let total = 0;
    for (const c of pesChunks) total += c.length;
    const pes = new Uint8Array(total);
    let off = 0;
    for (const c of pesChunks) {
      pes.set(c, off);
      off += c.length;
    }
    if (state && !boundary && (pes.length < 9 || (u16(pes,4) && pes.length < 6+u16(pes,4)))) {
      state.pes = [pes];
      return;
    }
    pesChunks.length = 0;
    if (pes.length >= 9 && pes[0] === 0x00 && pes[1] === 0x00 && pes[2] === 0x01) {
      const pesPacketLen = u16(pes, 4);
      if (pesPacketLen && 6+pesPacketLen>pes.length) return;
      const pesEnd = pesPacketLen > 0 ? Math.min(pes.length, 6 + pesPacketLen) : pes.length;
      const headerDataLen = pes[8];
      const payloadStart = 9 + headerDataLen;
      if (state && !boundary && !pesPacketLen) {
        // Keep only the header to accept continuation packets without replaying emitted audio.
        state.pes = [pes.slice(0, payloadStart)];
      }
      if (payloadStart < pesEnd) {
        const payload = pes.subarray(payloadStart, pesEnd);
        audioFrames.push(payload);
        totalAudioLen += payload.length;
      }
    }
  };

  for (let p = sync; p + 188 <= tsBytes.length; p += 188) {
    if (tsBytes[p] !== 0x47) continue;
    const scrambling = (tsBytes[p + 3] >> 6) & 0x03;
    if (scrambling !== 0) continue; // ignore scrambled TS packets
    const pusi = (tsBytes[p + 1] & 0x40) !== 0;
    const pid = ((tsBytes[p + 1] & 0x1f) << 8) | tsBytes[p + 2];
    const afc = (tsBytes[p + 3] >> 4) & 0x03;
    if ((afc & 0x01) === 0) continue;

    let off = p + 4;
    if (afc & 0x02) {
      const afLen = tsBytes[off];
      off += 1 + afLen;
    }
    const packetEnd = p + 188;
    if (off >= packetEnd) continue;

    if (pid === 0x0000 && pusi && pmtPid < 0) {
      const ptr = tsBytes[off];
      const sec = off + 1 + ptr;
      if (sec + 12 <= packetEnd && tsBytes[sec] === 0x00) {
        const secLen = ((tsBytes[sec + 1] & 0x0f) << 8) | tsBytes[sec + 2];
        const secEnd = Math.min(packetEnd, sec + 3 + secLen - 4);
        for (let q = sec + 8; q + 4 <= secEnd; q += 4) {
          const progNum = u16(tsBytes, q);
          const candidatePid = ((tsBytes[q + 2] & 0x1f) << 8) | tsBytes[q + 3];
          if (progNum !== 0) {
            pmtPid = candidatePid;
            break;
          }
        }
      }
    } else if (pid === pmtPid && pusi && audioPid < 0) {
      const ptr = tsBytes[off];
      const sec = off + 1 + ptr;
      if (sec + 12 <= packetEnd && tsBytes[sec] === 0x02) {
        const secLen = ((tsBytes[sec + 1] & 0x0f) << 8) | tsBytes[sec + 2];
        const progInfoLen = ((tsBytes[sec + 10] & 0x0f) << 8) | tsBytes[sec + 11];
        const secEnd = Math.min(packetEnd, sec + 3 + secLen - 4);
        for (let q = sec + 12 + progInfoLen; q + 5 <= secEnd; ) {
          const streamType = tsBytes[q];
          const esPid = ((tsBytes[q + 1] & 0x1f) << 8) | tsBytes[q + 2];
          const esInfoLen = ((tsBytes[q + 3] & 0x0f) << 8) | tsBytes[q + 4];
          if (streamType === 0x0f || streamType === 0x03 || streamType === 0x04) {
            audioPid = esPid;
            break;
          }
          q += 5 + esInfoLen;
        }
      }
    } else if (pid === audioPid && audioPid >= 0) {
      if (pusi) flushPes(true);
      if (pusi || pesChunks.length) pesChunks.push(tsBytes.subarray(off, packetEnd));
    }
  }

  if (state) { state.pmt=pmtPid; state.pid=audioPid; state.pes=[]; }
  flushPes();
  if (!totalAudioLen) return null;
  const out = new Uint8Array(totalAudioLen);
  let cursor = 0;
  for (const frame of audioFrames) {
    out.set(frame, cursor);
    cursor += frame.length;
  }
  if (state) {
    const stream = new Uint8Array((state.residual?.length || 0)+out.length);
    if (state.residual) stream.set(state.residual);
    stream.set(out,stream.length-out.length);
    const complete: Uint8Array[] = [];
    let end = 0;
    while (stream.length - end >= 7) {
      const f = frameInfo(stream, end);
      if (!f) { end++; continue; }
      if (end + f.length > stream.length) break;
      complete.push(stream.subarray(end, end + f.length));
      end += f.length;
    }
    state.residual = stream.slice(end);
    if (!complete.length) return null;
    const bytes = new Uint8Array(complete.reduce((size, frame) => size + frame.length, 0));
    let at = 0;
    for (const frame of complete) { bytes.set(frame, at); at += frame.length; }
    return bytes;
  }
  return out;
}

// --- Pure MP3 / MPEG Audio Indexer & Frame-Aligned Range Slicer (for Podcasts) ---

export interface Mp3AudioIndex {
  audioStart: number;
  audioBytes: number;
  totalSize: number;
  bitrateBps: number;
  sampleRate: number;
  samplesPerFrame: number;
  durationSec: number;
  bytesPerSec: number;
  isVbr: boolean;
  toc: Uint8Array | null;
}

interface Mp3FrameHeader {
  versionBits: number;
  layerBits: number;
  bitrateBps: number;
  sampleRate: number;
  samplesPerFrame: number;
  frameLength: number;
  channelMode: number;
}

const MP3_BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MP3_BITRATES_V1_L2 = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0];
const MP3_BITRATES_V2_L23 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MP3_SAMPLE_RATES: Record<number, readonly number[]> = {
  3: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  0: [11025, 12000, 8000],
};

/** Detect optional ID3v2 header size at byte 0 (returns 0 if no ID3v2 tag). */
export function detectId3v2Size(bytes: Uint8Array): number {
  if (bytes.length < 10) return 0;
  if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return 0;
  if (bytes[3] === 0xff || bytes[4] === 0xff) return 0;
  if ((bytes[6] | bytes[7] | bytes[8] | bytes[9]) & 0x80) return 0;
  const bodySize = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
  const footer = bytes[5] & 0x10 ? 10 : 0;
  return 10 + bodySize + footer;
}

function parseMp3FrameHeader(b: Uint8Array, i: number): Mp3FrameHeader | null {
  if (i < 0 || i + 4 > b.length) return null;
  if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) return null;
  const versionBits = (b[i + 1] >> 3) & 0x03;
  const layerBits = (b[i + 1] >> 1) & 0x03;
  if (versionBits === 1 || (layerBits !== 1 && layerBits !== 2)) return null;
  const bitrateIdx = (b[i + 2] >> 4) & 0x0f;
  const sampleRateIdx = (b[i + 2] >> 2) & 0x03;
  if (bitrateIdx === 0 || bitrateIdx === 15 || sampleRateIdx === 3) return null;
  const padding = (b[i + 2] >> 1) & 0x01;
  const channelMode = (b[i + 3] >> 6) & 0x03;

  const rateTable = MP3_SAMPLE_RATES[versionBits];
  if (!rateTable) return null;
  const sampleRate = rateTable[sampleRateIdx];
  const kbps =
    versionBits === 3
      ? layerBits === 1
        ? MP3_BITRATES_V1_L3[bitrateIdx]
        : MP3_BITRATES_V1_L2[bitrateIdx]
      : MP3_BITRATES_V2_L23[bitrateIdx];
  if (!kbps || !sampleRate) return null;

  const bitrateBps = kbps * 1000;
  const samplesPerFrame = layerBits === 1 && versionBits !== 3 ? 576 : 1152;
  const frameLength = Math.floor(((samplesPerFrame / 8) * bitrateBps) / sampleRate) + padding;
  if (frameLength < 24 || frameLength > 4096) return null;
  return { versionBits, layerBits, bitrateBps, sampleRate, samplesPerFrame, frameLength, channelMode };
}

function findFirstValidMp3Frame(b: Uint8Array, startOffset = 0, expectedSampleRate = 0): { offset: number; header: Mp3FrameHeader } | null {
  const limit = b.length - 4;
  for (let i = Math.max(0, startOffset); i <= limit; i++) {
    if (b[i] !== 0xff) continue;
    const h = parseMp3FrameHeader(b, i);
    if (!h) continue;
    if (expectedSampleRate && h.sampleRate !== expectedSampleRate) continue;
    const nextPos = i + h.frameLength;
    if (nextPos + 4 <= b.length) {
      const h2 = parseMp3FrameHeader(b, nextPos);
      if (!h2 || h2.versionBits !== h.versionBits || h2.layerBits !== h.layerBits || h2.sampleRate !== h.sampleRate) {
        continue;
      }
      return { offset: i, header: h };
    }
    if (i === startOffset && i + h.frameLength <= b.length) {
      return { offset: i, header: h };
    }
  }
  return null;
}

/**
 * Parse an MP3 audio index from a buffer fetched at `bufferOffset` (typically 0 or after ID3v2).
 * Supports CBR MP3s and VBR MP3s with Xing/Info TOC headers.
 */
export function parseMp3AudioIndex(bytes: Uint8Array, bufferOffset: number, totalSize: number): Mp3AudioIndex | null {
  if (!bytes.length || totalSize <= 0) return null;
  let localStart = 0;
  if (bufferOffset === 0) {
    const id3 = detectId3v2Size(bytes);
    if (id3 > 0) {
      if (id3 >= bytes.length) return null; // caller needs to fetch starting at id3
      localStart = id3;
    }
  }

  const found = findFirstValidMp3Frame(bytes, localStart);
  if (!found) return null;
  const { offset, header } = found;

  let audioStart = bufferOffset + offset;
  let audioBytes = Math.max(1, totalSize - audioStart);
  let durationSec = 0;
  let isVbr = false;
  let toc: Uint8Array | null = null;

  // Check optional Xing / Info VBR header inside the first frame
  const sideInfo = header.versionBits === 3 ? (header.channelMode === 3 ? 17 : 32) : header.channelMode === 3 ? 9 : 17;
  const xingPos = offset + 4 + sideInfo;
  if (xingPos + 8 <= bytes.length) {
    const tag = boxType(bytes, xingPos);
    if (tag === "Xing" || tag === "Info") {
      isVbr = tag === "Xing";
      const flags = u32(bytes, xingPos + 4);
      let cur = xingPos + 8;
      let totalFrames = 0;
      let xingBytes = 0;
      if (flags & 0x01 && cur + 4 <= bytes.length) {
        totalFrames = u32(bytes, cur);
        cur += 4;
      }
      if (flags & 0x02 && cur + 4 <= bytes.length) {
        xingBytes = u32(bytes, cur);
        cur += 4;
      }
      if (flags & 0x04 && cur + 100 <= bytes.length) {
        toc = bytes.slice(cur, cur + 100);
        cur += 100;
      }
      if (totalFrames > 0) {
        durationSec = (totalFrames * header.samplesPerFrame) / header.sampleRate;
      }
      if (xingBytes > header.frameLength && xingBytes <= totalSize - audioStart) {
        audioBytes = xingBytes - header.frameLength;
      }
      // Skip the metadata Xing/Info frame itself when streaming audio
      audioStart += header.frameLength;
      audioBytes = Math.max(1, Math.min(audioBytes, totalSize - audioStart));
    }
  }

  if (!(durationSec > 0)) {
    // CBR estimate from bitrate
    durationSec = audioBytes / (header.bitrateBps / 8);
  }
  if (!Number.isFinite(durationSec) || durationSec <= 0.5) return null;

  const bytesPerSec = audioBytes / durationSec;
  return {
    audioStart,
    audioBytes,
    totalSize,
    bitrateBps: header.bitrateBps,
    sampleRate: header.sampleRate,
    samplesPerFrame: header.samplesPerFrame,
    durationSec,
    bytesPerSec,
    isVbr,
    toc,
  };
}

function mp3SecToByteOffset(index: Mp3AudioIndex, sec: number): number {
  const clamped = Math.max(0, Math.min(index.durationSec, sec));
  if (index.toc && index.durationSec > 0) {
    const pct = (clamped / index.durationSec) * 100;
    const idx = Math.min(99, Math.max(0, Math.floor(pct)));
    const fa = index.toc[idx];
    const fb = idx < 99 ? index.toc[idx + 1] : 256;
    const frac = pct - idx;
    const interp = fa + (fb - fa) * frac;
    return index.audioStart + Math.floor((interp / 256) * index.audioBytes);
  }
  return index.audioStart + Math.floor(clamped * index.bytesPerSec);
}

function mp3ByteOffsetToSec(index: Mp3AudioIndex, byteOffset: number): number {
  const rel = Math.max(0, Math.min(index.audioBytes, byteOffset - index.audioStart));
  if (index.toc && index.audioBytes > 0) {
    const target = (rel / index.audioBytes) * 256;
    for (let i = 0; i < 100; i++) {
      const fa = index.toc[i];
      const fb = i < 99 ? index.toc[i + 1] : 256;
      if (target <= fb || i === 99) {
        const span = Math.max(1e-6, fb - fa);
        const pct = i + Math.max(0, Math.min(1, (target - fa) / span));
        return (pct / 100) * index.durationSec;
      }
    }
  }
  return rel / Math.max(1, index.bytesPerSec);
}

export function planMp3AudioRange(index: Mp3AudioIndex, fromSec: number, toSec: number): ByteRange | null {
  if (fromSec >= index.durationSec || toSec <= fromSec) return null;
  const rawStart = mp3SecToByteOffset(index, fromSec);
  const rawEnd = mp3SecToByteOffset(index, Math.min(index.durationSec, toSec));
  const start = Math.max(index.audioStart, rawStart - 1536);
  const end = Math.min(index.totalSize - 1, Math.max(rawEnd + 1536, start + 4096));
  if (end <= start) return null;
  return { start, end };
}

/**
 * Align a downloaded MP3 byte slice to complete MPEG audio frame boundaries so
 * OfflineAudioContext.decodeAudioData() decodes cleanly with accurate timestamps.
 */
export function alignMp3Frames(
  bytes: Uint8Array,
  rangeStart: number,
  index: Mp3AudioIndex
): { audio: Uint8Array; startSec: number; endSec: number; id: number } | null {
  const first = findFirstValidMp3Frame(bytes, 0, index.sampleRate);
  if (!first) return null;
  let pos = first.offset;
  let frames = 0;
  let totalSamples = 0;
  while (pos + 4 <= bytes.length) {
    const h = parseMp3FrameHeader(bytes, pos);
    if (!h || h.sampleRate !== index.sampleRate || pos + h.frameLength > bytes.length) break;
    pos += h.frameLength;
    frames++;
    totalSamples += h.samplesPerFrame;
  }
  if (!frames || pos <= first.offset) return null;
  const audio = bytes.subarray(first.offset, pos);
  const alignedByteStart = rangeStart + first.offset;
  const startSec = mp3ByteOffsetToSec(index, alignedByteStart);
  const endSec = startSec + totalSamples / index.sampleRate;
  return {
    audio,
    startSec,
    endSec,
    id: Math.max(1, Math.floor(alignedByteStart / 16) + 1),
  };
}
