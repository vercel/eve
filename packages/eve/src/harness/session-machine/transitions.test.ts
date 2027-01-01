import { describe, expect, it, vi } from "vitest";

import {
  askApprovals,
  askRecheckedApprovals,
  requireSignIn,
  settleLimit,
} from "#harness/hitl/approvals.js";
import { checkResponders } from "#harness/hitl/responders.js";
import { cascade } from "#harness/session-machine/cascade.js";
import { dropClosedRecords, saveTransition, sessionView } from "#harness/session-machine/commit.js";
import { readHitlState } from "#harness/hitl/requests.js";
import { relayedInteractionEvents } from "#execution/hitl/interaction-relay.js";
import type { Relay } from "#harness/hitl/relays.js";
import type { SubagentInteractionHookPayload } from "#channel/types.js";
import {
  awaitSignIns,
  callSignInsSettledCommit,
  CANCELLED_CALL_RESULT,
  cancel,
  clear,
  clearQueuedClientContext,
  completeSignIn,
  controlled,
  discardAttempt,
  endContinuation,
  fail,
  runnableCalls,
  saveContinuations,
  settle,
} from "#harness/session-machine/transitions.js";
import {
  forwardedShareId,
  matchSignIns,
  relay,
  routeAnswer,
  stopInterruptedSteps,
} from "#harness/session-machine/host-transitions.js";
import { sessionEndedFacts } from "#harness/facts.js";
import { directSessionSignInHookToken } from "#execution/callback-hook-tokens.js";
import { callsBackFor, signInsEnded } from "#execution/hitl/sign-in-callbacks.js";
import {
  forwardAgentSessionRequest,
  type AgentSessionRequest,
} from "#execution/agent-sessions/requests.js";
import { createEveConnectionCallbackRoutePath } from "#protocol/routes.js";
import { signInsAnswered } from "#execution/hitl/sign-in-callbacks.js";
import { relayedAnswers } from "#hosts/workflow/subagents/event-proxy-step.js";
import { respondToRemoteAgentSession } from "#execution/agent-sessions/remote.js";
import { remoteAnswers } from "#hosts/workflow/runtime/proxied-deliver-step.js";
import { V26_INPUT_REMOTE_AGENT_PROTOCOL } from "#protocol/remote-agent-protocol.js";
import { protocolTwoAnswersSettledOnForward } from "#backcompat/v26/protocol-two-callback.js";
import type { InteractionRequest } from "#protocol/session-events/families/interaction.js";
import type { ApprovalAsk, Batch } from "#harness/session-machine/state.js";
import { createBatch } from "#harness/session-machine/suspended-steps.js";
import type { SessionView } from "#harness/session-machine/view.js";
import type { AuthorizationChallenge } from "#harness/authorization.js";
import { createStreamChecker } from "#protocol/session-events/checker.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { initialSessionProjection } from "#protocol/session-projection.js";

vi.mock("#execution/public-destination.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#execution/public-destination.js")>()),
  requestPublicDestination: vi.fn((url, _policy, init) =>
    globalThis.fetch(typeof url === "string" ? url : url.href, {
      ...(init.body !== undefined && { body: init.body }),
      headers: init.headers,
      method: init.method,
      redirect: init.redirect,
      signal: init.signal,
    }),
  ),
}));
import { storedProjection } from "#harness/session-machine/view.js";
import { attachClientContext, readClientContext } from "#shared/client-context.js";
import type { HarnessSession } from "#harness/types.js";
import { withOpenTurn, withPublished, withQueuedInput } from "#testing/session-machine.js";

const BASE: HarnessSession = {
  compaction: {},
  continuationToken: "test",
  history: [],
  sessionId: "session-1",
};
const turnId = "turn_0";
const runId = `test_${turnId}_0`;

function viewOf(session: HarnessSession) {
  return sessionView(storedProjection(session.state), session.state);
}

function runningCall(): HarnessSession {
  return withPublished(withOpenTurn(BASE, { sequence: 0, stepIndex: 0, turnId }), [
    {
      data: { callId: "probe", capability: { kind: "tool", name: "auth-probe" }, owner: { runId } },
      scope: { runId, turnId },
      type: "call.requested",
    },
    { data: { callId: "probe" }, scope: { turnId }, type: "call.started" },
  ]);
}

describe("the budget prompt", () => {
  it("refuses an answer that is neither Continue nor Stop, and keeps asking", () => {
    const interactionId = "budget-1";
    const asked = withPublished(withOpenTurn(BASE, { sequence: 0, stepIndex: 0, turnId }), [
      {
        data: {
          interactionId,
          request: {
            kind: "budget",
            options: [{ id: "continue", label: "Continue" }],
            prompt: "?",
          },
          subject: { turnId },
        },
        scope: { turnId },
        type: "interaction.opened",
      },
    ]);
    const answered = withPublished(asked, [
      { data: { deliveryId: "d_1" }, type: "delivery.admitted" },
      {
        data: { deliveryId: "d_1", interactionId, responseId: "r_1", value: { optionId: "maybe" } },
        type: "response.submitted",
      },
      { data: { responseId: "r_1" }, type: "response.admitted" },
    ]);
    const settled = settleLimit(viewOf(answered));

    expect(settled.limit).toBeUndefined();
    expect(settled.events).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ outcome: "refused", responseId: "r_1" }),
        type: "response.settled",
      }),
    ]);
  });
});

describe("requireSignIn", () => {
  it("keeps a sign-in call open and binds its rechecked approval to the original requester", () => {
    const session = runningCall();
    const base = viewOf(session);
    const view: SessionView = {
      ...base,
      turn: {
        ...base.turn,
        batches: [
          createBatch({
            event: { sequence: 0, stepIndex: 0, turnId },
            messages: [
              {
                content: [
                  {
                    input: {},
                    toolCallId: "probe",
                    toolName: "auth-probe",
                    type: "tool-call" as const,
                  },
                ],
                role: "assistant" as const,
              },
            ],
          }),
        ],
      },
    };
    const challenge = {
      attemptId: "attempt-1",
      challenge: { url: "https://example.test/sign-in" },
      hookUrl: "https://example.test/callback",
      name: "auth-probe",
    };
    const call = { callId: "probe", input: {}, toolName: "auth-probe" };
    const requester = {
      attributes: {},
      authenticator: "test-idp",
      principalId: "user-1",
      principalType: "user" as const,
    };
    const { events, turn } = requireSignIn(view, {
      calls: [{ call, connections: ["auth-probe"] }],
      challenges: [challenge],
      requester,
    });

    expect(events.map((event) => event.type)).toEqual(["interaction.opened"]);
    expect(turn.batches[0]?.work[call.callId]).toMatchObject({
      call: { input: call.input, toolName: call.toolName },
      phase: { kind: "awaiting_sign_in", signIns: [challenge] },
    });
    expect(accepted(session, events)).toEqual([]);

    const rechecked = askRecheckedApprovals(
      { ...view, turn },
      {
        requests: [
          {
            call,
            callerOnly: true,
            interactionId: "rechecked-approval",
            request: { kind: "approval", prompt: "Approve?" },
          },
        ],
        responseAuthRequiredRequestIds: [],
      },
    );
    const waiting = viewOf(withPublished(saveTransition(session, rechecked), rechecked.events));
    const result = checkResponders(
      waiting,
      {
        answers: [
          {
            deliveryId: "delivery-other-user",
            interactionId: "rechecked-approval",
            optionId: "approve",
            responder: { ...requester, principalId: "user-2" },
            responseId: "other-user",
          },
          {
            deliveryId: "delivery-requester",
            interactionId: "rechecked-approval",
            optionId: "approve",
            responder: requester,
            responseId: "requester",
          },
        ],
      },
      0,
      undefined,
    );
    expect(result.admit).toEqual(["requester"]);
    expect(result.refused).toEqual([
      {
        responseId: "other-user",
        reason: "Only the person who requested this action can respond to this approval.",
      },
    ]);
  });
});

describe("sessionEndedFacts", () => {
  it("starts a session that ends before it started, so the end has something to end", () => {
    const facts = sessionEndedFacts(initialSessionProjection(), { outcome: "failed" });
    expect(facts.map((event) => event.type)).toEqual(["session.started", "session.ended"]);
  });

  it("doesn't start a session twice", () => {
    const projection = storedProjection(runningCall().state);
    const facts = sessionEndedFacts(projection, { outcome: "completed" });
    expect(facts.filter((event) => event.type === "session.started")).toEqual([]);
  });
});

