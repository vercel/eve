import { describe, expect, it } from "vitest";

import {
  approvalScopeOf,
  combineApproval,
  composeCatalogEntry,
  denyOnlyApproval,
  strictestApproval,
  withAgentApproval,
} from "#approval/agent.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import {
  resolveApprovalPolicy,
  type Approval,
  type ApprovalPolicy,
  type ApprovalStatus,
} from "#approval/definition.js";
import { evaluateApproval } from "#approval/evaluation.js";
import { isSteeredResponseContext, markSteeredResponseContext } from "#approval/steered-marker.js";
import { eveGlobalRegistry } from "#shared/eve-global.js";
import { always, never, once, steered } from "#tools/approval/policies.js";

const ctx = (toolName: string, toolInput?: Record<string, unknown>) =>
  ({ abortSignal: new AbortController().signal, callId: "call-1", toolInput, toolName }) as never;

const decide = (approval: Approval | undefined, toolName = "bash") =>
  resolveApprovalPolicy(approval!)(ctx(toolName));

describe("withAgentApproval", () => {
  it("keeps the entry's own approval object when the agent authors none", () => {
    const own: Approval = () => "user-approval";
    expect(withAgentApproval(undefined, own)).toBe(own);
    expect(withAgentApproval(undefined, undefined)).toBeUndefined();
  });

  it("applies the agent's policy alone to an entry without one", async () => {
    expect(await decide(withAgentApproval(always(), undefined))).toBe("user-approval");
  });

  it("returns the stricter status, so the agent can add a gate but never remove one", async () => {
    const cases: [ApprovalStatus, ApprovalStatus, ApprovalStatus][] = [
      ["user-approval", "not-applicable", "user-approval"],
      ["not-applicable", "user-approval", "user-approval"],
      ["approved", "user-approval", "user-approval"],
      [undefined, "approved", "approved"],
      ["user-approval", { type: "denied", reason: "no" }, { type: "denied", reason: "no" }],
    ];
    for (const [agent, own, expected] of cases) {
      expect(
        await decide(
          withAgentApproval(
            () => agent,
            () => own,
          ),
        ),
      ).toEqual(expected);
    }
  });

  it("stops at the agent's denial without running the entry's policy", async () => {
    let ownRan = false;
    const agent: ApprovalPolicy = ({ toolInput }) =>
      String(toolInput?.command).includes("rm -rf")
        ? { type: "denied", reason: "blocked" }
        : undefined;
    const approval = withAgentApproval(agent, () => {
      ownRan = true;
      return "approved";
    });
    expect(await resolveApprovalPolicy(approval!)(ctx("bash", { command: "rm -rf /" }))).toEqual({
      type: "denied",
      reason: "blocked",
    });
    expect(ownRan).toBe(false);
  });

  it("keeps the entry's once() memory when both ask", async () => {
    const approval = withAgentApproval(always(), once());
    const decision = await evaluateApproval(resolveApprovalPolicy(approval!), ctx("deploy"));
    expect(decision.awaitsPerson).toBe(true);
    expect(decision.remember).toBeDefined();
  });

  describe("after a person approved the tool's once()", () => {
    const approvedOnce = {
      memory: {
        pending: [],
        remembered: {
          [JSON.stringify(["deploy", "once"])]: {
            interactionId: "i-1",
            outcome: "accepted" as const,
          },
        },
      },
    };

    it("still asks on every call when the agent's policy asks like always()", async () => {
      const approval = withAgentApproval(always(), once());
      const decision = await evaluateApproval(
        resolveApprovalPolicy(approval!),
        ctx("deploy"),
        approvedOnce,
      );
      expect(decision.awaitsPerson).toBe(true);
    });

    it("runs when the agent's policy asks with once(), which shares the tool's memory", async () => {
      const approval = withAgentApproval(once(), once());
      const decision = await evaluateApproval(
        resolveApprovalPolicy(approval!),
        ctx("deploy"),
        approvedOnce,
      );
      expect(decision).toEqual({ clearedBy: { policy: "approval" }, denied: false });
    });
  });

  it("keeps the entry's prompt and response policy", () => {
    const prompt = () => "Refund?";
    const response = () => ({ status: "allowed" as const });
    const approval = withAgentApproval(never(), { prompt, request: always(), response });
    expect(approval).toMatchObject({ prompt, response });
  });

  it("restricts a custom response policy to the caller when steered() is the agent policy", async () => {
    const alice = {
      attributes: {},
      authenticator: "test",
      principalId: "alice",
      principalType: "user" as const,
    };
    const bob = { ...alice, principalId: "bob" };
    const allowTeam = () => ({ status: "allowed" as const });
    const approval = withAgentApproval(steered(), {
      request: always(),
      response: allowTeam,
    });
    expect(typeof approval).toBe("object");
    const response = (approval as Exclude<Approval, ApprovalPolicy>).response!;
    const responseCtx = (responder: typeof alice) =>
      ({
        auth: {} as never,
        request: { callId: "call-1", interactionId: "int-1", principal: alice, toolName: "deploy" },
        response: { decision: "approve" as const, principal: responder },
        session: { id: "s1", initiator: alice, turn: { id: "t1", sequence: 0 } },
      }) as never;

    const unsteered = responseCtx(bob);
    expect(await response(unsteered)).toEqual({
      status: "allowed",
    });

    const steeredBob = responseCtx(bob);
    markSteeredResponseContext(steeredBob);
    expect(await response(steeredBob)).toMatchObject({
      status: "rejected",
    });
    const steeredAlice = responseCtx(alice);
    markSteeredResponseContext(steeredAlice);
    expect(await response(steeredAlice)).toEqual({
      status: "allowed",
    });

    const toolSteered = withAgentApproval(always(), {
      request: steered(),
      response: allowTeam,
    });
    const toolResponse = (toolSteered as Exclude<Approval, ApprovalPolicy>).response!;
    const steeredToolBob = responseCtx(bob);
    markSteeredResponseContext(steeredToolBob);
    expect(await toolResponse(steeredToolBob)).toMatchObject({ status: "rejected" });

    const wrappedDecision = await evaluateApproval(
      async (evalCtx) => (await steered()(evalCtx)) ?? "not-applicable",
      {
        abortSignal: new AbortController().signal,
        callId: "call-wrapped",
        session: {
          auth: { current: alice, initiator: alice, steeredBy: [bob] },
          id: "s1",
          turn: { id: "t1", sequence: 0 },
        },
        toolName: "deploy",
      } as never,
    );
    expect(wrappedDecision).toMatchObject({ awaitsPerson: true, callerOnly: true });
  });
});

