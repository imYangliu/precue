/**
 * MAIN world bridge. Observes the player's caption tracks and MSE audio buffers.
 * Never touches extension APIs or credentials.
 */
import { demuxMpegTsAudio, type TsDemuxState } from "../shared/direct-media-core.ts";
import { isSmallSubframe, isVerificationFrame } from "../shared/page-policy.ts";
import { findAllMedia, resolveSiteAdapter } from "../adapters/index.ts";
import { BRIDGE_CHANNEL, isBridgeToMainMessage, type BridgeFromMainMessage, type BridgeMediaSegmentPayload } from "../shared/protocol.ts";
import * as P from "../shared/subtitle-pipeline.ts";

declare global {
  interface Window {
    __PANSUB_BRIDGE_INITIALIZED__?: boolean;
    ytInitialPlayerResponse?: Record<string, unknown>;
  }
}

interface TrackEntry extends P.CaptionTrackMeta {
  key: string;
  format: "json3" | "vtt" | "hls-vtt" | "texttrack";
  languageCode: string;
  kind: string;
  baseUrl?: string;
  vttUris?: string[];
  textTrack?: TextTrack;
}

interface MediaPair {
  audio?: BufferState | null;
  muxed?: BufferState | null;
}

interface BufferState {
  sb: SourceBuffer;
  webm: boolean;
  muxed: boolean;
  raw?: boolean;
  mpegts?: boolean;
  ts?:TsDemuxState;
  provisional?:number;
  pair: MediaPair;
  epoch: number;
  segments: BridgeMediaSegmentPayload[];
  size: number;
  tail: Uint8Array;
  init?: Uint8Array;
  scale?: number | null;
  trackId?: number | null;
  marker?: object;
}

