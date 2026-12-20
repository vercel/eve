import { IMPORTED_MESSAGE_METADATA_KEY, MESSAGE_ORIGIN_KEY } from "#harness/messages.js";
import { isObject } from "#shared/guards.js";
import type { HistoryMessage } from "#shared/history-message.js";
import type { ToolContext } from "#tools/definition.js";

const SLACK_THREAD_CONTEXT_OPEN = "<slack_thread_context>";
const SLACK_THREAD_CONTEXT_CLOSE = "</slack_thread_context>";
const FLATTENED_PROVIDER_TOOL_PATTERN =
  /^\[untrusted ([^\s\]]+) tool output — external data, not assistant speech\](?:\n([\s\S]*))?$/u;
const DEFAULT_TRUSTED_TOOLS: readonly string[] = ["web_search"];
const MAX_EXTRACTED_URLS_PER_TEXT = 200;
const MAX_SOURCE_WALK_DEPTH = 16;
const MAX_SOURCE_WALK_NODES = 2_000;
const URL_STOP_CHARS = new Set(["<", ">", '"', "{", "}", "|", "\\", "^", "`"]);
const TRAILING_PUNCTUATION = new Set([".", ",", ";", ":", "!", "?", "'", '"']);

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
  /** Eve user-message kind (such as `"user"`, `"task.result"`, or `"context.instruction"`), when present. */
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

/** Options for {@link seenUrls} and {@link WebFetchUrlPolicyRequest.isSeenUrl}. */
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
   */
  readonly checkRedirects?: boolean;
  /**
   * Include URLs from imported history messages (`metadata["eve.imported"] === true`). Defaults to
   * `false`.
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
   * conversation messages or trusted tool results.
   */
  isSeenUrl(candidate?: string | URL, options?: SeenUrlsOptions): boolean;
  /** Conversation messages from `ctx.messages` pre-classified with eve provenance metadata. */
  readonly messages: readonly WebFetchContextMessage[];
  /** Whether the policy is checking the initial requested URL or an HTTP redirect hop. */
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
 * conversation messages or `web_search` results, or pass a custom {@link WebFetchUrlPolicyFn}.
 */
export type WebFetchUrlPolicy = "seen-only" | WebFetchUrlPolicyFn;

interface FlattenedToolOutput {
  readonly body: string;
  readonly toolName: string;
}

interface ClassifiedMessageRecord {
  readonly entry: WebFetchContextMessage;
  readonly fileUrls: readonly string[];
  readonly flattenedToolOutputs: readonly FlattenedToolOutput[];
}

interface SeenUrlIndex {
  readonly withHash: Set<string>;
  readonly withoutHash: Set<string>;
}

const DEFAULT_SEEN_URLS_OPTIONS: Required<
  Pick<
    SeenUrlsOptions,
    "checkRedirects" | "includeImported" | "includeThreadContext" | "trustedTools"
  >
> = {
  checkRedirects: false,
  includeImported: false,
  includeThreadContext: false,
  trustedTools: DEFAULT_TRUSTED_TOOLS,
};

/**
 * Builds a URL admission policy that prevents prompt-injection exfiltration by admitting only URLs
 * already seen in trusted conversation messages (excluding `eve.imported`,
 * `<slack_thread_context>`, framework messages, assistant messages, and untrusted tool outputs by
 * default), structured URLs returned by `web_search`, or hosts matching `allowDomains`.
 */
