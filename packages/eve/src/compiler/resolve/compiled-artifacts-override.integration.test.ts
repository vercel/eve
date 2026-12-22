import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { symlink } from "node:fs/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import { IncompatibleBundleFormatError } from "#shared/bundle-format.js";
import { compileAgent } from "#compiler/compile-agent.js";
import { resolvePackageRoot } from "#internal/application/package.js";
import { compilePortableBundle } from "#internal/portable/portable.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import {
  installCompiledArtifactsOverride,
  materializeCompiledArtifactsSource,
  readCompiledArtifactsOverride,
} from "#compiler/resolve/compiled-artifacts-override.js";
import {
  createDiskRuntimeCompiledArtifactsSource,
  type RuntimeDiskCompiledArtifactsSource,
} from "#compiler/resolve/compiled-artifacts-source.js";
import {
  type BundledCompiledArtifacts,
  withBundledCompiledArtifacts,
} from "#compiler/resolve/bundled-artifacts.js";
import { getCompiledRuntimeAgentBundle } from "#execution/session/compiled-agent-cache.js";
import { createRuntimeSession, withRuntimeSession } from "#execution/session/runtime-session.js";
import { resolveNitroCompiledArtifactsSource } from "#internal/nitro/routes/runtime-artifacts.js";
import { resolveNitroChannelRuntimeBundle } from "#internal/nitro/routes/runtime-stack.js";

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
  await symlink(resolvePackageRoot(), join(appRoot, "node_modules", "eve"));
  await writeFile(
    join(appRoot, "agent", "agent.ts"),
    'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4-mini" });\n',
  );
  await writeFile(join(appRoot, "agent", "instructions.md"), "Be brief.\n");
  await compileAgent({ startPath: appRoot });
  await cp(join(appRoot, ".eve", "compile"), join(stash, "compile"), { recursive: true });
  return { appRoot, stash };
}

