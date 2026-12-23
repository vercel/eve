import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAgentToolModels } from "#tools/agent-models.js";

import { NonRetryableError } from "#shared/run-errors.js";
import { HookNotFoundError } from "@workflow/errors";
import type { AgentSessionContext } from "#execution/agent-sessions/context.js";
import { agent } from "#public/tools/agent.js";
import { agentSessionsOver } from "#execution/agent-sessions/sessions-over.js";
import {
  openAgentSessionStep,
  sendAgentSessionMessageStep,
  stopLateAgentSessionStep,
} from "#hosts/workflow/agent-sessions/steps.js";

const mocks = vi.hoisted(() => ({
  bundle: { compiledArtifactsSource: { kind: "bundled" }, graph: {} } as Record<string, unknown>,
  createSession: vi.fn(),
  dispatch: vi.fn(),
  resolveSessionInbox: vi.fn(),
  resumeSessionStartHook: vi.fn(),
  resumeHook: vi.fn(),
  startWorkflow: vi.fn(),
  logError: vi.fn(),
  runtimeConfig: undefined as unknown,
  targetKind: "local" as "local" | "remote",
}));

vi.mock("@workflow/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@workflow/core")>()),
  getStepMetadata: () => ({ stepId: "step_0" }),
  getWorkflowMetadata: () => ({ url: "https://parent.example", workflowRunId: "run_0" }),
}));
vi.mock("#hosts/workflow/runtime/workflow-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#hosts/workflow/runtime/workflow-runtime.js")>()),
  createWorkflowRuntime: (config: unknown) => {
    mocks.runtimeConfig = config;
    return { createSession: mocks.createSession };
  },
  dispatchWorkflowSessionCommand: mocks.dispatch,
  startWorkflowOnCurrentDeployment: mocks.startWorkflow,
}));
vi.mock("#hosts/workflow/runtime/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#hosts/workflow/runtime/runtime.js")>()),
  resumeHook: mocks.resumeHook,
}));
vi.mock("#context/logging.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#context/logging.js")>()),
  logError: mocks.logError,
}));
vi.mock("#hosts/workflow/session-inbox/resume.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#hosts/workflow/session-inbox/resume.js")>()),
  resolveSessionInbox: mocks.resolveSessionInbox,
  resumeSessionStartHook: mocks.resumeSessionStartHook,
}));
vi.mock("#execution/session/runtime-artifacts-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#execution/session/runtime-artifacts-source.js")>()),
  resolveSessionAgentFromSource: async () => {
    const { agentConfigRoster } = await import("#execution/agent-sessions/roster.js");
    const b = mocks.bundle as {
      readonly compiledArtifactsSource?: unknown;
      readonly graph?: unknown;
      readonly modelMetadata?: () => Promise<unknown>;
      readonly nodeId?: string;
      readonly resolvedAgent?: { readonly tools?: readonly unknown[] };
      readonly subagentRegistry?: unknown;
    };
    return {
      roster: (dynamicSelections: unknown) =>
        agentConfigRoster(
          {
            graph: b.graph as never,
            modelMetadata: b.modelMetadata as never,
            nodeId: b.nodeId,
            resolveChildRuntime: (target, overrides) => ({
              agentSessionRuntimeOverrides: overrides,
              compiledArtifactsSource: b.compiledArtifactsSource as never,
              dynamicSubagentAgentConfig: target.dynamicSubagentAgentConfig,
              nodeId: target.action.nodeId,
            }),
            subagentRegistry: (b.subagentRegistry ?? {
              dynamicNodeIds: new Set(),
              dynamicResolvers: [],
              preparedTools: [],
              subagentsByName: new Map(),
              subagentsByNodeId: new Map(),
            }) as never,
            tools: b.resolvedAgent?.tools as never,
          },
          dynamicSelections as never,
        ),
    };
  },
}));
vi.mock("#execution/agent-sessions/target.js", () => {
  const action = { callId: "call-1", name: "reviewer", nodeId: "reviewer" };
  return {
    resolveAgentAction: () => action,
    resolveAgentStartTarget: () =>
      mocks.targetKind === "remote"
        ? { action, kind: "remote" }
        : { action, kind: "local", source: { type: "declared" } },
  };
});
vi.mock("#subagents/tool.js", () => ({
  buildSubagentRunInput: (input: { readonly continuationKey: string }) => ({
    childContinuationToken: `subagent:${input.continuationKey}`,
    runInput: {},
  }),
}));

