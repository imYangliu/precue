#!/usr/bin/env node
/**
 * Verifies that shared/models.json and shared/prompts.json stay in sync across
 * extension/, backend/, and android/.
 */
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const models = JSON.parse(readFileSync(resolve(root, "shared/models.json"), "utf8"));
const prompts = JSON.parse(readFileSync(resolve(root, "shared/prompts.json"), "utf8"));

const promptKtPath = resolve(root, "android/app/src/main/java/com/pansub/android/engine/Prompt.kt");
const modelsKtPath = resolve(root, "android/app/src/main/java/com/pansub/android/engine/Models.kt");
const hasAndroid = existsSync(promptKtPath) && existsSync(modelsKtPath);

if (hasAndroid) {
  // 1. Check Android Prompt.kt verbatim parity with shared/prompts.json
  const promptKt = readFileSync(promptKtPath, "utf8");
  const ktPromptMatch = promptKt.match(/internal const val SYSTEM_PROMPT = """([\s\S]*?)"""/);
  assert.ok(ktPromptMatch, "Prompt.kt must define SYSTEM_PROMPT");
  assert.equal(
    ktPromptMatch[1],
    prompts.immersiveSubtitleSystemPrompt,
    "Android Prompt.kt SYSTEM_PROMPT drifted from shared/prompts.json"
  );

  // 2. Check Android Models.kt parity with shared/models.json
  const modelsKt = readFileSync(modelsKtPath, "utf8");
  assert.ok(
    modelsKt.includes(`const val FAST_MODEL = "${models.defaults.realtimeTranslateModel}"`),
    "Android Models.kt FAST_MODEL drifted from shared/models.json"
  );
  assert.ok(
    modelsKt.includes(`const val LIVE_MODEL = "${models.defaults.asrModel}"`),
    "Android Models.kt LIVE_MODEL drifted from shared/models.json"
  );
  assert.ok(
    modelsKt.includes(`OPEN_AI("OpenAI", OPENAI, "${models.presets.openai.model}")`),
    "Android Models.kt OPEN_AI model drifted from shared/models.json"
  );
  assert.ok(
    modelsKt.includes(`ECNU("ChatECNU", "${models.presets.chatecnu.baseUrl}", "${models.presets.chatecnu.model}")`),
    "Android Models.kt ECNU preset drifted from shared/models.json"
  );

  assert.ok(modelsKt.includes('const val OPENAI = "' + models.presets.openai.baseUrl + '"'));
}

// Check the implementation loaded by Python, not a substring in a source file.
const venvPy = resolve(root, "backend/.venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const py = process.env.PANSUB_PYTHON || (existsSync(venvPy) ? venvPy : "python3");
const actual = JSON.parse(execFileSync(py, ["-c", `
from typing import get_args
import json
from pansub.config import AppConfig, PRESET_DEFAULTS, SourceLanguage
from pansub.translator import SHARED_SYSTEM_PROMPT
cfg = AppConfig()
print(json.dumps(dict(prompt=SHARED_SYSTEM_PROMPT, presets=PRESET_DEFAULTS,
    languages=get_args(SourceLanguage), mlx=cfg.mlx_model, batch=cfg.openai_asr_model)))
`], { cwd: resolve(root,"backend"), encoding: "utf8", env: {...process.env, PYTHONPATH: resolve(root,"backend/src")} }));
assert.equal(actual.prompt, prompts.immersiveSubtitleSystemPrompt.trim());
assert.equal(actual.mlx, models.defaults.mlxModel);
assert.equal(actual.batch, models.defaults.batchAsrModel);
assert.deepEqual(actual.languages, models.sourceLanguages);
for (const [preset, { baseUrl, model }] of Object.entries(models.presets)) {
  if (preset === "custom") continue;
  assert.deepEqual(actual.presets[preset], { translation_base_url: baseUrl, translation_model: model });
}

const read = path => readFileSync(resolve(root, path), "utf8");
const types = read("extension/src/shared/types.ts");
const html = read("extension/public/options.html");
for (const [type, field, values] of [
  ["TranslationPreset", "translationPreset", Object.keys(models.presets)],
  ["SourceLanguage", "sourceLanguage", models.sourceLanguages],
  ["AsrModel", "openaiAsrModel", models.validAsrModels],
  ["TtsModel", "videoDubbingModel", models.validTtsModels],
  ["TtsVoice", "videoDubbingVoice", models.validTtsVoices],
]) {
  const union = types.split("export type " + type + " =")[1]?.split(";")[0];
  const options = html.split('<select id="' + field + '"')[1]?.split("</select>")[0];
  assert.ok(union && options, "missing " + type);
  assert.deepEqual([...union.matchAll(/"([^"]+)"/g)].map(m => m[1]).sort(), [...values].sort(), type);
  assert.deepEqual([...options.matchAll(/option value="([^"]+)"/g)].map(m => m[1]).sort(), [...values].sort(), field);
}
const vocab = JSON.parse(read("shared/common-english.json"));
for (const field of ["commonWords", "stopPhraseWords", "keepIngOrS"]) {
  const words = vocab[field];
  assert.ok(Array.isArray(words) && words.length && words.every(w => typeof w === "string" && w.trim()), field);
  assert.ok(read("extension/src/shared/learning-core.ts").includes("commonEnglish." + field), field);
}
const { IMMERSIVE_SUBTITLE_SYSTEM_PROMPT } = await import("../extension/src/engine/prompts.ts");
const { buildDefaultStore } = await import("../extension/src/shared/config-store.ts");
assert.equal(IMMERSIVE_SUBTITLE_SYSTEM_PROMPT, prompts.immersiveSubtitleSystemPrompt);
const store = buildDefaultStore();
for (const [preset, model] of Object.entries(models.presets)) {
  assert.deepEqual(store.providers[preset], { ...model, apiKey: "" });
}
console.log(
  `OK: ${hasAndroid ? "Android presets and prompt, " : ""}Python runtime defaults, extension types, settings and vocabulary.`
);
