/**
 * Internal HTTP transport adapter & shared sanitized error parser for engine providers.
 */
export type HttpTransport = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export function resolveHttp(http?: HttpTransport): HttpTransport {
  return http || ((input, init) => globalThis.fetch(input, init));
}

export async function readHttpErrorDetail(resp: Response, maxLen = 140): Promise<string> {
  try {
    const raw = (await resp.text()).trim();
    if (!raw) return "";
    let msg = "";
    try {
      const parsed = JSON.parse(raw) as { error?: { message?: string } | string; message?: string };
      if (typeof parsed?.error === "string") msg = parsed.error;
      else if (typeof parsed?.error?.message === "string") msg = parsed.error.message;
      else if (typeof parsed?.message === "string") msg = parsed.message;
    } catch {
      if (!/^<!doctype|^<html/i.test(raw)) msg = raw;
    }
    return msg
      .replace(/sk-[\w-]{5,}/gi, "sk-***")
      .replace(/\b(Bearer|Basic)\s+[\w.+/=-]+/gi, "$1 ***")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, maxLen);
  } catch {
    return "";
  }
}
