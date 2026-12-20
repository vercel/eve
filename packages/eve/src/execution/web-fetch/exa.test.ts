import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  fetchWithExa,
  normalizeExaProviderOptions,
  type WebFetchExaProviderOptions,
  type WebFetchProviderRequest,
} from "#execution/web-fetch/exa.js";
import { normalizeWebFetchProvider } from "#execution/web-fetch/execute.js";

function runExa(
  requestOverrides: Partial<WebFetchProviderRequest> = {},
  optionOverrides: Partial<Omit<WebFetchExaProviderOptions, "kind">> = {},
) {
  return fetchWithExa(
    {
      abortSignal: new AbortController().signal,
      format: "markdown",
      timeoutMs: 30_000,
      urls: ["https://docs.example.com/a"],
      ...requestOverrides,
    },
    normalizeExaProviderOptions({ apiKey: "exa-test-key", kind: "exa", ...optionOverrides }),
  );
}

describe("normalizeExaProviderOptions & normalizeWebFetchProvider", () => {
  it("normalizes http, exa, trimmed baseUrl, custom providers, and rejects invalid options", () => {
    expect(normalizeWebFetchProvider(undefined)).toEqual({ kind: "http" });
    expect(normalizeWebFetchProvider("http")).toEqual({ kind: "http" });
    expect(
      normalizeExaProviderOptions({ baseUrl: "  https://exa.internal/v1/  ", kind: "exa" }),
    ).toEqual({
      baseUrl: "https://exa.internal/v1",
      livecrawlTimeoutMs: 5_000,
      maxAgeHours: 1,
      maxCharacters: 50_000,
      promptMode: "summary",
    });

    const custom = { fetch: vi.fn(async () => []), kind: "custom" as const };
    expect(normalizeWebFetchProvider(custom)).toEqual({ adapter: custom, kind: "custom" });

    expect(() => normalizeExaProviderOptions({ kind: "exa", livecrawlTimeoutMs: 0 })).toThrow(
      "livecrawlTimeoutMs",
    );
    expect(() => normalizeExaProviderOptions({ kind: "exa", maxAgeHours: -2 })).toThrow(
      "maxAgeHours",
    );
    expect(() => normalizeExaProviderOptions({ kind: "exa", maxCharacters: 0 })).toThrow(
      "maxCharacters",
    );
    expect(() => normalizeExaProviderOptions({ baseUrl: "ftp://api.exa.ai", kind: "exa" })).toThrow(
      "http:// or https://",
    );
    expect(() => normalizeWebFetchProvider({ kind: "unknown" } as never)).toThrow(
      "web_fetch provider",
    );
    expect(() =>
      normalizeExaProviderOptions({ kind: "exa", liveCrawlTimeoutMs: 2_000 } as never),
    ).toThrow("Unknown Exa web_fetch option");
  });
});

