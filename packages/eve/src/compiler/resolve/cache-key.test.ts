import { describe, expect, it } from "vitest";

import {
  COMPILE_METADATA_KIND,
  COMPILE_METADATA_VERSION,
  type CompileMetadata,
} from "#shared/compile-artifact.js";
import { compileFromMemory } from "#testing/compile-from-memory.js";
import { resolveRuntimeCompiledArtifactsVersionedCacheKey } from "#compiler/resolve/cache-key.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import {
  createRuntimeSession,
  setRuntimeSessionCompiledArtifacts,
  withRuntimeSession,
} from "#execution/session/runtime-session.js";

describe("resolveRuntimeCompiledArtifactsVersionedCacheKey", () => {
  it("follows the bundled snapshot installed in the runtime session", async () => {
    const { graph, hostMetadata } = await compileFromMemory({
      agentRoot: "/tmp/app/agent",
      appRoot: "/tmp/app",
      model: "openai/gpt-5.4",
      name: "test-agent",
    });
    const source = createBundledRuntimeCompiledArtifactsSource();
    const session = createRuntimeSession("bundled-cache-key");

    await withRuntimeSession(session, async () => {
      setRuntimeSessionCompiledArtifacts(session, {
        graph,
        hostMetadata,
        metadata: compileMetadata("initial-graph"),
      });
      await expect(resolveRuntimeCompiledArtifactsVersionedCacheKey(source)).resolves.toBe(
        "bundled:initial-graph",
      );
      await expect(resolveRuntimeCompiledArtifactsVersionedCacheKey(source)).resolves.toBe(
        "bundled:initial-graph",
      );

      setRuntimeSessionCompiledArtifacts(session, {
        graph,
        hostMetadata,
        metadata: compileMetadata("updated-graph"),
      });
      await expect(resolveRuntimeCompiledArtifactsVersionedCacheKey(source)).resolves.toBe(
        "bundled:updated-graph",
      );
    });
  });

  it("throws a rebuild error instead of swallowing stale compile metadata versions", async () => {
    const { graph, hostMetadata } = await compileFromMemory({
      agentRoot: "/tmp/app/agent",
      appRoot: "/tmp/app",
      model: "openai/gpt-5.4",
      name: "test-agent",
    });
    const source = createBundledRuntimeCompiledArtifactsSource();
    const session = createRuntimeSession("stale-metadata-key");

    await withRuntimeSession(session, async () => {
      setRuntimeSessionCompiledArtifacts(session, {
        graph,
        hostMetadata,
        metadata: {
          ...compileMetadata("old-graph"),
          version: COMPILE_METADATA_VERSION - 1,
        } as never,
      });
      await expect(resolveRuntimeCompiledArtifactsVersionedCacheKey(source)).rejects.toThrow(
        /Stale eve compile metadata.*Rebuild the agent/,
      );
    });
  });
});

function compileMetadata(sourceGraphHash: string): CompileMetadata {
  const digest = { path: "artifact", sha256: "digest" };
  return {
    compile: { agentEntry: digest },
    discovery: {
      diagnostics: digest,
      manifest: digest,
      sourceGraphHash,
      summary: { errors: 0, warnings: 0 },
    },
    generator: { name: "eve", version: "0.0.0-test" },
    kind: COMPILE_METADATA_KIND,
    status: "ready",
    version: COMPILE_METADATA_VERSION,
  };
}
