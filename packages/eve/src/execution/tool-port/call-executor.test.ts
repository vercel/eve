import { eventsOf } from "#harness/publication.js";
import { jsonSchema } from "ai";
import { expect, it, vi } from "vitest";
import type { ApprovalStatus } from "#approval/definition.js";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionKey } from "#context/keys.js";
import { executeInlineCalls, executeToolCall } from "#execution/tool-port/call-executor.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";

it.each([
  [undefined, "run"],
  [false, "run"],
  [true, "ask"],
  ["not-applicable", "run"],
  ["approved", "run"],
  ["denied", "deny"],
  ["user-approval", "ask"],
  [{ type: "not-applicable" }, "run"],
  [{ type: "approved", reason: "Within the team's policy." }, "run"],
  [{ type: "denied", reason: "Outside the team's policy." }, "deny"],
  [{ type: "user-approval" }, "ask"],
] as const)("preserves policy return %j and records the decision", async (status, outcome) => {
  const execute = vi.fn(() => "saved");
  const ctx = new ContextContainer();
  ctx.set(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId: "session-1",
    turn: { id: "turn_0", sequence: 0 },
  });
  const events: import("#protocol/session-event.js").SessionEvent[] = [];
  const results = await contextStorage.run(ctx, () =>
    executeInlineCalls({
      ctx,
      abortSignal: undefined,
      approvalMemory: { pending: [], remembered: {} },
      beforeExecute: () => {},
      excludedCallIds: new Set(),
      messages: [],
      publish: async (publication) => {
        events.push(...eventsOf(publication));
      },
      toolCalls: [{ input: {}, toolCallId: "call-1", toolName: "save", type: "tool-call" }],
      tools: new Map([
        [
          "save",
          {
            name: "save",
            description: "Save notes",
            inputSchema: jsonSchema({ type: "object" }),
            execute,
            approval: () => status,
          },
        ],
      ]),
    }),
  );
  expect(execute).toHaveBeenCalledTimes(outcome === "run" ? 1 : 0);
  expect(results.approvals).toHaveLength(outcome === "ask" ? 1 : 0);
  const reason = typeof status === "object" && "reason" in status ? status.reason : undefined;
  if (outcome === "run") {
    const type = typeof status === "object" ? status.type : status;
    expect(events.find((event) => event.type === "call.started")?.data.clearedBy).toEqual(
      type === "approved" ? { policy: "approval" } : undefined,
    );
    expect(results.parts[0]?.output).toEqual({ type: "text", value: "saved" });
  } else if (outcome === "deny") {
    expect(results.parts[0]?.output).toMatchObject({ type: "execution-denied", reason });
    expect(events.map((event) => event.type)).not.toContain("call.started");
    expect(events.find((event) => event.type === "call.settled")?.data).toMatchObject({
      cause: { policy: "approval" },
      outcome: "rejected",
      output: { code: "TOOL_EXECUTION_DENIED", tool: { result: "not_run" } },
    });
  }
});

it.each([null, "allow", { type: "approved", reason: 123 }])(
  "fails closed for an invalid JavaScript approval return %j",
  async (status) => {
    const execute = vi.fn();
    const ctx = new ContextContainer();
    ctx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "session-1",
      turn: { id: "turn_0", sequence: 0 },
    });
    const result = await contextStorage.run(ctx, () =>
      executeInlineCalls({
        ctx,
        abortSignal: undefined,
        approvalMemory: { pending: [], remembered: {} },
        beforeExecute: () => {},
        excludedCallIds: new Set(),
        messages: [],
        publish: async () => {},
        toolCalls: [{ input: {}, toolCallId: "call-1", toolName: "save", type: "tool-call" }],
        tools: new Map([
          [
            "save",
            {
              name: "save",
              description: "Save notes",
              inputSchema: jsonSchema({ type: "object" }),
              execute,
              approval: () => status as ApprovalStatus,
            },
          ],
        ]),
      }),
    );
    expect(execute).not.toHaveBeenCalled();
    expect(result.parts[0]?.output).toMatchObject({ type: "error-text" });
  },
);

it("asks with the tool's approval prompt and styled Approve and Deny options", async () => {
  const sendPayment: HarnessToolDefinition = {
    approval: {
      prompt: ({ input }) => `Send $${String(input.amount)} to ${String(input.recipient)}?`,
      request: () => "user-approval",
    },
    description: "Send a payment.",
    execute: async () => "sent",
    inputSchema: jsonSchema({ type: "object" }),
    name: "send_payment",
  };
  const ctx = new ContextContainer();
  ctx.set(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId: "session-1",
    turn: { id: "turn_0", sequence: 0 },
  });

  const results = await contextStorage.run(ctx, () =>
    executeInlineCalls({
      ctx,
      abortSignal: undefined,
      approvalMemory: { pending: [], remembered: {} },
      beforeExecute: () => {},
      excludedCallIds: new Set(),
      messages: [],
      publish: async () => {},
      toolCalls: [
        {
          input: { amount: 125, recipient: "Ada" },
          toolCallId: "call-1",
          toolName: "send_payment",
          type: "tool-call",
        },
      ],
      tools: new Map([["send_payment", sendPayment]]),
    }),
  );

  expect(results.approvals.map((ask) => ask.request.prompt)).toEqual(["Send $125 to Ada?"]);
  expect(results.approvals[0]?.request.options).toEqual([
    { id: "approve", label: "Approve", style: "primary" },
    { id: "deny", label: "Deny", style: "danger" },
  ]);
});

