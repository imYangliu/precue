import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import {
  alignMp3Frames,
  assembleMp4Audio,
  buildAdtsHeader,
  demuxMpegTsAudio,
  detectId3v2Size,
  findMoovInTail,
  locateMp4Moov,
  parseHlsMediaSegments,
  parseMp3AudioIndex,
  parseMp4AudioIndex,
  planMp3AudioRange,
  planMp4AudioRanges,
  selectHlsAudioPlaylistUrl,
} from "../src/shared/direct-media-core.ts";
import { DirectMediaService, isAllowedMediaUrl } from "../src/background/services/direct-media-service.ts";
import { MediaObserver } from "../src/background/services/media-observer.ts";
import { normalizeStore } from "../src/shared/config-store.ts";

const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};
const u16 = (n) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n & 0xffff);
  return b;
};
const box = (name, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(body.length + 8), Buffer.from(name, "ascii"), body]);
};

function buildSyntheticMp4({ tailMoov = true } = {}) {
  const ftyp = box("ftyp", Buffer.from("isom"), u32(0x200), Buffer.from("isommp41"));
  // 3 audio chunks of 2 AAC samples each (48kHz, 1024 samples/frame -> ~21.33ms/frame, use 24000 ticks = 0.5s/frame for easy math)
  const aacPayloads = [
    Buffer.from([0x21, 0x10, 0x01, 0xaa]),
    Buffer.from([0x21, 0x10, 0x02, 0xbb, 0xcc]),
    Buffer.from([0x21, 0x10, 0x03, 0xdd]),
    Buffer.from([0x21, 0x10, 0x04, 0xee]),
  ];
  const bigVideoGap = Buffer.alloc(70_000, 0x55); // > 48KB gap so planMp4AudioRanges splits into separate Ranges!
  const chunk0 = Buffer.concat([aacPayloads[0], aacPayloads[1]]);
  const chunk1 = Buffer.concat([aacPayloads[2], aacPayloads[3]]);
  const mdatBody = Buffer.concat([chunk0, bigVideoGap, chunk1]);
  const mdat = box("mdat", mdatBody);

  const buildMoov = (chunk0Off, chunk1Off) => {
    // Video trak first (90kHz) to ensure soun trak is selected
    const vMdhd = Buffer.alloc(24);
    vMdhd.writeUInt32BE(90000, 12);
    const vHdlr = Buffer.alloc(16);
    vHdlr.write("vide", 8, 4, "ascii");
    const vTrak = box("trak", box("mdia", box("mdhd", vMdhd), box("hdlr", vHdlr)));

    // Audio trak (48kHz, AAC-LC stereo -> AudioSpecificConfig: aot=2 (00010), freqIdx=3 (0011), chan=2 (0010) -> 0x11 0x90)
    const aMdhd = Buffer.alloc(24);
    aMdhd.writeUInt32BE(48000, 12);
    const aHdlr = Buffer.alloc(16);
    aHdlr.write("soun", 8, 4, "ascii");
    const esdsPayload = Buffer.from([
      0, 0, 0, 0, // version + flags
      0x03, 0x16, 0x00, 0x01, 0x00, // ES_Descriptor (3 + 19 = 22 = 0x16 bytes)
      0x04, 0x11, 0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, // DecoderConfig (13 + 4 = 17 = 0x11 bytes, oti=0x40 AAC)
      0x05, 0x02, 0x11, 0x90, // DecoderSpecificInfo (AAC-LC, 48kHz, stereo)
    ]);
    const mp4aFixed = Buffer.alloc(28);
    mp4aFixed.writeUInt16BE(2, 16); // channels
    mp4aFixed.writeUInt16BE(48000, 24); // sampleRate
    const mp4a = box("mp4a", mp4aFixed, box("esds", esdsPayload));
    const stsd = box("stsd", u32(0), u32(1), mp4a);
    // 4 samples, each 24000 ticks (0.5s) -> chunk0=[0..1s], chunk1=[1..2s]
    const stts = box("stts", u32(0), u32(1), u32(4), u32(24000));
    const stsc = box("stsc", u32(0), u32(1), u32(1), u32(2), u32(1));
    const stsz = box("stsz", u32(0), u32(0), u32(4), ...aacPayloads.map((p) => u32(p.length)));
    const stco = box("stco", u32(0), u32(2), u32(chunk0Off), u32(chunk1Off));
    const stbl = box("stbl", stsd, stts, stsc, stsz, stco);
    const aTrak = box("trak", box("mdia", box("mdhd", aMdhd), box("hdlr", aHdlr), box("minf", stbl)));
    const mvhd = Buffer.alloc(100);
    return box("moov", box("mvhd", mvhd), vTrak, aTrak);
  };

  if (tailMoov) {
    const chunk0Off = ftyp.length + 8;
    const chunk1Off = chunk0Off + chunk0.length + bigVideoGap.length;
    const moov = buildMoov(chunk0Off, chunk1Off);
    return { mp4: Buffer.concat([ftyp, mdat, moov]), aacPayloads };
  }
  const placeholderMoov = buildMoov(0, 0);
  const chunk0Off = ftyp.length + placeholderMoov.length + 8;
  const chunk1Off = chunk0Off + chunk0.length + bigVideoGap.length;
  const moov = buildMoov(chunk0Off, chunk1Off);
  return { mp4: Buffer.concat([ftyp, moov, mdat]), aacPayloads };
}

