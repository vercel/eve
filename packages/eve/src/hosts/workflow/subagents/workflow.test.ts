import { workflowRunHost } from "#hosts/workflow/tools/workflow-run-host.js";
import { describe, expect, it, vi } from "vitest";

import type { RuntimeActionResultHookPayload } from "#channel/types.js";
import type { SessionAuth } from "#context/session-context.js";
import type { AgentSessionContext } from "#execution/agent-sessions/context.js";
import type { WorkflowBodyInput } from "#hosts/workflow/tools/body.js";
import type { WorkflowToolRunMessage } from "#execution/tools/workflow/messages.js";
import { startServeBody } from "#hosts/workflow/tools/serve.js";
import {
  AgentSessionEndedError,
  type AgentMessageResult,
  type AgentSession,
  type WorkflowServeCall,
  type WorkflowServeContext,
} from "#public/tools/index.js";
import {
  agentModelsServeWorkflow,
  serveAgentTool,
  type AgentModelsToolInput,
} from "#hosts/workflow/subagents/workflow.js";
import type { MessageContent } from "#shared/message-content.js";
import { NonRetryableError } from "#shared/run-errors.js";
import type { AgentTurnResult } from "#shared/agent-turn-outcome.js";
import type { TokenUsage } from "#shared/token-usage.js";

const agent = vi.hoisted(() => ({
  delivered: [] as WorkflowToolRunMessage[],
  endedSessions: vi.fn(async () => {}),
  models: [] as unknown[],
  read: [] as string[],
  reasonings: [] as unknown[],
  replyIds: [] as Array<string | undefined>,
  sendFailure: undefined as Error | undefined,
  turns: [] as Array<(payload: RuntimeActionResultHookPayload) => void>,
}));

vi.mock("#hosts/workflow/runtime/workflow-registry.js", async () => {
  const { agentToolServeWorkflow, agentModelsServeWorkflow } =
    await import("#hosts/workflow/subagents/workflow.js");
  return {
    readRegisteredWorkflow: (workflowId: string) =>
      workflowId.includes("agentModels") ? agentModelsServeWorkflow : agentToolServeWorkflow,
  };
});
vi.mock("#hosts/workflow/agent-sessions/steps.js", () => ({
  cancelAgentSessionTurnStep: async () => {},
  endAgentSessionsStep: agent.endedSessions,
  stopLateAgentSessionStep: async () => {},
  openAgentSessionStep: async ({
    message,
    model,
    reasoning,
    replyId,
  }: {
    readonly message: string;
    readonly model?: unknown;
    readonly reasoning?: unknown;
    readonly replyId?: string;
  }) => {
    agent.models.push(model);
    agent.reasonings.push(reasoning);
    agent.read.push(message);
    agent.replyIds.push(replyId);
    return {
      address: {
        kind: "local",
        name: "reviewer",
        nodeId: "reviewer",
        sessionId: "reviewer-session",
      },
      deliveryId: `delivery-${String(agent.read.length)}`,
    };
  },
  sendAgentSessionMessageStep: async ({
    message,
    replyId,
  }: {
    readonly message: string;
    readonly replyId?: string;
  }) => {
    if (agent.sendFailure !== undefined) throw agent.sendFailure;
    agent.read.push(message);
    agent.replyIds.push(replyId);
    return { deliveryId: `delivery-${String(agent.read.length)}`, sessionId: "reviewer-session" };
  },
}));
vi.mock("#compiled/@workflow/core/index.js", () => {
  let hookCount = 0;
  return {
    createHook: () => {
      hookCount += 1;
      return {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            const value = await new Promise<RuntimeActionResultHookPayload>((resolve) => {
              agent.turns.push(resolve);
            });
            return { done: false, value };
          },
        }),
        dispose: async () => {},
        token: `agent-turn-${String(hookCount)}`,
      };
    },
  };
});

const agentContext = {
  agents: {},
  capabilities: { requestInput: false },
  remoteAgents: [] as readonly string[],
  parent: {
    callId: "call-1",
    rootSessionId: "session",
    sessionId: "session",
    turn: { id: "turn", sequence: 1 },
  },
} as AgentSessionContext;

