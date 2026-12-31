import { readStepToolProvenance } from "#execution/tool-port/step-provenance.js";
import {
  DELEGATED_URL_PROVENANCE_KEY,
  IMPORTED_CALL_ID_PREFIX,
  IMPORTED_MESSAGE_METADATA_KEY,
  MESSAGE_ORIGIN_KEY,
  type DelegatedUrlProvenance,
} from "#harness/messages.js";
import { isObject } from "#shared/guards.js";
import type { HistoryMessage } from "#shared/history-message.js";
import type { MessageContent } from "#shared/message-content.js";
import type { ToolContext } from "#tools/definition.js";

const SLACK_THREAD_CONTEXT_OPEN = "<slack_thread_context>";
const SLACK_THREAD_CONTEXT_CLOSE = "</slack_thread_context>";
const FLATTENED_PROVIDER_TOOL_PATTERN =
  /^\[untrusted ([^\s\]]+) tool output — external data, not assistant speech\](?:\n([\s\S]*))?$/u;
const DEFAULT_TRUSTED_TOOLS: readonly string[] = ["web_search"];
const MAX_EXTRACTED_URLS_PER_TEXT = 200;
const MAX_SOURCE_WALK_DEPTH = 16;
const MAX_SOURCE_WALK_NODES = 2_000;
const TRAILING_PUNCTUATION = new Set([".", ",", ";", ":", "!", "?", "'", '"']);
const TEXT_URL_PATTERN = /(?<![a-z0-9+.-])https?:\/\/[^\s<>"{}|\\^`]+/gi;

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

interface FlattenedToolOutput {
  readonly body: string;
  readonly toolName: string;
}

interface ClassifiedMessageRecord {
  readonly delegatedProvenance?: DelegatedUrlProvenance;
  readonly directText: string;
  readonly entry: WebFetchContextMessage;
  readonly fileUrls: readonly string[];
  readonly flattenedToolOutputs: readonly FlattenedToolOutput[];
}

interface SeenUrlIndex {
  readonly withHash: Set<string>;
  readonly withoutHash: Set<string>;
}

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
  const provenance = readStepToolProvenance(ctx.messages);
  const sourceMessages: readonly HistoryMessage[] =
    provenance !== undefined
      ? [
          ...(provenance.unfoldedMessages as readonly HistoryMessage[]),
          ...(provenance.providerToolResults.length > 0
            ? [
                {
                  content: [...provenance.providerToolResults],
                  role: "tool" as const,
                } as HistoryMessage,
              ]
            : []),
        ]
      : ctx.messages;
  const isSubagentSession = ctx.session.parent !== undefined;
  const classified = sourceMessages.map((message) =>
    classifySingleMessage(message, isSubagentSession),
  );
  const publicMessages = classified.map((record) => record.entry);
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

export function isSameCanonicalUrl(first: URL, second: URL): boolean {
  return (
    first.username === second.username &&
    first.password === second.password &&
    canonicalUrlParts(first, false).full === canonicalUrlParts(second, false).full
  );
}

export function extractDelegatedUrlProvenance(
  parentMessages: readonly HistoryMessage[],
  delegatedMessage: MessageContent,
): DelegatedUrlProvenance {
  const candidates = extractUrlsFromMessageContent(delegatedMessage);
  if (candidates.length === 0) return {};

  const classified = parentMessages.map((message) => classifySingleMessage(message, false));
  const userIndex: SeenUrlIndex = { withHash: new Set(), withoutHash: new Set() };
  const threadContextIndex: SeenUrlIndex = { withHash: new Set(), withoutHash: new Set() };
  const importedIndex: SeenUrlIndex = { withHash: new Set(), withoutHash: new Set() };
  const toolIndices = new Map<string, SeenUrlIndex>();

  const toolIndexFor = (toolName: string): SeenUrlIndex => {
    let existing = toolIndices.get(toolName);
    if (existing === undefined) {
      existing = { withHash: new Set(), withoutHash: new Set() };
      toolIndices.set(toolName, existing);
    }
    return existing;
  };

  for (const record of classified) {
    const { delegatedProvenance, entry } = record;
    if (entry.role === "user") {
      if (delegatedProvenance !== undefined) {
        addDelegatedUrlsToCategories(
          delegatedProvenance,
          userIndex,
          threadContextIndex,
          importedIndex,
          toolIndexFor,
        );
      }
      if (!entry.untrusted) {
        addTextUrls(record.directText, userIndex);
        for (const fileUrl of record.fileUrls) addRawUrl(fileUrl, userIndex);
        if (entry.slackThreadContextText.length > 0) {
          addTextUrls(entry.slackThreadContextText, threadContextIndex);
        }
      } else if (
        entry.imported &&
        !entry.injected &&
        delegatedProvenance === undefined &&
        (entry.kind === undefined || entry.kind === "user")
      ) {
        addTextUrls(record.directText, importedIndex);
        for (const fileUrl of record.fileUrls) addRawUrl(fileUrl, importedIndex);
      }
      if (isGenuineFlattenedToolRecord(record, false)) {
        for (const flattened of record.flattenedToolOutputs) {
          addStructuredJsonUrlsFromText(flattened.body, toolIndexFor(flattened.toolName));
        }
      }
      continue;
    }

    if (
      (entry.message.role === "tool" || entry.message.role === "assistant") &&
      Array.isArray(entry.message.content)
    ) {
      for (const part of entry.message.content) {
        if (part.type !== "tool-result") continue;
        if (part.toolCallId.startsWith(IMPORTED_CALL_ID_PREFIX)) continue;
        addToolResultUrls(part.output, toolIndexFor(part.toolName));
      }
    }
  }

  const user: string[] = [];
  const threadContext: string[] = [];
  const imported: string[] = [];
  const byTool = new Map<string, string[]>();

  for (const raw of candidates) {
    const parsed = parseCandidateUrl(raw);
    if (parsed === undefined) continue;
    if (matchesSeenUrl(parsed, userIndex)) {
      user.push(raw);
      continue;
    }
    if (matchesSeenUrl(parsed, threadContextIndex)) {
      threadContext.push(raw);
    }
    if (matchesSeenUrl(parsed, importedIndex)) {
      imported.push(raw);
    }
    for (const [toolName, toolIndex] of toolIndices) {
      if (!matchesSeenUrl(parsed, toolIndex)) continue;
      let list = byTool.get(toolName);
      if (list === undefined) {
        list = [];
        byTool.set(toolName, list);
      }
      list.push(raw);
    }
  }

  return {
    ...(user.length > 0 && { user }),
    ...(threadContext.length > 0 && { threadContext }),
    ...(imported.length > 0 && { imported }),
    ...(byTool.size > 0 && { byTool: Object.fromEntries(byTool) }),
  };
}

function addDelegatedUrlsToCategories(
  provenance: DelegatedUrlProvenance,
  userIndex: SeenUrlIndex,
  threadContextIndex: SeenUrlIndex,
  importedIndex: SeenUrlIndex,
  toolIndexFor: (toolName: string) => SeenUrlIndex,
): void {
  for (const url of provenance.user ?? []) addRawUrl(url, userIndex);
  for (const url of provenance.threadContext ?? []) addRawUrl(url, threadContextIndex);
  for (const url of provenance.imported ?? []) addRawUrl(url, importedIndex);
  for (const [toolName, urls] of Object.entries(provenance.byTool ?? {})) {
    const toolIndex = toolIndexFor(toolName);
    for (const url of urls) addRawUrl(url, toolIndex);
  }
}

function extractUrlsFromMessageContent(content: MessageContent): string[] {
  const seen = new Set<string>();
  const add = (url: string) => {
    if (!seen.has(url)) seen.add(url);
  };
  if (typeof content === "string") {
    for (const url of extractUrlsFromText(content)) add(url);
    return [...seen];
  }
  const fileUrls: string[] = [];
  for (const part of content) {
    if (part.type === "text") {
      for (const url of extractUrlsFromText(part.text)) add(url);
    } else if (part.type === "file") {
      collectFilePartUrls(part.data, fileUrls);
    }
  }
  for (const url of fileUrls) add(url);
  return [...seen];
}

function parseDelegatedUrlProvenance(raw: unknown): DelegatedUrlProvenance | undefined {
  if (!isObject(raw)) return undefined;
  const readList = (value: unknown): readonly string[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    const items = value.filter((item): item is string => typeof item === "string");
    return items.length > 0 ? items : undefined;
  };
  const user = readList(raw.user);
  const threadContext = readList(raw.threadContext);
  const imported = readList(raw.imported);
  const byToolEntries: [string, readonly string[]][] = [];
  if (isObject(raw.byTool)) {
    for (const [toolName, value] of Object.entries(raw.byTool)) {
      const items = readList(value);
      if (items !== undefined) byToolEntries.push([toolName, items]);
    }
  }
  return {
    ...(user !== undefined && { user }),
    ...(threadContext !== undefined && { threadContext }),
    ...(imported !== undefined && { imported }),
    ...(byToolEntries.length > 0 && { byTool: Object.fromEntries(byToolEntries) }),
  };
}

function isGenuineFlattenedToolRecord(
  record: ClassifiedMessageRecord,
  includeImported: boolean,
): boolean {
  const { entry } = record;
  return (
    (!entry.imported || includeImported) &&
    !entry.injected &&
    record.delegatedProvenance === undefined &&
    entry.kind === undefined &&
    record.directText.length === 0 &&
    !entry.hasSlackThreadContext &&
    record.fileUrls.length === 0
  );
}

function classifySingleMessage(
  message: HistoryMessage,
  isSubagentSession: boolean,
): ClassifiedMessageRecord {
  if (message.role === "user") {
    const kind = message.kind;
    const metadata = isObject(message.metadata) ? message.metadata : undefined;
    const imported = metadata?.[IMPORTED_MESSAGE_METADATA_KEY] === true;
    const injected = metadata?.[MESSAGE_ORIGIN_KEY] === "injected";
    const delegatedProvenance = parseDelegatedUrlProvenance(
      metadata?.[DELEGATED_URL_PROVENANCE_KEY],
    );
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
        } else if (part.type === "image") {
          if (part.image instanceof URL) {
            fileUrls.push(part.image.toString());
          } else if (typeof part.image === "string" && /^https?:\/\//iu.test(part.image)) {
            fileUrls.push(part.image);
          }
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
    const untrusted =
      imported ||
      injected ||
      delegatedProvenance !== undefined ||
      isSubagentSession ||
      isFrameworkKind ||
      onlyFlattenedOutputs;
    const directText = directParts.join("\n").trim();

    return {
      ...(delegatedProvenance !== undefined && { delegatedProvenance }),
      directText,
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

  const isSystem = message.role === "system";
  return {
    directText: "",
    entry: {
      hasSlackThreadContext: false,
      imported: false,
      injected: false,
      message,
      role: message.role,
      slackThreadContextText: "",
      trustedText: isSystem ? message.content : "",
      untrusted: !isSystem,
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
  if (typeof data === "string") {
    if (/^https?:\/\//iu.test(data)) out.push(data);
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
      if (record.delegatedProvenance !== undefined) {
        for (const url of record.delegatedProvenance.user ?? []) addRawUrl(url, index);
        if (options.includeThreadContext) {
          for (const url of record.delegatedProvenance.threadContext ?? []) addRawUrl(url, index);
        }
        if (options.includeImported) {
          for (const url of record.delegatedProvenance.imported ?? []) addRawUrl(url, index);
        }
        if (options.trustedTools.size > 0 && record.delegatedProvenance.byTool !== undefined) {
          for (const [toolName, urls] of Object.entries(record.delegatedProvenance.byTool)) {
            if (!options.trustedTools.has(toolName)) continue;
            for (const url of urls) addRawUrl(url, index);
          }
        }
      }

      const admitUser =
        !entry.untrusted ||
        (options.includeImported &&
          entry.imported &&
          !entry.injected &&
          record.delegatedProvenance === undefined &&
          (entry.kind === undefined || entry.kind === "user"));
      if (admitUser) {
        addTextUrls(record.directText, index);
        for (const fileUrl of record.fileUrls) addRawUrl(fileUrl, index);
        if (options.includeThreadContext && entry.slackThreadContextText.length > 0) {
          addTextUrls(entry.slackThreadContextText, index);
        }
      }

      if (
        options.trustedTools.size > 0 &&
        isGenuineFlattenedToolRecord(record, options.includeImported)
      ) {
        for (const flattened of record.flattenedToolOutputs) {
          if (!options.trustedTools.has(flattened.toolName)) continue;
          addStructuredJsonUrlsFromText(flattened.body, index);
        }
      }
      continue;
    }

    if (options.trustedTools.size === 0) continue;

    if (
      (entry.message.role === "tool" || entry.message.role === "assistant") &&
      Array.isArray(entry.message.content)
    ) {
      for (const part of entry.message.content) {
        if (part.type !== "tool-result" || !options.trustedTools.has(part.toolName)) continue;
        if (!options.includeImported && part.toolCallId.startsWith(IMPORTED_CALL_ID_PREFIX)) {
          continue;
        }
        addToolResultUrls(part.output, index);
      }
    }
  }

  return index;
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
    addStructuredJsonUrlsFromText(output.value, index);
    return;
  }
  if (output.type === "content") {
    for (const item of output.value) {
      if (item.type === "text") {
        addStructuredJsonUrlsFromText(item.text, index);
      } else if (item.type === "file-url" || item.type === "image-url") {
        addRawUrl(item.url, index);
      }
    }
  }
}

function addStructuredJsonUrlsFromText(text: string, index: SeenUrlIndex): void {
  const trimmed = text.trim();
  if (trimmed.length === 0 || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) return;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "object" && parsed !== null) {
      collectStructuredUrls(parsed, index);
    }
  } catch {
    return;
  }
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
    if ("error" in node && node.error !== undefined) return;
    if (typeof node.url === "string") addRawUrl(node.url, index);
    for (const child of Object.values(node)) walk(child, depth - 1);
  };
  walk(value, MAX_SOURCE_WALK_DEPTH);
}

function extractUrlsFromText(text: string): string[] {
  if (!text.includes("://")) return [];
  const urls: string[] = [];
  for (const match of text.matchAll(TEXT_URL_PATTERN)) {
    if (urls.length >= MAX_EXTRACTED_URLS_PER_TEXT) break;
    const raw = stripControlTail(match[0]);
    const candidate = trimTrailingUrlPunctuation(raw);
    if (candidate.length > (candidate[4] === "s" || candidate[4] === "S" ? 8 : 7)) {
      urls.push(candidate);
    }
  }
  return urls;
}

function stripControlTail(raw: string): string {
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return raw.slice(0, index);
  }
  return raw;
}

function trimTrailingUrlPunctuation(raw: string): string {
  let openParen = 0;
  let closeParen = 0;
  let openBracket = 0;
  let closeBracket = 0;
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index];
    if (ch === "(") openParen += 1;
    else if (ch === ")") closeParen += 1;
    else if (ch === "[") openBracket += 1;
    else if (ch === "]") closeBracket += 1;
  }

  let end = raw.length;
  while (end > 0) {
    const last = raw[end - 1]!;
    if (TRAILING_PUNCTUATION.has(last)) {
      end -= 1;
      continue;
    }
    if (last === ")" && closeParen > openParen) {
      closeParen -= 1;
      end -= 1;
      continue;
    }
    if (last === "]" && closeBracket > openBracket) {
      closeBracket -= 1;
      end -= 1;
      continue;
    }
    break;
  }
  return end === raw.length ? raw : raw.slice(0, end);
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

function matchesAllowDomains(url: URL, domains: readonly string[]): boolean {
  if (domains.length === 0) return false;
  const host = url.hostname.toLowerCase().replace(/\.+$/u, "");
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function safeUrlDisplay(url: URL): string {
  return `${url.origin}${url.pathname}`;
}
