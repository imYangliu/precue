import { MODEL_DEFAULTS, MODEL_PRESETS } from "../shared/config-store.ts";
import type { RuntimeCloudConfig, StreamEvent } from "../shared/types.ts";
import { AcousticSpeakerTracker, encodeWavFromInt16, findQuietSplitIndex } from "./audio.ts";
import { cleanCloudTranscript } from "./prompts.ts";
import { CachedTranslationHistory, dispatchTranslation } from "./translator.ts";

/** Both streaming-only models need a file-capable replacement for buffered audio. */
export function batchAsrModel(config: Partial<RuntimeCloudConfig>): string {
  switch (config.openaiAsrModel) {
    case "gpt-realtime-translate":
      return MODEL_DEFAULTS.batchAsrModel;
    case "gpt-live-transcribe":
      return config.speakerDiarization ? MODEL_DEFAULTS.diarizeAsrModel : MODEL_DEFAULTS.batchAsrModel;
    default:
      return config.openaiAsrModel || MODEL_DEFAULTS.batchAsrModel;
  }
}

/**
 * Adaptive-VAD chunked cloud ASR (`gpt-transcribe` and `gpt-4o-transcribe-diarize`).
 */
export class CloudStreamingEngine {
  config: Partial<RuntimeCloudConfig>;
  private emit: (event: StreamEvent) => void;
  sampleRate = 16000;
  diagnostics = { textChars: 0, segments: 0, reasons: {} as Record<string, number>, invalid: false };

  private baseThreshold = 0.011;
  private noiseFloor = 0.005;
  private hangoverFrames = 0;

  private preRoll: Int16Array[] = [];
  private speechChunks: Int16Array[] = [];
  private speechSamples = 0;
  private speechActive = false;
  private speechStartMs = 0;
  private silenceMs = 0;

  private segmentId = 1;
  private recentPromptTail = "";
  historyManager = new CachedTranslationHistory();
  speakerTracker = new AcousticSpeakerTracker(4);
  private lastVadEmit = 0;
  closed = false;

  private pendingQueue: Promise<void> = Promise.resolve();
  private queuedChunks = 0;
  private abortController = new AbortController();

  constructor(config: Partial<RuntimeCloudConfig>, emit: (event: StreamEvent) => void) {
    this.config = config;
    this.emit = emit;
  }

  updateConfig(config: Partial<RuntimeCloudConfig>): void {
    this.config = { ...this.config, ...config };
  }

  resetContext(): void {
    this.recentPromptTail = "";
    this.historyManager.clear();
    this.speakerTracker.reset();
  }

  start(): void {
    this.emit({ type: "ws_state", connected: true });
    this.emit({
      type: "status",
      state: "ready",
      asr_status: "ready",
      asr_provider: "openai",
      asr_model: this.config.openaiAsrModel || MODEL_DEFAULTS.batchAsrModel,
      translation_model: this.config.translationModel || MODEL_DEFAULTS.translationModel,
    });
  }

