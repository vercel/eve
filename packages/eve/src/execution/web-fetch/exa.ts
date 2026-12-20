import { readBoundedBytes } from "#attachments/limited-read.js";
import { extractTextFromHtml } from "#execution/web-fetch/html.js";
import { isObject, readNonEmptyString } from "#shared/guards.js";
import { readEnv } from "#shared/node-runtime.js";
import type { ToolContext } from "#tools/definition.js";

const DEFAULT_EXA_BASE_URL = "https://api.exa.ai";
const DEFAULT_EXA_LIVECRAWL_TIMEOUT_MS = 5_000;
const DEFAULT_EXA_MAX_AGE_HOURS = 1;
const DEFAULT_EXA_MAX_CHARACTERS = 50_000;
const MAX_EXA_LIVECRAWL_TIMEOUT_MS = 90_000;
const MAX_EXA_MAX_AGE_HOURS = 720;
const MIN_EXA_MAX_AGE_HOURS = -1;
const MAX_EXA_MAX_CHARACTERS = 1_000_000;
const MAX_EXA_RESPONSE_BYTES = 10 * 1024 * 1024;

/** Built-in fetch provider names supported by `createWebFetch`. */
export type WebFetchProviderName = "http" | "exa";

/**
 * Configuration for the Exa Contents fetch provider (`POST https://api.exa.ai/contents`), which
 * supports JS-rendered pages, livecrawl with cache fallback, multi-URL batching, and
 * prompt-focused summaries.
 */
export interface WebFetchExaProviderOptions {
  readonly kind: "exa";
  /** Exa API key. Defaults to `process.env.EXA_API_KEY` at execution time. */
  readonly apiKey?: string;
  /** Exa API base URL. Defaults to `"https://api.exa.ai"`. */
  readonly baseUrl?: string;
  /** Live-crawl timeout in milliseconds (`1`–`90000`). Defaults to `5000` (5 seconds). */
  readonly livecrawlTimeoutMs?: number;
  /**
   * Maximum age of cached content in hours (`-1`–`720`), or `"fallback"` to omit `maxAgeHours`.
   *
   * Defaults to `1`: uses cached content younger than 1 hour, attempts a live crawl for older or
   * uncached pages within `livecrawlTimeoutMs`, and falls back to the latest cached copy if live
   * crawl times out or fails. Use `0` to always live-crawl or `-1` for cache only.
   */
  readonly maxAgeHours?: number | "fallback";
  /** Maximum characters requested per URL for page text or highlights. Defaults to `50000`. */
  readonly maxCharacters?: number;
  /**
   * Exa view used when the model supplies a `prompt`: `"summary"` (default) requests a
   * prompt-focused summary (`summary: { query }`); `"highlights"` requests query-focused excerpts
   * (`highlights: { query }`).
   */
  readonly promptMode?: "summary" | "highlights";
}

/** One page returned by a {@link WebFetchCustomProvider}. */
export interface WebFetchProviderPage {
  readonly content: string;
  readonly contentType?: string;
  readonly error?: string;
  /** Original URL requested when the provider followed a redirect or reordered batch results. */
  readonly requestedUrl?: string;
  readonly source?: "cached" | "crawled";
  readonly title?: string;
  readonly url: string;
}

/** Request passed to {@link WebFetchCustomProvider.fetch} after URL and policy validation. */
export interface WebFetchProviderRequest {
  readonly abortSignal: AbortSignal;
  readonly format: "markdown" | "text" | "html";
  readonly prompt?: string;
  readonly timeoutMs: number;
  readonly urls: readonly string[];
}

/** Custom fetch backend for `createWebFetch`. */
export interface WebFetchCustomProvider {
  readonly kind: "custom";
  /** Fetches all validated, admitted URLs and returns one page record per URL. */
  fetch(
    request: WebFetchProviderRequest,
    ctx: ToolContext,
  ): Promise<readonly WebFetchProviderPage[]>;
}

/** Provider option accepted by `createWebFetch`. */
export type WebFetchProviderOption =
  | WebFetchProviderName
  | WebFetchExaProviderOptions
  | WebFetchCustomProvider;

export interface ResolvedExaProviderConfig {
  readonly apiKey?: string;
  readonly baseUrl: string;
  readonly livecrawlTimeoutMs: number;
  readonly maxAgeHours: number | "fallback";
  readonly maxCharacters: number;
  readonly promptMode: "summary" | "highlights";
}

