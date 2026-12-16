import { MODEL_DEFAULTS, MODEL_PRESETS } from "../shared/config-store.ts";
import type { RuntimeCloudConfig, StreamEvent } from "../shared/types.ts";
import { cleanCloudTranscript } from "./prompts.ts";
import { RealtimePCMInput } from "./realtime-pcm.ts";
import { CachedTranslationHistory, dispatchTranslation } from "./translator.ts";

/**
 * True real-time streaming `gpt-live-transcribe` via OpenAI Realtime WebSocket
 * paired with prompt-cached streaming Chinese translation.
 */
export class LiveTranscribeEngine extends RealtimePCMInput {
  private liveBuffer = "";
  private hasDeltas = false;
  historyManager = new CachedTranslationHistory();

  constructor(config: Partial<RuntimeCloudConfig>, emit: (event: StreamEvent) => void) {
    super(config, emit);
  }

  updateConfig(config: Partial<RuntimeCloudConfig>): void {
    this.config = { ...this.config, ...config };
  }

  resetContext(): void {
    this.liveBuffer = "";
    this.hasDeltas = false;
    if (this.pauseCommitTimer) clearTimeout(this.pauseCommitTimer);
    this.pauseCommitTimer = null;
    this.recentAudioFrames = [];
    this.recentAudioSamples = 0;
    this.liveStartMs = this.vadStartMs = this.lastVoiceMs = null;
    this.historyManager.clear();
    this.speakerTracker.reset();
  }

  start(): void {
    void this._connect();
  }

  private async _connect(): Promise<void> {
    if (this.closed) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const apiKey = (this.config.openaiAsrApiKey || "").trim();

    if (!apiKey) {
      this.emit({
        type: "error",
        message: "未配置 OpenAI API Key，无法启动 gpt-live-transcribe。",
      });
      return;
    }

    this.emit({
      type: "status",
      state: "loading_model",
      asr_status: "loading",
      asr_provider: "openai-live",
      asr_model: MODEL_DEFAULTS.asrModel,
    });

    try {
      const transcriptionCfg: Record<string, string> = { model: MODEL_DEFAULTS.asrModel };
      const lang = this.config.sourceLanguage || "auto";
      if (lang !== "auto") {
        transcriptionCfg.language = lang;
      }
      if (this.config.glossaryPrompt && this.config.glossaryPrompt.trim()) {
        transcriptionCfg.prompt = this.config.glossaryPrompt.trim().slice(0, 200);
      }

      const endpoint = new URL(this.config.openaiAsrBaseUrl || MODEL_PRESETS.openai.baseUrl);
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
      if ((endpoint.protocol !== "https:" && !(local && endpoint.protocol === "http:")) ||
          endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
        throw new Error("请检查 OpenAI ASR 服务地址");
      }
      const base = endpoint.href.replace(/\/+$/, "");
      const secretResp = await fetch(base + "/realtime/client_secrets", {
        redirect: "error",
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          session: {
            type: "transcription",
            audio: {
              input: {
                format: { type: "audio/pcm", rate: 24000 },
                transcription: transcriptionCfg,
                turn_detection: null,
              },
            },
          },
        }),
        signal: this.abortController.signal,
      });

      if (!secretResp.ok) {
        throw new Error(`创建 Realtime 会话失败 (HTTP ${secretResp.status})`);
      }

      const secretData = (await secretResp.json()) as { value?: string };
      const ephemeralToken = secretData?.value;
      if (!ephemeralToken) {
        throw new Error("未获取到 Realtime 临时令牌");
      }
      if (this.closed) return;

      const wsUrl = base.replace(/^http/, "ws") + "/realtime?intent=transcription";
      this.ws = new WebSocket(wsUrl, ["realtime", `openai-insecure-api-key.${ephemeralToken}`]);

      this.ws.onopen = () => {
        if (this.closed) return;
        this.emit({ type: "ws_state", connected: true });
        this.emit({
          type: "status",
          state: "ready",
          asr_status: "ready",
          asr_provider: "openai-live",
          asr_model: MODEL_DEFAULTS.asrModel,
          translation_model: this.config.translationModel || MODEL_DEFAULTS.translationModel,
        });
      };

      this.ws.onmessage = (ev) => {
        if (this.closed || typeof ev.data !== "string") return;
        try {
          this._handleRealtimeEvent(JSON.parse(ev.data));
        } catch {}
      };

      this.ws.onerror = () => {
        if (!this.closed) {
          this.emit({
            type: "error",
            message: "gpt-live-transcribe WebSocket 连接异常，正在尝试重连...",
          });
        }
      };

