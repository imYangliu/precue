import { configDelta, ConfigError, subscribeConfigChanges } from "../shared/config-store.ts";
import { sendRuntime, type SwRequest } from "../shared/protocol.ts";
import type { ConfigStore } from "../shared/types.ts";

async function write(request: SwRequest<"CONFIG_WRITE">) {
  const response = await sendRuntime<"CONFIG_WRITE">(request).catch((cause) => {
    throw new ConfigError("storage", "无法连接配置服务，请重试。", cause);
  });
  if (!response?.ok) throw new ConfigError(response?.kind ?? "storage", response?.error || "无法保存配置");
  return response;
}

export const configClient = {
  subscribe: subscribeConfigChanges,
  loadWithMetadata: () => sendRuntime<"CONFIG_READ">({ type: "CONFIG_READ" }),
  load: async () => (await sendRuntime<"CONFIG_READ">({ type: "CONFIG_READ" })).store,
  reset: () => write({ type: "CONFIG_WRITE", reset: true }),
  patch(base: ConfigStore, next: ConfigStore, options: { tabId?: number; backendToken?: string } = {}) {
    const delta = configDelta(base, next);
    const endpoints = Object.fromEntries(
      Object.keys(delta.providers ?? {}).map((name) => [
        name,
        base.providers[name as keyof ConfigStore["providers"]].baseUrl,
      ])
    );
    return write({ type: "CONFIG_WRITE", delta, endpoints, ...options });
  },
};
