/**
 * Serializable subset of H3/Nitro CORS options supported by channel routes.
 *
 * Function and RegExp origins are intentionally excluded because channel
 * definitions are compiled into JSON artifacts and virtual Nitro handlers.
 */
export interface ChannelCorsOptions {
  /**
   * Allowed request origins. Omit or pass `"*"` for all origins, pass
   * `"null"` for the literal `null` origin, or pass one exact origin or an array of exact origins.
   */
  readonly origin?: string | readonly string[];
  /** Methods emitted on preflight responses. Omit or pass `"*"` for all methods. */
  readonly methods?: "*" | readonly string[];
  /**
   * Request headers emitted on preflight responses. Omit or pass `"*"` to
   * allow requested headers.
   */
  readonly allowHeaders?: "*" | readonly string[];
  /** Response headers exposed to browser callers. Omit or pass `"*"` for all headers. */
  readonly exposeHeaders?: "*" | readonly string[];
  /** Whether to emit `access-control-allow-credentials: true`. */
  readonly credentials?: boolean;
  /** Max age, in seconds, emitted on preflight responses. */
  readonly maxAge?: string | number | false;
  /** Preflight response customization. */
  readonly preflight?: {
    readonly statusCode?: number;
  };
}

/**
 * CORS setting for a channel's routes: `true` enables CORS with default options, `false` disables it,
 * and a {@link ChannelCorsOptions} object configures it explicitly.
 */
export type ChannelCors = boolean | ChannelCorsOptions;

export interface NormalizedChannelCorsOptions {
  readonly origin?: "*" | "null" | readonly string[];
  readonly methods?: "*" | readonly string[];
  readonly allowHeaders?: "*" | readonly string[];
  readonly exposeHeaders?: "*" | readonly string[];
  readonly credentials?: boolean;
  readonly maxAge?: string | false;
  readonly preflight?: {
    readonly statusCode?: number;
  };
}

export function normalizeChannelCors(
  cors: ChannelCors | undefined,
): NormalizedChannelCorsOptions | undefined {
  if (cors === undefined || cors === false) {
    return undefined;
  }

  if (cors === true) {
    return {};
  }

  if (cors === null || typeof cors !== "object" || Array.isArray(cors)) {
    throw new Error("Expected channel cors to be a boolean or a serializable CORS options object.");
  }

  assertSupportedCorsKeys(cors);
  const normalized: MutableNormalizedChannelCorsOptions = {};

  if (cors.origin !== undefined) {
    normalized.origin = normalizeOrigin(cors.origin);
  }
  if (cors.methods !== undefined) {
    normalized.methods = normalizeWildcardOrStringList(cors.methods, "methods");
  }
  if (cors.allowHeaders !== undefined) {
    normalized.allowHeaders = normalizeWildcardOrStringList(cors.allowHeaders, "allowHeaders");
  }
  if (cors.exposeHeaders !== undefined) {
    normalized.exposeHeaders = normalizeWildcardOrStringList(cors.exposeHeaders, "exposeHeaders");
  }
  if (cors.credentials !== undefined) {
    if (typeof cors.credentials !== "boolean") {
      throw new Error("Expected channel cors.credentials to be a boolean.");
    }
    normalized.credentials = cors.credentials;
  }
  if (cors.maxAge !== undefined) {
    normalized.maxAge = normalizeMaxAge(cors.maxAge);
  }
  if (cors.preflight !== undefined) {
    normalized.preflight = normalizePreflight(cors.preflight);
  }

  return normalized;
}

const SUPPORTED_CORS_KEYS: ReadonlySet<string> = new Set([
  "origin",
  "methods",
  "allowHeaders",
  "exposeHeaders",
  "credentials",
  "maxAge",
  "preflight",
] satisfies (keyof ChannelCorsOptions)[]);

const RENAMED_CORS_KEYS: Readonly<Record<string, string>> = {
  allowedHeaders: "allowHeaders",
  exposedHeaders: "exposeHeaders",
  preflightStatus: "preflight.statusCode",
};

function assertSupportedCorsKeys(cors: object): void {
  for (const key of Object.keys(cors)) {
    if (SUPPORTED_CORS_KEYS.has(key)) continue;
    const renamed = Object.hasOwn(RENAMED_CORS_KEYS, key) ? RENAMED_CORS_KEYS[key] : undefined;
    throw new Error(
      renamed === undefined
        ? `Unknown channel cors option "${key}". Supported options: ${[...SUPPORTED_CORS_KEYS].join(", ")}.`
        : `The channel cors option "${key}" is no longer supported. Use "${renamed}".`,
    );
  }
}

type MutableNormalizedChannelCorsOptions = {
  -readonly [K in keyof NormalizedChannelCorsOptions]: NormalizedChannelCorsOptions[K];
};

function normalizeOrigin(origin: ChannelCorsOptions["origin"]): "*" | "null" | readonly string[] {
  if (origin === "*" || origin === "null") {
    return origin;
  }

  if (typeof origin === "string" && origin.length > 0) return [origin];
  if (!Array.isArray(origin)) {
    throw new Error(
      "Expected channel cors.origin to be a non-empty origin string or an array of origins.",
    );
  }

  return origin.map((entry) => {
    if (typeof entry !== "string" || entry.length === 0) {
      throw new Error("Expected channel cors.origin entries to be non-empty strings.");
    }
    return entry;
  });
}

