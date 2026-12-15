// @linux-only: Workflow-host, inbox-hook, channel-deliver, and task-relay session edge cases
import { hydrateStepReturnValue } from "#compiled/@workflow/core/serialization.js";
import type {
  WorkflowToolRunMessage,
  WorkflowToolRunMessageBatch,
} from "#execution/tools/workflow/messages.js";
import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import type { DeliverPayload, SessionAuthContext, SessionParent } from "#channel/types.js";
import { startTestSession, type TestHostKind } from "#testing/test-session-hosts.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import type { LanguageModel } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { defineDynamic } from "#dynamic/definition.js";
import { mockModel } from "#evals/mock-model.js";
import { workflowToolRunWorkflowReference } from "#hosts/workflow/runtime/workflow-references.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { toAiSdkLanguageModel } from "#internal/runtime-model.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { usage } from "#testing/approval-resume.js";
import {
  ALICE,
  BOB,
  expectReadersAgree,
  gate,
  heldReply,
  ofType,
  scriptedEdgeModel as scriptedModel,
  settlements,
  turnOutcomes,
  type EdgePrompt as Prompt,
  type EdgeStreamResult as StreamResult,
  type EdgeToolCall as Call,
} from "#testing/edge-case-helpers.js";
import { buildSerializedContext } from "#testing/entry-test-helpers.js";
import { captureTurnEvents } from "#testing/events.js";
import { getWorld, start } from "#hosts/workflow/runtime/runtime.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { viewOfEvents } from "#protocol/session-projection/fold-events.js";
import type { SessionUsageLimit } from "#shared/agent-definition.js";
import { readSessionEventHistory } from "#execution/session-event-stream.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineChannel, POST, type Channel } from "#definitions/authoring/channel.js";
import { defineHook, type HookDefinition } from "#definitions/authoring/hook.js";
import { always } from "#tools/approval/policies.js";
import { defineTool, type ToolContext } from "#tools/definition.js";
import {
  defineWorkflowTool,
  type WorkflowExecuteToolDefinition,
} from "#tools/workflow-definition.js";
import {
  holdUntilAbortedWorkflow,
  receiveDelegatedResultWorkflow,
} from "#testing/workflow-tool-fixtures.js";

vi.setConfig({ testTimeout: 90_000 });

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

interface ToolSpec {
  readonly name: string;
  readonly approval?: boolean;
  readonly allowOtherResponders?: boolean;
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

  const experimental =
    options.modelCallsPerStep !== undefined
      ? { workflow: { modelCallsPerStep: options.modelCallsPerStep } }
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
                  ? tool.allowOtherResponders === true
                    ? { request: always(), response: () => ({ status: "allowed" as const }) }
                    : always()
                  : undefined,
              description: `Run ${tool.name}.`,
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

