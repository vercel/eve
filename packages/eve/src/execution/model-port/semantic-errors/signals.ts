import { walkCauseChain } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";

export interface ErrorLink {
  readonly name?: string;
  readonly message: string;
  readonly code?: string;
  readonly statusCode?: number;
  readonly type?: string;
  readonly ownType?: string;
  readonly hint?: string;
  readonly bodyMessage?: string;
  readonly bodies?: readonly unknown[];
  readonly responseBody?: string;
  readonly generationId?: string;
  readonly isRetryable?: boolean;
  readonly hasRequestBody?: boolean;
}

export interface ErrorSignals {
  readonly chain: readonly ErrorLink[];
}

export function extractErrorSignals(error: unknown): ErrorSignals {
  const chain: ErrorLink[] = [];
  for (const candidate of walkCauseChain(error)) {
    if (!isObject(candidate)) continue;
    const responseBody =
      typeof candidate.responseBody === "string" && candidate.responseBody.length > 0
        ? candidate.responseBody
        : undefined;
    const bodies = readProviderErrorBodies(candidate, responseBody);
    const link: { -readonly [Key in keyof ErrorLink]: ErrorLink[Key] } = {
      message: typeof candidate.message === "string" ? candidate.message : "",
    };
    if (typeof candidate.name === "string" && candidate.name.length > 0) link.name = candidate.name;
    const code = readErrorField(candidate, bodies, "code");
    if (code !== undefined) link.code = code;
    if (typeof candidate.statusCode === "number") link.statusCode = candidate.statusCode;
    if (typeof candidate.type === "string" && candidate.type.length > 0) {
      link.ownType = candidate.type;
    }
    const type = readErrorField(candidate, bodies, "type");
    if (type !== undefined) link.type = type;
    const bodyMessage = bodies.map((body) => readBodyField(body, "message")).find(Boolean);
    if (bodyMessage !== undefined) link.bodyMessage = bodyMessage;
    if (typeof candidate.hint === "string" && candidate.hint.length > 0) link.hint = candidate.hint;
    if (bodies.length > 0) link.bodies = bodies;
    if (responseBody !== undefined) link.responseBody = responseBody;
    if (typeof candidate.generationId === "string" && candidate.generationId.length > 0) {
      link.generationId = candidate.generationId;
    }
    if (candidate.isRetryable === true) link.isRetryable = true;
    if (isObject(candidate.requestBodyValues)) link.hasRequestBody = true;
    chain.push(link);
  }
  return { chain };
}

function readProviderErrorBodies(
  candidate: Record<string, unknown>,
  responseBody: string | undefined,
): readonly unknown[] {
  const bodies: unknown[] = [];
  if (candidate.data !== undefined) bodies.push(candidate.data);
  if (responseBody !== undefined) {
    try {
      bodies.push(JSON.parse(responseBody));
    } catch {
      return bodies;
    }
  }
  return bodies;
}

function readErrorField(
  candidate: Record<string, unknown>,
  bodies: readonly unknown[],
  field: "code" | "type",
): string | undefined {
  const own = candidate[field];
  if (typeof own === "string" && own.length > 0) return own;
  for (const body of bodies) {
    const value = readBodyField(body, field);
    if (value !== undefined) return value;
  }
  return undefined;
}

function readBodyField(value: unknown, field: "code" | "message" | "type"): string | undefined {
  if (!isObject(value)) return undefined;
  const nestedError = isObject(value.error)
    ? value.error
    : isObject(value.response) && isObject(value.response.error)
      ? value.response.error
      : undefined;
  if (nestedError !== undefined && typeof nestedError[field] === "string") {
    const nested = nestedError[field];
    return nested.length > 0 ? nested : undefined;
  }
  const top = value[field];
  return typeof top === "string" && top.length > 0 ? top : undefined;
}