function assertIntRange(value: number, min: number, max: number, field: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`Exa web_fetch ${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

const EXA_OPTION_KEYS = new Set([
  "apiKey",
  "baseUrl",
  "kind",
  "livecrawlTimeoutMs",
  "maxAgeHours",
  "maxCharacters",
  "promptMode",
]);

export function normalizeExaProviderOptions(
  options: WebFetchExaProviderOptions,
): ResolvedExaProviderConfig {
  for (const key of Object.keys(options)) {
    if (!EXA_OPTION_KEYS.has(key)) {
      throw new TypeError(`Unknown Exa web_fetch option "${key}".`);
    }
  }
  const baseUrl = (options.baseUrl ?? DEFAULT_EXA_BASE_URL).trim();
  let parsedBase: URL;
  try {
    parsedBase = new URL(baseUrl);
  } catch {
    throw new TypeError(`Invalid Exa web_fetch baseUrl: "${baseUrl}".`);
  }
  if (parsedBase.protocol !== "https:" && parsedBase.protocol !== "http:") {
    throw new TypeError("Exa web_fetch baseUrl must use http:// or https://.");
  }

  const livecrawlTimeoutMs = assertIntRange(
    options.livecrawlTimeoutMs ?? DEFAULT_EXA_LIVECRAWL_TIMEOUT_MS,
    1,
    MAX_EXA_LIVECRAWL_TIMEOUT_MS,
    "livecrawlTimeoutMs",
  );

  const maxAgeHours = options.maxAgeHours ?? DEFAULT_EXA_MAX_AGE_HOURS;
  if (
    maxAgeHours !== "fallback" &&
    (!Number.isInteger(maxAgeHours) ||
      maxAgeHours < MIN_EXA_MAX_AGE_HOURS ||
      maxAgeHours > MAX_EXA_MAX_AGE_HOURS)
  ) {
    throw new TypeError(
      `Exa web_fetch maxAgeHours must be "fallback" or an integer between ${MIN_EXA_MAX_AGE_HOURS} and ${MAX_EXA_MAX_AGE_HOURS}.`,
    );
  }

  const maxCharacters = assertIntRange(
    options.maxCharacters ?? DEFAULT_EXA_MAX_CHARACTERS,
    1,
    MAX_EXA_MAX_CHARACTERS,
    "maxCharacters",
  );

  const promptMode = options.promptMode ?? "summary";
  if (promptMode !== "summary" && promptMode !== "highlights") {
    throw new TypeError('Exa web_fetch promptMode must be "summary" or "highlights".');
  }

  return {
    ...(options.apiKey !== undefined && { apiKey: options.apiKey }),
    baseUrl: baseUrl.replace(/\/+$/u, ""),
    livecrawlTimeoutMs,
    maxAgeHours,
    maxCharacters,
    promptMode,
  };
}

interface ExaContentsResultItem {
  readonly highlights?: readonly unknown[];
  readonly id?: unknown;
  readonly summary?: unknown;
  readonly text?: unknown;
  readonly title?: unknown;
  readonly url?: unknown;
}

interface ExaContentsStatusItem {
  readonly error?: { readonly httpStatusCode?: unknown; readonly tag?: unknown } | null;
  readonly id?: unknown;
  readonly source?: unknown;
  readonly status?: unknown;
}

export async function fetchWithExa(
  request: WebFetchProviderRequest,
  config: ResolvedExaProviderConfig,
): Promise<readonly WebFetchProviderPage[]> {
  const apiKey = readNonEmptyString(config.apiKey) ?? readNonEmptyString(readEnv("EXA_API_KEY"));
  if (apiKey === undefined) {
    throw new Error("Exa web_fetch requires EXA_API_KEY or provider.apiKey.");
  }

  const prompt = readNonEmptyString(request.prompt);
  const hasPrompt = prompt !== undefined;
  const livecrawlTimeout = Math.min(
    config.livecrawlTimeoutMs,
    Math.max(1, Math.floor(request.timeoutMs)),
  );
  const body: Record<string, unknown> = {
    livecrawlTimeout,
    urls: [...request.urls],
  };
  if (config.maxAgeHours !== "fallback") {
    body.maxAgeHours = config.maxAgeHours;
  }
  if (hasPrompt) {
    if (config.promptMode === "highlights") {
      body.highlights = { maxCharacters: config.maxCharacters, query: prompt };
    } else {
      body.summary = { query: prompt };
    }
  } else {
    body.text = {
      ...(request.format === "html" && { includeHtmlTags: true }),
      maxCharacters: config.maxCharacters,
    };
  }

  const response = await fetch(`${config.baseUrl}/contents`, {
    body: JSON.stringify(body),
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
    },
    method: "POST",
    redirect: "error",
    signal: request.abortSignal,
  });

  const rawText = (
    await readBoundedBytes(
      response,
      MAX_EXA_RESPONSE_BYTES,
      (max) => new Error(`Exa web_fetch response too large (exceeds ${max} bytes).`),
    )
  ).toString("utf8");
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error(
        `Exa web_fetch authentication failed (HTTP ${response.status}): check EXA_API_KEY or provider.apiKey.`,
      );
    }
    const detail = extractSafeErrorDetail(rawText, apiKey);
    throw new Error(
      `Exa web_fetch request failed (HTTP ${response.status})${detail ? `: ${detail}` : "."}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error("Exa web_fetch returned an invalid JSON response.");
  }

  const results =
    isObject(parsed) && Array.isArray(parsed.results)
      ? (parsed.results as readonly ExaContentsResultItem[])
      : [];
  const statuses =
    isObject(parsed) && Array.isArray(parsed.statuses)
      ? (parsed.statuses as readonly ExaContentsStatusItem[])
      : [];

  const resultsByKey = new Map<string, ExaContentsResultItem>();
  for (const item of results) {
    if (isObject(item) && typeof item.id === "string" && !resultsByKey.has(item.id)) {
      resultsByKey.set(item.id, item);
    }
  }
  for (const item of results) {
    if (!isObject(item) || typeof item.id !== "string") continue;
    const normalized = normalizeLookupUrl(item.id);
    if (!resultsByKey.has(normalized)) resultsByKey.set(normalized, item);
  }
  for (const item of results) {
    if (!isObject(item) || typeof item.url !== "string") continue;
    if (!resultsByKey.has(item.url)) resultsByKey.set(item.url, item);
    const normalized = normalizeLookupUrl(item.url);
    if (!resultsByKey.has(normalized)) resultsByKey.set(normalized, item);
  }

  const statusesByKey = new Map<string, ExaContentsStatusItem>();
  for (const status of statuses) {
    if (isObject(status) && typeof status.id === "string" && !statusesByKey.has(status.id)) {
      statusesByKey.set(status.id, status);
    }
  }
  for (const status of statuses) {
    if (!isObject(status) || typeof status.id !== "string") continue;
    const normalized = normalizeLookupUrl(status.id);
    if (!statusesByKey.has(normalized)) statusesByKey.set(normalized, status);
  }

  const defaultContentType = hasPrompt
    ? request.format === "text"
      ? "text/plain"
      : "text/markdown"
    : request.format === "html"
      ? "text/html"
      : request.format === "text"
        ? "text/plain"
        : "text/markdown";

  return request.urls.map((url): WebFetchProviderPage => {
    const normalized = normalizeLookupUrl(url);
    const item = resultsByKey.get(url) ?? resultsByKey.get(normalized);
    const status = statusesByKey.get(url) ?? statusesByKey.get(normalized);
    const source =
      status?.source === "cached" || status?.source === "crawled" ? status.source : undefined;
    const title = readNonEmptyString(item?.title);
    const resolvedUrl = readNonEmptyString(item?.url) ?? url;
    const extracted = extractExaItemContent(item, hasPrompt, config.promptMode, request.format);

    if (status?.status === "error" || (item === undefined && extracted.length === 0)) {
      const errorMessage = formatExaStatusError(status);
      return {
        content: errorMessage,
        contentType: "text/plain",
        error: errorMessage,
        ...(source !== undefined && { source }),
        ...(title !== undefined && { title }),
        url: resolvedUrl,
      };
    }

    return {
      content: extracted,
      contentType: defaultContentType,
      ...(source !== undefined && { source }),
      ...(title !== undefined && { title }),
      url: resolvedUrl,
    };
  });
}

