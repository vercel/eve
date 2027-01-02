import {
  buildSeenUrlIndex,
  classifySingleMessage,
  isSameCanonicalUrl,
  matchesSeenUrl,
  parseCandidateUrl,
  resolveProvenanceMessages,
  type SeenUrlIndex,
} from "#execution/core/seen-urls.js";
import { isObject } from "#shared/guards.js";
import type { HistoryMessage } from "#shared/history-message.js";
import type { ToolContext } from "#tools/definition.js";

const DEFAULT_TRUSTED_TOOLS: readonly string[] = ["web_search"];

/**
 * One conversation message from `ctx.messages`, classified with eve's untrusted-context metadata
 * (such as `eve.imported`, `eve.origin`, framework message kinds, and `<slack_thread_context>`
 * blocks).
 */
export interface WebFetchContextMessage {
  /** True when a user message contains a `<slack_thread_context>` block. */
  readonly hasSlackThreadContext: boolean;
  /** True when the message carries `metadata["eve.imported"] === true`. */
  readonly imported: boolean;
  /** True when the message carries `metadata["eve.origin"] === "injected"`. */
  readonly injected: boolean;
  /** User-message kind set by eve (such as `"user"`, `"task.result"`, or `"context.instruction"`), when present. */
  readonly kind?: string;
  /** The underlying conversation message from `ctx.messages`. */
  readonly message: HistoryMessage;
  /** Message role (`"system"`, `"user"`, `"assistant"`, or `"tool"`). */
  readonly role: HistoryMessage["role"];
  /** Text extracted from `<slack_thread_context>` blocks within this message, if any. */
  readonly slackThreadContextText: string;
  /** Direct user-authored text with `<slack_thread_context>` and flattened tool outputs removed. */
  readonly trustedText: string;
  /**
   * True when the message is untrusted context: imported history (`eve.imported`), a
   * framework-authored user message (`kind !== "user"`), an injected message, a tool result, an
   * assistant message, or flattened untrusted provider-tool output.
   */
  readonly untrusted: boolean;
}

/** Options for {@link seenUrls}. */
export interface SeenUrlsOptions {
  /**
   * Hostnames or parent domains that are always admitted (for example `["vercel.com", "nextjs.org"]`).
   * Entries match the exact host and its subdomains.
   */
  readonly allowDomains?: readonly string[];
  /**
   * When `true`, redirects from an already-seen URL must also match a seen URL or `allowDomains`.
   * Defaults to `false`, allowing HTTPS redirects returned by a seen URL's server while still
   * enforcing `allowDomains` on redirects from URLs admitted only by domain.
   *
   * With `provider: "http"`, redirects are checked before sending the redirected request. Remote
   * providers (`"exa"` or custom) follow redirects server-side, and any reported final URL is
   * checked before returning content to the model.
   */
  readonly checkRedirects?: boolean;
  /**
   * Include URLs from imported history messages (`metadata["eve.imported"] === true` and imported
   * tool results). Defaults to `false`.
   */
  readonly includeImported?: boolean;
  /**
   * Include URLs inside `<slack_thread_context>` blocks of user messages. Defaults to `false`.
   */
  readonly includeThreadContext?: boolean;
  /**
   * Tool names whose structured result `.url` fields are treated as trusted URL sources. Defaults
   * to `["web_search"]`. Pass `[]` to require URLs from user messages only.
   */
  readonly trustedTools?: readonly string[];
}

type SeenUrlMatchOptions = Pick<
  SeenUrlsOptions,
  "includeImported" | "includeThreadContext" | "trustedTools"
>;

/** Decision returned by a {@link WebFetchUrlPolicyFn} URL admission hook. */
export type WebFetchUrlPolicyDecision =
  | boolean
  | { readonly allow: true }
  | { readonly allow: false; readonly reason?: string };

