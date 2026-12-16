// @linux-only: session edge cases; compiled from memory; Workflow + in-process cells
import { hydrateStepReturnValue } from "#compiled/@workflow/core/serialization.js";
import type {
  WorkflowToolRunMessage,
  WorkflowToolRunMessageBatch,
} from "#execution/tools/workflow/messages.js";
import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import type { DeliverPayload, SessionAuthContext, SessionParent } from "#channel/types.js";
import { attemptIdempotencyKey } from "#instrumentation/lifecycle.js";
import { startTestSession, type TestHostKind } from "#testing/test-session-hosts.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { APICallError, simulateReadableStream, type LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ApprovalResponsePolicy } from "#approval/definition.js";
import { conversationOf } from "#client/conversation.js";
import type { EveToolPart } from "#client/message-types.js";
import { defineDynamic } from "#dynamic/definition.js";
import { mockModel } from "#evals/mock-model.js";
import { workflowToolRunWorkflowReference } from "#hosts/workflow/runtime/workflow-references.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import type { InstrumentationEvent } from "#instrumentation/lifecycle.js";
import {
  finalizeInstrumentationProviders,
  registerInstrumentationProvider,
} from "#instrumentation/providers.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { toAiSdkLanguageModel } from "#internal/runtime-model.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { textStreamResult, toolCallsStreamResult, usage } from "#testing/approval-resume.js";
import { buildSerializedContext } from "#testing/entry-test-helpers.js";
import { captureTurnEvents } from "#testing/events.js";
import { getWorld, start } from "#hosts/workflow/runtime/runtime.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { SessionUsageLimit } from "#shared/agent-definition.js";
import { readSessionEventHistory } from "#execution/session-event-stream.js";
import { viewOfEvents } from "#protocol/session-projection/fold-events.js";
import { failure } from "#protocol/session-projection/ui-selectors.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineChannel, POST, type Channel } from "#definitions/authoring/channel.js";
import { defineHook, type HookDefinition } from "#definitions/authoring/hook.js";
import { defineInstrumentation } from "#public/instrumentation/index.js";
import { always } from "#tools/approval/policies.js";
import { defineTool, type ToolContext } from "#tools/definition.js";
import { z } from "zod";
import {
  defineWorkflowTool,
  type WorkflowExecuteToolDefinition,
} from "#tools/workflow-definition.js";
import {
  answerWithResponderWorkflow,
  holdUntilAbortedWorkflow,
  receiveDelegatedResultWorkflow,
} from "#testing/workflow-tool-fixtures.js";

vi.setConfig({ testTimeout: 90_000 });

const REGISTRY_GLOBAL_KEY = Symbol.for("eve.harness-instrumentation-providers");
const RUNTIME_GLOBAL_KEY = Symbol.for("eve.instrumentation-runtime");
afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[REGISTRY_GLOBAL_KEY];
  delete (globalThis as Record<symbol, unknown>)[RUNTIME_GLOBAL_KEY];
});

const HEARD_TYPES = [
  "session.started",
  "session.ended",
  "turn.started",
  "turn.settled",
  "call.requested",
  "call.settled",
  "interaction.opened",
  "interaction.settled",
  "model.started",
  "model.retried",
  "model.settled",
] as const;

async function hearInstrumentation(agentName: string): Promise<InstrumentationEvent[]> {
  const heard: InstrumentationEvent[] = [];
  const record = (event: InstrumentationEvent) => void heard.push(event);
  await registerInstrumentationProvider({
    agentName,
    slot: "capture",
    value: defineInstrumentation({
      events: Object.fromEntries(HEARD_TYPES.map((type) => [type, record])),
    }),
  });
  await finalizeInstrumentationProviders({ serviceName: agentName });
  return heard;
}

const ALICE = {
  attributes: {},
  authenticator: "test",
  issuer: "test",
  principalId: "alice",
  principalType: "user" as const,
};
const BOB = { ...ALICE, principalId: "bob" };

type Prompt = LanguageModelV4CallOptions["prompt"];
type StreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;
interface Call {
  readonly toolName: string;
  readonly input?: unknown;
  readonly toolCallId?: string;
}

function readPrompt(prompt: Prompt) {
  const users = prompt.filter((message) => message.role === "user");
  const lastUser = users.at(-1);
  const lastUserIndex = lastUser === undefined ? -1 : prompt.lastIndexOf(lastUser);
  const text = JSON.stringify(lastUser?.content ?? "");
  const results = prompt
    .slice(lastUserIndex + 1)
    .flatMap((message) =>
      message.role === "tool"
        ? message.content.flatMap((part) =>
            part.type === "tool-result"
              ? [{ output: part.output, toolCallId: part.toolCallId, toolName: part.toolName }]
              : [],
          )
        : [],
    );
  return { results, said: (words: string) => text.includes(words), users: users.length };
}

function scriptedModel(
  script: (
    prompt: ReturnType<typeof readPrompt>,
    raw: Prompt,
  ) => StreamResult | readonly Call[] | string,
) {
  let count = 0;
  const model = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      const next = script(readPrompt(prompt), prompt);
      if (typeof next === "string") return textStreamResult(next);
      if (Array.isArray(next)) {
        return toolCallsStreamResult(
          next.map((call: Call) => ({
            input: JSON.stringify(call.input ?? {}),
            toolCallId: call.toolCallId ?? `call_${count++}`,
            toolName: call.toolName,
          })),
        );
      }
      return next as StreamResult;
    },
    modelId: "scripted",
    provider: "eve-test",
  });
  return markMockModel(model);
}

function failingAfterCalls(calls: readonly Call[]): StreamResult {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start", warnings: [] },
        ...calls.map((call, index) => ({
          input: JSON.stringify(call.input ?? {}),
          toolCallId: call.toolCallId ?? `call_dropped_${index}`,
          toolName: call.toolName,
          type: "tool-call" as const,
        })),
        {
          error: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
          type: "error",
        },
      ],
    }) as StreamResult["stream"],
  };
}

function gate<T = void>() {
  let open!: (value: T) => void;
  const wait = new Promise<T>((resolve) => (open = resolve));
  return { open, wait };
}

async function workflowToolRunIds(): Promise<string[]> {
  const runs = await (
    await getWorld()
  ).runs.list({
    workflowName: workflowToolRunWorkflowReference.workflowId,
    pagination: { limit: 100 },
    resolveData: "none",
  });
  return runs.data.map((run) => run.runId);
}

async function waitForOwnerGate<T>(
  promise: Promise<T>,
  label: string,
  events: () => readonly SessionStreamEvent[],
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `Timed out waiting for ${label}; parent events: ${events()
                  .map((event) => event.type)
                  .join(", ")}`,
              ),
            ),
          10_000,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function heldReply(text: string, release: Promise<void>, before?: string): StreamResult {
  return {
    stream: new ReadableStream({
      async start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        controller.enqueue({ id: "held", type: "text-start" });
        if (before !== undefined)
          controller.enqueue({ delta: before, id: "held", type: "text-delta" });
        await release;
        controller.enqueue({ delta: text, id: "held", type: "text-delta" });
        controller.enqueue({ id: "held", type: "text-end" });
        controller.enqueue({
          finishReason: { raw: undefined, unified: "stop" },
          type: "finish",
          usage,
        });
        controller.close();
      },
    }) as StreamResult["stream"],
  };
}

function heldToolInput(toolName: string, release: Promise<void>): StreamResult {
  const id = "call_held";
  return {
    stream: new ReadableStream({
      async start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        controller.enqueue({ id, toolName, type: "tool-input-start" });
        controller.enqueue({ delta: '{"contents":"#!/bin/sh', id, type: "tool-input-delta" });
        await release;
        controller.enqueue({ delta: '\\necho done"}', id, type: "tool-input-delta" });
        controller.enqueue({ id, type: "tool-input-end" });
        controller.enqueue({
          input: '{"contents":"#!/bin/sh\\necho done"}',
          toolCallId: id,
          toolName,
          type: "tool-call",
        });
        controller.enqueue({
          finishReason: { raw: undefined, unified: "tool-calls" },
          type: "finish",
          usage,
        });
        controller.close();
      },
    }) as StreamResult["stream"],
  };
}

function failingToolInput(toolName: string): StreamResult {
  const id = "call_failed_input";
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start", warnings: [] },
        { id, toolName, type: "tool-input-start" },
        { delta: '{"contents":"#!/bin/sh', id, type: "tool-input-delta" },
        {
          error: {
            code: "gateway_stream_terminated",
            message: "Upstream stream ended before terminal chunk",
            origin: "gateway",
            upstream_finish_received: false,
          },
          type: "error",
        },
      ],
    }) as StreamResult["stream"],
  };
}

function heldReasoningThenToolCall(toolName: string, release: Promise<void>): StreamResult {
  return {
    stream: new ReadableStream({
      async start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        controller.enqueue({ id: "r_held", type: "reasoning-start" });
        controller.enqueue({ delta: "Planning the script", id: "r_held", type: "reasoning-delta" });
        await release;
        controller.enqueue({ id: "r_held", type: "reasoning-end" });
        controller.enqueue({
          input: '{"contents":"#!/bin/sh\\necho done"}',
          toolCallId: "call_after_reasoning",
          toolName,
          type: "tool-call",
        });
        controller.enqueue({
          finishReason: { raw: undefined, unified: "tool-calls" },
          type: "finish",
          usage,
        });
        controller.close();
      },
    }) as StreamResult["stream"],
  };
}

interface ToolSpec {
  readonly name: string;
  readonly approval?: boolean;
  readonly deferred?: boolean;
  readonly allowOtherResponders?: boolean;
  readonly response?: ApprovalResponsePolicy;
  readonly inputSchema?: z.ZodType;
  readonly execute?: (input: unknown, ctx: ToolContext) => unknown;
  readonly workflow?: (...args: never[]) => unknown;
}

type Stage = SessionStreamEvent[];

interface Session {
  readonly runId: string;
  readonly next: (label: string) => Promise<Stage>;
  readonly until: (
    label: string,
    matches: (event: SessionStreamEvent) => boolean,
  ) => Promise<Stage>;
  readonly send: (
    message: string,
    auth?: SessionAuthContext,
    extra?: Record<string, unknown>,
  ) => Promise<void>;
  readonly forward: (callId: string, message: string) => Promise<void>;
  readonly answer: (
    interactionId: string | readonly string[],
    optionId: string,
    auth?: SessionAuthContext,
    fields?: Omit<DeliverPayload, "answers">,
  ) => Promise<string>;
  readonly answerAndSend: (interactionId: string, message: string) => Promise<string>;
  readonly control: (
    kind: "cancel" | "clear" | "compact" | "reset",
    extra?: object,
  ) => Promise<void>;
  readonly approvals: () => string[];
  readonly events: () => readonly SessionStreamEvent[];
}

async function withSession(
  name: string,
  options: {
    readonly message: string;
    readonly tools: readonly ToolSpec[];
    readonly model: LanguageModel;
    readonly eagerToolExecution?: boolean;
    readonly modelCallsPerStep?: number;
    readonly channel?: Channel<any>;
    readonly hooks?: Readonly<Record<string, HookDefinition>>;
    readonly parent?: SessionParent;
    readonly sessionUsage?: SessionUsageLimit;
    readonly host?: TestHostKind;
  },
  body: (session: Session) => Promise<void>,
) {
  const ran: string[] = [];
  const heard = await hearInstrumentation(name);
  const experimental =
    options.eagerToolExecution !== undefined || options.modelCallsPerStep !== undefined
      ? {
          ...(options.eagerToolExecution !== undefined && {
            eagerToolExecution: options.eagerToolExecution,
          }),
          ...(options.modelCallsPerStep !== undefined && {
            workflow: { modelCallsPerStep: options.modelCallsPerStep },
          }),
        }
      : undefined;
  const runtime = await createTestRuntime({
    agent: {
      definition: defineAgent({
        model: defineDynamic(() => ({ model: options.model, modelContextWindowTokens: 200_000 })),
        ...(experimental !== undefined && { experimental }),
        ...(options.sessionUsage !== undefined && {
          limits: { sessionUsage: options.sessionUsage },
        }),
      }),
      name,
    },
    ...(options.channel !== undefined && { channels: { chat: options.channel } }),
    ...(options.hooks !== undefined && { hooks: options.hooks }),
    tools: Object.fromEntries(
      options.tools.map((tool) => [
        tool.name,
        tool.workflow
          ? defineWorkflowTool({
              description: `Run ${tool.name}.`,
              execute: tool.workflow as WorkflowExecuteToolDefinition["execute"],
              inputSchema: {},
            })
          : defineTool({
              approval:
                tool.approval === true
                  ? {
                      request: always(),
                      ...(tool.allowOtherResponders && {
                        response: () => ({ status: "allowed" as const }),
                      }),
                      ...(tool.response !== undefined && { response: tool.response }),
                    }
                  : undefined,
              description: `Run ${tool.name}.`,
              deferred: tool.deferred,
              execute: async (input, ctx) => {
                ran.push(tool.name);
                return tool.execute === undefined
                  ? { ran: tool.name }
                  : await tool.execute(input, ctx);
              },
              inputSchema: tool.inputSchema ?? z.object({}).passthrough(),
            }),
      ]),
    ),
  });
  const continuationToken = options.channel !== undefined ? `channel:chat:${name}` : `http:${name}`;
  const events: SessionStreamEvent[] = [];

  const sessionId = await runtime.run(async () => {
    const run = await startTestSession(options.host ?? "in-process", {
      kind: "initial",
      ownerDeploymentId: "dpl_inline",
      input: { message: options.message },
      serializedContext: {
        ...buildSerializedContext({
          auth: ALICE,
          channelKind:
            options.parent !== undefined
              ? "subagent"
              : options.channel !== undefined
                ? "channel:chat"
                : "http",
          channelState:
            options.parent === undefined
              ? undefined
              : {
                  callId: options.parent.callId,
                  parentContinuationToken: `${name}:initial:reply`,
                  parentSessionId: options.parent.sessionId,
                  subagentName: name,
                },
          continuationToken,
          parent: options.parent,
        }),
        "eve.capabilities": { requestInput: true },
      },
    });
    const commandInbox = sessionInboxHookToken(sessionCommandHookToken(run.runId));
    const stream = captureTurnEvents(run);
    const read = async (label: string, stage: Promise<Stage>) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const read = await Promise.race([
        stage,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `Timed out waiting for ${label} after: ${events.map((event) => event.type).join(", ")}`,
                ),
              ),
            20_000,
          );
        }),
      ]).finally(() => clearTimeout(timer));
      events.push(...read);
      return read;
    };
    let deliveries = 0;
    try {
      await body({
        approvals: () =>
          events.flatMap((event) =>
            event.type === "interaction.opened" && event.data.request.kind === "approval"
              ? [event.data.interactionId]
              : [],
          ),
        async answer(interactionId, optionId, auth = ALICE, fields = {}) {
          const interactionIds =
            typeof interactionId === "string" ? [interactionId] : interactionId;
          const delivery = createChannelDeliveryMetadata({
            channelKind: "http",
            channelName: "test",
          });
          await resumeRoutedHook(commandInbox, {
            auth,
            kind: "send",
            delivery,
            payload: {
              ...fields,
              answers: interactionIds.map((interactionId) => ({ interactionId, optionId })),
            },
          });
          return delivery.deliveryId;
        },
        async answerAndSend(interactionId, message) {
          const delivery = createChannelDeliveryMetadata({
            channelKind: "http",
            channelName: "test",
          });
          await resumeRoutedHook(commandInbox, {
            auth: BOB,
            kind: "send",
            delivery,
            payload: { answers: [{ interactionId, optionId: "approve" }], message },
          });
          return delivery.deliveryId;
        },
        async control(kind, extra = {}) {
          await resumeRoutedHook(commandInbox, {
            auth: ALICE,
            deliveryId: `control_${deliveries++}`,
            kind,
            ...extra,
          });
        },
        events: () => events,
        async forward(callId, message) {
          const { parent } = options;
          if (parent === undefined) throw new Error("A forwarded call needs a parent session.");
          await resumeRoutedHook(commandInbox, {
            auth: ALICE,
            caller: {
              callId: parent.callId,
              replyTo: { kind: "hook", token: `${name}:${callId}:reply` },
              subagentName: name,
            },
            delivery: createChannelDeliveryMetadata({
              channelKind: "subagent",
              channelName: "subagent",
            }),
            kind: "send",
            payload: { message },
          });
        },
        next: (label) => read(label, stream.nextTurn()),
        runId: run.runId,
        async send(message, auth = ALICE, extra: Record<string, unknown> = {}) {
          await resumeRoutedHook(sessionInboxHookToken(continuationToken), {
            auth,
            kind: "send",
            delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
            payload: { message },
            ...extra,
          });
        },
        until: (label, matches) => read(label, stream.nextUntil(matches)),
      });
      await vi.waitFor(() => expectInstrumentationPairs(events, heard, run.runId));
    } finally {
      stream.dispose();
      const heardBeforeCleanup = heard.length;
      const cleanup = run.cancel().catch(() => {});
      if (name === "edge-cancel-hung-task")
        await waitForOwnerGate(cleanup, "parent run cancel cleanup", () => events);
      else await cleanup;
      if ((options.host ?? "in-process") === "in-process") heard.splice(heardBeforeCleanup);
    }
    return run.runId;
  });
  expectReadersAgree(events);
  expectInstrumentationPairs(events, heard, sessionId);
  return { events, heard, ran };
}

