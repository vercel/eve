// @linux-only: disk compiled artifact overrides, materializer memoization, and portable format checks
import { cp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { buildStaticManifest } from "#compiler/build-manifest.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  createDiskRuntimeCompiledArtifactsSource,
  installCompiledArtifactsOverride,
  LoadAgentEntryError,
  loadStaticAgentEntry,
  materializeCompiledArtifactsSource,
  readCompiledArtifactsOverride,
  resolveSessionAgentFromSource,
  withBundledCompiledArtifacts,
  type BundledCompiledArtifacts,
  type RuntimeDiskCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import { createRuntimeSession, withRuntimeSession } from "#execution/session/runtime-session.js";
import { resolveNitroCompiledArtifactsSource } from "#internal/nitro/routes/runtime-artifacts.js";
import { resolveNitroChannelRuntimeBundle } from "#internal/nitro/routes/runtime-stack.js";
import { compilePortableBundle } from "#internal/portable/portable.js";
import { BUNDLE_FORMAT_VERSION, IncompatibleBundleFormatError } from "#shared/bundle-format.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

const createScratchDirectory = useTemporaryDirectories();
const OVERRIDE_KEY = Symbol.for("eve.compiledArtifactsOverride");

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[OVERRIDE_KEY];
});

async function compileFixtureApp(): Promise<{ appRoot: string; stash: string }> {
  const appRoot = await createScratchDirectory("eve-override-app-");
  const stash = await createScratchDirectory("eve-override-stash-");
  await mkdir(join(appRoot, "agent"), { recursive: true });
  await mkdir(join(appRoot, "node_modules"), { recursive: true });
  await writeFile(join(appRoot, "package.json"), '{"name":"override-agent","type":"module"}\n');
  await symlink(resolve(import.meta.dirname, "../../.."), join(appRoot, "node_modules", "eve"));
  await writeFile(
    join(appRoot, "agent", "agent.ts"),
    'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4-mini" });\n',
  );
  await writeFile(join(appRoot, "agent", "instructions.md"), "Be brief.\n");
  await buildStaticManifest({ startPath: appRoot });
  await cp(join(appRoot, ".eve", "compile"), join(stash, "compile"), { recursive: true });
  return { appRoot, stash };
}

