/**
 * Audio encoding, quiet-split detection, and acoustic voiceprint speaker tracking.
 */

export function encodeWavFromInt16(samples: Int16Array, sampleRate = 16000): Blob {
  const numBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + numBytes);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + numBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, numBytes, true);

  new Int16Array(buffer, 44).set(samples);
  return new Blob([buffer], { type: "audio/wav" });
}

export function arrayBufferToBase64(arrayBuffer: ArrayBuffer): string {
  const bytes = new Uint8Array(arrayBuffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize) as unknown as number[]);
  }
  return btoa(binary);
}

export function findQuietSplitIndex(samples: Int16Array, sampleRate = 16000, searchTailSec = 1.8): number {
  const n = samples.length;
  const win = Math.floor(sampleRate * 0.05);
  const searchLen = Math.min(Math.floor(sampleRate * searchTailSec), Math.floor(n / 2));
  if (searchLen < win * 2) return n;

  const start = n - searchLen;
  let bestIdx = n;
  let bestEnergy = Infinity;

  for (let pos = start; pos <= n - win; pos += Math.floor(win / 2)) {
    let sumSq = 0;
    for (let i = pos; i < pos + win; i++) {
      const v = samples[i] / 32768.0;
      sumSq += v * v;
    }
    const energy = sumSq / win;
    if (energy < bestEnergy) {
      bestEnergy = energy;
      bestIdx = pos + Math.floor(win / 2);
    }
  }
  return bestIdx;
}

/**
 * Lightweight Acoustic Voiceprint Speaker Tracker (A / B / C / D).
 */
export class AcousticSpeakerTracker {
  private maxSpeakers: number;
  private labels = ["A", "B", "C", "D"];
  private profiles: { label: string; vec: Float64Array; count: number }[] = [];
  private bandFreqs = [115, 175, 250, 360, 520, 760, 1100, 1600, 2300, 3200];

  constructor(maxSpeakers = 4) {
    this.maxSpeakers = maxSpeakers;
  }

  reset(): void {
    this.profiles = [];
  }

  extractVoiceprint(int16Samples: Int16Array | null, sampleRate = 16000): Float64Array | null {
    if (!int16Samples || int16Samples.length < Math.floor(sampleRate * 0.25)) {
      return null;
    }

    const maxSamples = Math.min(int16Samples.length, sampleRate * 3);
    const startOffset = Math.max(0, Math.floor((int16Samples.length - maxSamples) / 2));
    const frameSize = Math.floor(sampleRate * 0.032);
    const hop = Math.floor(sampleRate * 0.032);

    const bandSums = new Float64Array(this.bandFreqs.length);
    let zcrSum = 0;
    let voicedFrames = 0;

    const coeffs = this.bandFreqs.map((f) => 2 * Math.cos((2 * Math.PI * f) / sampleRate));

    for (let pos = startOffset; pos + frameSize <= startOffset + maxSamples; pos += hop) {
      let energy = 0;
      let zcr = 0;
      let prev = int16Samples[pos];
      for (let i = 0; i < frameSize; i++) {
        const s = int16Samples[pos + i] / 32768.0;
        energy += s * s;
        const cur = int16Samples[pos + i];
        if ((cur >= 0 && prev < 0) || (cur < 0 && prev >= 0)) zcr++;
        prev = cur;
      }
      const rms = Math.sqrt(energy / frameSize);
      if (rms < 0.015) continue;

      voicedFrames++;
      zcrSum += zcr / frameSize;

      for (let b = 0; b < coeffs.length; b++) {
        const coeff = coeffs[b];
        let s1 = 0;
        let s2 = 0;
        for (let i = 0; i < frameSize; i++) {
          const x = int16Samples[pos + i] / 32768.0;
          const s0 = x + coeff * s1 - s2;
          s2 = s1;
          s1 = s0;
        }
        const power = Math.max(1e-9, s1 * s1 + s2 * s2 - coeff * s1 * s2);
        bandSums[b] += Math.log10(power + 1e-6);
      }
    }

    if (voicedFrames < 3) return null;

    const raw = new Float64Array(this.bandFreqs.length + 1);
    let meanBand = 0;
    for (let b = 0; b < this.bandFreqs.length; b++) {
      raw[b] = bandSums[b] / voicedFrames;
      meanBand += raw[b];
    }
    meanBand /= this.bandFreqs.length;
    for (let b = 0; b < this.bandFreqs.length; b++) {
      raw[b] -= meanBand;
    }
    raw[this.bandFreqs.length] = (zcrSum / voicedFrames) * 8.0;

    let norm = 0;
    for (let i = 0; i < raw.length; i++) norm += raw[i] * raw[i];
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < raw.length; i++) raw[i] /= norm;
    return raw;
  }

  private _cosine(a: Float64Array, b: Float64Array): number {
    let dot = 0;
    for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
    return dot;
  }

  identify(
    int16Samples: Int16Array | null,
    sampleRate = 16000,
    { forceDistinctFrom = null }: { forceDistinctFrom?: string | null } = {}
  ): string {
    const vec = this.extractVoiceprint(int16Samples, sampleRate);
    if (!vec) {
      return this.profiles.length > 0 ? this.profiles[0].label : "A";
    }

    if (this.profiles.length === 0) {
      this.profiles.push({ label: "A", vec: Float64Array.from(vec), count: 1 });
      return "A";
    }

    let bestIdx = -1;
    let bestSim = -Infinity;
    for (let i = 0; i < this.profiles.length; i++) {
      if (forceDistinctFrom && this.profiles[i].label === forceDistinctFrom) continue;
      const sim = this._cosine(vec, this.profiles[i].vec);
      if (sim > bestSim) {
        bestSim = sim;
        bestIdx = i;
      }
    }

    const MATCH_THRESHOLD = 0.86;
    if (bestIdx !== -1 && bestSim >= MATCH_THRESHOLD) {
      const p = this.profiles[bestIdx];
      const alpha = Math.max(0.08, 1 / (p.count + 1));
      let norm = 0;
      for (let i = 0; i < vec.length; i++) {
        p.vec[i] = p.vec[i] * (1 - alpha) + vec[i] * alpha;
        norm += p.vec[i] * p.vec[i];
      }
      norm = Math.sqrt(norm) || 1;
      for (let i = 0; i < vec.length; i++) p.vec[i] /= norm;
      p.count += 1;
      return p.label;
    }

    if (this.profiles.length < this.maxSpeakers) {
      const label = this.labels[this.profiles.length] || `S${this.profiles.length + 1}`;
      this.profiles.push({ label, vec: Float64Array.from(vec), count: 1 });
      return label;
    }

    return bestIdx !== -1 ? this.profiles[bestIdx].label : "A";
  }
}
