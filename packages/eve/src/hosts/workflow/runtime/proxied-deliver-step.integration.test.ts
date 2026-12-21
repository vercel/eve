// @linux-only: proxied delivery stale child routes
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  REQUESTER_ONLY_QUESTION_FEEDBACK,
  UNAUTHENTICATED_QUESTION_FEEDBACK,
} from "#approval/requester-only.js";
import { AuthKey, SessionIdKey } from "#context/keys.js";
import type {
  DeliverHookPayload,
  DeliverPayload,
  SessionAuthContext,
  SubagentInteractionHookPayload,
} from "#channel/types.js";
import { readDurableSession, type DurableSessionState } from "#execution/durable-session-store.js";
import { registerHost, type HostedRoute } from "#execution/hosts.js";
import { ingestDeliveryStep } from "#hosts/workflow/session/ingest-delivery-step.js";
import { restoreSessionStep } from "#execution/publish-session-events.js";
import { StrandedSessionOwnerError } from "#hosts/workflow/session-inbox/owner.js";
import type { OwnerRun } from "#hosts/workflow/session-inbox/runnable-owner.js";
import { applySessionStateDelta } from "#execution/session/state-delta.js";
import { readHitlState } from "#harness/hitl/index.js";
import type { WorkflowAskRoute } from "#harness/hitl/relays.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { HarnessSession } from "#harness/types.js";
import { createTestRuntime, type TestRuntime } from "#testing/app-harness.js";
import { buildSerializedContext } from "#testing/entry-test-helpers.js";
import { withPublished } from "#testing/session-machine.js";
import { createTestSessionState } from "#testing/session-state.js";
import { V26_INPUT_REMOTE_AGENT_PROTOCOL } from "#protocol/remote-agent-protocol.js";
import { emitProxiedSubagentEvent } from "#hosts/workflow/subagents/event-proxy-step.js";

vi.mock("#compiled/@workflow/core/index.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getWorkflowMetadata: () => ({}),
}));

const cleanups: (() => void)[] = [];
let runtime: TestRuntime;

beforeAll(async () => {
  runtime = await createTestRuntime({ agent: { name: "proxied-deliver-step" } });
});

afterEach(() => {
  vi.unstubAllGlobals();
  while (cleanups.length > 0) cleanups.pop()?.();
  runtime.reset();
});

const REMOTE = {
  name: "deployer",
  sessionId: "remote-session",
  url: "https://deployer.example",
};

function stubHost(deliver: HostedRoute["deliver"]): void {
  cleanups.push(
    registerHost({
      cancelRun: () => undefined,
      deliver,
      runEnded: () => undefined,
    }),
  );
}

interface RelayedPrompt {
  readonly interactionId: string;
  readonly kind?: "approval" | "budget" | "question";
  readonly prompt?: string;
  readonly route: SubagentInteractionHookPayload["route"];
  readonly workflowAsk?: WorkflowAskRoute;
}

