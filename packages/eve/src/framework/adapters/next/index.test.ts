import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("#shared/resolve-eve-binary.js", async () => {
  const { join } = await import("node:path");
  return {
    resolveEveBinaryPath: (nextRoot: string) =>
      join(nextRoot, "node_modules", "eve", "bin", "eve.js"),
  };
});

vi.mock("./vercel-output-config.js", () => ({
  ensureEveVercelOutputConfig: vi.fn(
    async (input: {
      readonly agents: readonly {
        readonly name?: string;
        readonly servicePrefix: string;
      }[];
    }) => ({
      agents: input.agents.map((agent) => ({
        name: agent.name,
        servicePrefix: agent.servicePrefix,
      })),
    }),
  ),
}));

const { ensureEveVercelOutputConfig } = await import("./vercel-output-config.js");

vi.mock("./server.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./server.js")>();
  return {
    ...original,
    resolveEveDestinationPrefix: vi.fn(original.resolveEveDestinationPrefix),
  };
});

const { resolveEveDestinationPrefix } = await import("./server.js");

vi.mock("#internal/build/host/workspace-extensions.js", () => ({
  buildWorkspaceExtensions: vi.fn(async () => undefined),
}));

const { buildWorkspaceExtensions } = await import("#internal/build/host/workspace-extensions.js");

import { withEve } from "./index.js";
import type { NextConfig as EveNextConfig } from "next";
type EveNextRewriteSections = Extract<
  Awaited<ReturnType<NonNullable<EveNextConfig["rewrites"]>>>,
  { beforeFiles?: unknown; afterFiles?: unknown; fallback?: unknown }
>;

const EVE_NEXT_SERVICE_PREFIX = "/_eve_internal/eve";
const expectSafeRewriteSource = (prefix: string) =>
  expect.stringMatching(new RegExp(`^${prefix.replaceAll("/", "\\/")}\\/:path\\(.+\\)\\+$`));

interface TestConfig extends EveNextConfig {
  readonly basePath?: string;
}

async function resolveConfig(config: ReturnType<typeof withEve<TestConfig>>): Promise<TestConfig> {
  return await config("phase-test", {
    defaultConfig: {},
  });
}

