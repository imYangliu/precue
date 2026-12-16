import { configClient } from "./config-client.ts";
import { MODEL_DEFAULTS, playbackSettings, subscribeConfigChanges, toRuntimeCloudConfig } from "../shared/config-store.ts";
import {
  alignedStats,
  exportLatency,
  LatencyTelemetry,
  telemetryPipelineKey,
  type TelemetryRecord,
  type TelemetrySummary,
} from "../shared/lookahead-core.ts";
import type { LookaheadAlign, PlaybackSettings } from "../shared/types.ts";

export interface PlaybackUIHandle {
  read: () => PlaybackSettings;
  populate: (config: PlaybackSettings) => void;
  refreshDubbing: () => void;
}

export function initPlaybackUI(): PlaybackUIHandle {
  const enabled = document.getElementById("lookaheadEnabled") as HTMLInputElement;
  const delay = document.getElementById("lookaheadDelaySec") as HTMLInputElement;
  const align = document.getElementById("lookaheadAlign") as HTMLSelectElement;
  const recommend = document.getElementById("recommendDelay") as HTMLButtonElement;
  const download = document.getElementById("exportLatency") as HTMLButtonElement;
  const summary = document.getElementById("latencyReadout") as HTMLElement;
  const delayHint = document.getElementById("delayHint");
  if (delayHint) delayHint.textContent = chrome.i18n.getMessage("delayHint");
  const presets = document.querySelectorAll<HTMLButtonElement>("[data-delay]");
  const source = document.getElementById("subtitleSource") as HTMLSelectElement;
  const horizon = document.getElementById("pretranslateHorizonSec") as HTMLSelectElement;
  const offset = document.getElementById("avOffsetMs") as HTMLInputElement;
  const dubbing = document.getElementById("realtimeDubbingEnabled") as HTMLInputElement;
  const model = document.getElementById("openaiAsrModel") as HTMLSelectElement;
  const mode = document.getElementById("runMode") as HTMLSelectElement;

  function refreshDubbing(): void {
    const selected = model.value === MODEL_DEFAULTS.realtimeTranslateModel;
    dubbing.disabled = !selected || mode.value !== "cloud";
    const hint = document.getElementById("dubbingHint");
    if (hint) hint.hidden = !selected;
  }

  let dubbingSeq = 0;
  let lastSavedDubbing = dubbing.checked;
  let lastSavedConfig: PlaybackSettings = playbackSettings();

  model.addEventListener("change", refreshDubbing);
  mode.addEventListener("change", refreshDubbing);
  dubbing.addEventListener("change", async () => {
    const seq = ++dubbingSeq;
    const value = dubbing.checked;
    try {
      const r = (await chrome.runtime.sendMessage({ type: "SET_DUBBING", enabled: value })) as { ok?: boolean };
      if (seq !== dubbingSeq) return;
      if (!r?.ok) throw new Error();
      lastSavedDubbing = value;
    } catch {
      if (seq !== dubbingSeq) return;
      dubbing.checked = lastSavedDubbing;
      summary.textContent = "配音设置更新失败，已恢复上次状态";
    }
  });

  let stats: TelemetrySummary | undefined;

  function refresh(): void {
    recommend.disabled = !stats?.count;
    download.hidden = !stats?.count && !stats?.batchCount;
    for (const btn of presets) {
      btn.setAttribute("aria-pressed", String(Number(btn.dataset.delay) === (enabled.checked ? delay.valueAsNumber : 0)));
    }
    if (!stats?.count) {
      summary.textContent = stats?.batchCount
        ? stats.timelineCount + " 句 · " + stats.batchCount + " 批 · 预译 P90 " + ((stats.batchMs.p90 || 0) / 1000).toFixed(1) + "s"
        : "识别完成后显示延迟统计";
      return;
    }
    const { p50, p90, recommended } = alignedStats(stats, align.value as LookaheadAlign);
    summary.textContent = `${stats.count} 句 · P50 ${((p50 || 0) / 1000).toFixed(1)}s · P90 ${((p90 || 0) / 1000).toFixed(1)}s · 推荐 ${recommended}s`;
  }

  function read(): PlaybackSettings {
    return playbackSettings({
      subtitleSource: source.value,
      pretranslateHorizonSec: Number(horizon.value),
      avOffsetMs: offset.valueAsNumber,
      lookaheadEnabled: enabled.checked,
      lookaheadDelaySec: delay.valueAsNumber,
      lookaheadAlign: align.value,
    });
  }

  function populate(config: PlaybackSettings): void {
    lastSavedConfig = playbackSettings(config as unknown as Record<string, unknown>);
    source.value = lastSavedConfig.subtitleSource;
    const seconds = String(lastSavedConfig.pretranslateHorizonSec);
    if (![...horizon.options].some((o) => o.value === seconds)) horizon.add(new Option(seconds + "s", seconds));
    horizon.value = seconds;
    offset.value = String(lastSavedConfig.avOffsetMs);
    enabled.checked = lastSavedConfig.lookaheadEnabled;
    delay.value = lastSavedConfig.lookaheadDelaySec.toFixed(1);
    align.value = lastSavedConfig.lookaheadAlign;
    refresh();
  }

  let applySeq = 0;
  async function apply(type: "LOOKAHEAD_CONFIG" | "APPLY_RECOMMENDED_DELAY" = "LOOKAHEAD_CONFIG"): Promise<void> {
    const seq = ++applySeq;
    const prev = lastSavedConfig;
    const config = Object.fromEntries(Object.entries(read()).filter(([key, value]) =>
      prev[key as keyof PlaybackSettings] !== value));
    try {
      const res = (await chrome.runtime.sendMessage({ type, config })) as {
        ok?: boolean;
        config?: PlaybackSettings;
        error?: string;
      };
      if (seq !== applySeq) return;
      if (!res?.ok || !res.config) throw new Error(res?.error || "无法保存前瞻设置");
      populate(res.config);
    } catch (err) {
      if (seq !== applySeq) return;
      populate(prev);
      summary.textContent = `${(err as Error).message}（已恢复上次保存值）`;
    }
  }

  for (const btn of presets) {
    btn.onclick = () => {
      enabled.checked = Number(btn.dataset.delay) > 0;
      delay.value = btn.dataset.delay || "0";
      void apply();
    };
  }
  enabled.onchange = () => {
    if (enabled.checked && !delay.valueAsNumber) delay.value = "5";
    void apply();
  };
  source.onchange = horizon.onchange = offset.onchange = () => void apply();
  delay.onchange = () => {
    enabled.checked = delay.valueAsNumber > 0;
    void apply();
  };
  align.onchange = () => void apply();
  recommend.onclick = () => void apply("APPLY_RECOMMENDED_DELAY");
  download.onclick = () => {
    exportLatency().catch(() => {
      summary.textContent = "导出延迟日志失败";
    });
  };
  document.getElementById("clearLatency")?.addEventListener("click", async () => {
    const reply = await chrome.runtime.sendMessage({ type: "CLEAR_LATENCY" }).catch(() => null);
    if (!reply?.ok) summary.textContent = "清空统计失败";
    else {
      stats = reply.stats;
      refresh();
    }
  });

  async function reloadStats(): Promise<void> {
    try {
      const res = (await chrome.runtime.sendMessage({ type: "LATENCY_STATS" })) as { stats?: TelemetrySummary } | undefined;
      if (res?.stats) {
        stats = res.stats;
        refresh();
        return;
      }
    } catch {}
    try {
      const [store, { latencyTelemetry }] = await Promise.all([
        configClient.load(),
        chrome.storage.local.get("latencyTelemetry"),
      ]);
      const pipelineKey = telemetryPipelineKey(toRuntimeCloudConfig(store));
      stats = new LatencyTelemetry(latencyTelemetry as TelemetryRecord[]).summary({ pipelineKey });
      refresh();
    } catch {}
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === "LATENCY_STATS" && message.stats) {
      void reloadStats();
    }
  });
  subscribeConfigChanges((change) => {
    if (change.configStore) {
      populate(playbackSettings(change.configStore as unknown as Record<string, unknown>));
      lastSavedDubbing = change.configStore.realtimeDubbingEnabled === true;
      dubbing.checked = lastSavedDubbing;
      void reloadStats();
    }
    if (change.latencyTelemetry !== undefined) {
      void reloadStats();
    }
  });
  void reloadStats();

  return { read, populate, refreshDubbing };
}
