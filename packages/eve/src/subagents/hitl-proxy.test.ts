import { describe, expect, it } from "vitest";

import type { SessionEvent } from "#protocol/session-event.js";
import type { HarnessSession } from "#harness/types.js";
import { sessionView } from "#harness/session-machine/commit.js";
import { routeAnswer } from "#harness/session-machine/transitions.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { withPublished, withRelays } from "#internal/testing/session-machine.js";
import { hasDeliverableParentContent } from "#kernel/relay.js";
import { routeDeliverPayload } from "#subagents/hitl-proxy.js";

function createSession(): HarnessSession {
  return {
    compaction: {},
    continuationToken: "parent-token",
    history: [],
    sessionId: "parent-session",
  };
}

function opened(
  interactionId: string,
  request: { readonly kind: string; readonly prompt: string; readonly options?: unknown },
  relayed = true,
): SessionEvent {
  return {
    data: {
      interactionId,
      request,
      subject: { turnId: "turn_0" },
      ...(relayed && { origin: { interactionId, sessionId: "child" } }),
    },
    scope: { turnId: "turn_0" },
    type: "interaction.opened",
  } as SessionEvent;
}

const started: SessionEvent[] = [
  { data: {}, type: "session.started" },
  {
    data: { cause: { deliveryId: "d0" }, follows: null, turnId: "turn_0" },
    type: "turn.started",
  } as SessionEvent,
];

