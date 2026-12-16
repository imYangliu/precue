import { build, context } from "esbuild";
import { appendFileSync, cpSync, mkdirSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const extDir = dirname(fileURLToPath(import.meta.url));
const repoDir = resolve(extDir, "..");
const distDir = resolve(extDir, "dist");
const publicDir = resolve(extDir, "public");
const devLogDir = resolve(repoDir, ".dev-logs");
const devLogFile = resolve(devLogDir, "extension.log");
const devJsonlFile = resolve(devLogDir, "extension.jsonl");
const DEV_LOG_PORT = 18765;
const DEV_LOG_MAX_BYTES = 4 * 1024 * 1024;

const entryPoints = {
  background: resolve(extDir, "src/background/index.ts"),
  "yt-bridge": resolve(extDir, "src/content/yt-bridge.ts"),
  content: resolve(extDir, "src/content/index.tsx"),
  offscreen: resolve(extDir, "src/offscreen/index.ts"),
  "pcm-processor": resolve(extDir, "src/offscreen/worklets/pcm-processor.ts"),
  "delay-processor": resolve(extDir, "src/offscreen/worklets/delay-processor.ts"),
  popup: resolve(extDir, "src/pages/popup.ts"),
  options: resolve(extDir, "src/pages/options.ts"),
  learning: resolve(extDir, "src/pages/learning.ts"),
  traces: resolve(extDir, "src/pages/traces.ts"),
};

function copyPublicAssets() {
  mkdirSync(distDir, { recursive: true });
  cpSync(publicDir, distDir, { recursive: true });
}

const isWatch = process.argv.includes("--watch");
const reloadTabs = process.argv.includes("--reload-tabs");

function writeDevStamp() {
  writeFileSync(resolve(distDir, ".dev-reload"), JSON.stringify({ ts: Date.now(), reloadTabs }));
}

function redactDevText(text) {
  return String(text || "")
    .replace(/sk-[\w-]{5,}/gi, "sk-***")
    .replace(/\b(Bearer|Basic)\s+[\w.+/=-]+/gi, "$1 ***");
}

function appendCapped(file, line) {
  try {
    if (statSync(file).size > DEV_LOG_MAX_BYTES) writeFileSync(file, "");
  } catch {}
  appendFileSync(file, line);
}

function startDevLogServer() {
  mkdirSync(devLogDir, { recursive: true });
  const pad = (n) => String(n).padStart(2, "0");
  const server = createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Private-Network", "true");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== "POST" || req.url !== "/dev-log") {
      res.writeHead(404);
      res.end();
      return;
    }
    let body = "";
    let tooLarge = false;
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 32768) {
        tooLarge = true;
        req.destroy();
      }
    });
    req.on("end", () => {
      if (tooLarge) return;
      try {
        const entry = JSON.parse(body);
        const ts = Number(entry?.ts) || Date.now();
        const d = new Date(ts);
        const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
        let humanLine = "";
        if (entry?.kind === "trace") {
          const meta = entry.meta && typeof entry.meta === "object" ? JSON.stringify(entry.meta) : "";
          humanLine = `${clock} [TRACE][${entry.traceKind || "unknown"}:${entry.status || "ok"}] model=${entry.model || ""} ${entry.durationMs || 0}ms${entry.error ? ` err=${redactDevText(entry.error)}` : ""}${meta ? ` ${redactDevText(meta)}` : ""}\n`;
        } else {
          const tabTag = Number.isInteger(entry?.tabId) ? ` tab=${entry.tabId}` : "";
          humanLine = `${clock} [${String(entry?.level || "info").toUpperCase()}][${entry?.scope || "sys"}]${tabTag} ${redactDevText(entry?.msg)}\n`;
        }
        appendCapped(devLogFile, humanLine);
        appendCapped(devJsonlFile, redactDevText(JSON.stringify(entry)) + "\n");
      } catch {}
      res.writeHead(204);
      res.end();
    });
  });
  server.on("error", (err) => {
    console.warn(`[dev-log] 127.0.0.1:${DEV_LOG_PORT} unavailable (${err.code || err.message}), continuing without local log sink.`);
  });
  server.listen(DEV_LOG_PORT, "127.0.0.1", () => {
    console.log(`Dev log sink listening on http://127.0.0.1:${DEV_LOG_PORT}/dev-log -> .dev-logs/extension.log`);
  });
}

const commonOptions = {
  entryPoints,
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["chrome120"],
  outdir: distDir,
  jsx: "automatic",
  jsxImportSource: "preact",
  sourcemap: false,
  minifySyntax: !isWatch,
  logLevel: "info",
  define: {
    __DEV_RELOAD__: isWatch ? "true" : "false",
  },
  plugins: isWatch
    ? [
        {
          name: "dev-reload-stamp",
          setup(b) {
            b.onEnd((result) => {
              if (!result.errors.length) writeDevStamp();
            });
          },
        },
      ]
    : [],
};

if (isWatch) {
  copyPublicAssets();
  startDevLogServer();
  const ctx = await context(commonOptions);
  await ctx.watch();
  watch(publicDir, { recursive: true }, (_event, name) => {
    if (!name) {
      copyPublicAssets();
      writeDevStamp();
      return;
    }
    const src = resolve(publicDir, name);
    const dest = resolve(distDir, name);
    if (!src.startsWith(publicDir + "/") || entryPoints[name.replace(/\.js$/, "")]) return;
    try {
      cpSync(src, dest, { recursive: true });
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      rmSync(dest, { recursive: true, force: true });
    }
    writeDevStamp();
  });
  console.log(`Watching extension/src & public -> extension/dist (hot-reload ON${reloadTabs ? ", auto-reload active tab" : ""}) ...`);
} else {
  rmSync(distDir, { recursive: true, force: true });
  copyPublicAssets();
  await build(commonOptions);
}