function buildSyntheticMpegTs(adtsPayload) {
  const pkt = (pid, pusi, payload, adaptation = null) => {
    const out = Buffer.alloc(188, 0xff);
    out[0] = 0x47;
    out[1] = (pusi ? 0x40 : 0x00) | ((pid >> 8) & 0x1f);
    out[2] = pid & 0xff;
    let off = 4;
    if (adaptation) {
      out[3] = 0x30; // adaptation + payload
      out[4] = adaptation.length;
      adaptation.copy(out, 5);
      off = 5 + adaptation.length;
    } else {
      out[3] = 0x10; // payload only
    }
    payload.copy(out, off);
    return out;
  };
  // PAT -> program 1 on PMT PID 0x1000
  const patSec = Buffer.from([
    0x00, // pointer_field
    0x00, 0xb0, 0x0d, // table_id=0, section_length=13
    0x00, 0x01, 0xc1, 0x00, 0x00,
    0x00, 0x01, 0xf0, 0x00, // prog=1 -> PID 0x1000
    0x00, 0x00, 0x00, 0x00, // crc
  ]);
  // PMT -> video (0x1B, PID 0x0100) + ADTS AAC (0x0F, PID 0x0101)
  const pmtSec = Buffer.from([
    0x00, // pointer_field
    0x02, 0xb0, 0x17, // table_id=2, section_length=23
    0x00, 0x01, 0xc1, 0x00, 0x00,
    0xe1, 0x00, 0xf0, 0x00, // PCR_PID=0x100, program_info_length=0
    0x1b, 0xe1, 0x00, 0xf0, 0x00, // H.264 video on PID 0x0100
    0x0f, 0xe1, 0x01, 0xf0, 0x00, // ADTS AAC on PID 0x0101
    0x00, 0x00, 0x00, 0x00, // crc
  ]);
  const videoPkt = pkt(0x0100, true, Buffer.from([0x00, 0x00, 0x01, 0xe0, 0, 0, 0x80, 0, 0, 0xde, 0xad, 0xbe, 0xef]));
  // PES header (9 + 5 bytes PTS = 14 bytes) + ADTS payload split across 2 packets
  const pesHeader = Buffer.from([0x00, 0x00, 0x01, 0xc0, 0x00, 0x00, 0x80, 0x80, 0x05, 0x21, 0x00, 0x01, 0x00, 0x01]);
  const fullPes = Buffer.concat([pesHeader, adtsPayload]);
  const firstHalf = fullPes.subarray(0, 20);
  const secondHalf = fullPes.subarray(20);
  const audioPkt1 = pkt(0x0101, true, firstHalf, Buffer.alloc(188 - 5 - firstHalf.length, 0x00));
  const audioPkt2 = pkt(0x0101, false, secondHalf, Buffer.alloc(188 - 5 - secondHalf.length, 0x00));
  return Buffer.concat([pkt(0x0000, true, patSec), pkt(0x1000, true, pmtSec), videoPkt, audioPkt1, audioPkt2]);
}

test("progressive MP4 tail/head moov indexer skips video gaps and synthesizes valid ADTS AAC frames", () => {
  for (const tailMoov of [true, false]) {
    const { mp4, aacPayloads } = buildSyntheticMp4({ tailMoov });
    const located = locateMp4Moov(mp4.subarray(0, 1024), mp4.length);
    let moovBytes;
    if (tailMoov) {
      assert.equal(located.status, "tail");
      const tailOff = Math.max(0, mp4.length - 4096);
      const found = findMoovInTail(mp4.subarray(tailOff), tailOff, mp4.length);
      assert.ok(found);
      moovBytes = mp4.subarray(found.start, found.end);
    } else {
      assert.equal(located.status, "found");
      moovBytes = mp4.subarray(located.start, located.end);
    }

    const index = parseMp4AudioIndex(moovBytes);
    assert.ok(index);
    assert.equal(index.timescale, 48000);
    assert.equal(index.durationSec, 2);
    assert.equal(index.audioConfig.codec, "aac");
    assert.equal(index.audioConfig.audioObjectType, 2);
    assert.equal(index.audioConfig.samplingFrequencyIndex, 3);
    assert.equal(index.audioConfig.channelConfiguration, 2);
    assert.equal(index.chunks.length, 2);

    // Planning [0, 2] must split into TWO small Ranges, skipping the 70KB video gap!
    const { chunks, ranges } = planMp4AudioRanges(index, 0, 2);
    assert.equal(chunks.length, 2);
    assert.equal(ranges.length, 2);
    assert.ok(ranges.reduce((s, r) => s + (r.end - r.start + 1), 0) < 100);

    const fetched = ranges.map((r) => ({ start: r.start, data: mp4.subarray(r.start, r.end + 1) }));
    const assembled = assembleMp4Audio(index, chunks, fetched);
    assert.ok(assembled);
    assert.equal(assembled.startSec, 0);
    assert.equal(assembled.endSec, 2);

    // Verify all 4 ADTS frames decode header length & exact raw AAC payload
    let off = 0;
    for (const expectedPayload of aacPayloads) {
      assert.equal(assembled.audio[off], 0xff);
      assert.equal(assembled.audio[off + 1], 0xf1);
      const frameLen =
        ((assembled.audio[off + 3] & 0x03) << 11) |
        (assembled.audio[off + 4] << 3) |
        ((assembled.audio[off + 5] & 0xe0) >> 5);
      assert.equal(frameLen, expectedPayload.length + 7);
      assert.deepEqual(
        Buffer.from(assembled.audio.subarray(off + 7, off + frameLen)),
        expectedPayload
      );
      off += frameLen;
    }
    assert.equal(off, assembled.audio.length);
  }
});

