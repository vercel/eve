import { extractTextFromHtml } from "#execution/web-fetch/html.js";
import { isObject } from "#shared/guards.js";
import { readEnv } from "#shared/node-runtime.js";
import type { ToolContext } from "#tools/definition.js";

export const DEFAULT_EXA_BASE_URL = "https://api.exa.ai";
export const DEFAULT_EXA_LIVECRAWL_TIMEOUT_MS = 5_000;
export const DEFAULT_EXA_MAX_AGE_HOURS = 1;
export const DEFAULT_EXA_MAX_CHARACTERS = 50_000;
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

export function normalizeExaProviderOptions(
  options: WebFetchExaProviderOptions,
): ResolvedExaProviderConfig {
  const baseUrl = options.baseUrl ?? DEFAULT_EXA_BASE_URL;
  let parsedBase: URL;
  try {
    parsedBase = new URL(baseUrl);
  } catch {
    throw new TypeError(`Invalid Exa web_fetch baseUrl: "${baseUrl}".`);
  }
  if (parsedBase.protocol !== "https:" && parsedBase.protocol !== "http:") {
    throw new TypeError("Exa web_fetch baseUrl must use http:// or https://.");
  }

  const livecrawlTimeoutMs = options.livecrawlTimeoutMs ?? DEFAULT_EXA_LIVECRAWL_TIMEOUT_MS;
  if (
    !Number.isInteger(livecrawlTimeoutMs) ||
    livecrawlTimeoutMs < 1 ||
    livecrawlTimeoutMs > MAX_EXA_LIVECRAWL_TIMEOUT_MS
  ) {
    throw new TypeError(
      `Exa web_fetch livecrawlTimeoutMs must be an integer between 1 and ${MAX_EXA_LIVECRAWL_TIMEOUT_MS}.`,
    );
  }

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

  const maxCharacters = options.maxCharacters ?? DEFAULT_EXA_MAX_CHARACTERS;
  if (
    !Number.isInteger(maxCharacters) ||
    maxCharacters < 1 ||
    maxCharacters > MAX_EXA_MAX_CHARACTERS
  ) {
    throw new TypeError(
      `Exa web_fetch maxCharacters must be an integer between 1 and ${MAX_EXA_MAX_CHARACTERS}.`,
    );
  }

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
  const apiKey = config.apiKey?.trim() || readEnv("EXA_API_KEY")?.trim();
  if (!apiKey) {
    throw new Error("Exa web_fetch requires EXA_API_KEY or provider.apiKey.");
  }

  const prompt = request.prompt?.trim();
  const hasPrompt = prompt !== undefined && prompt.length > 0;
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
    signal: request.abortSignal,
  });

  const rawText = await readBoundedResponseText(response, MAX_EXA_RESPONSE_BYTES);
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
    if (!isObject(item)) continue;
    if (typeof item.id === "string") {
      resultsByKey.set(item.id, item);
      resultsByKey.set(normalizeLookupUrl(item.id), item);
    }
    if (typeof item.url === "string") {
      resultsByKey.set(item.url, item);
      resultsByKey.set(normalizeLookupUrl(item.url), item);
    }
  }

  const statusesByKey = new Map<string, ExaContentsStatusItem>();
  for (const status of statuses) {
    if (!isObject(status) || typeof status.id !== "string") continue;
    statusesByKey.set(status.id, status);
    statusesByKey.set(normalizeLookupUrl(status.id), status);
  }

  const defaultContentType =
    request.format === "html"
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
    const title =
      typeof item?.title === "string" && item.title.trim().length > 0
        ? item.title.trim()
        : undefined;
    const extracted = extractExaItemContent(item, hasPrompt, config.promptMode, request.format);

    if (status?.status === "error" || (item === undefined && extracted.length === 0)) {
      const errorMessage = formatExaStatusError(status);
      return {
        content: errorMessage,
        contentType: "text/plain",
        error: errorMessage,
        ...(source !== undefined && { source }),
        ...(title !== undefined && { title }),
        url,
      };
    }

    return {
      content: extracted,
      contentType: defaultContentType,
      ...(source !== undefined && { source }),
      ...(title !== undefined && { title }),
      url,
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
  const summary = typeof item.summary === "string" ? item.summary : undefined;
  const text = typeof item.text === "string" ? item.text : undefined;
  const highlights = Array.isArray(item.highlights)
    ? item.highlights.filter((entry): entry is string => typeof entry === "string").join("\n\n")
    : undefined;

  let content: string;
  if (hasPrompt) {
    content =
      promptMode === "highlights"
        ? (nonEmpty(highlights) ?? nonEmpty(summary) ?? nonEmpty(text) ?? "")
        : (nonEmpty(summary) ?? nonEmpty(highlights) ?? nonEmpty(text) ?? "");
  } else {
    content = nonEmpty(text) ?? nonEmpty(summary) ?? nonEmpty(highlights) ?? "";
  }

  if (format === "text" && /^\s*<(?:!doctype\s+html|html)[\s>]/iu.test(content)) {
    return extractTextFromHtml(content);
  }
  return content;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined;
}

function formatExaStatusError(status: ExaContentsStatusItem | undefined): string {
  const tag =
    isObject(status?.error) && typeof status.error.tag === "string" && status.error.tag.length > 0
      ? status.error.tag
      : undefined;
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

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`Exa web_fetch response too large (exceeds ${maxBytes} bytes).`);
  }
  if (response.body === null) {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      throw new Error(`Exa web_fetch response too large (exceeds ${maxBytes} bytes).`);
    }
    return new TextDecoder().decode(buffer);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Exa web_fetch response too large (exceeds ${maxBytes} bytes).`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

function extractSafeErrorDetail(rawText: string, apiKey: string): string {
  let detail = rawText.trim();
  if (detail.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(detail);
      if (isObject(parsed)) {
        const message =
          typeof parsed.error === "string"
            ? parsed.error
            : typeof parsed.message === "string"
              ? parsed.message
              : undefined;
        if (message !== undefined) detail = message.trim();
      }
    } catch {}
  }
  if (apiKey.length > 0 && detail.includes(apiKey)) {
    detail = detail.replaceAll(apiKey, "[REDACTED]");
  }
  return detail.length > 300 ? `${detail.slice(0, 300)}…` : detail;
}