function busyTurn(): HarnessSession {
  return withPublished(withOpenTurn(BASE, { sequence: 0, stepIndex: 0, turnId }), [
    {
      data: { callId: "tool", capability: { kind: "tool", name: "lookup" }, owner: { runId } },
      scope: { runId, turnId },
      type: "call.requested",
    },
    { data: { callId: "tool" }, scope: { turnId }, type: "call.started" },
    {
      data: { callId: "agent", capability: { kind: "agent", name: "helper" }, owner: { runId } },
      scope: { runId, turnId },
      type: "call.requested",
    },
    {
      data: { kind: "agent", name: "helper", startedBy: { callId: "agent" }, taskId: "task-1" },
      scope: { turnId },
      type: "task.started",
    },
    { data: { callId: "agent", taskId: "task-1" }, scope: { turnId }, type: "call.started" },
    {
      data: {
        interactionId: "approval-1",
        request: { kind: "approval", prompt: "Approve?" },
        subject: { callId: "tool" },
      },
      scope: { turnId },
      type: "interaction.opened",
    },
  ]);
}

function settledBy(events: readonly SessionEvent[]): Record<string, string> {
  const settled: Record<string, string> = {};
  for (const event of events) {
    if (!("outcome" in event.data)) continue;
    const id = Object.entries(event.data).find(([key]) => key.endsWith("Id"))?.[1];
    settled[`${event.type}:${String(id ?? "")}`] = String(event.data.outcome);
  }
  return settled;
}

describe("closing what a turn leaves open", () => {
  it("fails the turn with its run and calls, keeping the task that outlives it", () => {
    const events = committed(viewOf(busyTurn()), (view) =>
      fail(view, { code: "BOOM", message: "It broke." }),
    );

    expect(settledBy(events)).toMatchObject({
      "call.settled:tool": "interrupted",
      "interaction.settled:approval-1": "interrupted",
      "model.settled:test_turn_0_0": "failed",
      "turn.settled:turn_0": "failed",
    });
    expect(events.some((event) => event.type === "task.ended")).toBe(false);
    for (const type of ["model.settled", "turn.settled"]) {
      expect(events.find((event) => event.type === type)).toMatchObject({
        data: { error: { code: "BOOM", message: "It broke." } },
      });
    }
  });

  it("cancels the turn, interrupting what it asked and stopping its work", () => {
    const events = committed(viewOf(busyTurn()), (view) =>
      cancel(view, { cause: { deliveryId: "cancel-1" } }),
    );

    expect(settledBy(events)).toMatchObject({
      "call.settled:tool": "interrupted",
      "interaction.settled:approval-1": "interrupted",
      "turn.settled:turn_0": "cancelled",
    });
    expect(events.find((event) => event.type === "turn.settled")).toMatchObject({
      data: { cause: { deliveryId: "cancel-1" } },
    });
  });

  it("abandons a retried attempt's run and calls, and interrupts a steered one's", () => {
    const retried = committed(viewOf(busyTurn()), (view) =>
      discardAttempt(view, { ending: "retried", runId }),
    );
    expect(settledBy(retried)).toMatchObject({
      "call.settled:tool": "abandoned",
      "model.settled:test_turn_0_0": "abandoned",
    });

    const steered = committed(viewOf(busyTurn()), (view) =>
      discardAttempt(view, { ending: "steered", runId }),
    );
    expect(settledBy(steered)).toMatchObject({
      "call.settled:tool": "interrupted",
      "model.settled:test_turn_0_0": "completed",
    });
  });

  it("ends the session with everything it left open, the task too; its turn didn't fail", () => {
    const projection = storedProjection(busyTurn().state);
    const facts = cascade(projection.view, sessionEndedFacts(projection, { outcome: "failed" }));

    expect(settledBy(facts)).toMatchObject({
      "session.ended:": "failed",
      "task.ended:task-1": "cancelled",
      "turn.settled:turn_0": "cancelled",
    });
    expect(facts.at(-1)?.type).toBe("session.ended");
  });

  it("commits each closure as one line the contract accepts", () => {
    const session = busyTurn();
    const seed = storedProjection(session.state).view;
    for (const events of [
      committed(viewOf(session), (view) => fail(view, { code: "BOOM", message: "It broke." })),
      committed(viewOf(session), (view) =>
        fail(view, { code: "BOOM", message: "It broke.", terminal: true }),
      ),
      committed(viewOf(session), (view) => cancel(view)),
      cascade(seed, sessionEndedFacts(storedProjection(session.state), { outcome: "completed" })),
    ]) {
      const checker = createStreamChecker({ seed });
      expect(
        checker.check({ at: "2026-10-09T00:00:00.000Z", facts: events }, seed!.position),
      ).toEqual([]);
    }
  });

  it("settles the turn and its open deliveries as failed when a terminal failure ends the session", () => {
    const withDelivery = withPublished(busyTurn(), [
      { data: { deliveryId: "d-1" }, type: "delivery.admitted" },
      {
        data: { deliveryId: "d-1", parts: [], turnId },
        scope: { turnId },
        type: "delivery.consumed",
      },
    ]);
    const events = committed(viewOf(withDelivery), (view) =>
      fail(view, { code: "BOOM", message: "It broke.", terminal: true }),
    );
    expect(settledBy(events)).toMatchObject({
      "delivery.settled:d-1": "failed",
      "turn.settled:turn_0": "failed",
    });
    expect(events.find((e) => e.type === "delivery.settled")).toMatchObject({
      data: { deliveryId: "d-1", outcome: "failed", reason: "session-ended" },
    });
    expect(events.find((e) => e.type === "session.ended")).toMatchObject({
      data: { outcome: "failed" },
    });
  });
});

const GITHUB_CALLBACK = {
  attemptId: "github-1",
  challenge: {},
  hookUrl: "https://example.test/cb",
  name: "github",
};

function waitingTurn(): HarnessSession {
  return withPublished(withOpenTurn(BASE, { sequence: 0, stepIndex: 0, turnId }), [
    {
      data: { callId: "tool", capability: { kind: "tool", name: "deploy" }, owner: { runId } },
      scope: { runId, turnId },
      type: "call.requested",
    },
    {
      data: {
        interactionId: "approval-1",
        request: { kind: "approval", prompt: "Approve deploy?" },
        subject: { callId: "tool" },
      },
      scope: { turnId },
      type: "interaction.opened",
    },
    {
      data: {
        interactionId: "github-1",
        request: {
          kind: "sign-in",
          prompt: "Sign in to GitHub",
          signIn: { callbackUrl: "https://example.test/cb", name: "github" },
        },
        subject: { turnId },
      },
      scope: { turnId },
      type: "interaction.opened",
    },
  ]);
}

function accepted(session: HarnessSession, events: readonly SessionEvent[]) {
  const seed = storedProjection(session.state).view;
  return createStreamChecker({ seed }).check(
    { at: "2026-10-10T00:00:00.000Z", facts: events },
    seed!.position,
  );
}

