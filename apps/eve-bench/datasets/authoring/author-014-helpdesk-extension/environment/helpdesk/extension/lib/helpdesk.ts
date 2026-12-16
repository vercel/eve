import extension from "../extension.js";

export async function helpdesk(path: string, init: RequestInit = {}): Promise<unknown> {
  const { baseUrl, token } = extension.config;
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(new URL(path, baseUrl), { ...init, headers });
  if (!response.ok) throw new Error(`Helpdesk request failed with ${response.status}.`);
  return response.status === 204 ? null : response.json();
}

export function queuePath(path: string): string {
  return `/v1/queues/${encodeURIComponent(extension.config.queue)}${path}`;
}
