import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import type { Approval } from "#approval/definition.js";
import type { CoreAgentInput, CoreSubagentDefinition } from "#embed/core-agent.js";
import { createCoreSession, memory, type CoreSessionHandle } from "#embed/core-session.js";
import { defineBuiltinDurableTool } from "#hosts/fenced/durable-tools.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { createEveAuthPorts } from "#runtime/auth-ports.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import { ALICE, BOB, ofType, turnOutcomes } from "#testing/edge-case-helpers.js";
import { createScriptedModel, type ScriptedModelStep } from "#testing/scripted-model.js";
import { always } from "#tools/approval/policies.js";
import { defineTool, type ToolContext } from "#tools/definition.js";

const SLACK_BOB: SessionAuthContext = {
  attributes: {},
  authenticator: "slack",
  issuer: "T_ACME",
  principalId: "U_BOB",
  principalType: "user",
};

const principalOf = (auth: SessionAuthContext | null | undefined) =>
  auth == null
    ? null
    : {
        authenticator: auth.authenticator,
        issuer: auth.issuer,
        principalId: auth.principalId,
        principalType: auth.principalType,
      };

async function readEvents(session: CoreSessionHandle): Promise<SessionStreamEvent[]> {
  const events: SessionStreamEvent[] = [];
  for await (const event of session.stream({ follow: false })) events.push(event);
  return events;
}

