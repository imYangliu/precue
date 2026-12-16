declare const __DEV_RELOAD__: boolean;

const DEV_LOG_URL = "http://127.0.0.1:18765/dev-log";

/**
 * Dev-only fire-and-forget log forwarder to the local `npm run watch` receiver.
 * Completely dead-code-eliminated from production builds (`__DEV_RELOAD__ === false`).
 */
export function sendDevLog(payload: Record<string, unknown>): void {
  if (typeof __DEV_RELOAD__ !== "undefined" && __DEV_RELOAD__) {
    try {
      void fetch(DEV_LOG_URL, {
        method: "POST",
        mode: "no-cors",
        body: JSON.stringify(payload),
      }).catch(() => {});
    } catch {}
  }
}