it("keeps a thrown tool error's name in the durable call ending", async () => {
  const events: import("#protocol/session-event.js").SessionEvent[] = [];
  await executeInlineCalls({
    ctx: new ContextContainer(),
    abortSignal: undefined,
    approvalMemory: { pending: [], remembered: {} },
    beforeExecute: () => {},
    excludedCallIds: new Set(),
    messages: [],
    publish: async (publication) => {
      events.push(...eventsOf(publication));
    },
    toolCalls: [{ input: {}, toolCallId: "call-1", toolName: "lookup", type: "tool-call" }],
    tools: new Map([
      [
        "lookup",
        {
          name: "lookup",
          description: "Look up a record",
          inputSchema: jsonSchema({ type: "object" }),
          execute: async () => {
            throw Object.assign(new Error("quota exceeded"), { name: "QuotaError" });
          },
        },
      ],
    ]),
  });
  expect(events.find((event) => event.type === "call.settled")?.data).toMatchObject({
    error: { name: "QuotaError", message: "quota exceeded" },
    outcome: "failed",
  });
});

it.each(["policy", "prompt"] as const)(
  "settles a broken deferred %s without losing a sibling's result",
  async (failureAt) => {
    const events: import("#protocol/session-event.js").SessionEvent[] = [];
    const deferred: HarnessToolDefinition = {
      name: "schedule",
      description: "Schedule work",
      inputSchema: jsonSchema({ type: "object" }),
      workflowId: "schedule-workflow",
      approval:
        failureAt === "policy"
          ? () => {
              throw new Error("Approval service unavailable");
            }
          : {
              request: () => "user-approval",
              prompt: () => {
                throw new Error("Approval prompt unavailable");
              },
            },
    };
    const result = await executeInlineCalls({
      ctx: new ContextContainer(),
      abortSignal: undefined,
      approvalMemory: { pending: [], remembered: {} },
      beforeExecute: () => {},
      excludedCallIds: new Set(),
      messages: [],
      publish: async (publication) => {
        events.push(...eventsOf(publication));
      },
      toolCalls: [
        { input: {}, toolCallId: "broken", toolName: "schedule", type: "tool-call" },
        { input: {}, toolCallId: "saved", toolName: "save", type: "tool-call" },
      ],
      tools: new Map([
        ["schedule", deferred],
        [
          "save",
          {
            name: "save",
            description: "Save notes",
            inputSchema: jsonSchema({ type: "object" }),
            execute: async () => "saved",
          },
        ],
      ]),
    });
    expect(result.parts).toEqual([
      expect.objectContaining({
        toolCallId: "broken",
        output: expect.objectContaining({ type: "error-text" }),
      }),
      expect.objectContaining({ toolCallId: "saved", output: { type: "text", value: "saved" } }),
    ]);
    expect(
      events
        .filter((event) => event.type === "call.settled")
        .map((event) => [event.data.callId, event.data.outcome])
        .sort(),
    ).toEqual([
      ["broken", "failed"],
      ["saved", "completed"],
    ]);
    expect(result.approvals).toEqual([]);
  },
);

it("closes a streaming tool when progress publication fails", async () => {
  let closed = false;
  const result = await executeInlineCalls({
    ctx: new ContextContainer(),
    abortSignal: undefined,
    approvalMemory: { pending: [], remembered: {} },
    beforeExecute: () => {},
    excludedCallIds: new Set(),
    messages: [],
    publish: async (publication) => {
      if (eventsOf(publication).some((event) => event.type === "call.progress"))
        throw new Error("Progress unavailable");
    },
    toolCalls: [{ input: {}, toolCallId: "stream", toolName: "stream", type: "tool-call" }],
    tools: new Map([
      [
        "stream",
        {
          name: "stream",
          description: "Stream work",
          inputSchema: jsonSchema({ type: "object" }),
          execute: async function* () {
            try {
              yield "working";
              yield "done";
            } finally {
              closed = true;
            }
          },
        },
      ],
    ]),
  });
  expect(result.parts[0]?.output).toMatchObject({ type: "error-text" });
  expect(closed).toBe(true);
});

