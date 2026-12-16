import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readFileSync, existsSync, realpathSync } from "node:fs";
import { join, delimiter } from "node:path";
import { runInNewContext } from "node:vm";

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
const manifest = JSON.parse(readFileSync(distPath("manifest.json"), "utf8"));

test("Google dict-chrome-ex multi-q fallback on 429, zh->auto normalization, and zero-OpenAI browser MT subtitles", async () => {
  const { translateWithGoogle, translateWithMicrosoftEdge } = await import("../src/engine/browser-mt.ts");
  const {
    CachedTranslationHistory,
    translateResegmentedBatchWithCloudAPI,
    translateWebpageBatchWithCloudAPI,
  } = await import("../src/engine/translator.ts");
  const { toRuntimeCloudConfig } = await import("../src/shared/config-store.ts");

  const prevFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, body: String(init?.body || "") });
    // Simulate primary Google host returning HTTP 429; must fall back to clients5.google.com/translate_a/t
    if (u.includes("translate.googleapis.com/translate_a/t")) {
      return new Response("Too Many Requests", { status: 429 });
    }
    if (u.includes("clients5.google.com/translate_a/t")) {
      const qs = new URLSearchParams(String(init?.body || "")).getAll("q");
      assert.ok(u.includes("sl=auto"), `expected sl=auto even when sourceLanguage=zh, got ${u}`);
      return new Response(JSON.stringify(qs.map((q) => [`G:${q}`, "en"])), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.includes("edge.microsoft.com/translate/translatetext")) {
      assert.ok(!u.includes("from=zh"), `must not send from=zh to Microsoft Edge, got ${u}`);
      const arr = JSON.parse(String(init?.body || "[]"));
      return new Response(
        JSON.stringify(arr.map((t) => ({ translations: [{ text: `M:${t}`, to: "zh-Hans" }] }))),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (u.includes("api.openai.com")) {
      throw new Error("Browser MT must NOT call OpenAI API!");
    }
    throw new Error("unexpected fetch: " + u);
  };

  try {
    // 1. Google multi-q preserves embedded newlines and auto-falls back from 429 to clients5
    const gRes = await translateWithGoogle(["Line 1\nLine 2", "Second paragraph"], { sourceLanguage: "zh" });
    assert.deepEqual(gRes, ["G:Line 1\nLine 2", "G:Second paragraph"]);
    assert.ok(calls.some((c) => c.url.includes("clients5.google.com/translate_a/t")));

    // 2. Microsoft normalizes sourceLanguage="zh" -> auto (omits from=zh)
    const mRes = await translateWithMicrosoftEdge(["Hello world"], { sourceLanguage: "zh" });
    assert.deepEqual(mRes, ["M:Hello world"]);

    // 3. Google/Microsoft video subtitle resegmentation NEVER secretly calls OpenAI even with an OpenAI key set
    const msCfgWithKey = toRuntimeCloudConfig({
      translationPreset: "microsoft",
      aiSegmentationEnabled: true,
      providers: { openai: { apiKey: "sk-test-should-not-be-called" } },
    });
    const subRes = await translateResegmentedBatchWithCloudAPI({
      spans: [
        {
          startSec: 0,
          endSec: 8,
          text: "First long sentence about systems. Second long sentence about reliability and speed.",
        },
      ],
      pauses: [3.8],
      config: msCfgWithKey,
      history: new CachedTranslationHistory(),
    });
    assert.ok(subRes.cues.length >= 2, "should split locally using pauses/punctuation");
    assert.ok(subRes.cues.every((c) => c.translation?.startsWith("M:")));

    // 4. Webpage translation with Google works even when video sourceLanguage="zh"
    const webRes = await translateWebpageBatchWithCloudAPI({
      items: [{ id: 0, text: "Hello webpage" }],
      config: toRuntimeCloudConfig({ translationPreset: "google", sourceLanguage: "zh" }),
    });
    assert.deepEqual(webRes.items, [{ id: 0, zh: "G:Hello webpage" }]);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("LLM webpage batch parser handles prose wrapper, <think>, code fences, and detailed HTTP errors", async () => {
  const { translateWebpageBatchWithCloudAPI } = await import("../src/engine/translator.ts");
  const { toRuntimeCloudConfig } = await import("../src/shared/config-store.ts");
  const cfg = toRuntimeCloudConfig({
    translationPreset: "openai",
    providers: { openai: { apiKey: "sk-test-12345", model: "gpt-6.1-terra" } },
  });

  const prevFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '<think>thinking...</think>\n好的，译文如下：\n```json\n{"items":[{"id":"0","zh":"第一行\\n第二行"},{"id":1,"translation":"第二段"}]}\n```',
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 60 } },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    const ok = await translateWebpageBatchWithCloudAPI({
      items: [
        { id: 0, text: "Line 1\nLine 2" },
        { id: 1, text: "Second paragraph" },
      ],
      config: cfg,
    });
    assert.deepEqual(ok.items, [
      { id: 0, zh: "第一行\n第二行" },
      { id: 1, zh: "第二段" },
    ]);
    assert.equal(ok.trace.usage?.hitRate, 60);

    // HTTP error detail is preserved cleanly (and redacted)
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({ error: { message: "Rate limit exceeded for sk-secretkey123456" } }),
        { status: 429, headers: { "content-type": "application/json" } }
      );
    await assert.rejects(
      () => translateWebpageBatchWithCloudAPI({ items: [{ id: 0, text: "Hi" }], config: cfg }),
      (err) => {
        assert.match(err.message, /HTTP 429/);
        assert.match(err.message, /Rate limit exceeded/);
        assert.ok(!err.message.includes("sk-secretkey123456"), "must redact api keys in error details");
        return true;
      }
    );
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("Service Worker persists webpage grants across restart and logs complete [web] lifecycle", async () => {
  const swCode = readFileSync(distPath("background.js"), "utf8");
  const localStore = {
    configStore: {
      configVersion: 2,
      translationPreset: "microsoft",
      providers: {
        microsoft: { baseUrl: "https://edge.microsoft.com/translate/translatetext", model: "microsoft-edge-translate", apiKey: "" },
      },
    },
  };
  const sessionStore = {};

  function bootWorker(fetchImpl) {
    let messageHandler = null;
    let updatedHandler;
    const runtimeMessages = [];
    const chrome = {
      runtime: {
        id: "pansub-test",
        getURL: (p) => `chrome-extension://pansub-test/${p}`,
        onMessage: { addListener: (fn) => (messageHandler = fn) },
        sendMessage: async (m) => {
          runtimeMessages.push(m);
          return { ok: true };
        },
        getContexts: async () => [],
      },
      storage: {
        local: {
          setAccessLevel: () => {},
          get: async (keys) => {
            if (keys == null) return { ...localStore };
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.filter((k) => k in localStore).map((k) => [k, localStore[k]]));
          },
          set: async (obj) => Object.assign(localStore, obj),
          remove: async (keys) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) delete localStore[k];
          },
        },
        session: {
          get: async (keys) => {
            if (keys == null) return { ...sessionStore };
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.filter((k) => k in sessionStore).map((k) => [k, sessionStore[k]]));
          },
          set: async (obj) => Object.assign(sessionStore, obj),
          remove: async (keys) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) delete sessionStore[k];
          },
        },
      },
      tabs: {
        get: async (id) => ({ id, url: "https://example.com/article" }),
        query: async () => [{ id: 7, url: "https://example.com/article" }],
        sendMessage: async () => ({ ok: true }),
        onRemoved: { addListener: () => {} },
        onUpdated: { addListener: (fn) => (updatedHandler = fn) },
      },
      action: {
        setBadgeText: async () => {},
        setBadgeBackgroundColor: async () => {},
      },
      webRequest: {
        onBeforeRequest: { addListener: () => {} },
      },
    };
    const ctx = {
      chrome,
      fetch: fetchImpl,
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      URL,
      URLSearchParams,
      AbortController,
      AbortSignal,
      Headers,
      Request,
      Response,
      TextDecoder,
      TextEncoder,
      performance,
      crypto,
      atob,
      btoa,
    };
    runInNewContext(swCode, ctx);
    const send = (msg, sender) =>
      new Promise((resolve) => {
        messageHandler(msg, sender, resolve);
      });
    return { send, runtimeMessages, triggerTabUpdated: (id, change) => updatedHandler?.(id, change) };
  }

  const mockFetch = async (url, init) => {
    if (String(url).includes("edge.microsoft.com/translate/translatetext")) {
      const arr = JSON.parse(String(init?.body || "[]"));
      return new Response(
        JSON.stringify(arr.map((t) => ({ translations: [{ text: `译:${t}`, to: "zh-Hans" }] }))),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    throw new Error("unexpected url " + url);
  };

  const contentSender = { tab: { id: 7, incognito:false }, frameId: 0, documentId: "doc-abc", url: "https://example.com/article" };
  const internalSender = { url: "chrome-extension://pansub-test/popup.html" };

  // Boot SW #1: initialize rules & grant
  const sw1 = bootWorker(mockFetch);
  const rulesRes = await sw1.send(
    { type: "GET_PAGE_TRANSLATION_RULES", url: "https://example.com/article", userInitiated: true },
    contentSender
  );
  assert.equal(rulesRes.ok, true);
  assert.equal(rulesRes.hasCreds, true);
  assert.equal(rulesRes.engineKey, "microsoft:microsoft-edge-translate");
  assert.ok(Array.isArray(sessionStore["pansub:webgrants"]), "grants must be persisted to storage.session");

  // Content script can emit [web] DEBUG_LOG even with no video session active
  const dbgRes = await sw1.send(
    { type: "DEBUG_LOG", scope: "web", level: "info", msg: "扫描完成: 共 3 段待译" },
    contentSender
  );
  assert.equal(dbgRes.ok, true);

  // Simulate MV3 Service Worker suspension & cold restart (SW #2!)
  const sw2 = bootWorker(mockFetch);
  const batchRes = await sw2.send(
    { type: "TRANSLATE_PAGE_BATCH", items: [{ id: 0, text: "Hello after restart" }] },
    contentSender
  );
  assert.equal(batchRes.ok, true, "batch must succeed after SW restart via restored grant");
  assert.deepEqual(JSON.parse(JSON.stringify(batchRes.items)), [{ id: 0, zh: "译:Hello after restart" }]);

  // Verify same-origin SPA navigation (e.g. x.com pushState) preserves grant, while cross-origin revokes it
  const xSender = { tab: { id: 9 }, frameId: 0, documentId: "doc-x-1", url: "https://x.com/home" };
  const xRules = await sw2.send(
    { type: "GET_PAGE_TRANSLATION_RULES", url: "https://x.com/home", userInitiated: true },
    xSender
  );
  assert.equal(xRules.ok, true);
  assert.match(xRules.rule?.selector || "", /tweetText/);

  sw2.triggerTabUpdated(9, { status: "loading", url: "https://x.com/sama/status/123456" });
  const afterSpa = await sw2.send(
    { type: "TRANSLATE_PAGE_BATCH", items: [{ id: 0, text: "New tweet in SPA thread" }] },
    xSender
  );
  assert.equal(afterSpa.ok, true, "same-origin X SPA route change must NOT revoke active grant");

  sw2.triggerTabUpdated(9, { status: "loading", url: "https://evil.example/phish" });
  const afterCrossOrigin = await sw2.send(
    { type: "TRANSLATE_PAGE_BATCH", items: [{ id: 0, text: "Cross-origin must fail" }] },
    xSender
  );
  assert.equal(afterCrossOrigin.ok, false, "cross-origin navigation must revoke grant");

  // Verify [web] debug logs were captured and restored
  const logsRes = await sw2.send({ type: "GET_DEBUG_LOGS", tabId: 7 }, internalSender);
  const webLogs = (logsRes.logs || []).filter((l) => l.scope === "web").map((l) => l.msg);
  assert.ok(webLogs.some((m) => m.includes("初始化网页翻译")), `missing init log: ${JSON.stringify(webLogs)}`);
  assert.ok(webLogs.some((m) => m.includes("扫描完成")), `missing content scan log: ${JSON.stringify(webLogs)}`);
  assert.ok(webLogs.some((m) => m.includes("网页翻译完成")), `missing batch ok log: ${JSON.stringify(webLogs)}`);
});