const alice: SessionAuth = {
  current: { attributes: {}, authenticator: "test", principalId: "alice", principalType: "user" },
  initiator: null,
};

const input: WorkflowBodyInput = {
  agentContext,
  host: workflowRunHost,
  callId: "call-1",
  entry: { entryPoint: "serve", taskId: "reviewer-7k2m9q" },
  input: { message: "Review the release plan." },
  hookToken: "control",
  owner: {
    send: async (message) => {
      agent.delivered.push(message);
    },
    sent: 0,
  },
  runId: "run",
  session: { auth: alice, id: "session", turn: { id: "turn", sequence: 1 } },
  stepIndex: 0,
  toolName: "reviewer",
  workflowId: "workflow//eve//agentToolServeWorkflow",
};

function usage(inputTokens: number, outputTokens: number, costUsd?: number): TokenUsage {
  return { cacheReadTokens: 0, cacheWriteTokens: 0, costUsd, inputTokens, outputTokens };
}

function turnEnded(
  result: AgentTurnResult,
  usageDelta: TokenUsage = usage(0, 0),
  kind: "parked" | "terminal" = "parked",
): RuntimeActionResultHookPayload {
  const replyId = agent.replyIds.at(-1);
  return {
    kind: "runtime-action-result",
    results: [
      {
        callId: "child-call",
        kind: "subagent-result",
        origin: "child",
        outcome: { kind, result, usageDelta },
        output: result.kind === "succeeded" ? result.output : "",
        ...(replyId !== undefined && { replyId }),
        subagentName: "reviewer",
      },
    ],
  };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function replies(): Array<{ readonly callId: string; readonly output: unknown }> {
  return agent.delivered.flatMap((message) =>
    message.kind === "reply"
      ? message.callIds.map((callId) => ({ callId, output: message.output }))
      : [],
  );
}

async function startReview(): Promise<ReturnType<typeof startServeBody>> {
  agent.delivered.length = 0;
  agent.endedSessions.mockClear();
  agent.models.length = 0;
  agent.reasonings.length = 0;
  agent.read.length = 0;
  agent.replyIds.length = 0;
  agent.sendFailure = undefined;
  agent.turns.length = 0;
  const started = startServeBody(input);
  await settle();
  return started;
}

async function startModelReview(
  model?: string,
  reasoning?: string,
): Promise<ReturnType<typeof startServeBody>> {
  agent.delivered.length = 0;
  agent.endedSessions.mockClear();
  agent.models.length = 0;
  agent.reasonings.length = 0;
  agent.read.length = 0;
  agent.replyIds.length = 0;
  agent.sendFailure = undefined;
  agent.turns.length = 0;
  return startServeBody({
    ...input,
    input: {
      message: "Review the release plan.",
      ...(model !== undefined && { model }),
      ...(reasoning !== undefined && { reasoning }),
    },
    toolName: "agent",
    workflowId: "workflow//eve//agentModelsServeWorkflow",
  });
}

const fridayCheck = {
  call: {
    agentContext,
    auth: alice,
    callId: "call-2",
    input: { message: "Check it against the Friday freeze." },
    sequence: 1,
    stepIndex: 1,
    turnId: "turn",
  },
  kind: "call",
} as const;

function usageMessages(): unknown[] {
  return agent.delivered.flatMap((message): unknown[] => {
    if (message.kind === "reply") return [{ reply: message.callIds, usage: message.usage }];
    return message.kind === "usage" ? [{ usage: message.usage }] : [];
  });
}

async function sendAsTheTurnEnds(offset: number, { cancelled }: { readonly cancelled: boolean }) {
  const started = await startReview();
  if (cancelled) started.control.apply({ kind: "cancel", reason: "Alice cancelled the review." });
  agent.turns[0]?.(
    turnEnded(
      cancelled ? { kind: "cancelled" } : { kind: "succeeded", output: "The plan looks ready." },
    ),
  );
  for (let tick = 0; tick < offset; tick += 1) await Promise.resolve();
  const repliedFirst = replies().length > 0;
  started.control.apply(fridayCheck);
  await settle();
  agent.turns[1]?.(turnEnded({ kind: "succeeded", output: "The plan misses the Friday freeze." }));
  await settle();
  started.control.apply({ kind: "end", reason: "The session ended." });
  await started.outcome;
  return { read: [...agent.read], repliedFirst, replies: replies() };
}

it("opens the root copy with the key of the chosen model", async () => {
  const started = await startModelReview("haiku");
  await settle();

  expect(agent.models).toEqual(["haiku"]);

  started.control.apply({ kind: "end", reason: "The session ended." });
  await started.outcome;
});

it("opens the root copy on the current model when the call names no model", async () => {
  const started = await startModelReview();
  await settle();

  expect(agent.models).toEqual([undefined]);

  started.control.apply({ kind: "end", reason: "The session ended." });
  await started.outcome;
});

it("lets a continuation omit the model and keeps the task's model", async () => {
  const started = await startModelReview("haiku");
  await settle();
  agent.turns[0]?.(turnEnded({ kind: "succeeded", output: "The plan looks ready." }));
  await settle();
  started.control.apply(fridayCheck);
  await settle();

  expect(agent.read).toEqual(["Review the release plan.", "Check it against the Friday freeze."]);
  expect(agent.models).toEqual(["haiku"]);

  started.control.apply({ kind: "end", reason: "The session ended." });
  await started.outcome;
});

it.each([
  ["a different model", "haiku", "openai/gpt-6-sol"],
  ["a model for a task on the current model", undefined, "haiku"],
])("rejects %s when continuing the task", async (_case, startedWith, continuedWith) => {
  const started = await startModelReview(startedWith);
  await settle();
  started.control.apply({
    ...fridayCheck,
    call: {
      ...fridayCheck.call,
      input: { message: fridayCheck.call.input.message, model: continuedWith },
    },
  });

  await expect(started.outcome).resolves.toMatchObject({
    error: {
      message:
        "An agent task keeps the model it started with. This task has ended; start a new task to use another model.",
    },
    status: "failed",
  });
});

it("forwards model and reasoning when opening the root copy and allows repeating or omitting reasoning on continuation", async () => {
  const started = await startModelReview("opus 5.5", "high");
  await settle();
  expect(agent.models).toEqual(["opus 5.5"]);
  expect(agent.reasonings).toEqual(["high"]);

  agent.turns[0]?.(turnEnded({ kind: "succeeded", output: "The plan looks ready." }));
  await settle();
  started.control.apply({
    ...fridayCheck,
    call: {
      ...fridayCheck.call,
      input: { message: fridayCheck.call.input.message, reasoning: "high" },
    },
  });
  await settle();
  agent.turns[1]?.(turnEnded({ kind: "succeeded", output: "Freeze check passed." }));
  await settle();
  started.control.apply({
    ...fridayCheck,
    call: {
      ...fridayCheck.call,
      callId: "call-3",
      input: { message: "Confirm sign-off." },
      sequence: 2,
    },
  });
  await settle();
  expect(agent.read).toEqual([
    "Review the release plan.",
    "Check it against the Friday freeze.",
    "Confirm sign-off.",
  ]);

  started.control.apply({ kind: "end", reason: "The session ended." });
  await started.outcome;
});

it.each([
  ["a different reasoning effort", "high", "low"],
  ["a reasoning effort for a task using default reasoning", undefined, "high"],
])("rejects %s when continuing the task", async (_case, startedWith, continuedWith) => {
  const started = await startModelReview(undefined, startedWith);
  await settle();
  started.control.apply({
    ...fridayCheck,
    call: {
      ...fridayCheck.call,
      input: { message: fridayCheck.call.input.message, reasoning: continuedWith },
    },
  });

  await expect(started.outcome).resolves.toMatchObject({
    error: {
      message:
        "An agent task keeps the reasoning effort it started with. This task has ended; start a new task to use another reasoning effort.",
    },
    status: "failed",
  });
});

it("forwards a message that reaches the task at any point as the agent's turn ends", async () => {
  for (let offset = 0; ; offset += 1) {
    const answered = await sendAsTheTurnEnds(offset, { cancelled: false });
    const cancelled = await sendAsTheTurnEnds(offset, { cancelled: true });

    for (const [firstTurn, run, firstCallReplies] of [
      ["answered", answered, 1],
      ["cancelled", cancelled, 0],
    ] as const) {
      const arrival = `${firstTurn} first turn, message ${String(offset)} microtasks after it ended`;
      expect(run.read, arrival).toEqual([
        "Review the release plan.",
        "Check it against the Friday freeze.",
      ]);
      expect(
        run.replies.filter(({ callId }) => callId === "call-2"),
        arrival,
      ).toEqual([{ callId: "call-2", output: "The plan misses the Friday freeze." }]);
      expect(
        run.replies.filter(({ callId }) => callId === "call-1"),
        arrival,
      ).toHaveLength(firstCallReplies);
    }

    if (answered.repliedFirst) break;
    expect(offset, "the first reply never came before the message").toBeLessThan(100);
  }
});

it("fails the task with the reason the agent's turn failed and how to retry", async () => {
  const started = await startReview();
  agent.turns[0]?.(
    turnEnded({
      error: {
        code: "SUBAGENT_EXECUTION_FAILED",
        message: "The model provider rejected the request.",
      },
      kind: "failed",
    }),
  );

  await expect(started.outcome).resolves.toMatchObject({
    error: {
      message:
        "The agent's turn failed: The model provider rejected the request.\nThis task has ended; to retry, call reviewer without taskId.",
    },
    status: "failed",
  });
});

it.each([
  ["agentToolServeWorkflow", "reviewer", () => startReview()],
  ["agentModelsServeWorkflow", "agent", () => startModelReview("haiku")],
])(
  "fails %s instead of replying empty when the agent's turn is cancelled on its own",
  async (_workflow, toolName, start) => {
    const started = await start();
    await settle();
    agent.turns[0]?.(turnEnded({ kind: "cancelled" }));
    await settle();

    expect(replies()).toEqual([]);
    await expect(started.outcome).resolves.toMatchObject({
      error: {
        message: `The agent's turn was cancelled before it finished, so it has no result.\nThis task has ended; to retry, call ${toolName} without taskId.`,
      },
      status: "failed",
    });
  },
);

it("carries the task's running usage on each reply", async () => {
  const started = await startReview();
  agent.turns[0]?.(
    turnEnded({ kind: "succeeded", output: "The plan looks ready." }, usage(1_000, 100, 0.25)),
  );
  await settle();
  started.control.apply(fridayCheck);
  await settle();
  agent.turns[1]?.(
    turnEnded(
      { kind: "succeeded", output: "The plan misses the Friday freeze." },
      usage(500, 50, 0.5),
    ),
  );
  await settle();
  started.control.apply({ kind: "end", reason: "The session ended." });
  await started.outcome;

  expect(usageMessages()).toEqual([
    { reply: ["call-1"], usage: usage(1_000, 100, 0.25) },
    { reply: ["call-2"], usage: usage(1_500, 150, 0.75) },
  ]);
});

it("counts a turn that messages joined once, on the reply that settles them all", async () => {
  const started = await startReview();
  started.control.apply(fridayCheck);
  await settle();
  agent.turns[1]?.(
    turnEnded({ kind: "succeeded", output: "Ready, and clear of the freeze." }, usage(800, 80)),
  );
  await settle();
  started.control.apply({ kind: "end", reason: "The session ended." });
  await started.outcome;

  expect(usageMessages()).toEqual([{ reply: ["call-1", "call-2"], usage: usage(800, 80) }]);
});

it("sends a cancelled turn's usage on its own, since no reply carries it", async () => {
  const started = await startReview();
  started.control.apply({ kind: "cancel", reason: "Alice cancelled the review." });
  agent.turns[0]?.(turnEnded({ kind: "cancelled" }, usage(400, 40)));
  await settle();
  started.control.apply(fridayCheck);
  await settle();
  agent.turns[1]?.(
    turnEnded({ kind: "succeeded", output: "The plan misses the Friday freeze." }, usage(100, 10)),
  );
  await settle();
  started.control.apply({ kind: "end", reason: "The session ended." });
  await started.outcome;

  expect(usageMessages()).toEqual([
    { usage: usage(400, 40) },
    { reply: ["call-2"], usage: usage(500, 50) },
  ]);
});

it("sends nothing for a cancelled turn that spent nothing since the last reply", async () => {
  const started = await startReview();
  agent.turns[0]?.(
    turnEnded({ kind: "succeeded", output: "The plan looks ready." }, usage(300, 30)),
  );
  await settle();
  started.control.apply(fridayCheck);
  await settle();
  started.control.apply({ kind: "cancel", reason: "Alice cancelled the check." });
  agent.turns[1]?.(turnEnded({ kind: "cancelled" }, usage(0, 0)));
  await settle();
  started.control.apply({ kind: "end", reason: "The session ended." });
  await started.outcome;

  expect(usageMessages()).toEqual([{ reply: ["call-1"], usage: usage(300, 30) }]);
});

it("sends no usage once the session ended, since no one would count it", async () => {
  const started = await startReview();
  started.control.apply({ kind: "cancel", reason: "Alice cancelled the review." });
  started.control.apply({ kind: "end", reason: "The session ended." });
  agent.turns[0]?.(turnEnded({ kind: "cancelled" }, usage(400, 40)));
  await settle();
  await started.outcome;

  expect(usageMessages()).toEqual([]);
});

it.each([
  ["subagent tool", () => startReview()],
  [
    "agent({ models }) tool",
    async () => {
      const started = await startModelReview("haiku");
      await settle();
      return started;
    },
  ],
])("completes cleanly when the idle child ends in %s", async (_label, start) => {
  const started = await start();
  agent.turns[0]?.(turnEnded({ kind: "succeeded", output: "The plan looks ready." }));
  await settle();

  started.markAgentSessionEnded("run:0");
  await expect(started.outcome).resolves.toEqual({ output: null, status: "completed" });
  expect(started.settledCallIds?.()).toEqual([]);
  await started.close();
  expect(agent.endedSessions).not.toHaveBeenCalled();
});

it("completes with the turn reply when the child session ends on that turn", async () => {
  const started = await startReview();
  agent.turns[0]?.(
    turnEnded({ kind: "succeeded", output: "Final review." }, usage(0, 0), "terminal"),
  );

  await expect(started.outcome).resolves.toEqual({
    output: "Final review.",
    status: "completed",
  });
  expect(started.settledCallIds?.()).toEqual(["call-1"]);
  await started.close();
  expect(agent.endedSessions).not.toHaveBeenCalled();
});

it("still delivers the reply when the child ends before the task processes that reply", async () => {
  const started = await startReview();
  started.markAgentSessionEnded("run:0");
  agent.turns[0]?.(turnEnded({ kind: "succeeded", output: "The plan looks ready." }));

  await expect(started.outcome).resolves.toEqual({ output: null, status: "completed" });
  expect(replies()).toEqual([{ callId: "call-1", output: "The plan looks ready." }]);
  expect(started.settledCallIds?.()).toEqual([]);
});

type LifecycleStep =
  | "end"
  | "late"
  | "notice"
  | "refuse"
  | "settle"
  | { readonly call: string }
  | { readonly result: string; readonly terminal?: true; readonly turn: number };

interface LifecycleCase {
  readonly outcome: object;
  readonly read: readonly string[];
  readonly replies: ReadonlyArray<
    ReadonlyArray<{ readonly callId: string; readonly output: unknown }>
  >;
  readonly settled: ReadonlyArray<readonly string[]>;
  readonly steps: readonly LifecycleStep[];
}

const reviewRequest = "Review the release plan.";
const fridayRequest = "Check it against the Friday freeze.";
const lastReply = "The plan looks ready.";
const endedQuietly = { output: null, status: "completed" };
const answeredWith = (output: string, ...callIds: string[]) =>
  callIds.map((callId) => ({ callId, output }));
const followUps = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ call: `call-${String(index + 2)}` }));
const callIds = (count: number) =>
  Array.from({ length: count + 1 }, (_, index) => `call-${String(index + 1)}`);
