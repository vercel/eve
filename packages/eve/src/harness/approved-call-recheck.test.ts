import { jsonSchema } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import type { ApprovalContext } from "#approval/definition.js";
import { contextStorage } from "#context/container.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { eventsOf } from "#harness/publication.js";
import { runtimeWait } from "#harness/session-machine/view.js";
import type { HarnessSession } from "#harness/types.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { createApprovalContext } from "#testing/core-session.js";
import { textStreamResult, toolCallsStreamResult } from "#testing/scripted-model.js";
import { filterEventsByType } from "#testing/events.js";
import { readWorkflowToolContinuations } from "#execution/tools/workflow/continuation-state.js";
import { createBareStepRunner, type BareStepRunnerConfig } from "#testing/bare-core-session.js";
import { createProjectionRecorder } from "#testing/session-projection-recorder.js";
import { always, once } from "#tools/approval/policies.js";

const workflow = (
  name: string,
  approval: HarnessToolDefinition["approval"],
  workflowId = `workflow//./agent/tools/${name}//execute`,
): HarnessToolDefinition => ({
  approval,
  description: name,
  inputSchema: jsonSchema({ type: "object" }),
  name,
  workflowId,
});

const toolResults = (session: HarnessSession) =>
  session.history
    .flatMap((message) => (message.role === "tool" ? message.content : []))
    .filter((part) => part.type === "tool-result");

function setup(
  tool: HarnessToolDefinition,
  options: {
    readonly tools?: readonly HarnessToolDefinition[];
    readonly calls?: readonly Parameters<typeof toolCallsStreamResult>[0][];
    readonly finishReason?: Parameters<typeof toolCallsStreamResult>[1];
  } = {},
) {
  const events: SessionEvent[] = [];
  const calls = options.calls ?? [[{ input: "{}", toolCallId: "call-0", toolName: tool.name }]];
  let index = 0;
  const model = new MockLanguageModelV4({
    doStream: vi.fn().mockImplementation(async () => {
      const batch = calls[index++];
      return batch === undefined
        ? textStreamResult("Finished.")
        : toolCallsStreamResult(batch, options.finishReason);
    }),
    modelId: "approval-model",
    provider: "eve-integration-mock",
  });
  const recorder = createProjectionRecorder();
  const config: BareStepRunnerConfig = {
    agent: { model: { id: "approval-model" } },
    capabilities: { requestInput: true },
    handleEvent: async (publication) => {
      recorder.record(eventsOf(publication));
      events.push(...eventsOf(publication));
    },
    hostPorts: {
      host: {
        workflowRuns: {
          interrupt: async () => {},
          send: async () => false,
          start: async (request) => ({
            hookToken: request.hookToken,
            runId: `run-${request.callId}`,
          }),
          stop: async () => {},
        },
      },
    },
    resolveModel: async () => model,
    tools: new Map([tool, ...(options.tools ?? [])].map((entry) => [entry.name, entry])),
  };
  const session: HarnessSession = {
    compaction: {},
    continuationToken: "http:approved-call-recheck",
    history: [],
    sessionId: "approved-call-recheck",
  };
  const step = (
    current: HarnessSession,
    input?: Parameters<ReturnType<typeof createBareStepRunner>>[1],
  ) =>
    contextStorage.run(recorder.enter(createApprovalContext()), () =>
      createBareStepRunner(config)(current, recorder.admit(input)),
    );
  const opened = () => filterEventsByType(events, "interaction.opened");
  const answer = (interactionId: string, optionId = "approve", id = "approve") => ({
    answers: [
      { deliveryId: `delivery-${id}`, interactionId, optionId, responseId: `response-${id}` },
    ],
  });
  return { answer, events, opened, session, step };
}