test("HLS parser picks dedicated audio or lowest bitrate variant, detects AES-128, and demuxes MPEG-TS AAC", () => {
  const masterWithAudio = [
    "#EXTM3U",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Eng",DEFAULT=YES,URI="audio/eng.m3u8"',
    "#EXT-X-STREAM-INF:BANDWIDTH=5000000",
    "1080p.m3u8",
  ].join("\n");
  assert.equal(
    selectHlsAudioPlaylistUrl(masterWithAudio, "https://cdn.example.test/v/master.m3u8"),
    "https://cdn.example.test/v/audio/eng.m3u8"
  );

  const masterMuxed = [
    "#EXTM3U",
    "#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080",
    "1080p.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=426x240",
    "240p.m3u8",
  ].join("\n");
  assert.equal(
    selectHlsAudioPlaylistUrl(masterMuxed, "https://cdn.example.test/v/master.m3u8"),
    "https://cdn.example.test/v/240p.m3u8"
  );

  // Twitch VOD audio_only rendition beats lower-res muxed video
  const twitchMaster = [
    "#EXTM3U",
    '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="audio_only",NAME="audio_only",AUTOSELECT=NO,DEFAULT=NO',
    '#EXT-X-STREAM-INF:BANDWIDTH=162000,CODECS="mp4a.40.2",VIDEO="audio_only"',
    "https://d2vjef5jvl6bfs.cloudfront.net/abc/audio_only/index-dvr.m3u8",
    '#EXT-X-STREAM-INF:BANDWIDTH=400000,CODECS="avc1.4D401F,mp4a.40.2",RESOLUTION=480x270',
    "https://d2vjef5jvl6bfs.cloudfront.net/abc/270p/index-dvr.m3u8",
  ].join("\n");
  assert.equal(
    selectHlsAudioPlaylistUrl(twitchMaster, "https://usher.ttvnw.net/vod/2958965011.m3u8"),
    "https://d2vjef5jvl6bfs.cloudfront.net/abc/audio_only/index-dvr.m3u8"
  );

  // Live HLS and BYTERANGE playlists are explicitly flagged
  const liveMedia = "#EXTM3U\n#EXTINF:2.0,\nseg0.ts\n";
  assert.equal(parseHlsMediaSegments(liveMedia, "https://cdn.example.test/v/live.m3u8").isLive, true);
  const byterangeMedia = "#EXTM3U\n#EXT-X-BYTERANGE:1000@0\n#EXTINF:4.0,\nseg.mp4\n#EXT-X-ENDLIST\n";
  assert.equal(parseHlsMediaSegments(byterangeMedia, "https://cdn.example.test/v/br.m3u8").hasByterange, true);

  // ADTS payload overflow (> 8184 bytes) must return null
  assert.equal(buildAdtsHeader(8185, { codec: "aac", audioObjectType: 2, samplingFrequencyIndex: 3, channelConfiguration: 2 }), null);

  const encryptedMedia = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n#EXTINF:6.0,\nseg0.ts\n#EXT-X-ENDLIST\n";
  assert.equal(parseHlsMediaSegments(encryptedMedia, "https://cdn.example.test/v/240p.m3u8").encrypted, true);

  const clearMedia = "#EXTM3U\n#EXTINF:5.5,\nseg0.ts\n#EXTINF:4.5,\nseg1.ts\n#EXT-X-ENDLIST\n";
  const parsed = parseHlsMediaSegments(clearMedia, "https://cdn.example.test/v/240p.m3u8");
  assert.equal(parsed.encrypted, false);
  assert.equal(parsed.isLive, false);
  assert.equal(parsed.totalDurationSec, 10);
  assert.deepEqual(parsed.segments.map((s) => [s.startSec, s.endSec, s.uri]), [
    [0, 5.5, "https://cdn.example.test/v/seg0.ts"],
    [5.5, 10, "https://cdn.example.test/v/seg1.ts"],
  ]);

  const rawAac = Buffer.concat([buildAdtsHeader(10, { codec: "aac", audioObjectType: 2, samplingFrequencyIndex: 3, channelConfiguration: 2 }), Buffer.alloc(10, 0x42)]);
  const ts = buildSyntheticMpegTs(rawAac);
  const extracted = demuxMpegTsAudio(ts);
  assert.ok(extracted);
  assert.deepEqual(Buffer.from(extracted), rawAac);
});

