import { expect, it, vi } from "vitest";

import { stackOf } from "#definitions/harness/stack.js";
import { defineSandbox } from "#definitions/authoring/sandbox.js";
import { readDurableSession } from "#execution/durable-session-store.js";
import { commitSessionStep } from "#execution/publish-session-events.js";
import { sandboxProvider } from "#execution/session/step-scope/providers/sandbox.js";
import { transition } from "#harness/session-machine/commit.js";
import { readTurnState } from "#harness/session-machine/state.js";
import { createRuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import { createRuntimeSandboxRegistry } from "#runtime/sandbox/registry.js";
import { holdSessionAgent, type SessionAgent } from "#runtime/sessions/session-agent.js";
import { writeAgentReference } from "#runtime/sessions/session-agent-key.js";
import type { ResolvedSandboxDefinition } from "#runtime/types.js";
import { defineSandboxProvider } from "#sandbox/provider.js";
import { createSandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import { createTestSessionState } from "#testing/session-state.js";

const remembered = { interactionId: "approval-1", outcome: "accepted" as const };

it("keeps what the sandbox provider commits when a session step saves a transition", async () => {
  const providerName = "eve-test-commit-session-step";
  const provider = defineSandboxProvider({
    name: providerName,
    environment: () => ({
      async onSessionEnd() {},
      async prepare() {
        return null;
      },
      async start(context) {
        return { connection: mockSandbox({ id: context.session.id }).connection, state: null };
      },
      async resume(context) {
        return mockSandbox({ id: context.session.id }).connection;
      },
    }),
  });
  const environment = provider.environment();
  const resolvedSandbox: ResolvedSandboxDefinition = {
    environment,
    exportName: "default",
    kind: "independent",
    logicalPath: "sandbox.ts",
    providerName,
    revisionHash: "test",
    selector: defineSandbox(() => environment.open()),
    sourceId: "test:commit-session-step:sandbox",
    sourceKind: "module",
  };
  const registry = createRuntimeSandboxRegistry({
    sandbox: resolvedSandbox,
    workspaceResourceRoot: { logicalPath: "workspace", rootEntries: [] },
  });
  const preparedArtifacts = createSandboxPreparedArtifactsManifest([
    { artifact: null, nodeId: "__root__", providerName },
  ]);
  const reference = {
    id: `commit-session-step-${crypto.randomUUID()}`,
    kind: "runtime" as const,
  };
  const agent: SessionAgent = {
    adapters: createRuntimeAdapterRegistry({ channels: [] }),
    connections: () => undefined,
    delegates: () => ({}),
    harness: async () => stackOf([]),
    id: "commit-session-step",
    reference,
    revision: async () => "test",
    roster: () => {
      throw new Error("Unused roster.");
    },
    sandbox: async () => ({
      registry,
      template: { preparedArtifacts: () => preparedArtifacts },
    }),
    settings: {},
  };
  const release = holdSessionAgent(agent);
  const [refKey, refValue] = writeAgentReference(reference);
  const serializedContext = {
    [refKey]: refValue,
    "eve.auth": null,
    "eve.channel": { kind: "http", state: {} },
    "eve.continuationToken": "test-token",
    "eve.sessionId": "test-session",
    "eve.stateLayout": 1,
  };

  const sessionWritable = new WritableStream<Uint8Array>();
  const captured = { session: null, snapshot: "captured-in-scope" };
  const commit = vi
    .spyOn(sandboxProvider, "commit")
    .mockImplementation(async (_access, session) => ({ ...session, sandboxState: captured }));
  try {
    const published = await commitSessionStep(
      {
        serializedContext,
        sessionState: createTestSessionState(),
        sessionWritable,
        rerun: false,
      },
      (view) => [
        transition({
          events: [],
          turn: { ...view.turn, remembered: { deploy: remembered } },
        }),
      ],
      { origin: "relayed" },
    );
    expect(commit).toHaveBeenCalled();
    expect(published.sessionState.snapshot.session.sandboxState).toEqual(captured);
    expect(readTurnState(readDurableSession(published.sessionState).state).remembered).toEqual({
      deploy: remembered,
    });
  } finally {
    commit.mockRestore();
    release();
  }
});