/** Context passed to a {@link WebFetchUrlPolicyFn} URL admission hook. */
export interface WebFetchUrlPolicyRequest {
  /** Full tool execution context, including session, channel, auth, and raw `messages`. */
  readonly ctx: ToolContext;
  /** The initial `https:` URL requested by the model before any redirects. */
  readonly initialUrl: URL;
  /**
   * Returns `true` when `candidate` (defaulting to `url`) matches a URL present in trusted
   * conversation messages or structured trusted tool results.
   */
  isSeenUrl(candidate?: string | URL, options?: SeenUrlMatchOptions): boolean;
  /** Conversation messages from `ctx.messages` pre-classified with eve provenance metadata. */
  readonly messages: readonly WebFetchContextMessage[];
  /** Whether the policy is checking the initial requested URL or a redirect target. */
  readonly phase: "request" | "redirect";
  /** String form of the URL being checked. */
  readonly rawUrl: string;
  /** `0` for the initial request, or the 1-based redirect hop count when `phase === "redirect"`. */
  readonly redirectCount: number;
  /** Previous URL in the redirect chain when `phase === "redirect"`. */
  readonly redirectFrom?: URL;
  /** Parsed `https:` URL being checked. */
  readonly url: URL;
}

/** Async or synchronous URL admission callback evaluated before `web_fetch` hits a destination. */
export type WebFetchUrlPolicyFn = (
  request: WebFetchUrlPolicyRequest,
) => WebFetchUrlPolicyDecision | Promise<WebFetchUrlPolicyDecision>;

/**
 * URL admission policy for `web_fetch`: `"seen-only"` admits only URLs already present in trusted
 * conversation messages or structured `web_search` results, or pass a custom
 * {@link WebFetchUrlPolicyFn}.
 */
export type WebFetchUrlPolicy = "seen-only" | WebFetchUrlPolicyFn;

/**
 * Builds a URL admission policy that prevents prompt-injection exfiltration by admitting only URLs
 * already seen in trusted conversation messages (excluding `eve.imported`,
 * `<slack_thread_context>`, framework messages, assistant messages, and untrusted tool outputs by
 * default), structured URLs returned by `web_search`, or hosts matching `allowDomains`.
 */
export function seenUrls(options: SeenUrlsOptions = {}): WebFetchUrlPolicyFn {
  const normalizedDomains = normalizeAllowDomains(options.allowDomains);
  const checkRedirects = options.checkRedirects === true;
  const matchOptions: SeenUrlMatchOptions = {
    ...(options.includeImported !== undefined && { includeImported: options.includeImported }),
    ...(options.includeThreadContext !== undefined && {
      includeThreadContext: options.includeThreadContext,
    }),
    ...(options.trustedTools !== undefined && { trustedTools: [...options.trustedTools] }),
  };

  const admitted = (request: WebFetchUrlPolicyRequest, target: URL): boolean =>
    request.isSeenUrl(target, matchOptions) || matchesAllowDomains(target, normalizedDomains);

  return (request) => {
    if (request.url.username !== "" || request.url.password !== "") {
      return {
        allow: false,
        reason:
          request.phase === "redirect"
            ? "Redirect URL must not include credentials."
            : "URL must not include credentials.",
      };
    }

    if (request.phase === "redirect") {
      if (checkRedirects) {
        return admitted(request, request.url)
          ? { allow: true }
          : {
              allow: false,
              reason: `Redirect target "${safeUrlDisplay(request.url)}" was blocked by web_fetch urlPolicy.`,
            };
      }
      if (request.isSeenUrl(request.initialUrl, matchOptions) || admitted(request, request.url)) {
        return { allow: true };
      }
      return {
        allow: false,
        reason: `Redirect target "${safeUrlDisplay(request.url)}" left the allowed domains in web_fetch urlPolicy.`,
      };
    }

    if (admitted(request, request.url)) {
      return { allow: true };
    }
    return {
      allow: false,
      reason: `URL "${safeUrlDisplay(request.url)}" was blocked by web_fetch urlPolicy: only URLs present in trusted conversation messages or allowed tool results may be fetched.`,
    };
  };
}

const DEFAULT_SEEN_ONLY_POLICY = /*#__PURE__*/ seenUrls();

export function resolveWebFetchUrlPolicy(
  policy: WebFetchUrlPolicy | undefined,
): WebFetchUrlPolicyFn | undefined {
  if (policy === undefined) return undefined;
  if (policy === "seen-only") return DEFAULT_SEEN_ONLY_POLICY;
  if (typeof policy === "function") return policy;
  throw new TypeError('web_fetch urlPolicy must be "seen-only" or a function.');
}

