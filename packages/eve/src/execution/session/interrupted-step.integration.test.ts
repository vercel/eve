// @linux-only: interrupted step adoption
import type { FilePart, UserContent } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { commitOf } from "#harness/session-machine/commit.js";
import { expect, it, onTestFinished, vi } from "vitest";
import { ContextContainer } from "#context/container.js";
import { AuthKey, SandboxKey, SessionIdKey } from "#context/keys.js";
import { defineDynamic } from "#dynamic/definition.js";
import {
  readInterruptedAttempt,
  recoverInterruptedStep,
} from "#execution/session/interrupted-step.js";
import { askApprovals } from "#harness/hitl/approvals.js";
import { typedResponseId } from "#harness/hitl/index.js";
import { TOOL_RESULT_BOUNDARY } from "#harness/messages.js";
import { saveTransition, sessionView } from "#harness/session-machine/commit.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { HarnessSession } from "#harness/types.js";
import { isSandboxRefUrl } from "#internal/attachments/sandbox-refs.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createTestRuntime } from "#internal/testing/app-harness.js";
import { toolCallStreamResult } from "#internal/testing/approval-resume.js";
import { buildSerializedContext, captureEvents } from "#internal/testing/entry-test-helpers.js";
import { filterEventsByType } from "#internal/testing/events.js";
import { mockSandbox } from "#internal/testing/mocks/mock-sandbox.js";
import { startTestSession } from "#internal/testing/test-session-hosts.js";
import type { SessionEvent, SessionStreamEvent } from "#protocol/session-event.js";
import { defineAgent } from "#public/definitions/agent.js";
import { defineHook } from "#public/definitions/hook.js";
import { withOpenTurn, withPublished } from "#internal/testing/session-machine.js";

it.each([
  { outcome: "completed" as const, isError: false },
  { outcome: "failed" as const, isError: true },
])(
  "adopts a recorded $outcome session ending without restoring providers",
  async ({ outcome, isError }) => {
    const session: HarnessSession = {
      compaction: {},
      continuationToken: "test",
      history: [],
      sessionId: "ended-session",
    };
    const started = { type: "session.started" as const, data: {} };
    const ended = { type: "session.ended" as const, data: { outcome } };
    const recorded = withPublished(withPublished(session, [started]), [ended]);
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, session.sessionId);
    enterSessionProjection(ctx, recorded.state);
    const publish = vi.fn(async () => session);
    const at = "2026-10-21T00:00:00.000Z";
    const result = await recoverInterruptedStep({
      admission: commitOf([]),
      attempt: readInterruptedAttempt(0, [
        { position: 0, line: { at, facts: [started] } },
        { position: 1, line: { at, facts: [ended] } },
      ]),
      ctx,
      publish,
      session,
      stepInput: undefined,
    });
    expect(result).toMatchObject({ result: { action: "done", isError, output: "" } });
    expect(publish).not.toHaveBeenCalled();
  },
);

function openTurnSession(sessionId: string) {
  const session: HarnessSession = {
    compaction: {},
    continuationToken: "test",
    history: [],
    sessionId,
  };
  const ctx = new ContextContainer();
  ctx.set(SessionIdKey, sessionId);
  return { ctx, session: withOpenTurn(session, { sequence: 1, turnId: "turn-1" }) };
}

it("fails the turn with a fixed failure, never what a step's last attempt threw", async () => {
  const { ctx, session } = openTurnSession("exhausted-session");
  enterSessionProjection(ctx, session.state);
  const published: SessionEvent[] = [];
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => logged.mockRestore());
  const result = await recoverInterruptedStep({
    admission: commitOf([]),
    attempt: readInterruptedAttempt(0, []),
    ctx,
    failed: { error: new TypeError("bad row: Alice's account number is 4242") },
    publish: async (events, current) => {
      published.push(...[events].flat());
      return current;
    },
    session,
    stepInput: undefined,
  });
  const message = "This turn failed before it finished. Send another message to continue.";
  const settled = published.find((event) => event.type === "turn.settled");
  expect(settled?.data).toMatchObject({
    error: { code: "TURN_FAILED", id: expect.any(String), message },
    outcome: "failed",
  });
  expect(JSON.stringify(published)).not.toContain("4242");
  expect(result).toMatchObject({ result: { settled: { isError: true, output: message } } });
  const errorId = (settled!.data as { readonly error: { readonly id: string } }).error.id;
  expect(JSON.stringify(logged.mock.calls)).toContain(errorId);
  expect(JSON.stringify(logged.mock.calls)).toContain("TypeError");
  expect(JSON.stringify(logged.mock.calls)).not.toContain("4242");
});

