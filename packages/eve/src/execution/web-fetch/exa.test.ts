import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_EXA_LIVECRAWL_TIMEOUT_MS,
  DEFAULT_EXA_MAX_AGE_HOURS,
  DEFAULT_EXA_MAX_CHARACTERS,
  fetchWithExa,
  normalizeExaProviderOptions,
} from "#execution/web-fetch/exa.js";

describe("normalizeExaProviderOptions", () => {
  it("applies 5s livecrawl with cache-fallback defaults", () => {
    expect(normalizeExaProviderOptions({ kind: "exa" })).toEqual({
      baseUrl: "https://api.exa.ai",
      livecrawlTimeoutMs: DEFAULT_EXA_LIVECRAWL_TIMEOUT_MS,
      maxAgeHours: DEFAULT_EXA_MAX_AGE_HOURS,
      maxCharacters: DEFAULT_EXA_MAX_CHARACTERS,
      promptMode: "summary",
    });
  });

  it.each([
    [{ kind: "exa" as const, livecrawlTimeoutMs: 0 }, "livecrawlTimeoutMs"],
    [{ kind: "exa" as const, livecrawlTimeoutMs: 90_001 }, "livecrawlTimeoutMs"],
    [{ kind: "exa" as const, maxAgeHours: -2 }, "maxAgeHours"],
    [{ kind: "exa" as const, maxAgeHours: 721 }, "maxAgeHours"],
    [{ kind: "exa" as const, maxCharacters: 0 }, "maxCharacters"],
    [{ kind: "exa" as const, baseUrl: "ftp://api.exa.ai" }, "baseUrl"],
    [{ kind: "exa" as const, promptMode: "invalid" as never }, "promptMode"],
  ])("rejects invalid option %j", (options, expected) => {
    expect(() => normalizeExaProviderOptions(options)).toThrow(expected);
  });
});