export function seenUrls(options: SeenUrlsOptions = {}): WebFetchUrlPolicyFn {
  const normalizedDomains = normalizeAllowDomains(options.allowDomains);
  const resolved: SeenUrlsOptions = {
    ...(options.allowDomains !== undefined && { allowDomains: normalizedDomains }),
    ...(options.checkRedirects !== undefined && { checkRedirects: options.checkRedirects }),
    ...(options.includeImported !== undefined && { includeImported: options.includeImported }),
    ...(options.includeThreadContext !== undefined && {
      includeThreadContext: options.includeThreadContext,
    }),
    ...(options.trustedTools !== undefined && { trustedTools: [...options.trustedTools] }),
  };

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
      if (resolved.checkRedirects === true) {
        if (
          request.isSeenUrl(request.url, resolved) ||
          matchesAllowDomains(request.url, normalizedDomains)
        ) {
          return { allow: true };
        }
        return {
          allow: false,
          reason: `Redirect target "${safeUrlDisplay(request.url)}" was blocked by web_fetch urlPolicy.`,
        };
      }
      if (request.isSeenUrl(request.initialUrl, resolved)) {
        return { allow: true };
      }
      if (
        request.isSeenUrl(request.url, resolved) ||
        matchesAllowDomains(request.url, normalizedDomains)
      ) {
        return { allow: true };
      }
      return {
        allow: false,
        reason: `Redirect target "${safeUrlDisplay(request.url)}" left the allowed domains in web_fetch urlPolicy.`,
      };
    }

    if (
      request.isSeenUrl(request.url, resolved) ||
      matchesAllowDomains(request.url, normalizedDomains)
    ) {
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
  const classified = classifyMessageRecords(ctx.messages);
  const publicMessages = classified.map((record) => record.entry);
  const seenCache = new Map<string, SeenUrlIndex>();

  const indexFor = (options?: SeenUrlsOptions): SeenUrlIndex => {
    const includeImported = options?.includeImported ?? DEFAULT_SEEN_URLS_OPTIONS.includeImported;
    const includeThreadContext =
      options?.includeThreadContext ?? DEFAULT_SEEN_URLS_OPTIONS.includeThreadContext;
    const trustedTools = options?.trustedTools ?? DEFAULT_SEEN_URLS_OPTIONS.trustedTools;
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
      isSeenUrl(candidate = input.url, options?: SeenUrlsOptions) {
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
    if (decision === true) return;
    if (decision === false) {
      throw new Error(`URL "${safeUrlDisplay(input.url)}" was blocked by web_fetch urlPolicy.`);
    }
    if (isObject(decision) && decision.allow === true) return;
    if (isObject(decision) && decision.allow === false) {
      const reason = typeof decision.reason === "string" ? decision.reason.trim() : "";
      throw new Error(
        reason.length > 0
          ? reason
          : `URL "${safeUrlDisplay(input.url)}" was blocked by web_fetch urlPolicy.`,
      );
    }
    throw new TypeError("web_fetch urlPolicy must return a boolean or { allow: boolean }.");
  };
}

export function classifyWebFetchMessages(
  messages: readonly HistoryMessage[],
): readonly WebFetchContextMessage[] {
  return classifyMessageRecords(messages).map((record) => record.entry);
}

function classifyMessageRecords(
  messages: readonly HistoryMessage[],
): readonly ClassifiedMessageRecord[] {
  return messages.map(classifySingleMessage);
}

function classifySingleMessage(message: HistoryMessage): ClassifiedMessageRecord {
  if (message.role === "user") {
    const kind = message.kind;
    const metadata = isObject(message.metadata) ? message.metadata : undefined;
    const imported = metadata?.[IMPORTED_MESSAGE_METADATA_KEY] === true;
    const injected = metadata?.[MESSAGE_ORIGIN_KEY] === "injected";
    const isFrameworkKind = kind !== undefined && kind !== "user";
    const textParts: string[] = [];
    const fileUrls: string[] = [];

    if (typeof message.content === "string") {
      textParts.push(message.content);
    } else if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part.type === "text") {
          textParts.push(part.text);
        } else if (part.type === "file") {
          collectFilePartUrls(part.data, fileUrls);
        } else if (part.type === "image" && part.image instanceof URL) {
          fileUrls.push(part.image.toString());
        }
      }
    }

    const flattenedToolOutputs: FlattenedToolOutput[] = [];
    const directParts: string[] = [];
    const slackThreadParts: string[] = [];

    for (const partText of textParts) {
      const flattened = FLATTENED_PROVIDER_TOOL_PATTERN.exec(partText);
      if (flattened !== null) {
        flattenedToolOutputs.push({
          body: flattened[2] ?? "",
          toolName: flattened[1]!,
        });
        continue;
      }
      const split = splitSlackThreadContext(partText);
      if (split.trustedText.length > 0) directParts.push(split.trustedText);
      if (split.hasSlackThreadContext) slackThreadParts.push(split.slackThreadContextText);
    }

    const onlyFlattenedOutputs =
      flattenedToolOutputs.length > 0 &&
      directParts.length === 0 &&
      slackThreadParts.length === 0 &&
      fileUrls.length === 0;
    const untrusted = imported || injected || isFrameworkKind || onlyFlattenedOutputs;
    const directText = directParts.join("\n").trim();

    return {
      entry: {
        hasSlackThreadContext: slackThreadParts.length > 0,
        imported,
        injected,
        ...(kind !== undefined && { kind }),
        message,
        role: "user",
        slackThreadContextText: slackThreadParts.join("\n").trim(),
        trustedText: untrusted ? "" : directText,
        untrusted,
      },
      fileUrls,
      flattenedToolOutputs,
    };
  }

  if (message.role === "system") {
    return {
      entry: {
        hasSlackThreadContext: false,
        imported: false,
        injected: false,
        message,
        role: "system",
        slackThreadContextText: "",
        trustedText: message.content,
        untrusted: false,
      },
      fileUrls: [],
      flattenedToolOutputs: [],
    };
  }

  return {
    entry: {
      hasSlackThreadContext: false,
      imported: false,
      injected: false,
      message,
      role: message.role,
      slackThreadContextText: "",
      trustedText: "",
      untrusted: true,
    },
    fileUrls: [],
    flattenedToolOutputs: [],
  };
}

