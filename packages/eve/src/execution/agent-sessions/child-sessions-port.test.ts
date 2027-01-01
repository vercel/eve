import { beforeEach, describe, expect, it, vi } from "vitest";

const writeRunNamespaceValue = vi.hoisted(() => vi.fn());
vi.mock("#hosts/workflow/run-storage.js", () => ({
  readFirstRunNamespaceValue: vi.fn(),
  readLatestRunNamespaceValue: vi.fn(),
  writeRunNamespaceValue,
}));

import { ContextContainer } from "#context/container.js";
import { createWorkflowChildSessionsHostPort } from "#execution/agent-sessions/child-sessions-port.js";
import { recordRemoteReplySecret } from "#hosts/workflow/runtime/child-binding.js";
import {
  childResultHookToken,
  latchUnclaimedWorkflowChildWakes,
  readWorkflowChildSessionsState,
  WORKFLOW_CHILD_SESSIONS_SLOT,
  type WorkflowChildSessionRecord,
} from "#execution/agent-sessions/child-wake.js";
import { ContinuationWakesKey } from "#execution/core/continuation-driver.js";
import type { SessionStore } from "#execution/core/step-session.js";
import type { RunAgentSessions } from "#execution/run-host.js";
import type { HarnessSession } from "#harness/types.js";
import { emptySessionView } from "#protocol/session-projection/fold.js";

function createTestStore(record: WorkflowChildSessionRecord): SessionStore {
  let session: HarnessSession = {
    compaction: {},
    continuationToken: "wrun_parent",
    history: [],
    sessionId: "wrun_parent",
    state: WORKFLOW_CHILD_SESSIONS_SLOT.write(undefined, { helper: record }),
  };
  return {
    apply: async () => undefined,
    position: () => ({ sequence: 1, sessionStarted: true, stepIndex: 0, turnId: "turn_1" }),
    publish: async () => {},
    session: () => session,
    setSession: (next) => {
      session = next;
    },
    view: () => ({ projection: { view: emptySessionView() }, turn: { batches: [] } }) as never,
  };
}

function idleRemoteRecord(
  overrides: Partial<WorkflowChildSessionRecord> = {},
): WorkflowChildSessionRecord {
  return {
    activeCallId: "call-1",
    activeReplyId: "child:helper:1",
    address: {
      callbackBaseUrl: "https://parent.example.com",
      kind: "remote",
      name: "helper",
      nodeId: "subagents/helper",
      resolverId: "subagents/helper",
      sessionId: "remote-child-1",
      url: "https://remote.example.com",
    },
    context: {
      agent: { kind: "bundle" },
      capabilities: { requestInput: false },
      parent: {
        callId: "call-1",
        replyTo: "eve:reply:v1:session:wrun_parent:init",
        sessionId: "wrun_parent",
      },
      trace: { originAudience: "parent", parentSpanId: "span-1", traceId: "trace-1" },
    } as never,
    isRemote: true,
    key: "wrun_parent:helper:call-1",
    remoteReplySeed: "durable-seed-0123456789abcdef",
    remoteReplyToken: "eve:reply:v1:session:wrun_parent:turn1-secret",
    resumable: true,
    seq: 1,
    state: "idle",
    target: "helper",
    ...overrides,
  };
}

describe("createWorkflowChildSessionsHostPort remote reply bindings", () => {
  beforeEach(() => {
    writeRunNamespaceValue.mockReset();
    writeRunNamespaceValue.mockResolvedValue(undefined);
  });

  it("reuses the exact same replyTo across Workflow send retries of an idle remote follow-up and rotates on later turns", async () => {
    const sent: {
      readonly callId?: string;
      readonly replyId?: string;
      readonly replyTo: string;
    }[] = [];
    const agentSessions: RunAgentSessions = {
      cancelTurn: vi.fn(),
      end: vi.fn(),
      open: vi.fn(),
      send: vi.fn(async (input) => {
        sent.push({ callId: input.callId, replyId: input.replyId, replyTo: input.replyTo });
        return { deliveryId: `del-${sent.length}`, sessionId: input.address.sessionId };
      }),
      stopLate: vi.fn(),
    };
    const hostPort = createWorkflowChildSessionsHostPort({
      agentSessions,
      ctx: new ContextContainer(),
      recordRemoteReplySecret,
    });

    const idle = idleRemoteRecord();
    const attempt1Store = createTestStore(idle);
    const attempt2Store = createTestStore(idle);

    await hostPort
      .createPort({ callId: "call-2", store: attempt1Store })
      .send("helper", "Follow up");
    await hostPort
      .createPort({ callId: "call-2", store: attempt2Store })
      .send("helper", "Follow up");

    expect(sent).toHaveLength(2);
    expect(sent[0]!.replyTo).toBe(sent[1]!.replyTo);
    expect(sent[0]!.replyTo).not.toBe(idle.remoteReplyToken);

    const turn3Store = createTestStore(idleRemoteRecord({ seq: 2 }));
    await hostPort.createPort({ callId: "call-3", store: turn3Store }).send("helper", "Next turn");
    expect(sent[2]!.replyTo).not.toBe(sent[0]!.replyTo);
  });

  it("propagates durable reply-secret write failures before dispatching the remote send", async () => {
    writeRunNamespaceValue.mockRejectedValue(new Error("stream unavailable"));
    const send = vi.fn();
    const hostPort = createWorkflowChildSessionsHostPort({
      agentSessions: {
        cancelTurn: vi.fn(),
        end: vi.fn(),
        open: vi.fn(),
        send,
        stopLate: vi.fn(),
      },
      ctx: new ContextContainer(),
      recordRemoteReplySecret,
    });

    await expect(
      hostPort
        .createPort({ callId: "call-2", store: createTestStore(idleRemoteRecord()) })
        .send("helper", "Follow up"),
    ).rejects.toThrow("stream unavailable");

    expect(send).not.toHaveBeenCalled();
  });
});