const lastResult = { result: lastReply, turn: 0 };

const endedChildCases: Array<[string, LifecycleCase]> = [1, 2, 3].flatMap((count) => [
  [
    `the ended notice, then ${String(count)} follow-up(s), then the last result`,
    {
      outcome: endedQuietly,
      read: [reviewRequest],
      replies: [answeredWith(lastReply, ...callIds(count))],
      settled: [[]],
      steps: ["notice", ...followUps(count), "late", lastResult],
    },
  ],
  [
    `the ended notice, then the last result, then ${String(count)} follow-up(s)`,
    {
      outcome: endedQuietly,
      read: [reviewRequest],
      replies: [answeredWith(lastReply, "call-1"), answeredWith(lastReply, ...callIds(count))],
      settled: [[]],
      steps: ["notice", lastResult, "late", ...followUps(count)],
    },
  ],
  [
    `the ended notice, a follow-up, the last result, then ${String(count)} more follow-up(s)`,
    {
      outcome: endedQuietly,
      read: [reviewRequest],
      replies: [answeredWith(lastReply, ...callIds(count + 1))],
      settled: [[]],
      steps: ["notice", { call: "call-2" }, lastResult, "late", ...followUps(count + 1).slice(1)],
    },
  ],
]);

const lifecycleCases: Array<[string, LifecycleCase]> = [
  ...endedChildCases,
  [
    "a terminal last result, then a follow-up",
    {
      outcome: { output: "Final review.", status: "completed" },
      read: [reviewRequest],
      replies: [[]],
      settled: [["call-1"], ["call-1", "call-2"]],
      steps: [{ result: "Final review.", terminal: true, turn: 0 }, "late", { call: "call-2" }],
    },
  ],
  [
    "a live child's result, then a follow-up it answers",
    {
      outcome: { reason: "The session ended.", status: "cancelled" },
      read: [reviewRequest, fridayRequest],
      replies: [
        [
          ...answeredWith(lastReply, "call-1"),
          ...answeredWith("The plan misses the Friday freeze.", "call-2"),
        ],
        answeredWith("The plan misses the Friday freeze.", "call-1", "call-2"),
      ],
      settled: [[]],
      steps: [
        lastResult,
        "late",
        { call: "call-2" },
        "settle",
        { result: "The plan misses the Friday freeze.", turn: 1 },
        "settle",
        "end",
      ],
    },
  ],
  [
    "a follow-up the running child can't receive for another reason",
    {
      outcome: {
        error: {
          message: 'Agent "reviewer" can no longer receive messages: Owner deployment deleted.',
        },
        status: "failed",
      },
      read: [reviewRequest],
      replies: [[]],
      settled: [["call-1", "call-2"]],
      steps: ["refuse", { call: "call-2" }],
    },
  ],
];

