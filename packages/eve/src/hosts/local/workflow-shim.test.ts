import { afterEach, describe, expect, it, vi } from "vitest";

import { defineSandbox } from "#definitions/authoring/sandbox.js";
import type { AgentSessionContext } from "#execution/agent-sessions/context.js";
import type { RunHook, RunHost } from "#execution/run-host.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { WORKFLOW_CANCELLATION_CLEANUP_MS } from "#execution/tools/workflow/cancellation-policy.js";
import type {
  WorkflowBodyCommand,
  WorkflowToolRunMessage,
} from "#execution/tools/workflow/messages.js";
import type { WorkflowToolRunInput } from "#execution/tools/workflow/types.js";
import { runWithInProcessWorkflowHost } from "#hosts/local/workflow-shim.js";
import { runWorkflowToolRun } from "#hosts/workflow/tools/run.js";
import { defineSandboxProvider } from "#sandbox/provider.js";
import type { RuntimeSandboxRegistry } from "#sandbox/registry.js";
import type { JsonValue } from "#shared/json.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import type { ToolContext } from "#tools/definition.js";
import type { WorkflowServeContext, WorkflowServeReceive } from "#tools/workflow-definition.js";

const bundle = vi.hoisted(() => ({
  beforeSandbox: undefined as (() => Promise<void>) | undefined,
  registry: undefined as RuntimeSandboxRegistry | undefined,
}));

vi.mock("#execution/session/runtime-artifacts-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#execution/session/runtime-artifacts-source.js")>()),
  resolveSessionAgentFromSource: async (input: { compiledArtifactsSource: unknown }) => ({
    id: "test-agent",
    nodeId: undefined,
    sandbox: async () => {
      await bundle.beforeSandbox?.();
      return {
        registry: bundle.registry,
        template: { compiledArtifactsSource: input.compiledArtifactsSource },
      };
    },
    source: input.compiledArtifactsSource,
  }),
}));

vi.mock("#sandbox/prepared-artifacts.js", () => ({
  loadSandboxPreparedArtifact: async () => null,
}));

type ServeEntry = (
  receive: WorkflowServeReceive<JsonValue>,
  ctx: Omit<ToolContext, "messages"> & WorkflowServeContext<JsonValue>,
) => Promise<JsonValue>;

function createSandboxRegistry(options: {
  readonly close?: () => Promise<void>;
  readonly start?: () => Promise<void>;
}): {
  readonly closedCount: () => number;
  readonly registry: RuntimeSandboxRegistry;
  readonly startedCount: () => number;
} {
  let started = 0;
  let closed = 0;
  const provider = defineSandboxProvider({
    name: "serve-close-test",
    environment: () => ({
      prepare: async () => null,
      async start(context) {
        started += 1;
        await options.start?.();
        const sandbox = mockSandbox();
        return {
          connection: {
            ...sandbox.connection,
            async close() {
              await options.close?.();
              closed += 1;
            },
          },
          state: { key: context.session.id },
        };
      },
      async onSessionEnd() {},
      async resume() {
        throw new Error("unexpected resume");
      },
    }),
  });
  const environment = provider.environment();
  const registry: RuntimeSandboxRegistry = {
    sandbox: {
      definition: {
        environment,
        kind: "independent",
        logicalPath: "sandbox.ts",
        revisionHash: "hash",
        selector: defineSandbox(() => environment.open()),
        sourceId: "sandbox",
        sourceKind: "module",
      },
      workspaceResourceRoot: { logicalPath: "", rootEntries: [] },
    },
  };
  return {
    closedCount: () => closed,
    registry,
    startedCount: () => started,
  };
}

