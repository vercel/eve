// @linux-only: approval answer weighing
import { jsonSchema } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import type { ApprovalResponsePolicy } from "#approval/definition.js";
import { contextStorage } from "#context/container.js";
import { SandboxKey } from "#context/keys.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { queuedInput } from "#harness/session-machine/view.js";
import { attachClientContext } from "#internal/client-context.js";
import { createTestKernel, type TestKernelConfig } from "#internal/testing/kernel.js";
import type { HarnessSession, HarnessStepInput } from "#harness/types.js";
import {
  createApprovalContext,
  textStreamResult,
  toolCallsStreamResult,
} from "#internal/testing/approval-resume.js";
import { mockSandbox } from "#internal/testing/mocks/mock-sandbox.js";
import { createProjectionRecorder } from "#internal/testing/session-projection-recorder.js";
import { eachEvent, parkedSteps } from "#internal/testing/session-machine.js";
import type { SessionEvent } from "#protocol/session-event.js";

function gated(name: string, response?: ApprovalResponsePolicy): HarnessToolDefinition {
  return {
    approval:
      response === undefined ? () => "user-approval" : { request: () => "user-approval", response },
    description: name,
    execute: vi.fn(async () => `${name} done`),
    inputSchema: jsonSchema({ type: "object" }),
    name,
  };
}

function setup(
  tools: readonly HarnessToolDefinition[],
  doStream?: NonNullable<ConstructorParameters<typeof MockLanguageModelV4>[0]>["doStream"],
) {
  const events: SessionEvent[] = [];
  const model = new MockLanguageModelV4({
    doStream:
      doStream ??
      vi
        .fn()
        .mockImplementationOnce(async () =>
          toolCallsStreamResult(
            tools.map((tool) => ({
              input: "{}",
              toolCallId: `call-${tool.name}`,
              toolName: tool.name,
            })),
          ),
        )
        .mockImplementation(async () => textStreamResult("Finished.")),
    modelId: "approval-model",
    provider: "eve-integration-mock",
  });
  const recorder = createProjectionRecorder();
  const config: TestKernelConfig = {
    agent: { model: { id: "approval-model" } },
    capabilities: { requestInput: true },
    handleEvent: eachEvent(async (event) => {
      recorder.record(event);
      events.push(event);
    }),
    resolveModel: async () => model,
    tools: new Map(tools.map((tool) => [tool.name, tool])),
  };
  const session: HarnessSession = {
    compaction: {},
    continuationToken: "http:approval-answers",
    history: [],
    sessionId: "approval-answers",
  };
  const ctx = recorder.enter(createApprovalContext());
  const sandbox = mockSandbox();
  ctx.set(SandboxKey, sandbox.access);
  const step = (current: HarnessSession, input?: HarnessStepInput) =>
    contextStorage.run(ctx, () => createTestKernel(config)(current, recorder.admit(input)));
  const approvalOf = (toolName: string): string => {
    const opened = events.find(
      (event) =>
        event.type === "interaction.opened" &&
        "callId" in event.data.subject &&
        event.data.subject.callId === `call-${toolName}`,
    );
    if (opened?.type !== "interaction.opened") throw new Error(`No approval for ${toolName}.`);
    return opened.data.interactionId;
  };
  const answer = (
    toolName: string,
    optionId: string,
    options: {
      readonly clientContext?: readonly string[];
      readonly id?: string;
      readonly principalId?: string;
      readonly withDelivery?: boolean;
    } = {},
  ): HarnessStepInput => {
    const id = options.id ?? `${toolName}-${optionId}`;
    const input: HarnessStepInput = {
      answers: [
        {
          deliveryId: `d-${id}`,
          interactionId: approvalOf(toolName),
          optionId,
          ...(options.principalId !== undefined && {
            responder: {
              attributes: {},
              authenticator: "test",
              principalId: options.principalId,
              principalType: "user" as const,
            },
          }),
          responseId: `r-${id}`,
        },
      ],
      ...(options.withDelivery === true && {
        deliveries: [{ deliveryId: `d-${id}`, parts: [] }],
      }),
    };
    return options.clientContext === undefined
      ? input
      : attachClientContext(input, options.clientContext);
  };
  return { answer, approvalOf, events, model, sandbox, session, step };
}