async function runLifecycle(
  start: () => Promise<ReturnType<typeof startServeBody>>,
  steps: readonly LifecycleStep[],
  offset: number,
) {
  const started = await start();
  await settle();
  for (const step of steps) {
    if (step === "notice") started.markAgentSessionEnded("run:0");
    else if (step === "late") for (let tick = 0; tick < offset; tick += 1) await Promise.resolve();
    else if (step === "settle") await settle();
    else if (step === "end") started.control.apply({ kind: "end", reason: "The session ended." });
    else if (step === "refuse") {
      agent.sendFailure = new NonRetryableError(
        'Agent "reviewer" can no longer receive messages: Owner deployment deleted.',
      );
    } else if ("call" in step) {
      started.control.apply({ ...fridayCheck, call: { ...fridayCheck.call, callId: step.call } });
    } else {
      agent.turns[step.turn]?.(
        turnEnded(
          { kind: "succeeded", output: step.result },
          usage(0, 0),
          step.terminal ? "terminal" : "parked",
        ),
      );
    }
  }
  const outcome = await Promise.race([
    started.outcome,
    settle().then(() => "still running after the last step"),
  ]);
  const settled = started.settledCallIds?.();
  await started.close();
  return { outcome, read: [...agent.read], replies: replies(), settled };
}