describe("controls and callbacks as deliveries", () => {
  it("admits a cancel, ends the turn naming it, and applies it, in one commit", () => {
    const session = waitingTurn();
    const delivery = { deliveryId: "cancel-1", principal: { id: "alice", type: "user" } };
    const events = committed(viewOf(session), (view) =>
      controlled(delivery, "cancel", (cause) => cancel(view, { cause })),
    );

    expect(events[0]).toEqual({
      data: {
        deliveryId: "cancel-1",
        principal: delivery.principal,
        source: { control: "cancel" },
      },
      type: "delivery.admitted",
    });
    expect(events.find((event) => event.type === "turn.settled")).toMatchObject({
      data: { cause: { deliveryId: "cancel-1" }, outcome: "cancelled" },
    });
    expect(events.at(-1)).toEqual({
      data: { deliveryId: "cancel-1", outcome: "applied" },
      type: "delivery.settled",
    });
    expect(accepted(session, events)).toEqual([]);
  });

  it("clears by closing the turn and withdrawing its requests before an empty selection", () => {
    const session = waitingTurn();
    const transition = clear(viewOf(session), { cause: { deliveryId: "clear-1" } });
    const events = cascade(viewOf(session).projection.view, transition.events);
    const saved = saveTransition(withPublished(session, events), transition);
    const cleared = dropClosedRecords(saved, storedProjection(saved.state));
    expect(readHitlState(cleared.state).signIns).toEqual([]);
    expect(readHitlState(cleared.state).responders).toEqual({});

    expect(settledBy(events)).toMatchObject({
      "interaction.settled:approval-1": "interrupted",
      "interaction.settled:github-1": "interrupted",
      "turn.settled:turn_0": "cancelled",
    });
    expect(events.at(-1)).toMatchObject({
      data: { kind: "clear", outcome: "completed", selects: null },
      type: "context.settled",
    });
    expect(accepted(session, events)).toEqual([]);
  });

  it.each(["cancel", "clear"] as const)(
    "%s settles input the turn queued but never read as ignored",
    (control) => {
      const admitted = withPublished(waitingTurn(), [
        { data: { deliveryId: "d-typed" }, type: "delivery.admitted" },
        { data: { deliveryId: "d-kept" }, type: "delivery.admitted" },
        { data: { deliveryId: "d-kept", parts: [], turnId }, type: "delivery.consumed" },
      ]);
      const queued = withQueuedInput(admitted, {
        deliveries: [
          { deliveryId: "d-typed", parts: [] },
          { deliveryId: "d-kept", parts: [] },
        ],
        message: "approve",
      });
      const view = viewOf(queued);
      const transition = control === "cancel" ? cancel(view) : clear(view);
      const events = cascade(view.projection.view, transition.events);

      expect(settledBy(events)).toMatchObject({
        "delivery.settled:d-typed": "ignored",
        "delivery.settled:d-kept": "handled",
      });
      expect(transition.turn).not.toHaveProperty("queued");
      expect(accepted(queued, events)).toEqual([]);
    },
  );

  it("completes a responder's sign-in from its callback without recording the provider's payload", () => {
    const session = waitingTurn();
    const { events } = completeSignIn(viewOf(session), {
      completions: [{ ...GITHUB_CALLBACK, candidateId: "answer-1" }],
      declined: new Set(),
    });

    expect(events.map((event) => event.type)).toEqual([
      "delivery.admitted",
      "response.submitted",
      "response.settled",
      "interaction.settled",
      "delivery.settled",
    ]);
    expect(events[1]?.data).toEqual({
      deliveryId: "callback_github-1",
      interactionId: "github-1",
      responseId: "response_callback_github-1",
    });
    expect(events[3]).toMatchObject({
      data: { cause: { responseId: "response_callback_github-1" }, outcome: "accepted" },
    });
    expect(accepted(session, events)).toEqual([]);
  });

  it("settles a sign-in that no call owns accepted from its callback", () => {
    const { events } = completeSignIn(viewOf(waitingTurn()), {
      completions: [GITHUB_CALLBACK],
      declined: new Set(),
    });
    expect(events.find((event) => event.type === "interaction.settled")?.data).toMatchObject({
      outcome: "accepted",
    });
  });

  it("settles a sign-in that no call owns declined from a refused callback", () => {
    const { events } = completeSignIn(viewOf(waitingTurn()), {
      completions: [GITHUB_CALLBACK],
      declined: new Set([GITHUB_CALLBACK.attemptId]),
    });
    expect(events.find((event) => event.type === "interaction.settled")?.data).toMatchObject({
      outcome: "declined",
      reason: "access_denied",
    });
  });

  it("defers settlement for deferred callbacks on non-tool sign-ins until OAuth completion verifies state", () => {
    const { events } = completeSignIn(viewOf(waitingTurn()), {
      completions: [GITHUB_CALLBACK],
      declined: new Set(),
      deferred: new Set([GITHUB_CALLBACK.attemptId]),
    });
    expect(events).toEqual([]);
  });

  it("ignores a callback for a sign-in that already ended", () => {
    const { events } = completeSignIn(viewOf(BASE), {
      completions: [GITHUB_CALLBACK],
      declined: new Set(),
    });
    expect(events).toEqual([]);
  });
});

function signIn(name: string): AuthorizationChallenge {
  return { attemptId: `${name}-1`, challenge: {}, hookUrl: `https://example.test/${name}`, name };
}

function stoppedCall(callId: string, connection: string) {
  return {
    call: { callId, input: { service: "api" }, toolName: "deploy" },
    connections: [connection],
  };
}

function stoppedOnSignIns(callIds: readonly string[], connections: readonly string[]) {
  const session = withPublished(withOpenTurn(BASE, { sequence: 0, stepIndex: 0, turnId }), [
    ...callIds.flatMap((callId): SessionEvent[] => [
      {
        data: { callId, capability: { kind: "tool", name: "deploy" }, owner: { runId } },
        scope: { runId, turnId },
        type: "call.requested",
      },
      { data: { callId }, scope: { turnId }, type: "call.started" },
    ]),
    ...connections.map((name): SessionEvent => ({
      data: {
        interactionId: `${name}-1`,
        request: { kind: "sign-in", prompt: `Sign in to ${name}`, signIn: { name } },
        subject: { turnId },
      },
      scope: { turnId },
      type: "interaction.opened",
    })),
  ]);
  const step = awaitSignIns(
    createBatch({
      event: { sequence: 0, stepIndex: 0, turnId },
      messages: [
        {
          content: callIds.map((callId) => ({
            input: { service: "api" },
            toolCallId: callId,
            toolName: "deploy",
            type: "tool-call" as const,
          })),
          role: "assistant",
        },
      ],
    }),
    {
      challenges: connections.map(signIn),
      stopped: callIds.map((callId, index) => stoppedCall(callId, connections[index]!)),
    },
  );
  const base = viewOf(session);
  const view: SessionView = {
    ...base,
    signIns: connections.map(signIn),
    turn: { ...base.turn, batches: [step] },
  };
  return { session, step, view };
}

describe("settle", () => {
  it("settles and counts the spend only of a call the view still records", () => {
    const base = viewOf(runningCall());
    const results = ["probe", "pruned"].map((callId) => ({
      part: {
        output: { type: "text" as const, value: "done" },
        toolCallId: callId,
        toolName: "auth-probe",
        type: "tool-result" as const,
      },
      result: { callId, kind: "tool-result" as const, output: "done", toolName: "auth-probe" },
      usage: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 5, outputTokens: 1 },
    }));
    const view: SessionView = {
      ...base,
      turn: {
        ...base.turn,
        batches: [
          createBatch({
            event: { sequence: 0, stepIndex: 0, turnId },
            messages: [
              {
                content: results.map(({ part }) => ({
                  input: {},
                  toolCallId: part.toolCallId,
                  toolName: "auth-probe",
                  type: "tool-call" as const,
                })),
                role: "assistant" as const,
              },
            ],
          }),
        ],
      },
    };

    const { events, history } = settle(view, { results });
    const commit = history !== undefined && "append" in history ? history.append : [];

    expect(commit.at(-1)?.content).toHaveLength(2);
    expect(events).toMatchObject([
      { data: { callId: "probe" }, type: "call.settled" },
      { data: { owner: { callId: "probe" } }, type: "usage.recorded" },
    ]);
  });

  it("keeps a settled call's first result for the model, as the projection does", () => {
    const toolCall = (toolCallId: string) => ({
      input: {},
      toolCallId,
      toolName: "auth-probe",
      type: "tool-call" as const,
    });
    const resultOf = (value: string) => ({
      part: {
        output: { type: "text" as const, value },
        toolCallId: "probe",
        toolName: "auth-probe",
        type: "tool-result" as const,
      },
    });
    const base = viewOf(runningCall());
    const batch = createBatch({
      event: { sequence: 0, stepIndex: 0, turnId },
      messages: [{ content: [toolCall("probe"), toolCall("later")], role: "assistant" }],
    });
    const first = settle(
      { ...base, turn: { ...base.turn, batches: [batch] } },
      {
        results: [resultOf("first")],
      },
    );
    const settled = withPublished(saveTransition(runningCall(), first), first.events);

    const again = settle(viewOf(settled), { results: [resultOf("second")] });

    expect(again.events).toEqual([]);
    expect(again.turn?.batches[0]?.work.probe?.phase).toMatchObject({
      kind: "settled",
      result: { value: "first" },
    });
  });
});

