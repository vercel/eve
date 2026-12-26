// @linux-only: Workflow World inbox, step-boundary relay, and workflow-tool cancellation edge cases
import type { LanguageModel } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { hydrateStepReturnValue } from "@workflow/core/serialization";
import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import type { SessionAuthContext, SessionParent } from "#channel/types.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineDynamic } from "#dynamic/definition.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import type {
  WorkflowToolRunMessage,
  WorkflowToolRunMessageBatch,
} from "#execution/tools/workflow/messages.js";
import { getWorld, start } from "#hosts/workflow/runtime/runtime.js";
import { workflowToolRunWorkflowReference } from "#hosts/workflow/runtime/workflow-references.js";
import { workflowEntry } from "#hosts/workflow/session/entry.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { SessionUsageLimit } from "#shared/agent-definition.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { createTestRuntime } from "#testing/app-harness.js";
import {
  ALICE,
  expectReadersAgree,
  gate,
  heldReply,
  ofType,
  scriptedEdgeModel as scriptedModel,
  settlements,
  turnOutcomes,
  type EdgeStreamResult as StreamResult,
} from "#testing/core-session.js";
import { buildSerializedContext } from "#testing/entry-test-helpers.js";
import { captureTurnEvents } from "#testing/events.js";
import { usage } from "#testing/scripted-model.js";
import { startSessionOwner } from "#testing/workflow-test-helpers.js";
import {
  holdUntilAbortedWorkflow,
  receiveDelegatedResultWorkflow,
} from "#testing/workflow-tool-fixtures.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";
import {
  defineWorkflowTool,
  type WorkflowExecuteToolDefinition,
} from "#tools/workflow-definition.js";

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

interface WorkflowSession {
  readonly runId: string;
  readonly next: (label: string) => Promise<SessionStreamEvent[]>;
  readonly until: (
    label: string,
    matches: (event: SessionStreamEvent) => boolean,
  ) => Promise<SessionStreamEvent[]>;
  readonly send: (message: string, auth?: SessionAuthContext) => Promise<void>;
  readonly forward: (callId: string, message: string) => Promise<void>;
  readonly answer: (interactionId: string, optionId: string) => Promise<void>;
  readonly control: (kind: "cancel") => Promise<void>;
  readonly approvals: () => string[];
  readonly events: () => readonly SessionStreamEvent[];
}

