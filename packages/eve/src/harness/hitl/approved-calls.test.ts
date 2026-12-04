import { jsonSchema } from "ai";
import { expect, it, vi } from "vitest";

import { executeToolCall } from "#execution/tool-port/call-executor.js";
import {
  APPROVED_CALL_INTERRUPTED_MESSAGE,
  runApprovedCalls as runApprovedCallsBase,
  signInReports,
} from "#harness/hitl/approved-calls.js";

const runApprovedCalls = (
  input: Omit<Parameters<typeof runApprovedCallsBase>[0], "executeToolCall">,
) => runApprovedCallsBase({ executeToolCall, ...input });
import { approvalAsk } from "#harness/call-outcomes.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionKey } from "#context/keys.js";
import type { AuthorizationChallenge, AuthorizationResult } from "#harness/authorization.js";
import { eventsOf } from "#harness/publication.js";
import type { ApprovedCall } from "#harness/session-machine/state.js";
import { emptySessionView } from "#protocol/session-projection/fold.js";
import type { InteractionRow } from "#protocol/session-projection/tables.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { TurnCancelledError } from "#harness/turn-cancellation.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { ApprovalAsk } from "#harness/session-machine/view.js";
import { initialSessionProjection } from "#protocol/session-projection.js";

const view = () => ({ projection: initialSessionProjection() });

function approval(callId: string, toolName: string): ApprovalAsk {
  return {
    call: { callId, input: {}, toolName },
    interactionId: `approval-${callId}`,
    request: { kind: "approval", prompt: `Approve tool call: ${toolName}` },
  };
}

function tool(name: string, execute: () => Promise<unknown>): HarnessToolDefinition {
  return {
    description: name,
    execute,
    inputSchema: jsonSchema({ type: "object" }),
    name,
  } as HarnessToolDefinition;
}

it("settles calls a cancellation cut short, and keeps their siblings' results", async () => {
  const controller = new AbortController();
  const finished = tool("finished", async () => "done");
  const cut = tool("cut", async () => {
    await Promise.resolve();
    controller.abort(new TurnCancelledError());
    throw controller.signal.reason;
  });
  const execute = { cut: vi.spyOn(cut, "execute"), finished: vi.spyOn(finished, "execute") };

  const result = await runApprovedCalls({
    abortSignal: controller.signal,
    messages: [],
    publish: async () => {},
    view,
    approvals: [approval("call-finished", "finished"), approval("call-cut", "cut")],
    tools: new Map([
      ["finished", finished],
      ["cut", cut],
    ]),
  });

  expect(execute.finished).toHaveBeenCalledOnce();
  expect(execute.cut).toHaveBeenCalledOnce();
  expect(result.settled.map(({ part }) => [part.toolCallId, part.output])).toEqual([
    ["call-finished", { type: "text", value: "done" }],
    ["call-cut", { type: "error-text", value: APPROVED_CALL_INTERRUPTED_MESSAGE }],
  ]);
});

it("leaves a call the cancellation stopped before it started without a result", async () => {
  const controller = new AbortController();
  controller.abort(new TurnCancelledError());
  const unstarted = tool("unstarted", async () => "never");
  const execute = vi.spyOn(unstarted, "execute");

  const result = await runApprovedCalls({
    abortSignal: controller.signal,
    messages: [],
    publish: async () => {},
    view,
    approvals: [approval("call-unstarted", "unstarted")],
    tools: new Map([["unstarted", unstarted]]),
  });

  expect(execute).not.toHaveBeenCalled();
  expect(result.settled).toEqual([]);
});

function challenge(attemptId: string): AuthorizationChallenge {
  return {
    attemptId,
    challenge: { kind: "redirect", url: `https://example.test/${attemptId}` },
    hookUrl: `https://example.test/hook/${attemptId}`,
    name: "github",
  } as AuthorizationChallenge;
}