test("DirectMediaService validates URLs and serves both Range MP4 and HLS MPEG-TS windows", async (t) => {
  assert.equal(isAllowedMediaUrl("https://cdn.example.test/video.mp4"), true);
  for (const bad of [
    "http://cdn.example.test/video.mp4",
    "https://localhost/video.mp4",
    "https://127.0.0.1/video.mp4",
    "https://192.168.1.10/video.mp4",
    "https://10.0.0.1/video.mp4",
    "https://169.254.169.254/latest/meta-data/",
    "https://[::1]/video.mp4",
    "https://intranet/video.mp4",
    "https://printer.local/video.mp4",
    "file:///etc/passwd",
    "chrome-extension://abc/background.js",
  ]) {
    assert.equal(isAllowedMediaUrl(bad), false, bad);
  }

  // MediaObserver prioritizes Twitch VOD master playlist over sub-playlists and clears on navigation
  const observer = new MediaObserver();
  observer.observe(7, "https://cdn.example.test/sub/seg.m3u8");
  observer.observe(7, "https://usher.ttvnw.net/vod/2958965011.m3u8?sig=abc");
  observer.observe(7, "https://cdn.example.test/other/low.m3u8");
  assert.equal(observer.getCandidate(7)?.hlsUrl, "https://usher.ttvnw.net/vod/2958965011.m3u8?sig=abc");
  observer.clearTab(7);
  assert.equal(observer.getCandidate(7), null);

  const { mp4 } = buildSyntheticMp4({ tailMoov: true });
  const adtsFrame = Buffer.concat([
    buildAdtsHeader(8, { codec: "aac", audioObjectType: 2, samplingFrequencyIndex: 3, channelConfiguration: 2 }),
    Buffer.alloc(8, 0x77),
  ]);
  const tsSeg = buildSyntheticMpegTs(adtsFrame);
  const fetchedUrls = [];

  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    fetchedUrls.push({ url, range: init.headers?.Range || null });
    if (url === "https://cdn.example.test/movie.mp4") {
      const m = String(init.headers?.Range || "").match(/^bytes=(\d+)-(\d+)$/);
      const start = m ? Number(m[1]) : 0;
      const end = m ? Math.min(mp4.length - 1, Number(m[2])) : mp4.length - 1;
      const slice = mp4.subarray(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          "content-range": `bytes ${start}-${end}/${mp4.length}`,
          "content-length": String(slice.length),
        },
      });
    }
    if (url === "https://cdn.example.test/hls/master.m3u8") {
      return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=300000\nlow.m3u8\n");
    }
    if (url === "https://cdn.example.test/hls/low.m3u8") {
      return new Response("#EXTM3U\n#EXTINF:6.0,\nseg0.ts\n#EXT-X-ENDLIST\n");
    }
    if (url === "https://cdn.example.test/redir-evil.mp4") {
      return new Response("", { status: 302, headers: { location: "https://127.0.0.1/secret.mp4" } });
    }
    if (url === "https://cdn.example.test/hls/seg0.ts") {
      return new Response(tsSeg, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });

  const svc = new DirectMediaService();
  const ac = new AbortController();

  // 1. Progressive MP4 via Range
  const mp4Session = await svc.probe({ mediaUrl: "https://cdn.example.test/movie.mp4" }, ac.signal);
  assert.ok(mp4Session && mp4Session.kind === "mp4");
  const mp4Win = await svc.fetchWindow(mp4Session, 0, 2, ac.signal);
  assert.equal(mp4Win.ok, true);
  assert.equal(mp4Win.segments.length, 1);
  const decodedAdts = Buffer.from(mp4Win.segments[0].dataBase64, "base64");
  assert.equal(decodedAdts[0], 0xff);
  assert.equal(decodedAdts[1], 0xf1);

  // 2. HLS MPEG-TS -> ADTS AAC
  const hlsSession = await svc.probe({ hlsUrl: "https://cdn.example.test/hls/master.m3u8" }, ac.signal);
  assert.ok(hlsSession && hlsSession.kind === "hls");
  const hlsWin = await svc.fetchWindow(hlsSession, 0, 6, ac.signal);
  assert.equal(hlsWin.ok, true);
  assert.equal(hlsWin.segments.length, 1);
  assert.deepEqual(Buffer.from(hlsWin.segments[0].dataBase64, "base64"), adtsFrame);

  // 3. Redirect to private IP must be blocked
  const redirRes = await svc.probe({ mediaUrl: "https://cdn.example.test/redir-evil.mp4" }, ac.signal);
  assert.equal(redirRes, null);

  // 4. Rejects missing MP4 chunks instead of splicing discontinuous audio
  assert.equal(assembleMp4Audio(mp4Session.index, mp4Session.index.chunks, [{ start: 0, data: new Uint8Array(4) }], 0, 2), null);
});

