import { MODEL_DEFAULTS, MODEL_PRESETS } from "../shared/config-store.ts";
import type { RuntimeCloudConfig, StreamEvent } from "../shared/types.ts";
import { arrayBufferToBase64 } from "./audio.ts";
import { RealtimePCMInput } from "./realtime-pcm.ts";

const TRANSLATED_TEXT_EVENTS = new Set([
  "session.output_transcript.delta",
  "response.output_audio_transcript.delta",
  "response.audio_transcript.delta",
]);
const TRANSLATED_AUDIO_EVENTS = new Set([
  "session.output_audio.delta",
  "response.output_audio.delta",
  "response.translation_audio.delta",
]);

/**
 * Single-stage streaming speech-to-speech / speech-to-text translation (`gpt-realtime-translate`).
 */
export class RealtimeTranslateEngine extends RealtimePCMInput {
  private onAudio: ((pcm: Int16Array, speechStartMs: number | null) => void) | null;
  private clearAudio: (() => void) | null;
  private useFormat = true;
  private useLanguageHint = true;
  private useTranscription = true;
  private pendingAudio: ArrayBuffer[] = [];
  private connecting = false;
  private original = "";
  private translated = "";
  private speechStartMs: number | null = null;
  private firstDeltaMs: number | null = null;

  constructor(
    config: Partial<RuntimeCloudConfig>,
    emit: (event: StreamEvent) => void,
    onAudio: ((pcm: Int16Array, speechStartMs: number | null) => void) | null = null,
    clearAudio: (() => void) | null = null
  ) {
    super(config, emit);
    this.onAudio = onAudio;
    this.clearAudio = clearAudio;
    this.resetContext();
  }

  resetContext(): void {
    if (this.pauseCommitTimer) clearTimeout(this.pauseCommitTimer);
    this.original = this.translated = "";
    this.speechStartMs = this.firstDeltaMs = this.lastVoiceMs = this.vadStartMs = null;
    this.recentAudioFrames = [];
    this.recentAudioSamples = 0;
    this.speakerTracker.reset();
  }

  updateConfig(patch: Partial<RuntimeCloudConfig>): void {
    const wasEnabled = this.config.realtimeDubbingEnabled;
    this.config = { ...this.config, ...patch };
    if (wasEnabled && !this.config.realtimeDubbingEnabled) this.clearAudio?.();
  }

  private _audioSettings(withTranscript: boolean): Record<string, unknown> {
    const input: Record<string, unknown> = {};
    if (this.useFormat) input.format = { type: "audio/pcm", rate: 24000 };
    if (withTranscript && this.useTranscription) {
      const tr: Record<string, string> = { model: "gpt-realtime-whisper" };
      const lang = this.config.sourceLanguage;
      if (this.useLanguageHint && lang && lang !== "auto") tr.language = lang;
      input.transcription = tr;
    }
    return { input, output: { language: "zh" } };
  }

  private _update(): void {
    this.ws?.send(JSON.stringify({ type: "session.update", session: { audio: this._audioSettings(true) } }));
  }

