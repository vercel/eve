import { assertPublicHostname } from "#execution/public-destination.js";
import {
  fetchWithExa,
  normalizeExaProviderOptions,
  type ResolvedExaProviderConfig,
  type WebFetchCustomProvider,
  type WebFetchProviderOption,
  type WebFetchProviderPage,
} from "#execution/web-fetch/exa.js";
import { extractTextFromHtml } from "#execution/web-fetch/html.js";
import { parseHttpsUrl, requestPublicUrl } from "#execution/web-fetch/request.js";
import {
  createWebFetchPolicyEvaluator,
  isSameCanonicalUrl,
  type WebFetchUrlPolicyFn,
} from "#execution/web-fetch/url-policy.js";
import { truncateHead } from "#sandbox/runtime/truncate-output.js";
import { isObject } from "#shared/guards.js";
import { convertHtmlToMarkdown } from "#shared/html-to-markdown.js";
import { mapConcurrent } from "#shared/map-concurrent.js";
import { EVE_PACKAGE_NAME } from "#shared/package-name.js";
import type { ToolContext } from "#tools/definition.js";

const MAX_RESPONSE_SIZE = 5 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_HTTP_BATCH_CONCURRENCY = 4;

const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

type Format = "html" | "markdown" | "text";

export interface WebFetchInput {
  readonly format?: Format;
  readonly timeout?: number;
  readonly url: string;
}

export interface WebFetchBatchInput {
  readonly format?: Format;
  readonly prompt?: string;
  readonly timeout?: number;
  readonly url?: string;
  readonly urls?: readonly string[];
}

interface WebFetchExecuteOptions {
  readonly abortSignal?: AbortSignal;
  readonly ctx?: ToolContext;
  readonly provider?: ResolvedWebFetchProvider;
  readonly urlPolicy?: WebFetchUrlPolicyFn;
}

export interface WebFetchResult {
  readonly content: string;
  readonly contentType: string;
  readonly error?: string;
  readonly source?: "cached" | "crawled";
  readonly title?: string;
  readonly truncated: boolean;
  readonly url: string;
}

export interface WebFetchBatchResult {
  readonly results: readonly WebFetchResult[];
}

export type ResolvedWebFetchProvider =
  | { readonly kind: "http" }
  | { readonly config: ResolvedExaProviderConfig; readonly kind: "exa" }
  | { readonly adapter: WebFetchCustomProvider; readonly kind: "custom" };

export function normalizeWebFetchProvider(
  provider: WebFetchProviderOption | undefined,
): ResolvedWebFetchProvider {
  if (provider === undefined || provider === "http") {
    return { kind: "http" };
  }
  if (provider === "exa") {
    return { config: normalizeExaProviderOptions({ kind: "exa" }), kind: "exa" };
  }
  if (isObject(provider)) {
    if (provider.kind === "exa") {
      return { config: normalizeExaProviderOptions(provider), kind: "exa" };
    }
    if (provider.kind === "custom" && typeof provider.fetch === "function") {
      return { adapter: provider, kind: "custom" };
    }
  }
  throw new TypeError(
    'web_fetch provider must be "http", "exa", { kind: "exa", ... }, or { kind: "custom", fetch }.',
  );
}

export async function executeWebFetchTool(
  args: WebFetchInput,
  options?: WebFetchExecuteOptions,
): Promise<WebFetchResult>;
export async function executeWebFetchTool(
  args: WebFetchBatchInput,
  options?: WebFetchExecuteOptions,
): Promise<WebFetchResult | WebFetchBatchResult>;
export async function executeWebFetchTool(
  args: WebFetchInput | WebFetchBatchInput,
  options?: WebFetchExecuteOptions,
): Promise<WebFetchResult | WebFetchBatchResult> {
  const format = args.format ?? "markdown";
  const prompt = "prompt" in args ? args.prompt : undefined;
  const rawUrls = "urls" in args ? args.urls : undefined;
  const isBatch = rawUrls !== undefined;
  const urls = isBatch ? [...rawUrls] : args.url !== undefined ? [args.url] : [];
  if (urls.length === 0) {
    throw new Error("Provide a non-empty url or urls list.");
  }

  const provider = options?.provider ?? { kind: "http" };
  const timeoutMs = Math.min(
    args.timeout !== undefined ? args.timeout * 1000 : DEFAULT_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
  );
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal =
    options?.abortSignal === undefined
      ? timeoutSignal
      : AbortSignal.any([options.abortSignal, timeoutSignal]);

  let evaluatePolicy: ReturnType<typeof createWebFetchPolicyEvaluator> | undefined;
  if (options?.urlPolicy !== undefined) {
    if (options.ctx === undefined) {
      throw new Error("web_fetch urlPolicy requires a tool execution context.");
    }
    evaluatePolicy = createWebFetchPolicyEvaluator(options.urlPolicy, options.ctx);
  }

  await admitInitialUrls(urls, provider, evaluatePolicy);

  if (provider.kind === "http") {
    if (!isBatch) {
      return await executeHttpSingleFetch(urls[0]!, format, signal, evaluatePolicy);
    }
    const results = await mapConcurrent(
      urls,
      async (targetUrl): Promise<WebFetchResult> => {
        try {
          return await executeHttpSingleFetch(targetUrl, format, signal, evaluatePolicy);
        } catch (error) {
          if (options?.abortSignal?.aborted) throw error;
          const message = error instanceof Error ? error.message : String(error);
          return {
            content: message,
            contentType: "text/plain",
            error: message,
            truncated: false,
            url: targetUrl,
          };
        }
      },
      MAX_HTTP_BATCH_CONCURRENCY,
    );
    return { results };
  }

  const results = await executeProviderBatch({
    ctx: options?.ctx,
    evaluatePolicy,
    format,
    isBatch,
    prompt,
    provider,
    signal,
    timeoutMs,
    urls,
  });

  return isBatch ? { results } : results[0]!;
}

