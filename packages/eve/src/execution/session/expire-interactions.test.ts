import { afterEach, describe, expect, it, vi } from "vitest";

import type { DurableSessionState } from "#execution/durable-session-store.js";
import { expireInteractionsDuringCalls } from "#execution/session/expire-interactions.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import { askApprovals } from "#harness/hitl/index.js";
import { saveTransition, sessionView, type Transition } from "#harness/session-machine/commit.js";
import { foldPublishedEvents } from "#harness/session-machine/current.js";
import { relay } from "#harness/session-machine/host-transitions.js";
import { storedProjection, type SessionView } from "#harness/session-machine/view.js";
import { saveProjection } from "#kernel/projection.js";
import { applySessionStateDelta } from "#execution/session/state-delta.js";
import { withOpenTurn, withPublished } from "#testing/session-machine.js";
import { createTestSessionState } from "#testing/session-state.js";

function commitLocal(
  session: DurableSessionState["snapshot"]["session"],
  step: Transition,
): DurableSessionState["snapshot"]["session"] {
  const saved = saveTransition(
    { ...session, compaction: session.compaction ?? {}, history: [] },
    step,
  );
  const { history: _history, ...withoutHistory } = saved;
  return step.events.length === 0
    ? withoutHistory
    : saveProjection(
        withoutHistory,
        foldPublishedEvents(
          storedProjection(withoutHistory.state),
          step.events,
          "2026-12-23T12:00:00.000Z",
        ),
      );
}

vi.mock("#execution/hosts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#execution/hosts.js")>();
  return {
    ...actual,
    resumeRoutedHook: vi.fn(),
  };
});

vi.mock("#execution/publish-session-events.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#execution/publish-session-events.js")>();
  const { saveTransition: applyTransition, sessionView: viewOf } =
    await import("#harness/session-machine/commit.js");
  const { foldPublishedEvents: foldEvents } = await import("#harness/session-machine/current.js");
  const { storedProjection: projectionOf } = await import("#harness/session-machine/view.js");
  const { saveProjection: saveProj } = await import("#kernel/projection.js");
  return {
    ...actual,
    commitSessionStep: vi.fn(
      async (
        target: { serializedContext: Record<string, unknown>; sessionState: DurableSessionState },
        decide: (view: SessionView) => readonly Transition[],
      ) => {
        let session = target.sessionState.snapshot.session;
        for (const step of decide(viewOf(projectionOf(session.state), session.state))) {
          const saved = applyTransition({ ...session, history: [] }, step);
          const { history: _history, ...withoutHistory } = saved;
          session =
            step.events.length === 0
              ? withoutHistory
              : saveProj(
                  withoutHistory,
                  foldEvents(
                    projectionOf(withoutHistory.state),
                    step.events,
                    "2026-12-23T12:00:30.000Z",
                  ),
                );
        }
        return {
          serializedContext: target.serializedContext,
          sessionState: { ...target.sessionState, snapshot: { session } },
        };
      },
    ),
  };
});

afterEach(() => {
  vi.mocked(resumeRoutedHook).mockReset();
});

function stateWithRelayedAsks(
  asks: readonly { readonly control: string; readonly expiresAt: string; readonly id: string }[],
  ownApproval?: { readonly expiresAt: string; readonly id: string },
): DurableSessionState {
  const base = createTestSessionState({
    continuationToken: "",
    hasProxyInputRequests: false,
    sessionId: "session-expire",
  });
  const turnId = "turn_0";
  const runId = "test_turn_0_0";
  const open = withOpenTurn(
    { ...base.snapshot.session, compaction: base.snapshot.session.compaction ?? {}, history: [] },
    {
      sequence: 0,
      stepIndex: 0,
      turnId,
    },
  );
  const withCalls = withPublished(open, [
    ...asks.flatMap((ask) => [
      {
        data: {
          callId: `call-${ask.id}`,
          capability: { kind: "tool" as const, name: "wf_tool" },
          owner: { runId },
        },
        scope: { runId, turnId },
        type: "call.requested" as const,
      },
      {
        data: { callId: `call-${ask.id}` },
        scope: { turnId },
        type: "call.started" as const,
      },
    ]),
    ...(ownApproval === undefined
      ? []
      : [
          {
            data: {
              callId: "call-own-approval",
              capability: { kind: "tool" as const, name: "deploy" },
              owner: { runId },
            },
            scope: { runId, turnId },
            type: "call.requested" as const,
          },
        ]),
  ]);
  const { history: _history, ...started } = withCalls;
  let session: DurableSessionState["snapshot"]["session"] = started;
  for (const ask of asks) {
    const view = sessionView(storedProjection(session.state), session.state);
    session = commitLocal(
      session,
      relay(view, {
        payload: {
          callId: `call-${ask.id}`,
          childSessionId: "wf-child",
          events: [
            {
              data: {
                interactionId: ask.id,
                request: {
                  expiresAt: ask.expiresAt,
                  kind: "question",
                  prompt: "Continue?",
                },
                subject: { turnId },
              },
              type: "interaction.opened",
            },
          ],
          kind: "subagent-interaction",
          route: {
            childContinuationToken: `child-cont-${ask.id}`,
          },
          subagentName: "wf_tool",
        },
        runId: `run-${ask.id}`,
        workflowAsk: { control: ask.control },
      }),
    );
  }
  if (ownApproval !== undefined) {
    const view = sessionView(storedProjection(session.state), session.state);
    session = commitLocal(
      session,
      askApprovals(view, {
        event: { sequence: 0, stepIndex: 0, turnId },
        messages: [
          {
            content: [
              { input: {}, toolCallId: "call-own-approval", toolName: "deploy", type: "tool-call" },
            ],
            role: "assistant",
          },
        ],
        requests: [
          {
            call: { callId: "call-own-approval", input: {}, toolName: "deploy" },
            interactionId: ownApproval.id,
            request: {
              expiresAt: ownApproval.expiresAt,
              kind: "approval",
              prompt: "Approve deploy?",
            },
          },
        ],
        tasks: [],
      }),
    );
  }
  return { ...base, snapshot: { session } };
}

