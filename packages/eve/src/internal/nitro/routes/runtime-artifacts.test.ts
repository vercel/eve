import { describe, expect, it } from "vitest";

import { compileFromMemory } from "#testing/compile-from-memory.js";
import {
  installBundledCompiledArtifacts,
  installCompiledArtifactsOverride,
  resolveSessionAgentFromSource,
} from "#execution/session/runtime-artifacts-source.js";
import {
  readRequestLegacyHostedFallback,
  requestMayReachSessionAgent,
} from "#execution/request-agent.js";
import { createRuntimeSession, withRuntimeSession } from "#execution/session/runtime-session.js";
import { resolveNitroCompiledArtifactsSource } from "#internal/nitro/routes/runtime-artifacts.js";
import { resolveNitroChannelRuntimeBundle } from "#internal/nitro/routes/runtime-stack.js";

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

  it("preserves agentId and hosted legacy fallback metadata on bundled and disk artifact sources", async () => {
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
        legacyAgentNames: ["test-agent"],
        legacyUnscoped: true,
        sandboxScope: "test-sandbox-scope",
      });

      expect(
        resolveNitroCompiledArtifactsSource({
          agentId: "beta",
          appRoot: "/tmp/dev-app",
          kind: "development",
          legacyAgentNames: ["beta-id", "beta"],
        }),
      ).toMatchObject({
        agentId: "beta",
        appRoot: "/tmp/dev-app",
        kind: "disk",
        legacyAgentNames: ["beta-id", "beta"],
        legacyUnscoped: true,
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

  it("binds hosted requests with legacy fallback metadata while keeping compiled-artifacts overrides strict", async () => {
    await withScopedRuntimeSession(async () => {
      const { agentConfig, hostMetadata } = await compileFromMemory({
        model: "openai/gpt-5.4",
        name: "sales-agent",
      });
      installBundledCompiledArtifacts({
        agentConfig,
        hostMetadata,
        loadRootChannels: async () => [],
      });
      const config = {
        agentId: "route:/eve/sales",
        kind: "production" as const,
        legacyAgentNames: ["sales-agent"],
        sandboxScope: "test-sandbox-scope",
      };

      const hostedReq = new Request("https://eve.test/eve/sales/v1/sessions/s1");
      await resolveNitroChannelRuntimeBundle(config, hostedReq);
      expect(requestMayReachSessionAgent(hostedReq, "route:/eve/sales")).toBe(true);
      expect(readRequestLegacyHostedFallback(hostedReq)).toEqual({
        agentNames: ["sales-agent"],
      });

      installCompiledArtifactsOverride({
        materialize: async () => undefined,
        resolve: () => ({
          agentConfig,
          appRoot: "/virtual",
          hostMetadata,
          id: "override-1",
          kind: "memory",
          metadata: null,
          modelMetadata: {
            fetchedAt: null,
            kind: "eve-model-metadata",
            models: [],
            providerAliases: {},
            version: 1,
          },
        }),
      });
      try {
        const overrideReq = new Request("https://eve.test/eve/sales/v1/sessions/s1");
        const bundle = await resolveNitroChannelRuntimeBundle(config, overrideReq);
        expect(requestMayReachSessionAgent(overrideReq, "memory:override-1")).toBe(true);
        expect(readRequestLegacyHostedFallback(overrideReq)).toBeUndefined();
        expect(bundle.compiledArtifactsSource.legacyUnscoped).toBeUndefined();
      } finally {
        delete (globalThis as Record<PropertyKey, unknown>)[
          Symbol.for("eve.compiledArtifactsOverride")
        ];
      }
    });
  });
});
