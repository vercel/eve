import { mkdir, utimes, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { describe, expect, it } from "vitest";

import { COMPILE_METADATA_KIND, COMPILE_METADATA_VERSION } from "#shared/compile-artifact.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import { resolveRuntimeCompiledArtifactsVersionedCacheKey } from "#compiler/resolve/cache-key.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  createDiskRuntimeCompiledArtifactsSource,
} from "#compiler/resolve/compiled-artifacts-source.js";
import {
  resolveRuntimeCompilerArtifactPaths,
  withBundledCompiledArtifacts,
} from "#compiler/resolve/bundled-artifacts.js";

const createScratchDirectory = useTemporaryDirectories();

describe("resolveRuntimeCompiledArtifactsVersionedCacheKey", () => {
  it("invalidates disk keys when compile metadata mtime changes", async () => {
    const appRoot = await createScratchDirectory("eve-cache-key-");

    const metadataPath = await writeCompileMetadata({
      appRoot,
      sourceGraphHash: "stable-source-graph-hash",
    });
    await utimes(metadataPath, new Date(1_000), new Date(1_000));

    const keyBefore = await resolveRuntimeCompiledArtifactsVersionedCacheKey(
      createDiskRuntimeCompiledArtifactsSource(appRoot),
    );

    await utimes(metadataPath, new Date(2_000), new Date(2_000));

    const keyAfter = await resolveRuntimeCompiledArtifactsVersionedCacheKey(
      createDiskRuntimeCompiledArtifactsSource(appRoot),
    );

    expect(keyBefore).toContain("stable-source-graph-hash");
    expect(keyAfter).toContain("stable-source-graph-hash");
    expect(keyAfter).not.toEqual(keyBefore);
  });

  it("changes a served bundle's key when the host's compile metadata changes", async () => {
    const appRoot = await createScratchDirectory("eve-cache-key-");
    const hostRoot = await createScratchDirectory("eve-cache-key-host-");
    await utimes(
      await writeCompileMetadata({ appRoot, sourceGraphHash: "bundle-graph" }),
      new Date(1_000),
      new Date(1_000),
    );
    const hostMetadata = await writeCompileMetadata({
      appRoot: hostRoot,
      sourceGraphHash: "host-graph",
    });
    const served = () => ({
      ...createDiskRuntimeCompiledArtifactsSource(appRoot),
      scheduleCollectionsSource: createDiskRuntimeCompiledArtifactsSource(hostRoot),
    });

    await utimes(hostMetadata, new Date(1_000), new Date(1_000));
    const before = await resolveRuntimeCompiledArtifactsVersionedCacheKey(served());
    await utimes(hostMetadata, new Date(2_000), new Date(2_000));
    const after = await resolveRuntimeCompiledArtifactsVersionedCacheKey(served());

    expect(before).toContain("host-graph");
    expect(after).not.toEqual(before);
  });

  it("keeps two served agents apart when they share one directory", async () => {
    const appRoot = await createScratchDirectory("eve-cache-key-");
    await writeCompileMetadata({ appRoot, sourceGraphHash: "shared-graph" });
    const keyFor = async (agentId?: string) =>
      await resolveRuntimeCompiledArtifactsVersionedCacheKey({
        ...createDiskRuntimeCompiledArtifactsSource(appRoot),
        ...(agentId !== undefined && { agentId }),
      });

    const first = await keyFor("tenant-1/alpha");
    const second = await keyFor("tenant-2/alpha");

    expect(first).not.toEqual(second);
    expect(await keyFor("tenant-1/alpha")).toEqual(first);
    expect(await keyFor()).not.toEqual(first);
  });

  it("keeps two served agents apart when they share bundled artifacts", async () => {
    const keyFor = async (agentId: string) =>
      await resolveRuntimeCompiledArtifactsVersionedCacheKey({
        ...createBundledRuntimeCompiledArtifactsSource(),
        agentId,
      });

    await withBundledCompiledArtifacts({}, async () => {
      const first = await keyFor("tenant-1/alpha");
      const second = await keyFor("tenant-2/alpha");

      expect(first).not.toEqual(second);
      expect(await keyFor("tenant-1/alpha")).toEqual(first);
    });
  });

  it("reads metadata again after a partial write at the same mtime", async () => {
    const appRoot = await createScratchDirectory("eve-cache-key-");
    const source = createDiskRuntimeCompiledArtifactsSource(appRoot);
    const metadataPath = await writeCompileMetadata({
      appRoot,
      sourceGraphHash: "complete-source-graph-hash",
    });
    await writeFile(metadataPath, "{", "utf8");
    await utimes(metadataPath, new Date(4_000), new Date(4_000));

    await expect(resolveRuntimeCompiledArtifactsVersionedCacheKey(source)).resolves.not.toContain(
      "complete-source-graph-hash",
    );

    await writeCompileMetadata({ appRoot, sourceGraphHash: "complete-source-graph-hash" });
    await utimes(metadataPath, new Date(4_000), new Date(4_000));

    await expect(resolveRuntimeCompiledArtifactsVersionedCacheKey(source)).resolves.toContain(
      "complete-source-graph-hash",
    );
  });

  it("falls back to mtime-only invalidation when sourceGraphHash is empty", async () => {
    const appRoot = await createScratchDirectory("eve-cache-key-");

    const metadataPath = await writeCompileMetadata({
      appRoot,
      sourceGraphHash: "",
    });
    await utimes(metadataPath, new Date(3_000), new Date(3_000));

    const key = await resolveRuntimeCompiledArtifactsVersionedCacheKey(
      createDiskRuntimeCompiledArtifactsSource(appRoot),
    );

    expect(key).toContain(`disk:${appRoot}:mtime-`);
  });

  it("returns stable source keys when compile metadata is unavailable", async () => {
    const appRoot = await createScratchDirectory("eve-cache-key-");

    await expect(
      resolveRuntimeCompiledArtifactsVersionedCacheKey(
        createDiskRuntimeCompiledArtifactsSource(appRoot),
      ),
    ).resolves.toEqual(`disk:${appRoot}`);
    await expect(
      resolveRuntimeCompiledArtifactsVersionedCacheKey(
        createBundledRuntimeCompiledArtifactsSource(),
      ),
    ).resolves.toEqual("bundled");
  });
});

async function writeCompileMetadata(input: {
  appRoot: string;
  sourceGraphHash: string;
}): Promise<string> {
  const { compileMetadataPath } = resolveRuntimeCompilerArtifactPaths(input.appRoot);

  await mkdir(dirname(compileMetadataPath), {
    recursive: true,
  });
  await writeFile(
    compileMetadataPath,
    `${JSON.stringify(
      {
        compile: {
          agentEntry: {
            path: ".eve/compile/agent-entry.mjs",
            sha256: "agent-entry-hash",
          },
        },
        discovery: {
          diagnostics: {
            path: ".eve/discovery/diagnostics.json",
            sha256: "diagnostics-hash",
          },
          manifest: {
            path: ".eve/discovery/agent-discovery-manifest.json",
            sha256: "manifest-hash",
          },
          sourceGraphHash: input.sourceGraphHash,
          summary: {
            errors: 0,
            warnings: 0,
          },
        },
        generator: {
          name: "eve",
          version: "0.0.0-test",
        },
        kind: COMPILE_METADATA_KIND,
        status: "ready",
        version: COMPILE_METADATA_VERSION,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  return compileMetadataPath;
}