function signInRow(interactionId: string): InteractionRow {
  return {
    interactionId,
    introducedAt: 0,
    startedAt: "1970-01-01T00:00:00.000Z",
    request: { kind: "sign-in", prompt: "Sign in to GitHub", signIn: { name: "github" } },
    status: "open",
    subject: { callId: `call-${interactionId}` },
  };
}

function stoppedOn(callId: string, attemptId: string): ApprovedCall {
  return { ...approval(callId, callId), signIns: [challenge(attemptId)] };
}

function completion(attemptId: string): AuthorizationResult {
  return {
    attemptId,
    callback: { params: {} },
    hookUrl: `https://example.test/hook/${attemptId}`,
  } as AuthorizationResult;
}

function signInSession(...attemptIds: string[]) {
  const published: SessionEvent[] = [];
  const view = () => ({
    projection: {
      ...initialSessionProjection(),
      view: {
        ...emptySessionView(),
        interactions: Object.fromEntries(attemptIds.map((id) => [id, signInRow(id)])),
      },
    },
  });
  const publish = async (publication: Parameters<typeof eventsOf>[0]) => {
    published.push(...eventsOf(publication));
  };
  const settled = (attemptId: string) =>
    published.filter(
      (event) => event.type === "interaction.settled" && event.data.interactionId === attemptId,
    );
  return { publish, settled, view };
}

it("accepts the sign-in but rejects the call when its approved input no longer validates", async () => {
  const session = signInSession("attempt-lookup");
  const lookup = tool(
    "lookup",
    vi.fn(async () => "never"),
  );
  const definition = {
    ...lookup,
    inputSchema: jsonSchema(
      {
        type: "object",
        properties: { workspaceId: { type: "string" } },
        required: ["workspaceId"],
      },
      { validate: () => ({ success: false, error: new Error("workspaceId is required") }) },
    ),
  };
  const result = await runApprovedCalls({
    abortSignal: undefined,
    messages: [],
    ...session,
    approvals: [stoppedOn("lookup", "attempt-lookup")],
    tools: new Map([["lookup", definition]]),
  });

  expect(lookup.execute).not.toHaveBeenCalled();
  expect(result.settled[0]?.part.output).toEqual({
    type: "error-text",
    value:
      'The approved input is no longer valid for tool "lookup". Request a new tool call and approval.',
  });
  expect(session.settled("attempt-lookup").map((event) => event.data)).toEqual([
    expect.objectContaining({ outcome: "accepted" }),
  ]);
});

it("still reports a failed sign-in when the resumed tool runs and the token exchange fails", async () => {
  const session = signInSession("attempt-lookup");
  const exchange = vi.fn(async () => {
    throw new Error("token exchange failed");
  });
  await runApprovedCalls({
    abortSignal: undefined,
    messages: [],
    ...session,
    approvals: [stoppedOn("lookup", "attempt-lookup")],
    tools: new Map([["lookup", tool("lookup", exchange)]]),
  });

  expect(exchange).toHaveBeenCalledOnce();
  expect(session.settled("attempt-lookup").map((event) => event.data)).toEqual([
    expect.objectContaining({ outcome: "failed", reason: "token exchange failed" }),
  ]);
});

it("reports each group's sign-in while its call holds, with one reporter for the batch", async () => {
  const session = signInSession("attempt-a", "attempt-b");
  const reports = signInReports(session);
  const calls = [stoppedOn("call-a", "attempt-a"), stoppedOn("call-b", "attempt-b")];
  const completed = reports.completed(calls);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seenWhileHeld: Record<string, number> = {};
  const holding = (attemptId: string) =>
    tool(`call-${attemptId.slice(-1)}`, async () => {
      await completed(completion(attemptId));
      seenWhileHeld[attemptId] = session.settled(attemptId).length;
      await held;
      return "done";
    });
  const groups = calls.map((call) =>
    runApprovedCalls({
      abortSignal: undefined,
      messages: [],
      publish: session.publish,
      view: session.view,
      signIns: reports,
      approvals: [call],
      tools: new Map([[call.call.toolName, holding(call.signIns![0]!.attemptId!)]]),
    }),
  );
  await vi.waitFor(() => expect(Object.keys(seenWhileHeld)).toHaveLength(2));
  expect(seenWhileHeld).toEqual({ "attempt-a": 1, "attempt-b": 1 });
  release();
  await Promise.all(groups);
  expect(session.settled("attempt-a")).toHaveLength(1);
  expect(session.settled("attempt-b")).toHaveLength(1);
});

