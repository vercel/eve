/** Serializable subset of CORS options supported by channel routes. */
export interface ChannelCorsOptions {
  /** Allowed request origins (`"*"`, `"null"`, exact origin, or array of exact origins). */
  readonly origin?: string | readonly string[];
  /** Methods emitted on preflight responses (`"*"` or list). */
  readonly methods?: "*" | readonly string[];
  /** Request headers emitted on preflight responses (`"*"` or list). */
  readonly allowHeaders?: "*" | readonly string[];
  /** Response headers exposed to browser callers (`"*"` or list). */
  readonly exposeHeaders?: "*" | readonly string[];
  /** Whether to emit `access-control-allow-credentials: true`. */
  readonly credentials?: boolean;
  /** Max age, in seconds, emitted on preflight responses. */
  readonly maxAge?: string | number | false;
  /** Preflight response customization. */
  readonly preflight?: { readonly statusCode?: number };
}

/** CORS setting for a channel's routes (`boolean` or {@link ChannelCorsOptions}). */
export type ChannelCors = boolean | ChannelCorsOptions;

export interface NormalizedChannelCorsOptions {
  readonly origin?: "*" | "null" | readonly string[];
  readonly methods?: "*" | readonly string[];
  readonly allowHeaders?: "*" | readonly string[];
  readonly exposeHeaders?: "*" | readonly string[];
  readonly credentials?: boolean;
  readonly maxAge?: string | false;
  readonly preflight?: { readonly statusCode?: number };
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

export function normalizeChannelCors(
  cors: ChannelCors | undefined,
): NormalizedChannelCorsOptions | undefined {
  if (cors === undefined || cors === false) return undefined;
  if (cors === true) return {};
  if (cors === null || typeof cors !== "object" || Array.isArray(cors)) {
    throw new Error("Expected channel cors to be a boolean or a serializable CORS options object.");
  }

  for (const key of Object.keys(cors)) {
    if (SUPPORTED_CORS_KEYS.has(key)) continue;
    const renamed = Object.hasOwn(RENAMED_CORS_KEYS, key) ? RENAMED_CORS_KEYS[key] : undefined;
    throw new Error(
      renamed === undefined
        ? `Unknown channel cors option "${key}". Supported options: ${[...SUPPORTED_CORS_KEYS].join(", ")}.`
        : `The channel cors option "${key}" is no longer supported. Use "${renamed}".`,
    );
  }

  const normalized: {
    -readonly [K in keyof NormalizedChannelCorsOptions]: NormalizedChannelCorsOptions[K];
  } = {};
  if (cors.origin !== undefined) normalized.origin = normalizeOrigin(cors.origin);
  if (cors.methods !== undefined) normalized.methods = normalizeList(cors.methods, "methods");
  if (cors.allowHeaders !== undefined)
    normalized.allowHeaders = normalizeList(cors.allowHeaders, "allowHeaders");
  if (cors.exposeHeaders !== undefined)
    normalized.exposeHeaders = normalizeList(cors.exposeHeaders, "exposeHeaders");
  if (cors.credentials !== undefined) {
    if (typeof cors.credentials !== "boolean") {
      throw new Error("Expected channel cors.credentials to be a boolean.");
    }
    normalized.credentials = cors.credentials;
  }
  if (cors.maxAge !== undefined) normalized.maxAge = normalizeMaxAge(cors.maxAge);
  if (cors.preflight !== undefined) normalized.preflight = normalizePreflight(cors.preflight);
  return normalized;
}

function validateStringList(entries: readonly unknown[], label: string): readonly string[] {
  return entries.map((entry) => {
    if (typeof entry !== "string" || entry.length === 0) {
      throw new Error(`Expected channel cors.${label} entries to be non-empty strings.`);
    }
    return entry;
  });
}

function normalizeOrigin(origin: ChannelCorsOptions["origin"]): "*" | "null" | readonly string[] {
  if (origin === "*" || origin === "null") return origin;
  if (typeof origin === "string" && origin.length > 0) return [origin];
  if (!Array.isArray(origin)) {
    throw new Error(
      "Expected channel cors.origin to be a non-empty origin string or an array of origins.",
    );
  }
  return validateStringList(origin, "origin");
}

function normalizeList(
  value: "*" | readonly string[],
  label: "allowHeaders" | "exposeHeaders" | "methods",
): "*" | readonly string[] {
  if (value === "*") return value;
  if (!Array.isArray(value)) {
    throw new Error(`Expected channel cors.${label} to be "*" or an array of strings.`);
  }
  return validateStringList(value, label);
}

function normalizeMaxAge(maxAge: ChannelCorsOptions["maxAge"]): string | false {
  if (maxAge === false) return false;
  if (typeof maxAge === "number") {
    if (!Number.isFinite(maxAge) || maxAge < 0) {
      throw new Error("Expected channel cors.maxAge to be a non-negative finite number.");
    }
    return String(maxAge);
  }
  if (typeof maxAge === "string" && maxAge.length > 0) return maxAge;
  throw new Error("Expected channel cors.maxAge to be false, a string, or a number.");
}

function normalizePreflight(
  preflight: ChannelCorsOptions["preflight"],
): NormalizedChannelCorsOptions["preflight"] {
  if (preflight === null || typeof preflight !== "object" || Array.isArray(preflight)) {
    throw new Error("Expected channel cors.preflight to be an object.");
  }
  const { statusCode } = preflight;
  if (statusCode === undefined) return {};
  if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599) {
    throw new Error("Expected channel cors.preflight.statusCode to be an HTTP status code.");
  }
  return { statusCode };
}
