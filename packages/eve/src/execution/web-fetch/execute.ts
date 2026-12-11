import { EVE_PACKAGE_NAME } from "#shared/package-name.js";
import { truncateWithMetadata } from "#sandbox/runtime/truncate-output.js";
import { extractTextFromHtml } from "#execution/web-fetch/html.js";
import { convertHtmlToMarkdown } from "#shared/html-to-markdown.js";
import { requestPublicUrl } from "#execution/web-fetch/request.js";

const MAX_RESPONSE_SIZE = 5 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;

const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

type Format = "html" | "markdown" | "text";

export interface WebFetchInput {
  readonly format?: Format;
  readonly timeout?: number;
  readonly url: string;
}

interface WebFetchExecuteOptions {
  readonly abortSignal?: AbortSignal;
}

interface WebFetchResult {
  readonly content: string;
  readonly contentType: string;
  readonly url: string;
  readonly truncated: boolean;
}

export async function executeWebFetchTool(
  args: WebFetchInput,
  options?: WebFetchExecuteOptions,
): Promise<WebFetchResult> {
  const { url, format = "markdown", timeout } = args;

  const timeoutMs = Math.min(
    timeout !== undefined ? timeout * 1000 : DEFAULT_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
  );

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal =
    options?.abortSignal === undefined
      ? timeoutSignal
      : AbortSignal.any([options.abortSignal, timeoutSignal]);
  const headers = buildHeaders(format);

  const initial = await requestPublicUrl(url, {
    headers,
    maxResponseSize: MAX_RESPONSE_SIZE,
    signal,
  });

  const response =
    initial.status === 403 && initial.headers.get("cf-mitigated") === "challenge"
      ? await requestPublicUrl(url, {
          headers: { ...headers, "User-Agent": EVE_PACKAGE_NAME },
          maxResponseSize: MAX_RESPONSE_SIZE,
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

  const { text: content, truncated } = truncateWithMetadata(rawContent, { direction: "head" });

  return {
    content,
    contentType,
    truncated,
    url,
  };
}

function buildHeaders(format: Format): Record<string, string> {
  let accept: string;

  if (format === "markdown") {
    accept =
      "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1";
  } else if (format === "text") {
    accept = "text/plain;q=1.0, text/markdown;q=0.9, text/html;q=0.8, */*;q=0.1";
  } else {
    accept =
      "text/html;q=1.0, application/xhtml+xml;q=0.9, text/plain;q=0.8, text/markdown;q=0.7, */*;q=0.1";
  }

  return {
    Accept: accept,
    "Accept-Language": "en-US,en;q=0.9",
    "User-Agent": BROWSER_USER_AGENT,
  };
}
