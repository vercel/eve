import { lstat, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Nitro } from "nitro/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { compileFromMemory } from "#testing/compile-from-memory.js";
import { BUILD_DEPLOYMENT_ID_PLACEHOLDER } from "./build-deployment-id.js";
import {
  APPLICATION_BUILD_PROFILE_SCHEMA_VERSION,
  type ApplicationBuildProfile,
} from "#internal/nitro/host/build-profile.js";
import type { ApplicationBuildWorkspace } from "#internal/nitro/host/build-workspace.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import type { HostSpec } from "./host-spec.js";
import type { PreparedApplicationHost } from "#internal/nitro/host/types.js";
import { EVE_PUBLIC_ROUTE_PREFIX_ENV } from "#shared/public-route-prefix.js";
import {
  VERCEL_EVE_AGENT_SUMMARY_KIND,
  VERCEL_EVE_AGENT_SUMMARY_OUTPUT_PATH,
  VERCEL_EVE_AGENT_SUMMARY_VERSION,
} from "#internal/vercel-agent-summary.js";

const buildNitroMock = vi.fn(async (nitro: Nitro) => {
  const outputDir = nitro.options.output.dir;
  const functionDirectory = join(outputDir, "functions", "__server.func");

  await mkdir(functionDirectory, { recursive: true });
  await writeFile(
    join(functionDirectory, ".vc-config.json"),
    `${JSON.stringify({ runtime: "nodejs26.x" }, null, 2)}\n`,
  );
  await writeFile(
    join(outputDir, "config.json"),
    `${JSON.stringify(
      {
        routes: [
          { handle: "filesystem" },
          { dest: "/eve/v1/health", src: "/eve/v1/health" },
          {
            dest: "/eve/v1/session/[sessionId]/stream",
            src: "^/eve/v1/session/(?<sessionId>[^/]+)/stream$",
          },
          { dest: "/index", src: "/" },
          { dest: "/__server", src: "/(.*)" },
        ],
        version: 3,
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(join(functionDirectory, "_runtime.mjs"), "export default {};\n");
  if (!process.env.VERCEL) {
    await mkdir(join(outputDir, "server"), { recursive: true });
    await writeFile(
      join(outputDir, "server", "index.mjs"),
      `const deploymentId = "${BUILD_DEPLOYMENT_ID_PLACEHOLDER}";\n`,
    );
  }
  await mkdir(join(outputDir, "functions", "eve", "v1"), { recursive: true });
  await symlink("./__server.func", join(outputDir, "functions", "index.func"), "dir");
  await symlink(
    "./../../__server.func",
    join(outputDir, "functions", "eve", "v1", "health.func"),
    "dir",
  );

  if (process.env.VERCEL) {
    const flowFunctionDirectory = join(
      outputDir,
      "functions",
      ".well-known",
      "workflow",
      "v1",
      "flow.func",
    );

    await mkdir(flowFunctionDirectory, { recursive: true });
    await writeFile(
      join(flowFunctionDirectory, ".vc-config.json"),
      `${JSON.stringify(
        {
          experimentalTriggers: [{ topic: "eve-test", type: "queue/v2beta" }],
          maxDuration: "max",
          runtime: "nodejs26.x",
        },
        null,
        2,
      )}\n`,
    );
  }
});
const copyPublicAssetsMock = vi.fn(async () => undefined);
const createHostNitroMock = vi.fn();
const prepareProductionApplicationHostMock = vi.fn();
const refreshProductionCompiledArtifactsMock = vi.fn(async () => undefined);
const prepareMock = vi.fn(async () => undefined);
const prerenderMock = vi.fn(async () => undefined);
const resolveDiscoveryProjectMock = vi.fn(async (appRoot: string) => ({
  agentRoot: join(appRoot, "agent"),
  appRoot,
  layout: "nested" as const,
}));
const prewarmAppSandboxesMock = vi.fn(async () => undefined);
const runVercelBuildPrewarmMock = vi.fn(async () => undefined);

vi.mock("nitro/builder", () => ({
  build: (...args: Parameters<typeof buildNitroMock>) => buildNitroMock(...args),
  copyPublicAssets: () => copyPublicAssetsMock(),
  prepare: () => prepareMock(),
  prerender: () => prerenderMock(),
}));

vi.mock("./create-host-nitro.js", () => ({
  createHostNitro: (...args: unknown[]) => createHostNitroMock(...args),
}));

vi.mock("./prepare-application-host.js", () => ({
  prepareProductionApplicationHost: (...args: unknown[]) =>
    prepareProductionApplicationHostMock(...args),
  refreshProductionCompiledArtifacts: (...args: unknown[]) =>
    (refreshProductionCompiledArtifactsMock as (...a: unknown[]) => Promise<undefined>)(...args),
}));

vi.mock("#discover/project.js", () => ({
  resolveDiscoveryProject: (appRoot: string) => resolveDiscoveryProjectMock(appRoot),
}));

vi.mock("./vercel-build-prewarm.js", () => ({
  runVercelBuildPrewarm: (...args: unknown[]) =>
    (runVercelBuildPrewarmMock as (...a: unknown[]) => Promise<undefined>)(...args),
}));

vi.mock("#sandbox/prewarm.js", () => ({
  prewarmAppSandboxes: (...args: unknown[]) =>
    (prewarmAppSandboxesMock as (...a: unknown[]) => Promise<undefined>)(...args),
}));

const createScratchDirectory = useTemporaryDirectories({ scope: "file" });
const DEPLOYABLE_BUILD_OPTIONS = { skipSandboxPrewarm: false } as const;

async function createPreparedHost(appRoot: string): Promise<PreparedApplicationHost> {
  const agentRoot = join(appRoot, "agent");
  const { agentConfig, hostMetadata } = await compileFromMemory({
    agentRoot,
    appRoot,
    model: "openai/gpt-5.4",
    name: "scenario-test-agent",
  });
  return {
    appRoot,
    compileResult: {
      agentConfig,
      diagnostics: [],
      hostMetadata,
      metadata: {} as never,
      modelMetadata: undefined as never,
      nodeSlots: {},
      paths: {
        compileDirectoryPath: join(
          appRoot,
          ".eve",
          "builds",
          "test",
          "compiler",
          ".eve",
          "compile",
        ),
      } as never,
      project: {
        agentRoot,
        appRoot,
        layout: "nested" as const,
      },
      staticResources: {},
    },
    compiledArtifacts: {
      bootstrapPath: join(appRoot, ".eve", "compile", "compiled-artifacts-bootstrap.mjs"),
      workflowWorldPluginPath: join(
        appRoot,
        ".eve",
        "compile",
        "compiled-artifacts-workflow-world.mjs",
      ),
    } as PreparedApplicationHost["compiledArtifacts"],
    scheduleRegistrations: [],
    schedules: [],
    workflowBuildDir: join(appRoot, ".eve", "workflow-cache"),
  };
}

function publicRoutePrefixOf(spec: HostSpec): string | undefined {
  return Object.values(spec.vercel?.functionRules ?? {})[0]?.environment[
    EVE_PUBLIC_ROUTE_PREFIX_ENV
  ];
}

function createNitroStub(outputDir: string): Nitro {
  return {
    close: async () => {},
    options: {
      preset: process.env.VERCEL ? "vercel" : "node-server",
      output: {
        dir: outputDir,
      },
    } as Nitro["options"],
  } as Nitro;
}

async function prepareHostBuildWorkspace(
  workspace: ApplicationBuildWorkspace,
): Promise<PreparedApplicationHost> {
  await mkdir(join(workspace.compiler.artifactsDir, "compile"), { recursive: true });
  return await createPreparedHost(workspace.appRoot);
}

describe("buildApplication", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("builds without publishing stable runtime compiler artifacts", async () => {
    vi.stubEnv("VERCEL", "");
    const appRoot = await createScratchDirectory("eve-build-application-single-");
    const outputDir = join(appRoot, ".output");
    const staleOutputPath = join(outputDir, "stale-output.txt");

    prepareProductionApplicationHostMock.mockImplementationOnce(prepareHostBuildWorkspace);
    createHostNitroMock.mockImplementationOnce(async (spec: HostSpec) =>
      createNitroStub(spec.locations.outputDir),
    );
    await mkdir(outputDir, { recursive: true });
    await writeFile(staleOutputPath, "stale\n");

    const { buildApplication } = await import("#internal/nitro/host/build-application.js");
    const builtOutputDir = await buildApplication(appRoot, DEPLOYABLE_BUILD_OPTIONS);

    expect(builtOutputDir).toBe(outputDir);
    expect(createHostNitroMock).toHaveBeenCalledTimes(1);
    expect(createHostNitroMock).toHaveBeenCalledWith(
      expect.objectContaining({
        locations: expect.objectContaining({
          appRoot,
          buildDir: expect.stringContaining(join(appRoot, ".eve", "builds")),
          outputDir: expect.stringContaining(join(appRoot, ".eve", "builds")),
        }),
        preset: undefined,
      }),
    );
    await expect(readFile(staleOutputPath, "utf8")).rejects.toThrow();
    expect(runVercelBuildPrewarmMock).not.toHaveBeenCalled();
    expect(prewarmAppSandboxesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        appRoot,
        compiledArtifactsSource: expect.objectContaining({
          kind: "disk",
          sandboxAppRoot: appRoot,
        }),
      }),
    );
    expect(prewarmAppSandboxesMock.mock.invocationCallOrder[0]).toBeLessThan(
      refreshProductionCompiledArtifactsMock.mock.invocationCallOrder[0]!,
    );
    expect(refreshProductionCompiledArtifactsMock.mock.invocationCallOrder[0]).toBeLessThan(
      buildNitroMock.mock.invocationCallOrder[0]!,
    );
    await expect(
      readFile(join(appRoot, ".eve", "compile", "compiled-agent-manifest.json"), "utf8"),
    ).rejects.toThrow();

    const summary = JSON.parse(
      await readFile(join(appRoot, VERCEL_EVE_AGENT_SUMMARY_OUTPUT_PATH), "utf8"),
    ) as Record<string, unknown>;
    expect(summary.kind).toBe(VERCEL_EVE_AGENT_SUMMARY_KIND);
    expect(summary.schemaVersion).toBe(VERCEL_EVE_AGENT_SUMMARY_VERSION);
    expect((summary.agent as { name: string }).name).toBe("scenario-test-agent");
  });

  it("writes a versioned timing and output-size profile outside the published output", async () => {
    vi.stubEnv("VERCEL", "");
    const appRoot = await createScratchDirectory("eve-build-application-profile-");
    const profilePath = join(appRoot, ".eve", "profiles", "build.json");

    prepareProductionApplicationHostMock.mockImplementationOnce(prepareHostBuildWorkspace);
    createHostNitroMock.mockImplementationOnce(async (spec: HostSpec) =>
      createNitroStub(spec.locations.outputDir),
    );

    const { buildApplication } = await import("#internal/nitro/host/build-application.js");
    await buildApplication(appRoot, {
      profileOutputPath: profilePath,
      skipSandboxPrewarm: false,
    });

    const profile = JSON.parse(await readFile(profilePath, "utf8")) as ApplicationBuildProfile;

    expect(profile).toMatchObject({
      kind: "eve-build-profile",
      schemaVersion: APPLICATION_BUILD_PROFILE_SCHEMA_VERSION,
      target: "local",
    });
    expect(profile.durationMs).toBeGreaterThanOrEqual(0);
    expect(profile.phases).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "host.prepare" }),
        expect.objectContaining({ name: "nitro.bundle" }),
        expect.objectContaining({ name: "id.compute" }),
        expect.objectContaining({ name: "output.publish" }),
        expect.objectContaining({ name: "workspace.remove" }),
      ]),
    );
    expect(profile.phases.every((phase) => phase.durationMs >= 0)).toBe(true);
    expect(profile.output.files).toBeGreaterThan(0);
    expect(profile.output.rawBytes).toBeGreaterThan(0);
    expect(profile.output.gzipBytes).toBeGreaterThan(0);
    expect(profile.output.functionBundles).toEqual([
      expect.objectContaining({
        files: 2,
        path: "functions/__server.func",
      }),
    ]);
  });

  it("keeps a profile path inside the published output from failing or changing a build", async () => {
    vi.stubEnv("VERCEL", "");
    const appRoot = await createScratchDirectory("eve-build-application-profile-output-");
    const profilePath = join(appRoot, ".output", "build-profile.json");

    prepareProductionApplicationHostMock.mockImplementationOnce(prepareHostBuildWorkspace);
    createHostNitroMock.mockImplementationOnce(async (spec: HostSpec) =>
      createNitroStub(spec.locations.outputDir),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const { buildApplication } = await import("#internal/nitro/host/build-application.js");
      const outputDir = await buildApplication(appRoot, {
        profileOutputPath: profilePath,
        skipSandboxPrewarm: false,
      });

      expect(outputDir).toBe(join(appRoot, ".output"));
      await expect(readFile(profilePath, "utf8")).rejects.toThrow();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("must be outside the published output directory"),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps profile write errors from failing a completed build", async () => {
    vi.stubEnv("VERCEL", "");
    const appRoot = await createScratchDirectory("eve-build-application-profile-write-error-");
    const profileParentPath = join(appRoot, "profile-parent");
    const profilePath = join(profileParentPath, "build.json");

    prepareProductionApplicationHostMock.mockImplementationOnce(prepareHostBuildWorkspace);
    createHostNitroMock.mockImplementationOnce(async (spec: HostSpec) =>
      createNitroStub(spec.locations.outputDir),
    );
    await writeFile(profileParentPath, "not-a-directory\n");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const { buildApplication } = await import("#internal/nitro/host/build-application.js");
      const outputDir = await buildApplication(appRoot, {
        profileOutputPath: profilePath,
        skipSandboxPrewarm: false,
      });

      expect(outputDir).toBe(join(appRoot, ".output"));
      await expect(readFile(join(outputDir, "server", "index.mjs"), "utf8")).resolves.toContain(
        "deploymentId",
      );
      await expect(readFile(profilePath, "utf8")).rejects.toThrow();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("failed to write optional build profile"),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps the last-good output when Nitro mutates its target before failing", async () => {
    vi.stubEnv("VERCEL", "");
    const appRoot = await createScratchDirectory("eve-build-application-last-good-");
    const outputDir = join(appRoot, ".output");
    const summaryPath = join(appRoot, VERCEL_EVE_AGENT_SUMMARY_OUTPUT_PATH);
    prepareProductionApplicationHostMock.mockImplementationOnce(prepareHostBuildWorkspace);
    createHostNitroMock.mockImplementationOnce(async (spec: HostSpec) =>
      createNitroStub(spec.locations.outputDir),
    );
    buildNitroMock.mockImplementationOnce(async (nitro: Nitro) => {
      await mkdir(nitro.options.output.dir, { recursive: true });
      await writeFile(join(nitro.options.output.dir, "marker.txt"), "partial-failed-output\n");
      throw new Error("injected Nitro build failure");
    });
    await Promise.all([
      mkdir(outputDir, { recursive: true }),
      mkdir(join(summaryPath, ".."), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(outputDir, "marker.txt"), "last-good-output\n"),
      writeFile(summaryPath, "last-good-summary\n"),
    ]);

    const { buildApplication } = await import("#internal/nitro/host/build-application.js");
    await expect(buildApplication(appRoot, DEPLOYABLE_BUILD_OPTIONS)).rejects.toThrow(
      "injected Nitro build failure",
    );

    await expect(readFile(join(outputDir, "marker.txt"), "utf8")).resolves.toBe(
      "last-good-output\n",
    );
    await expect(readFile(summaryPath, "utf8")).resolves.toBe("last-good-summary\n");
  });

  it("keeps the last-good output when the workflow-world placeholder is missing", async () => {
    vi.stubEnv("VERCEL", "");
    const appRoot = await createScratchDirectory("eve-build-application-missing-id-");
    const outputDir = join(appRoot, ".output");
    await mkdir(outputDir, { recursive: true });
    await writeFile(join(outputDir, "marker.txt"), "last-good-output\n");
    prepareProductionApplicationHostMock.mockImplementationOnce(prepareHostBuildWorkspace);
    createHostNitroMock.mockImplementationOnce(async (spec: HostSpec) =>
      createNitroStub(spec.locations.outputDir),
    );
    buildNitroMock.mockImplementationOnce(async (nitro: Nitro) => {
      await mkdir(nitro.options.output.dir, { recursive: true });
      await writeFile(join(nitro.options.output.dir, "index.mjs"), "no world plugin\n");
    });
    const { buildApplication } = await import("./build-application.js");
    await expect(buildApplication(appRoot, DEPLOYABLE_BUILD_OPTIONS)).rejects.toThrow(
      "expected exactly one workflow-world placeholder",
    );
    expect(await readFile(join(outputDir, "marker.txt"), "utf8")).toBe("last-good-output\n");
  });

  it("builds one Vercel Nitro output and normalizes eve functions", async () => {
    vi.stubEnv("VERCEL", "1");
    const appRoot = await createScratchDirectory("eve-build-application-vercel-");
    const profilePath = join(appRoot, ".eve", "profiles", "vercel-build.json");

    prepareProductionApplicationHostMock.mockImplementationOnce(prepareHostBuildWorkspace);
    createHostNitroMock.mockImplementation(async (spec: HostSpec) =>
      createNitroStub(spec.locations.outputDir),
    );
    await mkdir(join(appRoot, ".vercel", "output"), { recursive: true });
    await writeFile(
      join(appRoot, ".vercel", "output", "config.json"),
      `${JSON.stringify(
        {
          version: 3,
          experimentalServices: {
            eve: {
              entrypoint: ".",
              framework: "eve",
              mount: "/_eve_internal/eve",
              type: "web",
            },
            web: {
              entrypoint: ".",
              framework: "nextjs",
              mount: "/",
              type: "web",
            },
          },
        },
        null,
        2,
      )}\n`,
    );

    const { buildApplication } = await import("#internal/nitro/host/build-application.js");
    const outputDir = await buildApplication(appRoot, {
      ...DEPLOYABLE_BUILD_OPTIONS,
      profileOutputPath: profilePath,
    });

    expect(outputDir).toBe(join(appRoot, ".vercel", "output"));
    expect(createHostNitroMock).toHaveBeenCalledTimes(1);
    expect(createHostNitroMock).toHaveBeenCalledWith(
      expect.objectContaining({
        locations: expect.objectContaining({
          appRoot,
          buildDir: expect.stringContaining(join(appRoot, ".eve", "builds")),
          outputDir: expect.stringContaining(join(appRoot, ".eve", "builds")),
        }),
        preset: "vercel",
      }),
    );
    expect(publicRoutePrefixOf(createHostNitroMock.mock.calls[0]![0])).toBe("/_eve_internal/eve");
    const nestedFunctionStats = await lstat(
      join(appRoot, ".vercel", "output", "functions", "eve", "v1", "health.func"),
    );
    const sharedFunctionStats = await lstat(
      join(appRoot, ".vercel", "output", "functions", "eve", "__server.func"),
    );
    const flowFunctionDirectory = join(
      appRoot,
      ".vercel",
      "output",
      "functions",
      ".well-known",
      "workflow",
      "v1",
      "flow.func",
    );
    const flowFunctionConfig = JSON.parse(
      await readFile(join(flowFunctionDirectory, ".vc-config.json"), "utf8"),
    ) as Record<string, unknown>;
    const vercelConfig = JSON.parse(
      await readFile(join(appRoot, ".vercel", "output", "config.json"), "utf8"),
    ) as {
      routes: unknown[];
    };

    await expect(
      lstat(join(appRoot, ".vercel", "output", "functions", "index.func")),
    ).rejects.toThrow();
    await expect(
      lstat(join(appRoot, ".vercel", "output", "functions", "__server.func")),
    ).rejects.toThrow();
    expect(sharedFunctionStats.isDirectory()).toBe(true);
    expect(sharedFunctionStats.isSymbolicLink()).toBe(false);
    expect(nestedFunctionStats.isSymbolicLink()).toBe(true);
    await expect(
      realpath(join(appRoot, ".vercel", "output", "functions", "eve", "v1", "health.func")),
    ).resolves.toBe(
      await realpath(join(appRoot, ".vercel", "output", "functions", "eve", "__server.func")),
    );
    await expect(
      readFile(
        join(appRoot, ".vercel", "output", "functions", "eve", "v1", "health.func", "_runtime.mjs"),
        "utf8",
      ),
    ).resolves.toContain("export default");
    expect(flowFunctionConfig).toMatchObject({
      experimentalTriggers: [{ topic: "eve-test", type: "queue/v2beta" }],
      maxDuration: "max",
    });
    expect(vercelConfig.routes).toEqual([
      { handle: "filesystem" },
      { dest: "/eve/__server", src: "/eve/v1/health" },
      {
        dest: "/eve/__server",
        src: "^/eve/v1/session/(?<sessionId>[^/]+)/stream$",
      },
    ]);
    expect(runVercelBuildPrewarmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        appRoot,
        compiledArtifactsSource: expect.objectContaining({
          kind: "disk",
          sandboxAppRoot: appRoot,
        }),
        log: expect.any(Function),
      }),
    );
    const profile = JSON.parse(await readFile(profilePath, "utf8")) as ApplicationBuildProfile;
    expect(profile.target).toBe("vercel");
    expect(profile.phases).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "sandbox.prewarm" })]),
    );

    const summary = JSON.parse(
      await readFile(join(appRoot, VERCEL_EVE_AGENT_SUMMARY_OUTPUT_PATH), "utf8"),
    ) as Record<string, unknown>;
    expect(summary.kind).toBe(VERCEL_EVE_AGENT_SUMMARY_KIND);
    expect(summary.schemaVersion).toBe(VERCEL_EVE_AGENT_SUMMARY_VERSION);
    expect((summary.agent as { name: string }).name).toBe("scenario-test-agent");
  });

  it("skips sandbox preparation when the build opts out", async () => {
    vi.stubEnv("VERCEL", "1");
    const appRoot = await createScratchDirectory("eve-build-application-skip-prewarm-");

    prepareProductionApplicationHostMock.mockImplementationOnce(prepareHostBuildWorkspace);
    createHostNitroMock.mockImplementation(async (spec: HostSpec) =>
      createNitroStub(spec.locations.outputDir),
    );

    const { buildApplication } = await import("#internal/nitro/host/build-application.js");
    const outputDir = await buildApplication(appRoot, {
      skipSandboxPrewarm: true,
    });

    expect(outputDir).toBe(join(appRoot, ".vercel", "output"));
    expect(runVercelBuildPrewarmMock).not.toHaveBeenCalled();
    expect(prewarmAppSandboxesMock).not.toHaveBeenCalled();
    expect(buildNitroMock).toHaveBeenCalledTimes(1);
  });

  it("normalizes eve function output behind a non-Next host service", async () => {
    vi.stubEnv("VERCEL", "1");
    const appRoot = await createScratchDirectory("eve-build-application-vercel-nuxt-");

    prepareProductionApplicationHostMock.mockImplementationOnce(prepareHostBuildWorkspace);
    createHostNitroMock.mockImplementation(async (spec: HostSpec) =>
      createNitroStub(spec.locations.outputDir),
    );
    await writeFile(
      join(appRoot, "vercel.json"),
      `${JSON.stringify(
        {
          experimentalServices: {
            eve: {
              entrypoint: ".",
              framework: "eve",
              routePrefix: "/_eve_internal/eve",
            },
            web: {
              entrypoint: ".",
              framework: "nuxtjs",
              routePrefix: "/",
            },
          },
        },
        null,
        2,
      )}\n`,
    );

    const { buildApplication } = await import("#internal/nitro/host/build-application.js");
    await buildApplication(appRoot, DEPLOYABLE_BUILD_OPTIONS);

    const sharedFunctionStats = await lstat(
      join(appRoot, ".vercel", "output", "functions", "eve", "__server.func"),
    );

    expect(sharedFunctionStats.isDirectory()).toBe(true);
    expect(sharedFunctionStats.isSymbolicLink()).toBe(false);
    await expect(
      lstat(join(appRoot, ".vercel", "output", "functions", "__server.func")),
    ).rejects.toThrow();
    await expect(
      lstat(join(appRoot, ".vercel", "output", "functions", "index.func")),
    ).rejects.toThrow();
    const vercelConfig = JSON.parse(
      await readFile(join(appRoot, ".vercel", "output", "config.json"), "utf8"),
    ) as {
      routes: unknown[];
    };
    expect(vercelConfig.routes).toContainEqual({
      dest: "/eve/__server",
      src: "/eve/v1/health",
    });
  });

  it("normalizes eve function output behind a host service from a service array", async () => {
    vi.stubEnv("VERCEL", "1");
    const appRoot = await createScratchDirectory("eve-build-application-vercel-service-array-");

    prepareProductionApplicationHostMock.mockImplementationOnce(prepareHostBuildWorkspace);
    createHostNitroMock.mockImplementation(async (spec: HostSpec) =>
      createNitroStub(spec.locations.outputDir),
    );
    await mkdir(join(appRoot, ".vercel", "output"), { recursive: true });
    await writeFile(
      join(appRoot, ".vercel", "output", "config.json"),
      `${JSON.stringify(
        {
          version: 3,
          services: [
            {
              entrypoint: "package.json",
              framework: "nextjs",
              name: "web",
              root: ".",
            },
            {
              entrypoint: "package.json",
              framework: "eve",
              name: "eve-support",
              root: ".",
              routePrefix: "/eve/support",
            },
          ],
        },
        null,
        2,
      )}\n`,
    );

    const { buildApplication } = await import("#internal/nitro/host/build-application.js");
    await buildApplication(appRoot, DEPLOYABLE_BUILD_OPTIONS);

    const vercelConfig = JSON.parse(
      await readFile(join(appRoot, ".vercel", "output", "config.json"), "utf8"),
    ) as {
      routes: unknown[];
    };
    expect(vercelConfig.routes).toContainEqual({
      dest: "/eve/__server",
      src: "/eve/v1/health",
    });
  });

  it("resolves service roots relative to a linked Vercel root directory", async () => {
    vi.stubEnv("VERCEL", "1");
    const projectRoot = await createScratchDirectory("eve-build-application-vercel-root-dir-");
    const appRoot = join(projectRoot, "apps", "web", "agents", "support");

    prepareProductionApplicationHostMock.mockImplementationOnce(prepareHostBuildWorkspace);
    createHostNitroMock.mockImplementation(async (spec: HostSpec) =>
      createNitroStub(spec.locations.outputDir),
    );
    await mkdir(join(projectRoot, ".vercel", "output"), { recursive: true });
    await writeFile(
      join(projectRoot, ".vercel", "project.json"),
      `${JSON.stringify(
        {
          settings: {
            rootDirectory: "apps/web",
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(join(projectRoot, ".vercel", "output", "builds.json"), "{}\n");
    await writeFile(
      join(projectRoot, ".vercel", "output", "config.json"),
      `${JSON.stringify(
        {
          experimentalServicesV2: {
            web: {
              framework: "nextjs",
              root: ".",
            },
            "eve-support": {
              framework: "eve",
              root: "agents/support",
              routePrefix: "/eve/support",
            },
          },
          version: 3,
        },
        null,
        2,
      )}\n`,
    );

    const { buildApplication } = await import("#internal/nitro/host/build-application.js");
    await buildApplication(appRoot, DEPLOYABLE_BUILD_OPTIONS);

    const vercelConfig = JSON.parse(
      await readFile(join(appRoot, ".vercel", "output", "config.json"), "utf8"),
    ) as {
      routes: unknown[];
    };
    expect(vercelConfig.routes).toContainEqual({
      dest: "/eve/__server",
      src: "/eve/v1/health",
    });
  });

  it.each([
    { routePrefix: "/_eve_internal/eve", publicRoutePrefix: "/_eve_internal/eve" },
    { routePrefix: "/eve/v1", publicRoutePrefix: undefined },
    { routePrefix: "/eve/v1/", publicRoutePrefix: undefined },
  ])(
    "normalizes legacy service $routePrefix without duplicating protocol routes",
    async ({ routePrefix, publicRoutePrefix }) => {
      vi.stubEnv("VERCEL", "1");
      const appRoot = await createScratchDirectory("eve-build-application-vercel-root-config-");

      prepareProductionApplicationHostMock.mockImplementationOnce(prepareHostBuildWorkspace);
      createHostNitroMock.mockImplementation(async (spec: HostSpec) =>
        createNitroStub(spec.locations.outputDir),
      );
      await writeFile(
        join(appRoot, "vercel.json"),
        `${JSON.stringify(
          {
            experimentalServices: {
              eve: {
                entrypoint: ".",
                framework: "eve",
                routePrefix,
              },
              web: {
                entrypoint: ".",
                framework: "nextjs",
                routePrefix: "/",
              },
            },
          },
          null,
          2,
        )}\n`,
      );

      const { buildApplication } = await import("#internal/nitro/host/build-application.js");
      const outputDir = await buildApplication(appRoot, DEPLOYABLE_BUILD_OPTIONS);

      expect(publicRoutePrefixOf(createHostNitroMock.mock.calls[0]![0])).toBe(publicRoutePrefix);

      expect(outputDir).toBe(join(appRoot, ".vercel", "output"));
      const vercelConfig = JSON.parse(
        await readFile(join(appRoot, ".vercel", "output", "config.json"), "utf8"),
      ) as {
        routes: unknown[];
      };
      expect(vercelConfig.routes).toContainEqual({
        dest: "/eve/__server",
        src: "/eve/v1/health",
      });
    },
  );

  it("leaves standalone Vercel Nitro output routable at the root", async () => {
    vi.stubEnv("VERCEL", "1");
    const appRoot = await createScratchDirectory("eve-build-application-vercel-standalone-");

    prepareProductionApplicationHostMock.mockImplementationOnce(prepareHostBuildWorkspace);
    createHostNitroMock.mockImplementation(async (spec: HostSpec) =>
      createNitroStub(spec.locations.outputDir),
    );

    const { buildApplication } = await import("#internal/nitro/host/build-application.js");
    await buildApplication(appRoot, DEPLOYABLE_BUILD_OPTIONS);

    const rootFunctionStats = await lstat(
      join(appRoot, ".vercel", "output", "functions", "index.func"),
    );
    const sharedFunctionStats = await lstat(
      join(appRoot, ".vercel", "output", "functions", "__server.func"),
    );

    expect(rootFunctionStats.isSymbolicLink()).toBe(true);
    expect(sharedFunctionStats.isDirectory()).toBe(true);
    await expect(
      readFile(
        join(appRoot, ".vercel", "output", "functions", "index.func", "_runtime.mjs"),
        "utf8",
      ),
    ).resolves.toContain("export default");
  });

  it("warns on Vercel service builds when a channel route is outside /eve/v1/*", async () => {
    vi.stubEnv("VERCEL", "1");
    const appRoot = await createScratchDirectory("eve-build-application-unreachable-route-");
    const agentRoot = join(appRoot, "agent");
    const { defineChannel, POST } = await import("#definitions/authoring/channel.js");
    const { eveChannel } = await import("#eve-channel/index.js");
    const { none } = await import("#channels/auth.js");
    const { agentConfig, hostMetadata } = await compileFromMemory({
      agentRoot,
      appRoot,
      model: "openai/gpt-5.4",
      channels: {
        eve: eveChannel({ auth: none() }),
        custom: defineChannel({
          routes: [
            POST("/outside/wake", async () => new Response()),
            POST("/eve/v1/inside/wake", async () => new Response()),
            POST("/inside/wake", async () => new Response()),
          ],
        }),
      },
      name: "scenario-test-agent",
    });

    prepareProductionApplicationHostMock.mockImplementationOnce(
      async (workspace: ApplicationBuildWorkspace) => {
        await mkdir(join(workspace.compiler.artifactsDir, "compile"), { recursive: true });
        const prepared = await createPreparedHost(workspace.appRoot);
        return {
          ...prepared,
          compileResult: { ...prepared.compileResult, agentConfig, hostMetadata },
        };
      },
    );
    createHostNitroMock.mockImplementationOnce(async (spec: HostSpec) =>
      createNitroStub(spec.locations.outputDir),
    );
    await writeFile(
      join(appRoot, "vercel.json"),
      `${JSON.stringify(
        {
          experimentalServices: {
            eve: { entrypoint: ".", framework: "eve", routePrefix: "/eve/v1" },
            web: { entrypoint: ".", framework: "nextjs", routePrefix: "/" },
          },
        },
        null,
        2,
      )}\n`,
    );

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { buildApplication } = await import("#internal/nitro/host/build-application.js");
      await buildApplication(appRoot, DEPLOYABLE_BUILD_OPTIONS);

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("POST /outside/wake"));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("channels/custom.ts"));
    } finally {
      warn.mockRestore();
    }
  });

  it("refreshes compiled artifacts data with the hosted agentId and legacy names for custom-prefix builds even when sandbox prewarm is skipped", async () => {
    vi.stubEnv("VERCEL", "");
    const appRoot = await createScratchDirectory("eve-build-application-hosted-agent-id-");

    prepareProductionApplicationHostMock.mockImplementationOnce(prepareHostBuildWorkspace);
    createHostNitroMock.mockImplementationOnce(async (spec: HostSpec) =>
      createNitroStub(spec.locations.outputDir),
    );

    const { buildApplication } = await import("#internal/nitro/host/build-application.js");
    await buildApplication(appRoot, {
      publicRoutePrefix: "/sales",
      skipSandboxPrewarm: true,
    });

    expect(refreshProductionCompiledArtifactsMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ appRoot }),
      expect.any(String),
      {
        hostedAgentId: "route:/sales",
        hostedLegacyAgentNames: ["scenario-test-agent"],
      },
    );
    expect(refreshProductionCompiledArtifactsMock.mock.invocationCallOrder[0]).toBeLessThan(
      buildNitroMock.mock.invocationCallOrder[0]!,
    );
  });
});