function createHarness(serve: ServeEntry): {
  readonly deadline: PromiseWithResolvers<void>;
  readonly delivered: WorkflowToolRunMessage[];
  readonly disposedHooks: string[];
  readonly host: RunHost;
  readonly input: WorkflowToolRunInput;
  readonly sendCommand: (command: WorkflowBodyCommand) => void;
  readonly stepHooks: string[];
} {
  const commands: WorkflowBodyCommand[] = [];
  let wakeCommands = () => {};
  const deadline = Promise.withResolvers<void>();
  const delivered: WorkflowToolRunMessage[] = [];
  const stepHooks: string[] = [];
  const disposedHooks: string[] = [];
  const source = createBundledRuntimeCompiledArtifactsSource("/tmp/test-agent");
  const host: RunHost = {
    agentSessions: {
      cancelTurn: async () => {},
      end: async () => {},
      open: async () => {
        throw new Error("unexpected agent open");
      },
      send: async () => {
        throw new Error("unexpected agent send");
      },
      stopLate: async () => {},
    },
    createHook<T>(token = "hook"): RunHook<T> {
      if (token === "control") {
        return {
          [Symbol.asyncIterator]: () => ({
            async next() {
              while (true) {
                const command = commands.shift();
                if (command !== undefined) return { done: false, value: command as T };
                await new Promise<void>((resolve) => {
                  wakeCommands = resolve;
                });
              }
            },
          }),
          claim: async () => true,
          dispose: async () => {
            disposedHooks.push(token);
          },
          token,
        };
      }
      stepHooks.push(token);
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => new Promise<IteratorResult<T>>(() => {}),
        }),
        claim: async () => true,
        dispose: async () => {
          disposedHooks.push(token);
        },
        token,
      };
    },
    createRemoteReplyHook: async () => {
      throw new Error("unexpected remote reply hook");
    },
    resolveWorkflow: () => serve,
    resumeHook: async (_token, payload) => {
      delivered.push(payload as WorkflowToolRunMessage);
    },
    runId: () => "wrun_serve_close_test",
    sleep: async (ms) => {
      expect(ms).toBe(WORKFLOW_CANCELLATION_CLEANUP_MS);
      await deadline.promise;
    },
  };
  const agentContext: AgentSessionContext = {
    agents: {},
    bundle: { nodeId: undefined, source },
    capabilities: {},
    dynamicSelections: {},
    parent: {
      callId: "call-1",
      rootSessionId: "session-1",
      sessionId: "session-1",
      turn: { id: "turn-1", sequence: 1 },
    },
    remoteAgents: [],
    sandbox: { sessionId: "session-1" },
    trace: { originAudience: "unknown" },
  };
  const input: WorkflowToolRunInput = {
    agentContext,
    callId: "call-1",
    entry: { entryPoint: "serve", taskId: "task-1" },
    hookToken: "control",
    input: {},
    owner: { inbox: "session-inbox" },
    session: {
      auth: { current: null, initiator: null },
      id: "session-1",
      turn: { id: "turn-1", sequence: 1 },
    },
    stepIndex: 0,
    toolName: "with_serve",
    workflowId: "workflow//test//with_serve",
  };
  return {
    deadline,
    delivered,
    disposedHooks,
    host,
    input,
    sendCommand(command) {
      commands.push(command);
      wakeCommands();
    },
    stepHooks,
  };
}

