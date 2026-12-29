// @linux-only: session reset semantics on WorldActor
import { describe, expect, it, vi } from "vitest";

import { ContextContainer } from "#context/container.js";
import { SessionKey } from "#context/keys.js";
import { ensureSandboxAccess } from "#sandbox/ensure.js";
import { shutdownActiveSandboxConnections } from "#sandbox/runtime/active-connections.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import { createDualHostedRuntime } from "#hosts/world/hosted-runtime.js";
import { defineSandboxProvider } from "#sandbox/provider.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import type { RuntimeSandboxRegistry } from "#sandbox/registry.js";

vi.mock("#sandbox/prepared-artifacts.js", () => ({
  loadSandboxPreparedArtifact: vi.fn(async () => null),
}));
import type { ResolvedSandboxDefinition } from "#compiler/types.js";
import { defineSandbox } from "#definitions/authoring/sandbox.js";

describe("session reset integration", () => {
  it("releases a parked continuation token and initializes a fresh sandbox", async () => {
    const continuationToken = "http:session-reset-immediate-reuse";
    const app = await createTestRuntime({
      agent: { name: "session-reset-test", limits: { sessionTimeoutMs: false } },
    });
    await app.run(async () => {
      const runtime = createDualHostedRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      const sandboxes = createSessionSandboxHarness();
      const first = await runtime.createSession({
        adapter: { kind: "http" },
        auth: null,
        continuationToken,
        input: {},
      });

      try {
        await expect(runtime.resolveContinuation(continuationToken)).resolves.toEqual({
          sessionId: first.sessionId,
        });
        await expect(sandboxes.open(first.sessionId)).resolves.toBeTruthy();

        await expect(
          runtime.dispatchContinuation({
            command: {
              deliveryId: "reset-delivery",
              kind: "reset",
              reason: "User requested /new",
            },
            continuationToken,
          }),
        ).resolves.toEqual({ previousSessionId: first.sessionId, status: "reset" });

        await expect(runtime.resolveContinuation(continuationToken)).resolves.toBeUndefined();

        const second = await runtime.createSession({
          adapter: { kind: "http" },
          auth: null,
          continuationToken,
          input: {},
        });
        try {
          await expect(runtime.resolveContinuation(continuationToken)).resolves.toEqual({
            sessionId: second.sessionId,
          });
          await expect(sandboxes.open(second.sessionId)).resolves.toBeTruthy();
          expect(sandboxes.initializedSessionIds).toEqual([first.sessionId, second.sessionId]);
          expect(sandboxes.sessionKeys).toHaveLength(2);
          expect(sandboxes.sessionKeys[0]).not.toBe(sandboxes.sessionKeys[1]);
        } finally {
          await runtime.dispatchSession({
            command: { deliveryId: "reset-second", kind: "reset" },
            sessionId: second.sessionId,
          });
        }
      } finally {
        await runtime.close();
        await shutdownActiveSandboxConnections();
      }
    });
  });
});

function createSessionSandboxHarness() {
  const initializedSessionIds: string[] = [];
  const sessionKeys: string[] = [];
  let sandboxCount = 0;
  const provider = defineSandboxProvider({
    name: "session-reset-test",
    environment: () => ({
      async onSessionEnd() {},
      async start(context) {
        sessionKeys.push(context.session.id);
        sandboxCount += 1;
        return {
          connection: mockSandbox({ id: `sandbox-${sandboxCount}` }).connection,
          state: null,
        };
      },
      async resume(context) {
        return mockSandbox({ id: context.session.id }).connection;
      },
      prepare: async () => null,
    }),
  });
  const environment = provider.environment();
  const definition: ResolvedSandboxDefinition = {
    environment,
    kind: "independent",
    logicalPath: "agent/sandbox/sandbox.ts",
    selector: defineSandbox(({ session }) => {
      initializedSessionIds.push(session.id);
      return environment.open();
    }),
    revisionHash: "session-reset-sandbox-v1",
    sourceId: "agent/sandbox/sandbox",
    sourceKind: "module",
  };
  const registry: RuntimeSandboxRegistry = {
    sandbox: {
      definition,
      workspaceResourceRoot: { logicalPath: "", rootEntries: [] },
    },
  };

  return {
    initializedSessionIds,
    sessionKeys,
    async open(sessionId: string) {
      const context = new ContextContainer();
      context.set(SessionKey, {
        auth: { current: null, initiator: null },
        sessionId,
        turn: { id: "turn_0", sequence: 0 },
      });
      const access = await ensureSandboxAccess({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
        nodeId: "__root__",
        registry,
        sessionId,
        state: null,
      });
      return await access.get();
    },
  };
}
