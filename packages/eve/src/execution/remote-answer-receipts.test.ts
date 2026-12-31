import { afterEach, expect, it, vi } from "vitest";

import type { DeliverHookPayload, SubagentInteractionHookPayload } from "#channel/types.js";
import { SessionIdKey } from "#context/keys.js";
import { stackOf } from "#definitions/harness/stack.js";
import { readDurableSession, type DurableSessionState } from "#execution/durable-session-store.js";
import { restoreSessionStep } from "#execution/publish-session-events.js";
import { applySessionStateDelta } from "#execution/session/state-delta.js";
import { readHitlState } from "#harness/hitl/index.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { HarnessSession } from "#harness/types.js";
import { ingestDeliveryStep } from "#hosts/workflow/session/ingest-delivery-step.js";
import { emitProxiedSubagentEvent } from "#hosts/workflow/subagents/event-proxy-step.js";
import { createRuntimeAdapterRegistry } from "#channel/registry.js";
import { holdSessionAgent, type SessionAgent } from "#execution/session/session-agent.js";
import { writeAgentReference } from "#execution/session/session-agent-key.js";
import { withPublished } from "#testing/session-machine.js";
import { createTestSessionState } from "#testing/session-state.js";

vi.mock("@workflow/core", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getWorkflowMetadata: () => ({}),
}));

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

afterEach(() => {
  vi.unstubAllGlobals();
});

const interactionId = "approval-1";
const remote = { name: "deployer", sessionId: "remote-session", url: "https://deployer.example" };

async function forwardingParent() {
  const reference = {
    id: `remote-answer-receipts-${crypto.randomUUID()}`,
    kind: "runtime" as const,
  };
  const agent: SessionAgent = {
    adapters: createRuntimeAdapterRegistry({ channels: [] }),
    connections: () => undefined,
    delegates: () => ({}),
    harness: async () => stackOf([]),
    id: "remote-answer-receipts",
    reference,
    revision: async () => "test",
    roster: () => ({
      childRuntime: () => {
        throw new Error("Unused childRuntime.");
      },
      remote: undefined,
      remoteAgentNames: () => [],
      resolveAction: () => {
        throw new Error("Unused resolveAction.");
      },
      runtimeOverrides: async () => ({}),
      startTarget: () => {
        throw new Error("Unused startTarget.");
      },
    }),
    sandbox: async () => undefined,
    settings: {},
  };
  const release = holdSessionAgent(agent);
  const [refKey, refValue] = writeAgentReference(reference);

  const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const { answers } = JSON.parse(String(init?.body)) as { answers: { optionId: string }[] };
    return Response.json(
      { deliveryId: `receipt-${answers[0]!.optionId}`, ok: true, sessionId: remote.sessionId },
      { status: 202 },
    );
  });
  vi.stubGlobal("fetch", fetchMock);

  let step: {
    serializedContext: Record<string, unknown>;
    sessionState: DurableSessionState;
    sessionWritable: WritableStream<Uint8Array>;
  } = {
    serializedContext: {
      [refKey]: refValue,
      "eve.auth": null,
      "eve.channel": { kind: "http", state: {} },
      "eve.channelDelivery": {
        channelKind: "http",
        channelName: "test",
        deliveryId: "delivery-initial",
      },
      "eve.stateLayout": 1,
      [SessionIdKey.name]: "parent",
    },
    sessionState: runningCall(),
    sessionWritable: new WritableStream<Uint8Array>(),
  };
  const relayed = async (events: SubagentInteractionHookPayload["events"]) => {
    const published = await emitProxiedSubagentEvent({
      ...(await restoreSessionStep({ ...step, rerun: false })),
      hookPayload: {
        callId: "probe",
        childSessionId: remote.sessionId,
        events,
        kind: "subagent-interaction",
        route: { childContinuationToken: "deployer-hook", remote },
        subagentName: "deployer",
      },
    });
    step = { ...step, ...published };
  };
  const answered = async (...queued: [deliveryId: string, optionId: string][]) => {
    const delivery: DeliverHookPayload = {
      auth: null,
      deliveryMetadata: queued.map(([deliveryId], payloadIndex) => ({
        channelKind: "http",
        channelName: "test",
        deliveryId,
        payloadIndex,
      })),
      kind: "deliver",
      payloads: queued.map(([, optionId]) => ({ answers: [{ interactionId, optionId }] })),
    };
    const { stateDelta } = await ingestDeliveryStep({ ...step, delivery });
    const { serializedContext, sessionState } = applySessionStateDelta(
      { ...step, history: [] },
      stateDelta,
    );
    step = { ...step, serializedContext, sessionState };
  };

  try {
    await relayed([
      {
        data: {
          interactionId,
          request: { kind: "approval", prompt: "Deploy?" },
          subject: { turnId: "child-turn" },
        },
        type: "interaction.opened",
      },
    ]);
  } catch (error) {
    release();
    throw error;
  }
  return { answered, fetchMock, relayed, release, state: () => stateOf(step.sessionState) };
}

it("refuses the forwarded answer a remote child names by the receipt it gave for it", async () => {
  const { answered, fetchMock, relayed, release, state } = await forwardingParent();
  try {
    await answered(["d-alice", "approve"]);
    await answered(["d-bob", "reject"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readHitlState(state()).relays.get(interactionId)?.receipts).toEqual({
      "receipt-approve": "d-alice",
      "receipt-reject": "d-bob",
    });

    await relayed([
      {
        data: { deliveryId: "receipt-reject", interactionId, outcome: "refused", reason: "No." },
        type: "response.settled",
      },
    ]);
    expect(answersOf(state())).toEqual({ "d-alice": "submitted", "d-bob": "refused" });

    await relayed([
      {
        data: { cause: { deliveryId: "receipt-approve" }, interactionId, outcome: "accepted" },
        type: "interaction.settled",
      },
    ]);
    expect(answersOf(state())).toEqual({ "d-alice": "applied", "d-bob": "refused" });
    expect(readHitlState(state()).relays.has(interactionId)).toBe(false);
  } finally {
    release();
  }
});

it("credits nobody for one receipt that covers answers from several deliveries", async () => {
  const { answered, fetchMock, relayed, release, state } = await forwardingParent();
  try {
    await answered(["d-alice", "approve"], ["d-bob", "reject"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readHitlState(state()).relays.get(interactionId)?.receipts).toBeUndefined();

    await relayed([
      {
        data: { cause: { deliveryId: "receipt-approve" }, interactionId, outcome: "accepted" },
        type: "interaction.settled",
      },
    ]);
    expect(answersOf(state())).toEqual({ "d-alice": "withdrawn", "d-bob": "withdrawn" });
  } finally {
    release();
  }
});

function answersOf(state: ReturnType<typeof stateOf>): Record<string, string> {
  const { responses } = storedProjection(state).view;
  return Object.fromEntries(
    Object.values(responses).map((row) => [row.deliveryId, row.outcome ?? row.status]),
  );
}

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

function stateOf(sessionState: DurableSessionState) {
  return readDurableSession(sessionState).state;
}