it("leaves a turn stopped while its step kept failing open for its cancel", async () => {
  const { ctx, session } = openTurnSession("stopped-session");
  enterSessionProjection(ctx, session.state);
  const published: SessionEvent[] = [];
  const stepInput = { message: "Please look up Alice's plan." };
  const result = await recoverInterruptedStep({
    admission: commitOf([]),
    attempt: readInterruptedAttempt(0, []),
    ctx,
    failed: { error: new TypeError("bad row: 4242"), stopped: true },
    publish: async (events, current) => {
      published.push(...[events].flat());
      return current;
    },
    session,
    stepInput,
  });
  expect(result).toMatchObject({ stepInput });
  expect(published.filter((event) => event.type === "turn.settled")).toEqual([]);
});

it("keeps the outcome of a turn an attempt settled when every attempt failed", async () => {
  const { ctx, session } = openTurnSession("settled-session");
  const settled = {
    type: "turn.settled" as const,
    data: { outcome: "completed" as const, turnId: "turn-1" },
  };
  const recorded = withPublished(session, [settled]);
  enterSessionProjection(ctx, recorded.state);
  const publish = vi.fn(async () => session);
  const result = await recoverInterruptedStep({
    admission: commitOf([]),
    attempt: readInterruptedAttempt(0, [
      { position: 0, line: { at: "2026-10-21T00:00:00.000Z", facts: [settled] } },
    ]),
    ctx,
    failed: { error: new Error("The session stream is unavailable") },
    publish,
    session,
    stepInput: undefined,
  });
  expect(result).toMatchObject({ result: { action: "parked", settled: { isError: false } } });
  expect(publish).not.toHaveBeenCalled();
});