describe("in-process serve step sandbox lease cleanup", () => {
  afterEach(() => {
    bundle.beforeSandbox = undefined;
    bundle.registry = undefined;
  });

  it("releases an acquired sandbox connection and callback hook when forcing close after cancellation deadline", async () => {
    const sandbox = createSandboxRegistry({});
    bundle.registry = sandbox.registry;
    let acquired = false;
    const harness = createHarness(async (receive, ctx) => {
      await receive();
      await ctx.getSandbox();
      acquired = true;
      return await new Promise<JsonValue>(() => {});
    });

    const run = runWithInProcessWorkflowHost(harness.host, () =>
      runWorkflowToolRun(harness.input, harness.host),
    );
    await vi.waitFor(() => expect(acquired).toBe(true));
    expect(sandbox.startedCount()).toBe(1);
    expect(sandbox.closedCount()).toBe(0);
    expect(harness.stepHooks).toHaveLength(1);

    harness.sendCommand({ kind: "cancel", reason: "Cancelled by user." });
    await vi.waitFor(() => expect(harness.delivered.some((m) => m.kind === "started")).toBe(true));
    harness.deadline.resolve();
    await run;

    expect(sandbox.closedCount()).toBe(1);
    expect(harness.disposedHooks).toContain(harness.stepHooks[0]);
    expect(harness.delivered.at(-1)).toMatchObject({
      kind: "outcome",
      result: { status: "cancelled" },
    });
  });

  it("does not block forced close while sandbox provisioning ignores cancellation, and still cleans up if provisioning later resolves", async () => {
    const provisioning = Promise.withResolvers<void>();
    const sandbox = createSandboxRegistry({
      start: () => provisioning.promise,
    });
    bundle.registry = sandbox.registry;
    const harness = createHarness(async (receive, ctx) => {
      await receive();
      await ctx.getSandbox();
      return null;
    });

    const run = runWithInProcessWorkflowHost(harness.host, () =>
      runWorkflowToolRun(harness.input, harness.host),
    );
    await vi.waitFor(() => expect(sandbox.startedCount()).toBe(1));
    expect(harness.stepHooks).toHaveLength(1);

    harness.sendCommand({ kind: "cancel", reason: "Cancelled by user." });
    harness.deadline.resolve();
    await run;

    expect(harness.delivered.at(-1)).toMatchObject({
      kind: "outcome",
      result: { status: "cancelled" },
    });
    expect(sandbox.closedCount()).toBe(0);

    provisioning.resolve();
    await vi.waitFor(() => expect(sandbox.closedCount()).toBe(1));
    expect(harness.disposedHooks).toContain(harness.stepHooks[0]);
  });

  it("bounds forced close when closing an already-acquired sandbox connection hangs", async () => {
    const closing = Promise.withResolvers<void>();
    const sandbox = createSandboxRegistry({
      close: () => closing.promise,
    });
    bundle.registry = sandbox.registry;
    let acquired = false;
    const harness = createHarness(async (receive, ctx) => {
      await receive();
      await ctx.getSandbox();
      acquired = true;
      return await new Promise<JsonValue>(() => {});
    });

    const run = runWithInProcessWorkflowHost(harness.host, () =>
      runWorkflowToolRun(harness.input, harness.host),
    );
    await vi.waitFor(() => expect(acquired).toBe(true));

    harness.sendCommand({ kind: "cancel", reason: "Cancelled by user." });
    harness.deadline.resolve();
    await run;

    expect(harness.delivered.at(-1)).toMatchObject({
      kind: "outcome",
      result: { status: "cancelled" },
    });

    closing.resolve();
    await vi.waitFor(() => expect(sandbox.closedCount()).toBe(1));
    expect(harness.disposedHooks).toContain(harness.stepHooks[0]);
  });

  it("does not open the sandbox or leak its callback hook if agent sandbox lookup resolves after forced close", async () => {
    const lookup = Promise.withResolvers<void>();
    const sandbox = createSandboxRegistry({});
    bundle.registry = sandbox.registry;
    bundle.beforeSandbox = () => lookup.promise;
    const harness = createHarness(async (receive, ctx) => {
      await receive();
      await ctx.getSandbox();
      return null;
    });

    const run = runWithInProcessWorkflowHost(harness.host, () =>
      runWorkflowToolRun(harness.input, harness.host),
    );
    await vi.waitFor(() => expect(harness.stepHooks).toHaveLength(1));

    harness.sendCommand({ kind: "cancel", reason: "Cancelled by user." });
    harness.deadline.resolve();
    await run;

    expect(harness.delivered.at(-1)).toMatchObject({
      kind: "outcome",
      result: { status: "cancelled" },
    });

    lookup.resolve();
    await vi.waitFor(() => expect(harness.disposedHooks).toContain(harness.stepHooks[0]));
    expect(sandbox.startedCount()).toBe(0);
  });
});