test("Service Worker Tier 3 waterfall pins direct MP4 audio to the active page and blocks unauthorized callers", async () => {
  const { mp4 } = buildSyntheticMp4({ tailMoov: true });
  const pageUrl = "https://video.example.test/watch/123";
  const mediaUrl = "https://cdn.example.test/direct-movie.mp4";
  const activeSender = { tab: { id: 41 }, frameId: 0, documentId: "doc-ok", url: pageUrl };
  const rogueSender = { tab: { id: 42 }, frameId: 0, documentId: "doc-evil", url: "https://evil.example/" };
  let handler;
  const sentToTab = [];
  const backing = {
    configStore: normalizeStore({
      providers: { openai: { apiKey: "sk-test-direct" } },
    }),
  };
  const store = {
    get: async (k) => (Array.isArray(k) ? Object.fromEntries(k.map((key) => [key, backing[key]])) : { ...backing }),
    set: async (obj) => Object.assign(backing, obj),
    remove: async (k) => { delete backing[k]; },
    setAccessLevel() {},
  };
  const chrome = {
    runtime: {
      getURL: (p) => `chrome-extension://ext/${p}`,
      onMessage: { addListener: (fn) => { handler = fn; } },
      sendMessage: async () => ({ ok: true }),
    },
    storage: { local: store, session: store },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    tabs: {
      get: async () => ({ url: pageUrl }),
      onUpdated: { addListener() {} },
      onRemoved: { addListener() {} },
      async sendMessage(_tabId, msg) {
        sentToTab.push(msg);
        if (msg.type === "PROBE_PAGE") {
          return { source: null, videoId: pageUrl, directCandidate: { mediaUrl } };
        }
        if (msg.type === "OVERLAY_STATE" && msg.active) {
          await dispatch({ type: "PAGE_READY" }, activeSender);
        }
        return { ok: true };
      },
    },
  };
  const dispatch = (msg, sender = activeSender) => new Promise((resolve) => handler(msg, sender, resolve));
  const env = {
    chrome,
    AbortController,
    AbortSignal,
    URL,
    TextDecoder,
    TextEncoder,
    Response,
    Uint8Array,
    Uint32Array,
    Int16Array,
    ArrayBuffer,
    btoa,
    atob,
    setTimeout,
    clearTimeout,
    performance,
    console,
    fetch: async (url, init = {}) => {
      if (url !== mediaUrl) return new Response("forbidden", { status: 403 });
      const m = String(init.headers?.Range || "").match(/^bytes=(\d+)-(\d+)$/);
      const start = m ? Number(m[1]) : 0;
      const end = m ? Math.min(mp4.length - 1, Number(m[2])) : mp4.length - 1;
      const slice = mp4.subarray(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          "content-range": `bytes ${start}-${end}/${mp4.length}`,
          "content-length": String(slice.length),
        },
      });
    },
  };
  runInNewContext(await readFile(new URL("../dist/background.js", import.meta.url), "utf8"), env);

  const started = await dispatch({ type: "START_PAGE_SESSION" }, activeSender);
  assert.equal(started.ok, true);
  assert.equal(started.state.source, "mse");
  const overlayMsg = sentToTab.find((m) => m.type === "OVERLAY_STATE" && m.active);
  assert.ok(overlayMsg?.directAudio);
  assert.equal(overlayMsg.directAudio.kind, "mp4");
  assert.equal(overlayMsg.directAudio.durationSec, 2);

  // Authorized page can pull direct audio window
  const audioRes = await dispatch({ type: "FETCH_DIRECT_AUDIO", videoId: pageUrl, fromSec: 0, toSec: 2 }, activeSender);
  assert.equal(audioRes.ok, true);
  assert.equal(audioRes.segments.length, 1);

  // Unauthorized tab or mismatched videoId is rejected
  assert.equal(await dispatch({ type: "FETCH_DIRECT_AUDIO", videoId: pageUrl, fromSec: 0, toSec: 2 }, rogueSender), undefined);
  assert.equal(await dispatch({ type: "FETCH_DIRECT_AUDIO", videoId: "wrong", fromSec: 0, toSec: 2 }, activeSender), undefined);

  await dispatch({ type: "STOP_CAPTURE" }, activeSender);
  assert.equal(await dispatch({ type: "FETCH_DIRECT_AUDIO", videoId: pageUrl, fromSec: 0, toSec: 2 }, activeSender), undefined);
});

function buildSyntheticMp3({ id3BodyBytes = 128, frameCount = 400 } = {}) {
  // MPEG-1 Layer III, 128 kbps, 44100 Hz, no padding -> 417 bytes/frame, 1152 samples (~26.122ms/frame)
  const frameLen = 417;
  const header = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
  const parts = [];
  if (id3BodyBytes > 0) {
    const id3 = Buffer.alloc(10 + id3BodyBytes, 0x00);
    id3.write("ID3", 0, "ascii");
    id3[3] = 3; // ID3v2.3
    id3[4] = 0;
    id3[5] = 0;
    id3[6] = (id3BodyBytes >> 21) & 0x7f;
    id3[7] = (id3BodyBytes >> 14) & 0x7f;
    id3[8] = (id3BodyBytes >> 7) & 0x7f;
    id3[9] = id3BodyBytes & 0x7f;
    parts.push(id3);
  }
  for (let i = 0; i < frameCount; i++) {
    const frame = Buffer.alloc(frameLen, (i & 0x7f) || 1);
    header.copy(frame, 0);
    parts.push(frame);
  }
  return { mp3: Buffer.concat(parts), frameLen, frameCount, id3Total: id3BodyBytes > 0 ? 10 + id3BodyBytes : 0 };
}

