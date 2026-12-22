import { beforeEach, describe, expect, it, vi } from "vitest";

import { ContextContainer } from "#context/container.js";
import { AuthKey, InitiatorAuthKey, SteeredByKey } from "#context/keys.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import { createSessionWorkflowRunsPort } from "#execution/tools/workflow/runs-port.js";

vi.mock("#execution/hosts.js", () => ({
  resumeRoutedHook: vi.fn(async () => {}),
}));

vi.mock("#execution/agent-sessions/context.js", () => ({
  captureAgentSessionContextFromContainer: vi.fn(() => ({ agents: {} })),
}));

describe("createSessionWorkflowRunsPort.send", () => {
  beforeEach(() => {
    vi.mocked(resumeRoutedHook).mockClear();
  });

  it("delivers the saved per-call auth and agentContext verbatim instead of reading live ctx", async () => {
    const alice = {
      attributes: {},
      authenticator: "slack",
      principalId: "alice",
      principalType: "user" as const,
    };
    const bob = {
      attributes: {},
      authenticator: "slack",
      principalId: "bob",
      principalType: "user" as const,
    };
    const ctx = new ContextContainer();
    ctx.set(AuthKey, alice);
    ctx.set(InitiatorAuthKey, alice);
    ctx.delete(SteeredByKey);

    const port = createSessionWorkflowRunsPort({
      ctx,
      session: () => ({
        compaction: {},
        continuationToken: "http:s1",
        history: [],
        sessionId: "s1",
      }),
      startRun: vi.fn(),
    });

    const savedAuth = { current: bob, initiator: alice, steeredBy: [bob] };
    const savedAgentContext = { agents: {}, dynamicSelections: {}, parent: { callId: "c-bob" } };
    const delivered = await port.send(
      { hookToken: "eve:task:s1:worker-1", runId: "wrun_1" },
      {
        agentContext: savedAgentContext,
        auth: savedAuth,
        callId: "c-bob",
        input: { job: "beta" },
        kind: "call",
        sequence: 1,
        stepIndex: 2,
        turnId: "turn_1",
      },
    );

    expect(delivered).toBe(true);
    expect(vi.mocked(resumeRoutedHook)).toHaveBeenCalledWith("eve:task:s1:worker-1", {
      call: {
        agentContext: savedAgentContext,
        auth: savedAuth,
        callId: "c-bob",
        input: { job: "beta" },
        sequence: 1,
        stepIndex: 2,
        turnId: "turn_1",
      },
      kind: "call",
    });
  });

  it("fails closed when a call command is missing saved auth or agentContext", async () => {
    const ctx = new ContextContainer();
    const port = createSessionWorkflowRunsPort({
      ctx,
      session: () => ({
        compaction: {},
        continuationToken: "http:s1",
        history: [],
        sessionId: "s1",
      }),
      startRun: vi.fn(),
    });
    const address = { hookToken: "eve:task:s1:worker-1", runId: "wrun_1" };

    await expect(
      port.send(address, {
        agentContext: { agents: {} },
        callId: "c-1",
        input: {},
        kind: "call",
      }),
    ).rejects.toThrow("missing its captured authorization snapshot");

    await expect(
      port.send(address, {
        auth: { current: null, initiator: null },
        callId: "c-1",
        input: {},
        kind: "call",
      }),
    ).rejects.toThrow("missing its captured agent session context");
    expect(vi.mocked(resumeRoutedHook)).not.toHaveBeenCalled();
  });
});

describe("createSessionWorkflowRunsPort.start", () => {
  it("uses request.auth verbatim instead of reading live ctx auth", async () => {
    const alice = {
      attributes: {},
      authenticator: "slack",
      principalId: "alice",
      principalType: "user" as const,
    };
    const bob = {
      attributes: {},
      authenticator: "slack",
      principalId: "bob",
      principalType: "user" as const,
    };
    const ctx = new ContextContainer();
    ctx.set(AuthKey, alice);
    ctx.set(InitiatorAuthKey, alice);
    ctx.delete(SteeredByKey);

    const startRun = vi.fn(async () => ({ hookToken: "eve:task:s1:job-1", runId: "wrun_1" }));
    const port = createSessionWorkflowRunsPort({
      ctx,
      session: () => ({
        compaction: {},
        continuationToken: "http:s1",
        history: [],
        sessionId: "s1",
      }),
      startRun,
    });

    const savedAuth = { current: bob, initiator: alice, steeredBy: [bob] };
    await port.start({
      auth: savedAuth,
      callId: "c-bob-task",
      entry: { entryPoint: "task", taskId: "job-1" },
      hookToken: "eve:task:s1:job-1",
      input: { job: "alpha" },
      sequence: 1,
      stepIndex: 2,
      toolName: "worker",
      turnId: "turn_1",
      workflowId: "wf//worker",
    });

    expect(startRun).toHaveBeenCalledWith(
      expect.objectContaining({
        session: expect.objectContaining({ auth: savedAuth }),
      }),
    );
  });

  it("fails closed when a start request is missing a valid captured auth snapshot", async () => {
    const ctx = new ContextContainer();
    const startRun = vi.fn(async () => ({ hookToken: "eve:task:s1:job-1", runId: "wrun_1" }));
    const port = createSessionWorkflowRunsPort({
      ctx,
      session: () => ({
        compaction: {},
        continuationToken: "http:s1",
        history: [],
        sessionId: "s1",
      }),
      startRun,
    });

    await expect(
      port.start({
        auth: undefined as never,
        callId: "c-missing",
        entry: { entryPoint: "task", taskId: "job-1" },
        hookToken: "eve:task:s1:job-1",
        input: {},
        sequence: 0,
        stepIndex: 0,
        toolName: "worker",
        turnId: "turn_0",
        workflowId: "wf//worker",
      }),
    ).rejects.toThrow("missing its captured authorization snapshot");
    expect(startRun).not.toHaveBeenCalled();
  });
});