describe.each([
  ["subagent tool", () => startReview()],
  ["agent({ models }) tool", () => startModelReview("haiku")],
])("%s through the real session lifecycle", (_label, start) => {
  it.each(lifecycleCases)("handles %s", async (_case, expected) => {
    const offsets = expected.steps.includes("late") ? 12 : 1;
    const seen = { replies: new Set<string>(), settled: new Set<string>() };
    for (let offset = 0; offset < offsets; offset += 1) {
      const run = await runLifecycle(start, expected.steps, offset);
      const arrival = `${String(offset)} microtasks late`;
      expect(run.outcome, arrival).toMatchObject(expected.outcome);
      expect(expected.replies, arrival).toContainEqual(run.replies);
      expect(expected.settled, arrival).toContainEqual(run.settled);
      expect(run.read, arrival).toEqual(expected.read);
      seen.replies.add(JSON.stringify(run.replies));
      seen.settled.add(JSON.stringify(run.settled));
    }
    expect(seen.replies.size, "every reply grouping is reached").toBe(expected.replies.length);
    expect(seen.settled.size, "every settlement is reached").toBe(expected.settled.length);
  });
});

it.each([
  ["subagent tool", serveAgentTool],
  ["agent({ models }) tool", agentModelsServeWorkflow],
])(
  "keeps the final reply in %s when a message is queued as the child's last turn ends",
  async (_label, serve) => {
    const paths = new Set<string>();
    for (let offset = -3; offset < 12; offset += 1) {
      const run = startFakeServe(serve);
      await settle();
      run.endSession();
      if (offset < 0) run.deliver(serveCall("call-2", "Check it against the Friday freeze."));
      for (let tick = 0; tick < -offset; tick += 1) await Promise.resolve();
      run.finishTurn("Final review.");
      for (let tick = 0; tick < offset; tick += 1) await Promise.resolve();
      if (offset >= 0) run.deliver(serveCall("call-2", "Check it against the Friday freeze."));
      const outcome = await run.outcome.catch((error: unknown) => error);
      const arrival = `message ${String(offset)} microtasks after the last turn's result`;
      expect(outcome, arrival).toBe("Final review.");
      expect(run.sent, arrival).toEqual(["Review the release plan."]);
      expect(run.replied, arrival).toEqual([]);
      paths.add(run.steps.includes("send") ? "follow-up refused" : "returned before follow-up");
    }
    expect([...paths].sort()).toEqual(["follow-up refused", "returned before follow-up"]);
  },
);