function expectReadersAgree(events: readonly SessionStreamEvent[]) {
  const { view } = viewOfEvents(events);
  const settledTurns = new Set(
    Object.values(view.turns).flatMap((turn) => (turn.status === "settled" ? [turn.turnId] : [])),
  );
  const turnOfRun = (runId: string) => {
    const owner = view.runs[runId]?.owner;
    return owner !== undefined && "turnId" in owner ? owner.turnId : undefined;
  };
  for (const run of Object.values(view.runs)) {
    const turnId = turnOfRun(run.runId);
    if (turnId !== undefined && settledTurns.has(turnId))
      expect(run.status, `run ${run.runId} of settled ${turnId}`).toBe("settled");
  }
  for (const call of Object.values(view.calls)) {
    const turnId = "runId" in call.owner ? turnOfRun(call.owner.runId) : undefined;
    if (turnId !== undefined && settledTurns.has(turnId))
      expect(call.status, `call ${call.callId} of settled ${turnId}`).toBe("settled");
  }
  if (view.session.status === "ended") {
    for (const interaction of Object.values(view.interactions))
      expect(interaction.status, `interaction ${interaction.interactionId}`).toBe("settled");
  }

  const conversation = conversationOf(events);
  expect(conversationOf(events.flatMap((event) => [event, event])).messages).toEqual(
    conversation.messages,
  );
  for (const message of conversation.messages) {
    const turnId = message.metadata?.turnId;
    if (turnId === undefined || !settledTurns.has(turnId)) continue;
    for (const part of message.parts.filter((part): part is EveToolPart => part.type === "tool"))
      expect(
        ["completed", "failed", "rejected", "cancelled"],
        `client part ${part.callId}`,
      ).toContain(part.state);
  }
}

