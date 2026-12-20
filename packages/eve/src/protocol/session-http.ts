import { parseJsonObject, type JsonObject } from "#shared/json.js";

export const EVE_DELIVERY_ID_HEADER = "x-eve-delivery-id";
export const EVE_SESSION_ID_HEADER = "x-eve-session-id";
export const EVE_STREAM_FORMAT_HEADER = "x-eve-stream-format";
export const EVE_STREAM_START_INDEX_HEADER = "x-eve-stream-start-index";
export const EVE_STREAM_TAIL_INDEX_HEADER = "x-eve-stream-tail-index";
export const EVE_STREAM_VERSION_HEADER = "x-eve-stream-version";
export const EVE_MESSAGE_STREAM_CONTENT_TYPE = "application/x-ndjson; charset=utf-8";
export const EVE_MESSAGE_STREAM_FORMAT = "ndjson";
export const EVE_MESSAGE_STREAM_VERSION = "27";

export const SESSION_STREAM_HEARTBEAT_MS = 10_000;
export const SESSION_STREAM_LEASE_MS = 60_000;
export const MAX_TURN_METADATA_BYTES = 65_536;

export function jsonErrorResponse(status: number, error: string): Response {
  return Response.json({ error, ok: false }, { headers: { "cache-control": "no-store" }, status });
}

export function isMultipartRequest(request: Request): boolean {
  return (request.headers.get("content-type") ?? "")
    .toLowerCase()
    .startsWith("multipart/form-data");
}

export function acceptsNdjsonStream(request: Request): boolean {
  return (request.headers.get("accept") ?? "").toLowerCase().includes("application/x-ndjson");
}

export function mergeExposeHeaders(
  existing: string | undefined,
  ...exposed: readonly string[]
): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [existing, ...exposed]) {
    if (raw === undefined) continue;
    for (const header of raw.split(",")) {
      const name = header.trim().toLowerCase();
      if (name.length === 0 || seen.has(name)) continue;
      seen.add(name);
      out.push(name);
    }
  }
  return out.join(", ");
}

export function parseIncludeTailIndexParam(url: URL): boolean {
  const raw = url.searchParams.get("includeTailIndex");
  return raw === "1" || raw === "true";
}

export function parseFollowParam(url: URL): boolean {
  const raw = url.searchParams.get("follow");
  return raw !== "0" && raw !== "false";
}

export function parseStartIndexValue(raw: string | null): number | null | undefined {
  if (raw === null || raw.length === 0) return undefined;
  const parsed = Number(raw);
  if (!/^-?\d+$/.test(raw) || !Number.isSafeInteger(parsed)) return null;
  return parsed;
}

export function parsePostStartIndex(request: Request, url: URL): number | undefined {
  const raw =
    request.headers.get(EVE_STREAM_START_INDEX_HEADER) ?? url.searchParams.get("startIndex");
  const parsed = parseStartIndexValue(raw);
  if (parsed === undefined) return 0;
  return parsed !== null && parsed >= 0 ? parsed : undefined;
}

export function parseTurnMetadataValue(
  raw: unknown,
):
  | { readonly ok: true; readonly value: JsonObject | undefined }
  | { readonly ok: false; readonly error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  let parsed: JsonObject;
  try {
    parsed = parseJsonObject(raw);
  } catch {
    return { ok: false, error: "Expected 'metadata' to be a plain JSON object." };
  }
  const serialized = JSON.stringify(parsed);
  if (
    serialized === undefined ||
    new TextEncoder().encode(serialized).byteLength > MAX_TURN_METADATA_BYTES
  ) {
    return {
      ok: false,
      error: `'metadata' must be a JSON object of at most ${MAX_TURN_METADATA_BYTES} UTF-8 bytes.`,
    };
  }
  return { ok: true, value: parsed };
}

const VALID_TURN_POLICIES = new Set<string>(["queue", "steer", "reject"]);
const ndjsonEncoder = new TextEncoder();

export function parseTurnPolicyField(
  value: unknown,
): "queue" | "steer" | "reject" | undefined | Response {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !VALID_TURN_POLICIES.has(value)) {
    return Response.json(
      {
        error: "Expected 'turnPolicy' to be one of 'queue', 'steer', or 'reject'.",
        ok: false,
      },
      { status: 400 },
    );
  }
  return value as "queue" | "steer" | "reject";
}

export function parseOutputSchemaField(value: unknown): JsonObject | undefined | Response {
  if (value === undefined) return undefined;
  try {
    return parseJsonObject(value);
  } catch {
    return Response.json(
      { error: "Expected 'outputSchema' to be a JSON Schema object.", ok: false },
      { status: 400 },
    );
  }
}

export function parseInboxField(value: unknown): string | undefined | Response {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    return Response.json(
      { error: "Expected 'inbox' to be a non-empty string.", ok: false },
      { status: 400 },
    );
  }
  return value;
}

export function emitNdjsonFrame(line: unknown): Uint8Array {
  return ndjsonEncoder.encode(`${JSON.stringify(line)}\n`);
}