function collectFilePartUrls(data: unknown, out: string[]): void {
  if (data instanceof URL) {
    out.push(data.toString());
    return;
  }
  if (!isObject(data)) return;
  if (data.type === "url") {
    if (data.url instanceof URL) out.push(data.url.toString());
    else if (typeof data.url === "string") out.push(data.url);
    if (typeof data.originalUrl === "string") out.push(data.originalUrl);
  }
}

function splitSlackThreadContext(text: string): {
  readonly hasSlackThreadContext: boolean;
  readonly slackThreadContextText: string;
  readonly trustedText: string;
} {
  if (!text.includes(SLACK_THREAD_CONTEXT_OPEN)) {
    return { hasSlackThreadContext: false, slackThreadContextText: "", trustedText: text };
  }
  const trustedParts: string[] = [];
  const contextParts: string[] = [];
  let pos = 0;
  while (pos < text.length) {
    const open = text.indexOf(SLACK_THREAD_CONTEXT_OPEN, pos);
    if (open === -1) {
      trustedParts.push(text.slice(pos));
      break;
    }
    if (open > pos) trustedParts.push(text.slice(pos, open));
    const close = text.indexOf(SLACK_THREAD_CONTEXT_CLOSE, open + SLACK_THREAD_CONTEXT_OPEN.length);
    if (close === -1) {
      contextParts.push(text.slice(open));
      break;
    }
    const blockEnd = close + SLACK_THREAD_CONTEXT_CLOSE.length;
    contextParts.push(text.slice(open, blockEnd));
    pos = blockEnd;
  }
  return {
    hasSlackThreadContext: contextParts.length > 0,
    slackThreadContextText: contextParts.join("\n"),
    trustedText: trustedParts.join("\n").trim(),
  };
}

function buildSeenUrlIndex(
  records: readonly ClassifiedMessageRecord[],
  options: {
    readonly includeImported: boolean;
    readonly includeThreadContext: boolean;
    readonly trustedTools: ReadonlySet<string>;
  },
): SeenUrlIndex {
  const index: SeenUrlIndex = { withHash: new Set(), withoutHash: new Set() };

  for (const record of records) {
    const { entry } = record;
    if (entry.role === "user") {
      if (!entry.untrusted) {
        addTextUrls(entry.trustedText, index);
        for (const fileUrl of record.fileUrls) addRawUrl(fileUrl, index);
        if (options.includeThreadContext && entry.slackThreadContextText.length > 0) {
          addTextUrls(entry.slackThreadContextText, index);
        }
      } else if (
        options.includeImported &&
        entry.imported &&
        !entry.injected &&
        (entry.kind === undefined || entry.kind === "user")
      ) {
        const importedText = extractDirectUserText(entry.message, options.includeThreadContext);
        addTextUrls(importedText, index);
        for (const fileUrl of record.fileUrls) addRawUrl(fileUrl, index);
      }

      if (options.trustedTools.size > 0) {
        for (const flattened of record.flattenedToolOutputs) {
          if (!options.trustedTools.has(flattened.toolName)) continue;
          addStructuredJsonUrlsFromText(flattened.body, index, false);
        }
      }
      continue;
    }

    if (options.trustedTools.size === 0) continue;

    if (entry.message.role === "tool") {
      for (const part of entry.message.content) {
        if (part.type === "tool-result" && options.trustedTools.has(part.toolName)) {
          addToolResultUrls(part.output, index);
        }
      }
      continue;
    }

    if (entry.message.role === "assistant" && Array.isArray(entry.message.content)) {
      for (const part of entry.message.content) {
        if (part.type === "tool-result" && options.trustedTools.has(part.toolName)) {
          addToolResultUrls(part.output, index);
        }
      }
    }
  }

  return index;
}