async function waitForIdle(session: CoreSessionHandle): Promise<void> {
  for (;;) {
    const rec = await session.runtime.getRecord(session.sessionId);
    if (rec !== undefined && rec.ownerId === undefined && rec.pendingInputs.length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function waitPendingCount(session: CoreSessionHandle, count: number): Promise<void> {
  while ((await session.pending()).length < count) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const gatedTool = (
  name: string,
  ran: string[],
  approval: Approval = always(),
  onExecute?: (ctx: ToolContext) => void,
) =>
  defineTool({
    approval,
    description: `Run ${name}.`,
    execute: (_input, ctx) => {
      ran.push(name);
      onExecute?.(ctx);
      return { ok: true };
    },
    inputSchema: z.object({}),
  });

const subagentOf = (
  steps: ScriptedModelStep[],
  tools?: CoreAgentInput["tools"],
): CoreSubagentDefinition => ({
  defaultTools: false,
  description: "Test subagent.",
  model: createScriptedModel(steps).model,
  modelContextWindowTokens: 128_000,
  ...(tools !== undefined && { tools }),
});

const openSubagentSession = (
  sessionId: string,
  steps: ScriptedModelStep[],
  subagents: Readonly<Record<string, CoreSubagentDefinition>>,
  extra: {
    readonly hostPorts?: ReturnType<typeof createEveAuthPorts>;
    readonly tools?: CoreAgentInput["tools"];
  } = {},
) =>
  createCoreSession({
    agent: {
      defaultTools: false,
      model: createScriptedModel(steps).model,
      modelContextWindowTokens: 128_000,
      subagents,
      ...(extra.tools !== undefined && { tools: extra.tools }),
    },
    ...(extra.hostPorts !== undefined && { hostPorts: extra.hostPorts }),
    sessionId,
    storage: memory(),
  });

describe("core subagent edge cases", () => {
  it("runs the child's call as its caller while the policy and the call see the approving responder", async () => {
    const policySaw: unknown[] = [];
    const callSaw: unknown[] = [];
    const ran: string[] = [];
    const session = openSubagentSession(
      "edge-child-approval-responder",
      [
        {
          toolCall: {
            id: "call_agent",
            input: { prompt: "Deploy it.", target: "deployer" },
            name: "agent",
          },
        },
        "The child is done.",
      ],
      {
        deployer: subagentOf(
          [{ toolCall: { id: "call_child_deploy", input: {}, name: "deploy" } }, "Child deployed."],
          {
            deploy: gatedTool(
              "deploy",
              ran,
              {
                request: always(),
                response: ({ request, response }) => {
                  policySaw.push({
                    requester: principalOf(request.principal),
                    responder: principalOf(response.principal),
                  });
                  return response.principal.principalId === "U_BOB"
                    ? { status: "allowed" }
                    : { reason: "Only Bob approves deploys.", status: "rejected" };
                },
              },
              (ctx) =>
                void callSaw.push({
                  caller: principalOf(ctx.session.auth.current),
                  responder: principalOf(ctx.approval?.responder),
                }),
            ),
          },
        ),
      },
      { hostPorts: createEveAuthPorts() },
    );

    expect((await session.send("Delegate the deploy.", { auth: ALICE })).status).toBe("parked");
    const [req] = await session.pending();
    expect(
      (await session.answer(req!.interactionId, { optionId: "approve" }, { auth: SLACK_BOB }))
        .status,
    ).toBe("idle");
    expect(ran).toEqual(["deploy"]);
    expect(policySaw).toEqual([
      { requester: principalOf(ALICE), responder: principalOf(SLACK_BOB) },
    ]);
    expect(callSaw).toEqual([{ caller: principalOf(ALICE), responder: principalOf(SLACK_BOB) }]);
    session.close();
  });

  it("cancels only the waiting subagent on the owner's message while ignoring another principal and preserving healthy parallel tasks", async () => {
    let releaseSlow!: () => void;
    const slowWait = new Promise<void>((r) => (releaseSlow = r));
    let markSlowStarted!: () => void;
    const slowStarted = new Promise<void>((r) => (markSlowStarted = r));
    const ran: string[] = [];

    const session = openSubagentSession(
      "edge-supersede-parallel-and-bob",
      [
        {
          toolCalls: [
            {
              id: "call_bg_slow",
              input: { background: true, prompt: "Keep working.", target: "slow_worker" },
              name: "agent",
            },
            {
              id: "call_fg_approval",
              input: { prompt: "Deploy it.", target: "gated_worker" },
              name: "agent",
            },
          ],
        },
        {
          toolCall: { id: "call_wait_slow", input: { taskId: "call_bg_slow" }, name: "task_wait" },
        },
        ({ prompt }) =>
          JSON.stringify(prompt).includes("Child B finished.")
            ? "Healthy child finished."
            : "Missing child B.",
        "Replied to Bob.",
      ],
      {
        gated_worker: subagentOf(
          [
            { toolCall: { id: "call_child_deploy", input: {}, name: "deploy" } },
            "Child A deployed.",
          ],
          { deploy: gatedTool("deploy", ran) },
        ),
        slow_worker: subagentOf([
          async () => {
            markSlowStarted();
            await slowWait;
            return "Child B finished.";
          },
        ]),
      },
    );

    expect((await session.send("Start both subagents.", { auth: ALICE })).status).toBe("parked");
    await slowStarted;
    const [approval] = await session.pending();
    expect(approval?.origin?.call?.name).toBe("deploy");
    expect((await session.send("Bob checking in", { auth: BOB })).queuedOnly).toBe(true);
    expect(await session.pending()).toHaveLength(1);

    const aliceSteer = session.send("Skip deploy and wait for slow worker.", { auth: ALICE });
    releaseSlow();
    const res = await aliceSteer;
    expect(res.settledTurn?.output).toBe("Healthy child finished.");
    expect(ran).toEqual([]);
    await waitForIdle(session);

    const events = await readEvents(session);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed", "turn_1:completed"]);
    expect(
      ofType(events, "interaction.settled").some(
        (e) => e.data.interactionId === approval!.interactionId && e.data.outcome === "withdrawn",
      ),
    ).toBe(true);
    session.close();
  });

  it("does not stop a subagent waiting on its own approval when a typed reply answers an older parent approval", async () => {
    let releaseChild!: () => void;
    const childGate = new Promise<void>((r) => (releaseChild = r));
    const ran: string[] = [];

    const session = openSubagentSession(
      "edge-parent-older-prompt-typed-approve",
      [
        {
          toolCall: {
            id: "call_bg",
            input: { background: true, prompt: "Wait then deploy.", target: "child" },
            name: "agent",
          },
        },
        { toolCall: { id: "call_parent", input: {}, name: "parent_deploy" } },
        { toolCall: { id: "call_wait", input: { taskId: "call_bg" }, name: "task_wait" } },
        "Both deployed.",
      ],
      {
        child: subagentOf(
          [
            async () => (
              await childGate,
              { toolCall: { id: "call_child", input: {}, name: "child_deploy" } }
            ),
            "Child deployed.",
          ],
          { child_deploy: gatedTool("child_deploy", ran) },
        ),
      },
      { tools: { parent_deploy: gatedTool("parent_deploy", ran) } },
    );

    expect((await session.send("Start both.", { auth: ALICE })).status).toBe("parked");
    releaseChild();
    await waitPendingCount(session, 2);

    expect((await session.send("approve", { auth: ALICE })).status).toBe("parked");
    expect(ran).toEqual(["parent_deploy"]);

    const [childApproval] = await session.pending();
    expect(childApproval?.origin?.call?.name).toBe("child_deploy");
    expect(
      (await session.answer(childApproval!.interactionId, { optionId: "approve" }, { auth: ALICE }))
        .status,
    ).toBe("idle");
    expect(ran).toEqual(["parent_deploy", "child_deploy"]);
    session.close();
  });

  it("stops a multi-approval subagent when one approval was answered earlier and the rest are ignored on a later message", async () => {
    const ran: string[] = [];
    const session = openSubagentSession(
      "edge-supersede-multi-approval-subagent",
      [
        {
          toolCall: {
            id: "call_agent",
            input: { prompt: "Deploy and publish.", target: "releaser" },
            name: "agent",
          },
        },
        "Status is green.",
        "Next check done.",
      ],
      {
        releaser: subagentOf(
          [
            {
              toolCalls: [
                { id: "c_deploy", input: {}, name: "deploy" },
                { id: "c_publish", input: {}, name: "publish" },
              ],
            },
            "Child finished.",
          ],
          { deploy: gatedTool("deploy", ran), publish: gatedTool("publish", ran) },
        ),
      },
    );

    await session.send("Kick off two-approval subagent.", { auth: ALICE });
    const [firstApproval] = await session.pending();
    expect(
      (await session.answer(firstApproval!.interactionId, { optionId: "approve" }, { auth: ALICE }))
        .status,
    ).toBe("parked");

    const steered = await session.send("Skip the rest and check status.", { auth: ALICE });
    expect(steered.settledTurn?.output).toBe("Status is green.");
    expect((await session.send("Next check.", { auth: ALICE })).settledTurn?.output).toBe(
      "Next check done.",
    );

    const events = await readEvents(session);
    expect(ran).toEqual([]);
    expect(ofType(events, "interaction.settled")).toHaveLength(2);
    expect(ofType(events, "interaction.settled").every((e) => e.data.outcome === "withdrawn")).toBe(
      true,
    );
    expect(turnOutcomes(events)).toEqual(["turn_0:completed", "turn_1:completed"]);
    session.close();
  });

  it("stops a subagent waiting on a relayed options-only question when the user moves on", async () => {
    const confirmTool = defineBuiltinDurableTool({
      description: "Ask an options-only confirmation.",
      inputSchema: { properties: {}, type: "object" },
      onSteer: "cancel",
      run: async (_input, ctx) => ({
        answer:
          (
            await ctx.ask({
              allowFreeform: false,
              options: [
                { id: "yes", label: "Yes" },
                { id: "no", label: "No" },
              ],
              prompt: "Apply to web?",
            })
          ).optionId ?? "",
      }),
    });
    const session = openSubagentSession(
      "edge-supersede-options-only-question",
      [
        {
          toolCall: {
            id: "call_agent",
            input: { prompt: "Ask to apply.", target: "asker" },
            name: "agent",
          },
        },
        "OK.",
      ],
      {
        asker: subagentOf(
          [{ toolCall: { id: "call_ask", input: {}, name: "confirm_apply" } }, "Child done."],
          { confirm_apply: confirmTool },
        ),
      },
    );

    expect((await session.send("Ask via subagent.", { auth: ALICE })).status).toBe("parked");
    expect((await session.pending())[0]?.request.kind).toBe("question");
    expect(
      (await session.send("Never mind, just say ok.", { auth: ALICE })).settledTurn?.output,
    ).toBe("OK.");
    const events = await readEvents(session);
    expect(ofType(events, "interaction.settled")).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ outcome: "withdrawn" }) }),
    ]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
    session.close();
  });

  it("credits a child's refusal of its share to the answer it came from, not a later one", async () => {
    const ran: string[] = [];
    const child = () =>
      subagentOf([{ toolCall: { id: "c_deploy", input: {}, name: "deploy" } }, "Child deployed."], {
        deploy: gatedTool("deploy", ran),
      });
    const session = openSubagentSession(
      "edge-children-share-refused",
      [
        {
          toolCalls: [
            {
              id: "call_a",
              input: { background: true, prompt: "Deploy a.", target: "a" },
              name: "agent",
            },
            {
              id: "call_b",
              input: { background: true, prompt: "Deploy b.", target: "b" },
              name: "agent",
            },
          ],
        },
        {
          toolCalls: [
            { id: "wait_a", input: { taskId: "call_a" }, name: "task_wait" },
            { id: "wait_b", input: { taskId: "call_b" }, name: "task_wait" },
          ],
        },
        "Both deployed.",
      ],
      { a: child(), b: child() },
    );

    await session.send("Delegate both deploys.", { auth: ALICE });
    await waitPendingCount(session, 2);
    const [a, b] = (await session.pending()).map((r) => r.interactionId);
    expect((await session.answer(a!, { optionId: "approve" }, { auth: BOB })).status).toBe(
      "parked",
    );
    expect((await session.answer(b!, { optionId: "approve" }, { auth: BOB })).status).toBe(
      "parked",
    );
    expect(ran).toEqual([]);
    await session.answer(a!, { optionId: "approve" }, { auth: ALICE });
    expect((await session.answer(b!, { optionId: "approve" }, { auth: ALICE })).status).toBe(
      "idle",
    );
    expect(ran).toEqual(["deploy", "deploy"]);
    session.close();
  });

  it("reports a child cancelled on its own as a failed task instead of an empty completed result", async () => {
    const ran: string[] = [];
    let parentRead = "";
    const session = openSubagentSession(
      "edge-child-cancelled-alone",
      [
        {
          toolCall: {
            id: "call_a",
            input: { background: true, prompt: "Deploy a.", target: "worker" },
            name: "agent",
          },
        },
        "Started worker.",
        { toolCall: { id: "call_wait", input: { taskId: "call_a" }, name: "task_wait" } },
        ({ prompt }) => ((parentRead = JSON.stringify(prompt)), "Reported."),
      ],
      {
        worker: subagentOf(
          [{ toolCall: { id: "call_child", input: {}, name: "deploy" } }, "Child deployed."],
          { deploy: gatedTool("deploy", ran) },
        ),
      },
    );

    await session.send("Delegate the deploy.", { auth: ALICE });
    await waitPendingCount(session, 1);
    const childRuntime = (
      session.runtime as { subagent?: (t: string) => typeof session.runtime }
    ).subagent?.("worker");
    const childId = ofType(await readEvents(session), "child.opened")[0]!.data.sessionId;
    await childRuntime!.cancel(childId);
    expect((await session.send("Check worker result.", { auth: ALICE })).status).toBe("idle");
    expect(ran).toEqual([]);
    expect(parentRead).toContain("cancelled before it finished");
    expect(
      ofType(await readEvents(session), "call.settled").find((e) => e.data.callId === "call_wait")
        ?.data,
    ).toMatchObject({
      outcome: "failed",
    });
    session.close();
  });

  it("keeps another principal's typed answer out of the turn that relays a child's prompt", async () => {
    const ran: string[] = [];
    const session = openSubagentSession(
      "edge-child-foreign-typed-answer",
      [
        {
          toolCall: {
            id: "call_agent",
            input: { prompt: "Deploy it.", target: "deployer" },
            name: "agent",
          },
        },
        "The child is done.",
        "Hello Bob.",
      ],
      {
        deployer: subagentOf(
          [{ toolCall: { id: "c_deploy", input: {}, name: "deploy" } }, "Child deployed."],
          {
            deploy: gatedTool("deploy", ran, {
              request: always(),
              response: () => ({ status: "allowed" }),
            }),
          },
        ),
      },
    );

    expect((await session.send("Delegate the deploy.", { auth: ALICE })).status).toBe("parked");
    expect((await session.send("1", { auth: BOB })).queuedOnly).toBe(true);
    expect(ran).toEqual([]);
    const aliceDone = await session.send("approve", { auth: ALICE });
    expect(aliceDone.settledTurn?.output).toBe("The child is done.");
    expect(ran).toEqual(["deploy"]);
    await waitForIdle(session);

    const events = await readEvents(session);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed", "turn_1:completed"]);
    expect(
      ofType(events, "delivery.consumed").map((e) => [
        e.data.parts.find((p) => p.kind === "text")?.text,
        e.data.turnId,
      ]),
    ).toEqual([
      ["Delegate the deploy.", "turn_0"],
      ["approve", "turn_0"],
      ["1", "turn_1"],
    ]);
    session.close();
  });

  it("retains responder provenance across >32 padded responses and rejects forged approvals from another principal", async () => {
    const ran: string[] = [];
    const session = openSubagentSession(
      "edge-child-padded-responder-eviction",
      [
        {
          toolCall: {
            id: "call_agent",
            input: { prompt: "Deploy and publish.", target: "releaser" },
            name: "agent",
          },
        },
        "Release done.",
      ],
      {
        releaser: subagentOf(
          [
            {
              toolCalls: [
                { id: "c_deploy", input: {}, name: "deploy" },
                { id: "c_publish", input: {}, name: "publish" },
              ],
            },
            "Both done.",
          ],
          {
            deploy: gatedTool("deploy", ran, always()),
            publish: gatedTool("publish", ran, always()),
          },
        ),
      },
    );

    expect((await session.send("Run release.", { auth: ALICE })).status).toBe("parked");
    const pending = await session.pending();
    expect(pending).toHaveLength(2);
    const [first, second] = pending;

    const paddedBatch = (targetId: string, padId: string, prefix: string) => ({
      answers: [
        {
          deliveryId: `${prefix}-d`,
          interactionId: targetId,
          optionId: "approve",
          responseId: `${prefix}-target`,
        },
        ...Array.from({ length: 35 }, (_, idx) => ({
          deliveryId: `${prefix}-d`,
          interactionId: padId,
          optionId: "approve",
          responseId: `${prefix}-pad-${String(idx)}`,
        })),
      ],
      auth: BOB,
      deliveries: [{ deliveryId: `${prefix}-d`, parts: [] }],
    });

    await session.runtime.deliver(
      session.sessionId,
      paddedBatch(first!.interactionId, second!.interactionId, "bob1"),
    );
    await session.runtime.deliver(
      session.sessionId,
      paddedBatch(second!.interactionId, first!.interactionId, "bob2"),
    );
    expect(ran).toEqual([]);
    expect(await session.pending()).toHaveLength(2);

    const firstApproved = await session.answer(
      first!.interactionId,
      { optionId: "approve" },
      { auth: ALICE },
    );
    expect(firstApproved.status).toBe("parked");
    expect(ran).toEqual([]);

    const secondApproved = await session.answer(
      second!.interactionId,
      { optionId: "approve" },
      { auth: ALICE },
    );
    expect(secondApproved.status).toBe("idle");
    expect(secondApproved.settledTurn?.output).toBe("Release done.");
    expect(ran.sort()).toEqual(["deploy", "publish"]);
    session.close();
  });
});