describe("withEve", () => {
  afterEach(() => {
    vi.mocked(resolveEveDestinationPrefix).mockClear();
    vi.mocked(ensureEveVercelOutputConfig).mockClear();
    vi.mocked(buildWorkspaceExtensions).mockClear();
    vi.unstubAllEnvs();
  });

  it("builds each agent's workspace extensions while Next.js is building", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL", "1");

    await withEve<TestConfig>(
      {},
      { agents: { billing: "./agents/billing", support: "./agents/support" } },
    )("phase-production-build", { defaultConfig: {} });

    expect(vi.mocked(buildWorkspaceExtensions).mock.calls).toEqual([
      [expect.stringMatching(/\/agents\/billing$/)],
      [expect.stringMatching(/\/agents\/support$/)],
    ]);
  });

  it("does not build workspace extensions outside the Next.js build phase", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL", "1");

    await resolveConfig(withEve<TestConfig>({}));

    expect(buildWorkspaceExtensions).not.toHaveBeenCalled();
  });

  it("does not add Next.js rewrites on Vercel", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_URL", "preview.example.com");

    const config = await resolveConfig(withEve<TestConfig>({}));
    const rewrites = await config.rewrites?.();

    expect(rewrites).toBeUndefined();
  });

  it("omits the basePath override so Next.js applies a configured basePath", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EVE_NEXT_PRODUCTION_ORIGIN", "https://agent.example.com");

    const config = await resolveConfig(
      withEve<TestConfig>({
        basePath: "/web",
      }),
    );
    const rewrites = await config.rewrites?.();
    const [eveRewrite] = getBeforeFiles(rewrites);

    expect(eveRewrite).toEqual({
      destination: `https://agent.example.com${EVE_NEXT_SERVICE_PREFIX}/eve/v1/:path+`,
      source: expectSafeRewriteSource("/eve/v1"),
    });
    expect(eveRewrite).not.toHaveProperty("basePath");
  });

  it("adds non-Vercel production rewrites to the configured eve service namespace", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EVE_NEXT_PRODUCTION_ORIGIN", "https://agent.example.com");

    const config = await resolveConfig(withEve<TestConfig>({}));
    const rewrites = await config.rewrites?.();

    expect(getBeforeFiles(rewrites)).toContainEqual({
      destination: `https://agent.example.com${EVE_NEXT_SERVICE_PREFIX}/eve/v1/:path+`,
      source: expectSafeRewriteSource("/eve/v1"),
    });
  });

  it("only rewrites eve-prefixed non-index routes", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EVE_NEXT_PRODUCTION_ORIGIN", "https://agent.example.com");

    const config = await resolveConfig(withEve<TestConfig>({}));
    const rewrites = await config.rewrites?.();
    const beforeFiles = getBeforeFiles(rewrites);

    expect(beforeFiles.map((rewrite) => rewrite.source)).not.toContain("/");
    expect(beforeFiles.map((rewrite) => rewrite.source)).not.toContain("/eve/v1");
    expect(beforeFiles.every((rewrite) => rewrite.source.startsWith("/eve/v1/"))).toBe(true);
  });

  it("rewrites authored channel routes under the eve protocol prefix", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EVE_NEXT_PRODUCTION_ORIGIN", "https://agent.example.com");

    const config = await resolveConfig(withEve<TestConfig>({}));
    const rewrites = await config.rewrites?.();

    expect(getBeforeFiles(rewrites)).toContainEqual({
      destination: `https://agent.example.com${EVE_NEXT_SERVICE_PREFIX}/eve/v1/:path+`,
      source: expectSafeRewriteSource("/eve/v1"),
    });
  });

  it("uses EVE_BASE_URL in development instead of starting a server", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("EVE_BASE_URL", " http://127.0.0.1:49152/ ");

    const config = await resolveConfig(withEve<TestConfig>({}));
    const rewrites = await config.rewrites?.();

    expect(getBeforeFiles(rewrites)).toContainEqual({
      destination: "http://127.0.0.1:49152/eve/v1/:path+",
      source: expectSafeRewriteSource("/eve/v1"),
    });
  });

  it("rejects an invalid or non-http(s) EVE_BASE_URL in development", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("EVE_BASE_URL", "localhost:2000");

    const config = await resolveConfig(withEve<TestConfig>({}));
    await expect(config.rewrites?.()).rejects.toThrow(
      /EVE_BASE_URL must be an absolute http\(s\) URL/,
    );

    vi.stubEnv("EVE_BASE_URL", "ftp://127.0.0.1:2000");
    await expect(config.rewrites?.()).rejects.toThrow(
      /EVE_BASE_URL must be an absolute http\(s\) URL/,
    );
  });

  it("ignores Vercel deployment URL by leaving routing to Build Output config", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_URL", "http://preview.example.com");

    const config = await resolveConfig(withEve<TestConfig>({}));
    const rewrites = await config.rewrites?.();

    expect(rewrites).toBeUndefined();
  });

  it("ignores production origin overrides on Vercel", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("EVE_NEXT_PRODUCTION_ORIGIN", "https://agent.example.com/root");

    const config = await resolveConfig(withEve<TestConfig>({}));
    const rewrites = await config.rewrites?.();

    expect(rewrites).toBeUndefined();
  });

  it("preserves object config values and existing array rewrites", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EVE_NEXT_PRODUCTION_ORIGIN", "https://agent.example.com");

    const config = await resolveConfig(
      withEve<TestConfig>({
        basePath: "/web",
        async rewrites() {
          return [
            {
              destination: "/legacy",
              source: "/legacy",
            },
          ];
        },
      }),
    );
    const rewrites = await config.rewrites?.();

    expect(config.basePath).toBe("/web");
    expect(isRewriteSections(rewrites)).toBe(true);
    if (!isRewriteSections(rewrites)) {
      return;
    }

    expect(rewrites.beforeFiles).toContainEqual({
      destination: `https://agent.example.com${EVE_NEXT_SERVICE_PREFIX}/eve/v1/:path+`,
      source: expectSafeRewriteSource("/eve/v1"),
    });
    expect(rewrites.afterFiles).toContainEqual({
      destination: "/legacy",
      source: "/legacy",
    });
  });

  it("prepends eve rewrites to beforeFiles when user rewrites use sections", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EVE_NEXT_PRODUCTION_ORIGIN", "https://agent.example.com");

    const config = await resolveConfig(
      withEve<TestConfig>({
        async rewrites() {
          return {
            afterFiles: [
              {
                destination: "/after",
                source: "/after",
              },
            ],
            beforeFiles: [
              {
                destination: "/before",
                source: "/before",
              },
            ],
          };
        },
      }),
    );
    const rewrites = await config.rewrites?.();

    expect(isRewriteSections(rewrites)).toBe(true);
    if (!isRewriteSections(rewrites)) {
      return;
    }

    expect(rewrites.beforeFiles?.at(0)).toEqual({
      destination: `https://agent.example.com${EVE_NEXT_SERVICE_PREFIX}/eve/v1/:path+`,
      source: expectSafeRewriteSource("/eve/v1"),
    });
    expect(rewrites.beforeFiles).toContainEqual({
      destination: "/before",
      source: "/before",
    });
    expect(rewrites.afterFiles).toEqual([
      {
        destination: "/after",
        source: "/after",
      },
    ]);
  });

  it("accepts a custom private service prefix", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EVE_NEXT_PRODUCTION_ORIGIN", "https://agent.example.com");

    const config = await resolveConfig(
      withEve<TestConfig>(
        {},
        {
          servicePrefix: "internal/eve",
        },
      ),
    );
    const rewrites = await config.rewrites?.();

    expect(getBeforeFiles(rewrites)).toContainEqual({
      destination: "https://agent.example.com/internal/eve/eve/v1/:path+",
      source: expectSafeRewriteSource("/eve/v1"),
    });
  });

  it("accepts a production origin override outside Vercel", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EVE_NEXT_PRODUCTION_ORIGIN", "https://agent.example.com/root");

    const config = await resolveConfig(withEve<TestConfig>({}));
    const rewrites = await config.rewrites?.();

    expect(getBeforeFiles(rewrites)).toContainEqual({
      destination: `https://agent.example.com${EVE_NEXT_SERVICE_PREFIX}/eve/v1/:path+`,
      source: expectSafeRewriteSource("/eve/v1"),
    });
  });

  it("uses a stable local production port while Next.js is building outside Vercel", async () => {
    vi.stubEnv("NODE_ENV", "production");

    const config = await withEve<TestConfig>({})("phase-production-build", {
      defaultConfig: {},
    });
    const rewrites = await config.rewrites?.();

    expect(getBeforeFiles(rewrites)).toContainEqual({
      destination: "http://127.0.0.1:4274/eve/v1/:path+",
      source: expectSafeRewriteSource("/eve/v1"),
    });
  });

  it("accepts a custom stable local production port", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EVE_NEXT_PRODUCTION_PORT", "51234");

    const config = await withEve<TestConfig>({})("phase-production-build", {
      defaultConfig: {},
    });
    const rewrites = await config.rewrites?.();

    expect(getBeforeFiles(rewrites)).toContainEqual({
      destination: "http://127.0.0.1:51234/eve/v1/:path+",
      source: expectSafeRewriteSource("/eve/v1"),
    });
  });

  it("adds named agent rewrites with derived and per-agent service prefixes", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EVE_NEXT_PRODUCTION_ORIGIN", "https://agent.example.com");

    const config = await resolveConfig(
      withEve<TestConfig>(
        {},
        {
          agents: {
            billing: {
              buildCommand: "pnpm build:billing-agent",
              root: "./agents/billing",
              servicePrefix: "/_eve_internal/billing",
            },
            support: "./agents/support",
          },
        },
      ),
    );
    const rewrites = await config.rewrites?.();

    expect(getBeforeFiles(rewrites)).toEqual(
      expect.arrayContaining([
        {
          destination: `https://agent.example.com${EVE_NEXT_SERVICE_PREFIX}/support/eve/v1/:path+`,
          source: expectSafeRewriteSource("/eve/support/v1"),
        },
        {
          destination: "https://agent.example.com/_eve_internal/billing/eve/v1/:path+",
          source: expectSafeRewriteSource("/eve/billing/v1"),
        },
      ]),
    );
    expect(ensureEveVercelOutputConfig).toHaveBeenCalledWith({
      agents: [
        {
          appRoot: expect.stringContaining("/agents/billing"),
          buildCommand: "pnpm build:billing-agent",
          name: "billing",
          publicRoutePrefix: "/eve/billing",
          servicePrefix: "/_eve_internal/billing",
        },
        {
          appRoot: expect.stringContaining("/agents/support"),
          buildCommand: "node 'node_modules/eve/bin/eve.js' build",
          name: "support",
          publicRoutePrefix: "/eve/support",
          servicePrefix: `${EVE_NEXT_SERVICE_PREFIX}/support`,
        },
      ],
      nextRoot: process.cwd(),
      writeOutput: false,
    });
  });

  it("uses adjacent stable local production ports for named agents", async () => {
    vi.stubEnv("NODE_ENV", "production");

    const config = await withEve<TestConfig>(
      {},
      {
        agents: {
          billing: "./agents/billing",
          support: "./agents/support",
        },
      },
    )("phase-production-build", {
      defaultConfig: {},
    });
    const rewrites = await config.rewrites?.();

    expect(getBeforeFiles(rewrites)).toEqual(
      expect.arrayContaining([
        {
          destination: "http://127.0.0.1:4274/eve/v1/:path+",
          source: expectSafeRewriteSource("/eve/billing/v1"),
        },
        {
          destination: "http://127.0.0.1:4275/eve/v1/:path+",
          source: expectSafeRewriteSource("/eve/support/v1"),
        },
      ]),
    );
  });

  it("accepts digit-bearing public agent names", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const config = await withEve<TestConfig>({}, { agents: { support2: "./agents/support" } })(
      "phase-production-build",
      { defaultConfig: {} },
    );

    await expect(config.rewrites?.()).resolves.toEqual(
      expect.objectContaining({
        beforeFiles: expect.arrayContaining([
          expect.objectContaining({ source: expectSafeRewriteSource("/eve/support2/v1") }),
        ]),
      }),
    );
  });

  it("constrains rewrite path segments against dot-segments, backslashes, and NUL bytes in Next.js", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EVE_NEXT_PRODUCTION_ORIGIN", "https://agent.example.com");
    const require = createRequire(import.meta.url);
    const loadCustomRoutes = (
      require("next/dist/lib/load-custom-routes") as {
        default: (config: { basePath: string; rewrites: TestConfig["rewrites"] }) => Promise<{
          rewrites: { beforeFiles: readonly { source: string; destination: string }[] };
        }>;
      }
    ).default;
    const { getPathMatch } = require("next/dist/shared/lib/router/utils/path-match") as {
      getPathMatch: (path: string) => (pathname: string) => Record<string, unknown> | false;
    };
    const { prepareDestination } =
      require("next/dist/shared/lib/router/utils/prepare-destination") as {
        prepareDestination: (args: {
          appendParamsToQuery: boolean;
          destination: string;
          params: Record<string, unknown>;
          query: Record<string, unknown>;
        }) => { parsedDestination: { pathname: string } };
      };

    const config = await resolveConfig(withEve<TestConfig>({}));
    const loaded = await loadCustomRoutes({ basePath: "", rewrites: config.rewrites });
    const [rule] = loaded.rewrites.beforeFiles;
    expect(rule).toBeDefined();
    const matcher = getPathMatch(rule!.source);

    for (const [safePath, expectedDestinationPath] of [
      ["/eve/v1/health", "/eve/v1/health"],
      ["/eve/v1/health/", "/eve/v1/health"],
      ["/eve/v1/session/abc/stream", "/eve/v1/session/abc/stream"],
      ["/eve/v1/sessions/a..b", "/eve/v1/sessions/a..b"],
      ["/eve/v1/sessions/.hidden", "/eve/v1/sessions/.hidden"],
      ["/eve/v1/sessions/...", "/eve/v1/sessions/..."],
      ["/eve/v1/sessions/hello%20world", "/eve/v1/sessions/hello%20world"],
      ["/eve/v1/sessions/a%2Bb", "/eve/v1/sessions/a%2Bb"],
      ["/eve/v1/sessions/100%25", "/eve/v1/sessions/100%25"],
      [
        "/eve/v1/connections/extensions%2Fcrm/callback",
        "/eve/v1/connections/extensions%2Fcrm/callback",
      ],
    ] as const) {
      const matched = matcher(safePath);
      expect(matched, safePath).not.toBe(false);
      const prepared = prepareDestination({
        appendParamsToQuery: false,
        destination: rule!.destination,
        params: matched as Record<string, unknown>,
        query: {},
      });
      expect(prepared.parsedDestination.pathname).toBe(
        `${EVE_NEXT_SERVICE_PREFIX}${expectedDestinationPath}`,
      );
    }

    for (const unsafePath of [
      "/eve/v1/.",
      "/eve/v1/..",
      "/eve/v1/../../secret",
      "/eve/v1/%2e%2e/%2e%2e/secret",
      "/eve/v1/%2e%2e%2fsecret",
      "/eve/v1/..%2fsecret",
      "/eve/v1/%2f..",
      "/eve/v1/%2f.",
      "/eve/v1/a%2f%2e%2e%2fb",
      "/eve/v1/a%2f..",
      "/eve/v1/a%2f.",
      "/eve/v1/.%2e/secret",
      "/eve/v1/%2e./secret",
      "/eve/v1/foo/../bar",
      "/eve/v1/foo%5cbar",
      "/eve/v1/foo\\bar",
      "/eve/v1/foo%00bar",
      "/eve/v1/foo\0bar",
      "/eve/v1/.%09./.%09./secret",
      "/eve/v1/.%0a./secret",
      "/eve/v1/.%0A./secret",
      "/eve/v1/.%0d./secret",
      "/eve/v1/.%0D./secret",
      "/eve/v1/.\t./.\t./secret",
      "/eve/v1/.\r./.\r./secret",
      "/eve/v1/.\n./.\n./secret",
      "/eve/v1",
      "/eve/v1-docs",
    ]) {
      expect(matcher(unsafePath), unsafePath).toBe(false);
    }
  });

  it("rejects eveRoot when named agents are configured", () => {
    expect(() =>
      withEve<TestConfig>(
        {},
        {
          agents: { support: "./agents/support" },
          eveRoot: "./agent",
        },
      ),
    ).toThrow("withEve cannot combine eveRoot with agents");
  });

  it("rejects invalid named agent route segments", () => {
    expect(() =>
      withEve<TestConfig>(
        {},
        {
          agents: {
            Support: "./agents/support",
          },
        },
      ),
    ).toThrow("eve Next.js agent name");
  });
});

describe("eve/next package manifest", () => {
  it("declares next as an optional peer", () => {
    const manifest = JSON.parse(
      readFileSync(fileURLToPath(new URL("../../../../package.json", import.meta.url)), "utf8"),
    ) as {
      readonly peerDependencies?: Record<string, string>;
      readonly peerDependenciesMeta?: Record<string, { readonly optional?: boolean }>;
    };

    expect(manifest.peerDependencies).toHaveProperty("next");
    expect(manifest.peerDependenciesMeta?.next).toEqual({ optional: true });
  });
});

function getBeforeFiles(
  rewrites: Awaited<ReturnType<NonNullable<TestConfig["rewrites"]>>> | undefined,
): readonly NonNullable<EveNextRewriteSections["beforeFiles"]>[number][] {
  expect(isRewriteSections(rewrites)).toBe(true);
  if (!isRewriteSections(rewrites)) {
    return [];
  }

  return rewrites.beforeFiles ?? [];
}

function isRewriteSections(
  rewrites: Awaited<ReturnType<NonNullable<TestConfig["rewrites"]>>> | undefined,
): rewrites is EveNextRewriteSections {
  return rewrites !== undefined && !Array.isArray(rewrites);
}