describe("calls a sign-in stopped", () => {
  it("runs each call once its own sign-ins call back and leaves success reporting to the call", () => {
    const { session, step, view } = stoppedOnSignIns(["call-1", "call-2"], ["google", "slack"]);
    const runnable = (at: SessionView) => runnableCalls(at, step).map(({ call }) => call.callId);
    expect(
      Object.entries(step.work)
        .filter(([, work]) => work.phase.kind === "awaiting_sign_in")
        .map(([callId]) => callId),
    ).toEqual(["call-1", "call-2"]);
    expect(runnable(view)).toEqual([]);

    const matched: SessionView = {
      ...view,
      signIns: matchSignIns(view, { attemptIds: ["google-1"] }).signIns!,
    };
    expect(
      completeSignIn(matched, { completions: [signIn("google")], declined: new Set() }).events,
    ).toEqual([]);
    expect(runnable(matched)).toEqual(["call-1"]);

    const [first, second] = Object.entries(step.work).map(([callId, work]) => ({
      call: { callId, ...work.call },
      ...(work.phase.kind === "awaiting_sign_in" && { signIns: work.phase.signIns }),
    }));
    const callSignInsSettled = (
      ...args: Parameters<typeof callSignInsSettledCommit>
    ): readonly SessionEvent[] => callSignInsSettledCommit(...args) ?? [];
    const accepted_ = callSignInsSettled(matched, first!);
    expect(accepted_.map((event) => event.type)).toEqual([
      "delivery.admitted",
      "response.submitted",
      "response.settled",
      "interaction.settled",
      "delivery.settled",
    ]);
    expect(settledBy(accepted_)).toMatchObject({ "interaction.settled:google-1": "accepted" });
    expect(accepted(session, accepted_)).toEqual([]);

    const failed = callSignInsSettled(matched, second!, {
      reason: "invalid_grant",
      retryable: false,
    });
    expect(failed.find((event) => event.type === "interaction.settled")?.data).toEqual({
      cause: { responseId: "response_callback_slack-1" },
      interactionId: "slack-1",
      outcome: "failed",
      reason: "invalid_grant",
      response: { retryable: false },
    });
    expect(accepted(session, failed)).toEqual([]);

    const { events: declined } = completeSignIn(matched, {
      completions: [signIn("slack")],
      declined: new Set(["slack-1"]),
    });
    expect(declined.find((event) => event.type === "interaction.settled")?.data).toMatchObject({
      interactionId: "slack-1",
      outcome: "declined",
      reason: "access_denied",
    });
    expect(accepted(session, declined)).toEqual([]);
    const afterDecline = viewOf(withPublished(session, declined));
    expect(callSignInsSettled(afterDecline, second!)).toEqual([]);
  });

  it("keeps the approval of an approved call that a sign-in stops again", () => {
    const stopped = stoppedCall("call-1", "google");
    const step: Batch = {
      assistant: [
        {
          content: [{ input: {}, toolCallId: "call-1", toolName: "deploy", type: "tool-call" }],
          role: "assistant",
        },
      ],
      key: { sequence: 0, stepIndex: 0, turnId },
      work: {
        "call-1": {
          call: { input: stopped.call.input, toolName: stopped.call.toolName },
          phase: { interactionId: "approval-1", kind: "ready" },
        },
      },
    };
    const next = awaitSignIns(step, { challenges: [signIn("google")], stopped: [stopped] });
    expect(next.work["call-1"]).toMatchObject({
      call: { input: stopped.call.input, toolName: stopped.call.toolName },
      phase: { interactionId: "approval-1", kind: "awaiting_sign_in", signIns: [signIn("google")] },
    });
  });

  it("cancels the call a sign-in stopped with its turn, answering it as cancelled", () => {
    const { view } = stoppedOnSignIns(["call-1"], ["google"]);
    const transition = cancel(view);

    expect(settledBy(committed(view, () => transition))).toMatchObject({
      "call.settled:call-1": "interrupted",
      "interaction.settled:google-1": "interrupted",
      "turn.settled:turn_0": "cancelled",
    });
    expect(transition.turn.batches).toEqual([]);
    expect(JSON.stringify(transition.history)).toContain(CANCELLED_CALL_RESULT);
  });
});

describe("routing answers", () => {
  it("ignores a child settlement for a local request or another call's mirror", () => {
    const parent = runningCall();
    const mirror = withPublished(
      parent,
      relay(viewOf(parent), {
        payload: {
          kind: "subagent-interaction",
          callId: "probe",
          childSessionId: "child-1",
          subagentName: "deployer",
          events: [
            {
              type: "interaction.opened",
              data: {
                interactionId: "remote",
                request: { kind: "question", prompt: "Continue?" },
                subject: { turnId: "child-turn" },
              },
            },
          ],
        },
      }).events,
    );
    for (const [session, interactionId, callId] of [
      [waitingTurn(), "approval-1", "tool"],
      [mirror, "remote", "another-call"],
    ] as const) {
      const ending = relay(viewOf(session), {
        payload: {
          kind: "subagent-interaction",
          callId,
          childSessionId: "child-1",
          subagentName: "deployer",
          events: [{ type: "interaction.settled", data: { interactionId, outcome: "accepted" } }],
        },
      });
      expect(ending.events).toEqual([]);
    }
  });

  it("mirrors a child's request only about a call this session still runs", () => {
    const parent = runningCall();
    const asks = (callId: string) =>
      relay(viewOf(parent), {
        payload: {
          kind: "subagent-interaction",
          callId,
          childSessionId: "child-1",
          subagentName: "deployer",
          events: [
            {
              type: "interaction.opened",
              data: {
                interactionId: "remote",
                request: { kind: "question", prompt: "Continue?" },
                subject: { turnId: "child-turn" },
              },
            },
          ],
        },
      }).events;
    expect(asks("probe")).toMatchObject([
      {
        data: {
          origin: { interactionId: "remote", sessionId: "child-1" },
          subject: { callId: "probe" },
        },
        type: "interaction.opened",
      },
    ]);
    expect(asks("never-made")).toEqual([]);
  });

  it("keeps mirroring a settled call while its serving task is running", () => {
    const replied = withPublished(busyTurn(), [
      { type: "call.settled", data: { callId: "agent", outcome: "completed", output: {} } },
    ]);
    const asks = (session: HarnessSession) =>
      relay(viewOf(session), {
        payload: {
          kind: "subagent-interaction",
          callId: "agent",
          childSessionId: "child-1",
          subagentName: "helper",
          events: [
            {
              type: "interaction.opened",
              data: {
                interactionId: "remote",
                request: { kind: "question", prompt: "Continue?" },
                subject: { turnId: "child-turn" },
              },
            },
          ],
        },
      }).events;

    expect(asks(replied)).toMatchObject([
      { type: "interaction.opened", data: { subject: { callId: "agent" } } },
    ]);
    const ended = withPublished(replied, [
      { type: "task.ended", data: { taskId: "task-1", outcome: "completed" } },
    ]);
    expect(asks(ended)).toEqual([]);
  });

  it("keeps mirroring a later call a running task took, after that call settles", () => {
    const later = withPublished(busyTurn(), [
      { type: "call.settled", data: { callId: "agent", outcome: "completed", output: {} } },
      {
        data: {
          callId: "agent-2",
          capability: { kind: "agent", name: "helper" },
          owner: { runId },
        },
        scope: { runId, turnId },
        type: "call.requested",
      },
      { data: { callId: "agent-2", taskId: "task-1" }, scope: { turnId }, type: "call.started" },
      { type: "call.settled", data: { callId: "agent-2", outcome: "completed", output: {} } },
    ]);
    const { events } = relay(viewOf(later), {
      payload: {
        kind: "subagent-interaction",
        callId: "agent-2",
        childSessionId: "child-2",
        subagentName: "helper",
        events: [
          {
            type: "interaction.opened",
            data: {
              interactionId: "remote",
              request: { kind: "question", prompt: "Continue?" },
              subject: { turnId: "child-turn" },
            },
          },
        ],
      },
    });

    expect(events).toMatchObject([
      { type: "interaction.opened", data: { subject: { callId: "agent-2" } } },
    ]);
  });

  it("keeps mirroring a running task's questions after later turns prune the call that started it", () => {
    const endTurn = (session: HarnessSession, sequence: number) => {
      const turn = `turn_${sequence}`;
      const run = `test_${turn}_0`;
      return withPublished(session, [
        {
          data: { outcome: "completed", runId: run },
          scope: { runId: run, turnId: turn },
          type: "model.settled",
        },
        {
          data: { outcome: "completed", turnId: turn },
          scope: { turnId: turn },
          type: "turn.settled",
        },
      ]);
    };
    const run = "test_turn_0_0";
    let session = withPublished(
      withOpenTurn(BASE, { sequence: 0, stepIndex: 0, turnId: "turn_0" }),
      [
        {
          data: {
            callId: "agent",
            capability: { kind: "agent", name: "helper" },
            owner: { runId: run },
          },
          scope: { runId: run, turnId: "turn_0" },
          type: "call.requested",
        },
        {
          data: { kind: "agent", name: "helper", startedBy: { callId: "agent" }, taskId: "task-1" },
          scope: { turnId: "turn_0" },
          type: "task.started",
        },
        {
          data: { callId: "agent", taskId: "task-1" },
          scope: { turnId: "turn_0" },
          type: "call.started",
        },
        { data: { callId: "agent", outcome: "completed", output: {} }, type: "call.settled" },
      ],
    );
    session = endTurn(session, 0);
    for (const sequence of [1, 2]) {
      session = endTurn(
        withOpenTurn(session, { sequence, stepIndex: 0, turnId: `turn_${sequence}` }),
        sequence,
      );
    }
    expect(viewOf(session).projection.view.calls.agent).toBeUndefined();

    const { events } = relay(viewOf(session), {
      payload: {
        kind: "subagent-interaction",
        callId: "agent",
        childSessionId: "child-1",
        subagentName: "helper",
        events: [
          {
            type: "interaction.opened",
            data: {
              interactionId: "remote",
              request: { kind: "question", prompt: "Continue?" },
              subject: { turnId: "child-turn" },
            },
          },
        ],
      },
    });
    expect(events).toMatchObject([
      { type: "interaction.opened", data: { subject: { callId: "agent" } } },
    ]);
  });

  it("submits a forwarded answer only for an open request and a delivery it knows", () => {
    const session = waitingTurn();
    const { events } = routeAnswer(viewOf(session), {
      decided: [],
      deliveries: [
        {
          deliveryId: "d-answer",
          metadata: { ticket: "ENG-42" },
          source: { channel: "slack", channelName: "support-slack" },
        },
      ],
      forwarded: [
        { deliveryId: "d-answer", interactionId: "approval-1", responseId: "r-1" },
        { deliveryId: "d-answer", interactionId: "gone", responseId: "r-2" },
        { deliveryId: "d-unknown", interactionId: "approval-1", responseId: "r-3" },
      ],
    });
    expect(events[0]).toMatchObject({
      data: {
        deliveryId: "d-answer",
        metadata: { ticket: "ENG-42" },
        source: { channel: "slack", channelName: "support-slack" },
      },
      type: "delivery.admitted",
    });

    expect(
      events.filter((event) => event.type === "response.submitted").map((event) => event.data),
    ).toEqual([{ deliveryId: "d-answer", interactionId: "approval-1", responseId: "r-1" }]);
    expect(accepted(session, events)).toEqual([]);
  });

  it("withdraws open interactions once and skips already decided or missing ones", () => {
    const session = waitingTurn();
    const decided = routeAnswer(viewOf(session), {
      decided: [
        { answer: { interactionId: "approval-1", optionId: "approve" }, outcome: "accepted" },
      ],
      deliveries: [{ deliveryId: "d-answer" }],
      forwarded: [{ deliveryId: "d-answer", interactionId: "approval-1", responseId: "r-1" }],
      withdrawn: ["approval-1", "approval-1", "missing"],
    }).events;
    expect(decided.filter((event) => event.type === "interaction.settled")).toEqual([
      {
        data: {
          cause: { responseId: "r-1" },
          interactionId: "approval-1",
          outcome: "accepted",
          response: { optionId: "approve" },
        },
        type: "interaction.settled",
      },
    ]);
    expect(accepted(session, decided)).toEqual([]);

    const withdrawn = committed(viewOf(session), (view) =>
      routeAnswer(view, {
        decided: [],
        deliveries: [{ deliveryId: "d-answer" }],
        forwarded: [{ deliveryId: "d-answer", interactionId: "approval-1", responseId: "r-1" }],
        withdrawn: ["approval-1", "approval-1", "missing"],
      }),
    );
    expect(withdrawn.filter((event) => event.type === "response.settled")).toMatchObject([
      {
        data: { outcome: "withdrawn", reason: "asker-ended", responseId: "r-1" },
        type: "response.settled",
      },
    ]);
    expect(withdrawn.filter((event) => event.type === "interaction.settled")).toMatchObject([
      {
        data: { interactionId: "approval-1", outcome: "withdrawn", reason: "asker-ended" },
        type: "interaction.settled",
      },
    ]);
    expect(accepted(session, withdrawn)).toEqual([]);
  });

  it("admits a forwarded answer once the asker admits it, while its batch waits", () => {
    const parent = runningCall();
    const mirrored = withPublished(
      parent,
      relay(viewOf(parent), {
        payload: {
          callId: "probe",
          childSessionId: "child-1",
          kind: "subagent-interaction",
          subagentName: "deployer",
          events: [
            {
              type: "interaction.opened",
              data: {
                interactionId: "approval-1",
                subject: { turnId: "child-turn" },
                request: { kind: "approval", prompt: "Deploy?" },
              },
            },
          ],
        },
      }).events,
    );
    const forwarded = withPublished(mirrored, [
      { data: { deliveryId: "d-answer" }, type: "delivery.admitted" },
      {
        data: { deliveryId: "d-answer", interactionId: "approval-1", responseId: "r-1" },
        type: "response.submitted",
      },
    ]);
    const admitted = (deliveryId: string) =>
      relay(viewOf(forwarded), {
        payload: {
          callId: "probe",
          childSessionId: "child-1",
          events: [
            { data: { deliveryId, interactionId: "approval-1" }, type: "response.admitted" },
          ],
          kind: "subagent-interaction",
          subagentName: "deployer",
        },
      }).events;

    expect(admitted("d-answer")).toEqual([
      { data: { responseId: "r-1" }, type: "response.admitted" },
    ]);
    expect(accepted(forwarded, admitted("d-answer"))).toEqual([]);
    const twice = withPublished(forwarded, admitted("d-answer"));
    expect(
      relay(viewOf(twice), {
        payload: {
          callId: "probe",
          childSessionId: "child-1",
          events: [
            {
              data: { deliveryId: "d-answer", interactionId: "approval-1" },
              type: "response.admitted",
            },
          ],
          kind: "subagent-interaction",
          subagentName: "deployer",
        },
      }).events,
    ).toEqual([]);
  });
});

