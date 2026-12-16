import "#runtime/register-eve-host.js";

import { describe, expect, it } from "vitest";

import { buildBaseToolContext } from "#context/build-base-tool-context.js";
import { buildCallbackContext } from "#context/build-callback-context.js";
import { getCurrentAuth, loadContext, type ContextContainer } from "#context/container.js";
import {
  AuthKey,
  OccurrenceIdKey,
  SandboxKey,
  ScheduleIdKey,
  ScheduleInstanceKey,
  type SessionParent,
  type SessionTurn,
} from "#context/keys.js";
import {
  defineSandbox,
  type RuntimeSandboxSession,
  type SandboxSession,
} from "#definitions/authoring/sandbox.js";
import { createDurableSessionState } from "#execution/durable-session-store.js";
import { withContextScope } from "#execution/session/step-scope/run-step.js";
import type { HarnessSession } from "#harness/types.js";
import { endSessionSandboxStep } from "#hosts/workflow/session/end-sandbox-step.js";
import { VercelSandbox } from "#public/sandbox/vercel.js";
import { createRuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import { createRuntimeSandboxRegistry } from "#runtime/sandbox/registry.js";
import { deserializeContext } from "#runtime/sessions/serialize-context.js";
import { holdSessionAgent, type SessionAgent } from "#runtime/sessions/session-agent.js";
import { writeAgentReference } from "#runtime/sessions/session-agent-key.js";
import type { ResolvedSandboxDefinition } from "#runtime/types.js";
import { defineSandboxProvider } from "#sandbox/provider.js";
import type { SandboxAccess } from "#sandbox/state.js";
import { createSandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";
import { runWithActiveSessionContext } from "#testing/active-session-context.js";
import { mockSandbox, type MockSandbox } from "#testing/mocks/mock-sandbox.js";

interface SessionRunInit {
  readonly parent?: SessionParent;
  readonly sandbox?: MockSandbox;
  readonly sandboxAccess?: SandboxAccess;
  readonly sessionId?: string;
  readonly turn?: SessionTurn;
}

const runSession = <T>(
  init: SessionRunInit | undefined,
  fn: (ctx: ContextContainer) => Promise<T> | T,
): Promise<T> => {
  const sandbox = init?.sandboxAccess ?? init?.sandbox?.access;
  return runWithActiveSessionContext(
    {
      ...(init?.parent !== undefined && { parent: init.parent }),
      ...(sandbox !== undefined && { sandbox }),
      sessionId: init?.sessionId ?? "session_test",
      turn: init?.turn ?? { id: "turn_test_001", sequence: 1 },
    },
    fn,
  );
};

describe("buildCallbackContext – session", () => {
  it("throws when no authored runtime session is active", () => {
    expect(() => buildCallbackContext()).toThrow("No active eve context");
  });

  it("returns the active session identity across async boundaries", async () => {
    const session = await runSession(
      {
        sessionId: "session_public_session",
        turn: { id: "turn_public_session_001", sequence: 1 },
      },
      async () => {
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
        return buildCallbackContext().session;
      },
    );

    expect(session).toEqual({
      auth: {
        current: null,
        initiator: null,
      },
      id: "session_public_session",
      turn: {
        id: "turn_public_session_001",
        sequence: 1,
      },
    });
  });

  it("exposes framework schedule provenance without trusting auth attributes", async () => {
    await runSession(undefined, async () => {
      const ctx = loadContext();
      ctx.set(AuthKey, {
        attributes: { "eve.scheduled_run": "true" },
        authenticator: "fixture",
        principalId: "alice",
        principalType: "user",
      });
      expect(buildCallbackContext().session.schedule).toBeUndefined();
      ctx.set(ScheduleIdKey, "tasks");
      expect(buildCallbackContext().session.schedule).toMatchObject({ definition: "tasks" });
      ctx.set(ScheduleInstanceKey, "daily-report--id");
      ctx.set(OccurrenceIdKey, "exec-1");
      expect(buildCallbackContext().session.schedule).toEqual({
        definition: "tasks",
        instance: "daily-report--id",
        occurrenceId: "exec-1",
      });
    });
  });

  it("preserves parent lineage on the public session", async () => {
    const session = await runSession(
      {
        parent: {
          callId: "call_parent_001",
          rootSessionId: "session_parent",
          sessionId: "session_parent",
          turn: { id: "turn_parent_001", sequence: 3 },
        },
        sessionId: "session_public_child",
        turn: { id: "turn_public_child_001", sequence: 1 },
      },
      () => buildCallbackContext().session,
    );

    expect(session.parent).toEqual({
      callId: "call_parent_001",
      rootSessionId: "session_parent",
      sessionId: "session_parent",
      turn: { id: "turn_parent_001", sequence: 3 },
    });
  });
});

describe("buildCallbackContext – getSandbox", () => {
  it("throws when no authored runtime context is active", () => {
    expect(() => buildCallbackContext()).toThrow("No active eve context");
  });

  it("returns the active authored sandbox across async boundaries", async () => {
    const sandbox = mockSandbox({
      id: "sbx_public_sandbox",
      commands: {
        "echo ready": { exitCode: 0, stderr: "", stdout: "ready" },
      },
    });

    const live = (await runSession({ sandbox }, async () => {
      await Promise.resolve();
      return await buildCallbackContext().getSandbox();
    })) as SandboxSession;

    await live.run({ command: "echo ready" });

    expect(sandbox.commandLog).toEqual(["echo ready"]);
  });

  it("accepts the configured sandbox environment", async () => {
    const environment = VercelSandbox.environment();
    const sandbox = mockSandbox();

    const live = await runSession(
      { sandboxAccess: { ...sandbox.access, environment } },
      async () => await buildCallbackContext().getSandbox(environment),
    );

    expect(live).toBeDefined();
  });

  it("rejects a sandbox environment that is not active for the session", async () => {
    const environment = VercelSandbox.environment();
    const otherEnvironment = VercelSandbox.environment();
    const sandbox = mockSandbox();

    await expect(
      runSession(
        { sandboxAccess: { ...sandbox.access, environment } },
        async () => await buildCallbackContext().getSandbox(otherEnvironment),
      ),
    ).rejects.toThrow("The requested sandbox environment is not active for the current session.");
  });

  it("passes file operations through the expanded session surface", async () => {
    const sandbox = mockSandbox({
      id: "sbx_public_sandbox_file",
      initialFiles: { "note.txt": "file content" },
    });

    const live = (await runSession(
      { sandbox },
      async () => await buildCallbackContext().getSandbox(),
    )) as SandboxSession;

    const content = await live.readTextFile({ path: "note.txt" });
    await live.writeTextFile({ content: "updated", path: "note.txt" });
    await live.removePath({ force: true, path: "note.txt" });

    expect(content).toBe("file content");
    expect(sandbox.writes).toHaveLength(1);
    expect(sandbox.removedPaths).toEqual(["/workspace/note.txt"]);
    expect(sandbox.files.has("/workspace/note.txt")).toBe(false);
  });

  it("stops the active sandbox through the runtime session", async () => {
    let stops = 0;
    const sandbox = mockSandbox({
      stop: () => {
        stops += 1;
      },
    });

    await runSession({ sandbox }, async () => {
      const live: RuntimeSandboxSession = await buildCallbackContext().getSandbox();
      await live.stop();
    });

    expect(stops).toBe(1);
  });

  it("deletes the active sandbox through the runtime session", async () => {
    let deletions = 0;
    const sandbox = mockSandbox({
      delete: () => {
        deletions += 1;
      },
    });

    await runSession({ sandbox }, async () => {
      const live: RuntimeSandboxSession = await buildCallbackContext().getSandbox();
      await live.delete();
    });

    expect(deletions).toBe(1);
  });
});

describe("getCurrentAuth", () => {
  it("is undefined outside eve-run code and the caller's auth inside it, across async boundaries", async () => {
    expect(getCurrentAuth()).toBeUndefined();
    const seen = await runSession(undefined, async () => {
      loadContext().set(AuthKey, {
        attributes: { workspace: "ws_a" },
        authenticator: "fixture",
        principalId: "p",
        principalType: "service",
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      return getCurrentAuth();
    });
    expect(seen?.attributes.workspace).toBe("ws_a");
    expect(getCurrentAuth()).toBeUndefined();
  });
});

describe("buildBaseToolContext – getSandbox abort binding", () => {
  it("returns a session bound to the turn abort signal", async () => {
    let observed: AbortSignal | undefined;
    const sandbox = mockSandbox({
      run: (options) => {
        observed = options.signal;
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });
    const controller = new AbortController();

    await runSession({ sandbox }, async () => {
      const ctx = buildBaseToolContext({
        options: { abortSignal: controller.signal, toolCallId: "call_1" },
        toolName: "shell",
      });
      expect(ctx.toolName).toBe("shell");
      const live = await ctx.getSandbox();
      await live.run({ command: "echo ready" });
    });

    expect(observed).toBeDefined();
    expect(observed).not.toBe(controller.signal);
    expect(observed?.aborted).toBe(false);
    controller.abort(new Error("turn cancelled"));
    expect(observed?.aborted).toBe(true);
  });

  it("forwards the configured environment", async () => {
    const environment = VercelSandbox.environment();
    const sandbox = mockSandbox({ name: "eve-sbx-vercel-test" });

    await runSession({ sandboxAccess: { ...sandbox.access, environment } }, async () => {
      const ctx = buildBaseToolContext({
        options: { toolCallId: "call_1" },
        toolName: "shell",
      });
      const live = await ctx.getSandbox(environment);
      expect(live.name).toBe("eve-sbx-vercel-test");
    });
  });

  it("binds the inert fallback signal when no turn signal exists", async () => {
    let observed: AbortSignal | undefined;
    const sandbox = mockSandbox({
      run: (options) => {
        observed = options.signal;
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });

    await runSession({ sandbox }, async () => {
      const ctx = buildBaseToolContext({
        options: { toolCallId: "call_1" },
        toolName: "shell",
      });
      const live = await ctx.getSandbox();
      await live.run({ command: "echo ready" });
    });

    expect(observed).toBeDefined();
    expect(observed?.aborted).toBe(false);
  });
});

describe("sandbox terminal cleanup after a failed scope", () => {
  it.each(["failed", "expired"] as const)(
    "cleans up by key on %s after initialization opened a sandbox then threw",
    async (reason) => {
      const cleanups: string[] = [];
      const providerName = "eve-test-sandbox-terminal";
      const provider = defineSandboxProvider({
        name: providerName,
        environment: () => ({
          async onSessionEnd(context, _state, { reason: endReason }) {
            if (endReason !== "deleted") cleanups.push(context.session.id);
          },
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
        selector: defineSandbox(async () => {
          await environment.open();
          throw new Error("Initialization failed after opening the sandbox.");
        }),
        sourceId: `test:sandbox-terminal:${reason}`,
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
        id: `sandbox-terminal-${reason}-${crypto.randomUUID()}`,
        kind: "runtime" as const,
      };
      const agent: SessionAgent = {
        adapters: createRuntimeAdapterRegistry({ channels: [] }),
        connections: () => undefined,
        delegates: () => ({}),
        harness: async () => {
          throw new Error("Unused harness.");
        },
        id: "sandbox-terminal-test",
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
      try {
        const [refKey, refValue] = writeAgentReference(reference);
        const sessionId = `sandbox-initialization-${reason}`;
        const serializedContext: Record<string, unknown> = {
          [refKey]: refValue,
          "eve.auth": null,
          "eve.channel": { kind: "http", state: {} },
          "eve.continuationToken": "sandbox-initialization",
          "eve.sessionId": sessionId,
          "eve.stateLayout": 1,
        };
        const ctx = await deserializeContext(serializedContext);
        const checkpoint: HarnessSession = {
          compaction: {},
          continuationToken: "sandbox-initialization",
          history: [],
          sessionId,
        };
        await expect(
          withContextScope(ctx, checkpoint, async (session) => {
            await ctx.require(SandboxKey).get();
            return { result: undefined, session };
          }),
        ).rejects.toThrow("Initialization failed after opening the sandbox.");
        expect(checkpoint.sandboxState).toBeUndefined();
        expect(cleanups).toEqual([]);

        await endSessionSandboxStep({
          reason,
          serializedContext,
          sessionState: createDurableSessionState({ session: checkpoint }),
        });

        expect(cleanups).toEqual([checkpoint.sessionId]);
      } finally {
        release();
      }
    },
  );
});
