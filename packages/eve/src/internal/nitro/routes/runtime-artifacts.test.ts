import { describe, expect, it } from "vitest";

import { compileFromMemory } from "#testing/compile-from-memory.js";
import {
  installBundledCompiledArtifacts,
  resolveSessionAgentFromSource,
} from "#execution/session/runtime-artifacts-source.js";
import { createRuntimeSession, withRuntimeSession } from "#execution/session/runtime-session.js";
import { resolveNitroCompiledArtifactsSource } from "#internal/nitro/routes/runtime-artifacts.js";

async function installEmptyBundledArtifacts(): Promise<void> {
  const { agentConfig, hostMetadata } = await compileFromMemory({
    model: "openai/gpt-5.4",
    name: "test-agent",
  });

  installBundledCompiledArtifacts({
    agentConfig,
    hostMetadata,
  });
}

async function withScopedRuntimeSession<T>(fn: () => T | Promise<T>): Promise<T> {
  return await withRuntimeSession(createRuntimeSession("runtime-artifacts-test"), fn);
}

describe("resolveNitroCompiledArtifactsSource", () => {
  it("prefers disk artifacts in development mode even when bundled artifacts exist", async () => {
    await withScopedRuntimeSession(async () => {
      await installEmptyBundledArtifacts();

      expect(
        resolveNitroCompiledArtifactsSource({
          appRoot: "/tmp/dev-app",
          kind: "development",
        }),
      ).toMatchObject({
        appRoot: "/tmp/dev-app",
        kind: "disk",
        sandboxAppRoot: "/tmp/dev-app",
      });
    });
  });

  it("uses bundled artifacts outside development mode when they exist", async () => {
    await withScopedRuntimeSession(async () => {
      await installEmptyBundledArtifacts();

      expect(
        resolveNitroCompiledArtifactsSource({
          kind: "production",
          sandboxScope: "test-sandbox-scope",
        }),
      ).toEqual({
        kind: "bundled",
        sandboxScope: "test-sandbox-scope",
      });
    });
  });

  it("preserves agentId on bundled and disk artifact sources", async () => {
    await withScopedRuntimeSession(async () => {
      await installEmptyBundledArtifacts();

      expect(
        resolveNitroCompiledArtifactsSource({
          agentId: "alpha",
          kind: "production",
          sandboxScope: "test-sandbox-scope",
        }),
      ).toEqual({
        agentId: "alpha",
        kind: "bundled",
        sandboxScope: "test-sandbox-scope",
      });

      expect(
        resolveNitroCompiledArtifactsSource({
          agentId: "beta",
          appRoot: "/tmp/dev-app",
          kind: "development",
        }),
      ).toMatchObject({
        agentId: "beta",
        appRoot: "/tmp/dev-app",
        kind: "disk",
        sandboxAppRoot: "/tmp/dev-app",
      });
    });
  });

  it("pins resolved session agent id to the derived agentId for prefixed builds and preserves compiled id when unset", async () => {
    await withScopedRuntimeSession(async () => {
      await installEmptyBundledArtifacts();

      const prefixed = await resolveSessionAgentFromSource({
        compiledArtifactsSource: resolveNitroCompiledArtifactsSource({
          agentId: "route:/eve/sales",
          kind: "production",
          sandboxScope: "test-sandbox-scope",
        }),
      });
      const standalone = await resolveSessionAgentFromSource({
        compiledArtifactsSource: resolveNitroCompiledArtifactsSource({
          kind: "production",
          sandboxScope: "test-sandbox-scope",
        }),
      });

      expect(prefixed.id).toBe("route:/eve/sales");
      expect(standalone.id).toBe("test-agent");
      expect(prefixed.id).not.toBe(standalone.id);
    });
  });

  it("does not fall back to the authored build path in production", async () => {
    await withScopedRuntimeSession(() => {
      const productionConfig = {
        kind: "production" as const,
        sandboxScope: "test-sandbox-scope",
      };
      expect(() => resolveNitroCompiledArtifactsSource(productionConfig)).toThrow(
        "requires bundled artifacts",
      );
    });
  });
});
