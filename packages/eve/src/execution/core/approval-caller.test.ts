import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import type { Approval, ApprovalResponsePolicy } from "#approval/definition.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import { defineHarness } from "#shared/harness-definition.js";
import { ALICE, BOB, coreTestSession, ofType, withAuthPorts } from "#testing/core-session.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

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
      await new Promise((resolve) => setTimeout(resolve, 10));
      seen.push({ tool: name, caller: ctx.session.auth.current?.principalId ?? null });
      if (ctx.approval !== undefined) {
        approvedBy?.push({ tool: name, responder: ctx.approval.responder.principalId });
      }
      log.push(`end ${name}`);
      return { ran: name };
    },
    inputSchema: z.object({}).passthrough(),
  });
}

function chainStep(options: LanguageModelV4CallOptions) {
  const first = JSON.stringify(options.prompt.find((m) => m.role === "user")?.content);
  const chain = (options.tools ?? [])
    .map((tool) => tool.name)
    .filter((name) => first.includes(name))
    .sort((a, b) => first.indexOf(a) - first.indexOf(b));
  const done = new Set(
    options.prompt.flatMap((message) =>
      message.role === "tool"
        ? message.content.flatMap((part) => (part.type === "tool-result" ? [part.toolName] : []))
        : [],
    ),
  );
  if (first.includes("in parallel")) {
    return done.size > 0
      ? "All done."
      : {
          toolCalls: chain.map((name) => ({ id: `call-${name}`, input: {}, name })),
        };
  }
  const next = chain.find((name) => !done.has(name));
  return next === undefined
    ? "All done."
    : { toolCall: { id: `call-${next}`, input: {}, name: next } };
}