const SESSION_ENDED_WHILE_IDLE = new Error("Agent session ended while idle.");

it.each([
  ["subagent tool", "follow-up", serveAgentTool],
  ["subagent tool", "result", serveAgentTool],
  ["agent({ models }) tool", "follow-up", agentModelsServeWorkflow],
  ["agent({ models }) tool", "result", agentModelsServeWorkflow],
] as const)(
  "keeps the last reply in %s when a message is queued after the child's ended notice, %s first",
  async (_label, first, serve) => {
    const paths = new Set<string>();
    for (let offset = 0; offset < 12; offset += 1) {
      const run = startFakeServe(serve);
      await settle();
      const followUp = () =>
        run.deliver(serveCall("call-2", "Check it against the Friday freeze."));
      const finishTurn = () => run.finishTurn("The plan looks ready.", { sessionEnded: false });
      run.endSession();
      if (first === "follow-up") followUp();
      else finishTurn();
      for (let tick = 0; tick < offset; tick += 1) await Promise.resolve();
      if (first === "follow-up") finishTurn();
      else followUp();
      const outcome = await run.outcome.catch((error: unknown) => error);
      const arrival = `the other ${String(offset)} microtasks later`;
      expect(outcome, arrival).toBe(SESSION_ENDED_WHILE_IDLE);
      expect(run.sent, arrival).toEqual(["Review the release plan."]);
      expect(run.replied, arrival).toEqual(["The plan looks ready."]);
      paths.add(run.steps.includes("send") ? "follow-up refused" : "replied before follow-up");
    }
    expect([...paths].sort()).toEqual(
      first === "follow-up"
        ? ["follow-up refused"]
        : ["follow-up refused", "replied before follow-up"],
    );
  },
);