async function createParentWithRelays(
  prompts: readonly RelayedPrompt[],
  options?: { readonly turnAuth?: SessionAuthContext | null },
) {
  let step = {
    serializedContext: {
      ...buildSerializedContext({ channelKind: "http" }),
      [SessionIdKey.name]: "parent",
      ...(options?.turnAuth !== undefined && { [AuthKey.name]: options.turnAuth }),
    },
    sessionState: runningCall(),
    sessionWritable: new WritableStream<Uint8Array>(),
  };

  for (const prompt of prompts) {
    const published = await emitProxiedSubagentEvent({
      ...(await restoreSessionStep({ ...step, rerun: false })),
      hookPayload: {
        callId: "probe",
        childSessionId: prompt.route?.remote?.sessionId ?? "child-session",
        events: [
          {
            data: {
              interactionId: prompt.interactionId,
              request: {
                kind: prompt.kind ?? "approval",
                prompt: prompt.prompt ?? "Deploy?",
              },
              subject: { turnId: "child-turn" },
            },
            type: "interaction.opened",
          },
        ],
        kind: "subagent-interaction",
        route: prompt.route,
        subagentName: "deployer",
      },
      workflowAsk: prompt.workflowAsk,
    });
    step = { ...step, ...published };
  }

  const deliver = async (
    payloads: readonly DeliverPayload[],
    deliveryPrefix = "d",
    auth: SessionAuthContext | null = null,
  ) => {
    const delivery: DeliverHookPayload = {
      auth,
      deliveryMetadata: payloads.map((_, payloadIndex) => ({
        channelKind: "http",
        channelName: "test",
        deliveryId: `${deliveryPrefix}-${payloadIndex}`,
        payloadIndex,
      })),
      kind: "deliver",
      payloads: [...payloads],
    };
    const result = await ingestDeliveryStep({ ...step, delivery });
    const { serializedContext, sessionState } = applySessionStateDelta(
      { ...step, history: [] },
      result.stateDelta,
    );
    step = { ...step, serializedContext, sessionState };
    return result;
  };

  return {
    deliver,
    relay: async (events: SubagentInteractionHookPayload["events"]) => {
      const published = await emitProxiedSubagentEvent({
        ...(await restoreSessionStep({ ...step, rerun: false })),
        hookPayload: {
          callId: "probe",
          childSessionId: "child-session",
          events,
          kind: "subagent-interaction",
          subagentName: "deployer",
        },
      });
      step = { ...step, ...published };
    },
    sessionState: () => step.sessionState,
    state: () => readDurableSession(step.sessionState).state,
  };
}

