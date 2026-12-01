import { parseJsonBody } from "#public/channels/shared/http.js";

export interface JsonApiResponse {
  readonly body: unknown;
  readonly ok: boolean;
  readonly status: number;
}

export async function callJsonApi(input: {
  readonly body?: unknown;
  readonly fetchImpl?: typeof fetch;
  readonly headers?: Record<string, string>;
  readonly method?: string;
  readonly url: string;
}): Promise<JsonApiResponse> {
  const headers: Record<string, string> = { ...input.headers };
  let serialized: string | undefined;
  if (input.body !== undefined) {
    serialized = JSON.stringify(input.body);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["content-type"] = "application/json; charset=utf-8";
    }
  }
  const response = await (input.fetchImpl ?? fetch)(input.url, {
    ...(serialized !== undefined && { body: serialized }),
    headers,
    method: input.method ?? "POST",
  });
  return {
    body: (await parseJsonBody(response)) ?? null,
    ok: response.ok,
    status: response.status,
  };
}

export function formatApiErrorBody(body: unknown): string {
  if (typeof body === "string") return body || "empty response body";
  if (body === null || body === undefined) return "empty response body";
  try {
    return JSON.stringify(body) || "empty response body";
  } catch {
    return "unserializable response body";
  }
}