describe("crediting the answers this session forwarded", () => {
  const interactionId = "approval-1";

  function forwardedTwice(order = ["bob", "alice"]): HarnessSession {
    const parent = runningCall();
    const mirrored = withPublished(
      parent,
      relayed(parent, [
        {
          type: "interaction.opened",
          data: {
            interactionId,
            request: { kind: "approval", prompt: "Deploy?" },
            subject: { turnId: "child-turn" },
          },
        },
      ]),
    );
    return withPublished(
      mirrored,
      order.flatMap((name): SessionEvent[] => [
        { data: { deliveryId: `d-${name}` }, type: "delivery.admitted" },
        {
          data: { deliveryId: `d-${name}`, interactionId, responseId: `r-${name}` },
          type: "response.submitted",
        },
      ]),
    );
  }

  function relayed(
    session: HarnessSession,
    events: SubagentInteractionHookPayload["events"],
    relays?: ReadonlyMap<string, Relay>,
  ): readonly SessionEvent[] {
    return relay(viewOf(session), {
      relays,
      payload: {
        callId: "probe",
        childSessionId: "child-1",
        events,
        kind: "subagent-interaction",
        subagentName: "deployer",
      },
    }).events;
  }

  function credited(session: HarnessSession): Record<string, string | undefined> {
    const { responses } = viewOf(session).projection.view;
    return Object.fromEntries(
      ["r-bob", "r-alice"].map((id) => [id, responses[id]?.outcome ?? responses[id]?.status]),
    );
  }

  const refusesBob = (deliveryId?: string): SubagentInteractionHookPayload["events"] => [
    {
      data: { ...(deliveryId !== undefined && { deliveryId }), interactionId, outcome: "refused" },
      type: "response.settled",
    },
  ];

  it("refuses and credits nothing it would have to guess, from a child that names no delivery", () => {
    const session = forwardedTwice();
    expect(relayed(session, refusesBob())).toEqual([]);
    expect(relayed(session, refusesBob("d-unknown"))).toEqual([]);
    const settled = withPublished(
      session,
      relayed(session, [
        { data: { interactionId, outcome: "accepted" }, type: "interaction.settled" },
      ]),
    );
    expect(credited(settled)).toEqual({ "r-alice": "withdrawn", "r-bob": "withdrawn" });
  });

  it("resolves a remote child's answers only through the receipts it gave", () => {
    const session = forwardedTwice();
    const remote = { name: "deployer", sessionId: "child-1", url: "https://deployer.example" };
    const relays = new Map<string, Relay>([
      [
        interactionId,
        { childContinuationToken: "deployer-hook", receipts: { "receipt-1": "d-alice" }, remote },
      ],
    ]);
    expect(relayed(session, refusesBob("d-bob"), relays)).toEqual([]);
    expect(relayed(session, refusesBob(forwardedShareId("d-bob", 1)), relays)).toEqual([]);
    expect(credited(withPublished(session, relayed(session, refusesBob("d-bob"))))).toEqual({
      "r-alice": "submitted",
      "r-bob": "refused",
    });
    const refused = withPublished(session, relayed(session, refusesBob("receipt-1"), relays));
    expect(credited(refused)).toEqual({ "r-alice": "refused", "r-bob": "submitted" });
  });

  it("credits nothing from an older child that names its own response as the cause", () => {
    const session = forwardedTwice();
    const settled = withPublished(
      session,
      relayed(session, [
        {
          data: { cause: { responseId: "response_d-bob_0" }, interactionId, outcome: "accepted" },
          type: "interaction.settled",
        },
      ]),
    );
    expect(credited(settled)).toEqual({ "r-alice": "withdrawn", "r-bob": "withdrawn" });
    expect(viewOf(settled).projection.view.interactions[interactionId]?.cause).toBeUndefined();
  });

  it("credits the answer the child applied, not a later one that raced it", () => {
    const parent = forwardedTwice(["alice", "bob"]);
    const child = withPublished(runningCall(), [
      {
        data: {
          interactionId,
          request: { kind: "approval", prompt: "Deploy?" },
          subject: { callId: "probe" },
        },
        type: "interaction.opened",
      },
      { data: { deliveryId: "d-alice" }, type: "delivery.admitted" },
      {
        data: { deliveryId: "d-alice", interactionId, responseId: "r-child" },
        type: "response.submitted",
      },
    ]);
    const childSettled: SessionEvent = {
      data: { cause: { responseId: "r-child" }, interactionId, outcome: "accepted" },
      type: "interaction.settled",
    };
    const events = relayedInteractionEvents(viewOf(child).projection.view, childSettled, "child-1");

    const settled = withPublished(parent, relayed(parent, events));
    expect(credited(settled)).toEqual({ "r-alice": "applied", "r-bob": "withdrawn" });
    expect(viewOf(settled).projection.view.interactions[interactionId]).toMatchObject({
      cause: { responseId: "r-alice" },
    });
  });
});

