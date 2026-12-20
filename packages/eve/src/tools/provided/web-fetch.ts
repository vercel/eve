import {
  executeWebFetchBatchTool,
  executeWebFetchTool,
  normalizeWebFetchProvider,
  resolveConfiguredUrlPolicy,
  type WebFetchBatchInput,
  type WebFetchInput,
} from "#execution/web-fetch/execute.js";
import type {
  WebFetchCustomProvider,
  WebFetchExaProviderOptions,
  WebFetchProviderName,
  WebFetchProviderOption,
  WebFetchProviderPage,
  WebFetchProviderRequest,
} from "#execution/web-fetch/exa.js";
import {
  seenUrls,
  type SeenUrlsOptions,
  type WebFetchContextMessage,
  type WebFetchUrlPolicy,
  type WebFetchUrlPolicyDecision,
  type WebFetchUrlPolicyFn,
  type WebFetchUrlPolicyRequest,
} from "#execution/web-fetch/url-policy.js";
import type { JsonObject } from "#shared/json.js";
import { defineTool, type ToolDefinition } from "#tools/definition.js";
import { toolOutput } from "#tools/model-output-builders.js";
import type { ToolModelOutput } from "#tools/model-output.js";
import { defineJsonSchema } from "#tools/schema.js";
import { toolLabel } from "#tools/tool-label.js";
import { frameworkTool } from "./framework-tool.js";

export {
  seenUrls,
  type SeenUrlsOptions,
  type WebFetchContextMessage,
  type WebFetchCustomProvider,
  type WebFetchExaProviderOptions,
  type WebFetchProviderName,
  type WebFetchProviderOption,
  type WebFetchProviderPage,
  type WebFetchProviderRequest,
  type WebFetchUrlPolicy,
  type WebFetchUrlPolicyDecision,
  type WebFetchUrlPolicyFn,
  type WebFetchUrlPolicyRequest,
};

const DEFAULT_PROVIDER_MAX_URLS = 10;
const MAX_BATCH_URLS = 20;

/**
 * Input to the provided `web_fetch` tool: the `https:` URL to fetch, the format to return, and a
 * timeout in seconds.
 */
export interface WebFetchToolInput {
  format?: "markdown" | "text" | "html";
  timeout?: number;
  url: string;
}

/**
 * Result of the provided `web_fetch` tool: the fetched content, its content type, the URL, and
 * whether the content was truncated.
 */
export interface WebFetchToolOutput {
  content: string;
  contentType: string;
  truncated: boolean;
  url: string;
}

/**
 * Input to a provider-backed or multi-URL `web_fetch` tool created with {@link createWebFetch}.
 * Accepts either a single `url` or a batch of `urls`, plus an optional `prompt` for
 * provider-backed prompt-focused summaries.
 */
export interface WebFetchBatchToolInput {
  format?: "markdown" | "text" | "html";
  prompt?: string;
  timeout?: number;
  url?: string;
  urls?: string[];
}

/**
 * One fetched page returned by {@link createWebFetch}, extending {@link WebFetchToolOutput} with
 * optional provider metadata (`title`, cache/crawl `source`, and per-URL `error`).
 */
export interface WebFetchPageResult extends WebFetchToolOutput {
  readonly error?: string;
  readonly source?: "cached" | "crawled";
  readonly title?: string;
}

/**
 * Result of a provider-backed or multi-URL `web_fetch` tool created with {@link createWebFetch}:
 * a single {@link WebFetchPageResult} when called with `url`, or `{ results }` when called with
 * `urls`.
 */
export type WebFetchBatchToolOutput =
  | WebFetchPageResult
  | { readonly results: readonly WebFetchPageResult[] };

/**
 * Options for {@link createWebFetch} when keeping the default single-URL HTTP fetcher (for
 * example, adding a {@link WebFetchUrlPolicy} exfiltration guard).
 */
export interface WebFetchHttpToolOptions {
  /** Maximum URLs accepted per call. Defaults to `1` for `"http"`. */
  readonly maxUrls?: 1;
  /** Fetch backend. Omit or pass `"http"` for eve's built-in SSRF-checked HTTP GET fetcher. */
  readonly provider?: "http";
  /**
   * Optional URL admission guard evaluated before fetching a URL (and before following HTTP
   * redirects). Pass `"seen-only"`, {@link seenUrls}, or a custom {@link WebFetchUrlPolicyFn}.
   */
  readonly urlPolicy?: WebFetchUrlPolicy;
}