(() => {
  if (isVerificationFrame() || window.__PANSUB_BRIDGE_INITIALIZED__) return;
  window.__PANSUB_BRIDGE_INITIALIZED__ = true;

  const adapter = resolveSiteAdapter();
  const CHANNEL = BRIDGE_CHANNEL;
  const CAP = 6 * 1024 * 1024;
  const MUXED_CAP = 48 * 1024 * 1024;
  const IDLE_CAP = 1.5 * 1024 * 1024;
  const IDLE_MUXED_CAP = 12 * 1024 * 1024;
  let originalFetch = window.fetch;

  let bridgeActive = false;
  let videoId = adapter.getVideoId();
  let epoch = 0;
  let serial = 0;
  const buffers: MediaPair = {};
  let tracks: TrackEntry[] = [];
  const captions = new Map<string, Map<string, P.PipelineCue>>();
  let live = false;
  let language = "";
  let mediaHlsUrl = "";
  let pending: string | null = null;
  let probe = new AbortController();
  function cancelProbe(): void {
    probe.abort();
    probe = new AbortController();
    pending = null;
    attempted.clear();
  }
  const attempted = new Map<string, number>();
  let activatedTrack: TrackEntry | null = null;
  let selectedTrackKey: string | null = null;
  const observedTextTracks = new WeakSet<TextTrack>();
  let trackVideo: HTMLMediaElement | null = null;
  let trackSource: MediaProvider | string = "";

  const send = <T extends BridgeFromMainMessage["type"]>(
    type: T,
    payload: Omit<Extract<BridgeFromMainMessage, { type: T }>, "type" | "videoId">
  ) => {
    try {
      window.postMessage({ channel: CHANNEL, videoId, type, ...payload }, location.origin);
    } catch {}
  };

  function reset(): void {
    const next = adapter.getVideoId();
    if (next === videoId) return;
    videoId = next;
    epoch++;
    cancelProbe();
    buffers.audio = buffers.muxed = null;
    pending = null;
    captions.clear();
    attempted.clear();
    activatedTrack = selectedTrackKey = null;
    tracks = [];
    language = "";
    mediaHlsUrl = "";
    live = false;
    if (bridgeActive || adapter.bridge.emitIdleNavigation) send("navigation", {});
  }

  function ytEndpoint(input: RequestInfo | URL | string): URL | null {
    if (!adapter.bridge.usesYouTubeApi) return null;
    try {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(raw, location.href);
      if (url.origin === location.origin && /^\/(?:youtubei\/v1\/player|api\/timedtext)\/?$/.test(url.pathname)) {
        return url;
      }
    } catch {}
    return null;
  }

  function subtitleUrlCandidate(input: RequestInfo | URL | string): URL | null {
    try {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(raw, location.href);
      if (url.protocol !== "http:" && url.protocol !== "https:") return null;
      const pathAndQuery = (url.pathname + url.search).toLowerCase();
      if (P.isNonSubtitleUrl(pathAndQuery)) return null;
      if (/\.(?:vtt|webvtt|srt|m3u8)(?:$|[?#&])/.test(pathAndQuery)) return url;
      if (/(?:format|type|fmt)=(?:vtt|webvtt|srt)\b/.test(pathAndQuery)) return url;
      if (
        /\/(?:subtitles?|captions?|transcripts?|timedtext)\b/.test(url.pathname.toLowerCase()) &&
        !/\.(?:js|css|png|jpg|jpeg|webp|svg|woff2?|mp4|m4s|ts|m4a|webm|mp3)(?:$|\?)/.test(url.pathname.toLowerCase())
      ) {
        return url;
      }
    } catch {}
    return null;
  }

  function guessLangFromUrl(url: URL): string {
    try {
      const q = url.searchParams;
      const fromQuery = q.get("lang") || q.get("language") || q.get("srclang") || q.get("locale");
      if (fromQuery) return fromQuery.replace("_", "-").toLowerCase();
      const path = url.pathname.toLowerCase();
      const m3 = path.match(
        /(?:^|[/_.-])(eng|zho|chi|cmn|jpn|kor|spa|fra|deu|por|rus|ita)(?:[/_.-]|\.(?:vtt|srt|m3u8)$)/i
      );
      if (m3) {
        const iso3: Record<string, string> = {
          eng: "en",
          zho: "zh",
          chi: "zh",
          cmn: "zh",
          jpn: "ja",
          kor: "ko",
          spa: "es",
          fra: "fr",
          deu: "de",
          por: "pt",
          rus: "ru",
          ita: "it",
        };
        if (iso3[m3[1].toLowerCase()]) return iso3[m3[1].toLowerCase()];
      }
      const m = path.match(
        /(?:^|[/_.-])(en|zh|ja|ko|es|fr|de|pt|ru|it|ar|hi)(?:[-_](?:us|gb|cn|tw|hans|hant|hk|jp|kr))?(?:[/_.-]|\.(?:vtt|srt|m3u8)$)/i
      );
      if (m) return m[1].toLowerCase();
    } catch {}
    return "und";
  }

  function rememberTrack(track: TrackEntry): TrackEntry | null {
    if (!track || !track.key) return null;
    const i = tracks.findIndex((x) => x.key === track.key);
    if (i < 0) {
      tracks.push(track);
      return track;
    }
    tracks[i] = adapter.bridge.strictTrackOwnership ? Object.assign(tracks[i], track) : { ...tracks[i], ...track };
    return tracks[i];
  }

  function rememberYtTracks(list: unknown): void {
    if (!Array.isArray(list)) return;
    for (const t of list as Record<string, unknown>[]) {
      const url = ytEndpoint(String(t.baseUrl || ""));
      if (!url || url.pathname !== "/api/timedtext" || !t.languageCode) continue;
      if (url.searchParams.has("v") && url.searchParams.get("v") !== videoId) continue;
      const nameObj = t.name as { simpleText?: string; runs?: { text?: string }[] } | undefined;
      const key = String(t.vssId || t.vss_id || [t.languageCode, t.kind, nameObj?.simpleText].join(":"));
      rememberTrack({
        key,
        format: "json3",
        languageCode: String(t.languageCode),
        kind: String(t.kind || ""),
        baseUrl: url.href,
        name: String(nameObj?.simpleText || nameObj?.runs?.[0]?.text || t.languageName || t.languageCode),
      });
    }
  }

  function inspectYt(response: Record<string, unknown> | null | undefined): void {
    if (!response) return;
    const details = response.videoDetails as { videoId?: string; isLive?: boolean } | undefined;
    if (details?.videoId && details.videoId !== videoId) return;
    const micro = response.microformat as
      | { playerMicroformatRenderer?: { liveBroadcastDetails?: { isLiveNow?: boolean } } }
      | undefined;
    live ||= Boolean(details?.isLive || micro?.playerMicroformatRenderer?.liveBroadcastDetails?.isLiveNow);
    const capObj = response.captions as { playerCaptionsTracklistRenderer?: { captionTracks?: unknown[] } } | undefined;
    rememberYtTracks(capObj?.playerCaptionsTracklistRenderer?.captionTracks);
  }

  function preferredTrack(): TrackEntry | undefined {
    const first = P.selectTrack(tracks, language);
    if (!adapter.bridge.usesYouTubeApi || !first) return first;
    const available = tracks.filter((t) => t.languageCode === first.languageCode && captions.get(t.key)?.size);
    const selected = available.find((t) => t.key === selectedTrackKey) || P.selectTrack(available, language);
    if (selected) selectedTrackKey = selected.key;
    return selected || first;
  }

  function acceptCues(track: TrackEntry | null | undefined, rows: P.PipelineCue[]): void {
    if (adapter.bridge.strictTrackOwnership && (!track || !tracks.includes(track))) return;
    if (!track || !Array.isArray(rows) || !rows.length) return;
    const timed = captions.get(track.key) || new Map<string, P.PipelineCue>();
    let changed = false;
    for (const c of rows) {
      if (!Number.isFinite(c.startSec) || !(c.endSec > c.startSec) || !c.text) continue;
      const existing = timed.get(P.cueIdentity(c));
      if (!existing || existing.text !== c.text || existing.endSec !== c.endSec) {
        timed.set(P.cueIdentity(c), c);
        changed = true;
      }
    }
    captions.set(track.key, timed);
    if (changed && language && preferredTrack()?.key === track.key) {
      send("captions", { languageCode: track.languageCode, cues: rows });
    }
  }

  function readTextTrackCues(tt: TextTrack, trackMeta: TrackEntry | null | undefined): number {
    try {
      if (!trackMeta || !tt?.cues || !tt.cues.length) return 0;
      const rows: P.PipelineCue[] = [];
      for (let i = 0; i < tt.cues.length; i++) {
        const cue = tt.cues[i] as VTTCue;
        if (cue.text && Number.isFinite(cue.startTime) && cue.endTime > cue.startTime)
          rows.push(...P.parseTextTrackCue(cue.text, cue.startTime, cue.endTime));
      }
      if (rows.length) {
        trackMeta.hasCues = true;
        acceptCues(trackMeta, rows);
      }
      return rows.length;
    } catch {
      return 0;
    }
  }

  function discoverHtmlTracks(activateHidden = false): void {
    const v = adapter.findVideo();
    if (!v) return;
    if (!trackVideo && !adapter.bridge.strictTrackOwnership) {
      trackVideo = v;
      trackSource = adapter.getVideoSource(v);
    }
    if (v !== trackVideo || trackSource !== adapter.getVideoSource(v)) {
      cancelProbe();
      trackVideo = v;
      trackSource = adapter.getVideoSource(v);
      live = false;
      mediaHlsUrl = "";
      tracks = [];
      captions.clear();
      pending = null;
    }
    if (v.duration === Infinity || adapter.isLive(v)) live = true;

    try {
      const domTracks = v.querySelectorAll("track");
      for (const el of domTracks) {
        const kind = (el.kind || "subtitles").toLowerCase();
        if (kind !== "subtitles" && kind !== "captions") continue;
        const src = el.src || el.getAttribute("src");
        if (!src) continue;
        let href = "";
        try {
          href = new URL(src, location.href).href;
        } catch {
          continue;
        }
        if (P.isNonSubtitleUrl(href)) continue;
        const parsedUrl = new URL(href);
        const lang = (el.srclang || guessLangFromUrl(parsedUrl) || "und").toLowerCase();
        const isHls = /\.m3u8(?:$|[?#])/i.test(parsedUrl.pathname + parsedUrl.search);
        rememberTrack({
          key: `dom:${lang}:${href}`,
          format: isHls ? "hls-vtt" : "vtt",
          languageCode: lang,
          kind: "",
          isDefault: Boolean(el.default || domTracks.length === 1),
          baseUrl: href,
          name: el.label || lang,
        });
      }
    } catch {}

    try {
      const list = v.textTracks;
      if (!list) return;
      for (let i = 0; i < list.length; i++) {
        const tt = list[i];
        if (tt.label === "PreCue") continue;
        const kind = String(tt.kind || "").toLowerCase();
        if (kind && kind !== "subtitles" && kind !== "captions") continue;
        if (P.isNonSubtitleUrl(tt.label || "")) continue;
        const lang = (tt.language || "und").toLowerCase();
        const key = `tt:${lang}:${tt.label || i}`;
        const meta = rememberTrack({
          key,
          format: "texttrack",
          languageCode: lang,
          kind: "",
          hasCues: Boolean(tt.cues?.length),
          name: tt.label || lang,
          textTrack: tt,
        });
        if (activateHidden && tt.mode === "disabled") {
          try {
            tt.mode = "hidden";
          } catch {}
        }
        readTextTrackCues(tt, meta);
        if (!observedTextTracks.has(tt)) {
          observedTextTracks.add(tt);
          tt.addEventListener("cuechange", () => {
            if (trackVideo !== v || !language || adapter.findVideo() !== v) return;
            try {
              readTextTrackCues(
                tt,
                tracks.find((t) => t.textTrack === tt)
              );
            } catch {}
          });
        }
      }
    } catch {}
  }

  function discover(activateHidden = false): void {
    reset();
    if (adapter.bridge.usesYouTubeApi) {
      const player = document.querySelector("#movie_player") as
        | (HTMLElement & {
            getPlayerResponse?: () => Record<string, unknown>;
            getOption?: (m: string, o: string) => unknown;
          })
        | null;
      try {
        inspectYt(window.ytInitialPlayerResponse);
      } catch {}
      try {
        inspectYt(player?.getPlayerResponse?.());
      } catch {}
      try {
        rememberYtTracks(player?.getOption?.("captions", "tracklist"));
      } catch {}
    } else {
      discoverHtmlTracks(activateHidden);
    }
  }

  function observeYt(url: URL, data: Record<string, unknown>, generation: number): void {
    reset();
    if (!data || epoch !== generation) return;
    if (url.pathname.includes("/player")) return inspectYt(data);
    const q = url.searchParams;
    if ((q.has("v") && q.get("v") !== videoId) || q.has("tlang")) return;
    discover();
    let t =
      tracks.find((tr) => tr.languageCode === q.get("lang") && tr.kind === (q.get("kind") || "")) ||
      tracks.find(
        (tr) => tr.languageCode?.split("-")[0] === q.get("lang")?.split("-")[0] && tr.kind === (q.get("kind") || "")
      );
    if (!t && q.get("lang")) {
      rememberYtTracks([{ baseUrl: url.href, languageCode: q.get("lang"), kind: q.get("kind") }]);
      t = tracks.at(-1);
    }
    if (t) acceptCues(t, P.parseJson3(data as Parameters<typeof P.parseJson3>[0]));
  }

  function observeSubtitleText(url: URL, text: string, generation: number): void {
    reset();
    if (!text || epoch !== generation || text.length > 4 * 1024 * 1024) return;
    if (P.isNonSubtitleUrl(url.pathname + url.search)) return;
    const trimmed = text.trimStart();

    if (trimmed.startsWith("#EXTM3U")) {
      const isMasterMedia = /#EXT-X-STREAM-INF:|#EXT-X-MEDIA:[^\n]*TYPE=AUDIO/i.test(text);
      const isMediaSegPlaylist = /#EXTINF:/i.test(text) && !/\.vtt(?:$|[?#\s])/im.test(text);
      if (isMasterMedia) {
        mediaHlsUrl = url.href;
      } else if (isMediaSegPlaylist && !mediaHlsUrl) {
        mediaHlsUrl = url.href;
      }
      const masterSubs = P.parseHlsMasterSubtitles(text, url.href);
      if (masterSubs.length) {
        for (const sub of masterSubs) {
          if (P.isNonSubtitleUrl(sub.uri)) continue;
          const lang = sub.languageCode === "und" ? guessLangFromUrl(new URL(sub.uri, url.href)) : sub.languageCode;
          rememberTrack({
            key: `hls-master:${lang}:${sub.uri}`,
            format: "hls-vtt",
            languageCode: lang,
            kind: "",
            isDefault: sub.isDefault || masterSubs.length === 1,
            baseUrl: sub.uri,
            name: sub.name,
          });
        }
        return;
      }
      const vttUris = P.parseHlsSubtitlePlaylist(text, url.href).filter((u) => !P.isNonSubtitleUrl(u));
      if (vttUris.length) {
        const lang = guessLangFromUrl(url);
        rememberTrack({
          key: `hls-sub:${lang}:${url.href}`,
          format: "hls-vtt",
          languageCode: lang,
          kind: "",
          isDefault: true,
          baseUrl: url.href,
          vttUris,
          name: lang === "und" ? "Subtitles" : lang,
        });
      }
      return;
    }

    if (!/^WEBVTT\b/i.test(trimmed) && !/\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}\s*-->/.test(trimmed.slice(0, 1200)))
      return;
    const rows = P.parseVttOrSrt(text);
    if (!rows.length) return;
    const lang = guessLangFromUrl(url);
    const isSegment = /(?:seg|chunk|part|frag|index)[-_]?\d+|\d{3,}\.vtt$/i.test(url.pathname);
    const key = isSegment ? `vtt-hls:${url.origin}:${lang}` : `vtt:${url.origin}${url.pathname}:${lang}`;
    const track = rememberTrack({
      key,
      format: "vtt",
      languageCode: lang,
      kind: "",
      isDefault: true,
      baseUrl: isSegment ? "" : url.href,
      name: lang === "und" ? "Subtitles" : lang,
    });
    if (track) acceptCues(track, rows);
  }

  const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

  async function readObservedText(response: Response): Promise<string> {
    // Chunked responses may have no Content-Length. Bound the cloned branch
    // while reading it, without cancelling the original response.
    const reader = response.clone().body?.getReader();
    if (!reader) return "";
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => {});
        return "";
      }
      text += decoder.decode(value, { stream: true });
    }
  }

  function observeFetch(result: Promise<Response>, url: URL | null, generation: number): void {
    // Never retain the original Request, its body or its init options.
    result
      .then(async (response) => {
        if (!response.ok || generation !== epoch || Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES)
          return;
        if (!url) {
          // Some active players serve subtitles from opaque, extensionless URLs.
          if (!bridgeActive || !/text\/vtt|subrip|mpegurl/i.test(response.headers.get("content-type") || "")) return;
          url = new URL(response.url);
          if (P.isNonSubtitleUrl(url.pathname + url.search)) return;
        }
        const text = await readObservedText(response);
        if (!text) return;
        if (adapter.bridge.usesYouTubeApi) observeYt(url, JSON.parse(text), generation);
        else observeSubtitleText(url, text, generation);
      })
      .catch(() => {});
  }

  function installNetworkHooks(): void {
    if (!adapter.patchNetworkRequests) return;
    originalFetch = window.fetch;
    window.fetch = function (input: RequestInfo | URL, ...args: [RequestInit?]) {
      const result = originalFetch.call(this, input, ...args);
      try {
        const url = adapter.bridge.usesYouTubeApi ? ytEndpoint(input) : subtitleUrlCandidate(input);
        if (url) reset();
        if (url || (bridgeActive && !adapter.bridge.usesYouTubeApi)) observeFetch(result, url, epoch);
      } catch {}
      return result;
    };

    const xhrOpen = XMLHttpRequest.prototype.open;
    const pendingLoads = new WeakMap<XMLHttpRequest, EventListener>();
    XMLHttpRequest.prototype.open = function (method: string, input: string | URL) {
      // Preserve overload selection, omitted credentials, and synchronous XHR.
      const result = Reflect.apply(xhrOpen, this, arguments);
      try {
        const previous = pendingLoads.get(this);
        if (previous) {
          this.removeEventListener("loadend", previous);
          pendingLoads.delete(this);
        }
        const url = adapter.bridge.usesYouTubeApi ? ytEndpoint(input) : subtitleUrlCandidate(input);
        if (!url) return result;
        reset();
        const generation = epoch;
        const done = () => {
          pendingLoads.delete(this);
          try {
            if (generation !== epoch || this.status < 200 || this.status >= 300) return;
            const val = this.response;
            if (
              (typeof val === "string" && val.length > MAX_RESPONSE_BYTES) ||
              (val instanceof ArrayBuffer && val.byteLength > MAX_RESPONSE_BYTES)
            )
              return;
            if (adapter.bridge.usesYouTubeApi && this.responseType === "json") return observeYt(url, val, generation);
            const text =
              typeof val === "string" ? val : val instanceof ArrayBuffer ? new TextDecoder().decode(val) : "";
            if (adapter.bridge.usesYouTubeApi) observeYt(url, JSON.parse(text), generation);
            else if (text) observeSubtitleText(url, text, generation);
          } catch {}
        };
        pendingLoads.set(this, done);
        this.addEventListener("loadend", done, { once: true });
      } catch {}
      return result;
    };
  }

  async function fetchTextSafe(urlHref: string, signal: AbortSignal, timeoutMs = 2500): Promise<string> {
    const url = new URL(urlHref, location.href);
    const sameOrigin = url.origin === location.origin;
    const modes: RequestCredentials[] = sameOrigin ? ["same-origin"] : ["omit", "include"];
    for (const cred of modes) {
      if (signal.aborted) break;
      try {
        const res = await originalFetch.call(window, url, {
          credentials: cred,
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        });
        if (res.ok) return await res.text();
      } catch {}
    }
    return "";
  }

  async function requestCaptions(): Promise<void> {
    let t = preferredTrack();
    if (!t) return;
    if (adapter.bridge.usesYouTubeApi && !captions.get(t.key)?.size) {
      if (pending) return;
      const eligible = tracks.filter(
        (other) =>
          other.languageCode === t!.languageCode &&
          (!attempted.has(other.key) || Date.now() - attempted.get(other.key)! > 5000)
      );
      t = P.selectTrack(eligible, language);
      if (!t) return;
      attempted.set(t.key, Date.now());
    }
    if (t.format === "texttrack" && t.textTrack) {
      if (t.textTrack.mode === "disabled") {
        try {
          t.textTrack.mode = "hidden";
        } catch {}
      }
      readTextTrackCues(t.textTrack, t);
    }
    const cached = captions.get(t.key);
    if (cached?.size) {
      send("captions", { languageCode: t.languageCode, cues: [...cached.values()] });
      return;
    }
    if (!t.baseUrl || pending === t.key) return;
    const generation = epoch;
    const { signal } = probe;
    pending = t.key;
    let loaded = false;
    try {
      const url = new URL(t.baseUrl);
      if (t.format === "json3") {
        url.searchParams.set("fmt", "json3");
        const res = await originalFetch.call(window, url, {
          credentials: "same-origin",
          signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
        });
        const text = res.ok ? await res.text() : "";
        if (text && !signal.aborted && generation === epoch) {
          const data = JSON.parse(text);
          if (Array.isArray(data?.events) && data.events.length) {
            const rows = P.parseJson3(data);
            acceptCues(t, rows);
            loaded = rows.length > 0;
          }
        }
      } else {
        let vttUris = Array.isArray(t.vttUris) && t.vttUris.length ? t.vttUris : null;
        if (!vttUris) {
          const text = await fetchTextSafe(url.href, signal);
          if (text && !signal.aborted && generation === epoch) {
            if (text.trimStart().startsWith("#EXTM3U")) {
              vttUris = P.parseHlsSubtitlePlaylist(text, url.href).filter((u) => !P.isNonSubtitleUrl(u));
            } else {
              const rows = P.parseVttOrSrt(text);
              if (rows.length) {
                acceptCues(t, rows);
                loaded = true;
              }
            }
          }
        }
        if (vttUris?.length && !signal.aborted && generation === epoch) {
          const allRows: P.PipelineCue[] = [];
          for (const segUri of vttUris.slice(0, 60)) {
            if (signal.aborted || generation !== epoch) break;
            try {
              const vttText = await fetchTextSafe(segUri, signal);
              const rows = P.parseVttOrSrt(vttText);
              if (rows.length) allRows.push(...rows);
            } catch {}
          }
          if (allRows.length && !signal.aborted && generation === epoch) {
            acceptCues(t, allRows);
            loaded = true;
          }
        }
      }
    } catch {
    } finally {
      if (!signal.aborted && generation === epoch) pending = null;
    }

    if (
      adapter.bridge.usesYouTubeApi &&
      t.format === "json3" &&
      !loaded &&
      !signal.aborted &&
      generation === epoch &&
      language &&
      !captions.get(preferredTrack()?.key || "")?.size
    ) {
      send("captionMiss", { languageCode: t.languageCode, kind: t.kind });
      try {
        const player = document.querySelector("#movie_player") as
          | (HTMLElement & {
              loadModule?: (m: string) => void;
              setOption?: (m: string, o: string, v: unknown) => void;
              getOption?: (m: string, o: string) => { languageCode?: string } | undefined;
            })
          | null;
        if (!activatedTrack && player?.setOption && !player.getOption?.("captions", "track")?.languageCode) {
          player.loadModule?.("captions");
          player.setOption("captions", "track", { languageCode: t.languageCode, vss_id: t.key, kind: t.kind });
          activatedTrack = t;
        }
      } catch {}
    }
  }

  // --- MSE Audio Buffer Observation ---
  const sources = new WeakMap<SourceBuffer, BufferState>();
  const sbToPair = new WeakMap<SourceBuffer, MediaPair>();
  const bySource = new WeakMap<MediaSource, MediaPair>();
  const byUrl = new Map<string, WeakRef<MediaPair>>();
  const mimes = new WeakMap<SourceBuffer, string>();
  let lastWarning = -Infinity;
  function warn(reason: string) {
    if (performance.now() - lastWarning < 3000) return;
    lastWarning = performance.now();
    console.warn("[PreCue MSE]", reason);
  }
  const activePairs = new Set<WeakRef<MediaPair>>();

  function detachBuffer(sb: SourceBuffer): void {
    const prev = sources.get(sb);
    if (!prev) return;
    if (prev === prev.pair.audio) prev.pair.audio = null;
    if (prev === prev.pair.muxed) prev.pair.muxed = null;
    prev.segments = [];
    prev.size = 0;
    sources.delete(sb);
  }

  function trackPair(pair: MediaPair): void {
    for (const ref of activePairs) {
      const p = ref.deref();
      if (!p) activePairs.delete(ref);
      else if (p === pair) return;
    }
    activePairs.add(new WeakRef(pair));
  }

  function singleActiveGenericPair(v: HTMLMediaElement | null, url: string): MediaPair | null {
    if (!adapter.bridge.allowSingleActiveFallback || !v) return null;
    // Never fall back to another player's MSE when the selected video has a non-blob HTTP/HTTPS URL
    // or a known blob URL that mapped to its own MediaSource (even if not yet populated).
    if (url && !url.startsWith("blob:")) return null;
    if (url && byUrl.has(url)) return null;
    // If multiple videos with sources exist on the page, refuse ambiguous fallback.
    const sourcedVideos = findAllMedia().filter((el) =>
      Boolean(el.currentSrc || el.src || el.srcObject || el.querySelector("source[src]"))
    );
    if (sourcedVideos.length > 1) return null;
    let found: MediaPair | null = null;
    for (const ref of activePairs) {
      const p = ref.deref();
      if (!p) {
        activePairs.delete(ref);
        continue;
      }
      if (p.audio?.segments.length || p.muxed?.segments.length || p.audio?.init || p.muxed?.init) {
        if (found && found !== p) return null;
        found = p;
      }
    }
    return found;
  }

  function classifyMime(mime: string): { webm: boolean; muxed: boolean; raw: boolean; mpegts?: boolean } | null {
    const m = String(mime || "");
    if (/^audio\/(aac|mpeg|mp3|ogg)/i.test(m)) return { webm: false, muxed: false, raw: true };
    if (/^audio\//i.test(m)) return { webm: /webm/i.test(m), muxed: false, raw: false };
    if (adapter.bridge.allowMuxedMp4Webm) {
      if (/^video\/mp2t/i.test(m)) {
        return { webm: false, muxed: true, raw: true, mpegts: true };
      }
      if (/^video\/mp4/i.test(m) && (!/codecs=/i.test(m) || /(mp4a|aac|opus)/i.test(m))) {
        return { webm: false, muxed: true, raw: false };
      }
      if (/^video\/webm/i.test(m) && (!/codecs=/i.test(m) || /(opus|vorbis)/i.test(m))) {
        return { webm: true, muxed: true, raw: false };
      }
    }
    return null;
  }

  function installObjectUrlHook(): void {
    if (!adapter.scopedMediaSource || !window.MediaSource) return;
    const create = URL.createObjectURL;
    URL.createObjectURL = function (object: Blob | MediaSource) {
      const url = create.call(this, object);
      if (object instanceof MediaSource) {
        const pair = bySource.get(object) || {};
        bySource.set(object, pair);
        trackPair(pair);
        byUrl.set(url, new WeakRef(pair));
        if (byUrl.size > 128) byUrl.delete(byUrl.keys().next().value!);
      }
      return url;
    };
  }

  function fresh(
    sb: SourceBuffer,
    webm: boolean,
    muxed = false,
    pair: MediaPair = sources.get(sb)?.pair || buffers,
    raw = false,
    mpegts = false
  ): BufferState {
    const s: BufferState = {
      sb,
      webm,
      muxed,
      raw,
      mpegts,
      pair,
      epoch,
      segments: [],
      size: 0,
      tail: new Uint8Array(),
      ...(raw ? { init: new Uint8Array(0) } : {}),
    };
    sources.set(sb, s);
    trackPair(pair);
    return s;
  }

  function ranges(sb: SourceBuffer): [number, number][] {
    const r = sb.buffered;
    return Array.from({ length: r.length }, (_, i) => [r.start(i), r.end(i)]);
  }

  function videoBlobUrl(v: HTMLMediaElement | null): string {
    if (!v) return "";
    if (v.currentSrc) return v.currentSrc;
    if (v.src) return v.src;
    return v.querySelector<HTMLSourceElement>("source[src^='blob:']")?.src || "";
  }

  function currentAudioBuffer(v: HTMLMediaElement | null): BufferState | null {
    const url = videoBlobUrl(v);
    const attached =
      adapter.scopedMediaSource &&
      window.MediaSource &&
      ((v?.srcObject instanceof MediaSource ? bySource.get(v.srcObject) : undefined) || byUrl.get(url)?.deref());
    const pair = attached || (!adapter.scopedMediaSource ? buffers : singleActiveGenericPair(v, url));
    if (!pair) return null;
    if (adapter.bridge.preserveInitAcrossEpoch && pair.audio && pair.audio.epoch !== epoch) return null;
    if (pair.audio && (pair.audio.segments.length || pair.audio.init)) return pair.audio;
    if (pair.muxed?.segments.length) return pair.muxed;
    return pair.audio || pair.muxed || null;
  }

  function effectiveCap(muxed: boolean): number {
    if (bridgeActive) return muxed ? MUXED_CAP : CAP;
    return muxed ? IDLE_MUXED_CAP : IDLE_CAP;
  }

  function trimBufferToIdle(s: BufferState | null | undefined): void {
    if (!s) return;
    const cap = effectiveCap(s.muxed);
    if (s.tail.length > cap / 2) s.tail = new Uint8Array();
    if (s.init && s.init.length > cap / 4) s.init = undefined;
    while (s.segments.length && s.size + (s.init?.length || 0) + s.tail.length > cap) {
      s.size -= s.segments.shift()!.data.length;
    }
  }

  // Count copies still waiting for updateend as well as retained fragments,
  // including sources whose first complete init has not arrived yet.
  const observedBuffers = new Set<WeakRef<SourceBuffer>>();
  function trimPage(reserve = 0): boolean {
    const all = new Set<BufferState>();
    let total = reserve;
    for (const ref of observedBuffers) {
      const sb = ref.deref();
      if (!sb) {
        observedBuffers.delete(ref);
        continue;
      }
      total += pendingAppends.get(sb)?.data.length || 0;
      const s = sources.get(sb);
      if (s) all.add(s);
    }
    if (total > effectiveCap(true)) return false;
    for (const s of all) total += s.size + s.tail.length + (s.init?.length || 0);
    while (total > effectiveCap(true)) {
      const oldest = [...all].filter((s) => s.segments.length).sort((a, b) => a.segments[0].id - b.segments[0].id)[0];
      if (!oldest) {
        const stale = all.values().next().value;
        if (!stale) break;
        total -= stale.tail.length + (stale.init?.length || 0);
        stale.init = undefined;
        stale.tail = new Uint8Array();
        all.delete(stale);
        continue;
      }
      const size = oldest.segments.shift()!.data.length;
      oldest.size -= size;
      total -= size;
    }
    return total <= effectiveCap(true);
  }
  function onAppend(s: BufferState, data: Uint8Array, before: [number, number][], offset: number): void {
    const pair = s.pair;
    if ((adapter.bridge.enforceEpochOnAppend && s.epoch !== epoch) || sources.get(s.sb) !== s) return;
    if (s.muxed && pair.audio !== s && (pair.audio?.segments.length || pair.audio?.init)) return;
    const cap = effectiveCap(s.muxed);

    if (s.raw) {
      let payload = data;
      if (s.mpegts) {
        const demuxed = demuxMpegTsAudio(data, -1, (s.ts ??= {}));
        if (!demuxed || !demuxed.length) {
          if ((s.ts.pid ?? -1) < 0 && data.length >= 188 * 4) warn("TS audio PID unavailable");
          return;
        }
        payload = demuxed;
      }
      if (pair.audio !== s) {
        if (pair.audio) {
          pair.audio.segments = [];
          pair.audio.size = 0;
        }
        pair.audio = s;
        if (pair.muxed) {
          pair.muxed.segments = [];
          pair.muxed.size = 0;
        }
      }
      const after = ranges(s.sb);
      const delta = P.bufferedDelta(before, after);
      const startSec = delta ?? s.segments.at(-1)?.endSec ?? after[0]?.[0] ?? null;
      if (startSec == null || !Number.isFinite(startSec)) return;
      const endSec = after.find(([a, b]) => a <= startSec + 0.25 && startSec < b)?.[1] ?? startSec + 10;
      const last = s.segments.at(-1);
      if (last && startSec > last.startSec) last.endSec = Math.min(last.endSec, startSec);
      s.segments.push({ id: ++serial, startSec, endSec, mime: mimes.get(s.sb), data: payload });
      s.size += payload.length;
      while (s.segments.length && s.size > cap) {
        s.size -= s.segments.shift()!.data.length;
      }
      return;
    }

    const mp4Head = !s.webm && data.length >= 8 ? String.fromCharCode(...data.subarray(4, 8)) : "";
    const resetInit = s.webm
      ? data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3
      : mp4Head === "ftyp";
    const freshWebmCluster =
      s.webm &&
      data.length >= 8 &&
      data[0] === 0x1f &&
      data[1] === 0x43 &&
      data[2] === 0xb6 &&
      data[3] === 0x75 &&
      P.webmTimestamp(data, s.scale || 1000000) != null;
    const freshMp4Fragment = !s.webm && (mp4Head === "moof" || mp4Head === "styp" || mp4Head === "sidx");
    let continuation: number | undefined;
    if (s.tail.length && !resetInit && !freshWebmCluster && !freshMp4Fragment) {
      if (s.provisional && s.segments.at(-1)?.id === s.provisional) {
        const old = s.segments.pop()!;
        s.size -= old.data.length;
        continuation = old.startSec;
      }
      const joined = new Uint8Array(s.tail.length + data.length);
      joined.set(s.tail);
      joined.set(data, s.tail.length);
      data = joined;
    }
    const { init, spans, tail } = P.splitMedia(data, s.webm);
    if (init) {
      if (!s.webm) {
        const info = P.mp4AudioTrackInfo(init);
        if (s.muxed && !info.hasAudio) {
          warn("no audio track");
          detachBuffer(s.sb);
          return;
        }
        s = fresh(s.sb, s.webm, s.muxed, pair, false);
        s.scale = info.timescale;
        s.trackId = info.trackId;
      } else {
        s = fresh(s.sb, s.webm, s.muxed, pair, false);
        s.scale = P.webmScale(init);
        s.trackId = null;
      }
      if (s.muxed) {
        if (pair.muxed && pair.muxed !== s) {
          pair.muxed.segments = [];
          pair.muxed.size = 0;
        }
        pair.muxed = s;
      } else {
        if (pair.audio && pair.audio !== s) {
          pair.audio.segments = [];
          pair.audio.size = 0;
        }
        pair.audio = s;
        if (pair.muxed) {
          pair.muxed.segments = [];
          pair.muxed.size = 0;
        }
      }
      if (init.length > cap / 4) {
        warn("init exceeds capture budget");
        return;
      }
      s.init = init.slice();
    }
    s.tail = tail.length && tail.length < cap ? tail.slice() : new Uint8Array();
    s.provisional = undefined;
    const target = s.muxed ? pair.muxed : pair.audio;
    if (!s.init || s !== target) return;
    const after = ranges(s.sb);
    const delta = P.bufferedDelta(before, after);
    let cursor = continuation ?? delta;
    let correction: number | undefined;
    for (const [i, span] of spans.entries()) {
      const parsed = s.webm ? P.webmTimestamp(span, s.scale || 1000000) : P.mp4Timestamp(span, s.scale || 0, s.trackId);
      const layout = s.webm ? null : P.fragmentLayout(span, s.trackId);
      if (s.muxed && s.trackId != null && !layout?.matched) {
        warn("fragment has no matching audio track");
        continue;
      }
      const nominal = parsed == null ? null : parsed + offset;
      if (!s.webm && cursor != null && nominal != null && correction == null) {
        correction = s.sb.mode === "sequence" || Math.abs(cursor - nominal) > 0.75 ? cursor - nominal : 0;
      }
      const startSec: number | null =
        nominal == null || (!s.webm && s.sb.mode === "sequence" && cursor != null)
          ? cursor
          : nominal + (correction || 0);
      if (startSec == null || !Number.isFinite(startSec)) continue;
      const bufferedEnd = after.find(([a, b]) => a <= startSec + 0.25 && startSec < b)?.[1] ?? startSec + 10;
      const duration =
        layout?.duration && s.scale ? layout.duration / s.scale : (bufferedEnd - startSec) / (spans.length - i);
      const endSec: number = startSec + duration;
      cursor = endSec;
      const last = s.segments.at(-1);
      if (last && startSec > last.startSec) last.endSec = Math.min(last.endSec, startSec);
      s.segments.push({
        id: ++serial,
        startSec,
        endSec,
        mime: mimes.get(s.sb),
        data: span.byteLength === span.buffer.byteLength ? span : span.slice(),
      });
      s.size += span.length;
      if (tail.length && tail.byteOffset === span.byteOffset) s.provisional = serial;
    }
    while (s.segments.length && s.size + s.init.length + s.tail.length > cap) {
      s.size -= s.segments.shift()!.data.length;
    }
  }

  const pendingAppends = new WeakMap<
    SourceBuffer,
    { data: Uint8Array; before: [number, number][]; offset: number; marker: object | undefined }
  >();
  const updateEndBound = new WeakSet<SourceBuffer>();

  function bindUpdateEnd(sb: SourceBuffer): void {
    if (updateEndBound.has(sb)) return;
    updateEndBound.add(sb);
    observedBuffers.add(new WeakRef(sb));
    sb.addEventListener("error", () => {
      pendingAppends.delete(sb);
      warn("append failed");
    });
    sb.addEventListener("abort", () => pendingAppends.delete(sb));
    // Registered inside addSourceBuffer BEFORE the page gets `sb`, so our handler always runs
    // before the player's own `updateend` listener chains the next appendBuffer / abort / remove.
    sb.addEventListener(
      "updateend",
      () => {
        const pending = pendingAppends.get(sb);
        if (!pending) return;
        pendingAppends.delete(sb);
        try {
          const cur = sources.get(sb);
          if (cur && pending.marker === cur.marker) {
            onAppend(cur, pending.data, pending.before, pending.offset);
            trimPage();
          }
        } catch {
          warn("fragment parse failed");
        }
      },
      { capture: true }
    );
  }

  function installBufferHooks(): void {
    if (!window.MediaSource || !window.SourceBuffer) return;
    const add = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = function (mime: string) {
      const sb = add.call(this, mime);
      try {
        bindUpdateEnd(sb);
        mimes.set(sb, mime);
        const pair = adapter.scopedMediaSource ? bySource.get(this) || {} : buffers;
        if (adapter.scopedMediaSource) bySource.set(this, pair);
        sbToPair.set(sb, pair);
        const kind = classifyMime(mime);
        if (kind) fresh(sb, kind.webm, kind.muxed, pair, kind.raw, Boolean(kind.mpegts));
      } catch {}
      return sb;
    };
    const drop = MediaSource.prototype.removeSourceBuffer;
    MediaSource.prototype.removeSourceBuffer = function (sb: SourceBuffer) {
      const result = drop.call(this, sb);
      pendingAppends.delete(sb);
      detachBuffer(sb);
      sbToPair.delete(sb);
      return result;
    };
    const proto = SourceBuffer.prototype;
    const changeType = proto.changeType;
    if (typeof changeType === "function") {
      proto.changeType = function (mime: string) {
        const result = changeType.call(this, mime);
        try {
          bindUpdateEnd(this);
          mimes.set(this, mime);
          pendingAppends.delete(this);
          const pair = sbToPair.get(this) || sources.get(this)?.pair;
          detachBuffer(this);
          const kind = classifyMime(mime);
          if (kind && pair) fresh(this, kind.webm, kind.muxed, pair, kind.raw, Boolean(kind.mpegts));
        } catch {}
        return result;
      };
    }
    const append = proto.appendBuffer;
    const abort = proto.abort;
    const remove = proto.remove;
    proto.appendBuffer = function (data: BufferSource) {
      let s = sources.get(this);
      if (!s) return append.call(this, data);
      let copy: Uint8Array | null = null;
      let before: [number, number][] = [];
      let offset = 0;
      try {
        reset();
        if (adapter.bridge.enforceEpochOnAppend && s.epoch !== epoch) {
          const old = s;
          s = fresh(this, old.webm, old.muxed, old.pair, Boolean(old.raw), Boolean(old.mpegts));
          if (adapter.bridge.preserveInitAcrossEpoch && old.init) {
            s.init = old.init;
            s.scale = old.scale;
            s.trackId = old.trackId;
            s.pair.audio = s;
          }
        }
        const pair = s.pair;
        const cap = effectiveCap(s.muxed);
        if (data.byteLength > cap) warn("append exceeds capture budget");
        if (data.byteLength <= cap && !(s.muxed && pair.audio !== s && pair.audio?.segments.length)) {
          const view = ArrayBuffer.isView(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : new Uint8Array(data);
          if (trimPage(view.length)) copy = view.slice();
          else warn("page capture budget exceeded");
          before = ranges(this);
          offset = this.timestampOffset || 0;
        }
      } catch {
        copy = null;
      }
      if (copy) {
        bindUpdateEnd(this);
        pendingAppends.set(this, { data: copy, before, offset, marker: s.marker });
      }
      try {
        return append.call(this, data);
      } catch (err) {
        if (copy) pendingAppends.delete(this);
        warn("append rejected");
        throw err;
      }
    };
    proto.abort = function () {
      const result = abort.call(this);
      pendingAppends.delete(this);
      const s = sources.get(this);
      if (s) {
        s.ts = undefined;
        s.marker = {};
        s.tail = new Uint8Array();
      }
      return result;
    };
    proto.remove = function (start: number, end: number) {
      const result = remove.call(this, start, end);
      const s = sources.get(this);
      if (s) {
        s.segments = s.segments.filter((c) => {
          if (c.endSec <= start || c.startSec >= end) return true;
          s.size -= c.data.length;
          return false;
        });
      }
      return result;
    };
  }

  let installed = false;
  const idleListeners = new AbortController();
  function installHooks(): void {
    if (installed) return;
    installed = true;
    installMse();
    idleListeners.abort();
    // A page can freeze its globals. A failed optional hook must not disable
    // native text tracks or interrupt the player's own calls.
    try {
      installNetworkHooks();
    } catch {}
  }
  // Idle pages keep native URL/SourceBuffer methods. Install capture synchronously
  // when the first MediaSource is constructed, before createObjectURL/addSourceBuffer.
  let mseInstalled = false;
  function installMse() {
    if (mseInstalled) return;
    mseInstalled = true;
    try {
      installObjectUrlHook();
    } catch {}
    try {
      installBufferHooks();
    } catch {}
  }
  if (adapter.bridge.earlyHook(location.hostname)) installMse();
  else if (window.MediaSource) {
    try {
      window.MediaSource = new Proxy(window.MediaSource, {
        construct(target, args, ctor) {
          installMse();
          return Reflect.construct(target, args, ctor);
        },
      });
    } catch {}
  }

  if (adapter.bridge.earlyHook(location.hostname)) {
    installHooks();
  } else {
    const consider = (m: EventTarget | null) => {
      if (!(m instanceof HTMLMediaElement) || isSmallSubframe()) return;
      const streaming = (m.currentSrc || m.src).startsWith("blob:") || m.srcObject;
      if (!streaming && (!m.readyState || (m.paused && !m.controls))) return;
      if (m instanceof HTMLVideoElement) {
        if (!m.controls && (m.loop || (m.muted && !streaming))) return;
        const r = m.getBoundingClientRect();
        if (r.width < 220 || r.height < 130) return;
      } else if (!streaming && !m.controls && (m.loop || m.duration < 10)) return;
      installHooks();
    };
    for (const name of ["loadstart", "loadedmetadata", "playing"]) {
      document.addEventListener(name, (e) => consider(e.target), { capture: true, signal: idleListeners.signal });
    }
    // Late programmatic injection into an already playing page.
    if (document.readyState !== "loading") consider(document.querySelector("video, audio"));
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window || e.origin !== location.origin) return;
    const msg = e.data;
    if (msg?.channel !== CHANNEL || !isBridgeToMainMessage(msg)) return;
    if (msg.type === "stop" || msg.type === "finishProbe") {
      if (!bridgeActive) return;
      if (msg.type === "stop") {
        bridgeActive = false;
        trimBufferToIdle(buffers.audio);
        trimBufferToIdle(buffers.muxed);
        // A session can switch players. Release excess buffers on all of them.
        for (const ref of activePairs) {
          const pair = ref.deref();
          if (!pair) activePairs.delete(ref);
          else {
            trimBufferToIdle(pair.audio);
            trimBufferToIdle(pair.muxed);
          }
        }
      }
      if (msg.type === "stop" || msg.source === "mse") {
        cancelProbe();
        language = "";
        selectedTrackKey = null;
      }
      if (activatedTrack) {
        try {
          const player = document.querySelector("#movie_player") as
            | (HTMLElement & {
                getOption?: (m: string, o: string) => { vss_id?: string } | undefined;
                setOption?: (m: string, o: string, v: unknown) => void;
              })
            | null;
          const active = player?.getOption?.("captions", "track");
          if (active?.vss_id === activatedTrack.key) player?.setOption?.("captions", "track", {});
        } catch {}
        activatedTrack = null;
      }
      return;
    }
    if (msg.type === "peekMeta") {
      discover(false);
      const metaTracks: { languageCode?: string; kind?: string }[] = tracks.map(({ languageCode, kind }) => ({
        languageCode,
        kind,
      }));
      if (adapter.bridge.usesYouTubeApi) {
        const seen = new Set(metaTracks.map((t) => `${String(t.languageCode || "").toLowerCase()}|${t.kind || ""}`));
        const pushMeta = (code: unknown, kind: unknown) => {
          const lc = typeof code === "string" ? code.trim() : "";
          const kd = typeof kind === "string" ? kind : "";
          if (!lc) return;
          const key = `${lc.toLowerCase()}|${kd}`;
          if (seen.has(key)) return;
          seen.add(key);
          metaTracks.push({ languageCode: lc, kind: kd });
        };
        try {
          const player = document.querySelector("#movie_player") as
            | (HTMLElement & {
                getVideoData?: () => { video_id?: string } | undefined;
                getOption?: (m: string, o: string) => unknown;
              })
            | null;
          const pv = player?.getVideoData?.()?.video_id;
          if (!pv || pv === videoId) {
            const list = player?.getOption?.("captions", "tracklist");
            if (Array.isArray(list)) {
              for (const item of list as Record<string, unknown>[]) {
                pushMeta(item?.languageCode, item?.kind);
              }
            }
            const active = player?.getOption?.("captions", "track") as
              | { languageCode?: string; kind?: string; translationLanguage?: { languageCode?: string } }
              | undefined;
            if (active && typeof active === "object") {
              pushMeta(active.languageCode, active.kind);
              pushMeta(active.translationLanguage?.languageCode, "translation");
            }
          }
        } catch {}
      }
      send("meta", { tracks: metaTracks });
      return;
    }
    if (!["probe", "pull"].includes(msg.type)) return;
    installHooks();
    bridgeActive = true;
    discover(msg.type === "probe" && msg.source !== "mse");
    const v = adapter.findVideo();
    const s = v && Number.isFinite(v.currentTime) ? currentAudioBuffer(v) : null;
    const now = s && v ? v.currentTime : 0;
    let ahead = 0;
    try {
      if (s) {
        ahead = Math.max(0, (ranges(s.sb).find(([a, b]) => a <= now + 1.5 && b > now)?.[1] ?? now) - now);
      }
    } catch {}
    const until = now + Math.min(90, (msg.type === "pull" && msg.horizon) || 45, ahead);
    const available = s?.segments.filter((c) => c.endSec > now && c.startSec < until) || [];
    if (msg.type === "probe") {
      language = msg.source === "mse" ? "" : msg.language || "auto";
      const directSrc =
        v && adapter.bridge.allowDirectAndHlsProbe
          ? [v.currentSrc, v.src, v.querySelector<HTMLSourceElement>("source[src]")?.src].find(
              (u) => typeof u === "string" && /^https?:\/\//i.test(u)
            ) || ""
          : "";
      const sourcedVideoCount = adapter.bridge.allowDirectAndHlsProbe
        ? findAllMedia().filter((el) =>
            Boolean(el.currentSrc || el.src || el.srcObject || el.querySelector("source[src]"))
          ).length
        : 0;
      send("status", {
        tracks: tracks.map(({ key, languageCode, kind, name }) => ({ key, languageCode, kind, name })),
        live,
        bufferedAheadSec: ahead,
        mse: Boolean(s),
        ...(directSrc ? { directMediaUrl: directSrc } : {}),
        ...(mediaHlsUrl && adapter.bridge.allowDirectAndHlsProbe && sourcedVideoCount <= 1
          ? { hlsUrl: mediaHlsUrl }
          : {}),
      });
      if (msg.source !== "mse") requestCaptions().catch(() => {});
    } else {
      const seen = new Set<number>(msg.seen || []);
      const segments: BridgeMediaSegmentPayload[] = [];
      let size = s?.init?.length || 0;
      for (const seg of available.sort((a, b) => a.startSec - b.startSec)) {
        if (seen.has(seg.id)) continue;
        if (size + seg.data.length > 16 * 1024 * 1024) {
          warn("RPC byte limit");
          break;
        }
        segments.push(seg);
        size += seg.data.length;
      }
      send("media", {
        epoch: msg.epoch,
        sourceEpoch: msg.sourceEpoch,
        live,
        bufferedAheadSec: ahead,
        init: segments.length && s ? s.init : null,
        segments,
      });
    }
  });

  // Generic navigation is checked at probe/append time, never on scroll.
  if (!adapter.bridge.hookHistoryNavigation) return;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const wrapHistory = <T extends (...args: any[]) => any>(fn: T): T =>
    function (this: History, ...args: Parameters<T>) {
      const out = fn.apply(this, args);
      try {
        reset();
      } catch {}
      return out;
    } as T;
  try {
    history.pushState = wrapHistory(history.pushState);
    history.replaceState = wrapHistory(history.replaceState);
  } catch {}
  window.addEventListener("popstate", () => {
    try {
      reset();
    } catch {}
  });
  window.addEventListener("hashchange", () => {
    try {
      reset();
    } catch {}
  });
  document.addEventListener("yt-navigate-finish", () => discover(false));
})();
