/**
 * AudioWorkletProcessor that mixes stereo/multi-channel input to mono,
 * downsamples to targetRate (16000 Hz or 24000 Hz), and emits 100ms Int16 PCM frames.
 */
declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: AudioWorkletNodeOptions);
  abstract process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean;
}
declare function registerProcessor(name: string, processorCtor: new (options?: AudioWorkletNodeOptions) => AudioWorkletProcessor): void;
declare const sampleRate: number;
declare const currentFrame: number;

class PCMResampleProcessor extends AudioWorkletProcessor {
  private targetRate: number;
  private ratio: number;
  private chunkSamples: number;
  private outBuffer: Int16Array;
  private generation: number | undefined;
  private outIndex = 0;
  private phase = 0;
  private accSum = 0;
  private accCount = 0;

  constructor(options?: AudioWorkletNodeOptions) {
    super();
    const requestedRate = options?.processorOptions?.targetRate;
    this.targetRate = requestedRate === 24000 ? 24000 : 16000;
    this.ratio = sampleRate / this.targetRate;
    this.chunkSamples = Math.round(this.targetRate * 0.1);
    this.outBuffer = new Int16Array(this.chunkSamples);
    this.port.onmessage = ({ data }: MessageEvent) => {
      if (data.type !== "flush") return;
      if (data.targetRate && data.targetRate !== this.targetRate) {
        this.targetRate = data.targetRate === 24000 ? 24000 : 16000;
        this.ratio = sampleRate / this.targetRate;
        this.chunkSamples = this.targetRate / 10;
        this.outBuffer = new Int16Array(this.chunkSamples);
      }
      this.generation = data.generation;
      this.outIndex = this.phase = this.accSum = this.accCount = 0;
    };
  }

  process(inputs: Float32Array[][]): boolean {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const ch0 = input[0];
    const ch1 = input.length > 1 ? input[1] : null;
    if (!ch0 || ch0.length === 0) return true;

    const frames = ch0.length;
    for (let i = 0; i < frames; i++) {
      const mono = ch1 ? 0.5 * (ch0[i] + ch1[i]) : ch0[i];
      this.accSum += mono;
      this.accCount += 1;
      this.phase += 1;

      if (this.phase >= this.ratio) {
        const avg = this.accSum / this.accCount;
        const clamped = Math.max(-1, Math.min(1, avg));
        this.outBuffer[this.outIndex++] = clamped < 0 ? clamped * 32768 : clamped * 32767;
        this.phase -= this.ratio;
        this.accSum = 0;
        this.accCount = 0;

        if (this.outIndex >= this.chunkSamples) {
          const payload = this.outBuffer.slice(0);
          const startSec = (currentFrame + i + 1) / sampleRate - payload.length / this.targetRate;
          this.port.postMessage({ pcm: payload.buffer, startSec, generation: this.generation }, [payload.buffer]);
          this.outIndex = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor("pcm-16k-processor", PCMResampleProcessor);
export {};