/**
 * Options for {@link createWebFetch}: choose a fetch `provider` (`"http"`, `"exa"`, Exa options,
 * or a custom backend), enable multi-URL batching with `maxUrls`, and attach a `urlPolicy`
 * exfiltration guard.
 */
export interface WebFetchToolOptions {
  /**
   * Maximum URLs accepted per call (`1`–`20`). Defaults to `1` for `"http"` and `10` for `"exa"`
   * and custom providers.
   */
  readonly maxUrls?: number;
  /**
   * Fetch backend: `"http"` (default), `"exa"` (JS-rendered pages via Exa Contents with 5s
   * livecrawl and cache fallback), `{ kind: "exa", ... }`, or `{ kind: "custom", fetch }`.
   */
  readonly provider?: WebFetchProviderOption;
  /**
   * Optional URL admission guard evaluated before fetching any URL (and before following HTTP
   * redirects). Pass `"seen-only"`, {@link seenUrls}, or a custom {@link WebFetchUrlPolicyFn}.
   */
  readonly urlPolicy?: WebFetchUrlPolicy;
}

export const WEB_FETCH_INPUT_SCHEMA = defineJsonSchema<WebFetchToolInput>(
  {
    type: "object",
    properties: {
      format: {
        type: "string",
        enum: ["markdown", "text", "html"],
        description:
          'The format to return the content in (text, markdown, or html). HTML responses are automatically converted to the requested format. Defaults to "markdown".',
      },
      timeout: {
        type: "number",
        description: "Optional timeout in seconds, greater than 0. Defaults to 30, max 120.",
      },
      url: {
        type: "string",
        description: "The fully-formed URL to fetch content from. Must start with https://.",
      },
    },
    required: ["url"],
    additionalProperties: false,
  },
  (input) =>
    input.timeout !== undefined && !(input.timeout > 0)
      ? "timeout must be greater than 0 seconds."
      : undefined,
);

export const WEB_FETCH_OUTPUT_SCHEMA = defineJsonSchema<WebFetchToolOutput>({
  type: "object",
  properties: {
    content: { type: "string" },
    contentType: { type: "string" },
    truncated: { type: "boolean" },
    url: { type: "string" },
  },
  required: ["content", "contentType", "truncated", "url"],
  additionalProperties: false,
});

const WEB_FETCH_PAGE_SCHEMA: JsonObject = {
  type: "object",
  properties: {
    content: { type: "string" },
    contentType: { type: "string" },
    error: { type: "string" },
    source: { type: "string", enum: ["cached", "crawled"] },
    title: { type: "string" },
    truncated: { type: "boolean" },
    url: { type: "string" },
  },
  required: ["content", "contentType", "truncated", "url"],
  additionalProperties: false,
};

const WEB_FETCH_BATCH_OUTPUT_SCHEMA = defineJsonSchema<WebFetchBatchToolOutput>({
  anyOf: [
    WEB_FETCH_PAGE_SCHEMA,
    {
      type: "object",
      properties: {
        results: {
          type: "array",
          items: WEB_FETCH_PAGE_SCHEMA,
        },
      },
      required: ["results"],
      additionalProperties: false,
    },
  ],
});

const DEFAULT_HTTP_DESCRIPTION =
  "Fetch an `https://` URL and return its content as markdown, text, or html (max 5 MB response, capped at 50 KB / 2000 lines).";

/**
 * Creates a configured `web_fetch` tool with an optional URL admission / seen-URL exfiltration
 * guard (`urlPolicy`), fetch backend (`provider`, such as `"exa"` for JS-rendered pages, 5s
 * livecrawl with cache fallback, and prompt-focused summaries), and multi-URL batching (`maxUrls`).
 *
 * @example
 * ```ts
 * // agent/tools/web_fetch.ts
 * import { createWebFetch, seenUrls } from "eve/tools/web_fetch";
 *
 * export default createWebFetch({
 *   provider: "exa",
 *   urlPolicy: seenUrls({ allowDomains: ["vercel.com"] }),
 * });
 * ```
 */
