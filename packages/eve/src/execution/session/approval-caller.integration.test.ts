// @linux-only: workflow tool and stub/schedule approval requester identity; in-process
import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  resolveSessionAgentFromSource,
} from "#execution/session/runtime-artifacts-source.js";
import { registerCodeWorkflow } from "#execution/tools/workflow/code-workflows.js";
import { createEmbeddedRuntime } from "#hosts/runtime/channel-route.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineDynamic } from "#definitions/authoring/model.js";
import type { ApprovalResponsePolicy } from "#approval/definition.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { ALICE, BOB } from "#testing/core-session.js";
import { withTimeout } from "#testing/entry-test-helpers.js";
import { captureEventStream, filterEventsByType } from "#testing/events.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";
import {
  type WorkflowExecuteToolDefinition,
  defineWorkflowTool,
} from "#tools/workflow-definition.js";
import { reportCallerBody, reportCallerWorkflow } from "#testing/workflow-tool-fixtures.js";
import type { ToolStub } from "#tool-stubs/types.js";

const anyoneResponds: ApprovalResponsePolicy = () => ({ status: "allowed" });

type Stage = Awaited<ReturnType<ReturnType<typeof captureEventStream>["nextTurn"]>>;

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

async function runWorkflowApprovalScenario(options: {
  readonly message: string;
  readonly model: MockLanguageModelV4;
  readonly name: string;
  readonly scheduleInstance?: string;
  readonly stubs?: readonly ToolStub[];
  readonly tools: Readonly<Record<string, unknown>>;
  readonly body: (run: {
    readonly approve: (approver: typeof ALICE, toolName?: string) => Promise<Stage>;
    readonly send: (auth: typeof ALICE, message: string) => Promise<Stage>;
  }) => Promise<void>;
}) {
  const runtime = await createTestRuntime({
    agent: {
      definition: defineAgent({
        model: defineDynamic(() => ({ model: options.model, modelContextWindowTokens: 200_000 })),
      }),
      name: options.name,
    },
    tools: options.tools,
  });
  const continuationToken = `http:${options.name}`;
  const stages: Stage[] = [];

  await runtime.run(async () => {
    const body = reportCallerBody();
    registerCodeWorkflow(body.workflowId, body.body);
    const agent = await resolveSessionAgentFromSource({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    });
    const embedded = createAgent(agent.config!);
    const sessionRuntime = createEmbeddedRuntime(embedded);
    const created = await sessionRuntime.createSession({
      adapter: { kind: "http" },
      auth: { ...ALICE },
      capabilities: { requestInput: true },
      continuationToken,
      input: {
        message: options.message,
        ...(options.scheduleInstance !== undefined && {
          metadata: {
            "eve.scheduleId": "daily-summary",
            "eve.scheduleInstance": options.scheduleInstance,
          },
        }),
      },
      ...(options.stubs !== undefined && {
        toolStubs: { rules: options.stubs, token: `${options.name}-stubs` },
      }),
    });
    const stream = captureEventStream(await sessionRuntime.getEventStream(created.sessionId));
    const next = async (label: string) => {
      const stage = await withTimeout(stream.nextTurn(), label);
      stages.push(stage);
      return stage;
    };
    try {
      await next("initial");
      await options.body({
        async approve(approver, toolName) {
          const request = approvalsIn(stages)
            .filter((entry) => toolName === undefined || entry.toolName === toolName)
            .at(toolName === undefined ? -1 : 0);
          expect(request).toBeDefined();
          await sessionRuntime.dispatchSession({
            command: {
              auth: approver,
              delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
              kind: "send",
              payload: {
                answers: [{ interactionId: request!.interactionId, optionId: "approve" }],
              },
            },
            sessionId: created.sessionId,
          });
          return await next("approved");
        },
        async send(auth, message) {
          await sessionRuntime.dispatchSession({
            command: {
              auth,
              delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
              kind: "send",
              payload: { message },
            },
            sessionId: created.sessionId,
          });
          return await next("message");
        },
      });
    } finally {
      stream.dispose();
      await embedded.close().catch(() => {});
    }
  });
  return stages;
}

describe("approval caller host-specific boundaries", () => {
  it("asks a person who continues a schedule-started session for approval", async () => {
    const seen: Array<{ caller: string | null; responder?: string }> = [];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          const last = JSON.stringify(prompt.findLast((m) => m.role === "user"));
          const ran = prompt.some((m) => m.role === "tool");
          return last.includes("deploy_change") && !ran
            ? toolCallStreamResult({
                input: "{}",
                toolCallId: "call-deploy",
                toolName: "deploy_change",
              })
            : textStreamResult("All done.");
        },
        modelId: "scripted-model",
        provider: "eve-test",
      }),
    );

    await runWorkflowApprovalScenario({
      body: async (run) => {
        await run.send(BOB, "Use deploy_change.");
        await run.approve(BOB);
      },
      message: "Summarize the day.",
      model,
      name: "approval-caller-schedule-continued",
      scheduleInstance: "daily-summary",
      tools: {
        deploy_change: defineTool({
          approval: { request: always(), response: anyoneResponds },
          description: "Deploy change.",
          execute: (_input, ctx) => {
            seen.push({
              caller: ctx.session.auth.current?.principalId ?? null,
              responder: ctx.approval?.responder.principalId,
            });
            return { ran: "deploy_change" };
          },
          inputSchema: {},
        }),
      },
    });

    expect(seen).toEqual([{ caller: "bob", responder: "bob" }]);
  });

  it("preserves requester identity across unmatched tool stubs and workflow tool calls with repeated call IDs", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          if (prompt.at(-1)?.role === "tool") return textStreamResult("Done.");
          const again = JSON.stringify(prompt).includes("Run it again");
          return toolCallStreamResult({
            input: JSON.stringify({ gated: !again }),
            toolCallId: "call-repeated",
            toolName: "report_caller",
          });
        },
        modelId: "scripted-model",
        provider: "eve-test",
      }),
    );

    const stages = await runWorkflowApprovalScenario({
      body: async (run) => {
        await run.approve(BOB, "report_caller");
        await run.send(ALICE, "Run it again, please.");
      },
      message: "Report who runs report_caller.",
      model,
      name: "approval-caller-workflow-repeated",
      stubs: [
        {
          id: "other-deployment",
          match: { environment: { const: "other" } },
          outcome: { response: { caller: "stubbed" } },
          tool: "report_caller",
        },
      ],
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
    });

    expect(outputsOf(stages, "call-repeated")).toEqual([{ caller: "alice" }]);
    expect(outputsOf(stages, "call-repeated_2")).toEqual([{ caller: "alice" }]);
  }, 60_000);
});