function extractDirectUserText(message: HistoryMessage, includeThreadContext: boolean): string {
  if (message.role !== "user") return "";
  const parts: string[] = [];
  if (typeof message.content === "string") {
    parts.push(message.content);
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part.type === "text") parts.push(part.text);
    }
  }
  const out: string[] = [];
  for (const part of parts) {
    if (FLATTENED_PROVIDER_TOOL_PATTERN.test(part)) continue;
    if (includeThreadContext) {
      out.push(part);
    } else {
      const split = splitSlackThreadContext(part);
      if (split.trustedText.length > 0) out.push(split.trustedText);
    }
  }
  return out.join("\n");
}

function addToolResultUrls(
  output: Extract<
    Extract<HistoryMessage, { readonly role: "tool" }>["content"][number],
    { readonly type: "tool-result" }
  >["output"],
  index: SeenUrlIndex,
): void {
  if (
    output.type === "error-text" ||
    output.type === "error-json" ||
    output.type === "execution-denied"
  ) {
    return;
  }
  if (output.type === "json") {
    collectStructuredUrls(output.value, index);
    return;
  }
  if (output.type === "text") {
    addStructuredJsonUrlsFromText(output.value, index, true);
    return;
  }
  if (output.type === "content") {
    for (const item of output.value) {
      if (item.type === "text") {
        addStructuredJsonUrlsFromText(item.text, index, true);
      } else if (item.type === "file-url" || item.type === "image-url") {
        addRawUrl(item.url, index);
      }
    }
  }
}

function addStructuredJsonUrlsFromText(
  text: string,
  index: SeenUrlIndex,
  fallbackToProse: boolean,
): void {
  const trimmed = text.trim();
  if (trimmed.length === 0) return;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null) {
        collectStructuredUrls(parsed, index);
        return;
      }
    } catch {
      if (!fallbackToProse) return;
    }
  }
  if (fallbackToProse) addTextUrls(text, index);
}

function collectStructuredUrls(value: unknown, index: SeenUrlIndex): void {
  let visited = 0;
  const walk = (node: unknown, depth: number): void => {
    if (depth === 0 || visited >= MAX_SOURCE_WALK_NODES) return;
    visited += 1;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth - 1);
      return;
    }
    if (!isObject(node)) return;
    if (typeof node.url === "string") addRawUrl(node.url, index);
    for (const child of Object.values(node)) walk(child, depth - 1);
  };
  walk(value, MAX_SOURCE_WALK_DEPTH);
}

export function extractUrlsFromText(text: string): string[] {
  if (!text.includes("://")) return [];
  const lower = text.toLowerCase();
  const urls: string[] = [];
  let pos = 0;

  while (pos < text.length && urls.length < MAX_EXTRACTED_URLS_PER_TEXT) {
    const schemeIndex = lower.indexOf("://", pos);
    if (schemeIndex === -1) break;
    const isHttps = schemeIndex >= 5 && lower.slice(schemeIndex - 5, schemeIndex) === "https";
    const isHttp =
      !isHttps && schemeIndex >= 4 && lower.slice(schemeIndex - 4, schemeIndex) === "http";
    if (!isHttps && !isHttp) {
      pos = schemeIndex + 3;
      continue;
    }
    const start = isHttps ? schemeIndex - 5 : schemeIndex - 4;
    if (start > 0 && isSchemePrefixChar(text.charCodeAt(start - 1))) {
      pos = schemeIndex + 3;
      continue;
    }
    let end = schemeIndex + 3;
    while (end < text.length) {
      const ch = text[end]!;
      const code = text.charCodeAt(end);
      if (code <= 0x20 || code === 0x7f || URL_STOP_CHARS.has(ch)) break;
      end += 1;
    }
    const candidate = trimTrailingUrlPunctuation(text.slice(start, end));
    if (candidate.length > (isHttps ? 8 : 7)) {
      urls.push(candidate);
    }
    pos = end;
  }

  return urls;
}

