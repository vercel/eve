import { describe, expect, it } from "vitest";

import { compileFromMemory } from "#testing/compile-from-memory.js";
import { deserializeContext, serializeContext } from "#execution/session/serialize-context.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";
import { resolveSubscriptionTarget } from "#execution/subscriptions/runtime-target.js";
import {
  EMPTY_MODEL_METADATA,
  getRuntimeCompiledArtifactsCacheKey,
  installBundledCompiledArtifacts,
  installCompiledArtifactsOverride,
  resolveSessionAgentFromSource,
} from "#execution/session/runtime-artifacts-source.js";
import {
  readRequestLegacyAgentNames,
  requestMayReachSessionAgent,
} from "#execution/request-agent.js";
import { createRuntimeSession, withRuntimeSession } from "#execution/session/runtime-session.js";
import { loadDescribedAgent } from "#channel/agent-description.js";
import { loadAgentInfoData } from "#routes/agent-info/load-agent-info-data.js";
import {
  developmentHostRouteRuntime,
  productionHostRouteRuntime,
  resolveHostArtifactsSource,
} from "#routes/host-route-runtime.js";
import { resolveRouteRuntime } from "#routes/runtime-stack.js";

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

describe("resolveHostArtifactsSource", () => {
  it("prefers disk artifacts in development mode even when bundled artifacts exist", async () => {
    await withScopedRuntimeSession(async () => {
      await installEmptyBundledArtifacts();

      expect(
        resolveHostArtifactsSource(
          developmentHostRouteRuntime({
            appRoot: "/tmp/dev-app",
            kind: "development",
          }),
        ),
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
        resolveHostArtifactsSource(
          productionHostRouteRuntime({
            kind: "production",
            sandboxScope: "test-sandbox-scope",
          }),
        ),
      ).toEqual({
        kind: "bundled",
        sandboxScope: "test-sandbox-scope",
      });
    });
  });

  it("preserves agentId and hosted legacyAgentNames on bundled sources and agentId on disk sources", async () => {
    await withScopedRuntimeSession(async () => {
      await installEmptyBundledArtifacts();

      expect(
        resolveHostArtifactsSource(
          productionHostRouteRuntime({
            agentId: "alpha",
            kind: "production",
            sandboxScope: "test-sandbox-scope",
          }),
        ),
      ).toEqual({
        agentId: "alpha",
        kind: "bundled",
        legacyAgentNames: ["test-agent"],
        sandboxScope: "test-sandbox-scope",
      });

      expect(
        resolveHostArtifactsSource(
          developmentHostRouteRuntime({
            agentId: "beta",
            appRoot: "/tmp/dev-app",
            kind: "development",
          }),
        ),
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
        compiledArtifactsSource: resolveHostArtifactsSource(
          productionHostRouteRuntime({
            agentId: "route:/eve/sales",
            kind: "production",
            sandboxScope: "test-sandbox-scope",
          }),
        ),
      });
      const standalone = await resolveSessionAgentFromSource({
        compiledArtifactsSource: resolveHostArtifactsSource(
          productionHostRouteRuntime({
            kind: "production",
            sandboxScope: "test-sandbox-scope",
          }),
        ),
      });

      expect(prefixed.id).toBe("route:/eve/sales");
      expect(standalone.id).toBe("test-agent");
      expect(prefixed.id).not.toBe(standalone.id);
    });
  });

  it("does not fall back to the authored build path in production", async () => {
    await withScopedRuntimeSession(() => {
      const productionConfig = productionHostRouteRuntime({
        kind: "production",
        sandboxScope: "test-sandbox-scope",
      });
      expect(() => resolveHostArtifactsSource(productionConfig)).toThrow(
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
      const config = productionHostRouteRuntime({
        agentId: "route:/eve/sales",
        kind: "production",
        legacyAgentNames: ["sales-agent"],
        sandboxScope: "test-sandbox-scope",
      });

      const hostedReq = new Request("https://eve.test/eve/sales/v1/sessions/s1");
      const hostedBundle = await resolveRouteRuntime(config, hostedReq);
      expect(requestMayReachSessionAgent(hostedReq, "route:/eve/sales")).toBe(true);
      expect(readRequestLegacyAgentNames(hostedReq)).toEqual(["sales-agent"]);

      installCompiledArtifactsOverride({
        materialize: async () => undefined,
        resolve: () => ({
          agentConfig,
          appRoot: "/virtual",
          hostMetadata,
          id: "override-1",
          kind: "memory",
          metadata: null,
          modelMetadata: EMPTY_MODEL_METADATA,
        }),
      });
      try {
        const overrideReq = new Request("https://eve.test/eve/sales/v1/sessions/s1");
        const bundle = await resolveRouteRuntime(config, overrideReq);
        expect(requestMayReachSessionAgent(overrideReq, "memory:override-1")).toBe(true);
        expect(readRequestLegacyAgentNames(overrideReq)).toBeUndefined();
        expect(bundle.compiledArtifactsSource.legacyAgentNames).toBeUndefined();
        expect(getRuntimeCompiledArtifactsCacheKey(hostedBundle.compiledArtifactsSource)).not.toBe(
          getRuntimeCompiledArtifactsCacheKey({
            ...hostedBundle.compiledArtifactsSource,
            legacyAgentNames: undefined,
          }),
        );
      } finally {
        delete (globalThis as Record<PropertyKey, unknown>)[
          Symbol.for("eve.compiledArtifactsOverride")
        ];
      }
    });
  });

  it("hydrates hostedAgentId and hostedLegacyAgentNames onto legacy bundled session sources without affecting already-scoped or override sources", async () => {
    await withScopedRuntimeSession(async () => {
      const { agentConfig, hostMetadata } = await compileFromMemory({
        model: "openai/gpt-5.4",
        name: "sales-agent",
      });
      installBundledCompiledArtifacts({
        agentConfig,
        hostedAgentId: "route:/eve/sales",
        hostedLegacyAgentNames: ["sales-agent"],
        hostMetadata,
      });

      const legacyCtx = await deserializeContext({
        "eve.bundle": { source: { kind: "bundled", sandboxScope: "test-scope" } },
      });
      expect(legacyCtx.get(SessionAgentKey)?.source).toEqual({
        agentId: "route:/eve/sales",
        kind: "bundled",
        legacyAgentNames: ["sales-agent"],
        sandboxScope: "test-scope",
      });
      expect(resolveSubscriptionTarget(legacyCtx).agentId).toBe("route:/eve/sales");
      expect(serializeContext(legacyCtx)["eve.bundle"]).toEqual({
        nodeId: undefined,
        source: {
          agentId: "route:/eve/sales",
          kind: "bundled",
          legacyAgentNames: ["sales-agent"],
          sandboxScope: "test-scope",
        },
      });

      const alreadyScoped = await resolveSessionAgentFromSource({
        compiledArtifactsSource: { agentId: "route:/eve/other", kind: "bundled" },
      });
      expect(alreadyScoped.source?.agentId).toBe("route:/eve/other");
      expect(alreadyScoped.source?.legacyAgentNames).toBeUndefined();

      const memorySource = {
        agentConfig,
        appRoot: "/virtual",
        hostMetadata,
        id: "override-1",
        kind: "memory" as const,
        metadata: null,
        modelMetadata: EMPTY_MODEL_METADATA,
      };
      installCompiledArtifactsOverride({
        materialize: async () => undefined,
        resolve: () => memorySource,
      });
      const memoryOverride = await resolveSessionAgentFromSource({
        compiledArtifactsSource: memorySource,
        origin: "direct",
      });
      expect(memoryOverride.source?.agentId).toBeUndefined();
      expect(memoryOverride.source?.legacyAgentNames).toBeUndefined();

      const described = await loadDescribedAgent(memorySource);
      expect(described.description.name).toBe("sales-agent");
      const info = await loadAgentInfoData({ compiledArtifactsSource: memorySource });
      expect(info.agentConfig.name).toBe("sales-agent");
    });
  });
});