  feedPCM16(arrayBuffer: ArrayBuffer): void {
    if (this.closed || !arrayBuffer || arrayBuffer.byteLength < 2) return;
    const samples = new Int16Array(arrayBuffer);
    const frameMs = (samples.length / this.sampleRate) * 1000;

    let sumSq = 0;
    for (let i = 0; i < samples.length; i++) {
      const f = samples[i] / 32768.0;
      sumSq += f * f;
    }
    const rms = Math.sqrt(sumSq / samples.length);

    const dynamicThreshold = Math.max(this.baseThreshold, this.noiseFloor * 2.2);
    const rawSpeech = rms >= dynamicThreshold;

    let isSpeech = false;
    if (rawSpeech) {
      this.hangoverFrames = 2;
      this.noiseFloor = Math.min(0.032, this.noiseFloor * 0.995 + Math.min(rms, 0.032) * 0.005);
      isSpeech = true;
    } else {
      this.noiseFloor = Math.min(0.032, Math.max(0.002, this.noiseFloor * 0.92 + rms * 0.08));
      if (this.hangoverFrames > 0) {
        this.hangoverFrames -= 1;
        isSpeech = true;
      }
    }

    const now = performance.now();
    if (now - this.lastVadEmit >= 180) {
      this.lastVadEmit = now;
      this.emit({
        type: "vad",
        speaking: isSpeech,
        level: Math.round(Math.min(1, rms * 8) * 1000) / 1000,
      });
    }

    if (!this.speechActive) {
      if (isSpeech) {
        this.speechActive = true;
        this.silenceMs = 0;
        for (const pre of this.preRoll) {
          this.speechChunks.push(pre);
          this.speechSamples += pre.length;
        }
        this.speechStartMs = Date.now() - Math.round(frameMs + (this.speechSamples * 1000) / this.sampleRate);
        this.preRoll = [];
        this.speechChunks.push(samples);
        this.speechSamples += samples.length;
      } else {
        this.preRoll.push(samples);
        if (this.preRoll.length > 3) this.preRoll.shift();
      }
      return;
    }

    this.speechChunks.push(samples);
    this.speechSamples += samples.length;

    if (isSpeech) {
      this.silenceMs = 0;
    } else {
      this.silenceMs += frameMs;
    }

    const speechMs = (this.speechSamples / this.sampleRate) * 1000;
    const silenceCommitMs = Math.max(
      Number(this.config.silenceCommitMs) || 950,
      this.config.lookaheadEnabled && this.config.lookaheadDelaySec && speechMs - this.silenceMs < 2000 ? 1300 : 0
    );
    const maxSegmentMs = (Number(this.config.maxSegmentSec) || 7.5) * 1000;

    if (this.silenceMs >= silenceCommitMs) {
      if (speechMs >= 450) {
        this._commitCurrent(false);
      } else {
        this._clearSpeechBuffer();
      }
      return;
    }

    if (speechMs >= maxSegmentMs) {
      this._commitCurrent(true);
    }
  }

  flush(): void {
    const speechMs = (this.speechSamples / this.sampleRate) * 1000;
    if (this.speechActive && speechMs >= 450) {
      this._commitCurrent(false);
    } else {
      this._clearSpeechBuffer();
    }
  }

  stop(): void {
    this.closed = true;
    this.abortController.abort();
    this._clearSpeechBuffer();
    this.emit({ type: "ws_state", connected: false });
  }

  private _clearSpeechBuffer(): void {
    this.speechChunks = [];
    this.speechSamples = 0;
    this.speechActive = false;
    this.silenceMs = 0;
  }

