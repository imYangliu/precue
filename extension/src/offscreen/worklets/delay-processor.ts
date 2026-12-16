/**
 * Zero-allocation-per-block stereo ring delay buffer + AudioWorkletProcessor.
 */
declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: AudioWorkletNodeOptions);
  abstract process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>
  ): boolean;
}
declare function registerProcessor(
  name: string,
  processorCtor: new (options?: AudioWorkletNodeOptions) => AudioWorkletProcessor
): void;
declare const sampleRate: number;

export class StereoDelay {
  rate: number;
  capacity = 0;
  left: Float32Array | null = null;
  right: Float32Array | null = null;
  fade: number;
  lastL = 0;
  lastR = 0;
  fadeOut = 0;
  fadeIn = 0;
  paused = false;
  delay = 0;
  private configuredDelay = 0;
  write = 0;
  filled = 0;

  constructor(rate: number, seconds = 0) {
    this.rate = rate;
    this.fade = Math.max(1, Math.round(rate * 0.005));
    this.configuredDelay = seconds;
    this.reset(seconds);
    this.fadeIn = 0;
  }

  reset(seconds: number): void {
    this.delay = Math.round(Math.min(65, Math.max(0, Number(seconds) || 0)) * this.rate);
    if (this.delay > this.capacity) {
      this.capacity = this.delay;
      this.left = new Float32Array(this.capacity);
      this.right = new Float32Array(this.capacity);
    }
    this.write = this.filled = 0;
    this.fadeIn = this.delay ? this.fade : 0;
  }

  command({ type, delaySec }: { type: string; delaySec?: number }): void {
    if (type === "start") {
      this.command({ type: "flush", delaySec: delaySec ?? this.configuredDelay });
      this.command({ type: "resume" });
      return;
    }
    if (type === "seek_in_buffer") {
      const nextDelay = Math.round(Math.min(65, Math.max(0, Number(delaySec) || 0)) * this.rate);
      if (nextDelay > 0 && this.filled >= nextDelay && nextDelay <= this.capacity) {
        this.delay = nextDelay;
        this.filled = nextDelay;
        this.fadeIn = this.fade;
        this.fadeOut = 0;
        return;
      }
      return;
    }
    if (type === "configure") {
      if (delaySec === this.configuredDelay) return;
      this.configuredDelay = delaySec || 0;
    }
    if (type === "pause" && !this.paused && this.delay) {
      this.paused = true;
      this.fadeOut = this.filled === this.delay ? this.fade : 0;
    } else if (type === "resume" && this.paused) {
      this.paused = false;
      this.fadeIn = this.fade;
      this.fadeOut = 0;
    } else if (type === "flush" || (type === "configure" && Math.round((delaySec || 0) * this.rate) !== this.delay)) {
      const playing = !this.paused && this.filled === this.delay;
      this.reset(delaySec ?? this.configuredDelay);
      if (!this.delay) this.paused = false;
      this.fadeOut = playing && this.delay && type !== "flush" ? this.fade : 0;
    }
  }

  process(input: Float32Array[] | undefined, output: Float32Array[]): void {
    const l = input?.[0];
    const r = input?.[1] || l;
    const a = output[0];
    const b = output[1];
    if (!a) return;
    for (let i = 0; i < a.length; i++) {
      let x = l?.[i] || 0;
      let y = r?.[i] || 0;
      const waiting = this.paused || this.filled < this.delay;
      if (this.delay && !this.paused && this.left && this.right) {
        let read = this.write - this.delay;
        if (read < 0) read += this.capacity;
        const oldL = this.left[read];
        const oldR = this.right[read];
        this.left[this.write] = x;
        this.right[this.write] = y;
        if (++this.write === this.capacity) this.write = 0;
        if (waiting) this.filled++;
        x = oldL;
        y = oldR;
      }
      if (waiting) {
        const gain = this.fadeOut ? --this.fadeOut / this.fade : 0;
        x = this.lastL * gain;
        y = this.lastR * gain;
      } else {
        const gain = this.fadeIn ? 1 - --this.fadeIn / this.fade : 1;
        x *= gain;
        y *= gain;
        this.lastL = x;
        this.lastR = y;
      }
      a[i] = x;
      if (b) b[i] = y;
    }
  }
}

if (typeof registerProcessor === "function") {
  class AudioDelayProcessor extends AudioWorkletProcessor {
    private ring: StereoDelay;
    private untilReport = 0;

    constructor(options?: AudioWorkletNodeOptions) {
      super();
      this.ring = new StereoDelay(sampleRate, options?.processorOptions?.delaySec);
      if (options?.processorOptions?.hold) this.ring.command({ type: "pause" });
      this.port.onmessage = ({ data }: MessageEvent) => {
        this.ring.command(data);
        this.report(
          data.type === "seek_in_buffer" && Math.round(data.delaySec * sampleRate) !== this.ring.delay
            ? data.delaySec
            : undefined
        );
      };
      this.report();
    }

    report(rejectedDelaySec?: number): void {
      const { filled, delay } = this.ring;
      this.port.postMessage({
        type: "buffer_state",
        rejectedDelaySec,
        ready: filled === delay,
        bufferedSec: filled / sampleRate,
        targetSec: delay / sampleRate,
      });
      this.untilReport = Math.round(sampleRate / 10);
    }

    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
      const ring = this.ring;
      const buffering = ring.filled < ring.delay && !ring.paused;
      ring.process(inputs[0], outputs[0]);
      if (buffering && (ring.filled === ring.delay || (this.untilReport -= outputs[0][0].length) <= 0)) {
        this.report();
      }
      return true;
    }
  }
  registerProcessor("audio-delay-processor", AudioDelayProcessor);
}