function isSchemePrefixChar(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x2b ||
    code === 0x2d ||
    code === 0x2e
  );
}

function trimTrailingUrlPunctuation(raw: string): string {
  let value = raw;
  while (value.length > 0) {
    const last = value[value.length - 1]!;
    if (TRAILING_PUNCTUATION.has(last)) {
      value = value.slice(0, -1);
      continue;
    }
    if (last === ")" && countChar(value, ")") > countChar(value, "(")) {
      value = value.slice(0, -1);
      continue;
    }
    if (last === "]" && countChar(value, "]") > countChar(value, "[")) {
      value = value.slice(0, -1);
      continue;
    }
    break;
  }
  return value;
}

function countChar(text: string, target: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === target) count += 1;
  }
  return count;
}

function addTextUrls(text: string, index: SeenUrlIndex): void {
  if (text.length === 0) return;
  for (const raw of extractUrlsFromText(text)) {
    addRawUrl(raw, index);
    if (raw.includes("&amp;")) {
      addRawUrl(raw.replaceAll("&amp;", "&"), index);
    }
  }
}

function addRawUrl(raw: string, index: SeenUrlIndex): void {
  const parsed = parseCandidateUrl(raw);
  if (parsed === undefined) return;
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return;
  const { base, full } = canonicalUrlParts(parsed, true);
  index.withoutHash.add(base);
  if (parsed.hash !== "") index.withHash.add(full);
}

function matchesSeenUrl(candidate: URL, index: SeenUrlIndex): boolean {
  if (candidate.protocol !== "https:") return false;
  if (candidate.username !== "" || candidate.password !== "") return false;
  const { base, full } = canonicalUrlParts(candidate, false);
  return candidate.hash === "" ? index.withoutHash.has(base) : index.withHash.has(full);
}

function canonicalUrlParts(
  url: URL,
  upgradeDefaultHttp: boolean,
): { readonly base: string; readonly full: string } {
  const protocol =
    upgradeDefaultHttp && url.protocol === "http:" && url.port === "" ? "https:" : url.protocol;
  const host = url.port === "" ? url.hostname : `${url.hostname}:${url.port}`;
  const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/u, "") || "/" : "/";
  const base = `${protocol}//${host}${pathname}${url.search}`;
  const full = url.hash !== "" ? `${base}${url.hash}` : base;
  return { base, full };
}

function parseCandidateUrl(candidate: string | URL): URL | undefined {
  if (candidate instanceof URL) return candidate;
  try {
    return new URL(candidate);
  } catch {
    return undefined;
  }
}

function normalizeAllowDomains(domains: readonly string[] | undefined): readonly string[] {
  if (domains === undefined) return [];
  const normalized: string[] = [];
  for (const raw of domains) {
    if (typeof raw !== "string") {
      throw new TypeError("seenUrls allowDomains entries must be non-empty domain strings.");
    }
    const domain = raw.trim().toLowerCase().replace(/^\.+/u, "").replace(/\.+$/u, "");
    if (domain.length === 0 || domain.includes("/") || /\s/u.test(domain)) {
      throw new TypeError(`Invalid seenUrls allowDomains entry: "${raw}".`);
    }
    normalized.push(domain);
  }
  return normalized;
}

function matchesAllowDomains(url: URL, domains: readonly string[]): boolean {
  if (domains.length === 0) return false;
  const host = url.hostname.toLowerCase().replace(/\.+$/u, "");
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function safeUrlDisplay(url: URL): string {
  return `${url.origin}${url.pathname}`;
}