describe("strictestApproval", () => {
  it("leaves the decision to the others when a policy returns undefined", async () => {
    expect(await strictestApproval([() => undefined, () => "approved"])(ctx("bash"))).toBe(
      "approved",
    );
    expect(await strictestApproval([() => undefined])(ctx("bash"))).toBeUndefined();
  });

  it("deduplicates already-composed ancestor policies so combineApproval evaluates each policy once", async () => {
    let parentCalls = 0;
    let childCalls = 0;
    const parent: ApprovalPolicy = () => {
      parentCalls += 1;
      return "approved";
    };
    const child: ApprovalPolicy = () => {
      childCalls += 1;
      return "user-approval";
    };
    const lowered = combineApproval(parent, child);
    const recombined = combineApproval(parent, lowered);
    expect(await decide(recombined, "bash")).toBe("user-approval");
    expect(parentCalls).toBe(1);
    expect(childCalls).toBe(1);
  });
});

describe("approvalScopeOf / denyOnlyApproval / composeCatalogEntry", () => {
  it("classifies structural approval scopes without a boolean flag", () => {
    expect(approvalScopeOf({ name: "bash" })).toBe("inherit");
    expect(approvalScopeOf({ name: "no_reply", interactionOnly: true })).toBe("none");
    expect(approvalScopeOf({ name: "task_wait", frameworkAction: "task-wait" })).toBe("none");
    expect(
      approvalScopeOf({
        name: "web_search",
        behavior: { handling: { kind: "provider-tool" } },
      }),
    ).toBe("none");
    expect(approvalScopeOf({ name: REPLY_TOOL_NAME, frameworkTool: true })).toBe("none");
    expect(approvalScopeOf({ name: REPLY_TOOL_NAME })).toBe("inherit");
    expect(approvalScopeOf({ name: "eve__code", workflowProgram: { tools: true } })).toBe(
      "deny-only",
    );
  });

  it("downgrades non-denied statuses to approved in denyOnlyApproval while preserving denials", async () => {
    expect(await denyOnlyApproval(always())(ctx("eve__code"))).toBe("approved");
    expect(await denyOnlyApproval(() => undefined)(ctx("eve__code"))).toBe("approved");
    expect(
      await denyOnlyApproval(() => ({ reason: "blocked", type: "denied" }))(ctx("eve__code")),
    ).toEqual({ reason: "blocked", type: "denied" });
  });

  it("invokes custom composeAgentApproval once and strips it from the composed entry", async () => {
    let calls = 0;
    const entry: {
      readonly approval?: Approval;
      readonly composeAgentApproval?: (agent: Approval) => { readonly approval?: Approval };
      readonly name: string;
    } = {
      name: "custom",
      composeAgentApproval: (agent: Approval) => {
        calls += 1;
        return { approval: agent };
      },
    };
    const agent = always();
    const composed = composeCatalogEntry(entry, agent);
    expect(calls).toBe(1);
    expect(composed.approval).toBe(agent);
    expect(composed.composeAgentApproval).toBeUndefined();
    expect(await decide(composed.approval)).toBe("user-approval");
  });
});

describe("steered response context marker", () => {
  it("tracks steered response contexts in the shared eve global WeakSet, including frozen objects", () => {
    const frozen = Object.freeze({ responseId: "resp-frozen" });
    expect(isSteeredResponseContext(frozen)).toBe(false);
    markSteeredResponseContext(frozen);
    expect(isSteeredResponseContext(frozen)).toBe(true);

    const shared = eveGlobalRegistry().get("eve.approval.steeredContexts");
    expect(shared).toBeInstanceOf(WeakSet);
    expect((shared as WeakSet<object>).has(frozen)).toBe(true);
  });
});
