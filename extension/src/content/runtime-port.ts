export const defaultSendRuntime = (message: Record<string, unknown>): Promise<unknown> =>
  typeof chrome !== "undefined" && chrome.runtime?.sendMessage
    ? chrome.runtime.sendMessage(message)
    : Promise.resolve({});