describe("approval answers (real AI SDK)", () => {
  it("preserves a newer message when runtime results release an older queued message", async () => {
    const deploy = {
      ...gated("deploy"),
      execute: undefined,
      workflowId: "workflow//./agent/tools/deploy//execute",
    };
    const fixture = setup([deploy]);
    const parked = await fixture.step(fixture.session, { message: "Deploy Alice's release." });
    const running = await fixture.step(parked.session, {
      answers: [
        {
          deliveryId: "d-approve",
          interactionId: fixture.approvalOf("deploy"),
          optionId: "approve",
          responseId: "r-approve",
        },
      ],
      message: "First, check the deployment notes.",
    });
    let resumed = await fixture.step(running.session, {
      message: [
        { text: "Then, notify Bob.", type: "text" },
        {
          data: "Qm9iJ3MgY29udGFjdHM=",
          filename: "bob.txt",
          mediaType: "text/plain",
          type: "file",
        },
      ],
      runtimeActionResults: [
        {
          callId: "call-deploy",
          kind: "tool-result",
          output: "deployed",
          toolName: "deploy",
        },
      ],
    });
    while (resumed.outcome.kind === "continue") resumed = await fixture.step(resumed.session);

    const prompt = JSON.stringify(fixture.model.doStreamCalls.at(-1)?.prompt);
    const history = JSON.stringify(resumed.session.history);
    for (const text of [prompt, history]) {
      expect(text.split("First, check the deployment notes.")).toHaveLength(2);
      expect(text.split("Then, notify Bob.")).toHaveLength(2);
    }
    const files = resumed.session.history.flatMap(({ content }) =>
      Array.isArray(content) ? content.filter((part) => part.type === "file") : [],
    );
    expect(files).toHaveLength(1);
    expect(fixture.sandbox.writes.map(({ path }) => path)).toEqual([
      expect.stringMatching(/bob\.txt$/u),
    ]);
    expect(prompt.indexOf("First, check")).toBeLessThan(prompt.indexOf("Then, notify"));
  });

  it("authorizes a pending approval when a duplicate answer joins its pass", async () => {
    const response = vi.fn<ApprovalResponsePolicy>(() => ({ status: "allowed" }));
    const deploy = gated("deploy", response);
    const fixture = setup([deploy]);
    const parked = await fixture.step(fixture.session, { message: "Deploy Alice's release." });
    const approve = {
      answers: [
        {
          deliveryId: "d-approve",
          interactionId: fixture.approvalOf("deploy"),
          optionId: "approve",
          responseId: "r-approve",
        },
      ],
    };

    const first = await fixture.step(parked.session, approve);
    expect(first.outcome.kind).toBe("continue");
    const result = await fixture.step(first.session, approve);

    expect(response).toHaveBeenCalledOnce();
    expect(deploy.execute).toHaveBeenCalledOnce();
    expect(parkedSteps(result.session)).toEqual([]);
  });

  it("authorizes a pending approval when a sibling's direct answer joins its pass", async () => {
    const response = vi.fn<ApprovalResponsePolicy>(() => ({ status: "allowed" }));
    const deploy = gated("deploy", response);
    const notify = gated("notify");
    const fixture = setup([deploy, notify]);
    const parked = await fixture.step(fixture.session, { message: "Deploy, then tell the team." });

    const first = await fixture.step(parked.session, {
      answers: [
        {
          deliveryId: "d-deploy",
          interactionId: fixture.approvalOf("deploy"),
          optionId: "approve",
          responseId: "r-deploy",
        },
      ],
    });
    expect(first.outcome.kind).toBe("continue");
    const result = await fixture.step(first.session, {
      answers: [
        {
          deliveryId: "d-notify",
          interactionId: fixture.approvalOf("notify"),
          optionId: "approve",
          responseId: "r-notify",
        },
      ],
    });

    expect(response).toHaveBeenCalledOnce();
    expect(deploy.execute).toHaveBeenCalledOnce();
    expect(notify.execute).toHaveBeenCalledOnce();
    expect(parkedSteps(result.session)).toEqual([]);
  });

  it("weighs only each responder's latest unweighed answer to an approval", async () => {
    const response = vi.fn<ApprovalResponsePolicy>(() => ({ status: "allowed" }));
    const deploy = gated("deploy", response);
    const notify = gated("notify", response);
    const fixture = setup([deploy, notify]);
    const parked = await fixture.step(fixture.session, { message: "Deploy, then tell the team." });
    const answer = (responseId: string, toolName: string, principalId: string) => ({
      deliveryId: `d-${responseId}`,
      interactionId: fixture.approvalOf(toolName),
      optionId: "approve",
      responder: { attributes: {}, authenticator: "test", principalId, principalType: "user" },
      responseId,
    });

    let result = await fixture.step(parked.session, {
      answers: [
        answer("r-bob-1", "deploy", "bob"),
        answer("r-bob-2", "deploy", "bob"),
        answer("r-carol", "deploy", "carol"),
        answer("r-bob-3", "deploy", "bob"),
        answer("r-bob-notify", "notify", "bob"),
      ],
    });
    while (result.outcome.kind === "continue") result = await fixture.step(result.session);

    const weighed = response.mock.calls.map(([input]) => [
      input.request.toolName,
      input.response.principal?.principalId,
    ]);
    expect(weighed).toEqual([
      ["deploy", "carol"],
      ["deploy", "bob"],
      ["notify", "bob"],
    ]);
    const settled = fixture.events.flatMap((event) =>
      event.type === "response.settled" &&
      (event.data.responseId === "r-bob-1" || event.data.responseId === "r-bob-2")
        ? [event.data]
        : [],
    );
    expect(settled).toEqual([
      { outcome: "withdrawn", reason: "revised", responseId: "r-bob-1" },
      { outcome: "withdrawn", reason: "revised", responseId: "r-bob-2" },
    ]);
    expect(deploy.execute).toHaveBeenCalledOnce();
    expect(notify.execute).toHaveBeenCalledOnce();
    expect(parkedSteps(result.session)).toEqual([]);
  });

  it.each([
    {
      answer: { optionId: "bogus" },
      feedback: "Respond to this approval with Approve or Cancel.",
      label: "an answer that is neither Approve nor Cancel",
    },
    {
      answer: { optionId: "approve", responder: null },
      feedback: "Authentication is required to respond to this approval.",
      label: "an unauthenticated Approve of the requester's call",
    },
  ])("refuses $label and keeps the approval open", async ({ answer, feedback }) => {
    const deploy = gated("deploy");
    const fixture = setup([deploy]);
    const parked = await fixture.step(fixture.session, { message: "Deploy Alice's release." });

    const result = await fixture.step(parked.session, {
      answers: [
        {
          deliveryId: "d-answer",
          interactionId: fixture.approvalOf("deploy"),
          responseId: "r-answer",
          ...answer,
        },
      ],
    });

    expect(deploy.execute).not.toHaveBeenCalled();
    expect(fixture.events).toContainEqual(
      expect.objectContaining({
        data: { outcome: "refused", reason: feedback, responseId: "r-answer" },
        type: "response.settled",
      }),
    );
    expect(fixture.events.filter((event) => event.type === "interaction.settled")).toEqual([]);
    expect(parkedSteps(result.session)).toHaveLength(1);
  });

  it.each([
    { label: "direct", responsePolicy: false },
    { label: "response-authorized", responsePolicy: true },
  ])("tells the model the note sent with a $label Cancel", async ({ responsePolicy }) => {
    const deploy = gated("deploy", responsePolicy ? () => ({ status: "allowed" }) : undefined);
    const fixture = setup([deploy]);
    const parked = await fixture.step(fixture.session, { message: "Deploy Alice's release." });

    let result = await fixture.step(parked.session, {
      answers: [
        {
          deliveryId: "d-deny",
          interactionId: fixture.approvalOf("deploy"),
          optionId: "deny",
          responseId: "r-deny",
          text: "use 900 instead of 1250",
        },
      ],
    });
    if (responsePolicy) result = await fixture.step(result.session);

    expect(deploy.execute).not.toHaveBeenCalled();
    expect(
      result.session.history
        .flatMap((message) => (message.role === "tool" ? message.content : []))
        .filter((part) => part.type === "tool-result"),
    ).toMatchObject([
      {
        output: {
          reason:
            'Tool execution was denied. The person who denied it wrote: "use 900 instead of 1250"',
          type: "execution-denied",
        },
        toolCallId: "call-deploy",
      },
    ]);
  });

  it("applies clientContext on an approval cancel to the turn's later prompts without extra steps or leaking", async () => {
    const deleteRow = gated("delete_row");
    const audit: HarnessToolDefinition = {
      description: "audit",
      execute: vi.fn(async () => "audited"),
      inputSchema: jsonSchema({ type: "object" }),
      name: "audit",
    };
    const fixture = setup(
      [deleteRow, audit],
      vi
        .fn()
        .mockImplementationOnce(async () =>
          toolCallsStreamResult([
            { input: "{}", toolCallId: "call-delete_row", toolName: "delete_row" },
          ]),
        )
        .mockImplementationOnce(async () =>
          toolCallsStreamResult([{ input: "{}", toolCallId: "call-audit", toolName: "audit" }]),
        )
        .mockImplementationOnce(async () => textStreamResult("Row 3 was not deleted."))
        .mockImplementationOnce(async () => textStreamResult("Next turn reply."))
        .mockImplementation(async () => textStreamResult("EXTRA STEP")),
    );

    const parked = await fixture.step(
      fixture.session,
      attachClientContext({ message: "Delete row 3." }, ["Page: /rows"]),
    );
    const afterCancel = await fixture.step(
      parked.session,
      fixture.answer("delete_row", "deny", { clientContext: ["Page: /rows/3"], id: "cancel" }),
    );
    expect(fixture.model.doStreamCalls).toHaveLength(2);
    expect(afterCancel.outcome.kind).toBe("continue");
    const settled = await fixture.step(afterCancel.session);
    expect(settled.outcome).toEqual({
      kind: "settled",
      turn: { output: "Row 3 was not deleted." },
    });
    expect(fixture.model.doStreamCalls).toHaveLength(3);

    const postCancelPrompt = JSON.stringify(fixture.model.doStreamCalls[1]?.prompt);
    const postAuditPrompt = JSON.stringify(fixture.model.doStreamCalls[2]?.prompt);
    expect(postCancelPrompt).toContain("Page: /rows/3");
    expect(postCancelPrompt).not.toContain('Page: /rows"');
    expect(postAuditPrompt).toContain("Page: /rows/3");
    expect(JSON.stringify(settled.session.history)).not.toContain("Page: /rows/3");

    const nextTurn = await fixture.step(settled.session, { message: "Next turn." });
    expect(nextTurn.outcome.kind).not.toBe("continue");
    expect(JSON.stringify(fixture.model.doStreamCalls[3]?.prompt)).not.toContain("Page: /rows/3");
  });

  it("stays parked on refused or partial approval answers, drops refused clientContext, and preserves accepted context", async () => {
    const deploy = gated("deploy", ({ response }) =>
      response.principal?.principalId === "alice"
        ? { status: "allowed" }
        : { reason: "Only Alice may deploy.", status: "rejected" },
    );
    const notify = gated("notify");
    const fixture = setup([deploy, notify]);
    const parked = await fixture.step(fixture.session, { message: "Deploy and notify." });

    const refusedSync = await fixture.step(
      parked.session,
      fixture.answer("notify", "bogus", {
        clientContext: ["Page: /stale"],
        id: "bogus-1",
        withDelivery: true,
      }),
    );
    expect(refusedSync.outcome).toEqual({ kind: "waiting", hold: { kind: "request" } });
    expect(queuedInput(refusedSync.session.state)).toBeUndefined();

    const replayedRefused = await fixture.step(
      refusedSync.session,
      fixture.answer("notify", "bogus", {
        clientContext: ["Page: /replayed-stale"],
        id: "bogus-1",
        withDelivery: true,
      }),
    );
    expect(replayedRefused.outcome).toEqual({ kind: "waiting", hold: { kind: "request" } });
    expect(queuedInput(replayedRefused.session.state)).toBeUndefined();

    const partial = await fixture.step(
      replayedRefused.session,
      fixture.answer("notify", "approve", { clientContext: ["Page: /notify"], id: "notify" }),
    );
    expect(partial.outcome).toEqual({ kind: "waiting", hold: { kind: "request" } });

    const refusedAfterPartial = await fixture.step(
      partial.session,
      fixture.answer("deploy", "bogus", { clientContext: ["Page: /stale-2"], id: "bogus-2" }),
    );
    expect(refusedAfterPartial.outcome).toEqual({ kind: "waiting", hold: { kind: "request" } });

    let refusedPolicy = await fixture.step(
      refusedAfterPartial.session,
      fixture.answer("deploy", "approve", {
        clientContext: ["Page: /rejected"],
        id: "bob",
        principalId: "bob",
      }),
    );
    while (refusedPolicy.outcome.kind === "continue") {
      refusedPolicy = await fixture.step(refusedPolicy.session);
    }
    expect(refusedPolicy.outcome).toEqual({ kind: "waiting", hold: { kind: "request" } });

    let settled = await fixture.step(
      refusedPolicy.session,
      fixture.answer("deploy", "approve", {
        clientContext: ["Page: /deploy"],
        id: "alice",
        principalId: "alice",
      }),
    );
    while (settled.outcome.kind === "continue") settled = await fixture.step(settled.session);
    expect(settled.outcome.kind).not.toBe("continue");
    expect(fixture.model.doStreamCalls).toHaveLength(2);
    const resumedPrompt = JSON.stringify(fixture.model.doStreamCalls[1]?.prompt);
    expect(resumedPrompt).toContain("Page: /notify");
    expect(resumedPrompt).toContain("Page: /deploy");
    expect(resumedPrompt).not.toContain("Page: /stale");
    expect(resumedPrompt).not.toContain("Page: /replayed-stale");
    expect(resumedPrompt).not.toContain("Page: /rejected");
  });

  it("parks cleanly when approving a workflow tool with clientContext and passes it once results return", async () => {
    const deploy = {
      ...gated("deploy"),
      execute: undefined,
      workflowId: "workflow//./agent/tools/deploy//execute",
    };
    const fixture = setup([deploy]);
    const parked = await fixture.step(fixture.session, { message: "Deploy release." });

    const running = await fixture.step(
      parked.session,
      fixture.answer("deploy", "approve", { clientContext: ["Page: /deploy"], id: "approve" }),
    );
    expect(running.outcome.kind).not.toBe("continue");

    const settled = await fixture.step(running.session, {
      runtimeActionResults: [
        {
          callId: "call-deploy",
          kind: "tool-result",
          output: "deployed",
          toolName: "deploy",
        },
      ],
    });
    expect(settled.outcome.kind).not.toBe("continue");
    expect(fixture.model.doStreamCalls).toHaveLength(2);
    expect(JSON.stringify(fixture.model.doStreamCalls[1]?.prompt)).toContain("Page: /deploy");
  });
});