test("Playwright E2E: multi-article translation, inline loading spinner (zero layout shift), YouTube line-break alignment, cache & retry", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));

  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html>
      <html>
        <head><style>
          body { margin: 20px; font: 16px/1.6 system-ui, sans-serif; background: #111; color: #eee; }
          article { margin-bottom: 24px; }
          #content-text { white-space: pre-wrap; display: block; margin-top: 16px; }
        </style></head>
        <body>
          <h1>Breaking AI Systems Update</h1>
          <article id="a1"><h3 class="author">@Victor-tl4dk</h3><p id="p1">First article paragraph about real-time translation.</p></article>
          <article id="a2"><p id="p2">Second article paragraph that must NOT be skipped.</p></article>
          <article id="a3"><p id="p3">- Okay Skydive, we're done for today.<br>- I'm sorry, Dave. I'm afraid I can't do that.</p></article>
        </body>
      </html>`,
    })
  );

  await page.goto("https://example.com/feed");
  await page.evaluate(() => {
    window.__batchCalls = [];
    window.__webLogs = [];
    window.__pendingResolvers = [];
    window.__failNextBatch = false;
    window.__engineKey = "google:google-translate";
    window.chrome ||= {};
    window.chrome.runtime = {
      id: "test-web",
      onMessage: { addListener: (fn) => (window.__onMsg = fn) },
      sendMessage: (msg) => {
        if (msg.type === "DEBUG_LOG") {
          window.__webLogs.push(msg);
          return Promise.resolve({ ok: true });
        }
        if (msg.type === "GET_PAGE_TRANSLATION_RULES") {
          return Promise.resolve({ ok: true, rule: null, hasCreds: true, engineKey: window.__engineKey });
        }
        if (msg.type === "STOP_PAGE_TRANSLATE") {
          return Promise.resolve({ ok: true });
        }
        if (msg.type === "TRANSLATE_PAGE_BATCH") {
          window.__batchCalls.push(msg.items);
          return new Promise((resolve) => {
            window.__pendingResolvers.push(() => {
              if (window.__failNextBatch) {
                window.__failNextBatch = false;
                resolve({ ok: false, error: "服务端内部错误 (HTTP 500)" });
                return;
              }
              resolve({
                ok: true,
                items: msg.items.map((it) => ({
                  id: it.id,
                  zh: it.text
                    .split("\n")
                    .map((line) => `中文(${window.__engineKey.split(":")[0]}): ${line}`)
                    .join("\n"),
                })),
              });
            });
          });
        }
        return Promise.resolve({ ok: true });
      },
    };
  });

  for (const script of manifest.content_scripts) {
    for (const file of script.js) await page.addScriptTag({ path: distPath(file) });
  }

  // Record paragraph height BEFORE toggling translation
  const heightBefore = await page.locator("#p1").evaluate((el) => el.getBoundingClientRect().height);

  // Trigger webpage translation
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        window.__onMsg({ type: "TOGGLE_PAGE_TRANSLATE" }, {}, resolve);
      })
  );

  // Wait until loading spinner appears and batch is in-flight
  await page.waitForFunction(() => window.__pendingResolvers.length > 0);
  const loadingState = await page.evaluate(() => {
    const p1 = document.getElementById("p1");
    const tag = p1.querySelector("pansub-web-trans");
    const cs = tag ? getComputedStyle(tag) : null;
    return {
      isLoading: tag?.getAttribute("data-loading"),
      display: cs?.display,
      text: tag?.textContent,
      heightDuringLoad: p1.getBoundingClientRect().height,
      batchItemCount: window.__batchCalls[0]?.length || 0,
    };
  });

  // 1. Inline spinner right at the end of source text — ZERO vertical layout jump!
  assert.equal(loadingState.isLoading, "1");
  assert.equal(loadingState.display, "inline-block");
  assert.equal(loadingState.text, "");
  assert.ok(
    Math.abs(loadingState.heightDuringLoad - heightBefore) <= 2,
    `loading spinner caused vertical jump: before=${heightBefore}, during=${loadingState.heightDuringLoad}`
  );
  // 2. ALL 3 articles + h1 collected (NOT just article #1!)
  assert.equal(loadingState.batchItemCount, 4, "must collect h1 + all 3 articles");

  // Resolve in-flight translation batch
  await page.evaluate(() => {
    while (window.__pendingResolvers.length) window.__pendingResolvers.shift()();
  });

  await page.waitForFunction(() => document.querySelectorAll("pansub-web-trans .pansub-wt-inner").length === 4);

  const afterState = await page.evaluate(() => {
    const p1 = document.getElementById("p1");
    const p2 = document.getElementById("p2");
    const p3 = document.getElementById("p3");
    const t1 = p1.querySelector("pansub-web-trans");
    const t2 = p2.querySelector("pansub-web-trans");
    const t3 = p3.querySelector("pansub-web-trans");
    return {
      t1Display: getComputedStyle(t1).display,
      t1Text: t1.textContent,
      t2Text: t2.textContent,
      t3Text: t3.textContent,
      t3WhiteSpace: getComputedStyle(t3).whiteSpace,
      heightAfter: p1.getBoundingClientRect().height,
      p3SourceSent: window.__batchCalls[0].find((x) => x.text.includes("Skydive"))?.text,
    };
  });

  // After translation completes, switches to aligned block below source text!
  assert.equal(afterState.t1Display, "block");
  assert.ok(afterState.heightAfter > heightBefore + 10);
  assert.match(afterState.t2Text, /Second article paragraph/);
  // Line breaks from <br> preserved 1-to-1!
  assert.equal(afterState.p3SourceSent, "- Okay Skydive, we're done for today.\n- I'm sorry, Dave. I'm afraid I can't do that.");
  assert.equal(afterState.t3WhiteSpace, "pre-line");
  assert.ok(afterState.t3Text.includes("\n"), "translated multi-line block must preserve newline alignment");

  // 3. Toggle OFF -> Toggle ON with same engine: 0 extra API calls (instant cache restore!)
  const callsBeforeReToggle = await page.evaluate(() => window.__batchCalls.length);
  await page.evaluate(() => new Promise((r) => window.__onMsg({ type: "TOGGLE_PAGE_TRANSLATE" }, {}, r)));
  assert.equal(await page.locator("pansub-web-trans").count(), 0);

  await page.evaluate(() => new Promise((r) => window.__onMsg({ type: "TOGGLE_PAGE_TRANSLATE" }, {}, r)));
  assert.equal(await page.locator("pansub-web-trans .pansub-wt-inner").count(), 4);
  assert.equal(await page.evaluate(() => window.__batchCalls.length), callsBeforeReToggle, "must restore from memory cache with 0 API calls");

  // 4. Switch engine -> cache invalidates -> fail once -> click retry -> succeeds with new engine!
  await page.evaluate(() => {
    window.__engineKey = "openai:gpt-6.1-terra";
    window.__failNextBatch = true;
  });
  await page.evaluate(() => new Promise((r) => window.__onMsg({ type: "TOGGLE_PAGE_TRANSLATE" }, {}, r)));
  await page.evaluate(() => new Promise((r) => window.__onMsg({ type: "TOGGLE_PAGE_TRANSLATE" }, {}, r)));
  await page.waitForFunction(() => window.__pendingResolvers.length > 0);
  await page.evaluate(() => {
    while (window.__pendingResolvers.length) window.__pendingResolvers.shift()();
  });
  await page.waitForFunction(() => document.querySelectorAll('pansub-web-trans[data-err="1"]').length === 4);

  // Trusted click on #p1 error tag retries and renders the new OpenAI engine result
  await page.locator('#p1 pansub-web-trans[data-err="1"]').click();
  await page.waitForFunction(() => window.__pendingResolvers.length > 0);
  await page.evaluate(() => {
    while (window.__pendingResolvers.length) window.__pendingResolvers.shift()();
  });
  await page.waitForFunction(() => document.querySelector("#p1 pansub-web-trans .pansub-wt-inner")?.textContent?.includes("openai"));
  const retriedText = await page.locator("#p1 pansub-web-trans").textContent();
  assert.match(retriedText, /中文\(openai\):/);
});

test("LLM webpage batch sets json_object, salvages truncated JSON, and auto-retries missing tweet IDs", async (t) => {
  const { translateWebpageBatchWithCloudAPI } = await import("../src/engine/translator.ts");
  const prevFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = prevFetch;
  });

  const bodies = [];
  let call = 0;
  globalThis.fetch = async (url, init) => {
    call++;
    assert.equal(String(url), "https://api.openai.com/v1/chat/completions");
    bodies.push(JSON.parse(String(init.body)));
    if (call === 1) {
      // Truncated JSON missing item id=1 (common when tweets have quotes/emojis or hit token edge)
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"items":[{"id":0,"t":"第一条推文"},{"id":1,"t":"被截断了' } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    // Second call automatically retries ONLY the missing item id=1!
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: '{"items":[{"id":1,"t":"补齐的第二条推文"}]}' } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  const res = await translateWebpageBatchWithCloudAPI({
    items: [
      { id: 0, text: 'First tweet with "quotes" 🚀' },
      { id: 1, text: "Second tweet that got truncated" },
    ],
    config: {
      translationPreset: "openai",
      translationBaseUrl: "https://api.openai.com/v1",
      translationModel: "gpt-6-luna",
      translationApiKey: "sk-test",
    },
  });

  assert.equal(call, 2, "must automatically retry missing item id=1 once");
  assert.deepEqual(bodies[0].response_format, { type: "json_object" });
  assert.deepEqual(JSON.parse(bodies[1].messages[1].content).items, [
    { id: 1, text: "Second tweet that got truncated" },
  ]);
  assert.deepEqual(res.items, [
    { id: 0, zh: "第一条推文" },
    { id: 1, zh: "补齐的第二条推文" },
  ]);
});

test("Playwright E2E (X/Twitter): skips mention+link-only tweets, re-translates Show More expansion, and auto-recovers HTTP 429", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));

  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html>
      <html>
        <head><style>body { margin: 20px; font: 15px/1.5 system-ui; background: #000; color: #e7e9ea; }</style></head>
        <body>
          <article>
            <div data-testid="tweetText" id="t-mention-only">@elonmusk @sama #AI https://t.co/xyz123</div>
          </article>
          <article>
            <div data-testid="tweetText" id="t-expand"><span>Short preview of a long post...</span></div>
          </article>
        </body>
      </html>`,
    })
  );

  await page.goto("https://x.com/home");
  await page.evaluate(() => {
    window.__batches = [];
    window.__failFirst429 = true;
    window.chrome ||= {};
    window.chrome.runtime = {
      id: "test-x",
      onMessage: { addListener: (fn) => (window.__onMsg = fn) },
      sendMessage: (msg) => {
        if (msg.type === "DEBUG_LOG" || msg.type === "STOP_PAGE_TRANSLATE") return Promise.resolve({ ok: true });
        if (msg.type === "GET_PAGE_TRANSLATION_RULES") {
          return Promise.resolve({
            ok: true,
            rule: { pattern: "://x.com/, ://twitter.com/", selector: '[data-testid="tweetText"]' },
            hasCreds: true,
            engineKey: "openai:gpt-6-luna",
          });
        }
        if (msg.type === "TRANSLATE_PAGE_BATCH") {
          window.__batches.push(msg.items);
          if (window.__failFirst429) {
            window.__failFirst429 = false;
            return Promise.resolve({ ok: false, error: "HTTP 429: rate limit" });
          }
          return Promise.resolve({
            ok: true,
            items: msg.items.map((it) => ({ id: it.id, zh: `译:${it.text}` })),
          });
        }
        return Promise.resolve({ ok: true });
      },
    };
  });

  for (const script of manifest.content_scripts) {
    for (const file of script.js) await page.addScriptTag({ path: distPath(file) });
  }

  await page.evaluate(() => new Promise((r) => window.__onMsg({ type: "TOGGLE_PAGE_TRANSLATE" }, {}, r)));

  // Wait for automatic 429 retry (~2.2s) to succeed without showing red error text
  await page.waitForFunction(() => document.querySelector("#t-expand pansub-web-trans .pansub-wt-inner")?.textContent?.includes("Short preview"));
  assert.equal(await page.locator("#t-mention-only pansub-web-trans").count(), 0, "mention+link-only tweet must be skipped");

  // Simulate X "Show more" expanding text inside the existing [data-testid="tweetText"]
  await page.evaluate(() => {
    document.querySelector("#t-expand span").textContent = "Short preview of a long post with full expanded explanation now visible.";
  });
  await page.waitForFunction(() =>
    document.querySelector("#t-expand pansub-web-trans .pansub-wt-inner")?.textContent?.includes("full expanded explanation")
  );
});
