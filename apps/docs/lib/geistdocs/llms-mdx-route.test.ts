import { track } from "@vercel/analytics/server";
import { connection } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

vi.mock("next/server", () => ({
  connection: vi.fn(async () => {}),
}));

vi.mock("@vercel/analytics/server", () => ({
  track: vi.fn(),
}));

vi.mock("@/lib/geistdocs/source", async () => {
  const { createSource } = await import("@vercel/geistdocs/source");
  const { config } = await import("@/lib/geistdocs/config");

  return {
    geistdocsSource: createSource({
      config,
      docs: {
        toFumadocsSource: () => ({
          files: [
            {
              type: "page" as const,
              path: "guides/dynamic-capabilities/index.md",
              slugs: ["guides", "dynamic-capabilities"],
              data: {
                title: "Dynamic Capabilities",
                description:
                  "Compute models, subagents, connections, tools, skills, and instructions from the session with defineDynamic.",
                getText: async () =>
                  "# Dynamic Capabilities\n\nCompute capabilities dynamically per session.",
              },
            },
          ],
        }),
      },
      id: "docs",
      label: "Docs",
    }),
  };
});

const routeModule = await import("@/app/[lang]/llms.mdx/[[...slug]]/route");

const invokeRoute = (url: string, slug: string[], init?: RequestInit) =>
  routeModule.GET(new Request(url, init), {
    params: Promise.resolve({ lang: "en", slug }),
  });

describe("/[lang]/llms.mdx/[[...slug]] route", () => {
  afterEach(() => {
    vi.mocked(connection).mockClear();
    vi.mocked(track).mockClear();
  });

  it("renders dynamically without static prerender exports", () => {
    expect("generateStaticParams" in routeModule).toBe(false);
    expect("dynamic" in routeModule).toBe(false);
    expect("revalidate" in routeModule).toBe(false);
  });

  it("awaits connection() before handling the request", async () => {
    vi.mocked(connection).mockRejectedValueOnce(new Error("connection aborted"));
    const request = new Request("https://eve.dev/docs/nonexistent-page.md");
    const urlSpy = vi.spyOn(request, "url", "get");
    const headersSpy = vi.spyOn(request, "headers", "get");
    const paramsSpy = vi.fn(() => Promise.resolve({ lang: "en", slug: ["nonexistent-page"] }));

    await expect(
      routeModule.GET(request, {
        get params() {
          return paramsSpy();
        },
      }),
    ).rejects.toThrow("connection aborted");

    expect(connection).toHaveBeenCalledTimes(1);
    expect(paramsSpy).not.toHaveBeenCalled();
    expect(urlSpy).not.toHaveBeenCalled();
    expect(headersSpy).not.toHaveBeenCalled();
  });

  it.each([
    {
      expectedPath: "/docs/dynamic-configuration",
      expectedSuggestions: "1-5",
      expectedSurface: "docs",
      slug: ["dynamic-configuration"],
      url: "https://eve.dev/docs/dynamic-configuration.md",
    },
    {
      expectedPath: "/integrations/nonexistent",
      expectedSuggestions: "1-5",
      expectedSurface: "integrations",
      slug: ["integrations", "nonexistent"],
      url: "https://eve.dev/integrations/nonexistent.md",
    },
  ])(
    "returns 404 Markdown without canonical Link for missing $url",
    async ({ expectedPath, expectedSuggestions, expectedSurface, slug, url }) => {
      const response = await invokeRoute(url, slug);

      expect(connection).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(response.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=300");
      expect(response.headers.get("x-geistdocs-not-found")).toBe("1");
      expect(response.headers.get("x-robots-tag")).toContain("noindex");
      expect(response.headers.get("link")).toBeNull();

      const body = await response.text();
      expect(body).toContain("# Page Not Found");
      expect(body).toContain(`\`${expectedPath}\` does not exist.`);

      expect(track).toHaveBeenCalledWith(
        "Served smart Markdown 404",
        {
          format: "md",
          path: new URL(url).pathname,
          suggestions: expectedSuggestions,
          surface: expectedSurface,
        },
        { request: expect.any(Request) },
      );
    },
  );

  it.each([
    {
      expectedBody: "title: Dynamic Capabilities",
      expectedCanonicalPath: "/docs/guides/dynamic-capabilities",
      slug: ["guides", "dynamic-capabilities"],
      url: "https://eve.dev/docs/guides/dynamic-capabilities.md",
    },
    {
      expectedBody: "title: Slack",
      expectedCanonicalPath: "/integrations/slack",
      slug: ["integrations", "slack"],
      url: "https://eve.dev/integrations/slack.md",
    },
  ])(
    "returns 200 Markdown with Cache-Control and canonical Link for existing $url",
    async ({ expectedBody, expectedCanonicalPath, slug, url }) => {
      const response = await invokeRoute(url, slug);

      expect(connection).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/markdown");
      expect(response.headers.get("cache-control")).toBe(
        "public, max-age=0, s-maxage=86400, stale-while-revalidate=604800",
      );
      expect(response.headers.get("x-geistdocs-not-found")).toBeNull();
      expect(response.headers.get("link")).toMatch(
        new RegExp(`^<https?://[^>]+${expectedCanonicalPath}>; rel="canonical"$`),
      );
      expect(await response.text()).toContain(expectedBody);
      expect(track).not.toHaveBeenCalled();
    },
  );
});