describe("routeDeliverPayload", () => {
  it("sends each answer to its asker by interaction id, and keeps the rest", () => {
    const session = withRelays(
      withPublished(createSession(), [
        ...started,
        opened("a", { kind: "question", prompt: "A?" }),
        opened("b", { kind: "question", prompt: "B?" }),
      ]),
      {
        a: { childContinuationToken: "child-a" },
        b: { childContinuationToken: "child-b", childSessionInbox: { sessionId: "child-b" } },
      },
    );
    const routed = routeDeliverPayload({
      responder: null,
      payload: {
        answers: [
          { interactionId: "a", text: "1" },
          { interactionId: "b", text: "2" },
          { interactionId: "mine", text: "3" },
        ],
      },
      state: session.state,
    });
    expect(routed.forChildren).toMatchObject([
      { childContinuationToken: "child-a", payload: { answers: [{ interactionId: "a" }] } },
      {
        childContinuationToken: "child-b",
        childSessionInbox: { sessionId: "child-b" },
        payload: { answers: [{ interactionId: "b" }] },
      },
    ]);
    expect(routed.forSelf).toEqual({ answers: [{ interactionId: "mine", text: "3" }] });
  });

  it("answers the first open request with a typed reply only when a child asked it", () => {
    const relayedFirst = withRelays(
      withPublished(createSession(), [
        ...started,
        opened("a", { kind: "question", options: [{ id: "yes", label: "Yes" }], prompt: "A?" }),
      ]),
      { a: { childContinuationToken: "child-a" } },
    );
    const routed = routeDeliverPayload({
      responder: null,
      payload: { message: "yes" },
      resolveMessage: true,
      state: relayedFirst.state,
    });
    expect(routed.forChildren[0]?.payload.answers).toEqual([
      { interactionId: "a", optionId: "yes" },
    ]);
    expect(routed.forSelf).toBeUndefined();

    const ownFirst = withRelays(
      withPublished(createSession(), [
        ...started,
        opened("mine", { kind: "question", prompt: "Mine?" }, false),
        opened("a", { kind: "question", prompt: "A?" }),
      ]),
      { a: { childContinuationToken: "child-a" } },
    );
    const kept = routeDeliverPayload({
      responder: null,
      payload: { message: "hello" },
      resolveMessage: true,
      state: ownFirst.state,
    });
    expect(kept.forChildren).toEqual([]);
    expect(kept.forSelf).toEqual({ message: "hello" });
  });

  it("cancels the turn for every stopped child budget prompt in a payload", () => {
    const session = withRelays(
      withPublished(createSession(), [
        ...started,
        opened("limit-1", { kind: "budget", prompt: "?" }),
        opened("limit-2", { kind: "budget", prompt: "?" }),
      ]),
      {
        "limit-1": { childContinuationToken: "child-1" },
        "limit-2": { childContinuationToken: "child-2" },
      },
    );
    const routed = routeDeliverPayload({
      responder: null,
      payload: {
        answers: [
          { interactionId: "limit-1", optionId: "deny" },
          { interactionId: "limit-2", optionId: "deny" },
        ],
      },
      state: session.state,
    });
    expect(routed.parentActions).toMatchObject([
      { answer: { interactionId: "limit-1", optionId: "deny" }, kind: "cancel-turn" },
      { answer: { interactionId: "limit-2", optionId: "deny" }, kind: "cancel-turn" },
    ]);
  });

  it("refuses a stale settled budget answer even when channel state rides alongside it, settling the delivery refused", () => {
    const session = withPublished(createSession(), [
      ...started,
      opened("limit-1", { kind: "budget", prompt: "Continue?" }, false),
      { data: { interactionId: "limit-1", outcome: "accepted" }, type: "interaction.settled" },
    ]);
    const routed = routeDeliverPayload({
      responder: null,
      payload: {
        answers: [{ interactionId: "limit-1", optionId: "approve" }],
        state: { channelId: "C1" },
      },
      state: session.state,
    });
    expect(routed.forChildren).toEqual([]);
    expect(routed.refused).toEqual([{ interactionId: "limit-1", optionId: "approve" }]);
    expect(hasDeliverableParentContent(routed.forSelf)).toBe(false);

    const view = sessionView(storedProjection(session.state), session.state);
    const settled = routeAnswer(view, {
      decided: [],
      deliveries: [
        {
          deliveryId: "d-stale",
          refused: { reason: "That continuation prompt was already answered." },
        },
      ],
      forwarded: [],
    });
    expect(settled.events).toEqual([
      { data: { deliveryId: "d-stale" }, type: "delivery.admitted" },
      {
        data: {
          deliveryId: "d-stale",
          outcome: "refused",
          reason: "That continuation prompt was already answered.",
        },
        type: "delivery.settled",
      },
    ]);
  });
  describe("questions held to the person they were asked for", () => {
    const alice = {
      attributes: {},
      authenticator: "slack",
      principalId: "slack:T1:UALICE",
      principalType: "user",
    };
    const bob = { ...alice, principalId: "slack:T1:UBOB" };
    const askedOf = (requester: typeof alice | undefined) =>
      withRelays(
        withPublished(createSession(), [
          ...started,
          opened("q", { kind: "question", prompt: "Which region?" }),
        ]),
        {
          q: {
            childContinuationToken: "child-q",
            workflowAsk: { control: "control-q" },
            ...(requester !== undefined && {
              requester: {
                authenticator: requester.authenticator,
                principalId: requester.principalId,
                principalType: requester.principalType,
              },
            }),
          },
        },
      ).state;

    it("routes the asker's answer to the asking tool", () => {
      const routed = routeDeliverPayload({
        payload: { answers: [{ interactionId: "q", text: "iad1" }] },
        responder: alice,
        state: askedOf(alice),
      });
      expect(routed.held).toEqual([]);
      expect(routed.forChildren).toMatchObject([
        { childContinuationToken: "child-q", payload: { answers: [{ interactionId: "q" }] } },
      ]);
    });

    it("holds back another person's answer and an unauthenticated one, with a reason", () => {
      const held = [bob, null].map((responder) =>
        routeDeliverPayload({
          payload: { answers: [{ interactionId: "q", text: "sfo1" }] },
          responder,
          state: askedOf(alice),
        }),
      );
      for (const routed of held) {
        expect(routed.forChildren).toEqual([]);
        expect(hasDeliverableParentContent(routed.forSelf)).toBe(false);
      }
      expect(held.map((routed) => routed.held)).toEqual([
        [
          {
            answer: { interactionId: "q", text: "sfo1" },
            reason: "Only the person who was asked can answer this question.",
          },
        ],
        [
          {
            answer: { interactionId: "q", text: "sfo1" },
            reason: "Authentication is required to answer this question.",
          },
        ],
      ]);
    });

    it("routes anyone's answer to a question with no recorded asker", () => {
      const routed = routeDeliverPayload({
        payload: { answers: [{ interactionId: "q", text: "sfo1" }] },
        responder: bob,
        state: askedOf(undefined),
      });
      expect(routed.held).toEqual([]);
      expect(routed.forChildren).toHaveLength(1);
    });
  });
});