describe("fetchWithExa", () => {
  const originalKey = process.env.EXA_API_KEY;

  beforeEach(() => {
    delete process.env.EXA_API_KEY;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalKey === undefined) delete process.env.EXA_API_KEY;
    else process.env.EXA_API_KEY = originalKey;
  });

  it("throws an actionable error when EXA_API_KEY and provider.apiKey are missing", async () => {
    await expect(
      fetchWithExa(
        {
          abortSignal: new AbortController().signal,
          format: "markdown",
          timeoutMs: 30_000,
          urls: ["https://docs.example.com/a"],
        },
        normalizeExaProviderOptions({ kind: "exa" }),
      ),
    ).rejects.toThrow("EXA_API_KEY");
  });

  it("sends livecrawl + cache-fallback defaults with redirect: error, batches URLs, preserves resolved final URLs, and maps per-URL statuses", async () => {
    process.env.EXA_API_KEY = "exa-secret-key";
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (url, init) => {
        capturedUrl = String(url);
        capturedInit = init;
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "https://docs.example.com/a",
                text: "# Page A\n\nRendered content",
                title: "Page A",
                url: "https://docs.example.com/a-final",
              },
            ],
            statuses: [
              { id: "https://docs.example.com/a", source: "crawled", status: "success" },
              {
                error: { httpStatusCode: 404, tag: "CRAWL_NOT_FOUND" },
                id: "https://docs.example.com/missing",
                status: "error",
              },
            ],
          }),
          { headers: { "content-type": "application/json" }, status: 200 },
        );
      }),
    );

    const pages = await fetchWithExa(
      {
        abortSignal: new AbortController().signal,
        format: "markdown",
        timeoutMs: 30_000,
        urls: ["https://docs.example.com/a", "https://docs.example.com/missing"],
      },
      normalizeExaProviderOptions({ kind: "exa" }),
    );

    expect(capturedUrl).toBe("https://api.exa.ai/contents");
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.redirect).toBe("error");
    expect((capturedInit!.headers as Record<string, string>)["x-api-key"]).toBe("exa-secret-key");
    expect(JSON.parse(String(capturedInit?.body))).toEqual({
      livecrawlTimeout: 5_000,
      maxAgeHours: 1,
      text: { maxCharacters: 50_000 },
      urls: ["https://docs.example.com/a", "https://docs.example.com/missing"],
    });

    expect(pages).toEqual([
      {
        content: "# Page A\n\nRendered content",
        contentType: "text/markdown",
        source: "crawled",
        title: "Page A",
        url: "https://docs.example.com/a-final",
      },
      {
        content: "Request failed (CRAWL_NOT_FOUND, HTTP 404)",
        contentType: "text/plain",
        error: "Request failed (CRAWL_NOT_FOUND, HTTP 404)",
        url: "https://docs.example.com/missing",
      },
    ]);
  });

  it("keeps item.id precedence over redirected item.url in batch collisions", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              results: [
                {
                  id: "https://docs.example.com/a",
                  text: "Redirected from A",
                  url: "https://docs.example.com/b",
                },
                {
                  id: "https://docs.example.com/b",
                  text: "Original B",
                  url: "https://docs.example.com/b",
                },
              ],
            }),
            { status: 200 },
          ),
      ),
    );

    const pages = await runExa({
      urls: ["https://docs.example.com/a", "https://docs.example.com/b"],
    });

    expect(pages[0]).toMatchObject({
      content: "Redirected from A",
      url: "https://docs.example.com/b",
    });
    expect(pages[1]).toMatchObject({
      content: "Original B",
      url: "https://docs.example.com/b",
    });
  });

  it("sends summary or highlights when prompt is provided and clamps livecrawlTimeout to timeoutMs", async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            results: [
              {
                highlights: ["Chunk 1", "Chunk 2"],
                id: "https://docs.example.com/a",
                summary: "Concise answer",
                url: "https://docs.example.com/a",
              },
            ],
            statuses: [{ id: "https://docs.example.com/a", source: "cached", status: "success" }],
          }),
          { status: 200 },
        );
      }),
    );

    const summaryPages = await runExa(
      { prompt: "What changed?", timeoutMs: 2_000 },
      { maxAgeHours: "fallback", promptMode: "summary" },
    );
    expect(bodies[0]).toEqual({
      livecrawlTimeout: 2_000,
      summary: { query: "What changed?" },
      urls: ["https://docs.example.com/a"],
    });
    expect(summaryPages[0]).toMatchObject({ content: "Concise answer", source: "cached" });

    const highlightPages = await runExa(
      { prompt: "Pricing?" },
      { maxCharacters: 12_000, promptMode: "highlights" },
    );
    expect(bodies[1]).toEqual({
      highlights: { maxCharacters: 12_000, query: "Pricing?" },
      livecrawlTimeout: 5_000,
      maxAgeHours: 1,
      urls: ["https://docs.example.com/a"],
    });
    expect(highlightPages[0]?.content).toBe("Chunk 1\n\nChunk 2");
  });

  it("redacts API keys in upstream HTTP errors and rejects oversized responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(
        async () =>
          new Response(JSON.stringify({ error: "Upstream failed for key exa-super-secret" }), {
            status: 500,
          }),
      ),
    );

    const err = await runExa({}, { apiKey: "exa-super-secret" }).catch((e: unknown) =>
      e instanceof Error ? e.message : String(e),
    );
    expect(err).toContain("HTTP 500");
    expect(err).toContain("[REDACTED]");
    expect(err).not.toContain("exa-super-secret");

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(
        async () =>
          new Response("", {
            headers: { "content-length": String(20 * 1024 * 1024) },
            status: 200,
          }),
      ),
    );

    await expect(runExa()).rejects.toThrow("response too large");
  });
});