function expectInstrumentationPairs(
  events: readonly SessionStreamEvent[],
  all: readonly InstrumentationEvent[],
  sessionId: string,
) {
  const sessionOf = (event: InstrumentationEvent) =>
    "sessionId" in event ? event.sessionId : "scope" in event ? event.scope.sessionId : undefined;
  const heard = all.filter((event) => sessionOf(event) === sessionId);
  const count = (type: string) => {
    const counts = new Map<string, number>();
    for (const event of heard)
      if (event.type === type) {
        const key = (event as { idempotencyKey?: string }).idempotencyKey ?? "";
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    return counts;
  };
  for (const [begin, end] of [
    ["turn.started", "turn.settled"],
    ["call.requested", "call.settled"],
    ["interaction.opened", "interaction.settled"],
  ] as const) {
    const begun = count(begin);
    const ended = count(end);
    for (const [key, times] of begun) expect(times, `${begin} ${key}`).toBe(1);
    for (const [key, times] of ended) {
      expect(times, `${end} ${key}`).toBe(1);
      expect(begun.has(key), `${end} ${key} without ${begin}`).toBe(true);
    }
  }
  const streamed = (type: string) => events.filter((event) => event.type === type).length;
  expect(heard.filter((event) => event.type === "turn.settled")).toHaveLength(
    streamed("turn.settled"),
  );
  expect(heard.filter((event) => event.type === "call.settled")).toHaveLength(
    streamed("call.settled"),
  );
  for (const type of ["session.started", "session.ended"])
    expect(
      heard.filter((event) => event.type === type),
      type,
    ).toHaveLength(streamed(type));
  const attemptEnds = new Map<string, number>();
  for (const event of heard)
    if (event.type === "model.settled" || event.type === "model.retried")
      attemptEnds.set(
        attemptIdempotencyKey(event.scope),
        (attemptEnds.get(attemptIdempotencyKey(event.scope)) ?? 0) + 1,
      );
  for (const [attemptId, times] of attemptEnds) expect(times, attemptId).toBe(1);
  const settledTurns = new Set(ofType(events, "turn.settled").map((event) => event.data.turnId));
  for (const event of heard)
    if (
      event.type === "model.started" &&
      event.scope.turnId !== undefined &&
      settledTurns.has(event.scope.turnId)
    )
      expect(
        attemptEnds.has(attemptIdempotencyKey(event.scope)),
        `${attemptIdempotencyKey(event.scope)} ended`,
      ).toBe(true);
}

const ofType = <T extends SessionStreamEvent["type"]>(
  events: readonly SessionStreamEvent[],
  type: T,
) =>
  events.filter((event): event is Extract<SessionStreamEvent, { type: T }> => event.type === type);

const settlements = (events: readonly SessionStreamEvent[]) =>
  ofType(events, "call.settled").map((event) => `${event.data.callId}:${event.data.outcome}`);

const turnOutcomes = (events: readonly SessionStreamEvent[]) =>
  ofType(events, "turn.settled").map((event) => `${event.data.turnId}:${event.data.outcome}`);

function tasksNotes(raw: Prompt): string[] {
  return raw.flatMap((message) =>
    message.role === "user"
      ? message.content.flatMap((part) =>
          part.type === "text" && part.text.startsWith("[Tasks]") ? [part.text] : [],
        )
      : [],
  );
}

function waitResults(raw: Prompt): string[] {
  return raw.flatMap((message) =>
    message.role === "tool"
      ? message.content.flatMap((part) =>
          part.type === "tool-result" && part.toolName === "eve__task_wait"
            ? [JSON.stringify(part.output)]
            : [],
        )
      : [],
  );
}

describe("tools that go wrong", () => {
  it("fails a call whose tool throws, and the model carries on to a reply", async () => {
    const { events } = await withSession(
      "edge-tool-throws",
      {
        message: "Look up the weather.",
        model: scriptedModel(({ results }) =>
          results.length === 0
            ? [{ toolName: "weather", toolCallId: "call_weather" }]
            : "Sorry, no weather.",
        ),
        tools: [
          {
            name: "weather",
            execute: () => {
              throw new Error("Weather service is down");
            },
          },
        ],
      },
      async (session) => {
        await session.next("turn");
      },
    );

    const [failed] = ofType(events, "call.settled");
    expect(failed?.data).toMatchObject({ callId: "call_weather", outcome: "failed" });
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
  });

  it.each([
    {
      call: { input: '{"town":3}', toolName: "weather" },
      deferred: false,
      error: /city/,
      errorName: "AI_InvalidToolInputError",
      name: "input the tool's schema rejects",
    },
    {
      call: { input: '{"town":3}', toolName: "weather" },
      deferred: true,
      error: /city/,
      errorName: "AI_InvalidToolInputError",
      name: "input the deferred tool's schema rejects",
    },
    {
      call: { input: "{", toolName: "weather" },
      deferred: true,
      error: /weather/,
      errorName: "AI_NoSuchToolError",
      name: "malformed deferred tool input",
    },
    {
      call: { input: "[]", toolName: "weather" },
      deferred: true,
      error: /weather/,
      errorName: "AI_NoSuchToolError",
      name: "array deferred tool input",
    },
    {
      call: { input: "{}", toolName: "teleport" },
      deferred: true,
      error: /teleport/,
      errorName: "AI_NoSuchToolError",
      name: "a tool the agent doesn't have",
    },
  ])("tells the model about a call with $name, and runs nothing", async (testCase) => {
    const { call, error, errorName } = testCase;
    const told: unknown[] = [];
    const { events, ran } = await withSession(
      `edge-unrunnable-${testCase.name.replaceAll(" ", "-")}`,
      {
        message: "Look up the weather.",
        model: scriptedModel(({ results }) => {
          if (results.length === 0) {
            return toolCallsStreamResult([{ ...call, toolCallId: "call_bad" }]);
          }
          told.push(...results.map((result) => result.output));
          return "I couldn't look that up.";
        }),
        tools: [
          {
            deferred: testCase.deferred,
            inputSchema: z.object({ city: z.string() }).strict(),
            name: "weather",
          },
        ],
      },
      async (session) => {
        await session.next("turn");
      },
    );

    expect(ran).toEqual([]);
    expect(JSON.stringify(told)).toMatch(error);
    expect(ofType(events, "call.requested").map((event) => event.data)).toEqual([
      expect.objectContaining({
        callId: "call_bad",
        capability: { kind: "tool", name: call.toolName },
        inputError: { code: "INVALID_TOOL_INPUT", message: expect.stringMatching(error) },
      }),
    ]);
    expect(ofType(events, "call.started")).toEqual([]);
    expect(ofType(events, "call.settled").map((event) => event.data)).toEqual([
      expect.objectContaining({
        callId: "call_bad",
        error: expect.objectContaining({ name: errorName, message: expect.stringMatching(error) }),
        outcome: "failed",
      }),
    ]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
  });

  it("runs two calls one response gives the same id as two calls", async () => {
    const { events, ran } = await withSession(
      "edge-duplicate-ids",
      {
        message: "Check both cities.",
        model: scriptedModel(({ results }) =>
          results.length === 0
            ? [
                { input: { city: "Oslo" }, toolName: "weather", toolCallId: "call_0" },
                { input: { city: "Rome" }, toolName: "weather", toolCallId: "call_0" },
              ]
            : `Got ${results.length} results.`,
        ),
        tools: [{ name: "weather", execute: (input) => input }],
      },
      async (session) => {
        await session.next("turn");
      },
    );

    expect(ran).toEqual(["weather", "weather"]);
    expect(settlements(events).sort()).toEqual(["call_0:completed", "call_0_2:completed"]);
    expect(ofType(events, "content.completed").at(-1)?.data).toMatchObject({
      value: "Got 2 results.",
    });
  });
});

describe("calls in flight", () => {
  it("settles a batch whose calls fail, run and wait on a person, each on its own", async () => {
    const { events, ran } = await withSession(
      "edge-mixed-batch",
      {
        message: "Check, break and deploy.",
        model: scriptedModel(({ results }) =>
          results.length === 0
            ? [
                { toolName: "check", toolCallId: "call_check" },
                { toolName: "broken", toolCallId: "call_broken" },
                { toolName: "deploy", toolCallId: "call_deploy" },
              ]
            : `Done with ${results.length} calls.`,
        ),
        tools: [
          { name: "check" },
          {
            name: "broken",
            execute: () => {
              throw new Error("Broken on purpose");
            },
          },
          { approval: true, name: "deploy" },
        ],
      },
      async (session) => {
        await session.next("asks");
        expect(settlements(session.events()).sort()).toEqual([
          "call_broken:failed",
          "call_check:completed",
        ]);
        await session.answer(session.approvals()[0]!, "approve");
        await session.until("done", (event) => event.type === "turn.settled");
      },
    );

    expect(ran.sort()).toEqual(["broken", "check", "deploy"]);
    expect(settlements(events).sort()).toEqual([
      "call_broken:failed",
      "call_check:completed",
      "call_deploy:completed",
    ]);
    expect(ofType(events, "content.completed").at(-1)?.data).toMatchObject({
      value: "Done with 3 calls.",
    });
  });

  it("interrupts a running tool when the turn is cancelled, and drops its late result", async () => {
    const started = gate();
    const finish = gate();
    const { events } = await withSession(
      "edge-cancel-running-tool",
      {
        message: "Run the long job.",
        model: scriptedModel(({ results, said }) => {
          if (said("Status?")) return "Nothing is running.";
          return results.length === 0
            ? [{ toolName: "long_job", toolCallId: "call_long" }]
            : "The job finished.";
        }),
        tools: [
          {
            name: "long_job",
            execute: async () => {
              started.open();
              await finish.wait;
              return { finished: true };
            },
          },
        ],
      },
      async (session) => {
        await started.wait;
        await session.control("cancel");
        await session.until("cancelled", (event) => event.type === "turn.settled");
        finish.open();
        await session.send("Status?");
        await session.next("next turn");
      },
    );

    expect(settlements(events)).toEqual(["call_long:interrupted"]);
    expect(turnOutcomes(events)).toEqual(["turn_0:cancelled", "turn_1:completed"]);
    expect(JSON.stringify(events)).not.toContain("The job finished.");
  });

  it("cancels a turn on controls an earlier turn left, and runs the next one on fresh ones", async () => {
    const started = gate();
    const finish = gate();
    const { events } = await withSession(
      "edge-cancel-reused-controls",
      {
        host: "workflow",
        message: "Hello.",
        model: scriptedModel(({ results, said }) => {
          if (said("Status?")) return "Nothing is running.";
          if (!said("Run the long job.")) return "Hi.";
          return results.length === 0
            ? [{ toolName: "long_job", toolCallId: "call_long" }]
            : "The job finished.";
        }),
        tools: [
          {
            name: "long_job",
            execute: async () => {
              started.open();
              await finish.wait;
              return { finished: true };
            },
          },
        ],
      },
      async (session) => {
        await session.next("first turn");
        await session.send("Run the long job.");
        await started.wait;
        await session.control("cancel");
        await session.until("cancelled", (event) => event.type === "turn.settled");
        finish.open();
        await session.send("Status?");
        await session.next("next turn");
      },
    );

    expect(turnOutcomes(events)).toEqual([
      "turn_0:completed",
      "turn_1:cancelled",
      "turn_2:completed",
    ]);
    expect(JSON.stringify(events)).toContain("Nothing is running.");
  });

  it("drops a workflow tool's question that arrives after its turn was cancelled", async () => {
    const earlierRuns = await workflowToolRunIds();
    const { events } = await withSession(
      "edge-cancel-late-workflow-question",
      {
        host: "workflow",
        message: "Prepare the deploy.",
        model: scriptedModel(({ said }) =>
          said("Prepare") ? [{ toolName: "prepare", toolCallId: "call_prepare" }] : "Ready.",
        ),
        tools: [{ name: "prepare", workflow: holdUntilAbortedWorkflow }],
      },
      async (session) => {
        await session.until("started", (event) => event.type === "call.started");
        await session.control("cancel");
        await session.until("cancelled", (event) => event.type === "turn.settled");
        const runIds = (await workflowToolRunIds()).filter((id) => !earlierRuns.includes(id));
        expect(runIds).toHaveLength(1);
        await waitForOwnerGate(
          resumeRoutedHook(sessionInboxHookToken(`http:edge-cancel-late-workflow-question`), {
            kind: "request",
            from: {
              callId: "call_prepare",
              input: {},
              runId: runIds[0]!,
              sequence: 0,
              stepIndex: 0,
              toolName: "prepare",
              turnId: "turn_0",
            },
            replyTo: "late-question",
            request: {
              kind: "ask",
              control: "late-control",
              request: { prompt: "A late question", title: "Late question", options: [] },
            },
          }),
          "late question delivery",
          session.events,
        );
        await session.send("Next turn.");
        await session.next("next turn");
        expect(ofType(session.events(), "session.ended")).toEqual([]);
      },
    );

    expect(settlements(events)).toEqual(["call_prepare:interrupted"]);
    expect(turnOutcomes(events)).toEqual(["turn_0:cancelled", "turn_1:completed"]);
    expect(ofType(events, "interaction.opened")).toEqual([]);
  });

  it("preserves each forwarded call when two messages coalesce behind a running tool", async () => {
    const started = gate();
    const release = gate();
    const { events } = await withSession(
      "edge-coalesced-forwarded-calls",
      {
        message: "Prepare the review.",
        parent: {
          callId: "opening",
          rootSessionId: "parent",
          sessionId: "parent",
          turn: { id: "parent-turn", sequence: 1 },
        },
        model: scriptedModel(({ results, said }) =>
          said("Check the database")
            ? "Both checks are complete."
            : results.length === 0
              ? [{ toolName: "prepare_review" }]
              : "Review prepared.",
        ),
        tools: [
          {
            name: "prepare_review",
            execute: async () => {
              started.open();
              await release.wait;
              return "Ready.";
            },
          },
        ],
      },
      async (session) => {
        await started.wait;
        try {
          await session.forward("deployment-check", "Check the deployment.");
          await session.send("Check the notes.");
          await session.forward("database-check", "Check the database.");
        } finally {
          release.open();
        }
        await session.until(
          "forwarded messages consumed",
          (event) =>
            event.type === "delivery.consumed" &&
            event.data.parts.some(
              (part) => part.kind === "text" && part.text.includes("Check the database"),
            ),
        );
        let settled = false;
        await session.until("both forwarded messages handled", (event) => {
          settled ||= event.type === "turn.settled";
          return settled && event.meta.endOfLine !== false;
        });
      },
    );
    const view = viewOfEvents(events).view;
    const received = Object.values(view.deliveries).filter((delivery) =>
      delivery.parts?.some((part) => part.kind === "text" && part.text.startsWith("Check the")),
    );
    expect(received).toHaveLength(3);
    expect(received.map((delivery) => delivery.source)).toEqual([
      { channel: "subagent" },
      { channel: "http" },
      { channel: "subagent" },
    ]);
    expect(received.map((delivery) => [delivery.turnId, delivery.outcome])).toEqual([
      ["turn_0", "handled"],
      ["turn_0", "handled"],
      ["turn_0", "handled"],
    ]);
  });

  it("steers a model that hasn't started its reply toward the message that arrived", async () => {
    const release = gate();
    const replies: string[] = [];
    const { events } = await withSession(
      "edge-steer-before-output",
      {
        host: "workflow",
        message: "Write a long story.",
        model: scriptedModel(({ said }) => {
          if (said("Make it short")) {
            replies.push("short");
            return "The end.";
          }
          replies.push("long");
          return heldReply("Once upon a time", release.wait);
        }),
        tools: [],
      },
      async (session) => {
        await session.until("thinking", (event) => event.type === "model.started");
        await session.send("Make it short.");
        await session.until("done", (event) => event.type === "turn.settled");
        release.open();
      },
    );

    expect(replies).toEqual(["long", "short"]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
    expect(ofType(events, "delivery.consumed")).toHaveLength(2);
    expect(ofType(events, "content.completed").map((event) => event.data.value)).toEqual([
      "The end.",
    ]);
  });

  it("finishes a reply already streaming, and answers a message sent meanwhile in its own turn", async () => {
    const release = gate();
    const { events } = await withSession(
      "edge-steer-after-output",
      {
        message: "Write a long story.",
        model: scriptedModel(({ said }) =>
          said("Make it short")
            ? "The end."
            : heldReply(" there was a dragon.", release.wait, "Once"),
        ),
        tools: [],
      },
      async (session) => {
        await session.until("streaming", (event) => event.type === "content.delta");
        await session.send("Make it short.");
        setTimeout(release.open, 500);
        await session.next("story");
        await session.next("short");
      },
    );

    expect(turnOutcomes(events)).toEqual(["turn_0:completed", "turn_1:completed"]);
    expect(ofType(events, "content.completed").map((event) => event.data.value)).toEqual([
      "Once there was a dragon.",
      "The end.",
    ]);
  });

  it("finishes a tool call whose input is streaming, and reads a message sent meanwhile after it runs", async () => {
    const release = gate();
    let writes = 0;
    let finalPrompt = "";
    const { events, ran } = await withSession(
      "edge-steer-during-tool-input",
      {
        message: "Write a long script.",
        model: scriptedModel((_, raw) => {
          if (raw.some((message) => message.role === "tool")) {
            finalPrompt = JSON.stringify(raw);
            return "Saved the script.";
          }
          writes += 1;
          return heldToolInput("write_file", release.wait);
        }),
        tools: [{ name: "write_file" }],
      },
      async (session) => {
        await session.until("writing", (event) => event.type === "call.input");
        await session.send("Also add a comment at the top.");
        setTimeout(release.open, 500);
        await session.until("done", (event) => event.type === "turn.settled");
      },
    );

    expect(writes).toBe(1);
    expect(ran).toEqual(["write_file"]);
    expect(finalPrompt).toContain("Also add a comment at the top.");
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
  });

  it("stops a retried call that is only reasoning after a failed attempt streamed tool input", async () => {
    const release = gate();
    let attempts = 0;
    const { events, ran } = await withSession(
      "edge-steer-retry-after-tool-input",
      {
        message: "Write a long script.",
        model: scriptedModel(({ said }, raw) => {
          if (said("Skip the write")) return "Skipped the write.";
          if (raw.some((message) => message.role === "tool")) return "Saved the script.";
          attempts += 1;
          return attempts === 1
            ? failingToolInput("write_file")
            : heldReasoningThenToolCall("write_file", release.wait);
        }),
        tools: [{ name: "write_file" }],
      },
      async (session) => {
        await session.until(
          "retrying",
          (event) => event.type === "content.delta" && event.data.kind === "reasoning",
        );
        await session.send("Skip the write.");
        try {
          await session.until("done", (event) => event.type === "turn.settled");
        } finally {
          release.open();
        }
      },
    );

    expect(attempts).toBe(2);
    expect(ran).toEqual([]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
    expect(
      ofType(events, "content.completed")
        .filter((event) => event.data.kind === "text")
        .map((event) => event.data.value),
    ).toEqual(["Skipped the write."]);
  });
});

describe("approvals off the happy path", () => {
  const deployModel = () =>
    scriptedModel(({ results, said }) => {
      if (said("Never mind")) return "Okay, stopping.";
      if (results.length > 0) return `Deploy finished: ${JSON.stringify(results[0]?.output)}`;
      if (said("interaction_missing")) return [{ toolName: "deploy", toolCallId: "call_deploy" }];
      if (said("requestId")) return "That was already done.";
      return [{ toolName: "deploy", toolCallId: "call_deploy" }];
    });
  const deployTools: ToolSpec[] = [{ approval: true, name: "deploy" }];

  it.each([
    { decision: "approve", wireInput: '{"id":"note"}', input: { id: "note" } },
    { decision: "deny", wireInput: '{"id":"note"}', input: { id: "note" } },
    { decision: "approve", wireInput: " \t\n", input: {} },
  ] as const)(
    "recovers a directly called deferred tool through normal approval ($decision, $input)",
    async ({ decision, wireInput, input }) => {
      const execute = vi.fn(() => ({ label: "local-note" }));
      const { events, ran } = await withSession(
        `edge-deferred-tool-${decision}-${Object.keys(input).length}`,
        {
          message: "Label the note.",
          model: scriptedModel(({ results }) =>
            results.length === 0
              ? toolCallsStreamResult([
                  { input: wireInput, toolCallId: "call_note", toolName: "label_note" },
                ])
              : "Finished.",
          ),
          tools: [
            {
              approval: true,
              deferred: true,
              execute,
              name: "label_note",
              inputSchema: z.object({ id: z.string().optional() }).strict(),
            },
          ],
        },
        async (session) => {
          await session.next("approval or completed turn");
          expect(execute).not.toHaveBeenCalled();
          expect(session.approvals()).toHaveLength(1);
          await session.answer(session.approvals()[0]!, decision);
          await session.next("finished");
        },
      );
      expect(ofType(events, "call.requested")[0]?.data).toMatchObject({
        callId: "call_note",
        capability: { kind: "tool", name: "label_note" },
        input,
      });
      expect(ran).toEqual(decision === "approve" ? ["label_note"] : []);
      expect(settlements(events)).toEqual([
        `call_note:${decision === "approve" ? "completed" : "rejected"}`,
      ]);
    },
  );

  it("rejects a call its approver cancels, and the model hears it didn't run", async () => {
    const { events, ran } = await withSession(
      "edge-approval-cancel",
      { message: "Deploy it.", model: deployModel(), tools: deployTools },
      async (session) => {
        await session.next("asks");
        await session.answer(session.approvals()[0]!, "deny");
        await session.next("rejected");
      },
    );

    expect(ran).toEqual([]);
    expect(ofType(events, "interaction.settled").map((event) => event.data.outcome)).toEqual([
      "declined",
    ]);
    expect(settlements(events)).toEqual(["call_deploy:rejected"]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
  });

  it("separates another person's answer from their queued message", async () => {
    let messageId = "";
    const { events, ran } = await withSession(
      "edge-split-answer-message",
      {
        message: "Deploy it.",
        model: scriptedModel((prompt) =>
          prompt.said("Bob follows up")
            ? "Thanks, Bob."
            : prompt.results.length > 0
              ? "Deployed."
              : [{ toolName: "deploy" }],
        ),
        tools: [{ approval: true, allowOtherResponders: true, name: "deploy" }],
      },
      async (session) => {
        await session.next("asks Alice for approval");
        messageId = await session.answerAndSend(session.approvals()[0]!, "Bob follows up.");
        await session.next("Alice's approved turn finishes");
        expect(
          ofType(session.events(), "delivery.consumed").map((event) => event.data.deliveryId),
        ).not.toContain(messageId);
        await session.send("Alice starts the next turn.");
        await session.until(
          "Bob's message has its turn",
          (event) => event.type === "delivery.settled" && event.data.deliveryId === messageId,
        );
      },
    );

    expect(ran).toEqual(["deploy"]);
    expect(ofType(events, "interaction.settled").map((event) => event.data.outcome)).toEqual([
      "accepted",
    ]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed", "turn_1:completed"]);
    const answerId = `answers_${messageId}`;
    for (const id of [answerId, messageId]) {
      expect(
        events
          .filter(
            (event) =>
              (event.type === "delivery.admitted" ||
                event.type === "delivery.consumed" ||
                event.type === "delivery.settled") &&
              event.data.deliveryId === id,
          )
          .map((event) => event.type),
      ).toEqual(["delivery.admitted", "delivery.consumed", "delivery.settled"]);
    }
    expect(ofType(events, "response.submitted").map((event) => event.data.deliveryId)).toEqual([
      answerId,
    ]);
  });

  it("keeps the owner's standing answer through repeated refusals of another person's batch answer", async () => {
    const { events, ran } = await withSession(
      "edge-refused-batch",
      {
        message: "Deploy twice.",
        model: scriptedModel(({ results }) =>
          results.length === 0
            ? [
                { toolName: "deploy", toolCallId: "call_a" },
                { toolName: "deploy", toolCallId: "call_b" },
              ]
            : "Deployed.",
        ),
        tools: [{ approval: true, name: "deploy" }],
      },
      async (session) => {
        await session.next("the approvals");
        const [first, second] = session.approvals();
        await session.answer(first!, "approve");
        await session.until(
          "the owner's answer stands",
          (event) => event.type === "response.admitted",
        );
        for (const attempt of ["first", "second"]) {
          await session.answer(second!, "approve", BOB);
          await session.until(
            `Bob's ${attempt} answer is refused`,
            (event) => event.type === "delivery.settled" && event.data.outcome === "refused",
          );
        }
        await session.answer(second!, "approve");
        await session.until(
          "the approved turn finishes",
          (event) => event.type === "turn.settled" && event.data.turnId === "turn_0",
        );
      },
    );
    expect(ran).toEqual(["deploy", "deploy"]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
    const refused = ofType(events, "delivery.settled").filter(
      (event) => event.data.outcome === "refused",
    );
    expect(refused).toHaveLength(2);
    expect(new Set(refused.map((event) => event.data.deliveryId)).size).toBe(2);
  });

  it("waits on the next approvals after a message steered past the last ones", async () => {
    let asked = 0;
    const { events, ran } = await withSession(
      "edge-steer-then-ask",
      {
        message: "Deploy twice.",
        model: scriptedModel(({ results }) => {
          if (results.length === 0 || asked === 1) {
            asked += 1;
            return [
              { toolName: "deploy", toolCallId: `call_${asked}a` },
              { toolName: "deploy", toolCallId: `call_${asked}b` },
            ];
          }
          return "Deployed.";
        }),
        tools: [{ approval: true, name: "deploy" }],
      },
      async (session) => {
        await session.next("the first approvals");
        await session.answer(session.approvals()[0]!, "approve");
        await session.until(
          "the first answer stands",
          (event) => event.type === "response.admitted",
        );
        await session.until("the remaining approval", (event) => event.type === "turn.paused");
        await session.send("Actually, go ahead with what you have.");
        const opened = new Set<string>();
        await session.until("the next approvals", (event) => {
          if (event.type === "interaction.opened") opened.add(event.data.interactionId);
          return (
            event.type === "turn.paused" &&
            event.data.awaiting.length === 2 &&
            event.data.awaiting.every(({ interactionId }) => opened.has(interactionId))
          );
        });
      },
    );
    expect(ran).toEqual(["deploy"]);
    expect(ofType(events, "interaction.opened")).toHaveLength(4);
    expect(ofType(events, "turn.paused").at(-1)?.data.awaiting).toHaveLength(2);
  });

  it("settles a cancel that arrives as its turn ends as ignored", async () => {
    const hold = gate();
    const held = gate();
    const { events } = await withSession(
      "edge-cancel-at-end",
      {
        hooks: {
          hold: defineHook({
            events: {
              "turn.settled": async () => {
                held.open();
                await hold.wait;
              },
            },
          }),
        },
        message: "Hi.",
        model: scriptedModel(() => "Hello."),
        tools: [],
      },
      async (session) => {
        try {
          await held.wait;
          await session.control("cancel");
        } finally {
          hold.open();
        }
        await session.until(
          "the cancel settles",
          (event) => event.type === "delivery.settled" && event.data.deliveryId === "control_0",
        );
      },
    );
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
    expect(
      ofType(events, "delivery.settled").find((event) => event.data.deliveryId === "control_0")
        ?.data.outcome,
    ).toBe("ignored");
  });

  it("cancels a turn waiting on approval: the request closes, a late answer runs nothing", async () => {
    const { events, ran } = await withSession(
      "edge-approval-then-cancel",
      { message: "Deploy it.", model: deployModel(), tools: deployTools },
      async (session) => {
        await session.next("asks");
        const [approval] = session.approvals();
        await session.control("cancel");
        await session.next("cancelled");
        await session.answer(approval!, "approve");
        await session.send("Never mind, how are you?");
        await session.next("next turn");
      },
    );

    expect(ran).toEqual([]);
    expect(turnOutcomes(events)).toEqual(["turn_0:cancelled", "turn_1:completed"]);
    expect(settlements(events)).toEqual(["call_deploy:interrupted"]);
    expect(ofType(events, "interaction.settled").map((event) => event.data.outcome)).toEqual([
      "interrupted",
    ]);
    expect(ofType(events, "response.submitted")).toEqual([]);
  });

  it("takes up a message sent while an approval waits, and the call doesn't run", async () => {
    const { events, ran } = await withSession(
      "edge-approval-then-message",
      { message: "Deploy it.", model: deployModel(), tools: deployTools },
      async (session) => {
        await session.next("asks");
        await session.send("Never mind, don't deploy.");
        await session.until(
          "reply",
          (event) =>
            event.type === "content.completed" &&
            JSON.stringify(event.data).includes("Okay, stopping."),
        );
        await session.until("settled", (event) => event.type === "turn.settled");
      },
    );

    expect(ran).toEqual([]);
    expect(ofType(events, "interaction.settled").map((event) => event.data.outcome)).toEqual([
      "withdrawn",
    ]);
    expect(ofType(events, "call.settled").map((event) => event.data.outcome)).not.toContain(
      "completed",
    );
  });

  it("ends a session reset while an approval waits, closing everything it held open", async () => {
    const { events, ran } = await withSession(
      "edge-approval-then-reset",
      { message: "Deploy it.", model: deployModel(), tools: deployTools },
      async (session) => {
        await session.next("asks");
        await session.control("reset", { reason: "start over" });
        await session.until("ended", (event) => event.type === "session.ended");
      },
    );

    expect(ran).toEqual([]);
    expect(turnOutcomes(events)).toEqual(["turn_0:cancelled"]);
    expect(ofType(events, "session.ended")).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("session.ended");
  });
});

describe("models that fail", () => {
  it.each([
    { delegated: false, attempts: 1, outcome: "completed" },
    { delegated: true, attempts: 4, outcome: "failed" },
  ] as const)(
    "handles an empty stop response with delegated=$delegated",
    async ({ delegated, attempts, outcome }) => {
      let calls = 0;
      await withSession(
        `empty-stop-${delegated ? "child" : "root"}`,
        {
          message: "Alice asks for the weekly summary.",
          tools: [],
          parent: delegated
            ? {
                sessionId: "parent",
                rootSessionId: "parent",
                callId: "summary",
                turn: { id: "parent-turn", sequence: 1 },
              }
            : undefined,
          model: scriptedModel(() => {
            calls += 1;
            return "";
          }),
        },
        async (session) => {
          const events = await session.next("empty stop response");
          expect(events.find((event) => event.type === "turn.settled")?.data).toMatchObject({
            outcome,
          });
          expect(calls).toBe(attempts);
        },
      );
    },
  );

  it("abandons the calls a dropped response streamed, and the retry's calls run once", async () => {
    let attempts = 0;
    const { events, ran } = await withSession(
      "edge-dropped-response",
      {
        message: "Look up the weather.",
        model: scriptedModel(({ results }) => {
          if (results.length > 0) return "It's sunny.";
          attempts += 1;
          return attempts === 1
            ? failingAfterCalls([{ toolName: "weather", toolCallId: "call_first" }])
            : [{ toolName: "weather", toolCallId: "call_second" }];
        }),
        tools: [{ name: "weather" }],
      },
      async (session) => {
        await session.next("turn");
      },
    );

    expect(ran).toEqual(["weather"]);
    expect(settlements(events)).toEqual(["call_first:abandoned", "call_second:completed"]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
    const calls = conversationOf(events)
      .messages.flatMap((message) => message.parts)
      .filter((part): part is EveToolPart => part.type === "tool");
    expect(calls.map((part) => part.callId)).toEqual(["call_second"]);
  });

  it("notes completed eager calls from a dropped response on retry when experimental.eagerToolExecution is enabled", async () => {
    let attempts = 0;
    const toolStarted = gate();
    const { events, ran } = await withSession(
      "edge-dropped-response-eager",
      {
        eagerToolExecution: true,
        message: "Look up the weather.",
        model: scriptedModel(({ results, said }) => {
          if (said("interrupted your previous attempt") && said("weather")) {
            return "It's sunny.";
          }
          if (results.length > 0) return "Fallback.";
          attempts += 1;
          if (attempts > 1) return [{ toolName: "weather", toolCallId: "call_second" }];
          return {
            stream: new ReadableStream({
              async start(controller) {
                controller.enqueue({ type: "stream-start", warnings: [] });
                controller.enqueue({
                  input: JSON.stringify({}),
                  toolCallId: "call_first",
                  toolName: "weather",
                  type: "tool-call",
                });
                await toolStarted.wait;
                controller.enqueue({
                  error: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
                  type: "error",
                });
                controller.close();
              },
            }) as StreamResult["stream"],
          };
        }),
        tools: [
          {
            execute: async () => {
              toolStarted.open();
              return { ran: "weather" };
            },
            name: "weather",
          },
        ],
      },
      async (session) => {
        await session.next("turn");
      },
    );

    expect(attempts).toBe(1);
    expect(ran).toEqual(["weather"]);
    expect(settlements(events)).toEqual(["call_first:completed"]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
    expect(
      conversationOf(events)
        .messages.flatMap((message) => message.parts)
        .filter((part) => part.type === "text")
        .map((part) => part.text),
    ).toContain("It's sunny.");
  });

  it("drops a refused turn's input from history, and keeps the input of a turn that failed otherwise", async () => {
    let nextPrompt = "";
    const { events } = await withSession(
      "edge-model-refused",
      {
        message: "Alice asks about the release.",
        model: scriptedModel(({ said }, raw) => {
          if (said("pricing")) {
            nextPrompt = JSON.stringify(raw);
            return "Usage-based.";
          }
          if (said("incident report")) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  { type: "stream-start", warnings: [] },
                  { id: "partial", type: "text-start" },
                  { delta: "The report says", id: "partial", type: "text-delta" },
                  { id: "partial", type: "text-end" },
                  {
                    finishReason: { raw: undefined, unified: "content-filter" },
                    type: "finish",
                    usage,
                  },
                ],
              }) as StreamResult["stream"],
            };
          }
          throw Object.assign(new Error("Payment required"), { statusCode: 402 });
        }),
        tools: [],
      },
      async (session) => {
        await session.next("unpaid");
        await session.send("Alice pastes the incident report.");
        await session.next("filtered");
        await session.send("Alice pastes the incident report again.");
        await session.next("filtered again");
        await session.send("Alice asks about pricing.");
        await session.next("answered");
      },
    );

    expect(turnOutcomes(events)).toEqual([
      "turn_0:failed",
      "turn_1:failed",
      "turn_2:failed",
      "turn_3:completed",
    ]);
    expect(nextPrompt).toContain("Alice asks about the release.");
    expect(nextPrompt).toContain("Alice asks about pricing.");
    expect(nextPrompt).not.toContain("incident report");
    expect(nextPrompt).not.toContain("The report says");
    expect(nextPrompt.split("The model provider refused a response in this turn")).toHaveLength(2);
  });

  it("keeps the record of a call a refused turn already ran", async () => {
    let sends = 0;
    let nextPrompt = "";
    const { events } = await withSession(
      "edge-refused-after-tool",
      {
        message: "Alice asks to send the March invoice to Bob.",
        model: scriptedModel(({ said, results }, raw) => {
          if (said("did it go out")) {
            nextPrompt = JSON.stringify(raw);
            return "Checking.";
          }
          if (results.length === 0) return [{ toolName: "send_invoice", toolCallId: "call_send" }];
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "stream-start", warnings: [] },
                {
                  finishReason: { raw: undefined, unified: "content-filter" },
                  type: "finish",
                  usage,
                },
              ],
            }) as StreamResult["stream"],
          };
        }),
        tools: [{ name: "send_invoice", execute: () => ({ sent: ++sends }) }],
      },
      async (session) => {
        await session.next("filtered");
        await session.send("Alice asks: did it go out?");
        await session.next("answered");
      },
    );

    expect(turnOutcomes(events)).toEqual(["turn_0:failed", "turn_1:completed"]);
    expect(sends).toBe(1);
    expect(nextPrompt).toContain("call_send");
    expect(nextPrompt).toContain('"sent":1');
    expect(nextPrompt).not.toContain("March invoice");
    expect(nextPrompt.indexOf("The model provider refused")).toBeLessThan(
      nextPrompt.indexOf("call_send"),
    );
  });

  it("fails the turn when the account can't pay, and the session takes the next message", async () => {
    let declined = false;
    const { events } = await withSession(
      "edge-model-unpaid",
      {
        message: "Hello?",
        model: scriptedModel(({ said }) => {
          if (said("again") && declined) return "I'm back.";
          declined = true;
          throw Object.assign(new Error("Payment required"), { statusCode: 402 });
        }),
        tools: [],
      },
      async (session) => {
        await session.next("failed");
        await session.send("Try again.");
        await session.next("recovered");
      },
    );

    expect(turnOutcomes(events)).toEqual(["turn_0:failed", "turn_1:completed"]);
    expect(ofType(events, "session.ended")).toEqual([]);
  });

  it.each([
    {
      id: "cyber-policy",
      title: "a streamed cyber_policy error",
      refusedPrompt: "How do I scan my own server for open ports?",
      refusedNeedle: "scan my own server",
      refuse: () => {
        const message = "This content was flagged for possible cybersecurity risk.";
        const refusal = {
          code: "cyber_policy",
          data: {
            error: { code: "cyber_policy", message, type: "invalid_request" },
            type: "error",
          },
          isRetryable: false,
          message,
          statusCode: 400,
          type: "invalid_request",
        };
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "stream-start", warnings: [] },
              { error: refusal, type: "error" },
            ],
          }) as StreamResult["stream"],
        };
      },
    },
    {
      id: "invalid-prompt",
      title: "an HTTP 400 invalid_prompt APICallError",
      refusedPrompt: "A prompt that triggers the provider policy filter.",
      refusedNeedle: "triggers the provider policy filter",
      refuse: () => {
        const message =
          "Invalid prompt: your prompt was flagged as potentially violating our usage policy.";
        const body = {
          error: {
            code: "invalid_prompt",
            message,
            type: "invalid_request_error",
          },
        };
        throw new APICallError({
          data: body,
          isRetryable: false,
          message,
          requestBodyValues: {},
          responseBody: JSON.stringify(body),
          statusCode: 400,
          url: "https://api.openai.com/v1/responses",
        });
      },
    },
  ])(
    "fails the turn when the provider refuses a prompt with $title, and the session takes the next message",
    async ({ id, refusedPrompt, refusedNeedle, refuse }) => {
      let nextPrompt = "";
      const { events } = await withSession(
        `edge-model-${id}`,
        {
          message: "What is a sandbox?",
          model: scriptedModel(({ said }, raw) => {
            if (said("sandbox")) return "An isolated VM.";
            if (said("pricing")) {
              nextPrompt = JSON.stringify(raw);
              return "Usage-based.";
            }
            return refuse();
          }),
          tools: [],
        },
        async (session) => {
          await session.next("answered");
          await session.send(refusedPrompt);
          await session.next("refused");
          await session.send("How does pricing work?");
          await session.next("recovered");
        },
      );

      expect(turnOutcomes(events)).toEqual([
        "turn_0:completed",
        "turn_1:failed",
        "turn_2:completed",
      ]);
      expect(ofType(events, "session.ended")).toEqual([]);
      expect(nextPrompt).toContain("What is a sandbox?");
      expect(nextPrompt).toContain("An isolated VM.");
      expect(nextPrompt).toContain("How does pricing work?");
      expect(nextPrompt).not.toContain(refusedNeedle);
    },
  );

  it("ends the session when the provider rejects the key, naming the turn it failed in", async () => {
    const { events } = await withSession(
      "edge-model-unauthorized",
      {
        message: "Hello?",
        model: scriptedModel(() => {
          throw Object.assign(new Error("Invalid API key"), { statusCode: 401 });
        }),
        tools: [],
      },
      async (session) => {
        await session.until("ended", (event) => event.type === "session.ended");
      },
    );

    expect(turnOutcomes(events)).toEqual(["turn_0:cancelled"]);
    const [ended] = ofType(events, "session.ended");
    expect(ended?.data).toMatchObject({
      cause: { turnId: "turn_0" },
      error: { message: expect.stringContaining("Invalid API key") },
      outcome: "failed",
    });
    expect(events.at(-1)?.type).toBe("session.ended");
    expect(failure(viewOfEvents(events).view, "turn_0")?.message).toContain("Invalid API key");
  });
});