export function createWebFetchPolicyEvaluator(
  policy: WebFetchUrlPolicyFn,
  ctx: ToolContext,
): (input: {
  readonly initialUrl: URL;
  readonly phase: "request" | "redirect";
  readonly rawUrl: string;
  readonly redirectCount: number;
  readonly redirectFrom?: URL;
  readonly url: URL;
}) => Promise<void> {
  const sourceMessages = resolveProvenanceMessages(ctx.messages);
  const isSubagentSession = ctx.session.parent !== undefined || ctx.channel.kind === "subagent";
  const classified = sourceMessages.map((message) =>
    classifySingleMessage(message, isSubagentSession),
  );
  const publicMessages: readonly WebFetchContextMessage[] = classified.map(
    (record) => record.entry,
  );
  const seenCache = new Map<string, SeenUrlIndex>();

  const indexFor = (options?: SeenUrlMatchOptions): SeenUrlIndex => {
    const includeImported = options?.includeImported ?? false;
    const includeThreadContext = options?.includeThreadContext ?? false;
    const trustedTools = options?.trustedTools ?? DEFAULT_TRUSTED_TOOLS;
    const key = `${includeImported ? "1" : "0"}:${includeThreadContext ? "1" : "0"}:${trustedTools.join("\0")}`;
    let cached = seenCache.get(key);
    if (cached === undefined) {
      cached = buildSeenUrlIndex(classified, {
        includeImported,
        includeThreadContext,
        trustedTools: new Set(trustedTools),
      });
      seenCache.set(key, cached);
    }
    return cached;
  };

  return async (input) => {
    const request: WebFetchUrlPolicyRequest = {
      ctx,
      initialUrl: input.initialUrl,
      isSeenUrl(candidate = input.url, options?: SeenUrlMatchOptions) {
        const parsed = parseCandidateUrl(candidate);
        if (parsed === undefined) return false;
        return matchesSeenUrl(parsed, indexFor(options));
      },
      messages: publicMessages,
      phase: input.phase,
      rawUrl: input.rawUrl,
      redirectCount: input.redirectCount,
      ...(input.redirectFrom !== undefined && { redirectFrom: input.redirectFrom }),
      url: input.url,
    };
    const decision = await policy(request);
    if (decision === true || (isObject(decision) && decision.allow === true)) return;
    if (decision === false || (isObject(decision) && decision.allow === false)) {
      const reason =
        isObject(decision) && typeof decision.reason === "string" ? decision.reason.trim() : "";
      throw new Error(
        reason.length > 0
          ? reason
          : `URL "${safeUrlDisplay(input.url)}" was blocked by web_fetch urlPolicy.`,
      );
    }
    throw new TypeError("web_fetch urlPolicy must return a boolean or { allow: boolean }.");
  };
}

export { isSameCanonicalUrl };

function normalizeAllowDomains(domains: readonly string[] | undefined): readonly string[] {
  if (domains === undefined) return [];
  if (!Array.isArray(domains)) {
    throw new TypeError("seenUrls allowDomains must be an array of domain strings.");
  }
  const normalized: string[] = [];
  for (const raw of domains) {
    if (typeof raw !== "string") {
      throw new TypeError("seenUrls allowDomains entries must be non-empty domain strings.");
    }
    const stripped = raw.trim().replace(/^\.+/u, "").replace(/\.+$/u, "");
    if (stripped.length === 0 || /[\s*/:@?#\\]/u.test(stripped)) {
      throw new TypeError(`Invalid seenUrls allowDomains entry: "${raw}".`);
    }
    let parsed: URL;
    try {
      parsed = new URL(`https://${stripped}`);
    } catch {
      throw new TypeError(`Invalid seenUrls allowDomains entry: "${raw}".`);
    }
    if (
      parsed.hostname.length === 0 ||
      parsed.port !== "" ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.pathname !== "/"
    ) {
      throw new TypeError(`Invalid seenUrls allowDomains entry: "${raw}".`);
    }
    normalized.push(parsed.hostname.toLowerCase());
  }
  return normalized;
}

function matchesAllowDomains(url: URL, allowDomains: readonly string[]): boolean {
  if (allowDomains.length === 0) return false;
  const host = url.hostname.toLowerCase().replace(/\.+$/u, "");
  return allowDomains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function safeUrlDisplay(url: URL): string {
  return `${url.protocol}//${url.host}${url.pathname}`;
}
