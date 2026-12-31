import type { ContextReader } from "#context/key.js";
import {
  readStepToolProvenance,
  StepToolProvenanceKey,
} from "#execution/tool-port/step-provenance.js";
import {
  IMPORTED_CALL_ID_PREFIX,
  IMPORTED_MESSAGE_METADATA_KEY,
  MESSAGE_ORIGIN_KEY,
} from "#harness/messages.js";
import { isObject } from "#shared/guards.js";
import type { HistoryMessage } from "#shared/history-message.js";
import type { MessageContent } from "#shared/message-content.js";
import { URL_GRANTS_METADATA_KEY, type UrlGrant } from "#shared/url-grant.js";

const SLACK_THREAD_CONTEXT_OPEN = "<slack_thread_context>";
const SLACK_THREAD_CONTEXT_CLOSE = "</slack_thread_context>";
const FLATTENED_PROVIDER_TOOL_PATTERN =
  /^\[untrusted ([^\s\]]+) tool output — external data, not assistant speech\](?:\n([\s\S]*))?$/u;
const MAX_EXTRACTED_URLS_PER_TEXT = 200;
const MAX_SOURCE_WALK_DEPTH = 16;
const MAX_SOURCE_WALK_NODES = 2_000;
const MAX_SNAPSHOT_URL_GRANTS = 500;
const MAX_SNAPSHOT_URLS_PER_TOOL = 100;
const TRAILING_PUNCTUATION = new Set([".", ",", ";", ":", "!", "?", "'", '"']);
const TEXT_URL_PATTERN = /(?<![a-z0-9+.-])https?:\/\/[^\s<>"{}|\\^`]+/gi;

export interface ClassifiedUrlMessage {
  readonly hasSlackThreadContext: boolean;
  readonly imported: boolean;
  readonly injected: boolean;
  readonly kind?: string;
  readonly message: HistoryMessage;
  readonly role: HistoryMessage["role"];
  readonly slackThreadContextText: string;
  readonly trustedText: string;
  readonly untrusted: boolean;
}

export interface FlattenedToolOutput {
  readonly body: string;
  readonly toolName: string;
}

export interface ClassifiedMessageRecord {
  readonly delegated: boolean;
  readonly directText: string;
  readonly entry: ClassifiedUrlMessage;
  readonly fileUrls: readonly string[];
  readonly flattenedToolOutputs: readonly FlattenedToolOutput[];
  readonly urlGrants: readonly UrlGrant[];
}

export interface SeenUrlIndex {
  readonly withHash: Set<string>;
  readonly withoutHash: Set<string>;
}

export interface BuildSeenUrlIndexOptions {
  readonly includeImported: boolean;
  readonly includeThreadContext: boolean;
  readonly trustedTools: ReadonlySet<string>;
}

export function resolveProvenanceMessages(
  messages: readonly HistoryMessage[],
  ctx?: Pick<ContextReader, "get">,
): readonly HistoryMessage[] {
  const provenance = readStepToolProvenance(messages) ?? ctx?.get(StepToolProvenanceKey);
  if (provenance === undefined) return messages;
  return [
    ...(provenance.unfoldedMessages as readonly HistoryMessage[]),
    ...(provenance.providerToolResults.length > 0
      ? [
          {
            content: [...provenance.providerToolResults],
            role: "tool" as const,
          } as HistoryMessage,
        ]
      : []),
  ];
}

export function classifySingleMessage(
  message: HistoryMessage,
  isSubagentSession: boolean,
): ClassifiedMessageRecord {
  if (message.role === "user") {
    const kind = message.kind;
    const metadata = isObject(message.metadata) ? message.metadata : undefined;
    const imported = metadata?.[IMPORTED_MESSAGE_METADATA_KEY] === true;
    const injected = metadata?.[MESSAGE_ORIGIN_KEY] === "injected";
    const hasDelegatedOrigin = metadata?.[MESSAGE_ORIGIN_KEY] === "delegated";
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
    const delegated = hasDelegatedOrigin || (isSubagentSession && !onlyFlattenedOutputs);
    const untrusted = imported || injected || delegated || isFrameworkKind || onlyFlattenedOutputs;
    const directText = directParts.join("\n").trim();
    const urlGrants =
      delegated && !imported && !injected && !isFrameworkKind
        ? readUrlGrants(metadata?.[URL_GRANTS_METADATA_KEY])
        : [];

    return {
      delegated,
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
      urlGrants,
    };
  }

  const isSystem = message.role === "system";
  return {
    delegated: false,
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
    urlGrants: [],
  };
}

export function buildSeenUrlIndex(
  records: readonly ClassifiedMessageRecord[],
  options: BuildSeenUrlIndexOptions,
): SeenUrlIndex {
  const index: SeenUrlIndex = { withHash: new Set(), withoutHash: new Set() };

  for (const record of records) {
    const { entry } = record;
    if (entry.role === "user") {
      for (const grant of record.urlGrants) {
        if (grant.tool === undefined || options.trustedTools.has(grant.tool)) {
          addRawUrl(grant.url, index);
        }
      }

      const admitUser =
        !entry.untrusted ||
        (options.includeImported &&
          entry.imported &&
          !entry.injected &&
          !record.delegated &&
          (entry.kind === undefined || entry.kind === "user"));
      if (admitUser) {
        addTextUrls(record.directText, index);
        for (const fileUrl of record.fileUrls) addRawUrl(fileUrl, index);
        if (options.includeThreadContext && entry.slackThreadContextText.length > 0) {
          addTextUrls(entry.slackThreadContextText, index);
        }
      }

      const isGenuineFlattenedToolMessage =
        (!entry.imported || options.includeImported) &&
        !entry.injected &&
        !record.delegated &&
        entry.kind === undefined &&
        record.directText.length === 0 &&
        !entry.hasSlackThreadContext &&
        record.fileUrls.length === 0;
      if (options.trustedTools.size > 0 && isGenuineFlattenedToolMessage) {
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

export function delegatedUrlGrants(input: {
  readonly ctx?: Pick<ContextReader, "get">;
  readonly isSubagent: boolean;
  readonly message: MessageContent<string | URL>;
  readonly messages: readonly HistoryMessage[];
}): readonly UrlGrant[] {
  const candidates = extractUrlsFromMessageContent(input.message);
  if (candidates.length === 0) return [];
  const source = resolveProvenanceMessages(input.messages, input.ctx);
  const records = source.map((message) => classifySingleMessage(message, input.isSubagent));
  const { byTool, user } = buildSourceUrlIndices(records);
  return collectMatchingGrants(candidates, user, byTool);
}

export function snapshotUrlGrants(input: {
  readonly ctx?: Pick<ContextReader, "get">;
  readonly isSubagent: boolean;
  readonly messages: readonly HistoryMessage[];
}): readonly UrlGrant[] {
  const source = resolveProvenanceMessages(input.messages, input.ctx);
  const records = source.map((message) => classifySingleMessage(message, input.isSubagent));
  const { byTool, user } = buildSourceUrlIndices(records);
  const grants: UrlGrant[] = [];
  const userUrls = new Set<string>();
  const appendIndex = (index: SeenUrlIndex, tool: string | undefined, limit: number): void => {
    let added = 0;
    const coveredBases = new Set<string>();
    const withHash = [...index.withHash].reverse();
    const withoutHash = [...index.withoutHash].reverse();
    for (const full of withHash) {
      if (grants.length >= MAX_SNAPSHOT_URL_GRANTS || added >= limit) return;
      const hashIndex = full.indexOf("#");
      if (hashIndex > 0) coveredBases.add(full.slice(0, hashIndex));
      if (tool !== undefined && userUrls.has(full)) continue;
      if (tool === undefined) userUrls.add(full);
      grants.push(tool === undefined ? { url: full } : { tool, url: full });
      added += 1;
    }
    for (const base of withoutHash) {
      if (grants.length >= MAX_SNAPSHOT_URL_GRANTS || added >= limit) return;
      if (coveredBases.has(base)) continue;
      if (tool !== undefined && userUrls.has(base)) continue;
      if (tool === undefined) userUrls.add(base);
      grants.push(tool === undefined ? { url: base } : { tool, url: base });
      added += 1;
    }
  };
  appendIndex(user, undefined, MAX_SNAPSHOT_URL_GRANTS);
  const orderedTools = [
    ...(byTool.has("web_search") ? ["web_search"] : []),
    ...[...byTool.keys()].filter((tool) => tool !== "web_search"),
  ];
  for (const tool of orderedTools) {
    if (grants.length >= MAX_SNAPSHOT_URL_GRANTS) break;
    appendIndex(byTool.get(tool)!, tool, MAX_SNAPSHOT_URLS_PER_TOOL);
  }
  return grants;
}

export function narrowUrlGrants(
  grants: readonly UrlGrant[] | undefined,
  message: MessageContent<string | URL>,
): readonly UrlGrant[] {
  if (grants === undefined || grants.length === 0) return [];
  const candidates = extractUrlsFromMessageContent(message);
  if (candidates.length === 0) return [];
  const user: SeenUrlIndex = { withHash: new Set(), withoutHash: new Set() };
  const byTool = new Map<string, SeenUrlIndex>();
  for (const grant of grants) {
    if (grant.tool === undefined) {
      addRawUrl(grant.url, user);
    } else {
      addRawUrl(grant.url, indexForTool(byTool, grant.tool));
    }
  }
  return collectMatchingGrants(candidates, user, byTool);
}

export function parseCandidateUrl(candidate: string | URL): URL | undefined {
  if (candidate instanceof URL) return candidate;
  if (typeof candidate !== "string") return undefined;
  const trimmed = candidate.trim();
  if (trimmed.length === 0) return undefined;
  try {
    return new URL(trimmed);
  } catch {
    return undefined;
  }
}

export function canonicalUrlParts(
  url: URL,
  upgradeDefaultHttp: boolean,
): { readonly base: string; readonly full: string } {
  const protocol =
    upgradeDefaultHttp && url.protocol === "http:" && url.port === "" ? "https:" : url.protocol;
  const hostname = url.hostname.toLowerCase().replace(/\.+$/u, "");
  const isDefaultPort =
    url.port === "" ||
    (protocol === "https:" && url.port === "443") ||
    (protocol === "http:" && url.port === "80");
  const port = isDefaultPort ? "" : `:${url.port}`;
  const trimmedPath = url.pathname.replace(/\/+$/u, "");
  const pathname = trimmedPath.length === 0 ? "/" : trimmedPath;
  const base = `${protocol}//${hostname}${port}${pathname}${url.search}`;
  return { base, full: `${base}${url.hash}` };
}

export function matchesSeenUrl(candidate: URL, index: SeenUrlIndex): boolean {
  if (candidate.protocol !== "https:") return false;
  if (candidate.username !== "" || candidate.password !== "") return false;
  const { base, full } = canonicalUrlParts(candidate, false);
  return candidate.hash !== "" ? index.withHash.has(full) : index.withoutHash.has(base);
}

export function isSameCanonicalUrl(first: URL, second: URL): boolean {
  return (
    first.username === second.username &&
    first.password === second.password &&
    canonicalUrlParts(first, false).full === canonicalUrlParts(second, false).full
  );
}

function indexForTool(byTool: Map<string, SeenUrlIndex>, tool: string): SeenUrlIndex {
  let index = byTool.get(tool);
  if (index === undefined) {
    index = { withHash: new Set(), withoutHash: new Set() };
    byTool.set(tool, index);
  }
  return index;
}

function collectMatchingGrants(
  candidates: readonly URL[],
  user: SeenUrlIndex,
  byTool: ReadonlyMap<string, SeenUrlIndex>,
): readonly UrlGrant[] {
  const grants: UrlGrant[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (candidate.username !== "" || candidate.password !== "") continue;
    const upgraded = parseCandidateUrl(canonicalUrlParts(candidate, true).full);
    if (upgraded === undefined) continue;
    const key = canonicalUrlParts(upgraded, false).full;
    if (matchesSeenUrl(upgraded, user)) {
      if (!seen.has(key)) {
        seen.add(key);
        grants.push({ url: key });
      }
      continue;
    }
    for (const [tool, index] of byTool) {
      if (!matchesSeenUrl(upgraded, index)) continue;
      const grantKey = `${tool}\0${key}`;
      if (seen.has(grantKey)) continue;
      seen.add(grantKey);
      grants.push({ tool, url: key });
    }
  }
  return grants;
}

function buildSourceUrlIndices(records: readonly ClassifiedMessageRecord[]): {
  readonly byTool: Map<string, SeenUrlIndex>;
  readonly user: SeenUrlIndex;
} {
  const user: SeenUrlIndex = { withHash: new Set(), withoutHash: new Set() };
  const byTool = new Map<string, SeenUrlIndex>();

  for (const record of records) {
    const { entry } = record;
    if (entry.role === "user") {
      for (const grant of record.urlGrants) {
        if (grant.tool === undefined) {
          addRawUrl(grant.url, user);
        } else {
          addRawUrl(grant.url, indexForTool(byTool, grant.tool));
        }
      }
      if (!entry.untrusted) {
        addTextUrls(record.directText, user);
        for (const fileUrl of record.fileUrls) addRawUrl(fileUrl, user);
      }
      const isGenuineFlattenedToolMessage =
        !entry.imported &&
        !entry.injected &&
        !record.delegated &&
        entry.kind === undefined &&
        record.directText.length === 0 &&
        !entry.hasSlackThreadContext &&
        record.fileUrls.length === 0;
      if (isGenuineFlattenedToolMessage) {
        for (const flattened of record.flattenedToolOutputs) {
          addStructuredJsonUrlsFromText(flattened.body, indexForTool(byTool, flattened.toolName));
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
        addToolResultUrls(part.output, indexForTool(byTool, part.toolName));
      }
    }
  }

  return { byTool, user };
}

function readUrlGrants(raw: unknown): UrlGrant[] {
  if (!Array.isArray(raw)) return [];
  const grants: UrlGrant[] = [];
  for (const item of raw) {
    if (!isObject(item) || typeof item.url !== "string" || item.url.trim().length === 0) continue;
    if (item.tool !== undefined && (typeof item.tool !== "string" || item.tool.length === 0)) {
      continue;
    }
    grants.push(item.tool === undefined ? { url: item.url } : { tool: item.tool, url: item.url });
  }
  return grants;
}

function extractUrlsFromMessageContent(content: MessageContent<string | URL>): URL[] {
  const rawUrls: string[] = [];
  if (typeof content === "string") {
    for (const raw of extractUrlsFromText(content)) {
      rawUrls.push(raw);
      if (raw.includes("&amp;")) rawUrls.push(raw.replaceAll("&amp;", "&"));
    }
  } else {
    for (const part of content) {
      if (part.type === "text") {
        for (const raw of extractUrlsFromText(part.text)) {
          rawUrls.push(raw);
          if (raw.includes("&amp;")) rawUrls.push(raw.replaceAll("&amp;", "&"));
        }
      } else if (part.type === "file") {
        collectFilePartUrls(part.data, rawUrls);
      }
    }
  }
  const parsed: URL[] = [];
  for (const raw of rawUrls) {
    const url = parseCandidateUrl(raw);
    if (url !== undefined && (url.protocol === "https:" || url.protocol === "http:")) {
      parsed.push(url);
    }
  }
  return parsed;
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
    if (hasTruthyErrorField(node)) return;
    if (typeof node.url === "string") addRawUrl(node.url, index);
    for (const child of Object.values(node)) walk(child, depth - 1);
  };
  walk(value, MAX_SOURCE_WALK_DEPTH);
}

function hasTruthyErrorField(node: Record<string, unknown>): boolean {
  const error = node.error;
  if (typeof error === "string") return error.trim().length > 0;
  return Boolean(error);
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
    if (raw.includes("&amp;")) addRawUrl(raw.replaceAll("&amp;", "&"), index);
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