describe("runtime-artifacts-source overrides and materialization", () => {
  it("ignores sources without a materializationRef and rejects unmaterializable refs", async () => {
    const materialize = vi.fn();
    installCompiledArtifactsOverride({ materialize, resolve: () => undefined });

    await materializeCompiledArtifactsSource({ appRoot: "/nowhere", kind: "disk" });
    await materializeCompiledArtifactsSource({ kind: "bundled" });
    expect(materialize).not.toHaveBeenCalled();

    delete (globalThis as Record<symbol, unknown>)[OVERRIDE_KEY];
    expect(readCompiledArtifactsOverride()).toBeUndefined();
    await expect(
      materializeCompiledArtifactsSource({
        appRoot: "/nowhere",
        kind: "disk",
        materializationRef: "ws@v1",
      }),
    ).rejects.toThrow('"ws@v1" need a materializer');
  });

  it("restores wiped artifacts, memoizes per session, retries on failure, and rejects wiped unreferenced sources", async () => {
    const { appRoot, stash } = await compileFixtureApp();
    const materialize = vi.fn(async (source: RuntimeDiskCompiledArtifactsSource) => {
      await rm(join(source.appRoot, ".eve", "compile"), { force: true, recursive: true });
      await cp(join(stash, "compile"), join(source.appRoot, ".eve", "compile"), {
        recursive: true,
      });
    });
    installCompiledArtifactsOverride({ materialize, resolve: () => undefined });
    const source: RuntimeDiskCompiledArtifactsSource = {
      appRoot,
      kind: "disk",
      materializationRef: "ws@v1",
    };

    await rm(join(appRoot, ".eve"), { force: true, recursive: true });
    await withRuntimeSession(createRuntimeSession("memo-restore"), async () => {
      const [first, second] = await Promise.all([
        resolveSessionAgentFromSource({ compiledArtifactsSource: source }),
        resolveSessionAgentFromSource({ compiledArtifactsSource: source }),
        materializeCompiledArtifactsSource(source),
      ]);
      expect(first).toBe(second);
      expect(first.config?.name).toBe("override-agent");
    });
    expect(materialize).toHaveBeenCalledTimes(1);

    await withRuntimeSession(createRuntimeSession("memo-second-session"), () =>
      materializeCompiledArtifactsSource(source),
    );
    expect(materialize).toHaveBeenCalledTimes(2);

    const flaky = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("store down"))
      .mockResolvedValue(undefined);
    installCompiledArtifactsOverride({ materialize: flaky, resolve: () => undefined });
    await withRuntimeSession(createRuntimeSession("retry-failure"), async () => {
      await expect(materializeCompiledArtifactsSource(source)).rejects.toThrow("store down");
      await expect(materializeCompiledArtifactsSource(source)).resolves.toEqual(source);
    });

    await rm(join(appRoot, ".eve"), { force: true, recursive: true });
    await expect(
      withRuntimeSession(createRuntimeSession("wiped-no-ref"), () =>
        resolveSessionAgentFromSource({ compiledArtifactsSource: { appRoot, kind: "disk" } }),
      ),
    ).rejects.toThrow();
  });

  it("serves a portable bundle after its source directory is deleted and rejects incompatible format versions", async () => {
    const { appRoot } = await compileFixtureApp();
    const bundleDir = await createScratchDirectory("eve-override-portable-");
    await compilePortableBundle({ startPath: appRoot, outDir: bundleDir, prewarmSandboxes: false });
    await rm(appRoot, { force: true, recursive: true });

    const runRoot = await createScratchDirectory("eve-override-run-");
    await mkdir(join(runRoot, "node_modules"), { recursive: true });
    await writeFile(join(runRoot, "package.json"), '{"name":"run","type":"module"}\n');
    await symlink(resolve(import.meta.dirname, "../../.."), join(runRoot, "node_modules", "eve"));
    installCompiledArtifactsOverride({
      materialize: async (source) => {
        await rm(join(source.appRoot, ".eve"), { force: true, recursive: true });
        await cp(join(bundleDir, ".eve"), join(source.appRoot, ".eve"), { recursive: true });
      },
      resolve: () => undefined,
    });
    const source: RuntimeDiskCompiledArtifactsSource = {
      appRoot: runRoot,
      kind: "disk",
      materializationRef: "portable@v1",
    };

    const agent = await withRuntimeSession(createRuntimeSession("portable"), () =>
      resolveSessionAgentFromSource({ compiledArtifactsSource: source }),
    );
    expect(agent.config?.name).toBe("override-agent");

    const metadataPath = join(bundleDir, ".eve", "compile", "compile-metadata.json");
    const metadata = JSON.parse(await readFile(metadataPath, "utf8")) as Record<string, unknown>;
    await writeFile(metadataPath, JSON.stringify({ ...metadata, bundleFormatVersion: 99 }));
    await expect(
      withRuntimeSession(createRuntimeSession("portable-incompatible"), () =>
        resolveSessionAgentFromSource({
          compiledArtifactsSource: { ...source, materializationRef: "portable@v2" },
        }),
      ),
    ).rejects.toBeInstanceOf(IncompatibleBundleFormatError);
  });

  it("isolates multi-tenant agentIds on one appRoot and preserves host schedule/sandbox scope across relocation", async () => {
    const { appRoot } = await compileFixtureApp();
    installCompiledArtifactsOverride({ materialize: async () => {}, resolve: () => undefined });
    const sourceFor = (agentId: string): RuntimeDiskCompiledArtifactsSource => ({
      agentId,
      appRoot,
      kind: "disk",
      materializationRef: "shared@v1",
    });

    const [alpha, beta] = await withRuntimeSession(createRuntimeSession("cache-shared"), () =>
      Promise.all([
        resolveSessionAgentFromSource({ compiledArtifactsSource: sourceFor("alpha") }),
        resolveSessionAgentFromSource({ compiledArtifactsSource: sourceFor("beta") }),
      ]),
    );
    expect(alpha).not.toBe(beta);
    expect(alpha.id).toBe("alpha");
    expect(beta.id).toBe("beta");

    const hosted = {} as BundledCompiledArtifacts;
    const hostSource = { kind: "bundled", sandboxScope: "host" } as const;
    const recorded: RuntimeDiskCompiledArtifactsSource = {
      agentId: "alpha",
      appRoot: "/recorded",
      kind: "disk",
      materializationRef: "ws@v1",
      sandboxScope: "scope",
      scheduleCollectionsSource: hostSource,
    };
    const relocate = async (
      relocated: Partial<RuntimeDiskCompiledArtifactsSource>,
      withBundle: boolean,
    ) => {
      installCompiledArtifactsOverride({
        materialize: async () => ({
          appRoot: "/relocated",
          kind: "disk",
          materializationRef: "ws@v1",
          ...relocated,
        }),
        resolve: () => undefined,
      });
      const session = createRuntimeSession(`relocate-${Math.random()}`);
      return await withRuntimeSession(session, () =>
        withBundle
          ? withBundledCompiledArtifacts(hosted, () => materializeCompiledArtifactsSource(recorded))
          : materializeCompiledArtifactsSource(recorded),
      );
    };

    for (const withBundle of [false, true]) {
      for (const relocated of [
        {},
        createDiskRuntimeCompiledArtifactsSource("/relocated", { sandboxAppRoot: "/sandbox" }),
        { sandboxScope: undefined, scheduleCollectionsSource: undefined },
      ]) {
        expect(await relocate(relocated, withBundle)).toMatchObject({
          agentId: "alpha",
          appRoot: "/relocated",
          kind: "disk",
          materializationRef: "ws@v1",
          sandboxScope: "scope",
          scheduleCollectionsSource: hostSource,
        });
      }
    }

    const own = { kind: "bundled", sandboxScope: "own" } as const;
    expect(
      await relocate({ sandboxScope: "returned", scheduleCollectionsSource: own }, true),
    ).toMatchObject({ sandboxScope: "returned", scheduleCollectionsSource: own });
  });

  it("resolves Nitro channel runtime bundles from the override's canonical materialized source", async () => {
    const { appRoot } = await compileFixtureApp();
    const recorded: RuntimeDiskCompiledArtifactsSource = {
      appRoot: join(appRoot, "recorded-elsewhere"),
      kind: "disk",
      materializationRef: "ws@v1",
    };
    const canonical: RuntimeDiskCompiledArtifactsSource = {
      appRoot,
      kind: "disk",
      materializationRef: "ws@v2",
    };
    installCompiledArtifactsOverride({
      materialize: async () => canonical,
      resolve: (request) =>
        request.headers.get("x-workspace") === "custom" ? recorded : undefined,
    });
    const config = {
      appRoot,
      devRuntimeArtifactsPointerPath: join(appRoot, "no-pointer.json"),
      kind: "development",
    } as const;
    const host = resolveNitroCompiledArtifactsSource(config);

    const bundle = await withRuntimeSession(createRuntimeSession("nitro-override"), () =>
      resolveNitroChannelRuntimeBundle(
        config,
        new Request("https://x.test/", { headers: { "x-workspace": "custom" } }),
      ),
    );
    expect(bundle.compiledArtifactsSource).toMatchObject({
      appRoot,
      materializationRef: "ws@v2",
      scheduleCollectionsSource: host,
    });
  });

  it("loads bundled compiled artifacts without an app root and rejects unversioned or malformed agent entries", async () => {
    const { appRoot } = await compileFixtureApp();
    const diskEntry = await loadStaticAgentEntry({
      compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(appRoot),
    });

    await withBundledCompiledArtifacts({ agentEntry: diskEntry }, async () => {
      const resolved = await resolveSessionAgentFromSource({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      expect(resolved.config?.name).toBe("override-agent");
    });

    const badRoot = await createScratchDirectory("eve-bad-agent-entry-");
    const entryPath = join(badRoot, ".eve", "compile", "agent-entry.mjs");
    await mkdir(join(badRoot, ".eve", "compile"), { recursive: true });
    await writeFile(entryPath, "export default { notAnEntry: true };\n");
    await expect(
      loadStaticAgentEntry({
        compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(badRoot),
      }),
    ).rejects.toBeInstanceOf(IncompatibleBundleFormatError);

    await writeFile(
      entryPath,
      `export const bundleFormatVersion = ${BUNDLE_FORMAT_VERSION};\nexport const agentEntryData = {};\nexport const createAgentEntry = () => ({ notAnEntry: true });\n`,
    );
    await expect(
      loadStaticAgentEntry({
        compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(badRoot),
      }),
    ).rejects.toBeInstanceOf(LoadAgentEntryError);
  });

  it("rejects scheme-bearing appRoots and unmaterialized disk bundles on bundled hosts", async () => {
    const sentinelKey = "__eveDataUrlImportProbe" as const;
    delete (globalThis as Record<string, unknown>)[sentinelKey];
    const dataUrlAppRoot = `data:text/javascript,globalThis.${sentinelKey}=true;export const bundleFormatVersion=${BUNDLE_FORMAT_VERSION};#`;

    await expect(
      loadStaticAgentEntry({
        compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(dataUrlAppRoot),
      }),
    ).rejects.toBeInstanceOf(LoadAgentEntryError);
    expect((globalThis as Record<string, unknown>)[sentinelKey]).toBeUndefined();

    const { appRoot } = await compileFixtureApp();
    const diskEntry = await loadStaticAgentEntry({
      compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(appRoot),
    });

    await withBundledCompiledArtifacts({ agentEntry: diskEntry }, async () => {
      await expect(
        resolveSessionAgentFromSource({
          compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(appRoot),
        }),
      ).rejects.toBeInstanceOf(LoadAgentEntryError);

      installCompiledArtifactsOverride({
        materialize: async () => ({
          appRoot: dataUrlAppRoot,
          kind: "disk",
          materializationRef: "ws@v1",
        }),
        resolve: () => undefined,
      });
      await expect(
        resolveSessionAgentFromSource({
          compiledArtifactsSource: {
            appRoot: "/recorded",
            kind: "disk",
            materializationRef: "ws@v1",
          },
        }),
      ).rejects.toBeInstanceOf(LoadAgentEntryError);

      installCompiledArtifactsOverride({
        materialize: async () => undefined,
        resolve: () => undefined,
      });
      await expect(
        resolveSessionAgentFromSource({
          compiledArtifactsSource: {
            appRoot,
            kind: "disk",
            materializationRef: "ws@void",
          },
        }),
      ).rejects.toThrow("must return a compiled artifacts source");

      installCompiledArtifactsOverride({
        materialize: async () => ({
          appRoot,
          kind: "disk",
          materializationRef: "ws@bad-schedule",
          scheduleCollectionsSource: createDiskRuntimeCompiledArtifactsSource(appRoot),
        }),
        resolve: () => undefined,
      });
      await expect(
        resolveSessionAgentFromSource({
          compiledArtifactsSource: {
            appRoot: "/recorded",
            kind: "disk",
            materializationRef: "ws@bad-schedule",
          },
        }),
      ).rejects.toThrow("bundled scheduleCollectionsSource");

      installCompiledArtifactsOverride({
        materialize: async () => ({
          appRoot,
          kind: "disk",
          materializationRef: "ws@v2",
        }),
        resolve: () => undefined,
      });
      const materializedAgent = await resolveSessionAgentFromSource({
        compiledArtifactsSource: {
          appRoot: "/recorded",
          kind: "disk",
          materializationRef: "ws@v2",
        },
      });
      expect(materializedAgent.config?.name).toBe("override-agent");

      installCompiledArtifactsOverride({
        materialize: async () => createDiskRuntimeCompiledArtifactsSource(appRoot),
        resolve: () => undefined,
      });
      const materializedSource = await materializeCompiledArtifactsSource({
        appRoot: "/recorded",
        kind: "disk",
        materializationRef: "ws@v3",
      });
      expect(materializedSource).toMatchObject({
        appRoot,
        kind: "disk",
        materializationRef: "ws@v3",
        scheduleCollectionsSource: { kind: "bundled" },
      });
    });

    installCompiledArtifactsOverride({
      materialize: async () => createDiskRuntimeCompiledArtifactsSource(appRoot),
      resolve: () => undefined,
    });
    await withBundledCompiledArtifacts({ agentEntry: diskEntry }, async () => {
      const materializedWithoutRef = await resolveSessionAgentFromSource({
        compiledArtifactsSource: {
          appRoot: "/recorded",
          kind: "disk",
          materializationRef: "ws@v3",
        },
      });
      expect(materializedWithoutRef.config?.name).toBe("override-agent");
      expect(materializedWithoutRef.source).toMatchObject({
        appRoot,
        kind: "disk",
        materializationRef: "ws@v3",
        scheduleCollectionsSource: { kind: "bundled" },
      });
    });
    expect((globalThis as Record<string, unknown>)[sentinelKey]).toBeUndefined();
  });
});
