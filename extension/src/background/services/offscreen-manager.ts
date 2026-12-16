/**
 * Reference-counted lifecycle manager for the singleton MV3 Offscreen Document.
 * Serializes creation and final teardown while allowing multiple concurrent tab captures.
 */
export class OffscreenManager {
  private owners = new Set<number>();
  private queue: Promise<void> = Promise.resolve();

  private serialize(op: () => Promise<void>): Promise<void> {
    this.queue = this.queue.catch(() => {}).then(op);
    return this.queue;
  }

  private async ensureDocument(): Promise<void> {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT" as chrome.runtime.ContextType],
      documentUrls: [chrome.runtime.getURL("offscreen.html")],
    });
    if (existing.length > 0) return;

    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["USER_MEDIA" as chrome.offscreen.Reason, "AUDIO_PLAYBACK" as chrome.offscreen.Reason],
      justification: "Capture active tab audio for real-time speech-to-text and preserve playback.",
    });
  }

  markRestoredOwner(tabId: number): void {
    this.owners.add(tabId);
  }

  acquire(tabId: number): Promise<void> {
    return this.serialize(async () => {
      if (!this.owners.size) await this.ensureDocument();
      this.owners.add(tabId);
    });
  }

  release(tabId: number): Promise<void> {
    return this.serialize(async () => {
      if (!this.owners.delete(tabId) || this.owners.size) return;
      await chrome.offscreen?.closeDocument?.().catch(() => {});
    });
  }
}