describe("compiled artifacts override", () => {
  it("ignores sources without a materialization reference", async () => {
    const materialize = vi.fn();
    installCompiledArtifactsOverride({ materialize, resolve: () => undefined });

    await materializeCompiledArtifactsSource({ appRoot: "/nowhere", kind: "disk" });
    await materializeCompiledArtifactsSource({ kind: "bundled" });

    expect(materialize).not.toHaveBeenCalled();
  });

  it("fails loudly when a source needs a materializer and none is installed", async () => {
    expect(readCompiledArtifactsOverride()).toBeUndefined();
    await expect(
      materializeCompiledArtifactsSource({
        appRoot: "/nowhere",
        kind: "disk",
        materializationRef: "ws@v1",
      }),
    ).rejects.toThrow('"ws@v1" need a materializer');
  });

  it("restores wiped artifacts before a durable step reloads the bundle", async () => {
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

    const bundle = await withRuntimeSession(createRuntimeSession("after-wipe"), () =>
      getCompiledRuntimeAgentBundle({ compiledArtifactsSource: source }),
    );

    expect(materialize).toHaveBeenCalledWith(
      expect.objectContaining({ materializationRef: "ws@v1" }),
    );
    expect(bundle.resolvedAgent.config?.name).toBeDefined();
  });

  it("serves a portable bundle after its build directory is deleted, and rejects another format version", async () => {
    const { appRoot } = await compileFixtureApp();
    const bundleDir = await createScratchDirectory("eve-override-portable-");
    await compilePortableBundle({ startPath: appRoot, outDir: bundleDir, prewarmSandboxes: false });
    await rm(appRoot, { force: true, recursive: true });

    const runRoot = await createScratchDirectory("eve-override-run-");
    await mkdir(join(runRoot, "node_modules"), { recursive: true });
    await writeFile(join(runRoot, "package.json"), '{"name":"run","type":"module"}\n');
    await symlink(resolvePackageRoot(), join(runRoot, "node_modules", "eve"));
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

    const bundle = await withRuntimeSession(createRuntimeSession("portable"), () =>
      getCompiledRuntimeAgentBundle({ compiledArtifactsSource: source }),
    );
    expect(bundle.resolvedAgent.config?.name).toBeDefined();

    const metadataPath = join(bundleDir, ".eve", "compile", "compile-metadata.json");
    const metadata = JSON.parse(await readFile(metadataPath, "utf8")) as Record<string, unknown>;
    await writeFile(metadataPath, JSON.stringify({ ...metadata, bundleFormatVersion: 99 }));
    await expect(
      withRuntimeSession(createRuntimeSession("portable-incompatible"), () =>
        getCompiledRuntimeAgentBundle({
          compiledArtifactsSource: { ...source, materializationRef: "portable@v2" },
        }),
      ),
    ).rejects.toBeInstanceOf(IncompatibleBundleFormatError);
  });

  it("loads the source the materializer returns and keeps it on the bundle", async () => {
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
      resolve: () => undefined,
    });

    const bundle = await withRuntimeSession(createRuntimeSession("canonical"), () =>
      getCompiledRuntimeAgentBundle({ compiledArtifactsSource: recorded }),
    );

    expect(bundle.compiledArtifactsSource).toEqual(canonical);
    expect(bundle.resolvedAgent.config?.name).toBeDefined();
  });

  it("keeps two served agents on one app root apart in the bundle cache", async () => {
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
        getCompiledRuntimeAgentBundle({ compiledArtifactsSource: sourceFor("alpha") }),
        getCompiledRuntimeAgentBundle({ compiledArtifactsSource: sourceFor("beta") }),
      ]),
    );

    expect(alpha).not.toBe(beta);
    expect(alpha.compiledArtifactsSource).toMatchObject({ agentId: "alpha" });
    expect(beta.compiledArtifactsSource).toMatchObject({ agentId: "beta" });
  });

  it("arms the schedules of a recorded source under the deployment's own collections when it has a build of its own", async () => {
    installCompiledArtifactsOverride({ materialize: async () => {}, resolve: () => undefined });
    const recorded: RuntimeDiskCompiledArtifactsSource = {
      appRoot: "/recorded",
      kind: "disk",
      materializationRef: "ws@v1",
      sandboxScope: "scope",
    };
    const hosted = { manifest: {}, moduleMap: {} } as never as BundledCompiledArtifacts;

    const fresh = <T>(fn: () => Promise<T>) =>
      withRuntimeSession(createRuntimeSession("schedules"), fn);
    expect(await fresh(() => materializeCompiledArtifactsSource(recorded))).toEqual(recorded);
    expect(
      await fresh(() =>
        withBundledCompiledArtifacts(hosted, () => materializeCompiledArtifactsSource(recorded)),
      ),
    ).toEqual({
      ...recorded,
      scheduleCollectionsSource: { kind: "bundled", sandboxScope: "scope" },
    });
    const named = { ...recorded, scheduleCollectionsSource: { kind: "bundled" } } as const;
    expect(
      await fresh(() =>
        withBundledCompiledArtifacts(hosted, () => materializeCompiledArtifactsSource(named)),
      ),
    ).toEqual(named);
  });

  it("keeps the host's schedule source and sandbox scope when the materializer only relocates the files", async () => {
    const hosted = { manifest: {}, moduleMap: {} } as never as BundledCompiledArtifacts;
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

    const relocations: readonly Partial<RuntimeDiskCompiledArtifactsSource>[] = [
      {},
      createDiskRuntimeCompiledArtifactsSource("/relocated", { sandboxAppRoot: "/sandbox" }),
      { sandboxScope: undefined, scheduleCollectionsSource: undefined },
    ];
    for (const withBundle of [false, true]) {
      for (const relocated of relocations) {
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

    const { scheduleCollectionsSource: _omitted, ...withoutSchedule } = recorded;
    installCompiledArtifactsOverride({
      materialize: async () => ({
        appRoot: "/relocated",
        kind: "disk",
        materializationRef: "ws@v1",
      }),
      resolve: () => undefined,
    });
    expect(
      await withRuntimeSession(createRuntimeSession("relocate-default"), () =>
        withBundledCompiledArtifacts(hosted, () =>
          materializeCompiledArtifactsSource(withoutSchedule),
        ),
      ),
    ).toMatchObject({
      sandboxScope: "scope",
      scheduleCollectionsSource: { kind: "bundled", sandboxScope: "scope" },
    });
  });

  it("materializes a reference once per session however many lookups and requests ask", async () => {
    const { appRoot } = await compileFixtureApp();
    const materialize = vi.fn(async () => {});
    installCompiledArtifactsOverride({ materialize, resolve: () => undefined });
    const source: RuntimeDiskCompiledArtifactsSource = {
      appRoot,
      kind: "disk",
      materializationRef: "ws@v1",
    };

    await withRuntimeSession(createRuntimeSession("memo"), async () => {
      await Promise.all([
        getCompiledRuntimeAgentBundle({ compiledArtifactsSource: source }),
        getCompiledRuntimeAgentBundle({ compiledArtifactsSource: source }),
        materializeCompiledArtifactsSource(source),
      ]);
      await materializeCompiledArtifactsSource(source);
      await getCompiledRuntimeAgentBundle({ compiledArtifactsSource: source });
    });
    expect(materialize).toHaveBeenCalledTimes(1);

    await withRuntimeSession(createRuntimeSession("memo-other"), () =>
      materializeCompiledArtifactsSource(source),
    );
    expect(materialize).toHaveBeenCalledTimes(2);
  });

  it("hands channels the source the bundle was loaded from, not the one the request resolved", async () => {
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
      resolve: () => recorded,
    });
    const config = {
      appRoot,
      devRuntimeArtifactsPointerPath: join(appRoot, "no-pointer.json"),
      kind: "development",
    } as const;

    const bundle = await withRuntimeSession(createRuntimeSession("loaded-source"), () =>
      resolveNitroChannelRuntimeBundle(config, new Request("https://x.test/")),
    );

    expect(bundle.compiledArtifactsSource).toMatchObject({ appRoot, materializationRef: "ws@v2" });
  });

  it("retries a materializer that failed", async () => {
    const materialize = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("store down"))
      .mockResolvedValue(undefined);
    installCompiledArtifactsOverride({ materialize, resolve: () => undefined });
    const source: RuntimeDiskCompiledArtifactsSource = {
      appRoot: "/nowhere",
      kind: "disk",
      materializationRef: "ws@v1",
    };

    await withRuntimeSession(createRuntimeSession("retry"), async () => {
      await expect(materializeCompiledArtifactsSource(source)).rejects.toThrow("store down");
      await expect(materializeCompiledArtifactsSource(source)).resolves.toEqual(source);
    });
  });

  it("does not load a wiped source that has no materialization reference", async () => {
    const { appRoot } = await compileFixtureApp();
    await rm(join(appRoot, ".eve"), { force: true, recursive: true });

    await expect(
      withRuntimeSession(createRuntimeSession("no-ref"), () =>
        getCompiledRuntimeAgentBundle({ compiledArtifactsSource: { appRoot, kind: "disk" } }),
      ),
    ).rejects.toThrow();
  });

  it("runs the request on the source the override resolves", async () => {
    const { appRoot } = await compileFixtureApp();
    const source: RuntimeDiskCompiledArtifactsSource = { appRoot, kind: "disk" };
    const seen: string[] = [];
    installCompiledArtifactsOverride({
      materialize: async () => {},
      resolve: (request) => {
        seen.push(request.headers.get("x-workspace") ?? "");
        return request.headers.get("x-workspace") === "custom" ? source : undefined;
      },
    });
    const config = {
      appRoot,
      devRuntimeArtifactsPointerPath: join(appRoot, "no-pointer.json"),
      kind: "development",
    } as const;
    const host = resolveNitroCompiledArtifactsSource(config);

    const custom = await withRuntimeSession(createRuntimeSession("route"), () =>
      resolveNitroChannelRuntimeBundle(
        config,
        new Request("https://x.test/", { headers: { "x-workspace": "custom" } }),
      ),
    );

    expect(custom.compiledArtifactsSource).toEqual({
      ...source,
      agentId: `disk:${source.appRoot}`,
      scheduleCollectionsSource: host,
    });
    expect(seen).toEqual(["custom"]);
  });
});
