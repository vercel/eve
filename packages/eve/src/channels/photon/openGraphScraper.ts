export interface OpenGraphScraperOptions {
  readonly url: string;
  readonly timeout?: number;
  readonly fetchOptions?: RequestInit;
}

export interface OpenGraphImage {
  readonly url: string;
  readonly type?: string;
}

export interface OpenGraphResult {
  readonly ogTitle?: string;
  readonly ogDescription?: string;
  readonly ogSiteName?: string;
  readonly ogImage?: OpenGraphImage[];
  readonly twitterTitle?: string;
  readonly twitterDescription?: string;
  readonly twitterImage?: OpenGraphImage[];
  readonly success: boolean;
}

export interface OpenGraphScraperResponse {
  readonly error: boolean;
  readonly result: OpenGraphResult;
}

const MAX_HTML_BYTES = 1024 * 1024;

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: "\u00a0",
  quot: '"',
};

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/giu, (match, entity: string) => {
    if (entity.startsWith("#")) {
      const codePoint =
        entity[1] === "x" || entity[1] === "X"
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
      return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : match;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function parseAttributes(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const pattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
  for (const match of tag.matchAll(pattern)) {
    const name = match[1]?.toLowerCase();
    if (name === undefined || attributes.has(name)) continue;
    attributes.set(name, decodeEntities(match[2] ?? match[3] ?? match[4] ?? ""));
  }
  return attributes;
}

export function extractMetaTags(html: string): Map<string, string> {
  const tags = new Map<string, string>();
  const withoutComments = html.replace(/<!--[\s\S]*?-->/gu, "");
  for (const match of withoutComments.matchAll(/<meta\b([^>]*)>/giu)) {
    const attributes = parseAttributes(match[1] ?? "");
    const key = (attributes.get("property") ?? attributes.get("name"))?.trim().toLowerCase();
    const content = attributes.get("content");
    if (key === undefined || key.length === 0 || content === undefined) continue;
    if (!tags.has(key)) tags.set(key, content);
  }
  return tags;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

function image(url: string | undefined, type?: string): OpenGraphImage[] | undefined {
  const resolvedUrl = nonEmpty(url);
  if (resolvedUrl === undefined) return undefined;
  const resolvedType = nonEmpty(type);
  return [
    resolvedType === undefined ? { url: resolvedUrl } : { url: resolvedUrl, type: resolvedType },
  ];
}

export function parseOpenGraph(html: string): OpenGraphResult {
  const tags = extractMetaTags(html);
  const result: Record<string, unknown> = {
    ogTitle: nonEmpty(tags.get("og:title")),
    ogDescription: nonEmpty(tags.get("og:description")),
    ogSiteName: nonEmpty(tags.get("og:site_name")),
    ogImage: image(
      tags.get("og:image") ?? tags.get("og:image:url") ?? tags.get("og:image:secure_url"),
      tags.get("og:image:type"),
    ),
    twitterTitle: nonEmpty(tags.get("twitter:title")),
    twitterDescription: nonEmpty(tags.get("twitter:description")),
    twitterImage: image(tags.get("twitter:image") ?? tags.get("twitter:image:src")),
  };
  for (const key of Object.keys(result)) {
    if (result[key] === undefined) delete result[key];
  }
  return { ...result, success: true } as OpenGraphResult;
}

async function readCappedText(response: Response): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let text = "";
  let received = 0;
  try {
    while (received < MAX_HTML_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      text += decoder.decode(value, { stream: true });
      if (/<\/head\s*>/iu.test(text)) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return text + decoder.decode();
}

function failure(): OpenGraphScraperResponse {
  return { error: true, result: { success: false } };
}

export default async function openGraphScraper(
  options: OpenGraphScraperOptions,
): Promise<OpenGraphScraperResponse> {
  try {
    const timeoutSeconds = options.timeout ?? 10;
    const response = await fetch(options.url, {
      ...options.fetchOptions,
      headers: { accept: "text/html", ...headersRecord(options.fetchOptions?.headers) },
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return failure();
    }
    const contentType = response.headers.get("content-type")?.toLowerCase();
    if (contentType !== undefined && !contentType.includes("text/")) {
      await response.body?.cancel().catch(() => undefined);
      return failure();
    }
    return { error: false, result: parseOpenGraph(await readCappedText(response)) };
  } catch {
    return failure();
  }
}

function headersRecord(headers: RequestInit["headers"]): Record<string, string> {
  return headers === undefined ? {} : Object.fromEntries(new Headers(headers).entries());
}