describe("Workflow child session status, ready, and onSettle='deliver' latching", () => {
  it("latches pending childResultHookToken wakes in status() and returns settled events from ready()", async () => {
    const workingRec: WorkflowChildSessionRecord = {
      activeCallId: "call-child-1",
      activeReplyId: "child:reviewer:1",
      address: {
        continuationToken: "tok-child",
        kind: "local",
        name: "agent",
        nodeId: "root",
        sessionId: "wrun_child_1",
      },
      key: "wrun_parent:reviewer:call-child-1",
      onSettle: "manual",
      resumable: true,
      seq: 1,
      state: "working",
      target: "agent",
    };
    const store = createTestStore(workingRec);
    store.setSession({
      ...store.session(),
      state: WORKFLOW_CHILD_SESSIONS_SLOT.write(undefined, { reviewer: workingRec }),
    });
    const runtimeCtx = new ContextContainer();
    runtimeCtx.setVirtualContext(ContinuationWakesKey, [
      {
        hookToken: childResultHookToken("call-child-1"),
        payload: {
          callId: "call-child-1",
          kind: "subagent-result",
          output: "Looks good!",
          replyId: "child:reviewer:1",
          subagentName: "agent",
          usage: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 42, outputTokens: 11 },
        },
      },
    ]);
    const runtime = { ctx: runtimeCtx } as never;
    const hostPort = createWorkflowChildSessionsHostPort({
      agentSessions: {
        cancelTurn: vi.fn(),
        end: vi.fn(),
        open: vi.fn(),
        send: vi.fn(),
        stopLate: vi.fn(),
      },
      ctx: new ContextContainer(),
    });
    const port = hostPort.createPort({ callId: "call-status", runtime, store });

    const statuses = await port.status("reviewer");
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toMatchObject({
      childSessionId: "wrun_child_1",
      name: "reviewer",
      output: "Looks good!",
      state: "idle",
      target: "agent",
      usage: { inputTokens: 42, outputTokens: 11 },
    });

    const readyEvents = await port.ready();
    expect(readyEvents).toHaveLength(1);
    expect(readyEvents[0]).toMatchObject({
      childSessionId: "wrun_child_1",
      kind: "settled",
      name: "reviewer",
      output: "Looks good!",
      target: "agent",
      usage: { inputTokens: 42, outputTokens: 11 },
    });
  });

  it("settles unclaimed onSettle='deliver' wakes into deterministic parent reports and preserves claimed wakes", () => {
    const deliverRec: WorkflowChildSessionRecord = {
      activeCallId: "call-deliver",
      activeReplyId: "child:workerA:1",
      address: {
        continuationToken: "tok-a",
        kind: "local",
        name: "agent",
        nodeId: "root",
        sessionId: "wrun_child_a",
      },
      key: "wrun_parent:workerA:call-deliver",
      onSettle: "deliver",
      resumable: true,
      seq: 1,
      state: "working",
      target: "agent",
    };
    const manualRec: WorkflowChildSessionRecord = {
      ...deliverRec,
      activeCallId: "call-manual",
      activeReplyId: "child:workerB:1",
      address: { ...deliverRec.address!, sessionId: "wrun_child_b" },
      key: "wrun_parent:workerB:call-manual",
      onSettle: "manual",
    };
    const session: HarnessSession = {
      compaction: {},
      continuationToken: "wrun_parent",
      history: [],
      sessionId: "wrun_parent",
      state: WORKFLOW_CHILD_SESSIONS_SLOT.write(undefined, {
        workerA: deliverRec,
        workerB: manualRec,
      }),
    };

    const wakes = [
      {
        hookToken: childResultHookToken("call-deliver"),
        payload: {
          callId: "call-deliver",
          kind: "subagent-result",
          output: "Worker A finished.",
          replyId: "child:workerA:1",
          subagentName: "agent",
          usage: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 30, outputTokens: 8 },
        },
      },
      {
        hookToken: childResultHookToken("call-manual"),
        payload: {
          callId: "call-manual",
          kind: "subagent-result",
          output: "Worker B finished.",
          replyId: "child:workerB:1",
          subagentName: "agent",
        },
      },
      {
        hookToken: "unrelated:hook",
        payload: { ok: true },
      },
    ];

    const latched = latchUnclaimedWorkflowChildWakes(session, wakes);
    expect(latched.changed).toBe(true);
    expect(latched.remainingWakes).toEqual([
      { hookToken: "unrelated:hook", payload: { ok: true } },
    ]);
    expect(latched.deliveredReports).toHaveLength(1);
    expect(latched.deliveredReports[0]).toMatchObject({
      callId: "call-deliver",
      childSessionId: "wrun_child_a",
      deliveryId: "child-settle:call-deliver:1",
      name: "workerA",
      settled: {
        kind: "settled",
        output: "Worker A finished.",
        state: "idle",
        usage: { inputTokens: 30, outputTokens: 8 },
      },
    });
    expect(latched.deliveredReports[0]!.text).toContain("<subagent_report");
    expect(latched.deliveredReports[0]!.text).toContain("Worker A finished.");

    const updated = readWorkflowChildSessionsState(latched.session.state);
    expect(updated.workerA?.state).toBe("idle");
    expect(updated.workerA?.output).toBe("Worker A finished.");
    expect(updated.workerA?.pendingResult).toBeUndefined();
    expect(updated.workerB?.pendingResult).toBeDefined();
  });
});
