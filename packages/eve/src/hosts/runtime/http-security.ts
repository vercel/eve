import type { SessionAuthContext } from "#shared/session-types.js";
import type { AuthorizedCaller } from "./fetch-handler.js";

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();
const INTERNAL_URI_SCHEMES = new Set([
  "eve-blob:",
  "eve-url:",
  "eve-sandbox:",
  "eve-chat-sdk-file:",
]);
const SAFE_MEDIA_TYPE_PATTERN = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const LEADING_SCHEME_PATTERN = /^\s*([a-z][a-z\d+.-]*:)/i;

export class PayloadTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number, message = "Request body exceeds size limit.") {
    super(message);
    this.name = "PayloadTooLargeError";
    this.maxBytes = maxBytes;
  }
}

export async function readLimitedBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const lengthHeader = request.headers.get("content-length");
  if (lengthHeader !== null) {
    const parsedLength = Number(lengthHeader);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
  }
  if (request.body === null) {
    const buf = new Uint8Array(await request.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new PayloadTooLargeError(maxBytes);
    return buf;
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new PayloadTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function readLimitedText(request: Request, maxBytes: number): Promise<string> {
  const bytes = await readLimitedBytes(request, maxBytes);
  return utf8Decoder.decode(bytes);
}

export async function readLimitedJsonObject(
  request: Request,
  maxBytes: number,
): Promise<
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false; readonly status: 400 | 413; readonly error: string }
> {
  let text: string;
  try {
    text = await readLimitedText(request, maxBytes);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return { error: "Request body exceeds size limit.", ok: false, status: 413 };
    }
    return { error: "Failed to read request body.", ok: false, status: 400 };
  }
  if (text.trim().length === 0) return { body: {}, ok: true };
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "Request body must be a JSON object.", ok: false, status: 400 };
    }
    return { body: parsed as Record<string, unknown>, ok: true };
  } catch {
    return { error: "Invalid JSON request body.", ok: false, status: 400 };
  }
}

export function callerToSessionAuth(caller: AuthorizedCaller): SessionAuthContext {
  return {
    attributes: {
      ...(caller.metadata !== undefined && caller.metadata),
      ...(caller.name !== undefined && { name: caller.name }),
    },
    authenticator: "runtime",
    principalId: caller.id,
    principalType: "user",
    subject: caller.id,
  };
}

export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest("SHA-256", utf8Encoder.encode(a)),
    crypto.subtle.digest("SHA-256", utf8Encoder.encode(b)),
  ]);
  const bytesA = new Uint8Array(digestA);
  const bytesB = new Uint8Array(digestB);
  let diff = bytesA.byteLength ^ bytesB.byteLength;
  for (let i = 0; i < bytesA.byteLength; i += 1) {
    diff |= bytesA[i]! ^ bytesB[i]!;
  }
  return diff === 0;
}

export function hasForbiddenInternalUriScheme(raw: string): boolean {
  const match = LEADING_SCHEME_PATTERN.exec(raw);
  const protocol = match?.[1]?.toLowerCase();
  return protocol !== undefined && INTERNAL_URI_SCHEMES.has(protocol);
}

export function sanitizeMediaType(raw: string | undefined): string {
  if (raw === undefined) return "application/octet-stream";
  const base = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  return SAFE_MEDIA_TYPE_PATTERN.test(base) ? base : "application/octet-stream";
}