test("podcast MP3 indexer skips large ID3v2 art, follows multi-hop redirects, and frame-aligns Range slices", async (t) => {
  // 1. Pure binary MP3 indexing + mid-file frame alignment
  const small = buildSyntheticMp3({ id3BodyBytes: 256, frameCount: 400 }); // ~10.45s
  assert.equal(detectId3v2Size(small.mp3), 266);
  const idx = parseMp3AudioIndex(small.mp3, 0, small.mp3.length);
  assert.ok(idx);
  assert.equal(idx.audioStart, 266);
  assert.equal(idx.sampleRate, 44100);
  assert.equal(idx.bitrateBps, 128000);
  assert.ok(idx.durationSec > 10 && idx.durationSec < 11);

  const range = planMp3AudioRange(idx, 2, 6);
  assert.ok(range);
  const slice = small.mp3.subarray(range.start, range.end + 1);
  const aligned = alignMp3Frames(slice, range.start, idx);
  assert.ok(aligned);
  assert.equal(aligned.audio[0], 0xff);
  assert.equal(aligned.audio[1], 0xfb);
  assert.equal(aligned.audio.length % small.frameLen, 0);
  assert.ok(aligned.startSec >= 1.5 && aligned.startSec <= 2.2);
  assert.ok(aligned.endSec >= 5.5 && aligned.endSec <= 6.5);

  // 2. MediaObserver captures extensionless audio/mpeg podcasts & ignores tiny notification dings
  const observer = new MediaObserver();
  observer.observe(9, "https://app.example.test/sounds/ding.mp3", [
    { name: "Content-Type", value: "audio/mpeg" },
    { name: "Content-Length", value: "12000" },
  ]);
  assert.equal(observer.getCandidate(9), null);
  observer.observe(9, "https://npr.simplecastaudio.com/ep/stream?id=903", [
    { name: "Content-Type", value: "audio/mpeg; charset=binary" },
    { name: "Content-Range", value: "bytes 0-65535/55657001" },
  ]);
  assert.equal(observer.getCandidate(9)?.mediaUrl, "https://npr.simplecastaudio.com/ep/stream?id=903");

  // 3. DirectMediaService follows a 5-hop podcast tracking redirect chain and skips >64KB ID3v2 cover art
  const bigArt = buildSyntheticMp3({ id3BodyBytes: 72 * 1024, frameCount: 400 });
  const hops = [
    "https://pfx.vpixl.example/ep/default.mp3",
    "https://dts.podtrac.example/ep/default.mp3",
    "https://pdst.example/ep/default.mp3",
    "https://prefix.up.example/ep/default.mp3",
    "https://npr.simplecast.example/ep/default.mp3",
    "https://cdn.simplecast.example/ep/final.mp3",
  ];
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    calls.push({ url, range: init.headers?.Range || null });
    const hopIdx = hops.indexOf(url);
    if (hopIdx >= 0 && hopIdx < hops.length - 1) {
      return new Response(null, { status: 302, headers: { location: hops[hopIdx + 1] } });
    }
    assert.equal(url, hops.at(-1));
    const m = String(init.headers?.Range || "").match(/^bytes=(\d+)-(\d+)$/);
    const start = m ? Number(m[1]) : 0;
    const end = m ? Math.min(bigArt.mp3.length - 1, Number(m[2])) : bigArt.mp3.length - 1;
    const body = bigArt.mp3.subarray(start, end + 1);
    return new Response(body, {
      status: 206,
      headers: {
        "content-type": "audio/mpeg",
        "content-range": `bytes ${start}-${end}/${bigArt.mp3.length}`,
        "content-length": String(body.length),
      },
    });
  });

  const svc = new DirectMediaService();
  const session = await svc.probe({ mediaUrl: hops[0] }, new AbortController().signal);
  assert.ok(session && session.kind === "mp3");
  assert.equal(session.url, hops.at(-1));
  assert.equal(session.index.audioStart, bigArt.id3Total);

  const callsBeforeWindow = calls.length;
  const win = await svc.fetchWindow(session, 1, 5, new AbortController().signal);
  assert.equal(win.ok, true);
  assert.equal(win.kind, "mp3");
  assert.equal(win.segments.length, 1);
  // Cached finalUrl: window fetch hits CDN directly in 1 request without replaying the 5 redirects
  assert.equal(calls.length - callsBeforeWindow, 1);
  assert.equal(calls.at(-1).url, hops.at(-1));
});

