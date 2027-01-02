import { describe, expect, it } from "vitest";

import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import type { SessionAuthContext } from "#channel/types.js";
import { defineChannel, POST } from "#definitions/authoring/channel.js";
import { createAgent } from "#embed/create-agent.js";
import { createInitialSessionValues } from "#execution/initial-session-values.js";
import { readDurableSession } from "#execution/durable-session-read.js";
import { attributeAnswers } from "#execution/session/answer-caller.js";
import { stampSessionIdentity } from "#hosts/workflow/session/owner-boot.js";
import { holdSessionAgent } from "#execution/session/session-agent.js";
import { writeAgentReference } from "#execution/session/session-agent-key.js";
import { applySessionStateDelta } from "#execution/session/state-delta.js";
import { turnStepOn } from "#hosts/workflow/session/turn-step.js";
import { SESSION_PROJECTION_STATE_KEY, storedProjection } from "#harness/session-machine/view.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { tablesOf } from "#testing/session-machine.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

const ALICE: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  issuer: "test",
  principalId: "alice",
  principalType: "user",
};

const BOB: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  issuer: "test",
  principalId: "bob",
  principalType: "user",
};

function stateFromEvents(events: readonly SessionEvent[]) {
  const initial = storedProjection(undefined);
  return {
    [SESSION_PROJECTION_STATE_KEY]: {
      ...initial,
      view: tablesOf(events),
    },
  };
}

const baseTurnEvents: readonly SessionEvent[] = [
  { data: {}, type: "session.started" },
  { data: { cause: { deliveryId: "d0" }, follows: null, turnId: "turn_0" }, type: "turn.started" },
  {
    data: { owner: { turnId: "turn_0" }, runId: "run_0" },
    scope: { turnId: "turn_0" },
    type: "model.requested",
  },
  {
    data: {
      callId: "call-1",
      capability: { kind: "tool", name: "deploy" },
      input: {},
      owner: { runId: "run_0" },
    },
    scope: { turnId: "turn_0" },
    type: "call.requested",
  },
] as SessionEvent[];

describe("attributeAnswers", () => {
  it("drops unknown-interaction stale answers even from the turn owner", () => {
    const state = stateFromEvents([
      ...baseTurnEvents,
      {
        data: {
          interactionId: "known-settled",
          request: {
            kind: "approval",
            options: [{ id: "approve", label: "Approve" }],
            prompt: "Approve?",
          },
          subject: { callId: "call-1" },
        },
        scope: { turnId: "turn_0" },
        type: "interaction.opened",
      },
      {
        data: { interactionId: "known-settled", outcome: "accepted" },
        scope: { turnId: "turn_0" },
        type: "interaction.settled",
      },
    ] as SessionEvent[]);

    const unknownOnly = attributeAnswers({
      owner: ALICE,
      responder: ALICE,
      state,
      stepInput: {
        answers: [
          {
            deliveryId: "d1",
            interactionId: "never-existed",
            optionId: "approve",
            responseId: "r1",
          },
        ],
      },
    });
    expect(unknownOnly?.answers).toEqual([]);

    const knownOwnerStale = attributeAnswers({
      owner: ALICE,
      responder: ALICE,
      state,
      stepInput: {
        answers: [
          {
            deliveryId: "d2",
            interactionId: "known-settled",
            optionId: "approve",
            responseId: "r2",
          },
        ],
      },
    });
    expect(knownOwnerStale).toBeUndefined();

    const knownForeignStale = attributeAnswers({
      owner: ALICE,
      responder: BOB,
      state,
      stepInput: {
        answers: [
          {
            deliveryId: "d3",
            interactionId: "known-settled",
            optionId: "approve",
            responseId: "r3",
          },
        ],
      },
    });
    expect(knownForeignStale?.answers).toEqual([]);
  });

  it("keeps relayed open interactions without stamping the parent responder while stamping own open interactions", () => {
    const state = stateFromEvents([
      ...baseTurnEvents,
      {
        data: {
          interactionId: "own-open",
          request: {
            kind: "approval",
            options: [{ id: "approve", label: "Approve" }],
            prompt: "Own?",
          },
          subject: { callId: "call-1" },
        },
        scope: { turnId: "turn_0" },
        type: "interaction.opened",
      },
      {
        data: {
          interactionId: "relayed-open",
          origin: { callId: "call-1", interactionId: "child-i1", sessionId: "child-sess" },
          request: {
            kind: "approval",
            options: [{ id: "approve", label: "Approve" }],
            prompt: "Child?",
          },
          subject: { callId: "call-1" },
        },
        scope: { turnId: "turn_0" },
        type: "interaction.opened",
      },
    ] as SessionEvent[]);

    const attributed = attributeAnswers({
      owner: ALICE,
      responder: BOB,
      state,
      stepInput: {
        answers: [
          { deliveryId: "d1", interactionId: "own-open", optionId: "approve", responseId: "r1" },
          {
            deliveryId: "d1",
            interactionId: "relayed-open",
            optionId: "approve",
            responseId: "r2",
          },
          {
            deliveryId: "d1",
            interactionId: "unknown-id",
            optionId: "approve",
            responseId: "r3",
          },
        ],
      },
    });

    expect(attributed?.answers).toEqual([
      {
        deliveryId: "d1",
        interactionId: "own-open",
        optionId: "approve",
        responder: BOB,
        responseId: "r1",
      },
      {
        deliveryId: "d1",
        interactionId: "relayed-open",
        optionId: "approve",
        responseId: "r2",
      },
    ]);
  });

  it("preserves the short-circuit when stepInput carries a message", () => {
    const state = stateFromEvents(baseTurnEvents);
    const result = attributeAnswers({
      owner: ALICE,
      responder: ALICE,
      state,
      stepInput: {
        answers: [
          {
            deliveryId: "d1",
            interactionId: "never-existed",
            optionId: "approve",
            responseId: "r1",
          },
        ],
        message: "hello",
      },
    });
    expect(result).toBeUndefined();
  });
});

