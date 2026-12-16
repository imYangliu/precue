/**
 * Offscreen document owning per-tab MediaStreams, AudioWorklet graphs (PCM resampling +
 * stereo playback delay), real-time dubbing playback, and cloud/local recognition routing.
 */
import { CloudStreamingEngine, LiveTranscribeEngine, RealtimeTranslateEngine } from "../engine/index.ts";
import { lookaheadSettings, MODEL_DEFAULTS } from "../shared/config-store.ts";
import type { RunMode, RuntimeCloudConfig, StreamEvent } from "../shared/types.ts";
import type { BatchPayload, MediaAction, OffscreenMessage } from "../shared/protocol.ts";
import { CaptureTimeline } from "./capture-timeline.ts";

class DubbingPlayer {
  private context: AudioContext;
  original: GainNode;
  private sources = new Set<AudioBufferSourceNode>();
  private next = 0;
  paused = false;

  constructor(context: AudioContext) {
    this.context = context;
    this.original = context.createGain();
    this.original.connect(context.destination);
  }

  enqueue(pcm: Int16Array, speechStartMs: number | null, delaySec: number): void {
    if (this.paused || !pcm.length) return;
    const ctx = this.context;
    const audio = ctx.createBuffer(1, pcm.length, 24000);
    const samples = audio.getChannelData(0);
    let energy = 0;
    for (let i = 0; i < pcm.length; i++) {
      samples[i] = pcm[i] / 32768;
      energy += samples[i] ** 2;
    }
    const node = ctx.createBufferSource();
    node.buffer = audio;
    node.connect(ctx.destination);
    const now = ctx.currentTime;
    if (this.next <= now) {
      const elapsed = speechStartMs == null ? 0 : Math.max(0, (Date.now() - speechStartMs) / 1000);
      this.next = now + Math.max(0.06, delaySec - elapsed);
    }
    const start = this.next;
    this.next += audio.duration;
    this.sources.add(node);
    node.onended = () => {
      this.sources.delete(node);
      node.disconnect();
    };
    if (energy / pcm.length > 0.000004) {
      const gain = this.original.gain;
      gain.cancelScheduledValues(start);
      gain.setTargetAtTime(0.22, start, 0.012);
      gain.setTargetAtTime(1, this.next + 0.08, 0.035);
    }
    node.start(start);
  }

  clear(): void {
    for (const node of this.sources) {
      node.onended = null;
      node.stop();
      node.disconnect();
    }
    this.sources.clear();
    this.next = 0;
    const now = this.context.currentTime;
    this.original.gain.cancelScheduledValues(now);
    this.original.gain.setValueAtTime(1, now);
  }
}

type ActiveCloudEngine = {
  start(): Promise<void> | void;
  stop(): void;
  flush?(): void;
  resetContext?(): void;
  feedPCM16(pcm: ArrayBuffer): void;
  updateConfig(cfg: Partial<RuntimeCloudConfig>): void;
};

export interface OffscreenDeps {
  LiveTranscribeEngine?: new (
    config: Partial<RuntimeCloudConfig>,
    onEvent: (ev: StreamEvent) => void
  ) => ActiveCloudEngine;
  RealtimeTranslateEngine?: new (
    config: Partial<RuntimeCloudConfig>,
    onEvent: (ev: StreamEvent) => void,
    onAudio?: (pcm: Int16Array, speechStartMs: number | null) => void,
    onResetAudio?: () => void
  ) => ActiveCloudEngine;
  CloudStreamingEngine?: new (
    config: Partial<RuntimeCloudConfig>,
    onEvent: (ev: StreamEvent) => void
  ) => ActiveCloudEngine;
  CaptureTimeline?: typeof CaptureTimeline;
}

type CaptureHandler = (message: Exclude<OffscreenMessage, {type: "OFFSCREEN_LIST"}>, sendResponse: (res?: unknown) => void) => boolean;