test("DirectMediaService decrypts AES-128 HLS + DISCONTINUITY playlists and extracts audio from standalone bare .ts files", async (t) => {
  const { hlsAes128Iv } = await import("../src/shared/direct-media-core.ts");

  // 1. SAMPLE-AES (unsupported DRM) is rejected, while AES-128 + DISCONTINUITY is accepted
  const drmM3u8 = '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key.bin"\n#EXTINF:6.0,\nseg0.ts\n#EXT-X-ENDLIST\n';
  const drmParsed = parseHlsMediaSegments(drmM3u8, "https://cdn.example.test/v/drm.m3u8");
  assert.equal(drmParsed.encrypted, true);
  assert.equal(drmParsed.unsupportedEncryption, true);

  const adtsFrame = Buffer.concat([
    buildAdtsHeader(10, { codec: "aac", audioObjectType: 2, samplingFrequencyIndex: 3, channelConfiguration: 2 }),
    Buffer.alloc(10, 0x5a),
  ]);
  const plainTs = buildSyntheticMpegTs(adtsFrame);

  // Encrypt plainTs with real WebCrypto AES-128-CBC using RFC 8216 sequence-derived IV (MEDIA-SEQUENCE=7)
  const rawKey = new Uint8Array(16);
  for (let i = 0; i < 16; i++) rawKey[i] = i + 1;
  const cryptoKey = await crypto.subtle.importKey("raw", rawKey, { name: "AES-CBC" }, false, ["encrypt"]);
  const iv7 = hlsAes128Iv({ method: "AES-128", uri: "https://cdn.example.test/v/key.bin", iv: null }, 7);
  const cipherTs = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv: iv7 }, cryptoKey, plainTs));

  const aesM3u8 = [
    "#EXTM3U",
    "#EXT-X-MEDIA-SEQUENCE:7",
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    "#EXTINF:6.0,",
    "seg7.ts",
    "#EXT-X-DISCONTINUITY",
    "#EXTINF:6.0,",
    "seg8.ts",
    "#EXT-X-ENDLIST",
  ].join("\n");

  // Standalone bare .ts (repeat TS packets so size > 188*4)
  const bareTs = Buffer.concat([plainTs, plainTs, plainTs, plainTs]);

  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    if (url === "https://cdn.example.test/v/aes.m3u8") {
      return new Response(aesM3u8, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } });
    }
    if (url === "https://cdn.example.test/v/key.bin") {
      return new Response(rawKey, { status: 200, headers: { "content-type": "application/octet-stream" } });
    }
    if (url === "https://cdn.example.test/v/seg7.ts") {
      return new Response(cipherTs, { status: 200, headers: { "content-type": "video/mp2t" } });
    }
    if (url === "https://cdn.example.test/v/drm.m3u8") {
      return new Response(drmM3u8, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } });
    }
    if (url === "https://cdn.example.test/movie.ts") {
      const m = String(init.headers?.Range || "").match(/^bytes=(\d+)-(\d+)$/);
      const start = m ? Number(m[1]) : 0;
      const end = m ? Math.min(bareTs.length - 1, Number(m[2])) : bareTs.length - 1;
      const slice = bareTs.subarray(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          "content-type": "video/mp2t",
          "content-range": `bytes ${start}-${end}/${bareTs.length}`,
          "content-length": String(slice.length),
        },
      });
    }
    throw new Error("unexpected url " + url);
  });

  const svc = new DirectMediaService();
  // DRM playlist rejected
  assert.equal(await svc.probe({ hlsUrl: "https://cdn.example.test/v/drm.m3u8" }, new AbortController().signal), null);

  // AES-128 + DISCONTINUITY playlist accepted and decrypted to exact ADTS AAC
  const hlsSess = await svc.probe({ hlsUrl: "https://cdn.example.test/v/aes.m3u8" }, new AbortController().signal);
  assert.ok(hlsSess && hlsSess.kind === "hls");
  const hlsWin = await svc.fetchWindow(hlsSess, 0, 5, new AbortController().signal);
  assert.equal(hlsWin.ok, true);
  assert.equal(hlsWin.segments.length, 1);
  assert.deepEqual(Buffer.from(hlsWin.segments[0].dataBase64, "base64"), adtsFrame);

  // MediaObserver captures large standalone bare .ts (>=1MB) while still preferring .m3u8 if present
  const observer = new MediaObserver();
  observer.observe(11, "https://cdn.example.test/tiny-seg.ts", [
    { name: "Content-Type", value: "video/mp2t" },
    { name: "Content-Length", value: "200000" },
  ]);
  assert.equal(observer.getCandidate(11), null, "Small HLS .ts segment must not be misclassified as standalone .ts");
  observer.observe(11, "https://cdn.example.test/movie.ts", [
    { name: "Content-Type", value: "video/mp2t" },
    { name: "Content-Length", value: "5242880" },
  ]);
  assert.equal(observer.getCandidate(11)?.mediaUrl, "https://cdn.example.test/movie.ts");

  // DirectMediaService probes & extracts audio from standalone bare .ts
  const tsSess = await svc.probe({ mediaUrl: "https://cdn.example.test/movie.ts" }, new AbortController().signal);
  assert.ok(tsSess && tsSess.kind === "ts");
  const tsWin = await svc.fetchWindow(tsSess, 0, 5, new AbortController().signal);
  assert.equal(tsWin.ok, true);
  assert.equal(tsWin.kind, "ts");
  assert.equal(tsWin.segments.length, 1);
  assert.ok(Buffer.from(tsWin.segments[0].dataBase64, "base64").includes(adtsFrame));
});

test("AES-128 MAP uses its own IV and key, discontinuity rotates MAP and key, invalid attributes fail closed", async (t) => {
  const url = "https://cdn.example.test/test.m3u8";
  const files = new Map();
  const encrypt = async (name, keyName, byte, iv, text) => {
    const raw = new Uint8Array(16).fill(byte);
    files.set(keyName, raw);
    const key = await crypto.subtle.importKey("raw", raw, "AES-CBC", false, ["encrypt"]);
    const vector = new Uint8Array(16);
    vector[15] = iv;
    files.set(name, await crypto.subtle.encrypt({ name: "AES-CBC", iv: vector }, key, Buffer.from(text)));
  };
  await encrypt("init1", "key1", 1, 5, "init-one");
  await encrypt("one", "key2", 2, 7, "audio-one");
  await encrypt("init2", "key3", 3, 9, "init-two");
  await encrypt("two", "key3", 3, 9, "audio-two");
  const manifest = [
    "#EXTM3U",
    "#EXT-X-MEDIA-SEQUENCE:7",
    '#EXT-X-KEY:METHOD=AES-128,URI="key1",IV=0x05',
    '#EXT-X-MAP:URI="init1"',
    '#EXT-X-KEY:METHOD=AES-128,URI="key2"',
    "#EXTINF:5,",
    "one",
    "#EXT-X-DISCONTINUITY",
    '#EXT-X-KEY:METHOD=AES-128,URI="key3",IV=0x09',
    '#EXT-X-MAP:URI="init2"',
    "#EXTINF:5,",
    "two",
    "#EXT-X-ENDLIST",
  ].join("\n");
  files.set("test.m3u8", manifest);
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.redirect, "manual");
    const name = new URL(url).pathname.slice(1);
    assert.ok(files.has(name));
    return new Response(files.get(name));
  });
  const svc = new DirectMediaService(),
    signal = new AbortController().signal;
  const session = await svc.probe({ hlsUrl: url }, signal);
  assert.ok(session);
  for (const [i, name] of ["one", "two"].entries()) {
    const w = await svc.fetchWindow(session, i * 5, 10, signal);
    assert.equal(w.segments.length, 1);
    assert.equal(w.segments[0].discontinuity, i);
    assert.equal(Buffer.from(w.initBase64, "base64").toString(), "init-" + name);
    assert.equal(Buffer.from(w.segments[0].dataBase64, "base64").toString(), "audio-" + name);
  }
  for (const bad of ["", ",IV=0x05oops", ',IV=0x1,KEYFORMAT="other"']) {
    files.set("test.m3u8", manifest.replace(",IV=0x05", bad));
    assert.equal(await svc.probe({ hlsUrl: url }, signal), null);
  }
  files.set("test.m3u8", manifest.replace('URI="init1"', 'URI="init1",BYTERANGE="200@0"'));
  assert.equal(await svc.probe({ hlsUrl: url }, signal), null);
});