function openChainSession(
  sessionId: string,
  options: {
    readonly firstApproval?: Approval;
    readonly harness?: ReturnType<typeof defineHarness>;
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
  const session = coreTestSession({
    agent: {
      defaultTools: false,
      ...(options.harness !== undefined && { harness: options.harness }),
      tools: {
        deploy_change: recordingTool(
          "deploy_change",
          seen,
          log,
          options.firstApproval ?? { request: always(), response: anyoneResponds },
          approvedBy,
        ),
        publish_change: recordingTool("publish_change", seen, log, secondApproval, approvedBy),
        read_notes: recordingTool("read_notes", seen, log, undefined, approvedBy),
      },
    },
    hostPorts: withAuthPorts(),
    sessionId,
    steps: chainStep,
  });

  async function approvalFor(toolName?: string) {
    const events = await session.readEvents();
    const toolOf = new Map(
      ofType(events, "call.requested").map((e) => [e.data.callId, e.data.capability.name]),
    );
    const pending = await session.pending();
    return pending.find((row) => {
      if (row.request.kind !== "approval") return false;
      if (toolName === undefined) return true;
      const callId = "callId" in row.subject ? row.subject.callId : undefined;
      return callId !== undefined && toolOf.get(callId) === toolName;
    });
  }

  return { approvalFor, approvedBy, log, secondRequesters, seen, session };
}

function deliverAnswers(
  auth: SessionAuthContext | null,
  answers: ReadonlyArray<{
    readonly interactionId: string;
    readonly optionId?: string;
    readonly text?: string;
  }>,
  message?: string,
) {
  const deliveryId = `d_${crypto.randomUUID()}`;
  return {
    answers: answers.map((answer, index) => ({
      ...answer,
      deliveryId,
      responseId: `r_${deliveryId}_${index}`,
    })),
    auth,
    deliveries: [
      {
        deliveryId,
        parts: message === undefined ? [] : [{ kind: "text" as const, text: message }],
      },
    ],
    ...(message !== undefined && { message }),
  };
}

describe("core approval caller identity over coreTestSession", () => {
  it("runs a call another person approves as its requester and records the responder", async () => {
    const { approvalFor, approvedBy, secondRequesters, seen, session } =
      openChainSession("approval-caller-basic");

    expect(
      (
        await session.send("Use deploy_change, then read_notes, then publish_change.", {
          auth: ALICE,
        })
      ).status,
    ).toBe("parked");
    const first = await approvalFor("deploy_change");
    expect(
      (await session.answer(first!.interactionId, { optionId: "approve" }, { auth: BOB })).status,
    ).toBe("parked");
    const second = await approvalFor("publish_change");
    expect(
      (await session.answer(second!.interactionId, { optionId: "approve" }, { auth: ALICE }))
        .status,
    ).toBe("idle");

    expect(seen).toEqual([
      { caller: "alice", tool: "deploy_change" },
      { caller: "alice", tool: "read_notes" },
      { caller: "alice", tool: "publish_change" },
    ]);
    expect(secondRequesters).toEqual(["alice"]);
    expect(approvedBy).toEqual([
      { responder: "bob", tool: "deploy_change" },
      { responder: "alice", tool: "publish_change" },
    ]);
    const events = await session.readEvents();
    expect(ofType(events, "turn.started").map((e) => e.data.turnId)).toEqual(["turn_0"]);
    expect(ofType(events, "turn.settled").map((e) => e.data.turnId)).toEqual(["turn_0"]);
  });

  it("lets the requester steer the turn after someone else approves a call", async () => {
    const { approvalFor, seen, session } = openChainSession("approval-caller-steer");

    await session.send("Use deploy_change, then read_notes, then publish_change.", { auth: ALICE });
    const first = await approvalFor("deploy_change");
    await session.answer(first!.interactionId, { optionId: "approve" }, { auth: BOB });

    const beforeSteer = (await session.readEvents()).length;
    const steered = await session.send("Never mind, skip publishing.", { auth: ALICE });
    expect(steered.status).toBe("idle");

    const after = (await session.readEvents()).slice(beforeSteer);
    expect(ofType(after, "interaction.settled").map((e) => e.data.outcome)).toEqual(["withdrawn"]);
    expect(seen).toEqual([
      { caller: "alice", tool: "deploy_change" },
      { caller: "alice", tool: "read_notes" },
    ]);
  });

  it("lets a message delivered with one answer steer past the step's other approval", async () => {
    const { approvalFor, seen, session } = openChainSession("approval-caller-steer-with-answer", {
      firstApproval: always(),
    });

    await session.send("Call in parallel: deploy_change, publish_change.", { auth: ALICE });
    const deploy = await approvalFor("deploy_change");
    const publish = await approvalFor("publish_change");
    expect(deploy).toBeDefined();
    expect(publish).toBeDefined();

    const done = await session.deliver(
      deliverAnswers(
        ALICE,
        [{ interactionId: publish!.interactionId, optionId: "approve" }],
        "Never mind, skip the deploy.",
      ),
    );
    expect(done.status).toBe("idle");

    const events = await session.readEvents();
    const outcomes = Object.fromEntries(
      ofType(events, "interaction.settled").map((e) => [e.data.interactionId, e.data.outcome]),
    );
    expect(outcomes[deploy!.interactionId]).toBe("withdrawn");
    expect(outcomes[publish!.interactionId]).toBe("accepted");
    expect(seen).toEqual([{ caller: "alice", tool: "publish_change" }]);
  });

  it("keeps the rest of another person's delivery out of the turn their answer resumes", async () => {
    const { approvalFor, secondRequesters, seen, session } =
      openChainSession("approval-caller-mixed");

    await session.send("Use deploy_change, then read_notes, then publish_change.", { auth: ALICE });
    const first = await approvalFor("deploy_change");
    const queuedBob = await session.send("Bob here: also delete the staging database.", {
      auth: BOB,
    });
    expect(queuedBob.queuedOnly).toBe(true);
    const afterBob = await session.answer(
      first!.interactionId,
      { optionId: "approve" },
      { auth: BOB },
    );
    expect(afterBob.status).toBe("parked");

    const second = await approvalFor("publish_change");
    await session.answer(second!.interactionId, { optionId: "approve" }, { auth: ALICE });
    await session.waitForIdle();

    expect(seen).toEqual([
      { caller: "alice", tool: "deploy_change" },
      { caller: "alice", tool: "read_notes" },
      { caller: "alice", tool: "publish_change" },
    ]);
    expect(secondRequesters).toEqual(["alice"]);
    const events = await session.readEvents();
    const received = ofType(events, "delivery.consumed").filter((e) => e.data.parts.length > 0);
    expect(received.map((e) => e.data.turnId)).toEqual(["turn_0", "turn_1"]);
  });

  it("answers the requester's next message after another person's press ends the turn", async () => {
    const { approvalFor, session } = openChainSession("approval-caller-press-next");

    await session.send("Use deploy_change, then read_notes.", { auth: ALICE });
    const first = await approvalFor("deploy_change");
    expect(
      (await session.answer(first!.interactionId, { optionId: "approve" }, { auth: BOB })).status,
    ).toBe("idle");
    expect((await session.send("Thanks, that's all.", { auth: ALICE })).status).toBe("idle");

    const events = await session.readEvents();
    expect(ofType(events, "turn.started").map((e) => e.data.turnId)).toEqual(["turn_0", "turn_1"]);
    expect(ofType(events, "turn.settled").map((e) => e.data.turnId)).toEqual(["turn_0", "turn_1"]);
  });

  it("keeps another person's approval theirs when their delivery also carries a stale answer", async () => {
    const turnAuth: Array<string | null> = [];
    const { approvalFor, seen, session } = openChainSession("approval-caller-stale-mixed", {
      firstApproval: always(),
      harness: defineHarness({
        on: {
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
    });

    await session.send("Use deploy_change, then read_notes, then publish_change.", { auth: ALICE });
    const first = await approvalFor("deploy_change");
    const beforeRefusal = (await session.readEvents()).length;
    await session.deliver(
      deliverAnswers(BOB, [
        {
          interactionId: "answered-earlier",
          optionId: "approve",
          text: "Also drop the staging db.",
        },
        { interactionId: first!.interactionId, optionId: "approve" },
      ]),
    );
    const refusedEvents = (await session.readEvents()).slice(beforeRefusal);
    expect(ofType(refusedEvents, "interaction.settled")).toEqual([]);

    await session.answer(first!.interactionId, { optionId: "approve" }, { auth: ALICE });
    const second = await approvalFor("publish_change");
    await session.answer(second!.interactionId, { optionId: "approve" }, { auth: ALICE });

    const allEvents = await session.readEvents();
    expect(ofType(allEvents, "turn.started").map((e) => e.data.turnId)).toEqual(["turn_0"]);
    expect(ofType(allEvents, "turn.settled").map((e) => e.data.turnId)).toEqual(["turn_0"]);
    expect(seen.map((entry) => entry.caller)).toEqual(["alice", "alice", "alice"]);
    expect(new Set(turnAuth)).toEqual(new Set(["alice"]));
    expect(JSON.stringify(allEvents)).not.toContain("staging db");
  });

  it("exposes the requester as ctx.approval.responder when the tool has no response policy", async () => {
    const { approvalFor, approvedBy, seen, session } = openChainSession(
      "approval-caller-no-response-policy",
      { firstApproval: always() },
    );

    await session.send("Use deploy_change, then read_notes.", { auth: ALICE });
    const deploy = await approvalFor("deploy_change");
    await session.answer(deploy!.interactionId, { optionId: "approve" }, { auth: BOB });
    expect(seen).toEqual([]);
    expect(
      (await session.answer(deploy!.interactionId, { optionId: "approve" }, { auth: ALICE }))
        .status,
    ).toBe("idle");

    expect(seen).toEqual([
      { caller: "alice", tool: "deploy_change" },
      { caller: "alice", tool: "read_notes" },
    ]);
    expect(approvedBy).toEqual([{ responder: "alice", tool: "deploy_change" }]);
    const events = await session.readEvents();
    expect(ofType(events, "response.settled").map((e) => e.data.outcome)).toEqual([
      "refused",
      "applied",
    ]);
  });

  it("never credits an approval sent with null auth to the turn's caller", async () => {
    const { approvalFor, approvedBy, secondRequesters, seen, session } = openChainSession(
      "approval-caller-null-auth",
      { firstApproval: always() },
    );

    await session.send("Use deploy_change, then read_notes, then publish_change.", { auth: ALICE });
    const deploy = await approvalFor("deploy_change");
    const beforeFirst = (await session.readEvents()).length;
    await session.answer(deploy!.interactionId, { optionId: "approve" }, { auth: null });
    expect(ofType((await session.readEvents()).slice(beforeFirst), "interaction.settled")).toEqual(
      [],
    );
    await session.answer(deploy!.interactionId, { optionId: "approve" }, { auth: ALICE });

    const publish = await approvalFor("publish_change");
    const beforeSecond = (await session.readEvents()).length;
    await session.answer(publish!.interactionId, { optionId: "approve" }, { auth: null });
    expect(ofType((await session.readEvents()).slice(beforeSecond), "interaction.settled")).toEqual(
      [],
    );
    await session.answer(publish!.interactionId, { optionId: "approve" }, { auth: ALICE });

    expect(seen.map((entry) => entry.caller)).toEqual(["alice", "alice", "alice"]);
    expect(secondRequesters).toEqual(["alice"]);
    expect(approvedBy).toEqual([
      { responder: "alice", tool: "deploy_change" },
      { responder: "alice", tool: "publish_change" },
    ]);
    const events = await session.readEvents();
    expect(ofType(events, "response.settled").map((e) => e.data.outcome)).toEqual([
      "refused",
      "applied",
      "refused",
      "applied",
    ]);
    for (const row of [deploy!, publish!]) {
      const settled = ofType(events, "interaction.settled").find(
        (e) => e.data.interactionId === row.interactionId,
      );
      expect(settled?.data.outcome).toBe("accepted");
      const decider = settled?.data.cause;
      const response = ofType(events, "response.settled").find(
        (e) =>
          decider !== undefined &&
          "responseId" in decider &&
          e.data.responseId === decider.responseId,
      );
      expect(response?.data.outcome).toBe("applied");
    }
  });

  it("runs approved calls in parallel as their requester", async () => {
    const { approvalFor, log, seen, session } = openChainSession("approval-caller-parallel");

    await session.send("Call in parallel: deploy_change, publish_change.", { auth: ALICE });
    const deploy = await approvalFor("deploy_change");
    const publish = await approvalFor("publish_change");
    await session.answer(deploy!.interactionId, { optionId: "approve" }, { auth: BOB });
    await session.answer(publish!.interactionId, { optionId: "approve" }, { auth: ALICE });

    expect(log.slice(0, 2).every((entry) => entry.startsWith("start "))).toBe(true);
    expect(new Map(seen.map((entry) => [entry.tool, entry.caller]))).toEqual(
      new Map([
        ["deploy_change", "alice"],
        ["publish_change", "alice"],
      ]),
    );
  });
});
