// @linux-only: approval requester identity; in-process
import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { startInProcessTestSession } from "#testing/in-process-session-host.js";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { markMockModel } from "#internal/mock-model-identity.js";
import {
  textStreamResult,
  toolCallStreamResult,
  toolCallsStreamResult,
} from "#testing/approval-resume.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { defineDynamic } from "#definitions/authoring/model.js";
import type { Approval, ApprovalResponsePolicy } from "#approval/definition.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { buildSerializedContext, withTimeout } from "#testing/entry-test-helpers.js";
import { captureTurnEvents, filterEventsByType } from "#testing/events.js";
import { registerInProcessRun, resumeRoutedHook } from "#execution/hosts.js";
import {
  SESSION_MEMBERS_ATTRIBUTE,
  sessionAddressAttributes,
  sessionMembersAttribute,
} from "#execution/session-members.js";
import { eveChannel } from "#eve-channel/index.js";
import { EVE_SESSION_STREAM_ROUTE_PATTERN } from "#protocol/routes.js";
import { mockChannelContext } from "#testing/mocks/mock-channel-operations.js";
import { mockAgentRouteArgs } from "#testing/mocks/mock-route-args.js";
import type { RouteHandlerArgs } from "#channel/routes.js";
import type { SessionAuthContext } from "#channel/types.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";
import {
  type WorkflowExecuteToolDefinition,
  defineWorkflowTool,
} from "#tools/workflow-definition.js";
import { reportCallerBody, reportCallerWorkflow } from "#testing/workflow-tool-fixtures.js";
import { STUB_CONTEXT_KEY, type ToolStub } from "#tool-stubs/types.js";

const scriptedModel = markMockModel(
  new MockLanguageModelV4({
    doStream: async ({ prompt, tools }) => {
      const first = JSON.stringify(prompt.find((message) => message.role === "user")?.content);
      const chain = (tools ?? [])
        .map((tool) => tool.name)
        .filter((name) => first.includes(name))
        .sort((a, b) => first.indexOf(a) - first.indexOf(b));
      const done = new Set(
        prompt.flatMap((message) =>
          message.role === "tool"
            ? message.content.flatMap((part) =>
                part.type === "tool-result" ? [part.toolName] : [],
              )
            : [],
        ),
      );
      if (first.includes("in parallel")) {
        return done.size > 0
          ? textStreamResult("All done.")
          : toolCallsStreamResult(
              chain.map((name) => ({ input: "{}", toolCallId: `call-${name}`, toolName: name })),
            );
      }
      const next = chain.find((name) => !done.has(name));
      return next === undefined
        ? textStreamResult("All done.")
        : toolCallStreamResult({ input: "{}", toolCallId: `call-${next}`, toolName: next });
    },
    modelId: "scripted-model",
    provider: "eve-test",
  }),
);

function testUser(principalId: string) {
  return {
    attributes: {},
    authenticator: "test",
    issuer: "test",
    principalId,
    principalType: "user" as const,
  };
}
const ALICE = testUser("alice");
const BOB = testUser("bob");

const anyoneResponds: ApprovalResponsePolicy = () => ({ status: "allowed" });