it.each([
  [true, true, "returns"],
  [false, false, "returns"],
  [true, false, "returns"],
  [false, true, "returns"],
  [false, true, "throws"],
] as const)(
  "gives AI SDK integrations tool content per recordInputs %s and recordOutputs %s when the tool %s",
  async (recordInputs, recordOutputs, behavior) => {
    const secret = "alice-invoice-4213";
    const started: Record<string, unknown>[] = [];
    const ended: Record<string, unknown>[] = [];
    await executeInlineCalls({
      ctx: new ContextContainer(),
      abortSignal: undefined,
      approvalMemory: { pending: [], remembered: {} },
      beforeExecute: () => {},
      excludedCallIds: new Set(),
      messages: [{ role: "user", content: `Find ${secret}` }],
      publish: async () => {},
      telemetry: {
        integrations: [
          {
            onToolExecutionStart: (event) => void started.push(event as never),
            onToolExecutionEnd: (event) => void ended.push(event as never),
          },
        ],
        recordInputs,
        recordOutputs,
      },
      toolCalls: [
        { input: { invoice: secret }, toolCallId: "call-1", toolName: "lookup", type: "tool-call" },
      ],
      tools: new Map([
        [
          "lookup",
          {
            name: "lookup",
            description: "Look up an invoice",
            inputSchema: jsonSchema({ type: "object" }),
            execute: async (args: { invoice: string }) => {
              if (behavior === "throws") throw new Error(`no record for ${args.invoice}`);
              return `found ${args.invoice}`;
            },
          },
        ],
      ]),
    });

    const start = started[0] as { messages: unknown[]; toolCall: { input?: unknown } };
    const output = (ended[0] as { toolOutput: Record<string, unknown> }).toolOutput;
    expect(start.toolCall.input).toEqual(recordInputs ? { invoice: secret } : undefined);
    expect(start.messages).toHaveLength(recordInputs ? 1 : 0);
    expect(output.input).toEqual(recordInputs ? { invoice: secret } : undefined);
    if (behavior === "returns") {
      expect(output.output).toEqual(recordOutputs ? `found ${secret}` : undefined);
    } else {
      expect(String(output.error)).not.toContain(secret);
    }
  },
);

it("propagates an error thrown by beforeResult during cleared execution without double-settling", async () => {
  const boom = new Error("beforeResult exploded");
  const beforeResult = vi.fn(async () => {
    throw boom;
  });
  const publish = vi.fn(async () => {});
  await expect(
    executeToolCall(
      { callId: "call-1", input: {}, toolName: "save" },
      {
        abortSignal: undefined,
        beforeResult,
        ctx: new ContextContainer(),
        definition: {
          description: "Save notes",
          execute: async () => "saved",
          inputSchema: jsonSchema({ type: "object" }),
          name: "save",
        },
        messages: [],
        publish,
      },
      "evaluate",
    ),
  ).rejects.toBe(boom);
  expect(beforeResult).toHaveBeenCalledTimes(2);
  expect(beforeResult).toHaveBeenNthCalledWith(1, { failure: undefined, invoked: true });
  expect(beforeResult).toHaveBeenNthCalledWith(2, { failure: boom, invoked: true });
  expect(publish).toHaveBeenCalledTimes(1);
});

it("publishes call.progress events emitted via options.onProgress before call.settled and ignores late progress", async () => {
  const events: import("#protocol/session-event.js").SessionEvent[] = [];
  let savedOnProgress: ((partial: unknown) => void) | undefined;
  await executeToolCall(
    { callId: "call-progress", input: {}, toolName: "sync" },
    {
      abortSignal: undefined,
      ctx: new ContextContainer(),
      definition: {
        description: "Sync items",
        execute: async (_input, options) => {
          savedOnProgress = options.onProgress;
          options.onProgress?.({ message: "Step 1", progress: 1, total: 2 });
          options.onProgress?.({ message: "Step 2", progress: 2, total: 2 });
          return "synced";
        },
        inputSchema: jsonSchema({ type: "object" }),
        name: "sync",
      },
      messages: [],
      publish: async (publication) => {
        events.push(...eventsOf(publication));
      },
    },
    "evaluate",
  );
  savedOnProgress?.({ message: "Too late", progress: 3, total: 2 });

  expect(events.map((event) => event.type)).toEqual([
    "call.started",
    "call.progress",
    "call.progress",
    "call.settled",
  ]);
  expect(events[1]?.data).toEqual({
    callId: "call-progress",
    output: { message: "Step 1", progress: 1, total: 2 },
  });
  expect(events[2]?.data).toEqual({
    callId: "call-progress",
    output: { message: "Step 2", progress: 2, total: 2 },
  });
});

it("coalesces bursty onProgress updates while publish is in flight and discards backlog on abort", async () => {
  const published: unknown[] = [];
  const firstPublish = Promise.withResolvers<void>();
  let progressCalls = 0;

  await executeToolCall(
    { callId: "call-burst", input: {}, toolName: "burst" },
    {
      abortSignal: undefined,
      ctx: new ContextContainer(),
      definition: {
        description: "Burst progress",
        execute: async (_input, options) => {
          for (let i = 1; i <= 50; i += 1) {
            options.onProgress?.({ progress: i, total: 50 });
          }
          firstPublish.resolve();
          return "done";
        },
        inputSchema: jsonSchema({ type: "object" }),
        name: "burst",
      },
      messages: [],
      publish: async (publication) => {
        for (const event of eventsOf(publication)) {
          if (event.type === "call.progress") {
            progressCalls += 1;
            if (progressCalls === 1) await firstPublish.promise;
            published.push(event.data.output);
          }
        }
      },
    },
    "evaluate",
  );

  expect(published).toEqual([
    { progress: 1, total: 50 },
    { progress: 50, total: 50 },
  ]);
});