async function admitInitialUrls(
  urls: readonly string[],
  provider: ResolvedWebFetchProvider,
  evaluatePolicy: ReturnType<typeof createWebFetchPolicyEvaluator> | undefined,
): Promise<void> {
  if (provider.kind === "http" && evaluatePolicy === undefined) return;

  for (const rawUrl of urls) {
    const parsed = parseHttpsUrl(rawUrl);
    if (provider.kind !== "http") {
      if (parsed.username !== "" || parsed.password !== "") {
        throw new Error("URL must not include credentials.");
      }
      assertPublicHostname(parsed.hostname, { allowLoopback: false });
    }
    if (evaluatePolicy !== undefined) {
      await evaluatePolicy({
        initialUrl: parsed,
        phase: "request",
        rawUrl,
        redirectCount: 0,
        url: parsed,
      });
    }
  }
}

async function executeProviderBatch(input: {
  readonly ctx: ToolContext | undefined;
  readonly evaluatePolicy: ReturnType<typeof createWebFetchPolicyEvaluator> | undefined;
  readonly format: Format;
  readonly isBatch: boolean;
  readonly prompt: string | undefined;
  readonly provider: Exclude<ResolvedWebFetchProvider, { readonly kind: "http" }>;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly urls: readonly string[];
}): Promise<WebFetchResult[]> {
  const providerRequest = {
    abortSignal: input.signal,
    format: input.format,
    ...(input.prompt !== undefined && { prompt: input.prompt }),
    timeoutMs: input.timeoutMs,
    urls: input.urls,
  };

  let pages: readonly WebFetchProviderPage[];
  if (input.provider.kind === "exa") {
    pages = await fetchWithExa(providerRequest, input.provider.config);
  } else {
    if (input.ctx === undefined) {
      throw new Error("Custom web_fetch provider requires a tool execution context.");
    }
    pages = await input.provider.adapter.fetch(providerRequest, input.ctx);
  }

  const requestedSet = new Set(input.urls);
  const byRequestedUrl = new Map<string, WebFetchProviderPage>();
  const byUrl = new Map<string, WebFetchProviderPage>();
  let reordered = false;
  if (input.provider.kind !== "exa") {
    for (let index = 0; index < pages.length; index += 1) {
      const page = pages[index]!;
      if (page.requestedUrl !== undefined && !byRequestedUrl.has(page.requestedUrl)) {
        byRequestedUrl.set(page.requestedUrl, page);
      }
      if (!byUrl.has(page.url)) byUrl.set(page.url, page);
      if (
        page.requestedUrl === undefined &&
        page.url !== "" &&
        page.url !== input.urls[index] &&
        requestedSet.has(page.url) &&
        pages.some((other, otherIndex) => otherIndex !== index && other.url === input.urls[index])
      ) {
        reordered = true;
      }
    }
  }
  const allowPositional =
    input.provider.kind === "exa" ||
    (pages.length === input.urls.length && byRequestedUrl.size === 0 && !reordered);

  const results: WebFetchResult[] = [];
  for (let index = 0; index < input.urls.length; index += 1) {
    const url = input.urls[index]!;
    const page =
      input.provider.kind === "exa"
        ? pages[index]
        : (byRequestedUrl.get(url) ?? (allowPositional ? pages[index] : byUrl.get(url)));
    if (page === undefined) {
      const errorMessage = "Request failed: no content returned by provider.";
      results.push({
        content: errorMessage,
        contentType: "text/plain",
        error: errorMessage,
        truncated: false,
        url,
      });
      continue;
    }

    const reportedUrl = page.url || url;
    const initialUrl = parseHttpsUrl(url);
    try {
      const resolvedUrl = parseHttpsUrl(reportedUrl);
      if (resolvedUrl.username !== "" || resolvedUrl.password !== "") {
        throw new Error("Redirect URL must not include credentials.");
      }
      assertPublicHostname(resolvedUrl.hostname, { allowLoopback: false });
      if (input.evaluatePolicy !== undefined && !isSameCanonicalUrl(initialUrl, resolvedUrl)) {
        await input.evaluatePolicy({
          initialUrl,
          phase: "redirect",
          rawUrl: reportedUrl,
          redirectCount: 1,
          redirectFrom: initialUrl,
          url: resolvedUrl,
        });
      }
    } catch (error) {
      if (!input.isBatch) throw error;
      const message = error instanceof Error ? error.message : String(error);
      results.push({
        content: message,
        contentType: "text/plain",
        error: message,
        truncated: false,
        url,
      });
      continue;
    }

    results.push(finalizeProviderPage(page, url, input.format));
  }

  return results;
}

