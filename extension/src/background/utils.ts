import { sendTab, type TabMessage } from "../shared/protocol.ts";

export function redact(text: string): string {
  return text
    .replace(/sk-[\w-]{5,}/gi, "sk-***")
    .replace(/\b(Bearer|Basic)\s+[\w.+/=-]+/gi, "$1 ***")
    .replace(/((?:api[_-]?key|access[_-]?token|secret|password|authorization)["']?\s*[:=]\s*["']?)[^\s"'&,}]+/gi, "$1***");
}

export function sanitizeLogText(text: unknown): string {
  return redact(String(text || "")).slice(0, 320);
}

export function safeError(err: unknown, fallback = "操作失败"): string {
  const status = String(err instanceof Error ? err.message : err).match(/\bHTTP [1-5]\d\d\b/)?.[0];
  return status ? fallback + " (" + status + ")" : fallback;
}

export function isInternalSender(sender: chrome.runtime.MessageSender): boolean {
  return Boolean(sender.url?.startsWith(chrome.runtime.getURL("")));
}

export function isOffscreenSender(sender: chrome.runtime.MessageSender): boolean {
  return sender.url === chrome.runtime.getURL("offscreen.html");
}

export function sendTabSafe(tabId: number | null | undefined, message: TabMessage, frameId = 0, documentId?: string | null): void {
  if (!tabId) return;
  sendTab(tabId, message, frameId, documentId).catch(() => {});
}

export async function openExtensionTab(htmlFile: string): Promise<{ ok: true }> {
  const url = chrome.runtime.getURL(htmlFile);
  const existing = await chrome.tabs.query({ url }).catch(() => []);
  if (existing.length > 0 && existing[0].id) {
    await chrome.tabs.update(existing[0].id, { active: true });
    if (existing[0].windowId) {
      await chrome.windows?.update?.(existing[0].windowId, { focused: true }).catch(() => {});
    }
    return { ok: true };
  }
  await chrome.tabs.create({ url });
  return { ok: true };
}

// The browser supplies the identity, never the page. Pin the subsequent handshake
// and every session message to this document, including subframe captures.
export async function captureDocument(tabId: number, frameId: number): Promise<string | null> {
  if (!chrome.scripting?.executeScript) return null;
  const results = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    func: () => true,
  });
  const target = results.find((r) => r.frameId === frameId);
  if (!target) throw new Error("捕获页面已离开");
  return target.documentId || null;
}

export async function ensureOverlayInjected(tabId: number, frameId = 0, documentId?: string | null): Promise<boolean> {
  try {
    const resp = await sendTab<{ ok?: boolean }>(tabId, { type: "PING_OVERLAY" }, frameId, documentId);
    if (resp?.ok) return true;
  } catch {
    // Not injected yet
  }
  try {
    const target = documentId ? { tabId, documentIds: [documentId] } : frameId > 0 ? { tabId, frameIds: [frameId] } : { tabId };
    await chrome.scripting.insertCSS({ target, files: ["overlay.css"] });
    await chrome.scripting
      .executeScript({ target, world: "MAIN", files: ["yt-bridge.js"] })
      .catch(() => {});
    await chrome.scripting.executeScript({ target, files: ["content.js"] });
    return true;
  } catch (err) {
    console.warn("Unable to inject overlay into tab", tabId, frameId, err);
    return false;
  }
}

export async function discoverVideoFrames(tabId: number, capture = false): Promise<number[]> {
  if (!chrome.scripting?.executeScript) return [0];
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        const scan = (root: Document | ShadowRoot | null, d = 0): boolean => {
          if (!root || d > 5) return false;
          if (root.querySelector("video, audio")) return true;
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const shadow = (node as Element).shadowRoot;
            if (shadow && scan(shadow, d + 1)) return true;
          }
          return false;
        };
        return scan(document);
      },
    });
    const frames = (results || []).filter((r) => r?.result && r.frameId > 0).map((r) => r.frameId);
    if (capture && frames.length && !results.some((r) => r.frameId === 0 && r.result)) return frames;
    return [0, ...frames];
  } catch {
    return [0];
  }
}