it.each([
  {
    assistantParts: [
      { name: "launch_date", output: "Friday", type: "tool" as const },
      { text: "It ships Friday.", type: "text" as const },
    ],
    expectedBetween: { content: "It ships Friday.", role: "assistant" },
    label: "trailing assistant text",
    message: "Thanks, Alice here.",
    replyText: "Hi Bob.",
  },
  {
    assistantParts: [{ name: "launch_date", output: "Friday", type: "tool" as const }],
    expectedBetween: { content: TOOL_RESULT_BOUNDARY, role: "assistant" },
    label: "tool-only history needing a boundary",
    message: "Any update?",
    replyText: "Still Friday.",
  },
])(
  "recovers a settled turn's imported history with $label",
  async ({ assistantParts, expectedBetween, message, replyText }) => {
    const { ctx, session } = openTurnSession(`imported-${message}`);
    const settled = {
      type: "turn.settled" as const,
      data: { outcome: "completed" as const, reply: ["p"], turnId: "turn-1" },
    };
    enterSessionProjection(ctx, withPublished(session, [settled]).state);
    const reply = {
      type: "content.completed",
      data: { kind: "text", partId: "p", value: replyText },
    };
    const result = await recoverInterruptedStep({
      admission: commitOf([]),
      attempt: readInterruptedAttempt(0, [
        { position: 0, line: { at: "2026-10-21T00:00:00.000Z", facts: [reply, settled] } },
      ]),
      ctx,
      publish: vi.fn(async () => session),
      session,
      stepInput: {
        history: [
          { role: "user", text: "Bob asked about the launch." },
          { parts: assistantParts, role: "assistant" },
        ],
        message,
      },
    });
    expect("result" in result && result.result.history).toEqual([
      {
        content: "Bob asked about the launch.",
        kind: "user",
        metadata: { "eve.imported": true },
        role: "user",
      },
      {
        content: [
          { input: {}, toolCallId: "imported_0", toolName: "launch_date", type: "tool-call" },
        ],
        role: "assistant",
      },
      {
        content: [
          {
            output: { type: "text", value: "Friday" },
            toolCallId: "imported_0",
            toolName: "launch_date",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
      expectedBetween,
      expect.objectContaining({ content: message, role: "user" }),
      { content: replyText, role: "assistant" },
    ]);
  },
);

it("recovers a settled turn whose imported history includes user file parts with and without a sandbox", async () => {
  const bytes = Buffer.from("%PDF-1.4\nhello", "utf8");
  const fileData = `data:application/pdf;base64,${bytes.toString("base64")}`;
  const settled = {
    type: "turn.settled" as const,
    data: { outcome: "completed" as const, reply: ["p"], turnId: "turn-1" },
  };
  const reply = {
    type: "content.completed" as const,
    data: { kind: "text" as const, partId: "p", value: "Net 30." },
  };
  const stepInput = {
    history: [
      {
        parts: [
          { text: "Check payment terms.", type: "text" as const },
          {
            data: fileData,
            filename: "contract.pdf",
            mediaType: "application/pdf",
            type: "file" as const,
          },
        ],
        role: "user" as const,
      },
    ],
    message: "Summarize.",
  };

  const withSandbox = openTurnSession("imported-file-with-sandbox");
  const sandbox = mockSandbox({ id: "sbx_recovered_history" });
  withSandbox.ctx.set(AuthKey, null);
  withSandbox.ctx.set(SandboxKey, sandbox.access);
  enterSessionProjection(withSandbox.ctx, withPublished(withSandbox.session, [settled]).state);
  const stagedResult = await recoverInterruptedStep({
    admission: commitOf([]),
    attempt: readInterruptedAttempt(0, [
      { position: 0, line: { at: "2026-10-21T00:00:00.000Z", facts: [reply, settled] } },
    ]),
    ctx: withSandbox.ctx,
    publish: vi.fn(async () => withSandbox.session),
    session: withSandbox.session,
    stepInput,
  });
  expect("result" in stagedResult).toBe(true);
  const stagedContent = (
    "result" in stagedResult ? stagedResult.result.history[0]?.content : undefined
  ) as UserContent;
  expect(stagedContent[0]).toEqual({ text: "Check payment terms.", type: "text" });
  expect(isSandboxRefUrl((stagedContent[1] as FilePart).data)).toBe(true);
  expect(sandbox.writes).toHaveLength(1);

  const withoutSandbox = openTurnSession("imported-file-no-sandbox");
  withoutSandbox.ctx.set(AuthKey, null);
  enterSessionProjection(
    withoutSandbox.ctx,
    withPublished(withoutSandbox.session, [settled]).state,
  );
  const degradedResult = await recoverInterruptedStep({
    admission: commitOf([]),
    attempt: readInterruptedAttempt(0, [
      { position: 0, line: { at: "2026-10-21T00:00:00.000Z", facts: [reply, settled] } },
    ]),
    ctx: withoutSandbox.ctx,
    publish: vi.fn(async () => withoutSandbox.session),
    session: withoutSandbox.session,
    stepInput,
  });
  expect("result" in degradedResult).toBe(true);
  expect("result" in degradedResult && degradedResult.result.history[0]).toEqual({
    content: [
      { text: "Check payment terms.", type: "text" },
      {
        text: "Attachment contract.pdf could not be stored: no sandbox is available.",
        type: "text",
      },
    ],
    kind: "user",
    metadata: { "eve.imported": true },
    role: "user",
  });
});

it("strips a settled typed approval message on retry and closes open non-preserved sibling calls", async () => {
  const sessionId = "typed-approval-retry";
  const ctx = new ContextContainer();
  ctx.set(SessionIdKey, sessionId);
  const event = { sequence: 1, stepIndex: 0, turnId: "turn-1" };
  const runId = "test_turn-1_0";
  let session: HarnessSession = withOpenTurn(
    { compaction: {}, continuationToken: "test", history: [], sessionId },
    event,
  );
  session = withPublished(session, [
    {
      data: {
        callId: "deploy-1",
        capability: { kind: "tool", name: "deploy" },
        owner: { runId },
      },
      type: "call.requested",
    },
    {
      data: {
        callId: "notify-1",
        capability: { kind: "tool", name: "notify" },
        owner: { runId },
      },
      type: "call.requested",
    },
  ]);
  const asked = askApprovals(sessionView(storedProjection(session.state), session.state), {
    event,
    messages: [
      {
        content: [
          { input: {}, toolCallId: "deploy-1", toolName: "deploy", type: "tool-call" },
          { input: {}, toolCallId: "notify-1", toolName: "notify", type: "tool-call" },
        ],
        role: "assistant",
      },
    ],
    requests: [
      {
        call: { callId: "deploy-1", input: {}, toolName: "deploy" },
        interactionId: "ask-deploy",
        request: { kind: "approval", prompt: "Deploy?" },
      },
      {
        call: { callId: "notify-1", input: {}, toolName: "notify" },
        interactionId: "ask-notify",
        request: { kind: "approval", prompt: "Notify?" },
      },
    ],
    tasks: [],
  });
  session = withPublished(saveTransition(session, asked), asked.events);
  const responseId = typedResponseId("del-typed", 0);
  const attemptFacts: SessionEvent[] = [
    {
      data: { deliveryId: "del-typed", source: { channel: "http" } },
      type: "delivery.admitted",
    },
    {
      data: {
        deliveryId: "del-typed",
        interactionId: "ask-deploy",
        responseId,
        value: { optionId: "approve" },
      },
      type: "response.submitted",
    },
    {
      data: {
        cause: { responseId },
        interactionId: "ask-deploy",
        outcome: "accepted",
        response: { interactionId: "ask-deploy", optionId: "approve" },
      },
      type: "interaction.settled",
    },
    {
      data: {
        interactionId: "ask-notify",
        outcome: "declined",
        response: { interactionId: "ask-notify", optionId: "deny" },
      },
      type: "interaction.settled",
    },
  ];
  const recorded = withPublished(session, attemptFacts);
  enterSessionProjection(ctx, recorded.state);
  const published: SessionEvent[] = [];

  const result = await recoverInterruptedStep({
    admission: commitOf([]),
    attempt: readInterruptedAttempt(storedProjection(session.state).view.position, [
      { position: 0, line: { at: "2026-10-21T00:00:00.000Z", facts: attemptFacts } },
    ]),
    ctx,
    publish: async (events, current) => {
      published.push(...[events].flat());
      return current;
    },
    session,
    stepInput: {
      context: ["ephemeral"],
      deliveries: [
        { deliveryId: "del-typed", history: [{ role: "user", text: "prior" }], parts: [] },
      ],
      history: [{ role: "user", text: "prior" }],
      message: "approve",
    },
  });

  expect("session" in result).toBe(true);
  if ("session" in result) {
    expect(result.stepInput).toEqual({
      answers: undefined,
      context: undefined,
      deliveries: [{ deliveryId: "del-typed", parts: [] }],
      history: undefined,
      message: undefined,
    });
  }
  expect(published).toEqual([
    expect.objectContaining({
      data: expect.objectContaining({
        callId: "notify-1",
        outcome: "abandoned",
        reason: "step-interrupted",
      }),
      type: "call.settled",
    }),
  ]);
});

it("does not duplicate folded pendingDispatch events when a turnStep fails and recovers", async () => {
  let parentCalls = 0;
  const model = markMockModel(
    new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        const users = prompt
          .filter((message) => message.role === "user")
          .map((message) => JSON.stringify(message.content))
          .join("\n");
        if (users.includes("CHILD_WORK")) {
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ id: "t", type: "text-start" });
                controller.enqueue({ delta: "child ok", id: "t", type: "text-delta" });
                controller.enqueue({ id: "t", type: "text-end" });
                controller.enqueue({
                  finishReason: { raw: "stop", unified: "stop" },
                  type: "finish",
                  usage: {
                    inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 1, total: 1 },
                    outputTokens: { reasoning: 0, text: 1, total: 1 },
                  },
                });
                controller.close();
              },
            }),
          };
        }
        parentCalls += 1;
        if (parentCalls === 1) {
          return toolCallStreamResult({
            input: JSON.stringify({ message: "CHILD_WORK" }),
            toolCallId: "call_agent_1",
            toolName: "agent",
          });
        }
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ id: "p", type: "text-start" });
              controller.enqueue({ delta: "never reached", id: "p", type: "text-delta" });
              controller.enqueue({ id: "p", type: "text-end" });
              controller.enqueue({
                finishReason: { raw: "stop", unified: "stop" },
                type: "finish",
                usage: {
                  inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 1, total: 1 },
                  outputTokens: { reasoning: 0, text: 1, total: 1 },
                },
              });
              controller.close();
            },
          }),
        };
      },
      modelId: "scripted",
      provider: "eve-test",
    }),
  );

  const runtime = await createTestRuntime({
    agent: {
      definition: defineAgent({
        model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
      }),
      name: "folded-dispatch-recovery",
    },
  });

  let parentSessionId: string | undefined;
  let failedOnce = false;
  const decoder = new TextDecoder();
  await runtime.run(async () => {
    const run = await startTestSession(
      "in-process",
      {
        input: { message: "Start a subagent." },
        kind: "initial",
        ownerDeploymentId: "dpl_test",
        serializedContext: buildSerializedContext({
          channelKind: "http",
          continuationToken: "http:folded-dispatch-recovery",
        }),
      },
      {
        stepFaults: {
          maxRetries: 0,
          failWrite(step, chunk) {
            if (step.name !== "turnStep") return false;
            const text = decoder.decode(chunk);
            if (text.includes('"type":"task.started"')) {
              parentSessionId = step.sessionId;
              return false;
            }
            if (
              parentSessionId !== undefined &&
              step.sessionId === parentSessionId &&
              !failedOnce &&
              text.includes('"type":"model.started"')
            ) {
              failedOnce = true;
              return true;
            }
            return false;
          },
        },
      },
    );
    const stream = captureEvents(run);
    try {
      const events = await stream.nextUntil(
        "failed parent turn",
        (event: SessionStreamEvent) => event.type === "turn.settled",
      );
      expect(failedOnce).toBe(true);
      expect(filterEventsByType(events, "task.started")).toHaveLength(1);
      expect(filterEventsByType(events, "turn.settled").map((e) => e.data.outcome)).toEqual([
        "failed",
      ]);
    } finally {
      stream.dispose();
      await run.cancel();
    }
  });
});

