import type { MessageScope, SwMessageType, SwRequest, SwResponse } from "../shared/protocol.ts";
import { isInternalSender, isOffscreenSender, safeError } from "./utils.ts";

export interface RpcContext {
  sender: chrome.runtime.MessageSender;
  internal: boolean;
  offscreen: boolean;
  tabId: number | undefined;
}

export type RpcHandlerResult<R> = R | Promise<R> | typeof UNHANDLED;

export const UNHANDLED = Symbol("RPC_UNHANDLED");

interface RegisteredRoute<T extends SwMessageType = SwMessageType> {
  scope: MessageScope;
  authorize?: (message: SwRequest<T>, ctx: RpcContext) => boolean;
  failureMessage?: string;
  handler: (message: SwRequest<T>, ctx: RpcContext) => RpcHandlerResult<SwResponse<T>>;
}

/**
 * Declarative, typed Service Worker RPC router.
 * Enforces both coarse sender scope (`internal` | `content` | `offscreen` | `any`)
 * and optional per-route ownership / grant authorization policies in one place.
 */
export class RpcRouter {
  private routes = new Map<SwMessageType, RegisteredRoute>();

  register<T extends SwMessageType>(
    type: T,
    options: {
      scope: MessageScope;
      authorize?: (message: SwRequest<T>, ctx: RpcContext) => boolean;
      failureMessage?: string;
      handler: (message: SwRequest<T>, ctx: RpcContext) => RpcHandlerResult<SwResponse<T>>;
    }
  ): this {
    this.routes.set(type, options as unknown as RegisteredRoute);
    return this;
  }

  canAccess(scope: MessageScope, sender: chrome.runtime.MessageSender): boolean {
    const internal = isInternalSender(sender);
    const offscreen = isOffscreenSender(sender);
    const validContent = !internal && sender.frameId != null && Boolean(sender.tab);
    switch (scope) {
      case "internal":
        return internal;
      case "offscreen":
        return offscreen;
      case "content":
        return validContent;
      case "any":
        return internal || validContent;
    }
  }

  dispatch(
    message: { type?: string } & Record<string, unknown>,
    sender: chrome.runtime.MessageSender,
    tabId: number | undefined,
    sendResponse: (response?: unknown) => void
  ): boolean {
    const type = message?.type as SwMessageType | undefined;
    if (!type) return false;
    const route = this.routes.get(type);
    if (!route) return false;
    if (!this.canAccess(route.scope, sender)) return false;

    const ctx: RpcContext = {
      sender,
      internal: isInternalSender(sender),
      offscreen: isOffscreenSender(sender),
      tabId,
    };

    if (route.authorize && !route.authorize(message as SwRequest, ctx)) return false;

    try {
      const result = route.handler(message as SwRequest, ctx);
      if (result === UNHANDLED) return false;
      if (result && typeof (result as Promise<unknown>).then === "function") {
        (result as Promise<unknown>).then(
          (val) => sendResponse(val === UNHANDLED ? undefined : val),
          (err) => {
            const safe = safeError(err, route.failureMessage);
            const { status, retryAfterMs, limitType } = err || {};
            sendResponse({ ok: false, error: safe, ...(Number.isInteger(status) ? {status, retryAfterMs, limitType} : {}) });
          }
        );
        return true;
      }
      if (result !== undefined) {
        sendResponse(result);
      }
      return false;
    } catch (err) {
      const safe = safeError(err, route.failureMessage);
      sendResponse({ ok: false, error: safe });
      return false;
    }
  }
}