function extractExaItemContent(
  item: ExaContentsResultItem | undefined,
  hasPrompt: boolean,
  promptMode: "summary" | "highlights",
  format: "markdown" | "text" | "html",
): string {
  if (item === undefined) return "";
  const summary = readNonEmptyString(item.summary);
  const text = readNonEmptyString(item.text);
  const highlights = Array.isArray(item.highlights)
    ? readNonEmptyString(
        item.highlights.filter((entry): entry is string => typeof entry === "string").join("\n\n"),
      )
    : undefined;

  const content = hasPrompt
    ? promptMode === "highlights"
      ? (highlights ?? summary ?? text ?? "")
      : (summary ?? highlights ?? text ?? "")
    : (text ?? summary ?? highlights ?? "");

  if (format === "text" && /^\s*<(?:!doctype\s+html|html)[\s>]/iu.test(content)) {
    return extractTextFromHtml(content);
  }
  return content;
}

function formatExaStatusError(status: ExaContentsStatusItem | undefined): string {
  const tag = isObject(status?.error) ? readNonEmptyString(status.error.tag) : undefined;
  const code =
    isObject(status?.error) && typeof status.error.httpStatusCode === "number"
      ? status.error.httpStatusCode
      : undefined;
  if (tag !== undefined && code !== undefined) {
    return `Request failed (${tag}, HTTP ${code})`;
  }
  if (tag !== undefined) {
    return `Request failed (${tag})`;
  }
  if (code !== undefined) {
    return `Request failed with status code: ${code}`;
  }
  return "Request failed: no content returned by Exa.";
}

function normalizeLookupUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const pathname = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/u, "") || "/" : "/";
    return `${parsed.origin}${pathname}${parsed.search}`;
  } catch {
    return raw;
  }
}

function extractSafeErrorDetail(rawText: string, apiKey: string): string {
  let detail = rawText.trim();
  if (detail.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(detail);
      if (isObject(parsed)) {
        const message = readNonEmptyString(parsed.error) ?? readNonEmptyString(parsed.message);
        if (message !== undefined) detail = message;
      }
    } catch {}
  }
  if (apiKey.length > 0 && detail.includes(apiKey)) {
    detail = detail.replaceAll(apiKey, "[REDACTED]");
  }
  return detail.length > 300 ? `${detail.slice(0, 300)}…` : detail;
}
