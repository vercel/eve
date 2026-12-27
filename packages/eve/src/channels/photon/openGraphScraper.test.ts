import { afterEach, describe, expect, it, vi } from "vitest";

import openGraphScraper, { parseOpenGraph } from "#channels/photon/openGraphScraper.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(response: () => Response): Array<{ url: string; headers: Headers }> {
  const requests: Array<{ url: string; headers: Headers }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      requests.push({ url: String(input), headers: new Headers(init?.headers) });
      return response();
    }),
  );
  return requests;
}

describe("parseOpenGraph", () => {
  it("reads the Open Graph and Twitter fields @spectrum-ts/core uses", () => {
    const html = `<!doctype html><html><head>
      <!-- <meta property="og:title" content="commented out"> -->
      <meta property="og:title" content="Tom &amp; Jerry &#39;s &#x1F600;">
      <meta content='A cat and a mouse' property='og:description'>
      <meta property="og:site_name" content="  Example  ">
      <meta property="og:image" content="/cover.png">
      <meta property="og:image:type" content="image/png">
      <meta property="og:title" content="second title is ignored">
      <meta name="twitter:title" content="Twitter title">
      <meta name="twitter:description" content="Twitter description">
      <meta name="twitter:image" content="https://cdn.example.com/t.jpg" />
      <meta name="viewport" content="width=device-width">
    </head><body></body></html>`;

    expect(parseOpenGraph(html)).toEqual({
      ogDescription: "A cat and a mouse",
      ogImage: [{ type: "image/png", url: "/cover.png" }],
      ogSiteName: "Example",
      ogTitle: "Tom & Jerry 's \u{1F600}",
      success: true,
      twitterDescription: "Twitter description",
      twitterImage: [{ url: "https://cdn.example.com/t.jpg" }],
      twitterTitle: "Twitter title",
    });
  });

  it("omits fields the page does not set", () => {
    expect(parseOpenGraph("<html><head><title>x</title></head></html>")).toEqual({
      success: true,
    });
  });
});

describe("openGraphScraper", () => {
  it("fetches the page with the caller's headers and parses its metadata", async () => {
    const requests = stubFetch(
      () =>
        new Response('<head><meta property="og:title" content="Hello"></head><body>', {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    );

    await expect(
      openGraphScraper({
        url: "https://example.com/page",
        timeout: 5,
        fetchOptions: { headers: { "User-Agent": "spectrum-test" } },
      }),
    ).resolves.toEqual({ error: false, result: { ogTitle: "Hello", success: true } });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("https://example.com/page");
    expect(requests[0]?.headers.get("accept")).toBe("text/html");
    expect(requests[0]?.headers.get("user-agent")).toBe("spectrum-test");
  });

  it("reports an error for non-HTML and failed responses instead of throwing", async () => {
    stubFetch(() => new Response("{}", { headers: { "content-type": "application/json" } }));
    await expect(openGraphScraper({ url: "https://example.com/a" })).resolves.toMatchObject({
      error: true,
    });

    stubFetch(
      () =>
        new Response('<meta property="og:title" content="Not found">', {
          headers: { "content-type": "text/html" },
          status: 404,
        }),
    );
    await expect(openGraphScraper({ url: "https://example.com/b" })).resolves.toMatchObject({
      error: true,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    await expect(openGraphScraper({ url: "https://example.com/c" })).resolves.toMatchObject({
      error: true,
    });
  });
});
