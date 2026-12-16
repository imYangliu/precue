import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readFileSync, existsSync, realpathSync } from "node:fs";
import { join, delimiter } from "node:path";

const require = createRequire(import.meta.url);
function playwright() {
  try {
    return require("playwright-core");
  } catch (error) {
    for (const dir of process.env.PATH.split(delimiter)) {
      const cli = join(dir, "playwright-cli");
      if (existsSync(cli)) return createRequire(realpathSync(cli))("playwright-core");
    }
    throw error;
  }
}
const { chromium } = playwright();
const distPath = (name) => fileURLToPath(new URL("../dist/" + name, import.meta.url));

async function mountOptionsPage(t, initialStore = {}) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));

  const html = readFileSync(distPath("options.html"), "utf8");
  const css = readFileSync(distPath("options.css"), "utf8");
  const lookaheadCss = readFileSync(distPath("lookahead-ui.css"), "utf8");
  const js = readFileSync(distPath("options.js"), "utf8");

  await page.route("**/*", (route) => {
    const url = route.request().url();
    if (url.endsWith("/options.html")) return route.fulfill({ contentType: "text/html", body: html });
    if (url.endsWith("/options.css")) return route.fulfill({ contentType: "text/css", body: css });
    if (url.endsWith("/lookahead-ui.css")) return route.fulfill({ contentType: "text/css", body: lookaheadCss });
    if (url.endsWith("/options.js")) return route.fulfill({ contentType: "application/javascript", body: js });
    return route.fulfill({ status: 404, body: "" });
  });

  await page.addInitScript(({seed, worker}) => {
    let handleMessage;
    const localData = {
      backendToken: seed.backendToken || "",
      configStore: seed.configStore,
    };
    const storageListeners = [];
    window.__sentMessages = [];
    window.__localData = localData;
    window.__simulateExternalChange = (patch) => {
      const changes = {};
      for (const [k, v] of Object.entries(patch)) {
        changes[k] = { oldValue: localData[k], newValue: v };
        localData[k] = v;
      }
      for (const fn of storageListeners) fn(changes, "local");
    };
    window.chrome = {
      i18n: {
        getMessage: (k) => (k === "sourceAuto" ? "自动检测任意语言" : k === "delayHint" ? "延迟提示" : k),
      },
      storage: {
        local: {
          setAccessLevel() {},
          get: async (keys) => {
            if (keys == null) return structuredClone(localData);
            const list = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of list) if (k in localData) out[k] = structuredClone(localData[k]);
            return out;
          },
          set: async (obj) => {
            const changes = {};
            for (const [k, v] of Object.entries(obj)) {
              changes[k] = { oldValue: localData[k], newValue: v };
              localData[k] = structuredClone(v);
            }
            for (const fn of storageListeners) fn(changes, "local");
          },
          remove: async (keys) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) delete localData[k];
          },
        },
        onChanged: {
          addListener: (fn) => storageListeners.push(fn),
        },
      },
      tabs: { query: async () => [], onRemoved: { addListener() {} }, onUpdated: { addListener() {} } },
      runtime: {
        getURL: path => "chrome-extension://test-options/" + path,
        id: "test-options",
        onMessage: { addListener: fn => { handleMessage ??= fn; } },
        sendMessage: async (msg) => {
          window.__sentMessages.push(msg);
          if (msg.type === "CONFIG_READ" || msg.type === "CONFIG_WRITE") {
            return new Promise(resolve => handleMessage(structuredClone(msg),
              { url: chrome.runtime.getURL("options.html") }, resolve));
          }
          if (msg.type === "GET_TRANSLATION_CACHE_STATS") return { ok: true, count: 2, bytes: 2048 };
          if (msg.type === "LATENCY_STATS") return { stats: { count: 0, batchCount: 0 } };
          if (msg.type === "SYNC_REMOTE_RULES") return { ok: true, ruleCount: 12, siteCount: 8 };
          if (msg.type === "TEST_TRANSLATION") {
            return { ok: true, latencyMs: 120, translation: "测试译文", model: msg.providerOverride?.model || "google-translate" };
          }
          return { ok: true };
        },
      },
    };
    // Exercise production SW authorization, merge, validation and response serialization.
    new Function(worker)();
  }, {seed: initialStore, worker: readFileSync(distPath("background.js"), "utf8")});

  await page.goto("https://options.test/options.html");
  await page.waitForFunction(() => !document.getElementById("saveAllBtn").disabled);
  return page;
}

