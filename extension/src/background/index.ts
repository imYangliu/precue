/**
 * MV3 Service Worker thin bootstrap.
 * Delegates all routing, session ownership, and webpage grants to BackgroundCoordinator.
 */
import { createBackgroundCoordinator } from "./coordinator.ts";

declare const __DEV_RELOAD__: boolean;

chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });

const coordinator = createBackgroundCoordinator();

chrome.runtime.onMessage.addListener((message, sender, respond) =>
  coordinator.handleMessage(message as Record<string, unknown> | undefined, sender, respond)
);

chrome.tabs.onRemoved.addListener((id) => coordinator.handleTabRemoved(id));
chrome.tabs.onUpdated.addListener((id, change) => coordinator.handleTabUpdated(id, change));

// --- Dev-only hot reload (dead-code-eliminated in production builds) ---
if (typeof __DEV_RELOAD__ !== "undefined" && __DEV_RELOAD__) {
  let lastStamp = "";
  const stampUrl = chrome.runtime.getURL(".dev-reload");
  const checkReload = async () => {
    try {
      const res = await fetch(`${stampUrl}?t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) return;
      const raw = await res.text();
      if (!lastStamp) {
        lastStamp = raw;
        return;
      }
      if (raw !== lastStamp) {
        lastStamp = raw;
        try {
          const parsed = JSON.parse(raw) as { reloadTabs?: boolean };
          if (parsed.reloadTabs) {
            const [active] = (await chrome.tabs.query?.({ active: true, lastFocusedWindow: true })) || [];
            if (active?.id && /^https?:\/\//.test(active.url || "")) {
              chrome.tabs.reload?.(active.id).catch(() => {});
            }
          }
        } catch {}
        chrome.runtime.reload();
      }
    } catch {}
  };
  void checkReload();
  setInterval(() => void checkReload(), 1000);
}
