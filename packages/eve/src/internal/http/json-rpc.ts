export type JsonRpcId = string | number | null;

export interface JsonRpcErrorEnvelope {
  readonly error: { readonly code: number; readonly message: string; readonly data?: unknown };
  readonly id: JsonRpcId;
  readonly jsonrpc: "2.0";
}

export function jsonRpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorEnvelope {
  return {
    error: { code, message, ...(data !== undefined && { data }) },
    id,
    jsonrpc: "2.0",
  };
}

export function jsonRpcErrorResponse(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
  init?: ResponseInit,
): Response {
  return Response.json(jsonRpcError(id, code, message, data), init);
}

export function readJsonRpcId(body: unknown): JsonRpcId {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const id = Reflect.get(body, "id");
  return typeof id === "string" || typeof id === "number" ? id : null;
}

export function isJsonRpcBatch(body: unknown): boolean {
  return Array.isArray(body);
}

export function isJsonMediaType(contentType: string): boolean {
  const essence = contentType.split(";")[0]!.trim().toLowerCase();
  return essence === "application/json" || /^application\/[\w.+-]+\+json$/u.test(essence);
}
