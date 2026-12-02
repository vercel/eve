import { track } from "@vercel/analytics/server";
import { afterEach, describe, expect, it, vi } from "vitest";

class DynamicServerUsageError extends Error {
  digest = "DYNAMIC_SERVER_USAGE";
}

let inStaticPrerender = false;

vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

vi.mock("next/server", () => ({
  connection: vi.fn(async () => {
    if (inStaticPrerender) {
      throw new DynamicServerUsageError(
        "Route /[lang]/llms.mdx/[[...slug]] called connection() during static prerender",
      );
    }
  }),
}));

vi.mock("@vercel/analytics/server", () => ({
  track: vi.fn(),
}));

vi.mock("@/.source/server", () => ({
  docs: {
    toFumadocsSource: () => ({
      files: [
        {
          type: "page",
          path: "guides/dynamic-capabilities/index.md",
          data: {
            title: "Dynamic Capabilities",
            description:
              "Compute models, subagents, connections, tools, skills, and instructions from the session with defineDynamic.",
            url: "/guides/dynamic-capabilities",
            getText: async () =>
              "# Dynamic Capabilities\n\nCompute capabilities dynamically per session.",
          },
        },
        {
          type: "page",
          path: "agent-config.md",
          data: {
            title: "Agent Configuration",
            description: "Configure an eve agent in agent.ts.",
            getText: async () => "# Agent Configuration\n\nConfigure your agent.",
          },
        },
      ],
    }),
  },
}));

const DYNAMIC_REQUEST_PROPS = new Set<PropertyKey>([
  "arrayBuffer",
  "blob",
  "body",
  "cookies",
  "formData",
  "headers",
  "json",
  "text",
  "url",
]);