export function createOffscreenMessageHandler(deps: OffscreenDeps = {}) {
  const captures = new Map<number, { handle: CaptureHandler; sessionId: string; live: () => boolean }>();
  return function handleOffscreenMessage(
    message: OffscreenMessage,
    sender: chrome.runtime.MessageSender,
    sendResponse: (res?: unknown) => void
  ): boolean {
    if (message?.target !== "offscreen") return false;
    if (!chrome.runtime.id || sender.id !== chrome.runtime.id || sender.tab ||
        sender.url !== chrome.runtime.getURL("background.js")) return false;
    if (message.type === "OFFSCREEN_LIST") {
      const sessions = Array.from(captures, ([tabId, c]) => c.live() ? { tabId, sessionId: c.sessionId } : null);
      sendResponse({ ok: true, sessions: sessions.filter(Boolean) });
      return false;
    }
    const { tabId: id, sessionId } = message;
    if (!sessionId || typeof sessionId !== "string") return false;
    if (!Number.isInteger(id)) return false;
    let capture = captures.get(id);
    if (message.type === "OFFSCREEN_START") {
      if (capture) {
        sendResponse({ ok: false, error: "此标签页已经在捕获" });
        return false;
      }
      capture = createCaptureSession(sessionId, () => {
        if (captures.get(id) === capture) captures.delete(id);
      }, deps);
      captures.set(id, capture);
    }
    if (!capture) {
      sendResponse({ ok: message.type === "OFFSCREEN_STOP" });
      return false;
    }
    if (capture.sessionId !== sessionId) {
      sendResponse({ ok: false });
      return false;
    }
    return capture.handle(message, sendResponse);
  };
}

if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener(createOffscreenMessageHandler());
}

