import type { ChannelAdapter } from "#channel/adapter.js";

export const HTTP_ADAPTER_KIND = "http";

export const HTTP_ADAPTER: ChannelAdapter = {
  kind: HTTP_ADAPTER_KIND,
};

export async function parseResponseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}