async function withWorkflowSession(
  name: string,
  options: {
    readonly message: string;
    readonly model: LanguageModel;
    readonly parent?: SessionParent;
    readonly sessionUsage?: SessionUsageLimit;
    readonly tools: readonly {
      readonly approval?: boolean;
      readonly name: string;
      readonly workflow?: (...args: never[]) => unknown;
    }[];
  },
  body: (session: WorkflowSession) => Promise<void>,
) {
  const ran: string[] = [];
  const runtime = await createTestRuntime({
    agent: {
      definition: defineAgent({
        model: defineDynamic(() => ({ model: options.model, modelContextWindowTokens: 200_000 })),
        ...(options.sessionUsage !== undefined && {
          limits: { sessionUsage: options.sessionUsage },
        }),
      }),
      name,
    },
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
              approval: tool.approval === true ? always() : undefined,
              description: `Run ${tool.name}.`,
              execute: async () => {
                ran.push(tool.name);
                return { ran: tool.name };
              },
              inputSchema: z.object({}).passthrough(),
            }),
      ]),
    ),
  });
  const continuationToken = `http:${name}`;
  const events: SessionStreamEvent[] = [];

  await runtime.run(async () => {
    const run = await startSessionOwner(workflowEntry, [
      {
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        input: { message: options.message },
        serializedContext: {
          ...buildSerializedContext({
            auth: { ...ALICE },
            channelKind: options.parent !== undefined ? "subagent" : "http",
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
      },
    ]);
    const commandInbox = sessionInboxHookToken(sessionCommandHookToken(run.runId));
    const stream = captureTurnEvents(run);
    const read = async (label: string, stage: Promise<SessionStreamEvent[]>) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const readEvents = await Promise.race([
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
      events.push(...readEvents);
      return readEvents;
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
        async answer(interactionId, optionId) {
          await resumeRoutedHook(commandInbox, {
            auth: ALICE,
            kind: "send",
            delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
            payload: { answers: [{ interactionId, optionId }] },
          });
        },
        async control(kind) {
          await resumeRoutedHook(commandInbox, {
            auth: ALICE,
            deliveryId: `control_${deliveries++}`,
            kind,
          });
        },
        events: () => events,
        async forward(callId, message) {
          await resumeRoutedHook(commandInbox, {
            auth: ALICE,
            caller: {
              callId: options.parent!.callId,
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
        async send(message, auth = ALICE) {
          await resumeRoutedHook(sessionInboxHookToken(continuationToken), {
            auth,
            kind: "send",
            delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
            payload: { message },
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
  });
  expectReadersAgree(events);
  return { events, ran };
}

describe("Workflow World relay and cancellation edge cases", () => {
  it("drops a workflow tool's question that arrives after its turn was cancelled", async () => {
    const earlierRuns = await workflowToolRunIds();
    const { events } = await withWorkflowSession(
      "edge-cancel-late-workflow-question",
      {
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
          resumeRoutedHook(sessionInboxHookToken("http:edge-cancel-late-workflow-question"), {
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

  it("finishes a cancelled task even when its run never reports, then starts the next turn", async () => {
    const running = gate();
    const never = gate();
    const earlierRuns = await workflowToolRunIds();
    const { events } = await withWorkflowSession(
      "edge-cancel-hung-task",
      {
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
        const childSessionId = ofType(session.events(), "child.opened")[0]!.data.sessionId;
        const runIds = (await workflowToolRunIds()).filter((id) => !earlierRuns.includes(id));
        expect(runIds).toHaveLength(0);
        await waitForOwnerGate(
          resumeRoutedHook(sessionInboxHookToken("http:edge-cancel-hung-task"), {
            callId: "call_agent",
            childSessionId,
            events: [
              {
                data: {
                  interactionId: "late-question",
                  request: {
                    allowFreeform: true,
                    kind: "question",
                    prompt: "A late question",
                  },
                  subject: { callId: "call_agent" },
                },
                type: "interaction.opened",
              },
            ],
            kind: "subagent-interaction",
            subagentName: "agent",
          }),
          "late question delivery",
          session.events,
        );
        expect(taskId).toBeTruthy();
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

  it("does not stop a subagent whose approval opens at the step boundary after the user's steering message arrived", async () => {
    const releaseParent = gate();
    const childGate = gate();
    const { events, ran } = await withWorkflowSession(
      "edge-message-before-relayed-prompt",
      {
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
                )) as
                  | WorkflowToolRunMessage
                  | WorkflowToolRunMessageBatch
                  | {
                      readonly kind: "subagent-interaction";
                      readonly events: readonly SessionStreamEvent[];
                    }
                  | undefined;
                if (
                  payload?.kind === "subagent-interaction" &&
                  payload.events.some(
                    (entry) =>
                      entry.type === "interaction.opened" && entry.data.request.kind === "approval",
                  )
                ) {
                  return;
                }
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
        await session.answer(session.approvals()[0]!, "approve");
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
      const { events, ran } = await withWorkflowSession(
        "edge-supersede-retry-reconciles-task-table",
        {
          message: "Delegate the deploy.",
          model: scriptedModel((_prompt, raw) => {
            const prompt = JSON.stringify(raw);
            const first = JSON.stringify(raw.find((message) => message.role === "user")?.content);
            if (first.includes("CHILD:")) {
              return prompt.includes('"toolName":"deploy"')
                ? "Child deployed."
                : [{ toolCallId: "call_child_deploy", toolName: "deploy" }];
            }
            if (!prompt.includes('"toolName":"agent"')) {
              return [
                {
                  input: { message: "CHILD: deploy it." },
                  toolCallId: "call_agent",
                  toolName: "agent",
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

  it("replies to the latest forwarded caller when a cancel leaves its queued message unread", async () => {
    const name = "edge-cancel-unread-forward";
    const { events } = await withWorkflowSession(
      name,
      {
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
