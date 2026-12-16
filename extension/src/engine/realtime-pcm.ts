import type { RuntimeCloudConfig, StreamEvent } from "../shared/types.ts";
import { AcousticSpeakerTracker, arrayBufferToBase64 } from "./audio.ts";

/**
 * Shared base for 24 kHz WebSocket streaming engines (`LiveTranscribeEngine`, `RealtimeTranslateEngine`).
 */
export class RealtimePCMInput {
  config: Partial<RuntimeCloudConfig>;
  protected emit: (event: StreamEvent) => void;
  sampleRate = 24000;
  ws: WebSocket | null = null;
  closed = false;
  protected reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  protected pauseCommitTimer: ReturnType<typeof setTimeout> | null = null;
  protected abortController = new AbortController();

  protected segmentId = 1;
  protected liveStartMs: number | null = null;
  protected vadStartMs: number | null = null;
  protected lastVoiceMs: number | null = null;
  speakerTracker = new AcousticSpeakerTracker(4);

  protected recentAudioFrames: Int16Array[] = [];
  protected recentAudioSamples = 0;
  protected maxRecentSamples: number;
  private lastVadEmit = -Infinity;

  constructor(config: Partial<RuntimeCloudConfig>, emit: (event: StreamEvent) => void) {
    this.config = config;
    this.emit = emit;
    this.maxRecentSamples = this.sampleRate * 4;
  }

  feedPCM16(arrayBuffer: ArrayBuffer): void {
    if (this.closed || !arrayBuffer || arrayBuffer.byteLength < 2) return;

    const samples = new Int16Array(arrayBuffer);
    this.recentAudioFrames.push(samples);
    this.recentAudioSamples += samples.length;
    while (this.recentAudioSamples > this.maxRecentSamples && this.recentAudioFrames.length > 1) {
      const dropped = this.recentAudioFrames.shift()!;
      this.recentAudioSamples -= dropped.length;
    }

    let sumSq = 0;
    for (let i = 0; i < samples.length; i += 4) {
      const f = samples[i] / 32768.0;
      sumSq += f * f;
    }
    const rms = Math.sqrt(sumSq / Math.ceil(samples.length / 4));
    if (rms >= 0.012) {
      const wall = Date.now();
      if (this.lastVoiceMs == null || wall - this.lastVoiceMs > 450) {
        this.vadStartMs = wall - Math.round((samples.length * 1000) / this.sampleRate);
      }
      this.lastVoiceMs = wall;
    }
    const now = performance.now();
    if (now - this.lastVadEmit >= 180) {
      this.lastVadEmit = now;
      this.emit({
        type: "vad",
        speaking: rms >= 0.012,
        level: Math.round(Math.min(1, rms * 8) * 1000) / 1000,
      });
    }

    this._sendAudio(arrayBuffer);
  }

  protected _sendAudio(arrayBuffer: ArrayBuffer): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const b64 = arrayBufferToBase64(arrayBuffer);
      this.ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio: b64 }));
    }
  }

  protected _snapshotRecentAudio(): Int16Array | null {
    if (this.recentAudioSamples === 0) return null;
    const merged = new Int16Array(this.recentAudioSamples);
    let offset = 0;
    for (const f of this.recentAudioFrames) {
      merged.set(f, offset);
      offset += f.length;
    }
    return merged;
  }
}