const context = {
  bundle: { source: {} },
  dynamicSelections: {},
  parent: { callId: "call-1", rootSessionId: "parent-1", sessionId: "parent-1" },
  sandbox: {},
  trace: {},
} as AgentSessionContext;

const session = {
  address: {
    continuationToken: "child-continuation",
    kind: "local",
    name: "reviewer",
    nodeId: "reviewer",
    sessionId: "child-1",
  },
  context,
  key: "run-1:0",
} as const;

const message = {
  ...session,
  auth: { current: null, initiator: null },
  message: "Bob asks for a second look at the plan.",
  replyTo: "reply-1",
} as const;

beforeEach(() => {
  vi.resetAllMocks();
  mocks.bundle = { compiledArtifactsSource: { kind: "bundled" }, graph: {} };
  mocks.runtimeConfig = undefined;
  mocks.targetKind = "local";
});

describe("openAgentSessionStep", () => {
  const open = () => openAgentSessionStep({ ...message, name: "reviewer" });

  it("returns the session it started without waiting for the session to boot", async () => {
    mocks.createSession.mockResolvedValue({ sessionId: "child-1" });

    await expect(open()).resolves.toEqual({
      address: {
        continuationToken: expect.stringMatching(/^subagent:run-1:0:[A-Za-z0-9_-]{16}$/),
        kind: "local",
        name: "reviewer",
        nodeId: "reviewer",
        sessionId: "child-1",
      },
      deliveryId: expect.stringMatching(/^agent-session:run-1:0:[A-Za-z0-9_-]{16}:initial$/),
    });
  });

  it("saves a served agent's child address under the scoped token its session registers", async () => {
    mocks.createSession.mockResolvedValue({ sessionId: "child-1" });
    mocks.bundle = { compiledArtifactsSource: { agentId: "alpha", kind: "bundled" }, graph: {} };

    const { address } = await open();

    expect(address).toMatchObject({
      continuationToken: expect.stringMatching(/^subagent@alpha:run-1:0:[A-Za-z0-9_-]{16}$/),
    });
  });

  it("repeats the same key on retries and diverges when message or replyTo changes", async () => {
    mocks.createSession.mockResolvedValue({ sessionId: "child-1" });

    const first = await open();
    const retry = await open();
    const differentMessage = await openAgentSessionStep({
      ...message,
      message: "Alice asks for a fresh review.",
      name: "reviewer",
    });
    const differentReplyTo = await openAgentSessionStep({
      ...message,
      name: "reviewer",
      replyTo: "reply-2",
    });

    expect(retry).toEqual(first);
    expect(differentMessage.deliveryId).not.toBe(first.deliveryId);
    expect(differentReplyTo.deliveryId).not.toBe(first.deliveryId);
    expect(first.address.kind).toBe("local");
    expect(differentMessage.address.kind).toBe("local");
    expect(differentReplyTo.address.kind).toBe("local");
    if (
      first.address.kind === "local" &&
      differentMessage.address.kind === "local" &&
      differentReplyTo.address.kind === "local"
    ) {
      expect(differentMessage.address.continuationToken).not.toBe(first.address.continuationToken);
      expect(differentReplyTo.address.continuationToken).not.toBe(first.address.continuationToken);
    }
  });

  it("binds a model override to the local child runtime", async () => {
    mocks.createSession.mockResolvedValue({ sessionId: "child-1" });

    await openAgentSessionStep({
      ...message,
      model: {
        model: "anthropic/claude-opus-5.5",
        modelContextWindowTokens: 200_000,
        reasoning: "high",
      },
      name: "reviewer",
    });

    expect(mocks.runtimeConfig).toMatchObject({
      agentSessionRuntimeOverrides: {
        model: {
          contextWindowTokens: 200_000,
          id: "anthropic/claude-opus-5.5",
          reasoning: "high",
        },
      },
    });
  });

  it("rejects a model override for a remote target without retrying", async () => {
    mocks.targetKind = "remote";

    await expect(
      openAgentSessionStep({
        ...message,
        model: "anthropic/claude-opus-5.5",
        name: "reviewer",
      }),
    ).rejects.toBeInstanceOf(NonRetryableError);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it("opens no remote agent under a reply token that names a local agent's reply hook", async () => {
    mocks.targetKind = "remote";

    const opening = open();
    await expect(opening).rejects.toBeInstanceOf(NonRetryableError);
    await expect(opening).rejects.toThrow("can't take a remote agent's reply");
  });

  it("rejects an invalid model selection without retrying", async () => {
    await expect(
      openAgentSessionStep({
        ...message,
        model: "",
        name: "reviewer",
      }),
    ).rejects.toBeInstanceOf(NonRetryableError);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it("binds a standalone reasoning override to a local child runtime", async () => {
    mocks.createSession.mockResolvedValue({ sessionId: "child-1" });

    await openAgentSessionStep({
      ...message,
      name: "reviewer",
      reasoning: "high",
    });

    expect(mocks.runtimeConfig).toMatchObject({
      agentSessionRuntimeOverrides: { reasoning: "high" },
    });
    expect(mocks.runtimeConfig).not.toHaveProperty("agentSessionRuntimeOverrides.model");
  });

  it("rejects a reasoning override for a remote target and conflicting or invalid reasoning without retrying", async () => {
    mocks.targetKind = "remote";
    await expect(
      openAgentSessionStep({ ...message, name: "reviewer", reasoning: "high" }),
    ).rejects.toBeInstanceOf(NonRetryableError);

    mocks.targetKind = "local";
    await expect(
      openAgentSessionStep({
        ...message,
        model: {
          model: "anthropic/claude-opus-5.5",
          modelContextWindowTokens: 200_000,
          reasoning: "low",
        },
        name: "reviewer",
        reasoning: "high",
      }),
    ).rejects.toThrow("conflicting reasoning values");

    await expect(
      openAgentSessionStep({
        ...message,
        name: "reviewer",
        reasoning: "max" as never,
      }),
    ).rejects.toBeInstanceOf(NonRetryableError);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });
});

describe("openAgentSessionStep with an agent({ models }) option", () => {
  const haiku = {
    doGenerate: async () => ({}),
    doStream: async () => ({}),
    modelId: "claude-haiku-5",
    provider: "anthropic.messages",
    specificationVersion: "v3",
  } as const;
  const tool = agent({
    models: {
      haiku: {
        description: "Cheap lookups",
        model: haiku,
        modelContextWindowTokens: 200_000,
        reasoning: "low",
      },
      luna: {
        description: "Routine tasks",
        model: "openai/gpt-6-luna",
        modelContextWindowTokens: 400_000,
      },
    },
  });
  const toolSource = {
    logicalPath: "tools/agent.ts",
    sourceId: "tools-agent",
    sourceKind: "module",
  };

  beforeEach(() => {
    mocks.bundle = {
      compiledArtifactsSource: { kind: "bundled" },
      graph: {},
      modelMetadata: async () => ({ fetchedAt: null, models: [] }),
      resolvedAgent: {
        tools: [
          {
            ...toolSource,
            agentToolModels: readAgentToolModels(tool),
            behavior: { handling: { kind: "workflow-tool" } },
            name: "agent",
          },
          {
            behavior: { handling: { kind: "workflow-tool" } },
            logicalPath: "tools/invoke-reviewer.ts",
            name: "invoke-reviewer",
            sourceId: "tools-reviewer",
            sourceKind: "module",
          },
        ],
      },
    };
    mocks.createSession.mockResolvedValue({ sessionId: "child-1" });
  });

  const open = (key: string) =>
    openAgentSessionStep({ ...message, model: key, name: "agent", toolName: "agent" });

  it("binds a Gateway option inline", async () => {
    await open("luna");

    expect(mocks.runtimeConfig).toMatchObject({
      agentSessionRuntimeOverrides: {
        model: { contextWindowTokens: 400_000, id: "openai/gpt-6-luna" },
      },
    });
    expect(mocks.runtimeConfig).not.toHaveProperty("agentSessionRuntimeOverrides.model.source");
  });

  it("binds a live model option as a reference to the tool and key", async () => {
    await open("haiku");

    expect(mocks.runtimeConfig).toEqual(
      expect.objectContaining({
        agentSessionRuntimeOverrides: {
          model: expect.objectContaining({
            contextWindowTokens: 200_000,
            reasoning: "low",
            source: toolSource,
            sourceModelOption: "haiku",
          }),
        },
      }),
    );
    expect(JSON.parse(JSON.stringify(mocks.runtimeConfig))).toMatchObject({
      agentSessionRuntimeOverrides: { model: { sourceModelOption: "haiku" } },
    });
  });

  it("rejects a model the tool doesn't list, even a Gateway ID, without retrying", async () => {
    await expect(open("openai/gpt-6-sol")).rejects.toBeInstanceOf(NonRetryableError);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it("resolves a model from any other workflow tool's run as a model selection", async () => {
    await openAgentSessionStep({
      ...message,
      model: { model: "openai/gpt-6-sol", modelContextWindowTokens: 400_000 },
      name: "agent",
      toolName: "invoke-reviewer",
    });

    expect(mocks.runtimeConfig).toMatchObject({
      agentSessionRuntimeOverrides: { model: { id: "openai/gpt-6-sol" } },
    });
  });
});

describe('openAgentSessionStep with open-ended agent({ models: "*" | fn })', () => {
  const gatewayCatalogPayload = {
    data: [
      {
        context_window: 1_000_000,
        id: "anthropic/claude-opus-5.5",
        name: "Claude Opus 5.5",
        owned_by: "anthropic",
        reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh"] }],
        released: 500,
        tags: ["tool-use"],
        type: "language",
      },
      {
        context_window: 200_000,
        id: "anthropic/claude-opus-4.8",
        name: "Claude Opus 4.8",
        owned_by: "anthropic",
        reasoning_options: [{ type: "effort", values: ["low", "high"] }],
        released: 300,
        tags: ["tool-use"],
        type: "language",
      },
    ],
  };
  const wildcardTool = agent({ models: "*" });
  const resolverTool = agent({ models: (selection) => selection.model });
  const toolSource = {
    logicalPath: "tools/agent.ts",
    sourceId: "tools-agent",
    sourceKind: "module",
  };

  function setupTool(tool: ReturnType<typeof agent>): void {
    mocks.bundle = {
      compiledArtifactsSource: { kind: "bundled" },
      graph: {},
      modelMetadata: async () => ({ fetchedAt: null, models: [] }),
      resolvedAgent: {
        tools: [
          {
            ...toolSource,
            agentToolModels: readAgentToolModels(tool),
            behavior: { handling: { kind: "workflow-tool" } },
            name: "agent",
          },
        ],
      },
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(16 * 60 * 1000);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(gatewayCatalogPayload), { status: 200 })),
    );
    mocks.createSession.mockResolvedValue({ sessionId: "child-1" });
    setupTool(wildcardTool);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("resolves model queries via AI Gateway and defaults omitted reasoning to provider-default", async () => {
    await openAgentSessionStep({
      ...message,
      model: "opus 5.5",
      name: "agent",
      reasoning: "high",
      toolName: "agent",
    });
    expect(mocks.runtimeConfig).toMatchObject({
      agentSessionRuntimeOverrides: {
        model: {
          contextWindowTokens: 1_000_000,
          id: "anthropic/claude-opus-5.5",
          reasoning: "high",
        },
      },
    });

    await openAgentSessionStep({
      ...message,
      model: "opus 5.5",
      name: "agent",
      toolName: "agent",
    });
    expect(mocks.runtimeConfig).toMatchObject({
      agentSessionRuntimeOverrides: {
        model: {
          contextWindowTokens: 1_000_000,
          id: "anthropic/claude-opus-5.5",
          reasoning: "provider-default",
        },
      },
    });
  });

  it("fails before creating a child session with candidate suggestions on ambiguous queries or unsupported reasoning", async () => {
    const attempt = openAgentSessionStep({
      ...message,
      model: "opus",
      name: "agent",
      toolName: "agent",
    });

    await expect(attempt).rejects.toBeInstanceOf(NonRetryableError);
    await expect(attempt).rejects.toThrow("anthropic/claude-opus-5.5 (Claude Opus 5.5)");
    expect(mocks.createSession).not.toHaveBeenCalled();

    const badReasoning = openAgentSessionStep({
      ...message,
      model: "opus 4.8",
      name: "agent",
      reasoning: "xhigh",
      toolName: "agent",
    });
    await expect(badReasoning).rejects.toBeInstanceOf(NonRetryableError);
    await expect(badReasoning).rejects.toThrow("Supported reasoning levels: low, high");
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it("forwards a standalone reasoning override when model is omitted", async () => {
    await openAgentSessionStep({
      ...message,
      name: "agent",
      reasoning: "low",
      toolName: "agent",
    });

    expect(mocks.runtimeConfig).toMatchObject({
      agentSessionRuntimeOverrides: { reasoning: "low" },
    });
    expect(mocks.runtimeConfig).not.toHaveProperty("agentSessionRuntimeOverrides.model");
  });

  it("binds a serializable sourceModelResolver reference for callback resolvers", async () => {
    setupTool(resolverTool);

    await openAgentSessionStep({
      ...message,
      model: "opus 5.5",
      name: "agent",
      reasoning: "medium",
      toolName: "agent",
    });

    expect(mocks.runtimeConfig).toEqual(
      expect.objectContaining({
        agentSessionRuntimeOverrides: {
          model: {
            contextWindowTokens: 1_000_000,
            id: "anthropic/claude-opus-5.5",
            reasoning: "medium",
            source: toolSource,
            sourceModelResolver: true,
          },
        },
      }),
    );
    expect(JSON.parse(JSON.stringify(mocks.runtimeConfig))).toMatchObject({
      agentSessionRuntimeOverrides: {
        model: { id: "anthropic/claude-opus-5.5", sourceModelResolver: true },
      },
    });
  });
});

describe("commands to a session that opened without waiting", () => {
  it("delivers to the session a duplicate start claimed when the recorded run lost it", async () => {
    mocks.dispatch.mockResolvedValueOnce({ status: "session_not_active" }).mockResolvedValueOnce({
      sessionId: "child-2",
      status: "accepted",
    });
    mocks.resolveSessionInbox.mockResolvedValue({ sessionId: "child-2" });

    await sendAgentSessionMessageStep(message);

    expect(mocks.resolveSessionInbox).toHaveBeenCalledWith("child-continuation");
    expect(mocks.dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: "child-2" }),
    );
  });

  it("logs an unavailable late child without scheduling another workflow", async () => {
    const unavailable = new HookNotFoundError("child-inbox");
    mocks.resumeHook.mockRejectedValue(unavailable);

    await expect(stopLateAgentSessionStep(session)).resolves.toBeUndefined();

    expect(mocks.resumeHook).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ kind: "reset" }),
    );
    expect(mocks.startWorkflow).not.toHaveBeenCalled();
    expect(mocks.logError).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("late child"),
      unavailable,
      { sessionId: "child-1" },
    );
  });

  it("fails a message to a session that ended with a NonRetryableError", async () => {
    mocks.dispatch.mockResolvedValue({ status: "session_not_active" });
    mocks.resolveSessionInbox.mockRejectedValue(new HookNotFoundError("child-continuation"));

    const error = await sendAgentSessionMessageStep(message).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(NonRetryableError);
    expect((error as Error).message).toBe(
      'Agent "reviewer" can no longer receive messages; its session ended.',
    );
    expect(mocks.dispatch).toHaveBeenCalledOnce();
  });
});

describe("agentSessionsOver", () => {
  it("refuses a remote agent on a host that can't reach one, saying why", async () => {
    mocks.targetKind = "remote";
    const local = { command: vi.fn(), commandLate: vi.fn(), start: vi.fn() };
    const sessions = agentSessionsOver({
      deliveryId: (kind, sessionId) => `in-process:${sessionId}:${kind}`,
      local,
      remote: undefined,
    });
    await expect(sessions.open({ ...message, name: "crm" })).rejects.toThrow(
      'Agent "reviewer" is remote, and this host can\'t reach remote agents yet.',
    );
    expect(local.start).not.toHaveBeenCalled();
  });

  it("reads local turn status via local.getTurnState and forwards turnId on cancelTurn", async () => {
    const getTurnState = vi.fn().mockResolvedValue({
      status: "running",
      turnId: "turn_child",
      waitingOn: ["approval"],
      workingTasks: [],
    });
    const local = {
      command: vi.fn().mockResolvedValue({ status: "accepted" }),
      commandLate: vi.fn(),
      getTurnState,
      start: vi.fn(),
    };
    const sessions = agentSessionsOver({
      deliveryId: (kind, sessionId) => `in-process:${sessionId}:${kind}`,
      local,
      remote: undefined,
    });
    const opened = {
      address: {
        continuationToken: "child-cont",
        kind: "local" as const,
        name: "reviewer",
        nodeId: "reviewer",
        sessionId: "child-1",
      },
      context: message.context,
      key: "run:0:reviewer",
    };

    await expect(sessions.status!(opened)).resolves.toEqual({
      status: "running",
      turnId: "turn_child",
      waitingOn: ["approval"],
      workingTasks: [],
    });
    expect(getTurnState).toHaveBeenCalledWith("child-1");

    await sessions.cancelTurn({ ...opened, turnId: "turn_child" });
    expect(local.command).toHaveBeenCalledWith(
      expect.objectContaining({ address: opened.address }),
      {
        deliveryId: "in-process:child-1:cancel",
        kind: "cancel",
        turnId: "turn_child",
      },
    );
  });
});
