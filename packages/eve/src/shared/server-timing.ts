import { AsyncLocalStorage } from "node:async_hooks";

const serverTimingStorage = new AsyncLocalStorage<string[]>();

export const SERVER_INSTANCE_ID = crypto.randomUUID().slice(0, 6);

export function recordServerTiming(name: string, durationMs: number, desc?: string): void {
  const entries = serverTimingStorage.getStore();
  if (entries === undefined) return;
  const suffix = desc === undefined ? "" : `;desc="${desc}"`;
  entries.push(`${name};dur=${durationMs.toFixed(1)}${suffix}`);
}

export async function withServerTiming(fn: () => Promise<Response>): Promise<Response> {
  const entries: string[] = [];
  const startedAt = performance.now();
  const response = await serverTimingStorage.run(entries, fn);
  entries.push(`total;dur=${(performance.now() - startedAt).toFixed(1)};desc="${SERVER_INSTANCE_ID}"`);
  const headers = new Headers(response.headers);
  const existing = headers.get("server-timing");
  const joined = entries.join(", ");
  headers.set("server-timing", existing ? `${existing}, ${joined}` : joined);
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}