describe("work delegated to a child session", () => {
  it("finishes a cancelled task even when its run never reports, then starts the next turn", async () => {
    const running = gate();
    const never = gate();
    const earlierRuns = await workflowToolRunIds();
    const { events } = await withSession(
      "edge-cancel-hung-task",
      {
        host: "workflow",
        message: "Start the slow work, then cancel it.",
        model: scriptedModel((_prompt, raw) => {
          const prompt = JSON.stringify(raw);
          const first = JSON.stringify(raw.find((message) => message.role === "user")?.content);
          if (first.includes("CHILD:")) {
            running.open();
            return heldReply("Child result.", never.wait);
          }
          if (!prompt.includes('"toolName":"agent"'))
            return [
              { toolName: "agent", toolCallId: "call_agent", input: { message: "CHILD: work" } },
            ];
          if (!prompt.includes('"toolName":"eve__task_cancel"')) {
            const taskId = /Started task ([\w-]+)/u.exec(prompt)?.[1];
            if (!taskId) throw new Error("No task id in the model prompt");
            return [{ toolName: "eve__task_cancel", toolCallId: "call_cancel", input: { taskId } }];
          }
          return "Cancelled.";
        }),
        tools: [],
      },
      async (session) => {
        await session.until("task started", (event) => event.type === "task.started");
        await waitForOwnerGate(running.wait, "child model start", session.events);
        await session.next("cancelled task's turn");
        await waitForOwnerGate(session.send("Next turn."), "next turn delivery", session.events);
        await session.next("next turn");
        const taskId = ofType(session.events(), "task.ended")[0]!.data.taskId;
        const runIds = (await workflowToolRunIds()).filter((id) => !earlierRuns.includes(id));
        expect(runIds).toHaveLength(1);
        await waitForOwnerGate(
          resumeRoutedHook(sessionInboxHookToken(`http:edge-cancel-hung-task`), {
            kind: "request",
            from: {
              callId: "call_agent",
              input: { message: "CHILD: work" },
              runId: runIds[0]!,
              sequence: 0,
              stepIndex: 0,
              taskId,
              toolName: "agent",
              turnId: "turn_0",
            },
            replyTo: "late-question",
            request: {
              kind: "ask",
              control: "late-control",
              request: { prompt: "A late question", title: "Late question", options: [] },
            },
          }),
          "late question delivery",
          session.events,
        );
        await session.send("One more update.");
        await session.next("later turn");
      },
    );
    expect(turnOutcomes(events)).toEqual([
      "turn_0:completed",
      "turn_1:completed",
      "turn_2:completed",
    ]);
    expect(ofType(events, "interaction.opened")).toEqual([]);
    const [ended] = ofType(events, "task.ended");
    expect(ended?.data.outcome).toBe("cancelled");
    expect(
      ofType(events, "call.settled").find((event) => event.data.callId === "call_cancel")?.data,
    ).toMatchObject({ output: `Stopped ${ended!.data.taskId}; it won't report back.` });
  });

  const delegatedDeploy = () =>
    scriptedModel((_prompt, raw) => {
      const prompt = JSON.stringify(raw);
      const called = (tool: string) => prompt.includes(`"toolName":"${tool}"`);
      const first = raw.find((message) => message.role === "user");
      if (JSON.stringify(first?.content).includes("CHILD:")) {
        return called("deploy")
          ? "Child deployed."
          : [{ toolName: "deploy", toolCallId: "call_child_deploy" }];
      }
      if (!called("agent"))
        return [
          {
            input: { message: "CHILD: deploy it." },
            toolName: "agent",
            toolCallId: "call_agent",
          },
        ];
      if (!called("eve__task_wait"))
        return [{ input: {}, toolName: "eve__task_wait", toolCallId: "call_wait" }];
      return "The child is done.";
    });

  it("relays a child's approval to its parent, and answering it there runs the child's call", async () => {
    const { events, ran } = await withSession(
      "edge-child-approval",
      {
        message: "Delegate the deploy.",
        model: delegatedDeploy(),
        tools: [{ approval: true, name: "deploy" }],
      },
      async (session) => {
        await session.next("relayed approval pause");
        await session.answer(session.approvals()[0]!, "approve");
        const answered = await session.until(
          "answer settlement",
          (event) => event.type === "delivery.settled",
        );
        expect(ofType(answered, "delivery.settled").at(-1)?.data).toMatchObject({
          outcome: "handled",
          turnId: "turn_0",
        });
        expect(turnOutcomes(answered)).toEqual(["turn_0:completed"]);
      },
    );

    expect(ran).toEqual(["deploy"]);
    const [relayed] = ofType(events, "interaction.opened");
    expect(relayed?.data).toMatchObject({
      origin: { call: { callId: "call_child_deploy", name: "deploy" } },
      request: { kind: "approval" },
      subject: { callId: "call_agent" },
    });
    expect(ofType(events, "interaction.settled").map((event) => event.data.outcome)).toEqual([
      "accepted",
    ]);
    expect(
      ofType(events, "call.settled").find((event) => event.data.callId === "call_agent")?.data,
    ).toMatchObject({ outcome: "completed", output: "Child deployed." });
    expect(ofType(events, "child.opened")).toHaveLength(1);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
  });

  it("runs the child's call when its relayed approval's answer also carries channel state", async () => {
    const { events, ran } = await withSession(
      "edge-child-approval-state",
      {
        message: "Delegate the deploy.",
        model: delegatedDeploy(),
        tools: [{ approval: true, name: "deploy" }],
      },
      async (session) => {
        await session.next("relayed approval pause");
        await session.answer(session.approvals()[0]!, "approve", ALICE, {
          state: { responder: "U123" },
        });
        await session.until(
          "the parent's turn",
          (event) => event.type === "turn.settled" && event.data.turnId === "turn_0",
        );
      },
    );

    expect(ran).toEqual(["deploy"]);
    expect(ofType(events, "interaction.settled").map((event) => event.data.outcome)).toEqual([
      "accepted",
    ]);
    expect(
      ofType(events, "call.settled").find((event) => event.data.callId === "call_agent")?.data,
    ).toMatchObject({ outcome: "completed", output: "Child deployed." });
  });

  const observeReceipts = () => {
    const seen: { session: string; type: string; data: Record<string, unknown> }[] = [];
    const record = (event: { type: string; data: object }, ctx: { session: { id: string } }) =>
      void seen.push({ data: { ...event.data }, session: ctx.session.id, type: event.type });
    const hook = defineHook({
      events: {
        "delivery.admitted": record,
        "delivery.settled": record,
        "response.admitted": record,
        "response.settled": record,
        "response.submitted": record,
      },
    });
    const of = (session: string, type: string) =>
      seen.filter((entry) => entry.session === session && entry.type === type);
    return { hooks: { receipts: hook }, of, seen };
  };
  const childSessions = (events: readonly SessionStreamEvent[]) =>
    ofType(events, "child.opened").map((event) => event.data.sessionId);
  const principal = (auth: SessionAuthContext | null | undefined) =>
    auth == null
      ? null
      : {
          authenticator: auth.authenticator,
          issuer: auth.issuer,
          principalId: auth.principalId,
          principalType: auth.principalType,
        };

  it("refuses another person's relayed approval that carries channel state, and keeps the child waiting", async () => {
    const receipts = observeReceipts();
    const callers: unknown[] = [];
    let bobAnswer = "";
    let aliceAnswer = "";
    const { events, ran } = await withSession(
      "edge-child-approval-state-refused",
      {
        hooks: receipts.hooks,
        message: "Delegate the deploy.",
        model: delegatedDeploy(),
        tools: [
          {
            approval: true,
            execute: (_input, ctx) => void callers.push(principal(ctx.session.auth.current)),
            name: "deploy",
          },
        ],
      },
      async (session) => {
        await session.next("relayed approval pause");
        const [child] = childSessions(session.events());
        bobAnswer = await session.answer(session.approvals()[0]!, "approve", BOB, {
          state: { responder: "U_BOB" },
        });
        await vi.waitFor(
          () =>
            expect(receipts.of(child!, "response.settled").map(({ data }) => data.outcome)).toEqual(
              ["refused"],
            ),
          { timeout: 20_000 },
        );
        expect(callers).toEqual([]);
        aliceAnswer = await session.answer(session.approvals()[0]!, "approve", ALICE, {
          state: { responder: "U_ALICE" },
        });
        await session.until(
          "the parent's turn",
          (event) => event.type === "turn.settled" && event.data.turnId === "turn_0",
        );
      },
    );

    expect(ran).toEqual(["deploy"]);
    expect(callers).toEqual([principal(ALICE)]);
    const [child] = childSessions(events);
    expect(receipts.of(child!, "response.settled").map(({ data }) => data.outcome)).toEqual([
      "refused",
      "applied",
    ]);
    const receiptOf = (type: string, deliveryId: string) =>
      receipts.of(child!, type).find(({ data }) => data.deliveryId === deliveryId)?.data;
    expect(
      [bobAnswer, aliceAnswer].map((deliveryId) => [
        (receiptOf("delivery.admitted", deliveryId)?.principal as { id: string } | undefined)?.id,
        receiptOf("delivery.settled", deliveryId)?.outcome,
      ]),
    ).toEqual([
      ["bob", "refused"],
      ["alice", "handled"],
    ]);
    expect(ofType(events, "interaction.settled").map((event) => event.data.outcome)).toEqual([
      "accepted",
    ]);
    expect(
      ofType(events, "call.settled").find((event) => event.data.callId === "call_agent")?.data,
    ).toMatchObject({ outcome: "completed", output: "Child deployed." });
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
  });

  it("runs the child's call as its caller while the policy and the call see the approving responder", async () => {
    const SLACK_BOB = {
      attributes: {},
      authenticator: "slack",
      issuer: "T_ACME",
      principalId: "U_BOB",
      principalType: "user" as const,
    };
    const policySaw: unknown[] = [];
    const callSaw: unknown[] = [];
    const { ran } = await withSession(
      "edge-child-approval-state-responder",
      {
        message: "Delegate the deploy.",
        model: delegatedDeploy(),
        tools: [
          {
            approval: true,
            execute: (_input, ctx) =>
              void callSaw.push({
                caller: principal(ctx.session.auth.current),
                responder: principal(ctx.approval?.responder),
              }),
            name: "deploy",
            response: ({ request, response }) => {
              policySaw.push({
                requester: principal(request.principal),
                responder: principal(response.principal),
              });
              return response.principal.principalId === "U_BOB"
                ? { status: "allowed" }
                : { reason: "Only Bob approves deploys.", status: "rejected" };
            },
          },
        ],
      },
      async (session) => {
        await session.next("relayed approval pause");
        await session.answer(session.approvals()[0]!, "approve", SLACK_BOB, {
          state: { responder: "U_BOB" },
        });
        await session.until(
          "the parent's turn",
          (event) => event.type === "turn.settled" && event.data.turnId === "turn_0",
        );
      },
    );

    expect(ran).toEqual(["deploy"]);
    expect(policySaw).toEqual([{ requester: principal(ALICE), responder: principal(SLACK_BOB) }]);
    expect(callSaw).toEqual([{ caller: principal(ALICE), responder: principal(SLACK_BOB) }]);
  });

  it("stops a subagent holding a turn on an unanswered relayed approval when the user moves on, so the turn settles and the next message starts a new turn", async () => {
    const seenPrompts: string[] = [];
    const { events, ran } = await withSession(
      "edge-supersede-waiting-subagent",
      {
        host: "workflow",
        message: "Kick off the deploy subagent.",
        model: scriptedModel((_prompt, raw) => {
          const prompt = JSON.stringify(raw);
          const first = JSON.stringify(raw.find((message) => message.role === "user")?.content);
          if (first.includes("CHILD:")) {
            return prompt.includes('"toolName":"deploy"')
              ? "Child deployed."
              : [{ toolName: "deploy", toolCallId: "call_child_deploy" }];
          }
          seenPrompts.push(prompt);
          if (!prompt.includes('"toolName":"agent"')) {
            return [
              {
                input: { message: "CHILD: deploy it." },
                toolName: "agent",
                toolCallId: "call_agent",
              },
            ];
          }
          if (prompt.includes("Check customer Y too.")) return "Checked customer Y.";
          if (prompt.includes("Actually check customer X instead.")) return "Checked customer X.";
          return "Started the deploy check.";
        }),
        tools: [{ approval: true, name: "deploy" }],
      },
      async (session) => {
        await session.until(
          "relayed approval opened",
          (event) => event.type === "interaction.opened",
        );
        await session.send("Actually check customer X instead.", ALICE);
        await session.until(
          "turn 0 settles",
          (event) => event.type === "turn.settled" && event.data.turnId === "turn_0",
        );
        await session.send("Check customer Y too.", ALICE);
        await session.until(
          "turn 1 settles",
          (event) => event.type === "turn.settled" && event.data.turnId === "turn_1",
        );
      },
    );

    expect(ran).toEqual([]);
    expect(ofType(events, "interaction.settled")).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          outcome: "withdrawn",
          reason: "superseded-by-message",
        }),
      }),
    ]);
    expect(ofType(events, "task.ended")).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          outcome: "cancelled",
          reason: "superseded-by-message",
        }),
      }),
    ]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed", "turn_1:completed"]);
    const admittedIndex = events.findIndex(
      (event, index) => event.type === "delivery.admitted" && index > 1,
    );
    const withdrawnIndex = events.findIndex((event) => event.type === "interaction.settled");
    const endedIndex = events.findIndex((event) => event.type === "task.ended");
    expect(admittedIndex).toBeGreaterThan(0);
    expect(admittedIndex).toBeLessThan(withdrawnIndex);
    expect(withdrawnIndex).toBeLessThan(endedIndex);
    expect(
      seenPrompts.some((prompt) =>
        prompt.includes("went unanswered when the user sent a new message"),
      ),
    ).toBe(true);
  });

  it("shows the parent model a subagent waiting on a relayed approval as waiting on the person, and never tells it to keep that task when the user moves on", async () => {
    const afterWait: Prompt[] = [];
    const afterFollowUp: Prompt[] = [];
    const secondWait = gate();
    await withSession(
      "edge-task-waiting-on-person",
      {
        host: "workflow",
        message: "Kick off the deploy subagent.",
        model: scriptedModel((_prompt, raw) => {
          const prompt = JSON.stringify(raw);
          const first = JSON.stringify(raw.find((message) => message.role === "user")?.content);
          if (first.includes("CHILD:")) {
            return prompt.includes('"toolName":"deploy"')
              ? "Child deployed."
              : [{ toolName: "deploy", toolCallId: "call_child_deploy" }];
          }
          if (prompt.includes("what's the status?")) {
            afterFollowUp.push(raw);
            return "Status reply.";
          }
          if (!prompt.includes('"toolName":"agent"')) {
            return [
              {
                input: { message: "CHILD: deploy it." },
                toolName: "agent",
                toolCallId: "call_agent",
              },
            ];
          }
          if (!prompt.includes('"toolCallId":"call_wait_1"')) {
            return [
              {
                input: { timeoutSeconds: 4 },
                toolName: "eve__task_wait",
                toolCallId: "call_wait_1",
              },
            ];
          }
          if (!prompt.includes('"toolCallId":"call_wait_2"')) {
            afterWait.push(raw);
            secondWait.open();
            return [{ input: {}, toolName: "eve__task_wait", toolCallId: "call_wait_2" }];
          }
          return "Waiting.";
        }),
        tools: [{ approval: true, name: "deploy" }],
      },
      async (session) => {
        await session.until(
          "relayed approval opened",
          (event) => event.type === "interaction.opened",
        );
        await secondWait.wait;
        await session.send("what's the status?", ALICE);
        await session.until(
          "turn 0 settles",
          (event) => event.type === "turn.settled" && event.data.turnId === "turn_0",
        );
      },
    );

    const whileOpen = afterWait[0]!;
    expect(waitResults(whileOpen).at(-1)).toMatch(
      /1 task is waiting on the person's answer: agent-\S+ \(approval\)/,
    );
    expect(waitResults(whileOpen).at(-1)).not.toContain("still working");
    expect(tasksNotes(whileOpen).at(-1)).toContain(
      'status="waiting_on_person" waitingOn="approval"',
    );
    const followUp = afterFollowUp.at(-1)!;
    const followUpWaits = waitResults(followUp);
    expect(followUpWaits).toHaveLength(2);
    expect(followUpWaits[1]).toContain("No tasks are working.");
    expect(JSON.stringify(followUp)).toContain(
      "was stopped because its pending request went unanswered when the user sent a new message",
    );
    for (const result of followUpWaits) {
      expect(result).not.toContain("still working");
      expect(result).not.toContain("keep the task");
    }
  });

  it("cancels only the waiting subagent on the owner's message while ignoring another principal and preserving healthy parallel tasks", async () => {
    const slowRelease = gate();
    const slowStarted = gate();
    const { events, ran } = await withSession(
      "edge-supersede-parallel-and-bob",
      {
        host: "workflow",
        message: "Start both subagents.",
        model: scriptedModel((_prompt, raw) => {
          const prompt = JSON.stringify(raw);
          const first = JSON.stringify(raw.find((message) => message.role === "user")?.content);
          if (first.includes("CHILD_APPROVAL:")) {
            return prompt.includes('"toolName":"deploy"')
              ? "Child A deployed."
              : [{ toolName: "deploy", toolCallId: "call_child_deploy" }];
          }
          if (first.includes("CHILD_SLOW:")) {
            slowStarted.open();
            return heldReply("Child B finished.", slowRelease.wait);
          }
          if (!prompt.includes('"toolName":"agent"')) {
            return [
              {
                input: { message: "CHILD_APPROVAL: deploy it." },
                toolName: "agent",
                toolCallId: "call_agent_a",
              },
              {
                input: { message: "CHILD_SLOW: keep working." },
                toolName: "agent",
                toolCallId: "call_agent_b",
              },
            ];
          }
          if (prompt.includes("Child B finished.")) return "Healthy child finished.";
          if (prompt.includes("Bob checking in")) return "Replied to Bob.";
          if (prompt.includes("Alice moves on")) return "Moved on.";
          return "Both started.";
        }),
        tools: [{ approval: true, name: "deploy" }],
      },
      async (session) => {
        await session.until(
          "relayed approval opened",
          (event) => event.type === "interaction.opened",
        );
        await waitForOwnerGate(slowStarted.wait, "healthy child start", session.events);
        await session.send("Bob checking in", BOB);
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(ofType(session.events(), "task.ended")).toEqual([]);
        expect(ofType(session.events(), "interaction.settled")).toEqual([]);

        await session.send("Alice moves on", ALICE);
        await session.until("waiting subagent stopped", (event) => event.type === "task.ended");
        expect(ofType(session.events(), "task.ended")).toHaveLength(1);
        expect(ofType(session.events(), "task.ended")[0]?.data).toMatchObject({
          outcome: "cancelled",
          reason: "superseded-by-message",
        });

        slowRelease.open();
        await session.until(
          "turn 0 settles after healthy child",
          (event) => event.type === "turn.settled" && event.data.turnId === "turn_0",
        );
        await session.until(
          "Bob's queued turn settles",
          (event) => event.type === "turn.settled" && event.data.turnId === "turn_1",
        );
      },
    );

    expect(ran).toEqual([]);
    expect(ofType(events, "task.ended")).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          outcome: "cancelled",
          reason: "superseded-by-message",
        }),
      }),
    ]);
    expect(
      ofType(events, "call.settled").find((event) => event.data.callId === "call_agent_b")?.data,
    ).toMatchObject({ outcome: "completed", output: "Child B finished." });
    expect(turnOutcomes(events)).toEqual(["turn_0:completed", "turn_1:completed"]);
  });

  it("does not stop a subagent task when the same delivery answers its approval alongside a message", async () => {
    const { events, ran } = await withSession(
      "edge-answer-with-message-keeps-task",
      {
        host: "workflow",
        message: "Delegate the deploy.",
        model: delegatedDeploy(),
        tools: [{ approval: true, name: "deploy" }],
      },
      async (session) => {
        await session.next("relayed approval pause");
        await session.answer(session.approvals()[0]!, "approve", ALICE, {
          message: "Also note the release.",
        });
        await session.until(
          "turn 0 settles",
          (event) => event.type === "turn.settled" && event.data.turnId === "turn_0",
        );
      },
    );

    expect(ran).toEqual(["deploy"]);
    expect(ofType(events, "interaction.settled").map((event) => event.data.outcome)).toEqual([
      "accepted",
    ]);
    expect(ofType(events, "task.ended")).toEqual([]);
    expect(
      ofType(events, "call.settled").find((event) => event.data.callId === "call_agent")?.data,
    ).toMatchObject({ outcome: "completed", output: "Child deployed." });
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
  });

  it("stops a waiting subagent and delivers the context note even when the follow-up message uses turnPolicy queue", async () => {
    const seenPrompts: string[] = [];
    const { events, ran } = await withSession(
      "edge-supersede-queue-policy",
      {
        host: "workflow",
        message: "Delegate the deploy.",
        model: scriptedModel((_prompt, raw) => {
          const prompt = JSON.stringify(raw);
          const first = JSON.stringify(raw.find((message) => message.role === "user")?.content);
          if (first.includes("CHILD:")) {
            return prompt.includes('"toolName":"deploy"')
              ? "Child deployed."
              : [{ toolName: "deploy", toolCallId: "call_child_deploy" }];
          }
          seenPrompts.push(prompt);
          if (prompt.includes("Skip the deploy and say hello.")) return "Hello!";
          if (!prompt.includes('"toolName":"agent"')) {
            return [
              {
                input: { message: "CHILD: deploy it." },
                toolName: "agent",
                toolCallId: "call_agent",
              },
            ];
          }
          if (!prompt.includes('"toolName":"eve__task_wait"')) {
            return [{ input: {}, toolName: "eve__task_wait", toolCallId: "call_wait" }];
          }
          return "Waiting.";
        }),
        tools: [{ approval: true, name: "deploy" }],
      },
      async (session) => {
        await session.until(
          "relayed approval opened",
          (event) => event.type === "interaction.opened",
        );
        await session.send("Skip the deploy and say hello.", ALICE, { turnPolicy: "queue" });
        await session.until(
          "turn 0 settles",
          (event) => event.type === "turn.settled" && event.data.turnId === "turn_0",
        );
      },
    );

    expect(ran).toEqual([]);
    expect(ofType(events, "task.ended")).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ outcome: "cancelled", reason: "superseded-by-message" }),
      }),
    ]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
    expect(
      seenPrompts.some((prompt) =>
        prompt.includes("went unanswered when the user sent a new message"),
      ),
    ).toBe(true);
  });

  it("does not stop a subagent waiting on its own approval when a typed reply answers an older parent approval", async () => {
    const childGate = gate();
    const { events, ran } = await withSession(
      "edge-parent-older-prompt-typed-approve",
      {
        host: "workflow",
        message: "Start child and run parent gated tool.",
        model: scriptedModel((_prompt, raw) => {
          const prompt = JSON.stringify(raw);
          const first = JSON.stringify(raw.find((message) => message.role === "user")?.content);
          if (first.includes("CHILD:")) {
            if (prompt.includes('"toolName":"child_deploy"')) return "Child deployed.";
            return {
              stream: new ReadableStream({
                async start(controller) {
                  await childGate.wait;
                  controller.enqueue({ type: "stream-start", warnings: [] });
                  controller.enqueue({
                    input: "{}",
                    toolCallId: "call_child_deploy",
                    toolName: "child_deploy",
                    type: "tool-call",
                  });
                  controller.enqueue({
                    finishReason: { raw: undefined, unified: "tool-calls" },
                    type: "finish",
                    usage,
                  });
                  controller.close();
                },
              }) as StreamResult["stream"],
            };
          }
          if (!prompt.includes('"toolName":"agent"')) {
            return [
              {
                input: { message: "CHILD: wait then deploy." },
                toolName: "agent",
                toolCallId: "call_agent",
              },
            ];
          }
          if (!prompt.includes('"toolName":"parent_deploy"')) {
            return [{ input: {}, toolName: "parent_deploy", toolCallId: "call_parent_deploy" }];
          }
          return "Both deployed.";
        }),
        tools: [
          { approval: true, name: "parent_deploy" },
          { approval: true, name: "child_deploy" },
        ],
      },
      async (session) => {
        await session.until(
          "parent approval opened",
          (event) =>
            event.type === "interaction.opened" &&
            event.data.origin === undefined &&
            event.data.request.kind === "approval",
        );
        childGate.open();
        await session.until(
          "child approval opened",
          (event) =>
            event.type === "interaction.opened" && event.data.origin?.call?.name === "child_deploy",
        );
        await session.send("approve", ALICE);
        await session.until(
          "parent approval accepted",
          (event) => event.type === "interaction.settled" && event.data.outcome === "accepted",
        );
        expect(ofType(session.events(), "task.ended")).toEqual([]);
        const childApproval = ofType(session.events(), "interaction.opened").find(
          (event) => event.data.origin?.call?.name === "child_deploy",
        )!.data.interactionId;
        await session.answer(childApproval, "approve", ALICE);
        await session.until(
          "turn 0 settles",
          (event) => event.type === "turn.settled" && event.data.turnId === "turn_0",
        );
      },
    );

    expect(ran).toEqual(["parent_deploy", "child_deploy"]);
    expect(ofType(events, "task.ended")).toEqual([]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
  });

  it("does not stop a subagent whose approval opens at the step boundary after the user's steering message arrived", async () => {
    const releaseParent = gate();
    const childGate = gate();
    const { events, ran } = await withSession(
      "edge-message-before-relayed-prompt",
      {
        host: "workflow",
        message: "Start child and stream a reply.",
        model: scriptedModel((_prompt, raw) => {
          const prompt = JSON.stringify(raw);
          const first = JSON.stringify(raw.find((message) => message.role === "user")?.content);
          if (first.includes("CHILD:")) {
            if (prompt.includes('"toolName":"deploy"')) return "Child deployed.";
            return {
              stream: new ReadableStream({
                async start(controller) {
                  await childGate.wait;
                  controller.enqueue({ type: "stream-start", warnings: [] });
                  controller.enqueue({
                    input: "{}",
                    toolCallId: "call_child_deploy",
                    toolName: "deploy",
                    type: "tool-call",
                  });
                  controller.enqueue({
                    finishReason: { raw: undefined, unified: "tool-calls" },
                    type: "finish",
                    usage,
                  });
                  controller.close();
                },
              }) as StreamResult["stream"],
            };
          }
          if (!prompt.includes('"toolName":"agent"')) {
            return [
              {
                input: { message: "CHILD: deploy when ready." },
                toolName: "agent",
                toolCallId: "call_agent",
              },
            ];
          }
          if (prompt.includes("Child deployed.")) return "All done.";
          if (prompt.includes("Also note X")) return "Noted X.";
          return heldReply("Streaming parent update.", releaseParent.wait, "Working...");
        }),
        tools: [{ approval: true, name: "deploy" }],
      },
      async (session) => {
        try {
          await session.until(
            "parent streaming",
            (event) => event.type === "content.delta" && event.data.delta.includes("Working..."),
          );
          await session.send("Also note X", ALICE);
          childGate.open();
          const world = await getWorld();
          await vi.waitFor(
            async () => {
              const { data } = await world.events.list({
                runId: session.runId,
                resolveData: "all",
                pagination: { limit: 25, sortOrder: "desc" },
              });
              for (const event of data) {
                if (event.eventType !== "hook_received") continue;
                const payload = (await hydrateStepReturnValue(
                  event.eventData.payload,
                  session.runId,
                  undefined,
                )) as WorkflowToolRunMessage | WorkflowToolRunMessageBatch | undefined;
                const messages = payload?.kind === "workflow-batch" ? payload.messages : [payload];
                if (
                  messages.some(
                    (message) =>
                      message?.kind === "request" &&
                      message.request.kind === "relay" &&
                      message.request.event.events.some(
                        (entry) =>
                          entry.type === "interaction.opened" &&
                          entry.data.request.kind === "approval",
                      ),
                  )
                )
                  return;
              }
              throw new Error("Child approval has not reached the parent inbox.");
            },
            { timeout: 10_000 },
          );
        } finally {
          childGate.open();
          releaseParent.open();
        }
        await session.until(
          "child approval opened",
          (event) => event.type === "interaction.opened",
        );
        const isSteeringReply = (event: SessionStreamEvent) =>
          event.type === "content.completed" && event.data.value === "Noted X.";
        if (!session.events().some(isSteeringReply)) {
          await session.until("parent replied to steering note", isSteeringReply);
        }
        expect(ofType(session.events(), "task.ended")).toEqual([]);
        await session.answer(session.approvals()[0]!, "approve", ALICE);
        await session.until(
          "turn 0 settles",
          (event) => event.type === "turn.settled" && event.data.turnId === "turn_0",
        );
      },
    );

    expect(ran).toEqual(["deploy"]);
    expect(ofType(events, "task.ended")).toEqual([]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
  });

  it("stops a multi-approval subagent when one approval was answered earlier and the rest are ignored on a later message", async () => {
    const { events, ran } = await withSession(
      "edge-supersede-multi-approval-subagent",
      {
        host: "workflow",
        message: "Kick off the two-approval subagent.",
        model: scriptedModel((_prompt, raw) => {
          const prompt = JSON.stringify(raw);
          const first = JSON.stringify(raw.find((message) => message.role === "user")?.content);
          if (first.includes("CHILD:")) {
            return prompt.includes('"toolName":"deploy"')
              ? "Child finished."
              : [
                  { toolName: "deploy", toolCallId: "call_child_deploy" },
                  { toolName: "publish", toolCallId: "call_child_publish" },
                ];
          }
          if (!prompt.includes('"toolName":"agent"')) {
            return [
              {
                input: { message: "CHILD: deploy and publish." },
                toolName: "agent",
                toolCallId: "call_agent",
              },
            ];
          }
          if (prompt.includes("Next check.")) return "Next check done.";
          if (prompt.includes("Skip the rest and check status.")) return "Status is green.";
          return "Started the release check.";
        }),
        tools: [
          { approval: true, name: "deploy" },
          { approval: true, name: "publish" },
        ],
      },
      async (session) => {
        let opened = 0;
        await session.until(
          "both relayed approvals opened",
          (event) => event.type === "interaction.opened" && ++opened >= 2,
        );
        const [firstApproval] = session.approvals();
        await session.answer(firstApproval!, "approve", ALICE);
        await session.until(
          "first approval response admitted",
          (event) => event.type === "response.admitted",
        );
        await session.send("Skip the rest and check status.", ALICE);
        await session.until(
          "turn 0 settles",
          (event) => event.type === "turn.settled" && event.data.turnId === "turn_0",
        );
        await session.send("Next check.", ALICE);
        await session.until(
          "turn 1 settles",
          (event) => event.type === "turn.settled" && event.data.turnId === "turn_1",
        );
      },
    );

    expect(ran).toEqual([]);
    expect(ofType(events, "interaction.settled")).toHaveLength(2);
    expect(
      ofType(events, "interaction.settled").every(
        (event) =>
          event.data.outcome === "withdrawn" && event.data.reason === "superseded-by-message",
      ),
    ).toBe(true);
    expect(ofType(events, "task.ended")).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ outcome: "cancelled", reason: "superseded-by-message" }),
      }),
    ]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed", "turn_1:completed"]);
  });

  it("stops a subagent waiting on a relayed options-only question when the user moves on", async () => {
    const { events } = await withSession(
      "edge-supersede-relayed-question",
      {
        host: "workflow",
        message: "Ask via subagent.",
        model: scriptedModel((_prompt, raw) => {
          const prompt = JSON.stringify(raw);
          const first = JSON.stringify(raw.find((message) => message.role === "user")?.content);
          if (first.includes("CHILD:")) {
            return prompt.includes('"toolName":"confirm_apply"')
              ? "Child done."
              : [{ input: { service: "web" }, toolName: "confirm_apply", toolCallId: "call_ask" }];
          }
          if (!prompt.includes('"toolName":"agent"')) {
            return [
              {
                input: { message: "CHILD: ask to apply." },
                toolName: "agent",
                toolCallId: "call_agent",
              },
            ];
          }
          if (prompt.includes("Never mind, just say ok.")) return "OK.";
          return "Started question subagent.";
        }),
        tools: [{ name: "confirm_apply", workflow: answerWithResponderWorkflow }],
      },
      async (session) => {
        await session.until(
          "relayed question opened",
          (event) => event.type === "interaction.opened" && event.data.request.kind === "question",
        );
        await session.send("Never mind, just say ok.", ALICE);
        await session.until(
          "turn 0 settles",
          (event) => event.type === "turn.settled" && event.data.turnId === "turn_0",
        );
      },
    );

    expect(ofType(events, "interaction.settled")).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ outcome: "withdrawn", reason: "superseded-by-message" }),
      }),
    ]);
    expect(ofType(events, "task.ended")).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ outcome: "cancelled", reason: "superseded-by-message" }),
      }),
    ]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
  });

  it("does not stop a waiting subagent when channel deliver drops the message", async () => {
    let sawIgnored = false;
    const filteringChannel = defineChannel({
      deliver(payload) {
        if (payload.message === "IGNORE_ME") {
          sawIgnored = true;
          return {};
        }
        return undefined;
      },
      routes: [POST("/messages", async () => new Response(null, { status: 204 }))],
    });
    const { events, ran } = await withSession(
      "edge-adapter-ignored-keeps-subagent",
      {
        channel: filteringChannel,
        host: "workflow",
        message: "Delegate the deploy.",
        model: delegatedDeploy(),
        tools: [{ approval: true, name: "deploy" }],
      },
      async (session) => {
        await session.until(
          "relayed approval opened",
          (event) => event.type === "interaction.opened",
        );
        await session.send("IGNORE_ME", ALICE);
        await vi.waitFor(() => expect(sawIgnored).toBe(true), { timeout: 10_000 });
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(ofType(session.events(), "task.ended")).toEqual([]);
        expect(ofType(session.events(), "interaction.settled")).toEqual([]);
        await session.answer(session.approvals()[0]!, "approve", ALICE);
        await session.until(
          "turn 0 settles",
          (event) => event.type === "turn.settled" && event.data.turnId === "turn_0",
        );
      },
    );

    expect(ran).toEqual(["deploy"]);
    expect(ofType(events, "task.ended")).toEqual([]);
    expect(ofType(events, "interaction.settled").map((event) => event.data.outcome)).toEqual([
      "accepted",
    ]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
  });

  it("settles the turn when a follow-up step retries after superseding a waiting subagent", async () => {
    let sawTaskEnded = false;
    let injectedRetry = false;
    let retryPrompt = "";
    const getWriter = WritableStream.prototype.getWriter;
    const decoder = new TextDecoder();
    const writerSpy = vi.spyOn(WritableStream.prototype, "getWriter").mockImplementation(function (
      this: WritableStream<Uint8Array>,
    ) {
      const writer = getWriter.call(this);
      const write = writer.write.bind(writer);
      writer.write = async (chunk) => {
        const text = chunk instanceof Uint8Array ? decoder.decode(chunk) : String(chunk);
        if (sawTaskEnded && !injectedRetry && text.includes('"model.requested"')) {
          injectedRetry = true;
          throw new Error("Transient session stream write failure");
        }
        const written = await write(chunk);
        if (text.includes('"task.ended"') && text.includes('"superseded-by-message"')) {
          sawTaskEnded = true;
        }
        return written;
      };
      return writer;
    });
    try {
      const { events, ran } = await withSession(
        "edge-supersede-retry-reconciles-task-table",
        {
          host: "workflow",
          message: "Delegate the deploy.",
          model: scriptedModel((_prompt, raw) => {
            const prompt = JSON.stringify(raw);
            const first = JSON.stringify(raw.find((message) => message.role === "user")?.content);
            if (first.includes("CHILD:")) {
              return prompt.includes('"toolName":"deploy"')
                ? "Child deployed."
                : [{ toolName: "deploy", toolCallId: "call_child_deploy" }];
            }
            if (!prompt.includes('"toolName":"agent"')) {
              return [
                {
                  input: { message: "CHILD: run deploy." },
                  toolName: "agent",
                  toolCallId: "call_agent",
                },
              ];
            }
            if (prompt.includes("Next turn check.")) return "Next turn ok.";
            if (prompt.includes("Skip deploy and check status.")) {
              retryPrompt = prompt;
              return "Status is green.";
            }
            return "Started the deploy subagent.";
          }),
          tools: [{ approval: true, name: "deploy" }],
        },
        async (session) => {
          await session.until(
            "relayed approval opened",
            (event) => event.type === "interaction.opened",
          );
          await session.send("Skip deploy and check status.", ALICE);
          await session.until(
            "turn 0 settles after retry",
            (event) => event.type === "turn.settled" && event.data.turnId === "turn_0",
          );
          await session.send("Next turn check.", ALICE);
          await session.until(
            "turn 1 settles",
            (event) => event.type === "turn.settled" && event.data.turnId === "turn_1",
          );
        },
      );

      expect(injectedRetry).toBe(true);
      expect(retryPrompt).toContain("was stopped because its pending request went unanswered");
      expect(ran).toEqual([]);
      expect(ofType(events, "interaction.settled")).toHaveLength(1);
      expect(ofType(events, "task.ended")).toHaveLength(1);
      expect(
        ofType(events, "call.settled").filter((event) => event.data.callId === "call_agent"),
      ).toHaveLength(1);
      expect(turnOutcomes(events)).toEqual(["turn_0:completed", "turn_1:completed"]);
    } finally {
      writerSpy.mockRestore();
    }
  });

  const twoDelegatedDeploys = () =>
    scriptedModel((_prompt, raw) => {
      const prompt = JSON.stringify(raw);
      const called = (tool: string) => prompt.includes(`"toolName":"${tool}"`);
      const first = raw.find((message) => message.role === "user");
      if (JSON.stringify(first?.content).includes("CHILD:")) {
        return called("deploy")
          ? "Child deployed."
          : [{ toolName: "deploy", toolCallId: "call_child_deploy" }];
      }
      if (!called("agent"))
        return [
          { input: { message: "CHILD: deploy a." }, toolName: "agent", toolCallId: "call_a" },
          { input: { message: "CHILD: deploy b." }, toolName: "agent", toolCallId: "call_b" },
        ];
      const reported = prompt.split("Child deployed.").length - 1;
      const waits = prompt.split('"toolName":"eve__task_wait"').length - 1;
      if (reported < 2)
        return [{ input: {}, toolName: "eve__task_wait", toolCallId: `call_wait_${waits}` }];
      return "Both children are done.";
    });

  it("forwards one payload's answers to each child that asked, each under its own stable receipt", async () => {
    const receipts = observeReceipts();
    const ranIn: string[] = [];
    let deliveryId = "";
    const { events, ran } = await withSession(
      "edge-children-share-one-answer",
      {
        hooks: receipts.hooks,
        message: "Delegate both deploys.",
        model: twoDelegatedDeploys(),
        tools: [
          {
            approval: true,
            execute: (_input, ctx) => void ranIn.push(ctx.session.id),
            name: "deploy",
          },
        ],
      },
      async (session) => {
        let opened = 0;
        await session.until(
          "both relayed approvals",
          (event) => event.type === "interaction.opened" && ++opened === 2,
        );
        deliveryId = await session.answer(session.approvals(), "approve", ALICE, {
          state: { responder: "U_ALICE" },
        });
        await session.until(
          "the parent's turn",
          (event) => event.type === "turn.settled" && event.data.turnId === "turn_0",
        );
        for (const child of childSessions(session.events())) {
          const inbox = sessionInboxHookToken(sessionCommandHookToken(child));
          for (const { data } of receipts.of(child, "response.submitted"))
            await resumeRoutedHook(inbox, {
              auth: ALICE,
              deliveryMetadata: [
                {
                  channelKind: "http",
                  channelName: "test",
                  deliveryId: data.deliveryId as string,
                  payloadIndex: 0,
                },
              ],
              kind: "deliver",
              payloads: [
                {
                  answers: [{ interactionId: data.interactionId as string, optionId: "approve" }],
                },
              ],
            });
          await resumeRoutedHook(inbox, {
            auth: ALICE,
            deliveryId: `probe_${child}`,
            kind: "cancel",
          });
        }
        await vi.waitFor(
          () =>
            expect(
              receipts.seen.filter(
                ({ data, type }) =>
                  type === "delivery.settled" && String(data.deliveryId).startsWith("probe_"),
              ),
            ).toHaveLength(2),
          { timeout: 20_000 },
        );
      },
    );

    expect(ran).toEqual(["deploy", "deploy"]);
    const children = childSessions(events);
    expect(children).toHaveLength(2);
    expect(ranIn.toSorted()).toEqual(children.toSorted());
    const answeredIn = children.map((child) =>
      receipts
        .of(child, "delivery.admitted")
        .map(({ data }) => data.deliveryId as string)
        .filter((id) => id.startsWith(deliveryId)),
    );
    expect(answeredIn.toSorted()).toEqual([[deliveryId], [`${deliveryId}_forwarded_1`]]);
    for (const child of children) {
      const [answer] = receipts.of(child, "response.submitted");
      expect(receipts.of(child, "response.submitted")).toHaveLength(1);
      expect(receipts.of(child, "response.settled").map(({ data }) => data)).toEqual([
        { outcome: "applied", responseId: answer!.data.responseId },
      ]);
      expect(
        receipts
          .of(child, "delivery.settled")
          .find(({ data }) => data.deliveryId === answer!.data.deliveryId)?.data,
      ).toMatchObject({ outcome: "handled" });
    }
    expect(ofType(events, "interaction.settled").map((event) => event.data.outcome)).toEqual([
      "accepted",
      "accepted",
    ]);
    for (const callId of ["call_a", "call_b"])
      expect(
        ofType(events, "call.settled").find((event) => event.data.callId === callId)?.data,
      ).toMatchObject({ outcome: "completed", output: "Child deployed." });
  });

  it("credits a child's refusal of its share to the answer it came from, not a later one", async () => {
    let prompts: string[] = [];
    let bobAnswer = "";
    let aliceAnswer = "";
    const { events, ran } = await withSession(
      "edge-children-share-refused",
      {
        message: "Delegate both deploys.",
        model: twoDelegatedDeploys(),
        tools: [{ approval: true, name: "deploy" }],
      },
      async (session) => {
        let opened = 0;
        await session.until(
          "both relayed approvals",
          (event) => event.type === "interaction.opened" && ++opened === 2,
        );
        prompts = session.approvals();
        bobAnswer = await session.answer(prompts, "approve", BOB, {
          state: { responder: "U_BOB" },
        });
        aliceAnswer = await session.answer(prompts, "approve", ALICE, {
          state: { responder: "U_ALICE" },
        });
        await session.until(
          "the parent's turn",
          (event) => event.type === "turn.settled" && event.data.turnId === "turn_0",
        );
      },
    );

    expect(ran).toEqual(["deploy", "deploy"]);
    const settled = new Map(
      ofType(events, "response.settled").map(({ data }) => [data.responseId, data.outcome]),
    );
    const answeredBy = new Map([
      [bobAnswer, "bob"],
      [aliceAnswer, "alice"],
    ]);
    const [a, b] = prompts;
    expect(
      ofType(events, "response.submitted")
        .map(({ data }) => [
          answeredBy.get(data.deliveryId),
          data.interactionId === a ? "a" : data.interactionId === b ? "b" : data.interactionId,
          settled.get(data.responseId),
        ])
        .toSorted(),
    ).toEqual([
      ["alice", "a", "applied"],
      ["alice", "b", "applied"],
      ["bob", "a", "refused"],
      ["bob", "b", "refused"],
    ]);
  });

  it("reports a child cancelled on its own as a failed task instead of an empty completed result", async () => {
    let parentRead = "";
    const model = scriptedModel((_prompt, raw) => {
      const prompt = JSON.stringify(raw);
      const called = (tool: string) => prompt.includes(`"toolName":"${tool}"`);
      const first = raw.find((message) => message.role === "user");
      if (JSON.stringify(first?.content).includes("CHILD:"))
        return called("deploy")
          ? "Child deployed."
          : [{ toolName: "deploy", toolCallId: "call_child_deploy" }];
      if (!called("agent"))
        return [
          { input: { message: "CHILD: deploy a." }, toolName: "agent", toolCallId: "call_a" },
        ];
      const taskResult = raw
        .filter((message) => message.role === "user")
        .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
        .find(
          (part): part is { readonly text: string; readonly type: "text" } =>
            part.type === "text" && part.text.includes("<task_result "),
        )?.text;
      if (taskResult === undefined) {
        const waits = prompt.split('"toolName":"eve__task_wait"').length - 1;
        return [{ input: {}, toolName: "eve__task_wait", toolCallId: `call_wait_${waits}` }];
      }
      parentRead = taskResult;
      return "Reported.";
    });
    const { events, ran } = await withSession(
      "edge-child-cancelled-alone",
      { message: "Delegate the deploy.", model, tools: [{ approval: true, name: "deploy" }] },
      async (session) => {
        await session.until("relayed approval", (event) => event.type === "interaction.opened");
        const [child] = childSessions(session.events());
        await resumeRoutedHook(sessionInboxHookToken(sessionCommandHookToken(child!)), {
          auth: ALICE,
          deliveryId: "cancel_child",
          kind: "cancel",
        });
        await session.until("parent settles", (event) => event.type === "turn.settled");
      },
    );

    expect(ran).toEqual([]);
    expect(parentRead).toContain('status="failed"');
    expect(parentRead).toContain("cancelled before it finished");
    expect(
      ofType(events, "call.settled").find((event) => event.data.callId === "call_a")?.data,
    ).toMatchObject({ outcome: "failed" });
    expect(ofType(events, "task.ended").map((event) => event.data.outcome)).toEqual(["failed"]);
    expect(ofType(events, "interaction.settled").map((event) => event.data.outcome)).toEqual([
      "interrupted",
    ]);
  });

  it("keeps another principal's typed answer out of the turn that relays a child's prompt", async () => {
    const seen: (readonly [string, string, unknown])[] = [];
    const { events, ran } = await withSession(
      "edge-child-foreign-typed-answer",
      {
        hooks: {
          observe: defineHook({
            events: {
              "delivery.consumed"(event, ctx) {
                const text = event.data.parts.find((part) => part.kind === "text")?.text;
                if (text === undefined || text.includes("CHILD:")) return;
                seen.push([text, event.data.turnId, ctx.session.auth.current?.principalId]);
              },
            },
          }),
        },
        message: "Delegate the deploy.",
        model: scriptedModel((_prompt, raw) => {
          const prompt = JSON.stringify(raw);
          const called = (tool: string) => prompt.includes(`"toolName":"${tool}"`);
          const first = raw.find((message) => message.role === "user");
          if (JSON.stringify(first?.content).includes("CHILD:")) {
            return called("deploy")
              ? "Child deployed."
              : [{ toolName: "deploy", toolCallId: "call_child_deploy" }];
          }
          if (!called("agent"))
            return [
              {
                input: { message: "CHILD: deploy it." },
                toolName: "agent",
                toolCallId: "call_agent",
              },
            ];
          if (!called("eve__task_wait"))
            return [{ input: {}, toolName: "eve__task_wait", toolCallId: "call_wait" }];
          return "The child is done.";
        }),
        tools: [{ allowOtherResponders: true, approval: true, name: "deploy" }],
      },
      async (session) => {
        await session.next("relayed approval pause");
        await session.send("1", BOB);
        await session.send("approve");
        await session.until(
          "Alice's answer runs the child's call",
          (event) => event.type === "turn.settled" && event.data.turnId === "turn_0",
        );
        expect(seen).toEqual([
          ["Delegate the deploy.", "turn_0", "alice"],
          ["approve", "turn_0", "alice"],
        ]);
        await session.next("Bob's turn");
      },
    );

    expect(ran).toEqual(["deploy"]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed", "turn_1:completed"]);
    expect(seen).toEqual([
      ["Delegate the deploy.", "turn_0", "alice"],
      ["approve", "turn_0", "alice"],
      ["1", "turn_1", "bob"],
    ]);
  });

  it("tells the person work is underway while a child works, then reports its result", async () => {
    const childWorks = gate();
    const blocks = new Set<string>();
    const { events } = await withSession(
      "edge-child-underway",
      {
        message: "Delegate the deploy; no need to wait on it.",
        model: scriptedModel((_prompt, raw) => {
          const prompt = JSON.stringify(raw);
          if (prompt.includes("If the person should hear from you now")) blocks.add("person");
          if (prompt.includes("Only your final reply reaches your caller")) blocks.add("caller");
          const first = raw.find((message) => message.role === "user");
          if (JSON.stringify(first?.content).includes("CHILD:"))
            return heldReply("Child deployed.", childWorks.wait);
          if (!prompt.includes('"toolName":"agent"'))
            return [
              {
                input: { message: "CHILD: deploy it." },
                toolName: "agent",
                toolCallId: "call_agent",
              },
            ];
          if (!prompt.includes("The deploy is underway.")) return "The deploy is underway.";
          return "The deploy is done.";
        }),
        tools: [],
      },
      async (session) => {
        await session.until(
          "underway",
          (event) => event.type === "content.completed" && event.data.kind === "text",
        );
        childWorks.open();
        await session.until("done", (event) => event.type === "turn.settled");
      },
    );

    expect(
      ofType(events, "content.completed").flatMap((event) =>
        event.data.kind === "text" ? [[event.data.value, event.data.phase]] : [],
      ),
    ).toEqual([
      ["The deploy is underway.", "reply"],
      ["The deploy is done.", "reply"],
    ]);
    expect([...blocks]).toEqual(["person"]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
  });
  it("stops a working task when the conversation is cleared, and its result never arrives", async () => {
    const never = gate();
    const prompts: string[] = [];
    const { events } = await withSession(
      "edge-clear-working-task",
      {
        message: "Delegate the deploy; no need to wait on it.",
        model: scriptedModel((_prompt, raw) => {
          const prompt = JSON.stringify(raw);
          const first = raw.find((message) => message.role === "user");
          if (JSON.stringify(first?.content).includes("CHILD:"))
            return heldReply("Child deployed.", never.wait);
          prompts.push(prompt);
          if (prompt.includes("What now?")) return "Starting fresh.";
          if (!prompt.includes('"toolName":"agent"'))
            return [
              {
                input: { message: "CHILD: deploy it." },
                toolName: "agent",
                toolCallId: "call_agent",
              },
            ];
          return "The deploy is underway.";
        }),
        tools: [],
      },
      async (session) => {
        await session.until(
          "underway",
          (event) => event.type === "content.completed" && event.data.kind === "text",
        );
        await session.control("clear");
        await session.until("cleared", (event) => event.type === "context.settled");
        await session.send("What now?");
        await session.next("next turn");
      },
    );

    const [ended] = ofType(events, "task.ended");
    expect(ended?.data).toMatchObject({ outcome: "cancelled", reason: "turn-cancelled" });
    expect(turnOutcomes(events)).toEqual(["turn_0:cancelled", "turn_1:completed"]);
    const last = prompts.at(-1)!;
    expect(last).not.toContain("call_agent");
    expect(last).not.toContain(ended!.data.taskId);
  });
  it("drops a finished task's unread result when the conversation is cleared", async () => {
    const never = gate();
    const childReplied = gate();
    const prompts: string[] = [];
    const { events } = await withSession(
      "edge-clear-unread-task-result",
      {
        message: "Delegate the deploy, then keep talking.",
        model: scriptedModel((_prompt, raw) => {
          const prompt = JSON.stringify(raw);
          const first = raw.find((message) => message.role === "user");
          if (JSON.stringify(first?.content).includes("CHILD:")) {
            childReplied.open();
            return "Child deployed.";
          }
          prompts.push(prompt);
          if (prompt.includes("What now?")) return "Starting fresh.";
          if (!prompt.includes('"toolName":"agent"'))
            return [
              {
                input: { message: "CHILD: deploy it." },
                toolName: "agent",
                toolCallId: "call_agent",
              },
            ];
          return heldReply("Still", never.wait, "going");
        }),
        tools: [],
      },
      async (session) => {
        await session.until("generating", (event) => event.type === "content.delta");
        await waitForOwnerGate(childReplied.wait, "child reply", session.events);
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        await session.control("clear");
        await session.until("cleared", (event) => event.type === "context.settled");
        await session.send("What now?");
        await session.next("next turn");
      },
    );

    expect(turnOutcomes(events)).toEqual(["turn_0:cancelled", "turn_1:completed"]);
    expect(prompts.at(-1)).not.toContain("Child deployed.");
  });
});

describe("deliveries a child session reads", () => {
  it("are linked to the parent call each serves, a follow-up's own call included", async () => {
    let childEvents: SessionStreamEvent[] = [];
    const { events } = await withSession(
      "edge-child-callers",
      {
        message: "Ask the child twice.",
        model: scriptedModel((_prompt, raw) => {
          const prompt = JSON.stringify(raw);
          const called = (callId: string) => prompt.includes(`"toolCallId":"${callId}"`);
          const first = raw.find((message) => message.role === "user");
          if (JSON.stringify(first?.content).includes("CHILD:")) {
            const last = raw.findLast((message) => message.role === "user");
            return JSON.stringify(last?.content).includes("second") ? "Child two." : "Child one.";
          }
          if (!called("call_one"))
            return [
              { input: { message: "CHILD: first" }, toolName: "agent", toolCallId: "call_one" },
            ];
          if (!called("call_wait_one"))
            return [{ input: {}, toolName: "eve__task_wait", toolCallId: "call_wait_one" }];
          const taskId = /Started task ([\w-]+)/u.exec(prompt)?.[1];
          if (!called("call_two"))
            return [
              {
                input: { message: "CHILD: second", taskId },
                toolName: "agent",
                toolCallId: "call_two",
              },
            ];
          if (!called("call_wait_two"))
            return [{ input: {}, toolName: "eve__task_wait", toolCallId: "call_wait_two" }];
          return "Both done.";
        }),
        tools: [],
      },
      async (session) => {
        await session.until("done", (event) => event.type === "turn.settled");
        const [opened] = ofType(session.events(), "child.opened");
        const read = readSessionEventHistory(opened!.data.sessionId).getReader();
        for (let next = await read.read(); !next.done; next = await read.read())
          childEvents.push(next.value);
      },
    );

    const [opened] = ofType(events, "child.opened");
    expect(ofType(events, "child.opened")).toHaveLength(1);
    expect(ofType(events, "child.sent").map((event) => event.data)).toEqual(
      ofType(childEvents, "delivery.admitted").map((event, index) => ({
        callId: ["call_one", "call_two"][index],
        childDeliveryId: event.data.deliveryId,
        sessionId: opened!.data.sessionId,
      })),
    );
    expect(ofType(childEvents, "delivery.admitted")).toHaveLength(2);
  });

  it("replies to the latest forwarded caller when a cancel leaves its queued message unread", async () => {
    const name = "edge-cancel-unread-forward";
    const { events } = await withSession(
      name,
      {
        host: "workflow",
        message: "Review the release notes.",
        parent: {
          callId: "opening",
          rootSessionId: "parent",
          sessionId: "parent",
          turn: { id: "parent-turn", sequence: 1 },
        },
        sessionUsage: ({ window }) => window.inputTokens > 0,
        model: scriptedModel(({ results }) =>
          results.length === 0 ? [{ toolName: "review_notes" }] : "Reviewed.",
        ),
        tools: [{ name: "review_notes" }],
      },
      async (session) => {
        await session.until(
          "continuation prompt",
          (event) => event.type === "interaction.opened" && event.data.request.kind === "budget",
        );
        const receiver = await start(receiveDelegatedResultWorkflow, [`${name}:follow-up:reply`]);
        await session.forward("follow-up", "Also check the changelog.");
        await session.until(
          "follow-up queued",
          (event) =>
            event.type === "delivery.admitted" && event.data.deliveryId !== "delivery-initial",
        );
        await session.control("cancel");
        let cancelled = false;
        await session.until("cancelled", (event) => {
          cancelled ||= event.type === "turn.settled";
          return cancelled && event.meta.endOfLine !== false;
        });
        await expect(receiver.returnValue).resolves.toMatchObject({
          kind: "runtime-action-result",
        });
      },
    );

    const followUp = ofType(events, "delivery.admitted").find(
      (event) => event.data.deliveryId !== "delivery-initial",
    )!.data.deliveryId;
    expect(ofType(events, "delivery.settled").map((event) => event.data)).toContainEqual(
      expect.objectContaining({ deliveryId: followUp, outcome: "ignored" }),
    );
  });
});

describe("controls between turns", () => {
  it.each(["idle", "during a turn"] as const)(
    "fails a command this owner does not know when %s, so its delivery settles",
    async (when) => {
      const release = gate();
      const { events } = await withSession(
        `edge-unknown-command-${when === "idle" ? "idle" : "turn"}`,
        {
          message: "Say hello.",
          model: scriptedModel(({ said }) =>
            said("Still there?")
              ? "Still here."
              : when === "idle"
                ? "Hello."
                : heldReply("Hello.", release.wait, "Hel"),
          ),
          tools: [],
        },
        async (session) => {
          if (when === "idle") await session.next("first");
          else await session.until("generating", (event) => event.type === "content.delta");
          await session.control("from-the-future" as "clear", { turnId: "turn_0" });
          release.open();
          await session.until(
            "unsupported",
            (event) => event.type === "delivery.settled" && event.data.deliveryId === "control_0",
          );
          await session.send("Still there?");
          await session.until(
            "second",
            (event) => event.type === "turn.settled" && event.data.turnId === "turn_1",
          );
        },
      );

      const settled = ofType(events, "delivery.settled").find(
        (event) => event.data.deliveryId === "control_0",
      );
      expect(settled?.data).toEqual({
        deliveryId: "control_0",
        outcome: "failed",
        reason: 'This session does not support the "from-the-future" command.',
      });
      expect(ofType(events, "delivery.admitted")).toContainEqual(
        expect.objectContaining({
          data: expect.objectContaining({
            deliveryId: "control_0",
            source: { control: "from-the-future" },
          }),
        }),
      );
      expect(turnOutcomes(events)).toEqual(["turn_0:completed", "turn_1:completed"]);
    },
  );

  it.each([1, 4])(
    "keeps summary usage when a context.settled hook cancels with %s model calls per step",
    async (modelCallsPerStep) => {
      let summaries = 0;
      let continuedUsage: number | undefined;
      const model = mockModel(({ messages, toolResults, lastUserMessage }) => {
        if (messages.some((message) => message.text.includes("previous checkpoint"))) {
          summaries += 1;
          return {
            text: "Alice's fern has brown tips and dry soil.",
            usage: { inputTokens: 2_000, outputTokens: 300 },
          };
        }
        if (lastUserMessage?.includes("Should Alice water it more?")) {
          if (toolResults.length > 0) throw new Error("The hook must cancel before another call.");
          return {
            toolCalls: [{ name: "check_soil" }],
            usage: { inputTokens: 200_000, outputTokens: 10 },
          };
        }
        return {
          text: "Brown tips can mean underwatering.",
          usage: { inputTokens: 1_000, outputTokens: 10 },
        };
      });
      const { events, ran } = await withSession(
        `edge-summary-hook-cancel-${modelCallsPerStep}`,
        {
          hooks: {
            stop: defineHook({
              events: {
                "context.settled": (event, ctx) => {
                  if (event.data.kind === "compaction" && event.data.outcome === "completed")
                    ctx.cancel();
                },
              },
            }),
          },
          message: "Alice's fern has brown tips.",
          model: toAiSdkLanguageModel(model),
          modelCallsPerStep,
          sessionUsage: ({ window }) => {
            if (window.inputTokens < 203_000) return false;
            continuedUsage = window.inputTokens;
            return true;
          },
          tools: [{ name: "check_soil" }],
        },
        async (session) => {
          await session.next("first reply");
          await session.send("Should Alice water it more?");
          await session.next("cancelled after summary");
          await session.send("Bob asks for the next care steps.");
          await session.until(
            "budget after cancellation",
            (event) => event.type === "interaction.opened" && event.data.request.kind === "budget",
          );
        },
      );

      expect(continuedUsage).toBe(203_000);
      expect(ran).toEqual(["check_soil"]);
      expect(summaries).toBe(1);
      expect(turnOutcomes(events)).toEqual(["turn_0:completed", "turn_1:cancelled"]);
      expect(ofType(events, "context.settled")).toHaveLength(1);
      const [change] = ofType(events, "context.settled");
      expect(change?.data).toMatchObject({ kind: "compaction", outcome: "completed" });
      const summaryRun = ofType(events, "model.requested").find(
        (event) => "changeId" in event.data.owner,
      );
      expect(summaryRun).toBeDefined();
      expect(ofType(events, "usage.recorded").map((event) => event.data)).toContainEqual(
        expect.objectContaining({
          owner: { runId: summaryRun!.data.runId },
          usage: expect.objectContaining({ inputTokens: 2_000, outputTokens: 300 }),
        }),
      );
      expect(viewOfEvents(events).view.usage.total).toMatchObject({
        inputTokens: 203_000,
        outputTokens: 320,
      });
      expect(ofType(events, "session.ended")).toEqual([]);
    },
  );

  it("clears the conversation so the next turn's model reads only the new message", async () => {
    const prompts: number[] = [];
    const { events } = await withSession(
      "edge-clear",
      {
        message: "Remember the number 42.",
        model: scriptedModel(({ users }) => {
          prompts.push(users);
          return "Noted.";
        }),
        tools: [],
      },
      async (session) => {
        await session.next("first");
        await session.control("clear");
        await session.until("cleared", (event) => event.type === "context.settled");
        await session.send("What number?");
        await session.next("second");
      },
    );

    expect(prompts).toEqual([1, 1]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed", "turn_1:completed"]);
  });

  it("cancels a turn still generating when the conversation is cleared", async () => {
    const never = gate();
    const prompts: number[] = [];
    const { events } = await withSession(
      "edge-clear-running-turn",
      {
        message: "Write a long story.",
        model: scriptedModel(({ said, users }) => {
          prompts.push(users);
          return said("What now?") ? "Fresh start." : heldReply("Once upon", never.wait, "a");
        }),
        tools: [],
      },
      async (session) => {
        await session.until("generating", (event) => event.type === "content.delta");
        await session.control("clear");
        await session.until("cleared", (event) => event.type === "context.settled");
        await session.send("What now?");
        await session.next("next turn");
      },
    );

    expect(prompts).toEqual([1, 1]);
    expect(turnOutcomes(events)).toEqual(["turn_0:cancelled", "turn_1:completed"]);
  });

  it("compacts between turns, and the next turn reads the summary", async () => {
    const { events } = await withSession(
      "edge-compact",
      {
        message: "Remember the number 42.",
        model: scriptedModel((_prompt, raw) =>
          JSON.stringify(raw).includes("What number")
            ? JSON.stringify(raw).includes("SUMMARY-42")
              ? "It was 42."
              : "I don't know."
            : JSON.stringify(raw).includes("42")
              ? "SUMMARY-42"
              : "Noted.",
        ),
        tools: [],
      },
      async (session) => {
        await session.next("first");
        await session.control("compact");
        await session.until("compacted", (event) => event.type === "context.settled");
        await session.send("What number?");
        await session.next("second");
      },
    );

    expect(ofType(events, "context.settled").map((event) => event.data.outcome)).toEqual([
      "completed",
    ]);
    expect(ofType(events, "content.completed").at(-1)?.data).toMatchObject({
      value: "It was 42.",
    });
  });

  it("cancels a turn before it takes its message, and the cancel settles that message", async () => {
    const prompts: string[][] = [];
    let admitted = 0;
    const { events } = await withSession(
      "edge-cancel-before-consumption",
      {
        hooks: {
          stop: defineHook({
            events: {
              "delivery.admitted": (_event, ctx) => {
                if (++admitted === 2) ctx.cancel();
              },
            },
          }),
        },
        message: "Hi.",
        model: scriptedModel((_prompt, raw) => {
          prompts.push(
            raw.flatMap((message) =>
              message.role === "user" ? [JSON.stringify(message.content)] : [],
            ),
          );
          return "Hello.";
        }),
        tools: [],
      },
      async (session) => {
        await session.next("first");
        await session.send("Never mind.");
        await session.next("cancelled");
        await session.send("Still there?");
        await session.next("next");
      },
    );

    expect(ofType(events, "session.started")).toHaveLength(1);
    const [, cancelled, next] = ofType(events, "delivery.admitted").map(
      (event) => event.data.deliveryId,
    );
    expect(turnOutcomes(events)).toEqual([
      "turn_0:completed",
      "turn_1:cancelled",
      "turn_2:completed",
    ]);
    expect(ofType(events, "delivery.consumed").map((event) => event.data.deliveryId)).toEqual([
      "delivery-initial",
      cancelled,
      next,
    ]);
    expect(ofType(events, "delivery.settled").map((event) => event.data)).toEqual([
      expect.objectContaining({ deliveryId: "delivery-initial", outcome: "handled" }),
      expect.objectContaining({ deliveryId: cancelled, outcome: "handled", turnId: "turn_1" }),
      expect.objectContaining({ deliveryId: next, outcome: "handled", turnId: "turn_2" }),
    ]);
    expect(prompts.at(-1)?.filter((content) => content.includes("Never mind."))).toHaveLength(1);
  });
});