function normalizeWildcardOrStringList(
  value: "*" | readonly string[],
  label: "allowHeaders" | "exposeHeaders" | "methods",
): "*" | readonly string[] {
  if (value === "*") {
    return value;
  }

  if (!Array.isArray(value)) {
    throw new Error(`Expected channel cors.${label} to be "*" or an array of strings.`);
  }

  return value.map((entry) => {
    if (typeof entry !== "string" || entry.length === 0) {
      throw new Error(`Expected channel cors.${label} entries to be non-empty strings.`);
    }
    return entry;
  });
}

function normalizeMaxAge(maxAge: ChannelCorsOptions["maxAge"]): string | false {
  if (maxAge === false) {
    return false;
  }

  if (typeof maxAge === "number") {
    if (!Number.isFinite(maxAge) || maxAge < 0) {
      throw new Error("Expected channel cors.maxAge to be a non-negative finite number.");
    }
    return String(maxAge);
  }

  if (typeof maxAge === "string" && maxAge.length > 0) {
    return maxAge;
  }

  throw new Error("Expected channel cors.maxAge to be false, a string, or a number.");
}

function normalizePreflight(
  preflight: ChannelCorsOptions["preflight"],
): NormalizedChannelCorsOptions["preflight"] {
  if (preflight === null || typeof preflight !== "object" || Array.isArray(preflight)) {
    throw new Error("Expected channel cors.preflight to be an object.");
  }

  const statusCode = preflight.statusCode;
  if (statusCode === undefined) {
    return {};
  }

  if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599) {
    throw new Error("Expected channel cors.preflight.statusCode to be an HTTP status code.");
  }

  return { statusCode };
}

export function isChannelCorsPreflightRequest(request: Request): boolean {
  return (
    request.method.toUpperCase() === "OPTIONS" &&
    Boolean(request.headers.get("origin")) &&
    Boolean(request.headers.get("access-control-request-method"))
  );
}

export function buildChannelCorsHeaders(
  request: Request,
  cors: NormalizedChannelCorsOptions,
): Headers {
  const headers = new Headers();
  const origin = request.headers.get("origin");
  if (cors.origin === undefined || cors.origin === "*") {
    headers.set("access-control-allow-origin", "*");
  } else {
    headers.append("vary", "Origin");
    const matched =
      cors.origin === "null" ? origin === "null" : origin !== null && cors.origin.includes(origin);
    if (matched && origin !== null) {
      headers.set("access-control-allow-origin", origin);
      if (origin !== "null" && cors.credentials === true) {
        headers.set("access-control-allow-credentials", "true");
      }
    }
  }
  const isOptions = request.method.toUpperCase() === "OPTIONS";
  if (!isOptions) {
    if (cors.exposeHeaders === undefined || cors.exposeHeaders === "*") {
      if (cors.credentials !== true) {
        headers.set("access-control-expose-headers", "*");
      }
    } else if (cors.exposeHeaders.length > 0) {
      headers.set("access-control-expose-headers", cors.exposeHeaders.join(", "));
    }
  }
  if (isOptions) {
    if (cors.methods === undefined || cors.methods === "*") {
      if (cors.credentials === true) {
        const requestMethod = request.headers.get("access-control-request-method");
        if (requestMethod !== null && requestMethod.length > 0) {
          headers.set("access-control-allow-methods", requestMethod);
          headers.append("vary", "Access-Control-Request-Method");
        }
      } else {
        headers.set("access-control-allow-methods", "*");
      }
    } else if (cors.methods.length > 0) {
      headers.set("access-control-allow-methods", cors.methods.join(", "));
    }
    const reqHeaders = request.headers.get("access-control-request-headers");
    if (cors.allowHeaders === undefined || cors.allowHeaders === "*") {
      headers.append("vary", "Access-Control-Request-Headers");
      if (reqHeaders !== null && reqHeaders.length > 0) {
        headers.set("access-control-allow-headers", reqHeaders);
      } else if (cors.allowHeaders === "*" && cors.credentials !== true) {
        headers.set("access-control-allow-headers", "*");
      }
    } else if (cors.allowHeaders.length > 0) {
      headers.set("access-control-allow-headers", cors.allowHeaders.join(", "));
    }
    if (typeof cors.maxAge === "string") headers.set("access-control-max-age", cors.maxAge);
  }
  return headers;
}

export function applyChannelCors(
  request: Request,
  response: Response,
  cors: NormalizedChannelCorsOptions | undefined,
): Response {
  if (cors === undefined) return response;
  const merged = new Headers(response.headers);
  buildChannelCorsHeaders(request, cors).forEach((value, key) => {
    if (key.toLowerCase() === "vary") merged.append(key, value);
    else merged.set(key, value);
  });
  return new Response(response.body, {
    headers: merged,
    status: response.status,
    statusText: response.statusText,
  });
}
