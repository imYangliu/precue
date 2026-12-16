import { MODEL_DEFAULTS, MODEL_PRESETS } from "../shared/config-store.ts";
import type { RuntimeCloudConfig } from "../shared/types.ts";
import { arrayBufferToBase64 } from "./audio.ts";

const TTS_SPEAKER_VOICES = ["coral", "ash", "sage", "nova", "onyx", "echo", "alloy", "shimmer"] as const;

export function resolveTtsVoice(primaryVoice: string = MODEL_DEFAULTS.ttsVoice, speaker = ""): string {
  const base = String(primaryVoice || MODEL_DEFAULTS.ttsVoice).trim() || MODEL_DEFAULTS.ttsVoice;
  const spk = String(speaker || "").trim().toUpperCase();
  if (!spk || spk === "A" || spk === "1" || spk === "SPEAKER_0") return base;
  const pool = [base, ...TTS_SPEAKER_VOICES.filter((v) => v !== base)];
  let idx = 0;
  if (/^[A-Z]$/.test(spk)) {
    idx = spk.charCodeAt(0) - 65;
  } else {
    for (let i = 0; i < spk.length; i++) idx = (idx * 31 + spk.charCodeAt(i)) >>> 0;
    idx = (idx % (pool.length - 1)) + 1;
  }
  return pool[idx % pool.length];
}

export interface SynthesizeSpeechResult {
  audioBase64: string;
  mimeType: string;
  bytes: number;
  voice: string;
  model: string;
  latencyMs: number;
}

export async function synthesizeSpeechWithCloudAPI(params: {
  text?: string;
  config?: Partial<RuntimeCloudConfig>;
  voice?: string;
  model?: string;
  speed?: number;
  speaker?: string;
  signal?: AbortSignal;
} = {}): Promise<SynthesizeSpeechResult> {
  const { text, config, voice, model, speed = 1.0, speaker = "", signal } = params;
  const input = String(text || "").trim().slice(0, 1200);
  if (!input) throw new Error("待朗读中文文本为空");
  const apiKey = (config?.openaiAsrApiKey || "").trim();
  if (!apiKey) throw new Error("中文配音需要 OpenAI API Key，请在插件设置中填写。");
  const base = (config?.openaiAsrBaseUrl || MODEL_PRESETS.openai.baseUrl).replace(/\/+$/, "");
  const resolvedModel = String(model || config?.videoDubbingModel || MODEL_DEFAULTS.ttsModel).trim() || MODEL_DEFAULTS.ttsModel;
  const resolvedVoice = resolveTtsVoice(voice || config?.videoDubbingVoice || MODEL_DEFAULTS.ttsVoice, speaker);
  const clampedSpeed = Number.isFinite(Number(speed)) ? Math.max(0.75, Math.min(1.5, Number(speed))) : 1.0;

  const makePayload = (withInstructions: boolean) => {
    const payload: Record<string, unknown> = {
      model: resolvedModel,
      voice: resolvedVoice,
      input,
      response_format: "mp3",
      speed: clampedSpeed,
    };
    if (withInstructions && resolvedModel === "gpt-4o-mini-tts") {
      payload.instructions =
        "始终保持同一位专业中文播客旁白的稳定声线与音高，语调平和克制、吐字清晰、语速均匀略偏紧凑，不要夸张情绪起伏，不要念出标点符号。";
    }
    return payload;
  };

  const startedAt = Date.now();
  const callApi = async (withInstructions: boolean) =>
    fetch(`${base}/audio/speech`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(makePayload(withInstructions)),
      signal,
    });

  let res = await callApi(true);
  if (res.status === 400 && resolvedModel === "gpt-4o-mini-tts") {
    const errText = await res.text().catch(() => "");
    if (/instructions|unknown_parameter|unsupported/i.test(errText)) {
      res = await callApi(false);
    } else {
      throw new Error("TTS HTTP 400");
    }
  }
  if (!res.ok) {
    throw new Error("TTS HTTP " + res.status);
  }
  const MAX_TTS_BYTES = 6 * 1024 * 1024;
  const cl = Number(res.headers?.get?.("content-length") || 0);
  if (cl > MAX_TTS_BYTES) {
    try { await res.body?.cancel(); } catch {}
    throw new Error("TTS 音频超出体积上限");
  }
  const buf = await res.arrayBuffer();
  if (!buf || buf.byteLength < 64) {
    throw new Error("TTS 返回空音频");
  }
  if (buf.byteLength > MAX_TTS_BYTES) {
    throw new Error("TTS 音频超出体积上限");
  }
  const mimeType = (res.headers?.get?.("content-type") || "audio/mpeg").split(";")[0].trim() || "audio/mpeg";
  return {
    audioBase64: arrayBufferToBase64(buf),
    mimeType,
    bytes: buf.byteLength,
    voice: resolvedVoice,
    model: resolvedModel,
    latencyMs: Date.now() - startedAt,
  };
}
