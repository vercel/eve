/**
 * Firewall network policy applied to a live sandbox session.
 *
 * Use it to restrict egress (`"deny-all"`, an allow-list) or to broker
 * credentials onto outgoing requests. A per-domain `transform` injects
 * headers at the firewall so secrets never enter the sandbox process:
 *
 * ```ts
 * import { environment } from "../sandbox";
 *
 * const sandbox = await ctx.getSandbox(environment);
 * await sandbox.setNetworkPolicy({
 *   allow: {
 *     "github.com": [{ transform: [{ headers: { authorization: "Basic ..." } }] }],
 *     "*": [],
 *   },
 * });
 * ```
 *
 * A provider rejects any part of a policy it cannot enforce instead of
 * weakening it. The Docker provider honors only `"allow-all"` and
 * `"deny-all"`.
 */
export type SandboxNetworkPolicy =
  | "allow-all"
  | "deny-all"
  | {
      /** Allowed domains, or a map from domain to the rules applied to its requests. */
      readonly allow?: readonly string[] | Readonly<Record<string, readonly SandboxNetworkRule[]>>;
      readonly subnets?: {
        readonly allow?: readonly string[];
        readonly deny?: readonly string[];
      };
    };

/**
 * Exactly one of `transform` (inject headers), `forwardURL` (proxy the
 * request), or `response` (answer directly from the proxy without contacting
 * the destination).
 */
export type SandboxNetworkRule = { readonly match?: SandboxNetworkMatch } & (
  | {
      readonly transform: readonly { readonly headers?: Readonly<Record<string, string>> }[];
      readonly forwardURL?: never;
      readonly response?: never;
    }
  | {
      readonly forwardURL: string;
      readonly transform?: never;
      readonly response?: never;
    }
  | {
      readonly response: SandboxNetworkResponse;
      readonly transform?: never;
      readonly forwardURL?: never;
    }
);

/**
 * A response the sandbox network proxy returns directly without contacting the
 * destination. Use it to deny requests on an allowed domain that earlier rules
 * did not claim.
 */
export interface SandboxNetworkResponse {
  /** HTTP status code to answer with, between 200 and 599. */
  readonly statusCode: number;
  /** Response headers. Proxy-managed headers and case-insensitive duplicates are rejected. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Response body. Requires `contentType`, and is not allowed on status codes 204, 205, or 304. */
  readonly body?: string;
  /** Content type for `body`. Required whenever `body` is set. */
  readonly contentType?: string;
}

/** Which requests a {@link SandboxNetworkRule} applies to. */
export interface SandboxNetworkMatch {
  readonly headers?: readonly {
    readonly key?: SandboxNetworkMatcher;
    readonly value?: SandboxNetworkMatcher;
  }[];
  readonly method?: readonly string[];
  readonly path?: SandboxNetworkMatcher;
  readonly queryString?: readonly {
    readonly key?: SandboxNetworkMatcher;
    readonly value?: SandboxNetworkMatcher;
  }[];
}

/** Sets exactly one of `exact`, `startsWith`, or `regex`. */
export type SandboxNetworkMatcher =
  | { readonly exact: string }
  | { readonly startsWith: string }
  | { readonly regex: string };

/** Initial network configuration shared by network-capable sandbox providers. */
export interface SandboxNetworkOptions {
  readonly networkPolicy?: SandboxNetworkPolicy;
}

export function isSandboxNetworkPolicy(value: unknown): value is SandboxNetworkPolicy {
  if (value === "allow-all" || value === "deny-all") return true;
  if (!isRecord(value) || !hasOnlyKeys(value, ["allow", "subnets"])) return false;
  if (value.allow !== undefined && !isNetworkAllowList(value.allow)) return false;
  return value.subnets === undefined || isSubnetPolicy(value.subnets);
}

function isNetworkAllowList(value: unknown): boolean {
  if (isStringArray(value)) return true;
  if (!isRecord(value)) return false;
  return Object.values(value).every(
    (rules) => Array.isArray(rules) && rules.every(isNetworkPolicyRule),
  );
}

const PROXY_MANAGED_RESPONSE_HEADERS = new Set([
  "connection",
  "content-length",
  "transfer-encoding",
]);

const BODYLESS_STATUS_CODES = new Set([204, 205, 304]);

function isNetworkPolicyRule(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, ["forwardURL", "match", "response", "transform"])) {
    return false;
  }
  if (value.match !== undefined && !isNetworkPolicyMatch(value.match)) return false;
  const actions = [value.transform, value.forwardURL, value.response].filter(
    (action) => action !== undefined,
  );
  if (actions.length !== 1) return false;
  if (value.forwardURL !== undefined) return typeof value.forwardURL === "string";
  if (value.response !== undefined) return isNetworkPolicyResponse(value.response);
  return (
    Array.isArray(value.transform) &&
    value.transform.every(
      (transform) =>
        isRecord(transform) &&
        hasOnlyKeys(transform, ["headers"]) &&
        (transform.headers === undefined || isStringRecord(transform.headers)),
    )
  );
}

function isNetworkPolicyResponse(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, ["body", "contentType", "headers", "statusCode"])) {
    return false;
  }
  const { body, contentType, headers, statusCode } = value;
  if (
    typeof statusCode !== "number" ||
    !Number.isInteger(statusCode) ||
    statusCode < 200 ||
    statusCode > 599
  ) {
    return false;
  }
  if (headers !== undefined && !isResponseHeaders(headers)) return false;
  if (contentType !== undefined && typeof contentType !== "string") return false;
  if (
    body !== undefined &&
    (typeof body !== "string" || contentType === undefined || BODYLESS_STATUS_CODES.has(statusCode))
  ) {
    return false;
  }
  return true;
}

function isResponseHeaders(value: unknown): boolean {
  if (!isStringRecord(value)) return false;
  const seen = new Set<string>();
  for (const name of Object.keys(value)) {
    const lower = name.toLowerCase();
    if (PROXY_MANAGED_RESPONSE_HEADERS.has(lower) || seen.has(lower)) return false;
    seen.add(lower);
  }
  return true;
}

function isNetworkPolicyMatch(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, ["headers", "method", "path", "queryString"])) {
    return false;
  }
  return (
    (value.path === undefined || isNetworkPolicyMatcher(value.path)) &&
    (value.method === undefined || isStringArray(value.method)) &&
    (value.queryString === undefined || isKeyValueMatcherArray(value.queryString)) &&
    (value.headers === undefined || isKeyValueMatcherArray(value.headers))
  );
}

function isKeyValueMatcherArray(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (matcher) =>
        isRecord(matcher) &&
        hasOnlyKeys(matcher, ["key", "value"]) &&
        (matcher.key === undefined || isNetworkPolicyMatcher(matcher.key)) &&
        (matcher.value === undefined || isNetworkPolicyMatcher(matcher.value)),
    )
  );
}

function isNetworkPolicyMatcher(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, ["exact", "regex", "startsWith"])) return false;
  const matchers = [value.exact, value.startsWith, value.regex];
  return (
    matchers.filter((matcher) => matcher !== undefined).length === 1 &&
    matchers.every((matcher) => matcher === undefined || typeof matcher === "string")
  );
}

function isSubnetPolicy(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ["allow", "deny"]) &&
    (value.allow === undefined || isStringArray(value.allow)) &&
    (value.deny === undefined || isStringArray(value.deny))
  );
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");
}

function hasOnlyKeys(value: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

export class UnsupportedSandboxNetworkPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedSandboxNetworkPolicyError";
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
