/**
 * Passive MV3 webRequest observer that records genuine browser-initiated HLS (.m3u8),
 * progressive MP4/M4A (.mp4/.m4a), and podcast MP3 (.mp3 / audio/mpeg) URLs per tab —
 * including requests issued inside Web Workers or behind multi-hop podcast CDNs.
 */
import { isNonSubtitleUrl } from "../../shared/subtitle-pipeline.ts";
import { isAllowedMediaUrl } from "./direct-media-service.ts";

export interface ObservedTabMedia {
  hlsUrl?: string;
  hlsPriority: number;
  mediaUrl?: string;
  mediaPriority: number;
  hlsAt: number;
  mediaAt:number;
}

const MIN_PODCAST_AUDIO_BYTES = 64 * 1024;

function getHeader(headers: chrome.webRequest.HttpHeader[] | undefined, name: string): string {
  if (!Array.isArray(headers)) return "";
  const lower = name.toLowerCase();
  for (const h of headers) {
    if (h.name?.toLowerCase() === lower && typeof h.value === "string") return h.value;
  }
  return "";
}

function totalBytesFromHeaders(headers: chrome.webRequest.HttpHeader[] | undefined): number {
  const cr = getHeader(headers, "content-range");
  const crMatch = cr.match(/\/(\d+)$/);
  if (crMatch) return Number(crMatch[1]) || 0;
  const cl = Number(getHeader(headers, "content-length") || 0);
  return Number.isFinite(cl) && cl > 0 ? cl : 0;
}

function classifyObservedUrl(
  rawUrl: string,
  responseHeaders?: chrome.webRequest.HttpHeader[]
): { kind: "hls" | "media"; priority: number } | null {
  if (!isAllowedMediaUrl(rawUrl)) return null;
  try {
    const u = new URL(rawUrl);
    const lower = (u.pathname + u.search).toLowerCase();
    const contentType = getHeader(responseHeaders, "content-type").split(";")[0].trim().toLowerCase();
    const totalBytes = totalBytesFromHeaders(responseHeaders);

    if (isNonSubtitleUrl(lower)) return null;
    if (/\/(?:subtitles?|captions?|transcripts?|timedtext)\b/i.test(u.pathname)) return null;

    const isHlsContentType =
      contentType === "application/vnd.apple.mpegurl" || contentType === "application/x-mpegurl";
    if (/\.m3u8(?:$|[?#&])/.test(lower) || isHlsContentType) {
      if (/usher\.ttvnw\.net\/vod\//i.test(rawUrl) || /audio[-_]?only/i.test(lower)) {
        return { kind: "hls", priority: 100 };
      }
      if (/master|manifest|playlist|index-dvr/i.test(u.pathname)) {
        return { kind: "hls", priority: 80 };
      }
      return { kind: "hls", priority: 50 };
    }

    if (/preview|thumb|sprite|teaser|trailer|jingle|sfx|notification|ding/i.test(u.pathname)) return null;

    const isAudioMime =
      contentType === "audio/mpeg" ||
      contentType === "audio/mp3" ||
      contentType === "audio/mp4" ||
      contentType === "audio/x-m4a" ||
      contentType === "audio/m4a";
    const isAudioExt = /\.(?:mp3|m4a)(?:$|[?#&/])/.test(lower);

    if (isAudioMime || isAudioExt) {
      // Skip tiny UI notification sounds when total size is known
      if (totalBytes > 0 && totalBytes < MIN_PODCAST_AUDIO_BYTES) return null;
      return { kind: "media", priority: isAudioMime ? 65 : 55 };
    }

    if (/\.mp4(?:$|[?#&])/.test(lower) || contentType === "video/mp4") {
      if (totalBytes > 0 && totalBytes < MIN_PODCAST_AUDIO_BYTES) return null;
      return { kind: "media", priority: 40 };
    }

    // Standalone bare MPEG-TS video files (lower priority than .m3u8 so HLS playlists always win when present)
    if (/\.ts(?:$|[?#&])/.test(lower) || contentType === "video/mp2t") {
      if (totalBytes > 0 && totalBytes < 1024 * 1024) return null;
      return { kind: "media", priority: 30 };
    }
  } catch {}
  return null;
}

const ENTRY_TTL_MS = 10 * 60 * 1000;

export class MediaObserver {
  private byTab = new Map<string, ObservedTabMedia>();

  attach(): void {
    if (typeof chrome === "undefined" || !chrome.webRequest?.onResponseStarted) return;
    chrome.webRequest.onResponseStarted.addListener(
      (details) => {
        if (!Number.isInteger(details.tabId) || details.tabId < 0) return;
        if (details.statusCode < 200 || details.statusCode >= 300) return;
        if (
          (/\.ts(?:$|[?#])/i.test(details.url) || /mp2t/i.test(getHeader(details.responseHeaders, "content-type"))) &&
          (details.type !== "media" || !getHeader(details.responseHeaders, "content-range"))
        )
          return;
        this.observe(
          details.tabId,
          details.url,
          details.responseHeaders,
          details.frameId,
          (details as { documentId?: string }).documentId
        );
      },
      { urls: ["https://*/*"] },
      ["responseHeaders"]
    );
  }

  observe(
    tabId: number,
    url: string,
    responseHeaders?: chrome.webRequest.HttpHeader[],
    frameId = 0,
    documentId = ""
  ): void {
    const cls = classifyObservedUrl(url, responseHeaders);
    if (!cls) return;
    const now = Date.now();
    const key = `${tabId}/${frameId}/${documentId}`;
    const cur = this.byTab.get(key) || { hlsPriority: 0, mediaPriority: 0, hlsAt: 0, mediaAt: 0 };
    if (now - cur.hlsAt > ENTRY_TTL_MS) cur.hlsUrl = undefined;
    if (now - cur.mediaAt > ENTRY_TTL_MS) cur.mediaUrl = undefined;
    if (cls.priority === 30 && (cur.hlsUrl || /(?:segment|chunk|frag|seg[-_]?\d)/i.test(url))) return;
    if (cls.kind === "hls") {
      if (!cur.hlsUrl || cls.priority >= cur.hlsPriority) {
        cur.hlsAt = now;
        if (cur.mediaPriority === 30) cur.mediaUrl = undefined;
        cur.hlsUrl = url;
        cur.hlsPriority = cls.priority;
      }
    } else if (cls.kind === "media") {
      if (!cur.mediaUrl || cls.priority >= cur.mediaPriority) {
        cur.mediaAt = now;
        cur.mediaUrl = url;
        cur.mediaPriority = cls.priority;
      }
    }
    this.byTab.set(key, cur);
    if (this.byTab.size > 512) this.byTab.delete(this.byTab.keys().next().value!);
  }

  getCandidate(tabId: number, frameId = 0, documentId = ""): { mediaUrl?: string; hlsUrl?: string } | null {
    const key = `${tabId}/${frameId}/${documentId}`;
    const entry = this.byTab.get(key);
    if (!entry) return null;
    if (Date.now() - entry.hlsAt > ENTRY_TTL_MS) entry.hlsUrl = undefined;
    if (Date.now() - entry.mediaAt > ENTRY_TTL_MS) entry.mediaUrl = undefined;
    if (!entry.hlsUrl && !entry.mediaUrl) return null;
    return {
      ...(entry.hlsUrl ? { hlsUrl: entry.hlsUrl } : {}),
      ...(entry.mediaUrl ? { mediaUrl: entry.mediaUrl } : {}),
    };
  }

  clearTab(tabId: number): void {
    for (const key of this.byTab.keys()) if (key.startsWith(tabId + "/")) this.byTab.delete(key);
  }
}