function createCaptureSession(sessionId: string, unregister: () => void, deps: OffscreenDeps = {}) {
  const LiveCtor = deps.LiveTranscribeEngine ?? LiveTranscribeEngine;
  const TranslateCtor = deps.RealtimeTranslateEngine ?? RealtimeTranslateEngine;
  const CloudCtor = deps.CloudStreamingEngine ?? CloudStreamingEngine;
  const CaptureCtor = deps.CaptureTimeline ?? CaptureTimeline;
  let dubbing: DubbingPlayer | null = null;
  let mediaStream: MediaStream | null = null;
  let audioContext: AudioContext | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let delayWorkletNode: AudioWorkletNode | null = null;
  let requestedDelay = 0;
  let effectiveDelay=0;
  let fallback = false;
  let holding = false;
  let started = false;

  let ws: WebSocket | null = null;
  let cloudEngine: ActiveCloudEngine | null = null;
  let currentTabId: number | null = null;
  let currentMode: RunMode = "cloud";
  let backendToken = "";
  let currentBackendUrl: string = MODEL_DEFAULTS.backendUrl;
  let isCapturing = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  let captureConfig: Partial<RuntimeCloudConfig> | null = null;
  let batch: CaptureTimeline | null = null;
  let batchId = "";
  let pcmGeneration = 0;
  let clockOrigin = 0;

  function createCloudEngine(config: Partial<RuntimeCloudConfig>): ActiveCloudEngine {
    if (config.openaiAsrModel === MODEL_DEFAULTS.realtimeTranslateModel) {
      return new TranslateCtor(
        config,
        emitStreamEvent,
        (pcm, start) => dubbing?.enqueue(pcm, start, fallback ? 0 : effectiveDelay),
        () => dubbing?.clear()
      );
    }
    if (config.openaiAsrModel === MODEL_DEFAULTS.asrModel) {
      return new LiveCtor(config, emitStreamEvent);
    }
    return new CloudCtor(config, emitStreamEvent);
  }

  function delayFor(config?: Partial<RuntimeCloudConfig> | null): number {
    const settings = lookaheadSettings((config || {}) as Record<string, unknown>);
    return settings.lookaheadEnabled ? settings.lookaheadDelaySec : 0;
  }

  function usesBatch(): boolean {
    return (
      !fallback &&
      requestedDelay >= 15 &&
      (currentMode === "local" || captureConfig?.openaiAsrModel !== MODEL_DEFAULTS.realtimeTranslateModel)
    );
  }

  function pcmRate(): 16000 | 24000 {
    return !usesBatch() &&
      currentMode === "cloud" &&
      (captureConfig?.openaiAsrModel === MODEL_DEFAULTS.asrModel ||
        captureConfig?.openaiAsrModel === MODEL_DEFAULTS.realtimeTranslateModel)
      ? 24000
      : 16000;
  }

  function resetPcm(): void {
    if (!audioContext || !workletNode) return;
    clockOrigin = Date.now() / 1000 - audioContext.currentTime;
    workletNode.port.postMessage({ type: "flush", targetRate: pcmRate(), generation: ++pcmGeneration });
  }

  function closeBatch(): void {
    if (!batch) return;
    batch.stop();
    notifyBackground({ type: "CAPTURE_BATCH_CLOSE", tabId: currentTabId, batchId });
    batch = null;
  }

  function stopRecognition(): void {
    closeBatch();
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    cloudEngine?.stop();
    cloudEngine = null;
    disconnectSocket();
  }

  function startRecognition(): void {
    resetPcm();
    if (usesBatch()) {
      if (holding || !captureConfig) return;
      const id = (batchId = crypto.randomUUID());
      const send = (message: BatchPayload) =>
        chrome.runtime.sendMessage({ ...message, sessionId, tabId: currentTabId, batchId: id }) as Promise<Record<string, unknown>>;
      batch = new CaptureCtor(captureConfig, send, (message) => emitStreamEvent({ type: "error", message }));
      batch.setEffectiveDelay?.(effectiveDelay);
      send({ type: "CAPTURE_BATCH_OPEN" }).catch(() => {});
      emitStreamEvent({ type: "status", state: "ready", asr_status: "ready" });
    } else if (currentMode === "cloud" && captureConfig) {
      cloudEngine = createCloudEngine({ ...captureConfig, lookaheadEnabled: !fallback && requestedDelay > 0 });
      void cloudEngine.start();
    } else {
      connectWebSocket();
    }
  }

  function routePcm({ data }: MessageEvent): void {
    if (!isCapturing || holding || (data?.generation != null && data.generation !== pcmGeneration)) return;
    const pcm = data?.pcm || data;
    if (!(pcm instanceof ArrayBuffer)) return;
    if (batch) {
      batch.feed(new Int16Array(pcm), clockOrigin + (data.startSec || 0));
    } else if (cloudEngine) {
      cloudEngine.feedPCM16(pcm);
    } else if (ws?.readyState === WebSocket.OPEN) {
      ws.send(pcm);
    }
  }

  function mediaSync(action: MediaAction, delaySec?: number): void {
    const port = delayWorkletNode?.port;
    if (!port || !workletNode || !isCapturing) return;
    if (action === "seek_in_buffer") {
      if (!delaySec || delaySec < 0.5 || delaySec > effectiveDelay) return;
      effectiveDelay = delaySec;
      dubbing?.clear();
      batch?.setEffectiveDelay?.(effectiveDelay);
      port.postMessage({ type: "seek_in_buffer", delaySec });
      return;
    }
    if (action === "fallback_realtime") {
      const wasBatch = usesBatch();
      fallback = true;
      effectiveDelay = 0;
      holding = false;
      dubbing?.clear();
      if (dubbing) dubbing.paused = false;
      port.postMessage({ type: "configure", delaySec: 0 });
      if (wasBatch) {
        stopRecognition();
        startRecognition();
      } else {
        cloudEngine?.updateConfig({ lookaheadEnabled: false });
      }
      started = true;
    } else if (action === "start" || action === "flush") {
      holding = false;
      if (dubbing) dubbing.paused = false;
      effectiveDelay = fallback ? 0 : requestedDelay;
      dubbing?.clear();
      port.postMessage({ type: action, delaySec: effectiveDelay });
      if (usesBatch() || started) {
        const prevSegId = (cloudEngine as unknown as { segmentId?: number } | null)?.segmentId;
        stopRecognition();
        startRecognition();
        if (cloudEngine && prevSegId != null) {
          (cloudEngine as unknown as { segmentId?: number }).segmentId = prevSegId;
        }
      } else {
        resetPcm();
      }
      started = true;
    } else if (action === "pause" || action === "resume") {
      holding = action === "pause";
      if (dubbing) {
        dubbing.paused = holding;
        if (holding) dubbing.clear();
      }
      batch?.pause(holding);
      if (!holding && usesBatch() && !batch) startRecognition();
      else if (!holding) resetPcm();
      port.postMessage({ type: action });
    }
  }

  function disconnectSocket(): void {
    if (!ws) return;
    ws.onclose = ws.onmessage = ws.onopen = ws.onerror = null;
    ws.close();
    ws = null;
  }

  function notifyBackground(msg: Record<string, unknown>): void {
    chrome.runtime.sendMessage({ ...msg, sessionId }).catch(() => {});
  }

  function emitStreamEvent(event: StreamEvent): void {
    notifyBackground({ type: "STREAM_EVENT", tabId: currentTabId, event });
  }

  function toWsUrl(httpUrl: string): string {
    const clean = (httpUrl || MODEL_DEFAULTS.backendUrl).replace(/\/+$/, "");
    if (clean.startsWith("https://")) return "wss://" + clean.slice("https://".length) + "/ws/audio";
    if (clean.startsWith("http://")) return "ws://" + clean.slice("http://".length) + "/ws/audio";
    return "ws://" + clean + "/ws/audio";
  }

  function connectWebSocket(): void {
    if (!isCapturing || currentMode !== "local") return;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const wsUrl =
      toWsUrl(currentBackendUrl) +
      "?language=" +
      encodeURIComponent(captureConfig?.sourceLanguage || "auto") +
      "&translate=" +
      (captureConfig?.translationEnabled !== false);
    try {
      ws = new WebSocket(wsUrl, localAudioProtocols(wsUrl, backendToken));
    } catch {
      emitStreamEvent({ type: "error", message: "无法连接本地后端，请检查本机地址和配对令牌。" });
      return;
    }
    ws.binaryType = "arraybuffer";
    ws.onopen = () => emitStreamEvent({ type: "ws_state", connected: true });
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      try {
        emitStreamEvent(JSON.parse(ev.data));
      } catch {}
    };
    ws.onerror = () =>
      emitStreamEvent({
        type: "error",
        message: "本地 STT 连接失败，请检查配对令牌并确认已运行 ./start.sh。",
      });
    ws.onclose = () => {
      ws = null;
      emitStreamEvent({ type: "ws_state", connected: false });
      if (isCapturing && currentMode === "local") reconnectTimer = setTimeout(connectWebSocket, 2000);
    };
  }

  async function startCapture(params: {
    streamId: string;
    tabId: number;
    runMode?: RunMode;
    backendUrl?: string;
    backendToken?: string;
    cloudConfig?: Partial<RuntimeCloudConfig>;
  }): Promise<{ ok: boolean; error?: string }> {
    await stopCapture(false);
    currentTabId = params.tabId;
    currentMode = params.runMode || "cloud";
    backendToken = params.backendToken || "";
    currentBackendUrl = params.backendUrl || MODEL_DEFAULTS.backendUrl;
    isCapturing = true;

    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          mandatory: {
            chromeMediaSource: "tab",
            chromeMediaSourceId: params.streamId,
          },
        } as unknown as MediaTrackConstraints,
        video: false,
      });

      const [track] = mediaStream.getAudioTracks();
      if (track) track.onended = () => void stopCapture(true);

      audioContext = new AudioContext();
      if (audioContext.state === "suspended") await audioContext.resume();
      await Promise.all(
        ["pcm-processor.js", "delay-processor.js"].map((file) =>
          audioContext!.audioWorklet.addModule(chrome.runtime.getURL(file))
        )
      );

      const source = audioContext.createMediaStreamSource(mediaStream);
      dubbing = new DubbingPlayer(audioContext);
      effectiveDelay=requestedDelay = delayFor(params.cloudConfig);
      fallback = false;
      holding = requestedDelay > 0;
      started = !holding;
      delayWorkletNode = new AudioWorkletNode(audioContext, "audio-delay-processor", {
        outputChannelCount: [2],
        processorOptions: { delaySec: requestedDelay, hold: holding },
      });
      delayWorkletNode.port.onmessage = ({ data }) => emitStreamEvent(data);
      delayWorkletNode.onprocessorerror = () => {
        delayWorkletNode?.disconnect();
        if (dubbing) source.connect(dubbing.original);
        emitStreamEvent({ type: "audio_delay_error" });
      };
      source.connect(delayWorkletNode).connect(dubbing.original);

      const mergedConfig: Partial<RuntimeCloudConfig> = {
        translationEnabled: true,
        ...(params.cloudConfig || {}),
      };
      captureConfig = mergedConfig;
      workletNode = new AudioWorkletNode(audioContext, "pcm-16k-processor", {
        processorOptions: { targetRate: pcmRate() },
      });
      workletNode.port.onmessage = routePcm;
      startRecognition();
      source.connect(workletNode);
      notifyBackground({ type: "OFFSCREEN_STARTED", tabId: currentTabId });
      return { ok: true };
    } catch (err) {
      const failedTab = currentTabId;
      await stopCapture(false);
      notifyBackground({
        type: "OFFSCREEN_ERROR",
        tabId: failedTab,
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async function cleanupMedia(): Promise<void> {
    if (dubbing) {
      dubbing.clear();
      dubbing.original.disconnect();
      dubbing = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (delayWorkletNode) {
      delayWorkletNode.port.onmessage = null;
      delayWorkletNode.onprocessorerror = null;
      delayWorkletNode.port.close();
      delayWorkletNode.disconnect();
      delayWorkletNode = null;
    }
    if (workletNode) {
      try {
        workletNode.port.onmessage = null;
        workletNode.port.close();
        workletNode.disconnect();
      } catch {}
      workletNode = null;
    }
    if (audioContext) {
      try {
        await audioContext.close();
      } catch {}
      audioContext = null;
    }
    if (mediaStream) {
      for (const track of mediaStream.getTracks()) {
        try {
          track.onended = null;
          track.stop();
        } catch {}
      }
      mediaStream = null;
    }
  }

  async function stopCapture(notify = true): Promise<void> {
    const prevTabId = currentTabId;
    isCapturing = false;
    closeBatch();

    if (cloudEngine) {
      try {
        cloudEngine.flush?.();
        cloudEngine.stop();
      } catch {}
      cloudEngine = null;
    }

    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ action: "flush" }));
    disconnectSocket();

    await cleanupMedia();
    backendToken = "";
    currentTabId = null;

    if (notify) {
      unregister();
      notifyBackground({ type: "OFFSCREEN_STOPPED", tabId: prevTabId });
    }
  }

  const handle: CaptureHandler = (message, sendResponse) => {
    if (message.type === "OFFSCREEN_START") {
      startCapture(message).then((result) => {
        if (!result.ok) unregister();
        sendResponse(result);
      });
      return true;
    }
    if (message.type === "OFFSCREEN_STOP") {
      stopCapture(true).then(() => sendResponse({ ok: true }));
      return true;
    }
    if (message.type === "OFFSCREEN_MEDIA_SYNC") {
      mediaSync(message.action, message.delaySec);
      sendResponse({ ok: true });
      return false;
    }
    if (message.type === "OFFSCREEN_DUBBING") {
      if (captureConfig) captureConfig.realtimeDubbingEnabled = message.enabled === true;
      cloudEngine?.updateConfig({ realtimeDubbingEnabled: message.enabled === true });
      sendResponse({ ok: true });
      return false;
    }
    if (message.type === "OFFSCREEN_UPDATE_CONFIG") {
      if (!isCapturing || !captureConfig) return false;
      const changed = (["translationModel", "translationPreset", "translationBaseUrl", "sourceLanguage",
        "openaiAsrBaseUrl", "openaiAsrApiKey"] as const).some(k =>
          message.cloudConfig[k] !== undefined && message.cloudConfig[k] !== captureConfig?.[k]);
      const oldLanguage = captureConfig.sourceLanguage;
      const oldTranslate = captureConfig.translationEnabled;
      Object.assign(captureConfig, {
        ...(message.cloudConfig as Partial<RuntimeCloudConfig>),
        openaiAsrModel: captureConfig.openaiAsrModel,
      });
      const nextDelay = delayFor(captureConfig);
      const restart = Boolean(message.retry && fallback) || nextDelay !== requestedDelay;
      const wasBatch = usesBatch();
      if (restart) {
        fallback = false;
        holding = nextDelay > 0;
        started = !holding;
        dubbing?.clear();
        if (dubbing) dubbing.paused = holding;
      }
      requestedDelay = nextDelay;
      if (restart) {
        effectiveDelay = fallback ? 0 : requestedDelay;
        delayWorkletNode?.port.postMessage({ type: "configure", delaySec: effectiveDelay });
      }
      if (restart && holding) delayWorkletNode?.port.postMessage({ type: "pause" });
      const reopenLocal =
        currentMode === "local" &&
        !usesBatch() &&
        (oldLanguage !== captureConfig.sourceLanguage || oldTranslate !== captureConfig.translationEnabled);
      if (reopenLocal || changed || (restart && (wasBatch || usesBatch()))) {
        stopRecognition();
        startRecognition();
      } else {
        if (restart) resetPcm();
        cloudEngine?.updateConfig({ ...captureConfig, lookaheadEnabled: !fallback && requestedDelay > 0 });
      }
      sendResponse({ ok: true });
      return false;
    }
    if (message.type === "OFFSCREEN_RESET_CONTEXT") {
      if (batch) {
        closeBatch();
        startRecognition();
      }
      if (cloudEngine) cloudEngine.resetContext?.();
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ action: "reset" }));
      sendResponse({ ok: true });
      return false;
    }
    return false;
  };
  const live = () => isCapturing && Boolean(mediaStream?.getAudioTracks().some(t => t.readyState === "live"));
  return { sessionId, handle, live };
}

export function localAudioProtocols(wsUrl: string, token: string): string[] {
  const url = new URL(wsUrl);
  if (!token || !["ws:", "wss:"].includes(url.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password) {
    throw new Error("本地语音连接需要本机地址与配对令牌");
  }
  const hex = Array.from(new TextEncoder().encode(token), b => b.toString(16).padStart(2, "0")).join("");
  return ["precue.audio.v1", "precue.auth." + hex];
}