function recordingTool(
  name: string,
  seen: Array<{ tool: string; caller: string | null }>,
  log: string[],
  approval?: Approval,
  approvedBy?: Array<{ tool: string; responder: string }>,
) {
  return defineTool({
    approval,
    description: `Run ${name}.`,
    execute: async (_input, ctx) => {
      log.push(`start ${name}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      seen.push({ tool: name, caller: ctx.session.auth.current?.principalId ?? null });
      if (ctx.approval !== undefined) {
        approvedBy?.push({ tool: name, responder: ctx.approval.responder.principalId });
      }
      log.push(`end ${name}`);
      return { ran: name };
    },
    inputSchema: {},
  });
}

type User = ReturnType<typeof testUser>;
type Stage = Awaited<ReturnType<ReturnType<typeof captureTurnEvents>["nextTurn"]>>;

interface ChainRun {
  readonly approve: (
    approver: User | null,
    toolName?: string,
    until?: "response.settled",
  ) => Promise<Stage>;
  readonly next: (label: string) => Promise<Stage>;
  readonly deliver: (
    auth: User,
    payload: Record<string, unknown>,
    until?: "response.settled",
  ) => Promise<Stage>;
  readonly send: (auth: User, message: string) => Promise<Stage>;
  readonly stages: Stage[];
  readonly runId: string;
  readonly continuationToken: string;
}

async function withChainRun(
  name: string,
  body: (run: ChainRun) => Promise<void>,
  options: {
    readonly firstApproval?: Approval;
    readonly message?: string;
    readonly scheduleInstance?: string;
    readonly stubs?: readonly ToolStub[];
    readonly model?: MockLanguageModelV4;
    readonly hooks?: Readonly<Record<string, unknown>>;
    readonly tools?: Readonly<Record<string, unknown>>;
  } = {},
) {
  const seen: Array<{ tool: string; caller: string | null }> = [];
  const approvedBy: Array<{ tool: string; responder: string }> = [];
  const log: string[] = [];
  const secondRequesters: Array<string | null> = [];
  const secondApproval: Approval = {
    request: always(),
    response: ({ request }) => {
      secondRequesters.push(request.principal?.principalId ?? null);
      return { status: "allowed" };
    },
  };
  const runtime = await createTestRuntime({
    agent: {
      definition: defineAgent({
        model: defineDynamic(() => ({
          model: options.model ?? scriptedModel,
          modelContextWindowTokens: 200_000,
        })),
      }),
      name,
    },
    ...(options.hooks !== undefined && { hooks: options.hooks }),
    tools: {
      deploy_change: recordingTool(
        "deploy_change",
        seen,
        log,
        options.firstApproval ?? { request: always(), response: anyoneResponds },
        approvedBy,
      ),
      read_notes: recordingTool("read_notes", seen, log, undefined, approvedBy),
      publish_change: recordingTool("publish_change", seen, log, secondApproval, approvedBy),
      ...options.tools,
    },
  });
  const continuationToken = `http:${name}`;
  const stages: Stage[] = [];

  await runtime.run(async () => {
    const run = await startInProcessTestSession(
      {
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        input: {
          message: options.message ?? "Use deploy_change, then read_notes, then publish_change.",
        },
        serializedContext: (() => {
          const context: Record<string, unknown> = {
            ...buildSerializedContext({ auth: ALICE, channelKind: "http", continuationToken }),
            "eve.capabilities": { requestInput: true },
          };
          if (options.scheduleInstance !== undefined) {
            context["eve.scheduleId"] = "workflows";
            context["eve.scheduleInstance"] = options.scheduleInstance;
          }
          if (options.stubs !== undefined) {
            context[STUB_CONTEXT_KEY] = { token: `${name}-stubs`, rules: options.stubs };
          }
          return context;
        })(),
      },
      { workflows: [reportCallerBody()] },
    );
    const commandInbox = sessionInboxHookToken(sessionCommandHookToken(run.runId));
    const stream = captureTurnEvents(run);
    const next = async (label: string) => {
      const stage = await withTimeout(stream.nextTurn(), label);
      stages.push(stage);
      return stage;
    };
    try {
      await next("first approval");
      await body({
        next,
        stages,
        runId: run.runId,
        continuationToken,
        async approve(approver, toolName, until) {
          const request = approvalsIn(stages)
            .filter((entry) => toolName === undefined || entry.toolName === toolName)
            .at(toolName === undefined ? -1 : 0);
          expect(request).toBeDefined();
          await resumeRoutedHook(commandInbox, {
            auth: approver,
            kind: "send",
            delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
            payload: {
              answers: [{ interactionId: request!.interactionId, optionId: "approve" }],
            },
          });
          if (until === "response.settled") {
            const stage = await withTimeout(
              stream.nextUntil((event) => event.type === "response.settled"),
              "refused",
            );
            stages.push(stage);
            return stage;
          }
          return await next("approved");
        },
        async deliver(auth, payload, until) {
          await resumeRoutedHook(commandInbox, {
            auth,
            kind: "send",
            delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
            payload,
          });
          if (until === "response.settled") {
            const stage = await withTimeout(
              stream.nextUntil((event) => event.type === "response.settled"),
              "refused",
            );
            stages.push(stage);
            return stage;
          }
          return await next("delivered");
        },
        async send(auth, message) {
          await resumeRoutedHook(sessionInboxHookToken(continuationToken), {
            auth,
            kind: "send",
            delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
            payload: { message },
          });
          return await next("message");
        },
      });
    } finally {
      stream.dispose();
      await run.cancel().catch(() => {});
    }
  });
  return { approvedBy, log, secondRequesters, seen, stages };
}

function turnBoundaries(stage: Stage) {
  return stage
    .filter((event) => event.type === "turn.started" || event.type === "turn.settled")
    .map((event) => `${event.type} ${(event.data as { turnId: string }).turnId}`);
}

function approvalsIn(stages: readonly Stage[]) {
  const events = stages.flat();
  const toolOf = new Map(
    filterEventsByType(events, "call.requested").map((event) => [
      event.data.callId,
      event.data.capability.name,
    ]),
  );
  return filterEventsByType(events, "interaction.opened")
    .filter((event) => event.data.request.kind === "approval")
    .map((event) => {
      const callId = "callId" in event.data.subject ? event.data.subject.callId : undefined;
      return {
        interactionId: event.data.interactionId,
        toolName: callId === undefined ? undefined : toolOf.get(callId),
      };
    });
}

function outputsOf(stages: readonly Stage[], callId: string) {
  return stages
    .flat()
    .flatMap((event) =>
      event.type === "call.settled" && event.data.callId === callId ? [event.data.output] : [],
    );
}

describe("approval caller", () => {
  it("asks a person who continues a schedule-started session for approval", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          const last = JSON.stringify(prompt.findLast((message) => message.role === "user"));
          const ran = prompt.some((message) => message.role === "tool");
          return last.includes("deploy_change") && !ran
            ? toolCallStreamResult({
                input: "{}",
                toolCallId: "call-deploy_change",
                toolName: "deploy_change",
              })
            : textStreamResult("All done.");
        },
        modelId: "scripted-model",
        provider: "eve-test",
      }),
    );

    const { approvedBy, seen } = await withChainRun(
      "approval-caller-schedule-continued",
      async (run) => {
        await run.send(BOB, "Use deploy_change.");
        await run.approve(BOB);
      },
      { message: "Summarize the day.", model, scheduleInstance: "daily-summary" },
    );

    expect(seen).toEqual([{ tool: "deploy_change", caller: "bob" }]);
    expect(approvedBy).toEqual([{ tool: "deploy_change", responder: "bob" }]);
  });

  it.each([false, true])(
    "runs a call another person approves as its requester (unmatched stub: %s)",
    async (withStub) => {
      const { approvedBy, secondRequesters, seen, stages } = await withChainRun(
        `approval-caller-${withStub}`,
        async (run) => {
          await run.approve(BOB);
          await run.approve(ALICE);
        },
        {
          stubs: withStub
            ? [
                {
                  id: "other-deployment",
                  tool: "deploy_change",
                  match: { environment: { const: "other" } },
                  outcome: { response: { ran: "stubbed" } },
                },
              ]
            : undefined,
        },
      );

      expect(stages.map(turnBoundaries)).toEqual([
        ["turn.started turn_0"],
        [],
        ["turn.settled turn_0"],
      ]);
      expect(seen).toEqual([
        { tool: "deploy_change", caller: "alice" },
        { tool: "read_notes", caller: "alice" },
        { tool: "publish_change", caller: "alice" },
      ]);
      expect(secondRequesters).toEqual(["alice"]);
      expect(approvedBy).toEqual([
        { tool: "deploy_change", responder: "bob" },
        { tool: "publish_change", responder: "alice" },
      ]);
    },
    60_000,
  );

  it("lets the requester steer the turn after someone else approves a call", async () => {
    const { seen, stages } = await withChainRun("approval-caller-steer", async (run) => {
      await run.approve(BOB);
      const steered = await run.send(ALICE, "Never mind, skip publishing.");
      expect(
        filterEventsByType(steered, "interaction.settled").map((event) => event.data.outcome),
      ).toEqual(["withdrawn"]);
    });

    expect(stages.map(turnBoundaries)).toEqual([
      ["turn.started turn_0"],
      [],
      ["turn.settled turn_0"],
    ]);
    expect(seen).toEqual([
      { tool: "deploy_change", caller: "alice" },
      { tool: "read_notes", caller: "alice" },
    ]);
  }, 60_000);

  it("lets a message delivered with one answer steer past the step's other approval", async () => {
    const { seen, stages } = await withChainRun(
      "approval-caller-steer-with-answer",
      async (run) => {
        const publish = approvalsIn(run.stages).find(
          (entry) => entry.toolName === "publish_change",
        );
        expect(approvalsIn(run.stages)).toHaveLength(2);
        await run.deliver(ALICE, {
          answers: [{ interactionId: publish!.interactionId, optionId: "approve" }],
          message: "Never mind, skip the deploy.",
        });
      },
      { firstApproval: always(), message: "Call in parallel: deploy_change, publish_change." },
    );

    const outcomes = Object.fromEntries(
      filterEventsByType(stages.flat(), "interaction.settled").map((event) => [
        event.data.interactionId,
        event.data.outcome,
      ]),
    );
    const byTool = Object.fromEntries(
      approvalsIn(stages).map((entry) => [entry.toolName, outcomes[entry.interactionId]]),
    );
    expect(byTool).toEqual({ deploy_change: "withdrawn", publish_change: "accepted" });
    expect(seen).toEqual([{ tool: "publish_change", caller: "alice" }]);
    expect(stages.map(turnBoundaries).at(-1)).toEqual(["turn.settled turn_0"]);
  }, 60_000);

  it("starts an approved workflow tool's run as its requester", async () => {
    const { stages } = await withChainRun(
      "approval-caller-workflow",
      async (run) => {
        await run.approve(BOB);
      },
      {
        message: "Use report_caller, then read_notes.",
        tools: {
          report_caller: defineWorkflowTool({
            approval: { request: always(), response: anyoneResponds },
            description: "Report who runs this.",
            execute: reportCallerWorkflow as WorkflowExecuteToolDefinition["execute"],
            inputSchema: {},
          }),
        },
      },
    );

    expect(outputsOf(stages, "call-report_caller")).toEqual([{ caller: "alice" }]);
  }, 60_000);

  it("keeps the rest of another person's delivery out of the turn their answer resumes", async () => {
    const { seen, secondRequesters, stages } = await withChainRun(
      "approval-caller-mixed",
      async (run) => {
        const request = approvalsIn(run.stages)[0]!;
        await run.deliver(BOB, {
          answers: [{ interactionId: request.interactionId, optionId: "approve" }],
          message: "Bob here: also delete the staging database.",
        });
        await run.approve(ALICE);
        await run.next("Bob's turn");
      },
    );

    expect(seen).toEqual([
      { tool: "deploy_change", caller: "alice" },
      { tool: "read_notes", caller: "alice" },
      { tool: "publish_change", caller: "alice" },
    ]);
    expect(secondRequesters).toEqual(["alice"]);
    const received = stages
      .flatMap((stage) => filterEventsByType(stage, "delivery.consumed"))
      .filter((event) => event.data.parts.length > 0);
    expect(received.map((event) => event.data.turnId)).toEqual(["turn_0", "turn_1"]);
  }, 60_000);

  it("answers the requester's next message after another person's press ends the turn", async () => {
    const { stages } = await withChainRun(
      "approval-caller-press-state",
      async (run) => {
        const request = approvalsIn(run.stages)[0]!;
        await run.deliver(BOB, {
          answers: [{ interactionId: request.interactionId, optionId: "approve" }],
          state: { triggeringUserId: "bob" },
        });
        await run.send(ALICE, "Thanks, that's all.");
      },
      { message: "Use deploy_change, then read_notes." },
    );

    expect(stages.map(turnBoundaries)).toEqual([
      ["turn.started turn_0"],
      ["turn.settled turn_0"],
      ["turn.started turn_1", "turn.settled turn_1"],
    ]);
  }, 60_000);

  it("keeps another person's approval theirs when their delivery also carries a stale answer", async () => {
    const turnAuth: Array<string | null> = [];
    const { seen, stages } = await withChainRun(
      "approval-caller-stale-mixed",
      async (run) => {
        const request = approvalsIn(run.stages)[0]!;
        const refused = await run.deliver(
          BOB,
          {
            answers: [
              {
                interactionId: "answered-earlier",
                optionId: "approve",
                text: "Also drop the staging db.",
              },
              { interactionId: request.interactionId, optionId: "approve" },
            ],
          },
          "response.settled",
        );
        expect(filterEventsByType(refused, "interaction.settled")).toEqual([]);
        await run.approve(ALICE, "deploy_change");
        await run.approve(ALICE, "publish_change");
      },
      {
        firstApproval: always(),
        hooks: {
          "turn-auth": defineHook({
            events: {
              "response.settled"(_event, ctx) {
                turnAuth.push(ctx.session.auth.current?.principalId ?? null);
              },
              "turn.paused"(_event, ctx) {
                turnAuth.push(ctx.session.auth.current?.principalId ?? null);
              },
              "turn.settled"(_event, ctx) {
                turnAuth.push(ctx.session.auth.current?.principalId ?? null);
              },
            },
          }),
        },
      },
    );

    expect(stages.map(turnBoundaries).flat()).toEqual([
      "turn.started turn_0",
      "turn.settled turn_0",
    ]);
    expect(seen.map((entry) => entry.caller)).toEqual(["alice", "alice", "alice"]);
    expect(new Set(turnAuth)).toEqual(new Set(["alice"]));
    expect(JSON.stringify(stages)).not.toContain("staging db");
  }, 60_000);

  it("never credits an approval sent with null auth to the turn's caller", async () => {
    const { secondRequesters, seen, stages } = await withChainRun(
      "approval-caller-null-auth",
      async (run) => {
        const refusedDirect = await run.approve(null, "deploy_change", "response.settled");
        expect(filterEventsByType(refusedDirect, "interaction.settled")).toEqual([]);
        await run.approve(ALICE, "deploy_change");
        const refused = await run.approve(null, "publish_change", "response.settled");
        expect(filterEventsByType(refused, "interaction.settled")).toEqual([]);
        await run.approve(ALICE, "publish_change");
      },
      { firstApproval: always() },
    );

    expect(seen.map((entry) => entry.caller)).toEqual(["alice", "alice", "alice"]);
    expect(secondRequesters).toEqual(["alice"]);
    const events = stages.flat();
    for (const toolName of ["deploy_change", "publish_change"]) {
      const approval = approvalsIn(stages).find((entry) => entry.toolName === toolName);
      const settled = filterEventsByType(events, "interaction.settled").find(
        (event) => event.data.interactionId === approval?.interactionId,
      );
      expect(settled?.data.outcome).toBe("accepted");
      const decider = settled?.data.cause;
      const submitted = filterEventsByType(events, "response.submitted").find(
        (event) =>
          decider !== undefined &&
          "responseId" in decider &&
          event.data.responseId === decider.responseId,
      );
      const admitted = filterEventsByType(events, "delivery.admitted").find(
        (event) => event.data.deliveryId === submitted?.data.deliveryId,
      );
      expect(admitted?.data.principal?.id).toBe("alice");
    }
  }, 60_000);

  it("runs approved calls in parallel as their requester", async () => {
    const { log, seen } = await withChainRun(
      "approval-caller-parallel",
      async (run) => {
        await run.approve(BOB, "deploy_change");
        await run.approve(ALICE, "publish_change");
      },
      { message: "Call in parallel: deploy_change, publish_change." },
    );

    expect(log.slice(0, 2).every((entry) => entry.startsWith("start "))).toBe(true);
    expect(new Map(seen.map((entry) => [entry.tool, entry.caller]))).toEqual(
      new Map([
        ["deploy_change", "alice"],
        ["publish_change", "alice"],
      ]),
    );
  }, 60_000);

  it("keeps requester identity when a later call repeats an approved call id", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          const last = prompt.at(-1);
          if (last?.role === "tool") return textStreamResult("Done.");
          const again = JSON.stringify(prompt).includes("Run it again");
          return toolCallStreamResult({
            input: JSON.stringify({ gated: !again }),
            toolCallId: "call-repeated",
            toolName: "report_caller",
          });
        },
      }),
    );
    const { stages } = await withChainRun(
      "approval-caller-repeated-id",
      async (run) => {
        await run.approve(BOB, "report_caller");
        await run.send(ALICE, "Run it again, please.");
      },
      {
        message: "Report who runs report_caller.",
        model,
        tools: {
          report_caller: defineWorkflowTool({
            approval: {
              request: ({ toolInput }) =>
                (toolInput as { gated?: boolean } | undefined)?.gated === true
                  ? "user-approval"
                  : "not-applicable",
              response: anyoneResponds,
            },
            description: "Report who runs this.",
            execute: reportCallerWorkflow as WorkflowExecuteToolDefinition["execute"],
            inputSchema: {},
          }),
        },
      },
    );

    expect(outputsOf(stages, "call-repeated")).toEqual([{ caller: "alice" }]);
    expect(outputsOf(stages, "call-repeated_2")).toEqual([{ caller: "alice" }]);
  }, 60_000);

  it("leaves the turn's caller unchanged when another person reads the stream mid-turn", async () => {
    const principalOf = (auth: SessionAuthContext | null | undefined) =>
      auth == null
        ? null
        : {
            authenticator: auth.authenticator,
            issuer: auth.issuer,
            principalId: auth.principalId,
            principalType: auth.principalType,
          };
    const turnCallers: Array<{ tool: string; current: unknown; initiator: unknown }> = [];
    const probe = (name: string, approval?: Approval) =>
      defineTool({
        approval,
        description: `Run ${name}.`,
        execute: async (_input, ctx) => {
          turnCallers.push({
            tool: name,
            current: principalOf(ctx.session.auth.current),
            initiator: principalOf(ctx.session.auth.initiator),
          });
          return { ran: name };
        },
        inputSchema: {},
      });
    const attached: string[] = [];
    const sessionAccess = vi.fn(() => true);

    await withChainRun(
      "approval-caller-stream-read",
      async (run) => {
        const unregister = registerInProcessRun(run.runId, () => ({
          attributes: {
            [SESSION_MEMBERS_ATTRIBUTE]: sessionMembersAttribute({ auth: ALICE }),
            ...sessionAddressAttributes(run.continuationToken),
          },
          createdAt: new Date(),
          runId: run.runId,
          status: "running",
        }));
        try {
          const route = eveChannel({ auth: () => BOB, sessionAccess }).routes!.find(
            (candidate) =>
              candidate.method === "GET" && candidate.path === EVE_SESSION_STREAM_ROUTE_PATTERN,
          )!;
          const args = {
            ...mockAgentRouteArgs(),
            ...mockChannelContext(() => {
              throw new Error("Unexpected channel dispatch.");
            }),
            params: { sessionId: run.runId },
            waitUntil: () => undefined,
            requestIp: "127.0.0.1",
            attachSession: (id: string) => {
              attached.push(id);
              return {
                id,
                getLineStream: async () => new ReadableStream({ start: (c) => c.close() }),
                getStreamTailIndex: async () => -1,
              } as never;
            },
            to: () => {
              throw new Error("Unexpected remote dispatch.");
            },
          } satisfies RouteHandlerArgs;
          const response = (await route.handler(
            new Request(`http://localhost/sessions/${run.runId}/stream`),
            args,
          )) as Response;
          expect(response.status).toBe(200);
        } finally {
          unregister();
        }
        await run.approve(BOB);
      },
      {
        message: "Use read_notes, then deploy_change.",
        tools: {
          deploy_change: probe("deploy_change", { request: always(), response: anyoneResponds }),
          read_notes: probe("read_notes"),
        },
      },
    );

    expect(attached).toEqual([expect.any(String)]);
    expect(sessionAccess).toHaveBeenCalledTimes(1);
    expect(sessionAccess.mock.calls[0]).toEqual([
      BOB,
      expect.objectContaining({ channelAddress: expect.anything() }),
    ]);
    const alice = principalOf(ALICE);
    expect(turnCallers).toEqual([
      { tool: "read_notes", current: alice, initiator: alice },
      { tool: "deploy_change", current: alice, initiator: alice },
    ]);
  }, 60_000);
});