it.each(["cancel", "end"] as const)(
  "cancels before the next model call when a task.started hook calls ctx.%s() during folded pendingDispatch",
  async (action) => {
    let parentCalls = 0;
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          const users = prompt
            .filter((message) => message.role === "user")
            .map((message) => JSON.stringify(message.content))
            .join("\n");
          if (users.includes("CHILD_STOP_WORK")) {
            return {
              stream: new ReadableStream({
                start(controller) {
                  controller.enqueue({ id: "t", type: "text-start" });
                  controller.enqueue({ delta: "child ok", id: "t", type: "text-delta" });
                  controller.enqueue({ id: "t", type: "text-end" });
                  controller.enqueue({
                    finishReason: { raw: "stop", unified: "stop" },
                    type: "finish",
                    usage: {
                      inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 1, total: 1 },
                      outputTokens: { reasoning: 0, text: 1, total: 1 },
                    },
                  });
                  controller.close();
                },
              }),
            };
          }
          parentCalls += 1;
          if (parentCalls === 1) {
            return toolCallStreamResult({
              input: JSON.stringify({ message: "CHILD_STOP_WORK" }),
              toolCallId: `call_agent_${action}`,
              toolName: "agent",
            });
          }
          throw new Error("unexpected second parent model call after folded dispatch cancellation");
        },
        modelId: "scripted",
        provider: "eve-test",
      }),
    );

    const stopHook = defineHook({
      events: {
        "task.started"(_event, ctx) {
          if (action === "cancel") ctx.cancel();
          else ctx.end();
        },
      },
    });

    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: `folded-dispatch-${action}`,
      },
      modules: [
        {
          logicalPath: "hooks/stop.ts",
          loadNamespace: async () => ({ default: stopHook }),
        },
      ],
    });

    await runtime.run(async () => {
      const run = await startTestSession("in-process", {
        input: { message: "Start a subagent." },
        kind: "initial",
        ownerDeploymentId: "dpl_test",
        serializedContext: buildSerializedContext({
          channelKind: "http",
          continuationToken: `http:folded-dispatch-${action}`,
        }),
      });
      const stream = captureEvents(run);
      try {
        const events = await stream.nextUntil(
          `stopped parent turn (${action})`,
          (event: SessionStreamEvent) => event.type === "turn.settled",
        );
        expect(parentCalls).toBe(1);
        expect(filterEventsByType(events, "task.started")).toHaveLength(1);
        expect(filterEventsByType(events, "model.requested")).toHaveLength(1);
        expect(filterEventsByType(events, "turn.settled").map((e) => e.data.outcome)).toEqual([
          "cancelled",
        ]);
      } finally {
        stream.dispose();
        await run.cancel();
      }
    });
  },
);