it.each([
  ["subagent tool", serveAgentTool],
  ["agent({ models }) tool", agentModelsServeWorkflow],
])(
  "fails %s at once when a message can't be delivered while the child's turn runs",
  async (_label, serve) => {
    const run = startFakeServe(serve);
    await settle();
    const unreachable = new Error("Owner deployment deleted.");
    run.failSends(unreachable);
    run.deliver(serveCall("call-2", "Check it against the Friday freeze."));
    const outcome = await Promise.race([
      run.outcome.catch((error: unknown) => error),
      settle().then(() => "still waiting on the running turn"),
    ]);

    expect(outcome).toBe(unreachable);
    expect(run.sent).toEqual(["Review the release plan."]);
    expect(run.replied).toEqual([]);
  },
);

function startFakeServe(
  serve: (
    receive: () => Promise<WorkflowServeCall<AgentModelsToolInput>>,
    ctx: WorkflowServeContext<string>,
  ) => Promise<string | undefined>,
) {
  const lastTurn = Promise.withResolvers<AgentMessageResult>();
  const sent: string[] = [];
  const replied: string[] = [];
  const steps: Array<"receive" | "send"> = [];
  let ended = false;
  let delivered = false;
  let sendFailure: Error | undefined;
  const session: AgentSession = {
    send: async <TOutput>(message: MessageContent<string | URL>) => {
      if (delivered) steps.push("send");
      if (ended) {
        throw new AgentSessionEndedError(
          `Agent "reviewer" can no longer receive messages; its session ended.`,
        );
      }
      if (sendFailure !== undefined) throw sendFailure;
      if (typeof message === "string") sent.push(message);
      return { result: () => lastTurn.promise as Promise<AgentMessageResult<TOutput>> };
    },
  };
  let firstTaken = false;
  let pending: PromiseWithResolvers<WorkflowServeCall<AgentModelsToolInput>> | undefined;
  const ctx: Partial<WorkflowServeContext<string>> = {
    agent: () => session,
    reply: (output: string) => {
      replied.push(output);
      if (!ended) return;
      const waiting = pending;
      pending = undefined;
      waiting?.reject(SESSION_ENDED_WHILE_IDLE);
    },
    toolName: "reviewer",
  };
  const receive = () => {
    if (delivered) steps.push("receive");
    if (!firstTaken) {
      firstTaken = true;
      return Promise.resolve(serveCall("call-1", "Review the release plan."));
    }
    if (ended && replied.length > 0) return Promise.reject(SESSION_ENDED_WHILE_IDLE);
    pending ??= Promise.withResolvers();
    return pending.promise;
  };
  return {
    deliver: (call: WorkflowServeCall<AgentModelsToolInput>) => {
      const waiting = pending;
      pending = undefined;
      delivered = true;
      waiting?.resolve(call);
    },
    endSession: () => {
      ended = true;
    },
    failSends: (error: Error) => {
      sendFailure = error;
    },
    finishTurn: (
      reply: string,
      { sessionEnded = true }: { readonly sessionEnded?: boolean } = {},
    ) => {
      lastTurn.resolve({ data: undefined, reply, sessionEnded, status: "completed" });
    },
    outcome: serve(receive, ctx as WorkflowServeContext<string>),
    replied,
    sent,
    steps,
  };
}

function serveCall(callId: string, message: string): WorkflowServeCall<AgentModelsToolInput> {
  return { abortSignal: new AbortController().signal, callId, input: { message } };
}