describe("turnStepOn AuthKey normalization", () => {
  it("sets AuthKey to null instead of deleting it when serializedContext omits eve.auth", async () => {
    const scripted = createScriptedModel(["Done."]);
    const agent = await createAgent({
      appRoot: "/virtual/eve-memory-app",
      channels: {
        chat: defineChannel({
          events: { "turn.settled"() {} },
          routes: [POST("/messages", async () => new Response(null, { status: 204 }))],
        }),
      },
      defaultTools: false,
      model: scripted.model,
      modelContextWindowTokens: 200_000,
      name: "turn-step-null-auth",
      sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
    });
    const sessionId = "sess-null-auth";
    const channelKind = "channel:chat";
    const continuationToken = `${channelKind}:${sessionId}`;
    const initial = createInitialSessionValues({ continuationToken, sessionId });
    const release = holdSessionAgent(agent);
    const [refKey, refValue] = writeAgentReference(agent.reference);

    const step = turnStepOn({
      createRuntime: () => {
        throw new Error("Unexpected createRuntime call");
      },
      setAttributes: async () => {},
    });

    try {
      const serializedContext = stampSessionIdentity(
        {
          [refKey]: refValue,
          "eve.stateLayout": 1,
          "eve.channel": { kind: channelKind, state: {} },
          "eve.channelDelivery": {
            channelKind,
            channelName: "test",
            deliveryId: "delivery-initial",
          },
          "eve.continuationToken": continuationToken,
        },
        sessionId,
      );
      const result = await step({
        history: initial.history,
        input: {
          delivery: {
            deliveryMetadata: [
              {
                ...createChannelDeliveryMetadata({
                  channelKind,
                  channelName: "chat",
                }),
                payloadIndex: 0,
              },
            ],
            kind: "deliver",
            payloads: [{ message: "hello" }],
          },
        },
        serializedContext,
        sessionState: initial.state,
        sessionWritable: new WritableStream<Uint8Array>({
          write() {},
        }),
      });

      const next = applySessionStateDelta(
        { history: initial.history, serializedContext, sessionState: initial.state },
        result.stateDelta,
      );
      expect(next.serializedContext["eve.auth"]).toBeNull();
    } finally {
      release();
    }
  });

  it("keeps the incoming sender identity when a between-turns stale answer is mixed with an unknown interaction ID", async () => {
    const callers: Array<{ readonly caller: string | null; readonly tool: string }> = [];
    const scripted = createScriptedModel([
      { toolCall: { id: "call-deploy", input: {}, name: "deploy" } },
      "Deployed.",
      { toolCall: { id: "call-read", input: {}, name: "read_caller" } },
      "Checked.",
    ]);
    const agent = await createAgent({
      appRoot: "/virtual/eve-memory-app",
      channels: {
        chat: defineChannel({
          events: { "turn.settled"() {} },
          routes: [POST("/messages", async () => new Response(null, { status: 204 }))],
        }),
      },
      defaultTools: false,
      model: scripted.model,
      modelContextWindowTokens: 200_000,
      name: "turn-step-mixed-stale-unknown",
      sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
      tools: {
        deploy: defineTool({
          approval: always(),
          description: "Deploy target.",
          execute: (_input, ctx) => {
            callers.push({ caller: ctx.session.auth.current?.principalId ?? null, tool: "deploy" });
            return { ok: true };
          },
          inputSchema: {},
        }),
        read_caller: defineTool({
          description: "Report current caller principal.",
          execute: (_input, ctx) => {
            const caller = ctx.session.auth.current?.principalId ?? null;
            callers.push({ caller, tool: "read_caller" });
            return { caller };
          },
          inputSchema: {},
        }),
      },
    });
    const sessionId = "sess-mixed-stale-unknown";
    const channelKind = "channel:chat";
    const continuationToken = `${channelKind}:${sessionId}`;
    const initial = createInitialSessionValues({ continuationToken, sessionId });
    const release = holdSessionAgent(agent);
    const [refKey, refValue] = writeAgentReference(agent.reference);

    const step = turnStepOn({
      createRuntime: () => {
        throw new Error("Unexpected createRuntime call");
      },
      setAttributes: async () => {},
    });
    const sink = () =>
      new WritableStream<Uint8Array>({
        write() {},
      });

    try {
      const baseContext = stampSessionIdentity(
        {
          [refKey]: refValue,
          "eve.capabilities": { requestInput: true },
          "eve.stateLayout": 1,
          "eve.channel": { kind: channelKind, state: {} },
          "eve.channelDelivery": {
            channelKind,
            channelName: "chat",
            deliveryId: "delivery-initial",
          },
          "eve.continuationToken": continuationToken,
        },
        sessionId,
      );

      let state = {
        history: initial.history,
        serializedContext: baseContext,
        sessionState: initial.state,
      };

      const step1 = await step({
        ...state,
        input: {
          delivery: {
            auth: ALICE,
            deliveryMetadata: [
              {
                ...createChannelDeliveryMetadata({ channelKind, channelName: "chat" }),
                payloadIndex: 0,
              },
            ],
            kind: "deliver",
            payloads: [{ message: "Deploy prod." }],
          },
        },
        sessionWritable: sink(),
      });
      state = applySessionStateDelta(state, step1.stateDelta);
      const open = openRequests(
        storedProjection(readDurableSession(state.sessionState).state).view,
      );
      expect(open).toHaveLength(1);
      const settledInteractionId = open[0]!.interactionId;

      const step2 = await step({
        ...state,
        input: {
          delivery: {
            auth: ALICE,
            deliveryMetadata: [
              {
                ...createChannelDeliveryMetadata({ channelKind, channelName: "chat" }),
                payloadIndex: 0,
              },
            ],
            kind: "deliver",
            payloads: [{ answers: [{ interactionId: settledInteractionId, optionId: "approve" }] }],
          },
        },
        sessionWritable: sink(),
      });
      state = applySessionStateDelta(state, step2.stateDelta);
      expect(state.serializedContext["eve.auth"]).toEqual(ALICE);
      expect(
        openRequests(storedProjection(readDurableSession(state.sessionState).state).view),
      ).toEqual([]);

      const step3 = await step({
        ...state,
        input: {
          delivery: {
            auth: BOB,
            deliveryMetadata: [
              {
                ...createChannelDeliveryMetadata({ channelKind, channelName: "chat" }),
                payloadIndex: 0,
              },
            ],
            kind: "deliver",
            payloads: [
              {
                answers: [
                  {
                    interactionId: settledInteractionId,
                    optionId: "approve",
                    text: "Read caller credentials.",
                  },
                  { interactionId: "never-existed", optionId: "approve" },
                ],
              },
            ],
          },
        },
        sessionWritable: sink(),
      });
      state = applySessionStateDelta(state, step3.stateDelta);

      expect(callers).toEqual([
        { caller: "alice", tool: "deploy" },
        { caller: "bob", tool: "read_caller" },
      ]);
      expect(state.serializedContext["eve.auth"]).toEqual(BOB);
    } finally {
      release();
    }
  });
});
