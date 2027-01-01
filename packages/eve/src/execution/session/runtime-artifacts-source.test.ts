import { afterEach, describe, expect, it } from "vitest";

import {
  assertAllowedCompiledArtifactsSource,
  createBundledRuntimeCompiledArtifactsSource,
  createDiskRuntimeCompiledArtifactsSource,
  createMemoryRuntimeCompiledArtifactsSource,
  EMPTY_MODEL_METADATA,
  installCompiledArtifactsOverride,
  LoadAgentEntryError,
  loadHostMetadata,
  resolveRuntimeCompiledArtifactsVersionedCacheKey,
  withBundledCompiledArtifacts,
  type BundledCompiledArtifacts,
} from "#execution/session/runtime-artifacts-source.js";
import { deserializeContext } from "#execution/session/serialize-context.js";
import { readAgentReference } from "#execution/session/session-agent-key.js";
import { compileFromMemory } from "#testing/compile-from-memory.js";

const OVERRIDE_KEY = Symbol.for("eve.compiledArtifactsOverride");

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[OVERRIDE_KEY];
});

describe("compiled artifacts source validation", () => {
  it.each([
    "data:text/javascript,globalThis.__probe=1#",
    "https://other.example/agent-entry.mjs#",
    "file:///etc/passwd",
    "relative/app/root",
    "/tmp/bad\0root",
    "//remote-host.example/share/app",
    "\\\\remote-host.example\\share\\app",
    "",
  ])(
    "rejects non-absolute, UNC, or scheme-bearing disk appRoot and sandboxAppRoot %j",
    (badPath) => {
      expect(() =>
        assertAllowedCompiledArtifactsSource(createDiskRuntimeCompiledArtifactsSource(badPath)),
      ).toThrow(LoadAgentEntryError);
      expect(() =>
        assertAllowedCompiledArtifactsSource(
          createDiskRuntimeCompiledArtifactsSource("/tmp/valid", { sandboxAppRoot: badPath }),
        ),
      ).toThrow(LoadAgentEntryError);
    },
  );

  it("ignores bundle references on eve.sessionAgent and malformed eve.bundle entries", () => {
    expect(
      readAgentReference({
        "eve.sessionAgent": {
          kind: "bundle",
          source: { appRoot: "/tmp/external", kind: "disk" },
        },
      }),
    ).toBeUndefined();
    expect(
      readAgentReference({
        "eve.sessionAgent": { id: "agent-1", kind: "runtime" },
      }),
    ).toEqual({ id: "agent-1", kind: "runtime" });
    expect(readAgentReference({ "eve.bundle": [] })).toBeUndefined();
    expect(
      readAgentReference({
        "eve.bundle": { nodeId: 123, source: { kind: "bundled" } },
      }),
    ).toBeUndefined();
    expect(
      readAgentReference({
        "eve.bundle": { nodeId: { nested: true }, source: { kind: "bundled" } },
      }),
    ).toBeUndefined();
    expect(
      readAgentReference({
        "eve.bundle": { nodeId: "child-1", source: { kind: "bundled" } },
      }),
    ).toEqual({ kind: "bundle", nodeId: "child-1", source: { kind: "bundled" } });
  });

  it("rejects null, primitive, array, and deeply nested scheduleCollectionsSource on both hosts", async () => {
    const compiled = await compileFromMemory({ model: "openai/gpt-5.4", name: "bundled-agent" });
    const badScheduleSources: unknown[] = [
      null,
      "bundled",
      42,
      [],
      {
        appRoot: "/tmp/level-1",
        kind: "disk",
        materializationRef: "ws@v1",
        scheduleCollectionsSource: createDiskRuntimeCompiledArtifactsSource("/tmp/level-2"),
      },
      {
        kind: "bundled",
        scheduleCollectionsSource: createBundledRuntimeCompiledArtifactsSource(),
      },
    ];

    for (const badSchedule of badScheduleSources) {
      expect(() =>
        assertAllowedCompiledArtifactsSource({
          appRoot: "/tmp/tenant",
          kind: "disk",
          materializationRef: "ws@v1",
          scheduleCollectionsSource: badSchedule,
        }),
      ).toThrow(LoadAgentEntryError);
    }

    installCompiledArtifactsOverride({
      materialize: async () => undefined,
      resolve: () => undefined,
    });
    await withBundledCompiledArtifacts(
      { agentConfig: compiled.agentConfig, hostMetadata: compiled.hostMetadata },
      () => {
        for (const badSchedule of badScheduleSources) {
          expect(() =>
            assertAllowedCompiledArtifactsSource({
              appRoot: "/tmp/tenant",
              kind: "disk",
              materializationRef: "ws@v1",
              scheduleCollectionsSource: badSchedule,
            }),
          ).toThrow(LoadAgentEntryError);
        }
      },
    );
  });

  it("rejects untrusted disk and memory sources directly in loadHostMetadata and resolveRuntimeCompiledArtifactsVersionedCacheKey", async () => {
    const compiled = await compileFromMemory({ model: "openai/gpt-5.4", name: "bundled-agent" });
    const diskSource = createDiskRuntimeCompiledArtifactsSource("/tmp/external");
    const memorySource = createMemoryRuntimeCompiledArtifactsSource({
      agentConfig: compiled.agentConfig,
      appRoot: "/virtual/custom",
      hostMetadata: compiled.hostMetadata,
      id: "custom",
      metadata: null,
      modelMetadata: EMPTY_MODEL_METADATA,
    });
    const hosted: BundledCompiledArtifacts = {
      agentConfig: compiled.agentConfig,
      hostMetadata: compiled.hostMetadata,
    };

    await withBundledCompiledArtifacts(hosted, async () => {
      await expect(loadHostMetadata({ compiledArtifactsSource: diskSource })).rejects.toThrow(
        LoadAgentEntryError,
      );
      await expect(loadHostMetadata({ compiledArtifactsSource: memorySource })).rejects.toThrow(
        LoadAgentEntryError,
      );
      await expect(resolveRuntimeCompiledArtifactsVersionedCacheKey(diskSource)).rejects.toThrow(
        LoadAgentEntryError,
      );
      await expect(resolveRuntimeCompiledArtifactsVersionedCacheKey(memorySource)).rejects.toThrow(
        LoadAgentEntryError,
      );
    });

    installCompiledArtifactsOverride({
      materialize: async () => undefined,
      resolve: () => undefined,
    });
    await withBundledCompiledArtifacts(hosted, async () => {
      await expect(loadHostMetadata({ compiledArtifactsSource: memorySource })).rejects.toThrow(
        LoadAgentEntryError,
      );
      await expect(
        loadHostMetadata({ compiledArtifactsSource: memorySource, origin: "direct" }),
      ).resolves.toBe(compiled.hostMetadata);
      await expect(resolveRuntimeCompiledArtifactsVersionedCacheKey(memorySource)).rejects.toThrow(
        LoadAgentEntryError,
      );
      await expect(
        resolveRuntimeCompiledArtifactsVersionedCacheKey(memorySource, "direct"),
      ).resolves.toBe("memory:custom");
    });
  });

  it("rejects disk and memory eve.bundle sources on bundled hosts without a materializer", async () => {
    const compiled = await compileFromMemory({ model: "openai/gpt-5.4", name: "bundled-agent" });
    const memorySource = createMemoryRuntimeCompiledArtifactsSource({
      agentConfig: compiled.agentConfig,
      appRoot: "/virtual/custom",
      hostMetadata: compiled.hostMetadata,
      id: "custom",
      metadata: null,
      modelMetadata: EMPTY_MODEL_METADATA,
    });
    const hosted: BundledCompiledArtifacts = {
      agentConfig: compiled.agentConfig,
      hostMetadata: compiled.hostMetadata,
    };

    await withBundledCompiledArtifacts(hosted, async () => {
      await expect(
        deserializeContext({
          "eve.bundle": { source: createDiskRuntimeCompiledArtifactsSource("/tmp/external") },
          "eve.stateLayout": 1,
        }),
      ).rejects.toThrow(LoadAgentEntryError);

      await expect(
        deserializeContext({
          "eve.bundle": { source: memorySource },
          "eve.stateLayout": 1,
        }),
      ).rejects.toThrow(LoadAgentEntryError);

      const restored = await deserializeContext({
        "eve.bundle": { source: createBundledRuntimeCompiledArtifactsSource() },
        "eve.stateLayout": 1,
      });
      expect(restored).toBeDefined();
    });
  });

  it("requires a materializationRef and bundled scheduleCollectionsSource when an override is installed on a bundled host", async () => {
    const compiled = await compileFromMemory({ model: "openai/gpt-5.4", name: "bundled-agent" });
    const memorySource = createMemoryRuntimeCompiledArtifactsSource({
      agentConfig: compiled.agentConfig,
      appRoot: "/virtual/custom",
      hostMetadata: compiled.hostMetadata,
      id: "custom",
      metadata: null,
      modelMetadata: EMPTY_MODEL_METADATA,
    });
    installCompiledArtifactsOverride({
      materialize: async () => undefined,
      resolve: () => undefined,
    });

    await withBundledCompiledArtifacts(
      { agentConfig: compiled.agentConfig, hostMetadata: compiled.hostMetadata },
      async () => {
        expect(() =>
          assertAllowedCompiledArtifactsSource(
            createDiskRuntimeCompiledArtifactsSource("/tmp/unmaterialized"),
            "serialized",
          ),
        ).toThrow("materializationRef");

        expect(() =>
          assertAllowedCompiledArtifactsSource(
            {
              appRoot: "/tmp/tenant",
              kind: "disk",
              materializationRef: "ws@v1",
              scheduleCollectionsSource: createDiskRuntimeCompiledArtifactsSource("/tmp/other"),
            },
            "serialized",
          ),
        ).toThrow("bundled scheduleCollectionsSource");

        expect(() => assertAllowedCompiledArtifactsSource(memorySource)).toThrow(
          LoadAgentEntryError,
        );
        expect(() => assertAllowedCompiledArtifactsSource(memorySource, "serialized")).toThrow(
          LoadAgentEntryError,
        );

        expect(assertAllowedCompiledArtifactsSource(memorySource, "direct")).toBe(memorySource);

        expect(
          assertAllowedCompiledArtifactsSource(
            {
              appRoot: "/tmp/tenant",
              kind: "disk",
              materializationRef: "ws@v1",
              scheduleCollectionsSource: createBundledRuntimeCompiledArtifactsSource(),
            },
            "serialized",
          ),
        ).toMatchObject({ kind: "disk", materializationRef: "ws@v1" });
      },
    );
  });
});