export function createWebFetch(
  options?: WebFetchHttpToolOptions,
): ToolDefinition<WebFetchToolInput, WebFetchToolOutput>;
export function createWebFetch(
  options: WebFetchToolOptions,
): ToolDefinition<WebFetchBatchToolInput, WebFetchBatchToolOutput>;
export function createWebFetch(
  options: WebFetchToolOptions = {},
):
  | ToolDefinition<WebFetchToolInput, WebFetchToolOutput>
  | ToolDefinition<WebFetchBatchToolInput, WebFetchBatchToolOutput> {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new TypeError("createWebFetch options must be an object.");
  }
  const unknownKeys = Object.keys(options).filter(
    (key) => key !== "maxUrls" && key !== "provider" && key !== "urlPolicy",
  );
  if (unknownKeys.length > 0) {
    throw new TypeError(`createWebFetch options do not support ${unknownKeys.join(", ")}.`);
  }

  const provider = normalizeWebFetchProvider(options.provider);
  const urlPolicy = resolveConfiguredUrlPolicy(options.urlPolicy);
  const defaultMaxUrls = provider.kind === "http" ? 1 : DEFAULT_PROVIDER_MAX_URLS;
  const maxUrls = options.maxUrls ?? defaultMaxUrls;
  if (!Number.isInteger(maxUrls) || maxUrls < 1 || maxUrls > MAX_BATCH_URLS) {
    throw new TypeError(
      `createWebFetch maxUrls must be an integer between 1 and ${MAX_BATCH_URLS}.`,
    );
  }

  if (provider.kind === "http" && maxUrls === 1) {
    return frameworkTool(
      defineTool({
        description: DEFAULT_HTTP_DESCRIPTION,
        async execute(input, ctx) {
          return await executeWebFetchTool(input as WebFetchInput, {
            abortSignal: ctx.abortSignal,
            ctx,
            provider,
            ...(urlPolicy !== undefined && { urlPolicy }),
          });
        },
        inputSchema: WEB_FETCH_INPUT_SCHEMA,
        label: { start: (input) => toolLabel("Fetch", input.url) },
        outputSchema: WEB_FETCH_OUTPUT_SCHEMA,
        toModelOutput: webFetchModelOutput,
      }),
    );
  }

  const supportsPrompt = provider.kind !== "http";
  const inputSchema = buildBatchInputSchema(maxUrls, supportsPrompt);
  const description = buildConfiguredDescription(provider.kind, maxUrls);

  return frameworkTool(
    defineTool({
      description,
      async execute(input, ctx) {
        return await executeWebFetchBatchTool(input as WebFetchBatchInput, {
          abortSignal: ctx.abortSignal,
          ctx,
          provider,
          ...(urlPolicy !== undefined && { urlPolicy }),
        });
      },
      inputSchema,
      label: { start: resolveBatchFetchLabel },
      outputSchema: WEB_FETCH_BATCH_OUTPUT_SCHEMA,
      toModelOutput: webFetchBatchModelOutput,
    }),
  );
}

/**
 * The provided `web_fetch` tool, which lets the agent fetch an `https:` URL and read its content as
 * Markdown, plain text, or HTML.
 */
export const webFetch: ToolDefinition<WebFetchToolInput, WebFetchToolOutput> =
  /*#__PURE__*/ createWebFetch();

function buildBatchInputSchema(maxUrls: number, supportsPrompt: boolean) {
  const properties: Record<string, JsonObject> = {
    format: {
      type: "string",
      enum: ["markdown", "text", "html"],
      description:
        'The format to return the content in (text, markdown, or html). Defaults to "markdown".',
    },
    timeout: {
      type: "number",
      description: "Optional timeout in seconds, greater than 0. Defaults to 30, max 120.",
    },
    url: {
      type: "string",
      description:
        "A single fully-formed https:// URL to fetch. Provide either url or urls, not both.",
    },
  };
  if (maxUrls > 1) {
    properties.urls = {
      type: "array",
      items: { type: "string" },
      description: `Up to ${maxUrls} fully-formed https:// URLs to fetch in one batch. Provide either url or urls, not both.`,
    };
  }
  if (supportsPrompt) {
    properties.prompt = {
      type: "string",
      description:
        "Optional question or focus describing what information to extract from the page(s).",
    };
  }

  return defineJsonSchema<WebFetchBatchToolInput>(
    {
      type: "object",
      properties,
      additionalProperties: false,
    },
    (input) => {
      if (input.timeout !== undefined && !(input.timeout > 0)) {
        return "timeout must be greater than 0 seconds.";
      }
      const hasUrl = input.url !== undefined;
      const hasUrls = input.urls !== undefined;
      if (hasUrl && hasUrls) {
        return "Provide either url or urls, not both.";
      }
      if (!hasUrl && !hasUrls) {
        return maxUrls > 1 ? "Provide either url or urls." : "url is required.";
      }
      if (hasUrls && (input.urls!.length === 0 || input.urls!.length > maxUrls)) {
        return `urls must contain between 1 and ${maxUrls} URLs.`;
      }
      return undefined;
    },
  );
}