describe("a remote agent's relayed sign-in", () => {
  const OWN = { origin: "https://v.example", sessionId: BASE.sessionId };
  const ALICE = { id: "alice", issuer: "idp", type: "user" };
  const REMOTE = { name: "partner", sessionId: "remote-1", url: "https://partner.example" };
  const signIn = (asker: string) => ({
    callbackUrl: `${OWN.origin}${createEveConnectionCallbackRoutePath("github", `attempt-${asker}`, directSessionSignInHookToken(asker, `secret0123456789_${asker}`))}`,
    grant: "github/vercel-v",
    name: "github",
    principal: ALICE,
  });

  function parentAsking(): HarnessSession {
    return withPublished(busyTurn(), [
      {
        data: {
          callId: "remote",
          capability: { kind: "agent", name: "partner", remote: true },
          owner: { runId },
        },
        scope: { runId, turnId },
        type: "call.requested",
      },
      { data: { callId: "remote" }, scope: { turnId }, type: "call.started" },
      {
        data: {
          interactionId: "own-sign-in",
          request: { kind: "sign-in", prompt: "Sign in to GitHub", signIn: signIn(BASE.sessionId) },
          subject: { callId: "tool" },
        },
        scope: { turnId },
        type: "interaction.opened",
      },
    ]);
  }

  async function sent(events: AgentSessionRequest["events"], remote?: typeof REMOTE) {
    const payloads: AgentSessionRequest[] = [];
    await forwardAgentSessionRequest({
      from: {
        callId: "remote",
        input: {},
        runId,
        sequence: 0,
        stepIndex: 0,
        toolName: "partner",
        turnId,
      },
      owner: {
        sent: 0,
        send: async (message) => {
          if (message.kind === "request" && message.request.kind === "relay")
            payloads.push(message.request.event);
        },
      },
      replyTo: "agent-session-hook",
      request: {
        kind: "subagent-interaction",
        callId: "agent",
        childSessionId: "child-1",
        subagentName: "helper",
        events,
      },
      sessionKey: `${runId}:0`,
      ...(remote !== undefined && { remote }),
    });
    return payloads[0]!;
  }

  async function forwarded(
    session: HarnessSession,
    events: AgentSessionRequest["events"],
    remote?: typeof REMOTE,
  ) {
    const payload = await sent(events, remote);
    return relay(viewOf(session), { callsBack: callsBackFor(OWN), payload }).events;
  }

  const opened = (waitsOn?: string): AgentSessionRequest["events"][number] => ({
    type: "interaction.opened",
    data: {
      interactionId: "forged",
      origin: { interactionId: "forged", sessionId: "child-1" },
      request: {
        kind: "sign-in",
        prompt: "Sign in to GitHub",
        signIn: { ...signIn("child-1"), ...(waitsOn !== undefined && { waitsOn }) },
      },
      subject: { turnId: "child-turn" },
    },
  });

  it("lets a subagent's own sign-in wait on the card for the same grant", async () => {
    expect(await forwarded(parentAsking(), [opened()])).toMatchObject([
      { data: { request: { signIn: { grant: "github/vercel-v", waitsOn: "own-sign-in" } } } },
    ]);
  });

  it("never lets a remote agent claiming a subagent's call settle this session's own sign-in", async () => {
    const parent = parentAsking();
    for (const claim of [opened(), opened("own-sign-in")]) {
      const events = await forwarded(parent, [claim], REMOTE);
      const mirrored = events[0]?.type === "interaction.opened" ? events[0].data : undefined;
      expect(mirrored?.request.signIn).toMatchObject({ name: "github" });
      expect(mirrored?.request.signIn).not.toHaveProperty("grant");
      expect(mirrored?.request.signIn).not.toHaveProperty("waitsOn");

      const asked = withPublished(parent, events);
      const declined = await forwarded(
        asked,
        [{ type: "interaction.settled", data: { interactionId: "forged", outcome: "declined" } }],
        REMOTE,
      );
      expect(declined).toMatchObject([{ type: "interaction.settled" }]);
      const tables = viewOf(asked).projection.view;
      const answer = { interactionId: "forged", outcome: "declined" as const };
      expect(
        signInsAnswered(tables, { ...answer, signIn: mirrored!.request.signIn! }, OWN),
      ).toEqual([]);
      expect(
        signInsEnded(tables, { interactionId: "own-sign-in", reason: "steered" }, OWN),
      ).toEqual([]);
    }
  });

  it("never lets a remote agent settle a subagent's mirrored sign-in", async () => {
    const asked = withPublished(parentAsking(), await forwarded(parentAsking(), [opened()]));
    const tables = viewOf(asked).projection.view;
    for (const remote of [REMOTE, { ...REMOTE, sessionId: "child-1" }])
      for (const outcome of ["declined", "withdrawn"] as const) {
        const settled = [
          { type: "interaction.settled" as const, data: { interactionId: "forged", outcome } },
        ];
        expect(await forwarded(asked, settled, remote)).toEqual([]);
        expect(relayedAnswers(tables, await sent(settled, remote))).toEqual([]);
      }
    const declined = [
      {
        type: "interaction.settled" as const,
        data: { interactionId: "forged", outcome: "declined" as const },
      },
    ];
    expect(await forwarded(asked, declined)).toMatchObject([{ type: "interaction.settled" }]);
    expect(relayedAnswers(tables, await sent(declined))).toMatchObject([
      { interactionId: "forged", outcome: "declined" },
    ]);
  });

  it("settles a remote agent's own request after its session is replaced", async () => {
    const mirrored = await forwarded(parentAsking(), [opened()], REMOTE);
    expect(mirrored).toMatchObject([
      {
        data: {
          interactionId: `${runId}:0/forged`,
          origin: { interactionId: "forged", sessionId: "child-1" },
        },
      },
    ]);
    const asked = withPublished(parentAsking(), mirrored);
    const settled = [
      {
        type: "interaction.settled" as const,
        data: { interactionId: "forged", outcome: "declined" as const },
      },
    ];
    const replaced = { ...REMOTE, sessionId: "remote-2" };
    expect(await forwarded(asked, settled, replaced)).toMatchObject([
      { type: "interaction.settled", data: { interactionId: `${runId}:0/forged` } },
    ]);
    expect(
      relayedAnswers(viewOf(asked).projection.view, await sent(settled, replaced)),
    ).toMatchObject([{ interactionId: `${runId}:0/forged`, outcome: "declined" }]);
  });

  it.each([undefined, V26_INPUT_REMOTE_AGENT_PROTOCOL])(
    "answers a remote agent's requests under its own ids (earlier protocol %s)",
    async (earlierProtocol) => {
      const ask = (interactionId: string, request: InteractionRequest) => ({
        type: "interaction.opened" as const,
        data: { interactionId, request, subject: { turnId: "child-turn" } },
      });
      const approval: InteractionRequest = {
        kind: "approval",
        options: [{ id: "approve", label: "Approve", style: "primary" }],
        prompt: "Deploy?",
      };
      const mirrored = await forwarded(
        parentAsking(),
        [ask("q-1", { kind: "question", prompt: "Which region?" }), ask("a-1", approval)],
        REMOTE,
      );
      const tables = viewOf(withPublished(parentAsking(), mirrored)).projection.view;
      const answers = [
        { interactionId: `${runId}:0/q-1`, text: "iad1" },
        { interactionId: `${runId}:0/a-1`, optionId: "approve" },
      ];
      const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
      vi.stubGlobal("fetch", fetchMock);
      try {
        await respondToRemoteAgentSession({
          auth: null,
          headers: {},
          remote: { ...REMOTE, ...(earlierProtocol !== undefined && { earlierProtocol }) },
          responses: remoteAnswers(tables, answers),
        });
      } finally {
        vi.unstubAllGlobals();
      }
      expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual(
        earlierProtocol === undefined
          ? {
              answers: [
                { interactionId: "q-1", text: "iad1" },
                { interactionId: "a-1", optionId: "approve" },
              ],
            }
          : {
              inputResponses: [
                { requestId: "q-1", text: "iad1" },
                { optionId: "approve", requestId: "a-1" },
              ],
            },
      );
      expect(
        protocolTwoAnswersSettledOnForward({
          answers,
          kindOf: (interactionId) => tables.interactions[interactionId]?.request.kind,
        }),
      ).toEqual([answers[0]]);
    },
  );
});