describe("fetchWithExa", () => {
  const originalExaKey = process.env.EXA_API_KEY;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    delete process.env.EXA_API_KEY;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalExaKey === undefined) delete process.env.EXA_API_KEY;
    else process.env.EXA_API_KEY = originalExaKey;
  });

  it("throws an actionable error when neither provider.apiKey nor EXA_API_KEY is set", async () => {
    await expect(
      fetchWithExa(
        {
          abortSignal: new AbortController().signal,
          format: "markdown",
          timeoutMs: 30_000,
          urls: ["https://example.com"],
        },
        normalizeExaProviderOptions({ kind: "exa" }),
      ),
    ).rejects.toThrow("EXA_API_KEY");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends batched URLs with 5s livecrawl and cache fallback and maps per-URL statuses", async () => {
    process.env.EXA_API_KEY = "exa-env-key";
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          requestId: "req_1",
          results: [
            {
              id: "https://example.com/a/",
              text: "# Page A\nRendered by JS",
              title: "Page A",
              url: "https://example.com/a/",
            },
          ],
          statuses: [
            { id: "https://example.com/a/", source: "crawled", status: "success" },
            {
              error: { httpStatusCode: 404, tag: "CRAWL_NOT_FOUND" },
              id: "https://example.com/missing",
              status: "error",
            },
          ],
        }),
        { headers: { "Content-Type": "application/json" }, status: 200 },
      ),
    );

    const pages = await fetchWithExa(
      {
        abortSignal: new AbortController().signal,
        format: "markdown",
        timeoutMs: 30_000,
        urls: ["https://example.com/a", "https://example.com/missing"],
      },
      normalizeExaProviderOptions({ kind: "exa" }),
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [endpoint, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(endpoint).toBe("https://api.exa.ai/contents");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      "x-api-key": "exa-env-key",
    });
    expect(JSON.parse(String(init.body))).toEqual({
      livecrawlTimeout: 5_000,
      maxAgeHours: 1,
      text: { maxCharacters: 50_000 },
      urls: ["https://example.com/a", "https://example.com/missing"],
    });

    expect(pages).toEqual([
      {
        content: "# Page A\nRendered by JS",
        contentType: "text/markdown",
        source: "crawled",
        title: "Page A",
        url: "https://example.com/a",
      },
      {
        content: "Request failed (CRAWL_NOT_FOUND, HTTP 404)",
        contentType: "text/plain",
        error: "Request failed (CRAWL_NOT_FOUND, HTTP 404)",
        url: "https://example.com/missing",
      },
    ]);
  });

  it("sends prompt-focused summary or highlights queries and supports fallback freshness + html format", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          results: [
            {
              id: "https://nextjs.org/docs",
              summary: "cacheLife configures cache profiles.",
              title: "Caching",
              url: "https://nextjs.org/docs",
            },
          ],
          statuses: [{ id: "https://nextjs.org/docs", source: "cached", status: "success" }],
        }),
        { status: 200 },
      ),
    );

    const summaryPages = await fetchWithExa(
      {
        abortSignal: new AbortController().signal,
        format: "markdown",
        prompt: "How does cacheLife work?",
        timeoutMs: 2_500,
        urls: ["https://nextjs.org/docs"],
      },
      normalizeExaProviderOptions({
        apiKey: "explicit-key",
        kind: "exa",
        maxAgeHours: "fallback",
      }),
    );

    const summaryBody = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body));
    expect(summaryBody).toEqual({
      livecrawlTimeout: 2_500,
      summary: { query: "How does cacheLife work?" },
      urls: ["https://nextjs.org/docs"],
    });
    expect("maxAgeHours" in summaryBody).toBe(false);
    expect(summaryPages[0]).toMatchObject({
      content: "cacheLife configures cache profiles.",
      source: "cached",
      title: "Caching",
    });

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          results: [
            {
              highlights: ["Snippet 1", "Snippet 2"],
              id: "https://nextjs.org/docs",
              url: "https://nextjs.org/docs",
            },
          ],
          statuses: [{ id: "https://nextjs.org/docs", source: "crawled", status: "success" }],
        }),
        { status: 200 },
      ),
    );

    const highlightPages = await fetchWithExa(
      {
        abortSignal: new AbortController().signal,
        format: "markdown",
        prompt: "Key highlights",
        timeoutMs: 10_000,
        urls: ["https://nextjs.org/docs"],
      },
      normalizeExaProviderOptions({
        apiKey: "explicit-key",
        kind: "exa",
        maxCharacters: 8_000,
        promptMode: "highlights",
      }),
    );

    const highlightBody = JSON.parse(String((fetchMock.mock.calls[1]![1] as RequestInit).body));
    expect(highlightBody.highlights).toEqual({ maxCharacters: 8_000, query: "Key highlights" });
    expect(highlightPages[0]!.content).toBe("Snippet 1\n\nSnippet 2");

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          results: [{ id: "https://example.com", text: "<h1>Hi</h1>", url: "https://example.com" }],
        }),
        { status: 200 },
      ),
    );

    await fetchWithExa(
      {
        abortSignal: new AbortController().signal,
        format: "html",
        timeoutMs: 10_000,
        urls: ["https://example.com"],
      },
      normalizeExaProviderOptions({ apiKey: "explicit-key", kind: "exa" }),
    );
    const htmlBody = JSON.parse(String((fetchMock.mock.calls[2]![1] as RequestInit).body));
    expect(htmlBody.text).toEqual({ includeHtmlTags: true, maxCharacters: 50_000 });
  });

  it("reports auth errors clearly and redacts API keys from upstream failure payloads", async () => {
    fetchMock.mockResolvedValueOnce(new Response("Unauthorized", { status: 401 }));
    await expect(
      fetchWithExa(
        {
          abortSignal: new AbortController().signal,
          format: "markdown",
          timeoutMs: 10_000,
          urls: ["https://example.com"],
        },
        normalizeExaProviderOptions({ apiKey: "secret-exa-token", kind: "exa" }),
      ),
    ).rejects.toThrow("Exa web_fetch authentication failed (HTTP 401)");

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "Rate limited for secret-exa-token" }), { status: 429 }),
    );
    const failure = await fetchWithExa(
      {
        abortSignal: new AbortController().signal,
        format: "markdown",
        timeoutMs: 10_000,
        urls: ["https://example.com"],
      },
      normalizeExaProviderOptions({ apiKey: "secret-exa-token", kind: "exa" }),
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("HTTP 429");
    expect((failure as Error).message).not.toContain("secret-exa-token");
  });
});