const createStaticPrerenderRequest = (url: string, init?: RequestInit): Request =>
  new Proxy(new Request(url, init), {
    get(target, prop) {
      if (DYNAMIC_REQUEST_PROPS.has(prop)) {
        throw new DynamicServerUsageError(
          `Route /[lang]/llms.mdx/[[...slug]] couldn't be rendered statically because it used \`request.${String(prop)}\`.`,
        );
      }
      if (prop === "clone") {
        return () => createStaticPrerenderRequest(url, init);
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

type RouteModule = {
  GET: (
    request: Request,
    context: { params: Promise<{ lang: string; slug?: string[] }> },
  ) => Promise<Response>;
  generateStaticParams?: (options?: {
    params?: Promise<{ lang?: string }>;
  }) => Promise<Array<{ lang?: string; slug?: string[] }>>;
};

const classifyProductionRenderingMode = async (
  routeModule: RouteModule,
): Promise<"dynamic" | "static"> => {
  if (typeof routeModule.generateStaticParams !== "function") {
    return "dynamic";
  }

  const staticParams = await routeModule.generateStaticParams({
    params: Promise.resolve({ lang: "en" }),
  });

  inStaticPrerender = true;
  try {
    for (const entry of staticParams.slice(0, 3)) {
      const slug = entry.slug ?? [];
      const lang = entry.lang ?? "en";
      const path = slug.length > 0 ? `/en/llms.mdx/${slug.join("/")}` : "/en/llms.mdx";
      await routeModule.GET(createStaticPrerenderRequest(`http://localhost:3000${path}`), {
        params: Promise.resolve({ lang, slug }),
      });
    }
    return "static";
  } catch (error) {
    if (error instanceof DynamicServerUsageError) {
      return "dynamic";
    }
    throw error;
  } finally {
    inStaticPrerender = false;
  }
};

const invokeInProductionMode = async (
  routeModule: RouteModule,
  url: string,
  slug: string[],
  init?: RequestInit,
): Promise<Response> => {
  const mode = await classifyProductionRenderingMode(routeModule);
  if (mode === "static") {
    inStaticPrerender = true;
    try {
      return await routeModule.GET(createStaticPrerenderRequest(url, init), {
        params: Promise.resolve({ lang: "en", slug }),
      });
    } finally {
      inStaticPrerender = false;
    }
  }

  return routeModule.GET(new Request(url, init), {
    params: Promise.resolve({ lang: "en", slug }),
  });
};

const routeModule = (await import("@/app/[lang]/llms.mdx/[[...slug]]/route")) as RouteModule;

describe("/[lang]/llms.mdx/[[...slug]] route", () => {
  afterEach(() => {
    inStaticPrerender = false;
    vi.mocked(track).mockClear();
  });

  it.each([
    {
      accept: null,
      expectedFormat: "md",
      expectedPath: "/docs/nonexistent-page",
      expectedSuggestions: "0",
      expectedSurface: "docs",
      slug: ["nonexistent-page"],
      url: "https://eve.dev/docs/nonexistent-page.md",
    },
    {
      accept: null,
      expectedFormat: "mdx",
      expectedPath: "/docs/nonexistent-page",
      expectedSuggestions: "0",
      expectedSurface: "docs",
      slug: ["nonexistent-page"],
      url: "https://eve.dev/docs/nonexistent-page.mdx",
    },
    {
      accept: "text/markdown",
      expectedFormat: "accept",
      expectedPath: "/docs/nonexistent-page",
      expectedSuggestions: "0",
      expectedSurface: "docs",
      slug: ["nonexistent-page"],
      url: "https://eve.dev/docs/nonexistent-page",
    },
    {
      accept: null,
      expectedFormat: "md",
      expectedPath: "/docs/dynamic-configuration",
      expectedSuggestions: "1-5",
      expectedSurface: "docs",
      slug: ["dynamic-configuration"],
      url: "https://eve.dev/docs/dynamic-configuration.md",
    },
    {
      accept: null,
      expectedFormat: "md",
      expectedPath: "/integrations/nonexistent",
      expectedSuggestions: "1-5",
      expectedSurface: "integrations",
      slug: ["integrations", "nonexistent"],
      url: "https://eve.dev/integrations/nonexistent.md",
    },
  ])(
    "returns 404 Markdown without canonical Link for missing $url ($expectedFormat)",
    async ({
      accept,
      expectedFormat,
      expectedPath,
      expectedSuggestions,
      expectedSurface,
      slug,
      url,
    }) => {
      const response = await invokeInProductionMode(
        routeModule,
        url,
        slug,
        accept ? { headers: { accept } } : undefined,
      );

      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(response.headers.get("x-geistdocs-not-found")).toBe("1");
      expect(response.headers.get("x-robots-tag")).toContain("noindex");
      expect(response.headers.get("link")).toBeNull();

      const body = await response.text();
      expect(body).toContain("# Page Not Found");
      expect(body).toContain(`\`${expectedPath}\` does not exist.`);

      expect(track).toHaveBeenCalledWith(
        "Served smart Markdown 404",
        {
          format: expectedFormat,
          path: new URL(url).pathname,
          suggestions: expectedSuggestions,
          surface: expectedSurface,
        },
        { request: expect.any(Request) },
      );
    },
  );

  it("returns 200 Markdown with canonical Link for existing pages", async () => {
    const response = await invokeInProductionMode(
      routeModule,
      "https://eve.dev/docs/guides/dynamic-capabilities.md",
      ["guides", "dynamic-capabilities"],
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/markdown");
    expect(response.headers.get("x-geistdocs-not-found")).toBeNull();
    expect(response.headers.get("link")).toMatch(
      /^<https?:\/\/[^>]+\/docs\/guides\/dynamic-capabilities>; rel="canonical"$/,
    );
    expect(await response.text()).toContain("title: Dynamic Capabilities");
    expect(track).not.toHaveBeenCalled();
  });

  it("skips analytics for query-bearing missing Markdown requests while returning 404", async () => {
    const response = await invokeInProductionMode(
      routeModule,
      "https://eve.dev/docs/nonexistent-page.md?token=secret",
      ["nonexistent-page"],
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("link")).toBeNull();
    expect(track).not.toHaveBeenCalled();
  });
});
