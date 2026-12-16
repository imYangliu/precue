/**
 * Typed ISOLATED-world client for the MAIN-world media/caption bridge (`yt-bridge.ts`).
 * Owns a single origin-verified `window` message listener and exposes an injectable
 * BridgeTransport port so Timeline and SubtitleSession can run deterministically in Node.
 */
import {
  BRIDGE_CHANNEL,
  isBridgeFromMainMessage,
  type BridgeFromMainMessage,
  type BridgeMetaTrack,
  type BridgeToMainMessage,
} from "../shared/protocol.ts";

export type BridgeWireOut = BridgeToMainMessage & { channel: typeof BRIDGE_CHANNEL };
export type BridgeMessageHandler = (msg: BridgeFromMainMessage) => void;

export interface BridgeTransport {
  post(message: BridgeWireOut): void;
  subscribe(handler: BridgeMessageHandler): () => void;
}

export interface MemoryBridgeHandle {
  transport: BridgeTransport;
  sent: BridgeWireOut[];
  emit(msg: BridgeFromMainMessage): void;
  subscriberCount(): number;
}

/** In-memory transport for deterministic Node unit tests without DOM globals. */
export function createMemoryBridgeTransport(): MemoryBridgeHandle {
  const sent: BridgeWireOut[] = [];
  const handlers = new Set<BridgeMessageHandler>();
  return {
    sent,
    transport: {
      post(message) {
        sent.push(message);
      },
      subscribe(handler) {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
    },
    emit(msg) {
      if (!isBridgeFromMainMessage(msg)) return;
      for (const h of [...handlers]) h(msg);
    },
    subscriberCount: () => handlers.size,
  };
}

/** Browser transport using a single shared origin-validated window message listener. */
export function createWindowBridgeTransport(): BridgeTransport {
  const handlers = new Set<BridgeMessageHandler>();
  let listener: ((e: MessageEvent) => void) | null = null;

  const ensureListener = () => {
    if (listener || typeof window === "undefined") return;
    listener = (e: MessageEvent) => {
      if (e.source !== window || e.origin !== location.origin) return;
      const data = e.data;
      if (data?.channel !== BRIDGE_CHANNEL || !isBridgeFromMainMessage(data)) return;
      for (const h of [...handlers]) h(data);
    };
    window.addEventListener("message", listener);
  };

  const maybeDetach = () => {
    if (handlers.size === 0 && listener && typeof window !== "undefined") {
      window.removeEventListener("message", listener);
      listener = null;
    }
  };

  return {
    post(message) {
      if (typeof window === "undefined" || typeof location === "undefined") return;
      window.postMessage(message, location.origin);
    },
    subscribe(handler) {
      handlers.add(handler);
      ensureListener();
      return () => {
        handlers.delete(handler);
        maybeDetach();
      };
    },
  };
}

export class MainWorldBridgeClient {
  private transport: BridgeTransport;

  constructor(transport: BridgeTransport = createWindowBridgeTransport()) {
    this.transport = transport;
  }

  send(message: BridgeToMainMessage): void {
    this.transport.post({ channel: BRIDGE_CHANNEL, ...message });
  }

  probe(params: { source: string; language: string; probeBackSec?: number }): void {
    this.send({ type: "probe", ...params });
  }

  pull(params: { epoch?: number; sourceEpoch?: number; probeBackSec?: number; horizon?: number; seen?: number[] }): void {
    this.send({ type: "pull", ...params });
  }

  finishProbe(source: "native" | "mse"): void {
    this.send({ type: "finishProbe", source });
  }

  stop(): void {
    this.send({ type: "stop" });
  }

  onMessage(handler: BridgeMessageHandler): () => void {
    return this.transport.subscribe(handler);
  }

  onVideoMessage(videoId: string, handler: BridgeMessageHandler): () => void {
    return this.transport.subscribe((msg) => {
      if (msg.videoId === videoId) handler(msg);
    });
  }

  peekMeta(expectedVideoId = "", timeoutMs = 260): Promise<BridgeMetaTrack[]> {
    return new Promise((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (rows: BridgeMetaTrack[]) => {
        if (done) return;
        done = true;
        if (timer !== undefined) clearTimeout(timer);
        unsubscribe();
        resolve(rows);
      };
      const unsubscribe = this.transport.subscribe((msg) => {
        if (msg.type === "meta" && (!expectedVideoId || msg.videoId === expectedVideoId)) {
          finish(Array.isArray(msg.tracks) ? msg.tracks : []);
        }
      });
      timer = setTimeout(() => finish([]), timeoutMs);
      this.send({ type: "peekMeta" });
    });
  }
}

export const defaultBridgeClient = new MainWorldBridgeClient();