function finalizeProviderPage(
  page: WebFetchProviderPage,
  requestedUrl: string,
  format: Format,
): WebFetchResult {
  const { output: content, truncated } = truncateHead(page.content);
  const contentType =
    page.contentType ??
    (format === "html" ? "text/html" : format === "text" ? "text/plain" : "text/markdown");
  return {
    content,
    contentType,
    ...(page.error !== undefined && { error: page.error }),
    ...(page.source !== undefined && { source: page.source }),
    ...(page.title !== undefined && { title: page.title }),
    truncated,
    url: page.url || requestedUrl,
  };
}

async function executeHttpSingleFetch(
  url: string,
  format: Format,
  signal: AbortSignal,
  evaluatePolicy: ReturnType<typeof createWebFetchPolicyEvaluator> | undefined,
): Promise<WebFetchResult> {
  const headers = buildHeaders(format);
  const initialParsedUrl = evaluatePolicy !== undefined ? parseHttpsUrl(url) : undefined;
  const onRedirect =
    evaluatePolicy !== undefined && initialParsedUrl !== undefined
      ? async ({
          from,
          redirectCount,
          to,
        }: {
          readonly from: URL;
          readonly redirectCount: number;
          readonly to: URL;
        }) => {
          await evaluatePolicy({
            initialUrl: initialParsedUrl,
            phase: "redirect",
            rawUrl: to.toString(),
            redirectCount,
            redirectFrom: from,
            url: to,
          });
        }
      : undefined;

  const initial = await requestPublicUrl(url, {
    headers,
    maxResponseSize: MAX_RESPONSE_SIZE,
    ...(onRedirect !== undefined && { onRedirect }),
    signal,
  });

  const response =
    initial.status === 403 && initial.headers.get("cf-mitigated") === "challenge"
      ? await requestPublicUrl(url, {
          headers: { ...headers, "User-Agent": EVE_PACKAGE_NAME },
          maxResponseSize: MAX_RESPONSE_SIZE,
          ...(onRedirect !== undefined && { onRedirect }),
          signal,
        })
      : initial;

  const buffer = await response.arrayBuffer();

  const contentType = response.headers.get("content-type") ?? "";
  const body = new TextDecoder().decode(buffer);
  const isHtml =
    contentType.includes("text/html") ||
    (contentType.trim() === "" && /^\s*<(?:!doctype\s+html|html)[\s>]/i.test(body));

  let rawContent: string;
  if (format === "markdown" && isHtml) {
    rawContent = convertHtmlToMarkdown(body);
  } else if (format === "text" && isHtml) {
    rawContent = extractTextFromHtml(body);
  } else {
    rawContent = body;
  }

  if (!response.ok) {
    const failure = `Request failed with status code: ${response.status}`;
    rawContent = rawContent.length === 0 ? failure : `${failure}\n\n${rawContent}`;
  }

  const { output: content, truncated } = truncateHead(rawContent);

  return {
    content,
    contentType,
    truncated,
    url,
  };
}

function buildHeaders(format: Format): Record<string, string> {
  const accept =
    format === "markdown"
      ? "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1"
      : format === "text"
        ? "text/plain;q=1.0, text/markdown;q=0.9, text/html;q=0.8, */*;q=0.1"
        : "text/html;q=1.0, application/xhtml+xml;q=0.9, text/plain;q=0.8, text/markdown;q=0.7, */*;q=0.1";

  return {
    Accept: accept,
    "Accept-Language": "en-US,en;q=0.9",
    "User-Agent": BROWSER_USER_AGENT,
  };
}
