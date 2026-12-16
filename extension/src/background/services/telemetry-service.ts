import { LatencyTelemetry, type TelemetryRecord, type TelemetrySummary } from "../../shared/lookahead-core.ts";
import { broadcastRuntime } from "../../shared/protocol.ts";
import type { LatencySummary } from "../../shared/types.ts";
import { sendTabSafe } from "../utils.ts";

export class TelemetryService {
  private queue: Promise<unknown> = Promise.resolve();

  record(
    event: Record<string, unknown> | null,
    target?: { ownerId: number; tabId: number | null; frameId: number; documentId?: string | null; pipelineKey?: string }
  ): Promise<TelemetrySummary | undefined> {
    const next = this.queue.catch(() => {}).then(async () => {
      const saved = await chrome.storage.local.get("latencyTelemetry");
      const log = new LatencyTelemetry(event ? (saved.latencyTelemetry as TelemetryRecord[]) : []);
      if (event) {
        const added = event.timeline
          ? log.addBatch(event as { source: string; latencyMs: number; items: { id: number | string; transMs: number; asrMs: number }[] })
          : log.add(event);
        if (!added) return undefined;
      }
      await chrome.storage.local.set({ latencyTelemetry: log.records });
      const stats = log.summary(target?.pipelineKey ? { pipelineKey: target.pipelineKey } : {});
      if (target) {
        sendTabSafe(
          target.tabId,
          { type: "SUBTITLE_EVENT", event: { type: "latency_stats", stats: stats as unknown as LatencySummary } },
          target.frameId, target.documentId
        );
        broadcastRuntime({
          tabId: target.ownerId,
          type: "LATENCY_STATS",
          stats: stats as unknown as LatencySummary,
        });
      }
      return stats;
    });
    this.queue = next;
    return next;
  }

  async getSummary(pipelineKey?: string): Promise<TelemetrySummary> {
    try {
      const { latencyTelemetry } = await chrome.storage.local.get("latencyTelemetry");
      return new LatencyTelemetry(latencyTelemetry as TelemetryRecord[]).summary(
        pipelineKey ? { pipelineKey } : {}
      );
    } catch {
      return new LatencyTelemetry([]).summary();
    }
  }
}