test("Options UI regressions: rule-sync key safety, Popup merge, local model preservation, isolated test, diff dirty & bottom scroll-spy", async (t) => {
  const page = await mountOptionsPage(t, {
    backendToken: "tok-1",
    configStore: {
      configVersion: 2,
      translationPreset: "openai",
      sourceLanguage: "auto",
      glossaryPrompt: "GPU=显卡",
      providers: {
        openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-6.1-terra", apiKey: "sk-original-secret" },
        local_llama: { baseUrl: "http://127.0.0.1:8080/v1", model: "my-custom-qwen-14b", apiKey: "" },
      },
    },
  });

  // 1. Destructive reset button lives in #sec-data, NOT in sticky header next to Save
  assert.equal(await page.locator(".sticky-bar #restoreDefaultsBtn").count(), 0);
  assert.equal(await page.locator("#sec-data #restoreDefaultsBtn").count(), 1);

  // 2. P1-1: Changing OpenAI Base URL with unchanged key + clicking syncRulesBtn must NOT persist the new endpoint!
  await page.locator("#openaiBaseUrl").fill("https://evil.example/v1");
  await page.locator("#ruleSubscriptionUrl").fill("https://rules.example/kiss.json");
  await page.locator("#dirtyBadge").waitFor({ state: "visible" });
  await page.locator("#syncRulesBtn").click();
  await page.locator("#globalToast").waitFor({ state: "visible" });

  const afterRuleSync = await page.evaluate(() => ({
    savedOpenaiUrl: window.__localData.configStore.providers.openai.baseUrl,
    savedRuleUrl: window.__localData.configStore.ruleSubscriptionUrl,
    dirtyVisible: !document.getElementById("dirtyBadge").classList.contains("hidden"),
  }));
  assert.equal(afterRuleSync.savedOpenaiUrl, "https://api.openai.com/v1", "rule sync must NOT bypass endpoint/key guard");
  assert.equal(afterRuleSync.savedRuleUrl, "https://rules.example/kiss.json");
  assert.equal(afterRuleSync.dirtyVisible, true, "unrelated dirty openaiBaseUrl must stay dirty after rule sync");

  // 3. P1-5: Testing Google must succeed even while OpenAI has an unsaved changed Base URL, and must NOT save drafts
  await page.locator("#testGoogleBtn").click();
  await page.waitForFunction(() => document.getElementById("browserMtFeedback").textContent.includes("连通成功"));
  assert.equal(
    await page.evaluate(() => window.__localData.configStore.providers.openai.baseUrl),
    "https://api.openai.com/v1",
    "testing Google must not commit unrelated draft fields"
  );

  // 4. P2-7: Reverting openaiBaseUrl back to saved value clears dirty badge automatically!
  await page.locator("#openaiBaseUrl").fill("https://api.openai.com/v1");
  await page.waitForFunction(() => document.getElementById("dirtyBadge").classList.contains("hidden"));

  // 5. P1-2 & P1-3: Popup switches provider to google while user edits glossaryPrompt; Save merges both & keeps local_llama model!
  await page.locator("#glossaryPrompt").fill("GPU=显卡, LLM=大模型");
  await page.evaluate(() => {
    const next = structuredClone(window.__localData.configStore);
    next.translationPreset = "google";
    window.__simulateExternalChange({ configStore: next });
  });
  // Clean field updated from Popup, dirty glossaryPrompt preserved!
  assert.equal(await page.locator("#translationPreset").inputValue(), "google");
  assert.equal(await page.locator("#glossaryPrompt").inputValue(), "GPU=显卡, LLM=大模型");

  await page.locator("#saveAllBtn").click();
  await page.waitForFunction(() => document.getElementById("dirtyBadge").classList.contains("hidden"));
  const merged = await page.evaluate(() => window.__localData.configStore);
  assert.equal(merged.translationPreset, "google", "save must NOT overwrite Popup's preset back to openai");
  assert.equal(merged.glossaryPrompt, "GPU=显卡, LLM=大模型");
  assert.equal(merged.providers.local_llama.model, "my-custom-qwen-14b", "save must preserve custom local_llama model");

  // 6. P2-8: Activating local_llama directly via useLlamaBtn works and updates aria-pressed!
  await page.locator("#useLlamaBtn").click();
  await page.waitForFunction(() => document.getElementById("useLlamaBtn").getAttribute("aria-pressed") === "true");
  assert.equal(await page.evaluate(() => window.__localData.configStore.translationPreset), "local_llama");

  // 7. P2-9 & P2-12: Scrolling to the bottom activates #sec-data with aria-current="location"
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForFunction(
    () => document.querySelector('.nav-item[data-section="sec-data"]')?.getAttribute("aria-current") === "location"
  );
});

test("Options preserves all drafts on endpoint validation failure and retries with a new key", async (t) => {
  const page = await mountOptionsPage(t, {
    configStore: {
      configVersion: 2,
      providers: { openai: { apiKey: "original-key", baseUrl: "https://api.openai.com/v1" } },
    },
  });
  const drafts = {
    openaiBaseUrl: "https://other.example/v1",
    glossaryPrompt: "edited glossary",
    customSystemPrompt: "edited style",
    backendToken: "new-token",
  };
  for (const [id, value] of Object.entries(drafts)) await page.locator("#" + id).fill(value);
  for (const id of ["useOpenaiBtn", "saveAllBtn"]) {
    await page.evaluate(() => (document.querySelector("#globalToast").textContent = ""));
    await page.locator("#" + id).click();
    await page.waitForFunction(() => document.querySelector("#globalToast").textContent.includes("服务地址已更改"));
    for (const [key, value] of Object.entries(drafts)) assert.equal(await page.locator("#" + key).inputValue(), value);
    assert.ok(await page.locator("#dirtyBadge").isVisible());
    assert.equal(
      await page.evaluate(() => window.__localData.configStore.providers.openai.baseUrl),
      "https://api.openai.com/v1"
    );
    assert.equal(await page.evaluate(() => window.__localData.backendToken), "");
  }
  await page.locator("#openaiApiKey").fill("replacement-key");
  await page.locator("#saveAllBtn").click();
  await page.locator("#dirtyBadge").waitFor({ state: "hidden" });
  const saved = await page.evaluate(() => window.__localData);
  assert.equal(saved.configStore.providers.openai.apiKey, "replacement-key");
  assert.equal(saved.configStore.glossaryPrompt, drafts.glossaryPrompt);
  assert.equal(saved.configStore.customSystemPrompt, drafts.customSystemPrompt);
  assert.equal(saved.backendToken, drafts.backendToken);
});