  async start(): Promise<void> {
    if (this.closed || this.ws || this.connecting) return;
    const key = (this.config.openaiAsrApiKey || "").trim();
    if (!key) {
      this.emit({ type: "error", message: "实时同传需要 OpenAI API Key。" });
      return;
    }
    this.connecting = true;
    const rtModel = MODEL_DEFAULTS.realtimeTranslateModel;
    this.emit({ type: "status", asr_status: "loading", asr_model: rtModel });
    const base = (this.config.openaiAsrBaseUrl || MODEL_PRESETS.openai.baseUrl).replace(/\/+$/, "") + "/realtime/translations";
    try {
      const create = () =>
        fetch(base + "/client_secrets", {
          method: "POST",
          headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
          body: JSON.stringify({ session: { model: rtModel, audio: this._audioSettings(false) } }),
          signal: this.abortController.signal,
        });
      let res = await create();
      if (res.status === 400 && this.useFormat && /input\.format/i.test(await res.text())) {
        this.useFormat = false;
        res = await create();
      }
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 140)}` : ""}`);
      }
      const token = ((await res.json()) as { value?: string }).value;
      if (this.closed) return;
      if (!token) throw new Error("未返回临时会话令牌");
      const url =
        base.replace(/^http/i, "ws") + (new URL(base).hostname === "api.openai.com" ? `?model=${rtModel}` : "");
      const socket = (this.ws = new WebSocket(url, ["realtime", "openai-insecure-api-key." + token]));
      socket.onopen = () => {
        if (this.closed || socket !== this.ws) return;
        this._update();
        this.emit({ type: "ws_state", connected: true });
        this.emit({ type: "status", state: "ready", asr_status: "ready", asr_model: rtModel });
        for (const frame of this.pendingAudio.splice(0)) this._sendAudio(frame);
      };
      socket.onmessage = (event) => {
        if (this.closed || socket !== this.ws || typeof event.data !== "string") return;
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(event.data);
        } catch {
          return;
        }
        this._handleRealtimeEvent(data);
      };
      socket.onerror = () => {
        if (!this.closed) this.emit({ type: "error", message: "实时同传连接异常。" });
      };
      socket.onclose = () => {
        if (this.closed || socket !== this.ws) return;
        this.ws = null;
        this.flush();
        this.resetContext();
        this.clearAudio?.();
        this.emit({ type: "ws_state", connected: false });
        this.reconnectTimer = setTimeout(() => void this.start(), 1800);
      };
    } catch (err) {
      if (!this.closed) {
        const msg = (err as Error)?.message;
        const detail = msg ? `（${msg}）` : "";
        this.emit({ type: "error", message: `无法建立实时同传会话${detail}` });
      }
    } finally {
      this.connecting = false;
    }
  }

  protected override _sendAudio(buffer: ArrayBuffer): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.pendingAudio.push(buffer);
      if (this.pendingAudio.length > 20) this.pendingAudio.shift();
      return;
    }
    this.ws.send(JSON.stringify({ type: "session.input_audio_buffer.append", audio: arrayBufferToBase64(buffer) }));
  }

  _handleRealtimeEvent(event: Record<string, unknown>): void {
    if (this.closed || !event) return;
    const type = String(event.type || "");
    const delta = event.delta;
    if (type === "error" || type === "session.error") {
      const errObj = event.error as { param?: string; message?: string } | undefined;
      const detail = [errObj?.param, errObj?.message, event.message].join(" ");
      if (this.useLanguageHint && /transcription.*language/i.test(detail)) this.useLanguageHint = false;
      else if (this.useTranscription && /transcription/i.test(detail)) this.useTranscription = false;
      else if (this.useFormat && /input\.format/i.test(detail)) this.useFormat = false;
      else {
        const msg = String(errObj?.message || event.message || "");
        this.emit({ type: "error", message: msg ? `实时同传错误: ${msg.slice(0, 140)}` : "实时同传服务返回错误。" });
        return;
      }
      if (this.ws?.readyState === WebSocket.OPEN) this._update();
      return;
    }
    if (type === "session.closed") {
      this.flush();
      return;
    }
    if (typeof delta !== "string" || !delta) return;
    if (TRANSLATED_AUDIO_EVENTS.has(type)) {
      if (!this.config.realtimeDubbingEnabled || !this.onAudio) return;
      let bytes: Uint8Array;
      try {
        bytes = Uint8Array.from(atob(delta), (ch) => ch.charCodeAt(0));
      } catch {
        return;
      }
      if (bytes.length && !(bytes.length % 2)) {
        this.onAudio(new Int16Array(bytes.buffer), this.speechStartMs ?? this.vadStartMs);
      }
      return;
    }
    const output = TRANSLATED_TEXT_EVENTS.has(type);
    if (!output && type !== "session.input_transcript.delta") return;
    const now = Date.now();
    this.speechStartMs ??= this.vadStartMs ?? now;
    if (output) {
      this.firstDeltaMs ??= now;
      this.translated += delta;
    } else {
      this.original += delta;
    }
    if (!(this.config.lookaheadEnabled && (this.config.lookaheadDelaySec || 0) > 0)) {
      this.emit({ type: "partial", id: this.segmentId, text: this.original.trim(), translation: this.translated.trim() });
    }
    if (!output) return;

    const zh = this.translated.trim();
    const boundary = zh.length >= 18 && /[。！？.!?]["”’」]?$/.test(zh);
    const clause = zh.length >= 34 && /[，、；,;]$/.test(zh);
    const age = now - this.firstDeltaMs!;
    if (this.pauseCommitTimer) clearTimeout(this.pauseCommitTimer);
    if (
      boundary ||
      clause ||
      (zh.length >= 58 && !/[A-Za-z0-9.]$/.test(zh)) ||
      age >= (this.config.maxSegmentSec || 6.5) * 1000
    ) {
      this.flush();
    } else {
      const pause = Math.max(zh.length < 10 ? 1100 : 750, this.config.silenceCommitMs || 900);
      this.pauseCommitTimer = setTimeout(() => this.flush(), pause);
    }
  }

  flush(): void {
    if (this.pauseCommitTimer) clearTimeout(this.pauseCommitTimer);
    const translation = this.translated.trim();
    if (!translation || this.closed) return;
    const source = this.original.trim();
    const done = Date.now();
    const first = this.firstDeltaMs!;
    const start = Math.min(this.speechStartMs ?? first, first);
    const end = Math.min(done, Math.max(start, this.lastVoiceMs ?? first));
    const audio = this.config.speakerDiarization !== false ? this._snapshotRecentAudio() : null;
    const speaker = audio ? this.speakerTracker.identify(audio, this.sampleRate) : "";
    const timing = {
      id: this.segmentId++,
      single_stage: true,
      speech_start_ms: start,
      speech_end_ms: end,
      asr_done_ms: end,
      asr_ms: 0,
      trans_first_delta_ms: first,
      trans_done_ms: done,
      latency_ms: done - end,
      e2e_from_start_ms: done - start,
      e2e_from_end_ms: done - end,
    };
    this.emit({
      type: "final",
      ...timing,
      text: source || translation,
      translation,
      speaker,
      timestamp: start / 1000,
      language: source ? this.config.sourceLanguage || "auto" : "zh",
      already_chinese: !source || source === translation,
      needs_translation: false,
    });
    this.emit({ type: "translation_final", ...timing, translation, skipped: false });
    this.original = this.translated = "";
    this.speechStartMs = this.firstDeltaMs = this.vadStartMs = this.lastVoiceMs = null;
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.pauseCommitTimer) clearTimeout(this.pauseCommitTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.abortController.abort();
    this.pendingAudio.length = 0;
    this.resetContext();
    this.clearAudio?.();
    const socket = this.ws;
    this.ws = null;
    if (socket) {
      try {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "session.close" }));
      } finally {
        socket.close();
      }
    }
    this.emit({ type: "ws_state", connected: false });
  }
}