      this.ws.onclose = () => {
        this.ws = null;
        if (!this.closed) {
          this.emit({ type: "ws_state", connected: false });
          this.reconnectTimer = setTimeout(() => void this._connect(), 1800);
        }
      };
    } catch (err) {
      if (!this.closed && (err as Error)?.name !== "AbortError") {
        this.emit({
          type: "error",
          message: `gpt-live-transcribe 启动失败: ${(err as Error)?.message || err}`,
        });
        this.reconnectTimer = setTimeout(() => void this._connect(), 3000);
      }
    }
  }

  _handleRealtimeEvent(ev: Record<string, unknown>): void {
    if (!ev || !ev.type) return;

    if (ev.type === "error") {
      const errObj = ev.error as { message?: string } | undefined;
      const msg = errObj?.message || JSON.stringify(ev.error || ev);
      this.emit({ type: "error", message: `gpt-live-transcribe 错误: ${msg}` });
      return;
    }

    if (ev.type === "conversation.item.input_audio_transcription.delta") {
      const delta = String(ev.delta || "");
      if (!delta) return;
      if (!this.liveBuffer.trim()) this.liveStartMs = this._estimateStart(Date.now());
      this.hasDeltas = true;
      this.liveBuffer += delta;
      this._extractCompletedSentences();
      this._emitLivePartial();
      this._schedulePauseCommit();
      return;
    }

    if (ev.type === "conversation.item.input_audio_transcription.completed") {
      const finalChunk = (
        this.hasDeltas ? this.liveBuffer : [this.liveBuffer, ev.transcript].filter(Boolean).join(" ")
      ).trim();
      this.hasDeltas = false;
      if (this.config.lookaheadEnabled && this.config.lookaheadDelaySec && finalChunk.length < 36) {
        this.liveBuffer = finalChunk ? finalChunk + " " : "";
        this._schedulePauseCommit();
        return;
      }
      this.liveBuffer = "";
      if (finalChunk) {
        this._commitSentence(finalChunk);
      }
    }
  }

  private _extractCompletedSentences(): void {
    while (true) {
      const trimmed = this.liveBuffer.trimStart();
      const delayed = Boolean(this.config.lookaheadEnabled && this.config.lookaheadDelaySec);
      const match = trimmed.match(delayed ? /^(.{35,}?[.?!。？！]+)(?:\s+|$)/ : /^(.+?[.?!。？！]+)(?:\s+|$)/);
      if (match && match[1].length >= (delayed ? 36 : 16)) {
        const sentence = match[1].trim();
        const rest = trimmed.slice(match[0].length);
        if (rest.length > 0 || sentence.length >= 24) {
          this.liveBuffer = rest;
          this._commitSentence(sentence);
          continue;
        }
      }

      if (trimmed.length >= 135) {
        const clauseIdx = Math.max(
          trimmed.lastIndexOf(", ", 125),
          trimmed.lastIndexOf("，", 125),
          trimmed.lastIndexOf("; ", 125),
          trimmed.lastIndexOf(" ", 125)
        );
        if (clauseIdx >= 40) {
          const piece = trimmed.slice(0, clauseIdx + 1).trim();
          this.liveBuffer = trimmed.slice(clauseIdx + 1).trimStart();
          this._commitSentence(piece);
          continue;
        }
      }
      break;
    }
  }

  private _emitLivePartial(): void {
    const partialText = this.liveBuffer.replace(/\s+/g, " ").trim();
    if (partialText) {
      this.emit({
        type: "partial",
        id: this.segmentId,
        text: partialText,
        language: this.config.sourceLanguage || "auto",
      });
    } else {
      this.emit({ type: "discard", id: this.segmentId });
    }
  }

  private _schedulePauseCommit(): void {
    if (this.pauseCommitTimer) clearTimeout(this.pauseCommitTimer);
    const tiny = Boolean(this.config.lookaheadEnabled && this.config.lookaheadDelaySec && this.liveBuffer.trim().length < 25);
    const delay = Math.max(tiny ? 1300 : 800, Number(this.config.silenceCommitMs) || 950);
    this.pauseCommitTimer = setTimeout(() => {
      const remaining = this.liveBuffer.replace(/\s+/g, " ").trim();
      if (remaining && !this.closed) {
        this.liveBuffer = "";
        this._commitSentence(remaining);
      }
    }, delay);
  }

  private _estimateStart(now: number): number {
    return this.vadStartMs != null && now - this.vadStartMs < 3000 ? Math.min(now, this.vadStartMs) : now - 250;
  }

  private _commitSentence(rawText: string): void {
    const speechEndMs = Date.now();
    const speechStartMs = Math.min(this.liveStartMs ?? this._estimateStart(speechEndMs), speechEndMs);
    const remaining = this.liveBuffer.trim().length;
    this.liveStartMs = remaining
      ? speechStartMs + Math.round(((speechEndMs - speechStartMs) * rawText.length) / (rawText.length + remaining))
      : null;
    this.vadStartMs = null;
    const text = cleanCloudTranscript(rawText);
    if (!text) return;
    const segId = this.segmentId++;
    const detectedLang = this.config.sourceLanguage || "auto";

    let speaker = "";
    if (this.config.speakerDiarization !== false) {
      const audio = this._snapshotRecentAudio();
      speaker = audio ? this.speakerTracker.identify(audio, this.sampleRate) : "A";
    }

    dispatchTranslation({
      segId,
      speechStartMs,
      speechEndMs,
      asrDoneMs: speechEndMs,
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

  flush(): void {
    this.hasDeltas = false;
    if (this.pauseCommitTimer) {
      clearTimeout(this.pauseCommitTimer);
      this.pauseCommitTimer = null;
    }
    const remaining = this.liveBuffer.replace(/\s+/g, " ").trim();
    this.liveBuffer = "";
    if (remaining) {
      this._commitSentence(remaining);
    }
  }

  stop(): void {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pauseCommitTimer) {
      clearTimeout(this.pauseCommitTimer);
      this.pauseCommitTimer = null;
    }
    this.abortController.abort();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this.emit({ type: "ws_state", connected: false });
  }
}