it("settles a sign-in once when two calls complete it at the same time", async () => {
  const session = signInSession("attempt-shared");
  const reports = signInReports(session);
  const calls = [stoppedOn("probe", "attempt-shared"), { ...approval("publish", "publish") }];
  const completed = reports.completed(calls);
  const completing = (name: string) =>
    tool(name, async () => {
      await completed(completion("attempt-shared"));
      return "done";
    });

  await runApprovedCalls({
    abortSignal: undefined,
    messages: [],
    publish: session.publish,
    view: session.view,
    signIns: reports,
    approvals: calls,
    tools: new Map([
      ["probe", completing("probe")],
      ["publish", completing("publish")],
    ]),
  });

  expect(session.settled("attempt-shared").map((event) => event.data)).toEqual([
    expect.objectContaining({ interactionId: "attempt-shared", outcome: "accepted" }),
  ]);
});

it("gives approved tools, policies, prompts, and labels editable copies of frozen checkpoint inputs", async () => {
  const frozenInput = Object.freeze({ items: Object.freeze(["b", "a"]) });
  let policyMutated: string[] | undefined;
  let executeSeen: string[] | undefined;
  const published: SessionEvent[] = [];
  const sorter: HarnessToolDefinition = {
    approval: ({ toolInput }) => {
      const items = (toolInput as { items: string[] }).items;
      items.push("policy-only");
      policyMutated = items;
      return "approved";
    },
    description: "sorter",
    execute: async (input: unknown) => {
      const { items } = input as { items: string[] };
      executeSeen = [...items];
      items.sort();
      return items.join(",");
    },
    inputSchema: jsonSchema({ type: "object" }),
    label: {
      complete: (input) => (input as { items: string[] }).items.sort().join(","),
      start: (input) => (input as { items: string[] }).items.sort().join(","),
    },
    name: "sorter",
  } as HarnessToolDefinition;

  const ctx = new ContextContainer();
  ctx.set(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId: "session-1",
    turn: { id: "turn-1", sequence: 0 },
  });

  const result = await contextStorage.run(ctx, () =>
    runApprovedCalls({
      abortSignal: undefined,
      messages: [],
      publish: async (publication) => {
        published.push(...eventsOf(publication));
      },
      view,
      approvals: [
        {
          ...approval("call-sort", "sorter"),
          call: { callId: "call-sort", input: frozenInput, toolName: "sorter" },
        },
      ],
      tools: new Map([["sorter", sorter]]),
    }),
  );

  expect(policyMutated).toEqual(["b", "a", "policy-only"]);
  expect(executeSeen).toEqual(["b", "a"]);
  expect(result.settled.map(({ part }) => [part.toolCallId, part.output])).toEqual([
    ["call-sort", { type: "text", value: "a,b" }],
  ]);
  expect(published.find((event) => event.type === "call.settled")?.data).toMatchObject({
    label: "a,b",
  });

  const labelAsk = approvalAsk(
    { input: frozenInput, toolCallId: "call-sort", toolName: "sorter" },
    sorter,
    {},
  );
  expect(labelAsk.request.prompt).toBe("Approve a,b?");

  const promptAsk = approvalAsk(
    { input: frozenInput, toolCallId: "call-sort", toolName: "sorter" },
    {
      ...sorter,
      approval: {
        prompt: ({ input }) => (input.items as string[]).sort().join(","),
        request: () => "user-approval",
      },
    },
    {},
  );
  expect(promptAsk.request.prompt).toBe("a,b");
  expect(frozenInput).toEqual({ items: ["b", "a"] });
});