test("TS packet/PES continuation keeps PAT, PMT, residual bytes, and outputs complete ADTS only", () => {
  const adts = Buffer.concat([
    buildAdtsHeader(10, { codec: "aac", audioObjectType: 2, samplingFrequencyIndex: 3, channelConfiguration: 2 }),
    Buffer.alloc(10, 0x42),
  ]);
  const ts = buildSyntheticMpegTs(adts);
  for (const length of [0, 8 + adts.length]) {
    ts.writeUInt16BE(length, 188 * 4 - 20 + 4);
    for (const cut of [71, 188, 2 * 188, 3 * 188 + 17, 4 * 188, 4 * 188 + 99]) {
      const state = {};
      assert.equal(demuxMpegTsAudio(ts.subarray(0, cut), -1, state), null);
      assert.deepEqual(Buffer.from(demuxMpegTsAudio(ts.subarray(cut), -1, state)), adts);
      assert.deepEqual(Buffer.from(demuxMpegTsAudio(ts.subarray(3 * 188), -1, state)), adts);
    }
  }
});

test("observer isolates documents, expires each candidate, filters HLS child TS and prefers player audio", (t) => {
  let now = 100;
  t.mock.method(Date, "now", () => now);
  const mo = new MediaObserver();
  const base = "https://cdn.example.test/";
  mo.observe(1, base + "master.m3u8", [], 3, "doc1");
  mo.observe(1, base + "chunk-003.ts", [{ name: "Content-Length", value: "3000000" }], 3, "doc1");
  assert.equal(mo.getCandidate(1, 3, "doc1").mediaUrl, undefined);
  assert.equal(mo.getCandidate(1, 4, "doc1"), null);
  assert.equal(mo.getCandidate(1, 3, "doc2"), null);
  now += 550000;
  mo.observe(1, base + "podcast.mp3", [], 3, "doc1");
  now += 60000;
  assert.deepEqual(mo.getCandidate(1, 3, "doc1"), { mediaUrl: base + "podcast.mp3" });
  const master =
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,NAME="English",LANGUAGE="en",DEFAULT=YES,URI="en"\n#EXT-X-MEDIA:TYPE=AUDIO,NAME="Japanese",LANGUAGE="ja",URI="ja"';
  assert.equal(selectHlsAudioPlaylistUrl(master, base, "ja-JP"), base + "ja");
  assert.equal(selectHlsAudioPlaylistUrl(master, base, "en", "Japanese"), base + "ja");
});

test("four window pulls serialize even after rejection, unsafe redirect never followed", async (t) => {
  const svc = new DirectMediaService(),
    session = {},
    signal = new AbortController().signal;
  let active = 0,
    peak = 0;
  svc._fetchWindowInner = async (_, i) => {
    peak = Math.max(peak, ++active);
    await new Promise(setImmediate);
    active--;
    if (i === 1) throw Error("bad");
    return i;
  };
  const pulls = await Promise.allSettled([0, 1, 2, 3].map((i) => svc.fetchWindow(session, i, i + 1, signal)));
  assert.equal(peak, 1);
  assert.equal(pulls[3].value, 3);
  const visited = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    visited.push([url, init.redirect]);
    return new Response("", { status: 302, headers: { location: "http://127.0.0.1/private" } });
  });
  const hlsUrl = "https://cdn.example.test/test.m3u8";
  assert.equal(await svc.probe({ hlsUrl }, signal), null);
  assert.deepEqual(visited, [[hlsUrl, "manual"]]);
});

test("HLS joins a PES across a TS fragment boundary without advancing past missing audio", async (t) => {
  const adts = Buffer.concat([
    buildAdtsHeader(10, { codec: "aac", audioObjectType: 2, samplingFrequencyIndex: 3, channelConfiguration: 2 }),
    Buffer.alloc(10, 0x42),
  ]);
  const ts = buildSyntheticMpegTs(adts);
  ts.writeUInt16BE(8 + adts.length, 188 * 4 - 20 + 4);
  const playlist = "#EXTM3U\n#EXTINF:1,\na.ts\n#EXTINF:1,\nb.ts\n#EXT-X-ENDLIST";
  t.mock.method(
    globalThis,
    "fetch",
    async (url) =>
      new Response(
        url.endsWith("m3u8") ? playlist : url.endsWith("a.ts") ? ts.subarray(0, 4 * 188 + 9) : ts.subarray(4 * 188 + 9)
      )
  );
  const svc = new DirectMediaService(),
    signal = new AbortController().signal;
  const session = await svc.probe({ hlsUrl: "https://cdn.example.test/test.m3u8" }, signal);
  const { segments } = await svc.fetchWindow(session, 0, 2, signal);
  assert.deepEqual(
    segments.map((s) => [s.startSec, s.endSec]),
    [[0, 2]]
  );
  assert.deepEqual(Buffer.from(segments[0].dataBase64, "base64"), adts);
});