  await runtime.run(async () => {
    const run = await startTestSession(options.host ?? "in-process", {
      kind: "initial",
      ownerDeploymentId: "dpl_inline",
      input: { message: options.message },
      serializedContext: {
        ...buildSerializedContext({
          auth: { ...ALICE },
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
    } finally {
      stream.dispose();
      const cleanup = run.cancel().catch(() => {});
      if (name === "edge-cancel-hung-task")
        await waitForOwnerGate(cleanup, "parent run cancel cleanup", () => events);
      else await cleanup;
    }
    return run.runId;
  });
  expectReadersAgree(events);
  return { events, ran };
}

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

describe("Workflow host and inbox edge cases", () => {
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
});

describe("work delegated to a child session (Workflow and inbox relay)", () => {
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

  const childDeployModel = (
    parentStep: (
      prompt: string,
      hasAgent: boolean,
      raw: Prompt,
    ) => StreamResult | readonly Call[] | string | undefined,
    childStep?: (prompt: string) => StreamResult | readonly Call[] | string,
  ) =>
    scriptedModel((_prompt, raw) => {
      const prompt = JSON.stringify(raw);
      const first = JSON.stringify(raw.find((message) => message.role === "user")?.content);
      if (first.includes("CHILD:")) {
        if (childStep !== undefined) return childStep(prompt);
        return prompt.includes('"toolName":"deploy"')
          ? "Child deployed."
          : [{ toolCallId: "call_child_deploy", toolName: "deploy" }];
      }
      const result = parentStep(prompt, prompt.includes('"toolName":"agent"'), raw);
      return (
        result ?? [
          { input: { message: "CHILD: deploy it." }, toolCallId: "call_agent", toolName: "agent" },
        ]
      );
    });

  const delegatedDeploy = () =>
    childDeployModel((prompt, hasAgent) =>
      !hasAgent
        ? undefined
        : prompt.includes('"toolName":"eve__task_wait"')
          ? "The child is done."
          : [{ input: {}, toolCallId: "call_wait", toolName: "eve__task_wait" }],
    );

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

  it("stops a subagent holding a turn on an unanswered relayed approval when the user moves on, so the turn settles and the next message starts a new turn", async () => {
    const seenPrompts: string[] = [];
    const { events, ran } = await withSession(
      "edge-supersede-waiting-subagent",
      {
        host: "workflow",
        message: "Kick off the deploy subagent.",
        model: childDeployModel((prompt, hasAgent) => {
          seenPrompts.push(prompt);
          if (!hasAgent) return undefined;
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
        model: childDeployModel((prompt, hasAgent, raw) => {
          if (prompt.includes("what's the status?")) {
            afterFollowUp.push(raw);
            return "Status reply.";
          }
          if (!hasAgent) return undefined;
          if (!prompt.includes('"toolCallId":"call_wait_1"')) {
            return [
              {
                input: { timeoutSeconds: 4 },
                toolCallId: "call_wait_1",
                toolName: "eve__task_wait",
              },
            ];
          }
          if (!prompt.includes('"toolCallId":"call_wait_2"')) {
            afterWait.push(raw);
            secondWait.open();
            return [{ input: {}, toolCallId: "call_wait_2", toolName: "eve__task_wait" }];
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
        model: childDeployModel((prompt, hasAgent) => {
          seenPrompts.push(prompt);
          if (prompt.includes("Skip the deploy and say hello.")) return "Hello!";
          if (!hasAgent) return undefined;
          if (!prompt.includes('"toolName":"eve__task_wait"')) {
            return [{ input: {}, toolCallId: "call_wait", toolName: "eve__task_wait" }];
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
          model: childDeployModel((prompt, hasAgent) => {
            if (!hasAgent) return undefined;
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

  it("tells the person work is underway while a child works, then reports its result", async () => {
    const childWorks = gate();
    const blocks = new Set<string>();
    const { events } = await withSession(
      "edge-child-underway",
      {
        message: "Delegate the deploy; no need to wait on it.",
        model: childDeployModel(
          (prompt, hasAgent) => {
            if (prompt.includes("If the person should hear from you now")) blocks.add("person");
            if (prompt.includes("Only your final reply reaches your caller")) blocks.add("caller");
            if (!hasAgent) return undefined;
            return prompt.includes("The deploy is underway.")
              ? "The deploy is done."
              : "The deploy is underway.";
          },
          () => heldReply("Child deployed.", childWorks.wait),
        ),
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
        model: childDeployModel(
          (prompt, hasAgent) => {
            prompts.push(prompt);
            if (prompt.includes("What now?")) return "Starting fresh.";
            if (!hasAgent) return undefined;
            return "The deploy is underway.";
          },
          () => heldReply("Child deployed.", never.wait),
        ),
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
        model: childDeployModel(
          (prompt, hasAgent) => {
            prompts.push(prompt);
            if (prompt.includes("What now?")) return "Starting fresh.";
            if (!hasAgent) return undefined;
            return heldReply("Still", never.wait, "going");
          },
          () => {
            childReplied.open();
            return "Child deployed.";
          },
        ),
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
