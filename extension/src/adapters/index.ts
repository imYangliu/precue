import { GenericAdapter } from "./generic.ts";
import type { SiteAdapter } from "./types.ts";
import { XAdapter } from "./x.ts";
import { YouTubeAdapter } from "./youtube.ts";

export { findAllMedia, findAllVideos, normalizeCacheVideoId } from "./dom.ts";
export { GenericAdapter, isPodcastAudio } from "./generic.ts";
export type { SiteAdapter, SiteBridgePolicy, SiteId, SiteOverlayPolicy, SiteOverlaySurface, SiteTimelinePolicy } from "./types.ts";
export { XAdapter, XOverlaySurface } from "./x.ts";
export { YouTubeAdapter } from "./youtube.ts";

export function resolveSiteAdapter(hostname: string = typeof location !== "undefined" ? location.hostname : ""): SiteAdapter {
  if (/(^|\.)youtube\.com$/i.test(hostname)) return new YouTubeAdapter();
  if (/(^|\.)(x|twitter)\.com$/i.test(hostname)) return new XAdapter();
  return new GenericAdapter();
}