  private _concatSpeech(): Int16Array {
    const merged = new Int16Array(this.speechSamples);
    let offset = 0;
    for (const chunk of this.speechChunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    return merged;
  }

  private _commitCurrent(forceSplit: boolean): void {
    if (this.speechChunks.length === 0) {
      this._clearSpeechBuffer();
      return;
    }

    const fullAudio = this._concatSpeech();
    let commitAudio = fullAudio;
    let tailAudio: Int16Array | null = null;

    if (forceSplit) {
      const splitIdx = findQuietSplitIndex(fullAudio, this.sampleRate, 1.8);
      if (splitIdx > 0 && splitIdx < fullAudio.length) {
        commitAudio = fullAudio.slice(0, splitIdx);
        tailAudio = fullAudio.slice(splitIdx);
      }
    }

    const chunkEndMs = Date.now() - Math.round(((tailAudio?.length || 0) * 1000) / this.sampleRate);
    const chunkStartMs = Math.min(this.speechStartMs, chunkEndMs);
    this._clearSpeechBuffer();

    if (tailAudio && tailAudio.length > 0) {
      this.speechStartMs = chunkEndMs;
      this.speechChunks.push(tailAudio);
      this.speechSamples = tailAudio.length;
      this.speechActive = true;
    }

    const signal = AbortSignal.any([this.abortController.signal, this.historyManager.controller.signal]);
    // Bound backlog so slow ASR/network never accumulates unbounded PCM buffers
    if (this.queuedChunks >= 8) {
      this.emit({ type: "error", message: "云端识别积压过多，已跳过过旧音频分片以保持实时同步" });
      return;
    }
    this.queuedChunks++;
    this.pendingQueue = this.pendingQueue
      .then(() => (signal.aborted ? undefined : this._processChunk(commitAudio, chunkStartMs, chunkEndMs, signal)))
      .catch((err) => {
        if (!this.closed && err?.name !== "AbortError") {
          this.emit({ type: "error", message: `云端处理失败: ${err?.message || err}` });
        }
      })
      .finally(() => {
        this.queuedChunks = Math.max(0, this.queuedChunks - 1);
      });
  }

  processFuturePCM(pcm: Int16Array, signal?: AbortSignal): Promise<void> {
    return this._processChunk(pcm, 0, Math.round((pcm.length * 1000) / this.sampleRate), signal);
  }

  private async _processChunk(
    int16Samples: Int16Array,
    chunkStartMs: number,
    chunkEndMs: number,
    signal: AbortSignal = this.abortController.signal
  ): Promise<void> {
    if (this.closed) return;

    const apiKey = (this.config.openaiAsrApiKey || "").trim();
    if (!apiKey) {
      this.emit({
        type: "error",
        message: "未配置 OpenAI API Key，请在插件面板填写后保存。",
      });
      return;
    }

    const asrBase = (this.config.openaiAsrBaseUrl || MODEL_PRESETS.openai.baseUrl).replace(/\/+$/, "");
    const asrModel = (batchAsrModel(this.config) || MODEL_DEFAULTS.batchAsrModel).trim();
    const isNativeDiarize = asrModel === MODEL_DEFAULTS.diarizeAsrModel;
    const speakerEnabled = this.config.speakerDiarization !== false;

    const wavBlob = encodeWavFromInt16(int16Samples, this.sampleRate);
    const form = new FormData();
    form.append("file", wavBlob, "chunk.wav");
    form.append("model", asrModel);

    const lang = this.config.sourceLanguage || "auto";
    if (lang !== "auto") {
      form.append("language", lang);
    }

    if (isNativeDiarize) {
      form.append("response_format", "diarized_json");
      form.append("chunking_strategy", "auto");
    } else {
      const promptParts: string[] = [];
      if (this.config.glossaryPrompt && this.config.glossaryPrompt.trim()) {
        promptParts.push(this.config.glossaryPrompt.trim());
      }
      if (this.recentPromptTail) {
        promptParts.push(this.recentPromptTail);
      }
      if (promptParts.length > 0) {
        form.append("prompt", promptParts.join(" ").slice(-200));
      }
    }

    const asrResp = await fetch(`${asrBase}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal,
    });

    if (!asrResp.ok) {
      const header = asrResp.headers?.get?.("retry-after") || "";
      const retryAfterMs = Math.max(0, (/^\d+(\.\d+)?$/.test(header) ? +header * 1000 : Date.parse(header) - Date.now()) || 0);
      let detail = "";
      try {
        const retryAfter = asrResp.headers?.get?.("retry-after");
        const rawText = (await asrResp.text()).trim();
        let errReason = "";
        if (rawText) {
          try {
            const parsed = JSON.parse(rawText) as { error?: { code?: string; type?: string; message?: string } };
            const code = parsed?.error?.code || parsed?.error?.type || "";
            const msg = parsed?.error?.message || "";
            errReason = [code, msg].filter(Boolean).join(": ");
          } catch {
            errReason = rawText;
          }
        }
        const parts = [
          retryAfter ? `retry-after=${retryAfter}s` : "",
          errReason ? errReason.replace(/\s+/g, " ").slice(0, 180) : "",
        ].filter(Boolean);
        if (parts.length) detail = ` - ${parts.join(" | ")}`;
      } catch {}
      const failure = {
        status: asrResp.status, retryAfterMs,
        limitType: /RPD|per day|daily/i.test(detail) ? "daily" : /quota/i.test(detail) ? "quota" : "rate",
        modelUnavailable: /model_not_found|model_not_supported|unsupported.model|model .*?(not available|not supported|does not exist)/i.test(detail),
      };
      this.emit({
        ...failure,
        type: "error",
        message: `OpenAI ASR (${asrModel}) 失败 (HTTP ${asrResp.status})${detail}`,
      });
      return;
    }

    const asrJson = (await asrResp.json().catch(() => null)) as {
      text?: string;
      language?: string;
      languages?: { code?: string }[];
      segments?: { text?: string; speaker?: string; start?: number; end?: number }[];
    };
    const asrDoneMs = Math.max(Date.now(), chunkEndMs);
    if (this.closed || signal.aborted) return;

    const detectedLang = asrJson?.language || asrJson?.languages?.[0]?.code || lang;

    const stats = (this.diagnostics = { textChars: 0, segments: 0, reasons: {}, invalid: false });
    const top = typeof asrJson?.text === "string" ? asrJson.text.trim() : "";
    const segments = Array.isArray(asrJson?.segments) ? asrJson.segments : [];
    const valid = segments.filter((s) => typeof s?.text === "string" && s.text.trim());
    stats.segments = segments.length;
    stats.textChars = top.length || valid.reduce((sum, s) => sum + s.text!.length, 0);
    if (
      !stats.textChars &&
      ((typeof asrJson?.text !== "string" && !Array.isArray(asrJson?.segments)) ||
        (asrJson?.segments !== undefined && !Array.isArray(asrJson.segments)) ||
        segments.some((s) => typeof s?.text !== "string") ||
        (asrJson && "error" in Object(asrJson)))
    ) {
      this.diagnostics.invalid = true;
      return;
    }
    if (valid.length && (isNativeDiarize || !top || valid.some((s) => s.speaker))) {
      const mergedTurns: { localSpeaker: string; text: string; startSec: number; endSec: number }[] = [];
      const duration = (chunkEndMs - chunkStartMs) / 1000;
      for (const [i, seg] of valid.entries()) {
        const piece = seg.text!.trim();
        const localSpeaker = String(seg.speaker || "A");
        const startSec =
          Number.isFinite(seg.start) && seg.start! >= 0 && seg.start! < duration - 0.001
            ? seg.start!
            : (duration * i) / valid.length;
        const next = Number(valid[i + 1]?.start);
        const endSec =
          Number.isFinite(seg.end) && seg.end! > startSec + 0.001
            ? Math.min(duration, seg.end!)
            : next > startSec && next <= duration
              ? next
              : Math.min(duration, Math.max(startSec + 0.01, (duration * (i + 1)) / valid.length));
        const last = mergedTurns[mergedTurns.length - 1];
        if (
          last &&
          last.localSpeaker === localSpeaker &&
          startSec - last.endSec <= 1.2 &&
          endSec - last.startSec <= 10.5 &&
          last.text.length + piece.length < 180
        ) {
          last.text = `${last.text} ${piece}`.replace(/\s+/g, " ").trim();
          last.endSec = Math.max(last.endSec, endSec);
        } else {
          mergedTurns.push({ localSpeaker, text: piece, startSec, endSec });
        }
      }

      const localToGlobal = new Map<string, string>();
      let prevGlobal: string | null = null;
      let emitted = false;
      for (const turn of mergedTurns) {
        const cleaned = cleanCloudTranscript(turn.text, stats.reasons);
        if (!cleaned) continue;
        emitted = true;

        let globalSpeaker = "";
        if (speakerEnabled) {
          if (localToGlobal.has(turn.localSpeaker)) {
            globalSpeaker = localToGlobal.get(turn.localSpeaker)!;
          } else {
            const sIdx = Math.max(0, Math.floor(turn.startSec * this.sampleRate));
            const eIdx = Math.min(int16Samples.length, Math.ceil(turn.endSec * this.sampleRate));
            const slice = eIdx - sIdx >= 4000 ? int16Samples.subarray(sIdx, eIdx) : int16Samples;
            const distinctHint = localToGlobal.size > 0 && prevGlobal ? prevGlobal : null;
            globalSpeaker = this.speakerTracker.identify(slice, this.sampleRate, {
              forceDistinctFrom: distinctHint,
            });
            localToGlobal.set(turn.localSpeaker, globalSpeaker);
          }
          prevGlobal = globalSpeaker;
        }

        this.recentPromptTail = cleaned.slice(-120);
        const segId = this.segmentId++;
        const turnTime = (sec: number) => Math.min(chunkEndMs, chunkStartMs + Math.max(0, Math.round(sec * 1000) || 0));
        const speechStartMs = turnTime(turn.startSec);
        dispatchTranslation({
          segId,
          speechStartMs,
          speechEndMs: Math.max(speechStartMs + 1, turnTime(turn.endSec)),
          asrDoneMs,
          text: cleaned,
          speaker: globalSpeaker,
          detectedLang,
          config: this.config,
          historyManager: this.historyManager,
          signal: this.abortController.signal,
          isClosed: () => this.closed,
          emit: this.emit,
        });
      }
      if (emitted || !top) return;
    }

    const text = cleanCloudTranscript(top, stats.reasons);
    if (!text) return;

    this.recentPromptTail = text.slice(-120);
    const speaker = speakerEnabled ? this.speakerTracker.identify(int16Samples, this.sampleRate) : "";
    const segId = this.segmentId++;

    dispatchTranslation({
      segId,
      speechStartMs: chunkStartMs,
      speechEndMs: chunkEndMs,
      asrDoneMs,
      text,
      speaker,
      detectedLang,
      config: this.config,
      historyManager: this.historyManager,
      signal: this.abortController.signal,
      isClosed: () => this.closed,
      emit: this.emit,
    });
  }
}