describe("ingestDeliveryStep stale child routes", () => {
  it("withdraws a stale local child relay when a late or duplicate answer hits a disposed hook", async () => {
    await runtime.run(async () => {
      let goneChildLive = true;
      const deliveredTokens: string[] = [];
      stubHost(async (token) => {
        if (token.includes("live-child")) {
          deliveredTokens.push(token);
          return "delivered";
        }
        if (goneChildLive) {
          deliveredTokens.push(token);
          return "delivered";
        }
        return "gone";
      });

      const parent = await createParentWithRelays([
        {
          interactionId: "gone-1",
          route: { childContinuationToken: "subagent:parent:gone-child" },
        },
        {
          interactionId: "gone-2",
          route: { childContinuationToken: "subagent:parent:gone-child" },
        },
        {
          interactionId: "live-1",
          route: { childContinuationToken: "subagent:parent:live-child" },
        },
      ]);

      await parent.deliver(
        [{ answers: [{ interactionId: "gone-1", optionId: "approve" }] }],
        "first",
      );
      goneChildLive = false;

      const routed = await parent.deliver(
        [
          {
            answers: [
              { interactionId: "gone-1", optionId: "approve" },
              { interactionId: "live-1", optionId: "approve" },
            ],
            message: "also check staging",
          },
        ],
        "late",
      );

      expect(routed.kind).toBe("queue");
      if (routed.kind === "queue") {
        expect(routed.delivery.payloads).toEqual([{ message: "also check staging" }]);
      }
      const view = storedProjection(parent.state()).view;
      expect(view.interactions["gone-1"]).toMatchObject({
        outcome: "withdrawn",
        reason: "asker-ended",
        status: "settled",
      });
      expect(view.interactions["gone-2"]).toMatchObject({
        outcome: "withdrawn",
        reason: "asker-ended",
        status: "settled",
      });
      expect(view.interactions["live-1"]).toMatchObject({ status: "open" });
      expect(Object.values(view.responses)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            deliveryId: "first-0",
            interactionId: "gone-1",
            outcome: "withdrawn",
            reason: "asker-ended",
            status: "settled",
          }),
          expect.objectContaining({
            deliveryId: "late-0",
            interactionId: "gone-1",
            outcome: "withdrawn",
            reason: "asker-ended",
            status: "settled",
          }),
          expect.objectContaining({
            deliveryId: "late-0",
            interactionId: "live-1",
            status: "submitted",
          }),
        ]),
      );
      const relays = readHitlState(parent.state()).relays;
      expect(relays.has("gone-1")).toBe(false);
      expect(relays.has("gone-2")).toBe(false);
      expect(relays.has("live-1")).toBe(true);
      expect(deliveredTokens).toEqual([
        "eve:inbox:v1:subagent:parent:gone-child",
        "eve:inbox:v1:subagent:parent:live-child",
      ]);

      await parent.relay([
        {
          data: {
            cause: { deliveryId: "first-0" },
            interactionId: "gone-1",
            outcome: "accepted",
          },
          type: "interaction.settled",
        },
      ]);
      expect(storedProjection(parent.state()).view.interactions["gone-1"]).toMatchObject({
        outcome: "withdrawn",
        reason: "asker-ended",
        status: "settled",
      });
    });
  });

  it("withdraws a stale local child relay when its session owner is stranded", async () => {
    await runtime.run(async () => {
      stubHost(async () => {
        throw new StrandedSessionOwnerError({
          attributes: {},
          runId: "wrun_stranded",
        } as OwnerRun);
      });
      const parent = await createParentWithRelays([
        {
          interactionId: "approval-stranded",
          route: { childContinuationToken: "subagent:parent:stranded-child" },
        },
      ]);

      const routed = await parent.deliver([
        { answers: [{ interactionId: "approval-stranded", optionId: "approve" }] },
      ]);

      expect(routed.kind).toBe("consumed");
      expect(storedProjection(parent.state()).view.interactions["approval-stranded"]).toMatchObject(
        {
          outcome: "withdrawn",
          reason: "asker-ended",
          status: "settled",
        },
      );
      expect(parent.sessionState().hasProxyInputRequests).toBe(false);
    });
  });

  it("does not cancel the parent turn when a stale budget denial targets a gone child", async () => {
    await runtime.run(async () => {
      stubHost(async () => "gone");
      const parent = await createParentWithRelays([
        {
          interactionId: "budget-1",
          kind: "budget",
          prompt: "Continue past token limit?",
          route: { childContinuationToken: "subagent:parent:gone-child" },
        },
      ]);

      const routed = await parent.deliver([
        { answers: [{ interactionId: "budget-1", optionId: "deny" }] },
      ]);

      expect(routed.kind).toBe("consumed");
      expect(storedProjection(parent.state()).view.interactions["budget-1"]).toMatchObject({
        outcome: "withdrawn",
        reason: "asker-ended",
        status: "settled",
      });
      expect(parent.sessionState().hasProxyInputRequests).toBe(false);
    });
  });

  it("cancels the parent turn when a batched stale budget denial arrives alongside a live child's budget denial", async () => {
    await runtime.run(async () => {
      stubHost(async () => "gone");
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ ok: true })),
      );
      const parent = await createParentWithRelays([
        {
          interactionId: "budget-stale",
          kind: "budget",
          prompt: "Continue stale child?",
          route: { childContinuationToken: "subagent:parent:gone-child" },
        },
        {
          interactionId: "budget-live",
          kind: "budget",
          prompt: "Continue live child?",
          route: {
            childContinuationToken: "deployer-hook",
            remote: { ...REMOTE, earlierProtocol: V26_INPUT_REMOTE_AGENT_PROTOCOL },
          },
        },
      ]);

      const routed = await parent.deliver([
        { answers: [{ interactionId: "budget-stale", optionId: "deny" }] },
        { answers: [{ interactionId: "budget-live", optionId: "deny" }] },
      ]);

      expect(routed.kind).toBe("cancel-turn");
      const view = storedProjection(parent.state()).view;
      expect(view.interactions["budget-stale"]).toMatchObject({
        outcome: "withdrawn",
        reason: "asker-ended",
        status: "settled",
      });
      expect(view.interactions["budget-live"]).toMatchObject({
        outcome: "declined",
        status: "settled",
      });
      expect(parent.sessionState().hasProxyInputRequests).toBe(false);
    });
  });

  it("rethrows transient local delivery errors without dropping the relay", async () => {
    await runtime.run(async () => {
      stubHost(async () => {
        throw new Error("temporary transport error");
      });
      const parent = await createParentWithRelays([
        {
          interactionId: "approval-1",
          route: { childContinuationToken: "subagent:parent:child-1" },
        },
      ]);

      await expect(
        parent.deliver([{ answers: [{ interactionId: "approval-1", optionId: "approve" }] }]),
      ).rejects.toThrow("temporary transport error");
      expect(readHitlState(parent.state()).relays.has("approval-1")).toBe(true);
    });
  });

  it("withdraws a stale remote child relay on a terminal remote session error", async () => {
    await runtime.run(async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json(
            { code: "session_not_active", error: "The session is no longer active.", ok: false },
            { status: 409 },
          ),
        ),
      );
      const parent = await createParentWithRelays([
        {
          interactionId: "approval-1",
          route: { childContinuationToken: "deployer-hook", remote: REMOTE },
        },
      ]);

      const routed = await parent.deliver([
        { answers: [{ interactionId: "approval-1", optionId: "approve" }] },
      ]);

      expect(routed.kind).toBe("consumed");
      const view = storedProjection(parent.state()).view;
      expect(view.interactions["approval-1"]).toMatchObject({
        outcome: "withdrawn",
        reason: "asker-ended",
        status: "settled",
      });
      expect(Object.values(view.responses)).toEqual([
        expect.objectContaining({
          deliveryId: "d-0",
          interactionId: "approval-1",
          outcome: "withdrawn",
          reason: "asker-ended",
          status: "settled",
        }),
      ]);
      expect(parent.sessionState().hasProxyInputRequests).toBe(false);
    });
  });

  it("withdraws a stale protocol-2 remote child question instead of marking it accepted", async () => {
    await runtime.run(async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("session not found", { status: 404 })),
      );
      const parent = await createParentWithRelays([
        {
          interactionId: "question-1",
          kind: "question",
          prompt: "Which region?",
          route: {
            childContinuationToken: "deployer-hook",
            remote: { ...REMOTE, earlierProtocol: V26_INPUT_REMOTE_AGENT_PROTOCOL },
          },
        },
      ]);

      await parent.deliver([{ answers: [{ interactionId: "question-1", text: "iad1" }] }]);

      expect(storedProjection(parent.state()).view.interactions["question-1"]).toMatchObject({
        outcome: "withdrawn",
        reason: "asker-ended",
        status: "settled",
      });
      expect(parent.sessionState().hasProxyInputRequests).toBe(false);
    });
  });

  it("rethrows retryable remote errors without dropping the relay", async () => {
    await runtime.run(async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("unavailable", { status: 503 })),
      );
      const parent = await createParentWithRelays([
        {
          interactionId: "approval-1",
          route: { childContinuationToken: "deployer-hook", remote: REMOTE },
        },
      ]);

      await expect(
        parent.deliver([{ answers: [{ interactionId: "approval-1", optionId: "approve" }] }]),
      ).rejects.toThrow();
      expect(readHitlState(parent.state()).relays.has("approval-1")).toBe(true);
    });
  });

  it("withdraws a stale workflow ask relay when its control hook is gone", async () => {
    await runtime.run(async () => {
      stubHost(async () => "gone");
      const parent = await createParentWithRelays([
        {
          interactionId: "ask-1",
          kind: "question",
          prompt: "Target environment?",
          route: { childContinuationToken: "workflow-control-hook" },
          workflowAsk: { control: "workflow-control-hook" },
        },
      ]);

      await parent.deliver([{ answers: [{ interactionId: "ask-1", text: "prod" }] }]);

      expect(storedProjection(parent.state()).view.interactions["ask-1"]).toMatchObject({
        outcome: "withdrawn",
        reason: "asker-ended",
        status: "settled",
      });
      expect(parent.sessionState().hasProxyInputRequests).toBe(false);
    });
  });

  it("enforces requester-only responders on workflow ask relays", async () => {
    await runtime.run(async () => {
      const alice: SessionAuthContext = {
        attributes: {},
        authenticator: "slack-webhook",
        issuer: "slack:T1",
        principalId: "slack:T1:U_ALICE",
        principalType: "user",
      };
      const bob: SessionAuthContext = {
        attributes: {},
        authenticator: "slack-webhook",
        issuer: "slack:T1",
        principalId: "slack:T1:U_BOB",
        principalType: "user",
      };
      const delivered: unknown[] = [];
      stubHost(async (_token, payload) => {
        delivered.push(payload);
        return "delivered";
      });
      const parent = await createParentWithRelays(
        [
          {
            interactionId: "ask-auth-1",
            kind: "question",
            prompt: "Target environment?",
            route: { childContinuationToken: "workflow-control-hook" },
            workflowAsk: {
              control: "workflow-control-hook",
              requester: {
                authenticator: alice.authenticator,
                issuer: alice.issuer,
                principalId: alice.principalId,
                principalType: alice.principalType,
              },
            },
          },
        ],
        { turnAuth: alice },
      );

      const bobResult = await parent.deliver(
        [{ answers: [{ interactionId: "ask-auth-1", text: "prod" }] }],
        "bob",
        bob,
      );
      expect(bobResult.kind).toBe("consumed");
      expect(delivered).toEqual([]);
      const afterBob = storedProjection(parent.state()).view;
      expect(afterBob.interactions["ask-auth-1"]).toMatchObject({ status: "open" });
      expect(afterBob.deliveries["bob-0"]).toMatchObject({
        outcome: "refused",
        reason: REQUESTER_ONLY_QUESTION_FEEDBACK,
        status: "settled",
      });
      expect(Object.values(afterBob.responses)).toEqual([
        expect.objectContaining({
          deliveryId: "bob-0",
          interactionId: "ask-auth-1",
          outcome: "refused",
          reason: REQUESTER_ONLY_QUESTION_FEEDBACK,
          status: "settled",
        }),
      ]);
      expect(readHitlState(parent.state()).relays.has("ask-auth-1")).toBe(true);

      const anonResult = await parent.deliver(
        [{ answers: [{ interactionId: "ask-auth-1", text: "prod" }] }],
        "anon",
        null,
      );
      expect(anonResult.kind).toBe("consumed");
      expect(delivered).toEqual([]);
      const afterAnon = storedProjection(parent.state()).view;
      expect(afterAnon.interactions["ask-auth-1"]).toMatchObject({ status: "open" });
      expect(afterAnon.deliveries["anon-0"]).toMatchObject({
        outcome: "refused",
        reason: UNAUTHENTICATED_QUESTION_FEEDBACK,
        status: "settled",
      });

      const aliceResult = await parent.deliver(
        [{ answers: [{ interactionId: "ask-auth-1", text: "staging" }] }],
        "alice",
        alice,
      );
      expect(aliceResult.kind).toBe("consumed");
      expect(delivered).toHaveLength(1);
      expect(storedProjection(parent.state()).view.interactions["ask-auth-1"]).toMatchObject({
        outcome: "accepted",
        status: "settled",
      });
      expect(parent.sessionState().hasProxyInputRequests).toBe(false);
    });
  });
});

function runningCall(): DurableSessionState {
  const turnId = "turn_0";
  const runId = `test_${turnId}_0`;
  const opened = createTestSessionState(
    { sessionId: "parent" },
    { sequence: 0, stepIndex: 0, turnId },
  );
  const session = withPublished(opened.snapshot.session as HarnessSession, [
    {
      data: { callId: "probe", capability: { kind: "agent", name: "deployer" }, owner: { runId } },
      scope: { runId, turnId },
      type: "call.requested",
    },
    { data: { callId: "probe" }, scope: { turnId }, type: "call.started" },
  ]);
  return { ...opened, snapshot: { ...opened.snapshot, session } };
}