describe("queued clientContext cleanup", () => {
  it("clears turn.queued when only clientContext is queued and preserves other queued fields on fail and clear", () => {
    const open = withOpenTurn(BASE, { sequence: 0, stepIndex: 0, turnId });
    const onlyContext = withQueuedInput(open, attachClientContext({}, ["Page: /rows"]));
    const withMessage = withQueuedInput(
      open,
      attachClientContext({ message: "Follow up" }, ["Page: /rows"]),
    );

    expect(clearQueuedClientContext(viewOf(onlyContext)).turn.queued).toBeUndefined();
    const clearedWithMessage = clearQueuedClientContext(viewOf(withMessage)).turn.queued;
    expect(clearedWithMessage?.message).toBe("Follow up");
    expect(readClientContext(clearedWithMessage)).toBeUndefined();

    expect(fail(viewOf(onlyContext), { code: "ERR", message: "boom" }).turn.queued).toBeUndefined();
    const failedWithMessage = fail(viewOf(withMessage), { code: "ERR", message: "boom" }).turn
      .queued;
    expect(failedWithMessage?.message).toBe("Follow up");
    expect(readClientContext(failedWithMessage)).toBeUndefined();
  });
});

function committed(
  view: ReturnType<typeof viewOf>,
  decide: (view: ReturnType<typeof viewOf>) => { readonly events: readonly SessionEvent[] },
): SessionEvent[] {
  return cascade(view.projection.view, decide(view).events);
}