describe("approved call recheck (real AI SDK)", () => {
  it("remembers approval across inputs through a wrapped policy without clearing another tool", async () => {
    const perTool = once<Record<string, unknown>>();
    const execute = vi.fn(() => "deployed");
    const deploy: HarnessToolDefinition = {
      name: "deploy",
      description: "Deploy Alice's release",
      inputSchema: jsonSchema({ type: "object" }),
      approval: (context) => perTool(Object.freeze({ ...context })),
      execute,
    };
    const call = (toolName: string, environment: string, toolCallId: string) => ({
      toolName,
      toolCallId,
      input: JSON.stringify({ environment }),
    });
    const fixture = setup(deploy, {
      tools: [{ ...deploy, name: "rollback" }],
      calls: [
        [call("deploy", "dev", "first")],
        [call("deploy", "prod", "remembered"), call("rollback", "prod", "different-tool")],
      ],
    });
    const initial = await fixture.step(fixture.session, {
      message: "Help Alice deploy her release.",
    });
    const first = fixture.opened()[0];
    if (first === undefined) throw new Error("Expected approval request");
    await fixture.step(
      JSON.parse(JSON.stringify(initial.session)) as HarnessSession,
      fixture.answer(first.data.interactionId, "approve", "dev"),
    );

    expect(execute).toHaveBeenCalledTimes(2);
    expect(filterEventsByType(fixture.events, "call.started").map((e) => e.data)).toMatchObject([
      { callId: "first", clearedBy: { interactionId: first.data.interactionId } },
      { callId: "remembered", clearedBy: { policy: "approval" } },
    ]);
    expect(fixture.opened()).toHaveLength(2);
    expect(fixture.opened().at(-1)?.data.subject).toEqual({ callId: "different-tool" });
  });

  it.each([
    ["always", "approve", false],
    ["consulted", "approve", false],
    ["once", "deny", false],
    ["once", "approve", true],
  ] as const)(
    "only remembers an approved once prompt (%s, %s)",
    async (policy, optionId, remembered) => {
      const perTool = once();
      const ask = always();
      const execute = vi.fn(() => "deployed");
      const fixture = setup(
        {
          name: "deploy",
          description: "Deploy Alice's release",
          inputSchema: jsonSchema({ type: "object" }),
          execute,
          approval: async (context) => {
            if (context.callId !== "first" || policy === "once") return perTool(context);
            if (policy === "consulted") await perTool(context);
            return ask(context);
          },
        },
        {
          calls: [
            [{ input: "{}", toolCallId: "first", toolName: "deploy" }],
            [{ input: "{}", toolCallId: "second", toolName: "deploy" }],
          ],
        },
      );
      const initial = await fixture.step(fixture.session, {
        message: "Help Alice deploy her release.",
      });
      const request = fixture.opened()[0]!;
      await fixture.step(
        initial.session,
        fixture.answer(request.data.interactionId, optionId, "first"),
      );

      expect(execute).toHaveBeenCalledTimes(remembered ? 2 : optionId === "approve" ? 1 : 0);
      expect(fixture.opened()).toHaveLength(remembered ? 1 : 2);
      if (!remembered) expect(fixture.opened().at(-1)?.data.subject).toEqual({ callId: "second" });
    },
  );

  it.each([
    ["both approve", ["left", "approve"], ["right", "approve"], true],
    ["the later answer declines", ["left", "approve"], ["right", "deny"], false],
    [
      "the later answer, to the earlier prompt, declines",
      ["right", "approve"],
      ["left", "deny"],
      false,
    ],
    ["the later answer approves", ["left", "deny"], ["right", "approve"], true],
  ] as const)(
    "keeps simultaneous once prompts independent, then remembers the latest decision (%s)",
    async (_name, firstAnswer, secondAnswer, remembered) => {
      const execute = vi.fn(() => "deployed");
      const call = (toolCallId: string) => ({ input: "{}", toolCallId, toolName: "deploy" });
      const fixture = setup(
        {
          name: "deploy",
          description: "Deploy Alice's release",
          inputSchema: jsonSchema({ type: "object" }),
          execute,
          approval: once(),
        },
        { calls: [[call("left"), call("right")], [call("later")]] },
      );
      const initial = await fixture.step(fixture.session, {
        message: "Help Alice deploy her releases.",
      });
      const requests = fixture.opened();
      expect(requests).toHaveLength(2);
      const ans = ([prompt, optionId]: readonly [string, string]) =>
        fixture.answer(requests[prompt === "left" ? 0 : 1]!.data.interactionId, optionId, prompt);

      const partial = await fixture.step(initial.session, ans(firstAnswer));
      expect(execute).not.toHaveBeenCalled();
      expect(filterEventsByType(fixture.events, "interaction.settled")).toHaveLength(0);
      await fixture.step(
        JSON.parse(JSON.stringify(partial.session)) as HarnessSession,
        ans(secondAnswer),
      );

      const approvals = [firstAnswer, secondAnswer].filter(
        ([, optionId]) => optionId === "approve",
      );
      expect(execute).toHaveBeenCalledTimes(approvals.length + (remembered ? 1 : 0));
      expect(fixture.opened()).toHaveLength(remembered ? 2 : 3);
      if (!remembered) expect(fixture.opened().at(-1)?.data.subject).toEqual({ callId: "later" });
    },
  );

  it.each([
    [
      "approves the later prompt, then denies the earlier one",
      ["right", "approve"],
      ["left", "deny"],
    ],
    [
      "denies the earlier prompt, then approves the later one",
      ["left", "deny"],
      ["right", "approve"],
    ],
  ] as const)("keeps a denial when one delivery %s", async (_name, firstAnswer, secondAnswer) => {
    const execute = vi.fn(() => "deployed");
    const call = (toolCallId: string) => ({ input: "{}", toolCallId, toolName: "deploy" });
    const fixture = setup(
      {
        name: "deploy",
        description: "Deploy Alice's release",
        inputSchema: jsonSchema({ type: "object" }),
        execute,
        approval: once(),
      },
      { calls: [[call("left"), call("right")], [call("later")]] },
    );
    const initial = await fixture.step(fixture.session, {
      message: "Help Alice deploy her releases.",
    });
    const requests = fixture.opened();
    const ans = ([prompt, optionId]: readonly [string, string]) => ({
      interactionId: requests[prompt === "left" ? 0 : 1]!.data.interactionId,
      optionId,
      deliveryId: "answers",
      responseId: `response-${prompt}`,
    });
    await fixture.step(initial.session, { answers: [ans(firstAnswer), ans(secondAnswer)] });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(fixture.opened()).toHaveLength(3);
    expect(fixture.opened().at(-1)?.data.subject).toEqual({ callId: "later" });
  });

  it("keeps a human-approved call's model output unchanged when its recheck returns a reason", async () => {
    let approved = false;
    const fixture = setup({
      name: "deploy",
      description: "Deploy Alice's release",
      inputSchema: jsonSchema({ type: "object" }),
      execute: () => "deployed",
      approval: () =>
        approved ? { type: "approved", reason: "Release window checked." } : "user-approval",
    });
    const initial = await fixture.step(fixture.session, { message: "Deploy Alice's release." });
    const request = fixture.opened()[0];
    if (request === undefined) throw new Error("Expected approval request");
    approved = true;
    const result = await fixture.step(initial.session, fixture.answer(request.data.interactionId));

    expect(toolResults(result.session)).toMatchObject([
      { output: { type: "text", value: "deployed" } },
    ]);
  });

  it.each([
    [undefined, undefined],
    [() => ({ type: "approved" as const }), { policy: "approval" as const }],
  ])("admits a workflow call after evaluating its policy (%s)", async (policy, clearedBy) => {
    const fixture = setup(workflow("deploy", policy));
    let result = await fixture.step(fixture.session, { message: "Deploy Alice's release." });
    while (result.outcome.kind === "continue") result = await fixture.step(result.session);
    expect(readWorkflowToolContinuations(result.session.state).foreground).toMatchObject([
      {
        state: { callId: "call-0", phase: "running", runId: "run-call-0" },
      },
    ]);
    expect(
      filterEventsByType(fixture.events, "call.started").find((e) => e.data.callId === "call-0")
        ?.data.clearedBy,
    ).toEqual(clearedBy);
  });

  it("admits a human-approved workflow call only after rechecking it", async () => {
    const fixture = setup(workflow("deploy", always()));
    const initial = await fixture.step(fixture.session, { message: "Deploy Alice's release." });
    expect(readWorkflowToolContinuations(initial.session.state).foreground).toEqual([]);
    const request = fixture.opened()[0];
    if (request === undefined) throw new Error("Expected approval request");

    let approved = await fixture.step(initial.session, fixture.answer(request.data.interactionId));
    while (approved.outcome.kind === "continue") approved = await fixture.step(approved.session);
    expect(readWorkflowToolContinuations(approved.session.state).foreground).toMatchObject([
      {
        state: { callId: "call-0", phase: "running", runId: "run-call-0" },
      },
    ]);
    expect(
      filterEventsByType(fixture.events, "call.started").find((e) => e.data.callId === "call-0")
        ?.data.clearedBy,
    ).toEqual({ interactionId: request.data.interactionId });
  });

  it.each([
    ["length", "a denying policy"],
    ["length", "always()"],
    ["other", "a denying policy"],
    ["other", "always()"],
  ] as const)(
    "starts no workflow call from a response that ended early (%s) under %s",
    async (finishReason, policyName) => {
      const policy = vi.fn(
        policyName === "always()"
          ? always()
          : () => ({ type: "denied" as const, reason: "Deploys are frozen." }),
      );
      const fixture = setup(workflow("deploy", policy), { finishReason });

      const result = await fixture.step(fixture.session, { message: "Deploy Alice's release." });

      expect(runtimeWait(result.session.state)).toBeUndefined();
      expect(policy).not.toHaveBeenCalled();
      expect(fixture.opened()).toHaveLength(0);
      expect(toolResults(result.session)).toMatchObject([
        {
          output: {
            type: "error-text",
            value: expect.stringContaining(`finish reason: ${finishReason}`),
          },
          toolCallId: "call-0",
        },
      ]);
    },
  );

  it.each(["local", "workflow", "agent"])(
    "rechecks an approved %s call before execution",
    async (kind) => {
      let frozen = false;
      const policy = vi.fn((ctx: ApprovalContext) =>
        frozen && ctx.session.auth.current?.principalId === "user-1"
          ? { type: "denied" as const, reason: "A change freeze is in effect." }
          : ("user-approval" as const),
      );
      const tool = workflow(
        "deploy",
        policy,
        kind === "agent" ? "workflow//./agent/subagents/release//run" : undefined,
      );
      const execute = vi.fn(() => "deployed");
      const fixture = setup(kind === "local" ? { ...tool, workflowId: undefined, execute } : tool);
      const initial = await fixture.step(fixture.session, { message: "Deploy Alice's release." });
      const request = fixture.opened()[0];
      expect(request?.data.request.kind).toBe("approval");

      frozen = true;
      const start = fixture.events.length;
      const approved = await fixture.step(
        initial.session,
        fixture.answer(request?.data.interactionId ?? ""),
      );

      expect(execute).not.toHaveBeenCalled();
      expect(runtimeWait(approved.session.state)).toBeUndefined();
      expect(policy.mock.calls.at(-1)?.[0].session.auth.current?.principalId).toBe("user-1");
      expect(filterEventsByType(fixture.events.slice(start), "call.settled")).toMatchObject([
        {
          data: {
            callId: "call-0",
            outcome: "rejected",
            output: { code: "TOOL_EXECUTION_DENIED", message: "A change freeze is in effect." },
          },
        },
      ]);
      expect(toolResults(approved.session)).toMatchObject([
        { output: { reason: "A change freeze is in effect.", type: "execution-denied" } },
      ]);
    },
  );

  it.each(["workflow", "agent"])(
    "fails an approved %s call whose dynamic entry changed before dispatch",
    async (kind) => {
      const tool = {
        ...workflow(
          "deploy",
          () => "user-approval" as const,
          kind === "agent" ? "workflow//./agent/subagents/release//run" : undefined,
        ),
        version: "offered",
      };
      const fixture = setup(tool);
      const initial = await fixture.step(fixture.session, { message: "Deploy Alice's release." });
      const request = fixture.opened()[0];

      (tool as { version: string }).version = "changed";
      const start = fixture.events.length;
      const approved = await fixture.step(
        initial.session,
        fixture.answer(request?.data.interactionId ?? ""),
      );

      expect(runtimeWait(approved.session.state)).toBeUndefined();
      expect(filterEventsByType(fixture.events.slice(start), "call.settled")).toMatchObject([
        {
          data: {
            callId: "call-0",
            output:
              'The tool "deploy" changed since it was offered, so the call didn\'t run. If the task still needs it, request it again.',
          },
        },
      ]);
    },
  );
});