function buildConfiguredDescription(kind: "http" | "exa" | "custom", maxUrls: number): string {
  if (kind === "exa") {
    return maxUrls > 1
      ? `Fetch one or more \`https://\` URLs (up to ${maxUrls}) with JS-rendered content extraction and return clean markdown, text, or html (capped at 50 KB / 2000 lines per URL). Pass \`prompt\` to request a focused summary for each page.`
      : "Fetch an `https://` URL with JS-rendered content extraction and return clean markdown, text, or html (capped at 50 KB / 2000 lines). Pass `prompt` to request a focused summary.";
  }
  if (kind === "custom") {
    return maxUrls > 1
      ? `Fetch one or more \`https://\` URLs (up to ${maxUrls}) and return their content as markdown, text, or html (capped at 50 KB / 2000 lines per URL).`
      : "Fetch an `https://` URL and return its content as markdown, text, or html (capped at 50 KB / 2000 lines).";
  }
  return `Fetch one or more \`https://\` URLs (up to ${maxUrls}) and return their content as markdown, text, or html (max 5 MB per response, capped at 50 KB / 2000 lines per URL).`;
}

function resolveBatchFetchLabel(input: Readonly<WebFetchBatchToolInput>): string {
  if (typeof input.url === "string" && input.url.trim() !== "") {
    return toolLabel("Fetch", input.url);
  }
  if (Array.isArray(input.urls)) {
    if (input.urls.length === 1) return toolLabel("Fetch", input.urls[0]);
    if (input.urls.length > 1) return `Fetch ${input.urls.length} URLs`;
  }
  return "Fetch";
}

const WEB_FETCH_OUTPUT_KEYS = new Set(["content", "contentType", "truncated", "url"]);
const WEB_FETCH_PAGE_KEYS = new Set([
  "content",
  "contentType",
  "error",
  "source",
  "title",
  "truncated",
  "url",
]);

function webFetchModelOutput(output: unknown): ToolModelOutput {
  if (typeof output === "string") return toolOutput.text(output);
  if (isWebFetchResult(output)) {
    return toolOutput.text(output.truncated ? `${output.content}\n[truncated]` : output.content);
  }
  return toolOutput.json(output);
}

function webFetchBatchModelOutput(output: unknown): ToolModelOutput {
  if (typeof output === "string") return toolOutput.text(output);
  if (isWebFetchPageResult(output)) {
    return toolOutput.text(output.truncated ? `${output.content}\n[truncated]` : output.content);
  }
  if (isWebFetchBatchResult(output)) {
    const sections = output.results.map((page) => {
      const heading = page.title ? `## ${page.url} — ${page.title}` : `## ${page.url}`;
      const body = page.truncated ? `${page.content}\n[truncated]` : page.content;
      return `${heading}\n\n${body}`;
    });
    return toolOutput.text(sections.join("\n\n---\n\n"));
  }
  return toolOutput.json(output);
}

function isWebFetchResult(output: unknown): output is WebFetchToolOutput {
  if (typeof output !== "object" || output === null) return false;
  const value = output as Record<string, unknown>;
  return (
    Object.keys(value).every((key) => WEB_FETCH_OUTPUT_KEYS.has(key)) &&
    typeof value.content === "string" &&
    typeof value.contentType === "string" &&
    typeof value.truncated === "boolean" &&
    typeof value.url === "string"
  );
}

function isWebFetchPageResult(output: unknown): output is WebFetchPageResult {
  if (typeof output !== "object" || output === null) return false;
  const value = output as Record<string, unknown>;
  return (
    Object.keys(value).every((key) => WEB_FETCH_PAGE_KEYS.has(key)) &&
    typeof value.content === "string" &&
    typeof value.contentType === "string" &&
    typeof value.truncated === "boolean" &&
    typeof value.url === "string" &&
    (value.error === undefined || typeof value.error === "string") &&
    (value.title === undefined || typeof value.title === "string") &&
    (value.source === undefined || value.source === "cached" || value.source === "crawled")
  );
}

function isWebFetchBatchResult(
  output: unknown,
): output is { readonly results: readonly WebFetchPageResult[] } {
  if (typeof output !== "object" || output === null) return false;
  const value = output as Record<string, unknown>;
  const keys = Object.keys(value);
  return (
    keys.length === 1 &&
    keys[0] === "results" &&
    Array.isArray(value.results) &&
    value.results.every(isWebFetchPageResult)
  );
}

export default webFetch;