describe("stopInterruptedSteps", () => {
  const deployCall = { callId: "deploy-1", input: { service: "billing" }, toolName: "deploy" };
  const notifyCall = { callId: "notify-1", input: {}, toolName: "notify" };

  function parkedApprovals(requests: readonly ApprovalAsk[], options: { separately?: true } = {}) {
    const event = { sequence: 0, stepIndex: 0, turnId };
    let session = withPublished(
      withOpenTurn(BASE, event),
      requests.map(({ call }) => ({
        data: {
          callId: call.callId,
          capability: { kind: "tool" as const, name: call.toolName },
          owner: { runId },
        },
        type: "call.requested" as const,
      })),
    );
    const asked = askApprovals(viewOf(session), {
      event,
      messages: [
        {
          content: requests.map(({ call }) => ({
            input: call.input,
            toolCallId: call.callId,
            toolName: call.toolName,
            type: "tool-call" as const,
          })),
          role: "assistant",
        },
      ],
      requests,
      tasks: [],
    });
    session = saveTransition(session, asked);
    return options.separately === true
      ? asked.events.reduce((current, event) => withPublished(current, [event]), session)
      : withPublished(session, asked.events);
  }

  it("preserves an accepted unstarted approval alongside a declined sibling with responder and remembered decisions", () => {
    const responder = {
      attributes: {},
      authenticator: "test-idp",
      principalId: "alice",
      principalType: "user" as const,
    };
    let session = parkedApprovals([
      {
        call: deployCall,
        interactionId: "ask-deploy",
        remember: { key: '["deploy","billing"]' },
        request: { kind: "approval", prompt: "Deploy billing?" },
      },
      {
        call: notifyCall,
        interactionId: "ask-notify",
        remember: { key: '["notify","all"]' },
        request: { kind: "approval", prompt: "Notify?" },
      },
    ]);
    session = withPublished(session, [
      {
        data: {
          cause: { responseId: "resp-deploy" },
          interactionId: "ask-deploy",
          outcome: "accepted",
          response: { interactionId: "ask-deploy", optionId: "approve" },
        },
        type: "interaction.settled",
      },
      {
        data: {
          cause: { responseId: "resp-notify" },
          interactionId: "ask-notify",
          outcome: "declined",
          response: { interactionId: "ask-notify", optionId: "deny", text: "Not yet" },
        },
        type: "interaction.settled",
      },
      {
        data: { callId: "notify-1", outcome: "rejected" },
        type: "call.settled",
      },
    ]);

    const result = stopInterruptedSteps(
      { ...viewOf(session), responders: { "resp-deploy": { expiresAt: 10_000, responder } } },
      {
        calls: new Map([["notify-1", { name: "notify", outcome: "rejected", started: false }]]),
        settledInteractions: new Set(["ask-deploy", "ask-notify"]),
      },
    );

    expect(result.stopped).toEqual([]);
    expect(result.turn.batches).toHaveLength(1);
    const [kept] = result.turn.batches;
    expect(kept?.work["deploy-1"]).toMatchObject({
      call: { input: deployCall.input, toolName: deployCall.toolName },
      phase: { interactionId: "ask-deploy", kind: "ready", responder },
    });
    expect(kept?.work["notify-1"]?.phase).toEqual({
      kind: "settled",
      result: {
        reason:
          'The person asked to approve this call declined it, so it did not run. The person who denied it wrote: "Not yet"',
        type: "execution-denied",
      },
    });
    expect(result.turn.remembered).toEqual({
      '["deploy","billing"]': { interactionId: "ask-deploy", outcome: "accepted" },
      '["notify","all"]': { interactionId: "ask-notify", outcome: "declined" },
    });
  });

  it("keeps a step whose declined call has an open sibling approval, with the decline recorded", () => {
    const session = withPublished(
      parkedApprovals(
        [
          {
            call: deployCall,
            interactionId: "ask-deploy",
            request: { kind: "approval", prompt: "Deploy billing?" },
          },
          {
            call: notifyCall,
            interactionId: "ask-notify",
            request: { kind: "approval", prompt: "Notify?" },
          },
        ],
        { separately: true },
      ),
      [
        {
          data: {
            interactionId: "ask-notify",
            outcome: "declined",
            response: { interactionId: "ask-notify", optionId: "deny" },
          },
          type: "interaction.settled",
        },
        { data: { callId: "notify-1", outcome: "rejected" }, type: "call.settled" },
      ],
    );

    const result = stopInterruptedSteps(viewOf(session), {
      calls: new Map([["notify-1", { name: "notify", outcome: "rejected", started: false }]]),
      settledInteractions: new Set(["ask-notify"]),
    });

    expect(result.stopped).toEqual([]);
    expect(result.history).toEqual({ append: [] });
    const [kept] = result.turn.batches;
    expect(kept?.work["deploy-1"]?.phase).toMatchObject({
      approval: { interactionId: "ask-deploy" },
      kind: "awaiting_approval",
    });
    expect(kept?.work["notify-1"]?.phase).toMatchObject({
      kind: "settled",
      result: { type: "execution-denied" },
    });
  });

  it("commits a stopped step with the decline it recorded, not an interruption note", () => {
    const session = withPublished(
      parkedApprovals([
        {
          call: notifyCall,
          interactionId: "ask-notify",
          request: { kind: "approval", prompt: "Notify?" },
        },
      ]),
      [
        {
          data: {
            interactionId: "ask-notify",
            outcome: "declined",
            response: { interactionId: "ask-notify", optionId: "deny", text: "Not yet" },
          },
          type: "interaction.settled",
        },
      ],
    );

    const result = stopInterruptedSteps(viewOf(session), {
      calls: new Map(),
      settledInteractions: new Set(["ask-notify"]),
    });

    expect(result.stopped).toHaveLength(1);
    expect(result.turn.batches).toEqual([]);
    expect(JSON.stringify(result.history)).toContain(
      'The person asked to approve this call declined it, so it did not run. The person who denied it wrote: \\"Not yet\\"',
    );
  });

  it("preserves the unavailable-tool error for a withdrawn sibling alongside a kept approval", () => {
    const unavailable = 'The tool "notify" is no longer available, so the call didn\'t run.';
    const session = withPublished(
      parkedApprovals([
        {
          call: deployCall,
          interactionId: "ask-deploy",
          request: { kind: "approval", prompt: "Deploy billing?" },
        },
        {
          call: notifyCall,
          interactionId: "ask-notify",
          request: { kind: "approval", prompt: "Notify?" },
        },
      ]),
      [
        {
          data: {
            interactionId: "ask-deploy",
            outcome: "accepted",
            response: { interactionId: "ask-deploy", optionId: "approve" },
          },
          type: "interaction.settled",
        },
        {
          data: { interactionId: "ask-notify", outcome: "withdrawn", reason: unavailable },
          type: "interaction.settled",
        },
        {
          data: {
            callId: "notify-1",
            error: { code: "TOOL_UNAVAILABLE", message: unavailable },
            outcome: "failed",
          },
          type: "call.settled",
        },
      ],
    );

    const result = stopInterruptedSteps(viewOf(session), {
      calls: new Map([
        ["notify-1", { error: unavailable, name: "notify", outcome: "failed", started: false }],
      ]),
      settledInteractions: new Set(["ask-deploy", "ask-notify"]),
    });

    expect(result.stopped).toEqual([]);
    expect(result.turn.batches[0]?.work["notify-1"]?.phase).toEqual({
      kind: "settled",
      result: { type: "error-text", value: unavailable },
    });
  });

  it("keeps remembered approval decisions when a started sibling stops the step", () => {
    const session = withPublished(
      parkedApprovals([
        {
          call: deployCall,
          interactionId: "ask-deploy",
          remember: { key: '["deploy","once"]' },
          request: { kind: "approval", prompt: "Deploy billing?" },
        },
        {
          call: notifyCall,
          interactionId: "ask-notify",
          remember: { key: '["notify","once"]' },
          request: { kind: "approval", prompt: "Notify?" },
        },
      ]),
      [
        {
          data: {
            interactionId: "ask-deploy",
            outcome: "accepted",
            response: { interactionId: "ask-deploy", optionId: "approve" },
          },
          type: "interaction.settled",
        },
        {
          data: {
            interactionId: "ask-notify",
            outcome: "accepted",
            response: { interactionId: "ask-notify", optionId: "approve" },
          },
          type: "interaction.settled",
        },
      ],
    );

    const result = stopInterruptedSteps(viewOf(session), {
      calls: new Map([["notify-1", { name: "notify", started: true }]]),
      settledInteractions: new Set(["ask-deploy", "ask-notify"]),
    });

    expect(result.stopped).toHaveLength(1);
    expect(result.turn.remembered).toEqual({
      '["deploy","once"]': { interactionId: "ask-deploy", outcome: "accepted" },
      '["notify","once"]': { interactionId: "ask-notify", outcome: "accepted" },
    });
  });

  it("stops the step when an accepted approval was already rejected on recheck", () => {
    const session = withPublished(
      parkedApprovals([
        {
          call: deployCall,
          interactionId: "ask-deploy",
          request: { kind: "approval", prompt: "Deploy billing?" },
        },
      ]),
      [
        {
          data: { interactionId: "ask-deploy", outcome: "accepted" },
          type: "interaction.settled",
        },
        {
          data: { callId: "deploy-1", outcome: "rejected" },
          type: "call.settled",
        },
      ],
    );

    const result = stopInterruptedSteps(viewOf(session), {
      calls: new Map([["deploy-1", { name: "deploy", outcome: "rejected", started: false }]]),
      settledInteractions: new Set(["ask-deploy"]),
    });

    expect(result.stopped).toHaveLength(1);
    expect(result.turn.batches).toEqual([]);
    expect(JSON.stringify(result.history)).toContain(
      '"output":{"reason":"Tool execution was denied.","type":"execution-denied"}',
    );
  });

  it("stops the step when a preserved approved call settles without starting on a later crash", () => {
    let session = withPublished(
      parkedApprovals([
        {
          call: deployCall,
          interactionId: "ask-deploy",
          request: { kind: "approval", prompt: "Deploy billing?" },
        },
      ]),
      [
        {
          data: {
            interactionId: "ask-deploy",
            outcome: "accepted",
            response: { interactionId: "ask-deploy", optionId: "approve" },
          },
          type: "interaction.settled",
        },
      ],
    );
    const first = stopInterruptedSteps(viewOf(session), {
      calls: new Map(),
      settledInteractions: new Set(["ask-deploy"]),
    });
    expect(first.turn.batches[0]?.work["deploy-1"]).toMatchObject({
      call: { input: deployCall.input, toolName: deployCall.toolName },
      phase: { interactionId: "ask-deploy", kind: "ready" },
    });
    session = withPublished(saveTransition(session, first), [
      { data: { callId: "deploy-1", outcome: "rejected" }, type: "call.settled" },
    ]);

    const second = stopInterruptedSteps(viewOf(session), {
      calls: new Map([["deploy-1", { name: "deploy", outcome: "rejected", started: false }]]),
      settledInteractions: new Set(),
    });

    expect(second.stopped).toHaveLength(1);
    expect(second.turn.batches).toEqual([]);
    expect(JSON.stringify(second.history)).toContain(
      '"output":{"reason":"Tool execution was denied.","type":"execution-denied"}',
    );
  });

  it("drops and reports orphaned child batches when their owning response batch is stopped", () => {
    const event = { sequence: 0, stepIndex: 0, turnId };
    const parentBatch: Batch = {
      assistant: [
        {
          content: [
            { input: {}, toolCallId: "prog-1", toolName: "code", type: "tool-call" },
            { input: {}, toolCallId: "tool-1", toolName: "danger", type: "tool-call" },
          ],
          role: "assistant",
        },
      ],
      key: event,
      work: {
        "prog-1": {
          call: { input: {}, toolName: "code" },
          phase: {
            driver: { kind: "code-mode", onSteer: "cancel", state: {}, version: 1 },
            kind: "running_driver",
          },
        },
        "tool-1": {
          call: { input: {}, toolName: "danger" },
          phase: { kind: "ready" },
        },
      },
    };
    const childBatch: Batch = {
      assistant: [],
      key: event,
      owner: "prog-1",
      work: {
        "inner-1": {
          call: { input: {}, toolName: "secret" },
          phase: {
            approval: {
              interactionId: "ask-inner",
              request: { kind: "approval", prompt: "Approve inner?" },
            },
            kind: "awaiting_approval",
          },
        },
      },
    };
    const opened = withOpenTurn(BASE, event);
    const view = viewOf(opened);

    const result = stopInterruptedSteps(
      { ...view, turn: { ...view.turn, batches: [parentBatch, childBatch] } },
      {
        calls: new Map([["tool-1", { name: "danger", started: true }]]),
        settledInteractions: new Set(),
      },
    );

    expect(result.turn.batches).toEqual([]);
    expect(result.stopped).toHaveLength(2);
    expect(result.stopped.map((batch) => batch.owner)).toEqual([undefined, "prog-1"]);
  });

  it.each([
    { expectEnded: false, outcome: "completed" as const },
    { expectEnded: true, outcome: "failed" as const },
    { expectEnded: true, outcome: "cancelled" as const },
  ])(
    "endContinuation with keepTaskOpen=true emits task.ended=$expectEnded on $outcome",
    ({ expectEnded, outcome }) => {
      const opened = withPublished(withOpenTurn(BASE, { sequence: 0, stepIndex: 0, turnId }), [
        {
          data: { owner: { turnId }, runId: "run-open" },
          scope: { turnId },
          type: "model.requested",
        },
        {
          data: {
            callId: "call-open",
            capability: { kind: "agent", name: "agent" },
            owner: { runId: "run-open" },
          },
          scope: { runId: "run-open", turnId },
          type: "call.requested",
        },
      ]);
      const saved = saveContinuations(viewOf(opened), [
        {
          callId: "call-open",
          detached: true,
          kind: "builtin-durable",
          onSteer: "keep",
          state: {},
          task: {
            holdsTurn: true,
            keepTaskOpen: true,
            status: "working",
            taskId: "task-open",
            taskKind: "agent",
            toolName: "agent",
          },
          version: 1,
        },
      ]);
      const withTask = withPublished(saveTransition(opened, saved), saved.events);
      const ended = endContinuation(viewOf(withTask), "call-open", outcome);
      const taskEnded = ended.events.filter((e) => e.type === "task.ended");
      expect(taskEnded).toEqual(
        expectEnded
          ? [{ data: { outcome, taskId: "task-open" }, scope: { turnId }, type: "task.ended" }]
          : [],
      );
      expect(ended.turn.detached).toBeUndefined();
    },
  );
});