describe("expireInteractionsDuringCalls", () => {
  it.each([
    ["status 404", Object.assign(new Error("Not found"), { status: 404 })],
    ["status 409", Object.assign(new Error("Conflict"), { status: 409 })],
    ["status 410", Object.assign(new Error("Gone"), { status: 410 })],
    [
      "wrapped cause status 410",
      new Error("Hook failed", { cause: Object.assign(new Error("Gone"), { status: 410 }) }),
    ],
  ])(
    "ignores retired-hook HTTP %s errors and still settles the expiry batch",
    async (_label, error) => {
      const deadline = Date.parse("2026-12-23T12:00:30.000Z");
      const sessionState = stateWithRelayedAsks([
        { control: "hook-gone", expiresAt: "2026-12-23T12:00:30.000Z", id: "ask-gone" },
        { control: "hook-live", expiresAt: "2026-12-23T12:00:30.000Z", id: "ask-live" },
      ]);
      vi.mocked(resumeRoutedHook)
        .mockRejectedValueOnce(error)
        .mockResolvedValueOnce(undefined as never);

      const transitionResult = await expireInteractionsDuringCalls({
        now: deadline,
        serializedContext: {},
        sessionState,
        sessionWritable: new WritableStream(),
      });

      expect(resumeRoutedHook).toHaveBeenNthCalledWith(1, "hook-gone", {
        kind: "expired",
        requestId: "ask-gone",
      });
      expect(resumeRoutedHook).toHaveBeenNthCalledWith(2, "hook-live", {
        kind: "expired",
        requestId: "ask-live",
      });
      const updated = applySessionStateDelta(
        { history: [], serializedContext: {}, sessionState },
        transitionResult.stateDelta,
      ).sessionState;
      const interactions = storedProjection(updated.snapshot.session.state).view.interactions;
      expect(interactions["ask-gone"]?.status).toBe("settled");
      expect(interactions["ask-gone"]?.outcome).toBe("expired");
      expect(interactions["ask-live"]?.status).toBe("settled");
      expect(interactions["ask-live"]?.outcome).toBe("expired");
    },
  );

  it("rethrows non-gone hook errors", async () => {
    const deadline = Date.parse("2026-12-23T12:00:30.000Z");
    const sessionState = stateWithRelayedAsks([
      { control: "hook-500", expiresAt: "2026-12-23T12:00:30.000Z", id: "ask-500" },
    ]);
    vi.mocked(resumeRoutedHook).mockRejectedValueOnce(
      Object.assign(new Error("Internal error"), { status: 500 }),
    );

    await expect(
      expireInteractionsDuringCalls({
        now: deadline,
        serializedContext: {},
        sessionState,
        sessionWritable: new WritableStream(),
      }),
    ).rejects.toThrow("Internal error");
  });

  it("expires only relayed workflow asks when relayedOnly is true", async () => {
    const deadline = Date.parse("2026-12-23T12:00:30.000Z");
    const sessionState = stateWithRelayedAsks(
      [{ control: "hook-relayed", expiresAt: "2026-12-23T12:00:30.000Z", id: "ask-relayed" }],
      { expiresAt: "2026-12-23T12:00:30.000Z", id: "own-approval" },
    );
    vi.mocked(resumeRoutedHook).mockResolvedValueOnce(undefined as never);

    const transitionResult = await expireInteractionsDuringCalls({
      now: deadline,
      relayedOnly: true,
      serializedContext: {},
      sessionState,
      sessionWritable: new WritableStream(),
    });

    const updated = applySessionStateDelta(
      { history: [], serializedContext: {}, sessionState },
      transitionResult.stateDelta,
    ).sessionState;
    const interactions = storedProjection(updated.snapshot.session.state).view.interactions;
    expect(interactions["ask-relayed"]?.status).toBe("settled");
    expect(interactions["ask-relayed"]?.outcome).toBe("expired");
    expect(interactions["own-approval"]?.status).toBe("open");
  });
});
