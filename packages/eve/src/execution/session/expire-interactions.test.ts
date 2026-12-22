import { beforeEach, describe, expect, it, vi } from "vitest";

import { readDurableSession, type DurableSessionState } from "#execution/durable-session-store.js";
import { expireInteractionsDuringCalls } from "#execution/session/expire-interactions.js";
import { writeHitlState } from "#harness/hitl/requests.js";
import { sessionView } from "#harness/session-machine/commit.js";
import { SESSION_PROJECTION_STATE_KEY, storedProjection } from "#harness/session-machine/view.js";
import { HookNotFoundError } from "#shared/run-errors.js";
import { createTestSessionState } from "#testing/session-state.js";

const resumed = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<void>>());
const committed = vi.hoisted((): unknown[] => []);

vi.mock("#execution/hosts.js", async (importOriginal) => ({
  ...(await importOriginal()),
  resumeRoutedHook: (...args: unknown[]) => resumed(...args),
  sessionSignInCallbacks: () => undefined,
}));

vi.mock("#execution/publish-session-events.js", async (importOriginal) => ({
  ...(await importOriginal()),
  commitSessionStep: vi.fn(
    async (
      target: { serializedContext: Record<string, unknown>; sessionState: DurableSessionState },
      decide: (
        view: ReturnType<typeof sessionView>,
      ) => readonly { readonly events: readonly unknown[] }[],
    ) => {
      const { state } = readDurableSession(target.sessionState);
      committed.push(
        ...decide(sessionView(storedProjection(state), state)).flatMap((t) => t.events),
      );
      return { serializedContext: target.serializedContext, sessionState: target.sessionState };
    },
  ),
}));

const DEADLINE = Date.parse("2026-01-01T00:01:00.000Z");

function stateWithQuestion(options: { readonly relayed: boolean }): DurableSessionState {
  const base = createTestSessionState({
    continuationToken: "",
    hasProxyInputRequests: options.relayed,
    sessionId: "session-1",
  });
  const proj = storedProjection(base.snapshot.session.state);
  const interactionId = options.relayed ? "run-ask-1" : "own-ask-1";
  const withRelay = options.relayed
    ? writeHitlState(base.snapshot.session, {
        relays: {
          [interactionId]: {
            childContinuationToken: interactionId,
            runId: "hold-run",
            workflowAsk: { control: "hold-control" },
          },
        },
      })
    : base.snapshot.session;
  return {
    ...base,
    snapshot: {
      session: {
        ...withRelay,
        state: {
          ...withRelay.state,
          [SESSION_PROJECTION_STATE_KEY]: {
            ...proj,
            view: {
              ...proj.view,
              interactions: {
                ...proj.view.interactions,
                [interactionId]: {
                  interactionId,
                  introducedAt: 1,
                  request: {
                    expiresAt: new Date(DEADLINE).toISOString(),
                    kind: "question",
                    prompt: "Proceed?",
                  },
                  startedAt: DEADLINE - 60_000,
                  status: "open",
                  subject: { callId: "call-1" },
                },
              },
            },
          },
        },
      },
    },
  };
}

describe("expireInteractionsDuringCalls", () => {
  beforeEach(() => {
    resumed.mockReset();
    committed.length = 0;
  });

  it("rethrows transient hook-resume failures before settling a relayed question", async () => {
    resumed.mockRejectedValueOnce(new Error("temporary network timeout"));

    await expect(
      expireInteractionsDuringCalls({
        now: DEADLINE,
        serializedContext: {},
        sessionState: stateWithQuestion({ relayed: true }),
        sessionWritable: new WritableStream(),
      }),
    ).rejects.toThrow("temporary network timeout");
    expect(committed).toEqual([]);
  });

  it("ignores gone hook targets and settles the relayed question as expired", async () => {
    resumed.mockRejectedValueOnce(new HookNotFoundError("hold-control"));

    await expireInteractionsDuringCalls({
      now: DEADLINE,
      serializedContext: {},
      sessionState: stateWithQuestion({ relayed: true }),
      sessionWritable: new WritableStream(),
    });
    expect(resumed).toHaveBeenCalledWith("hold-control", {
      kind: "expired",
      requestId: "run-ask-1",
    });
    expect(committed).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({ interactionId: "run-ask-1", outcome: "expired" }),
        type: "interaction.settled",
      }),
    );
  });

  it("settles expired own open question interactions so calls timers do not spin", async () => {
    await expireInteractionsDuringCalls({
      now: DEADLINE,
      serializedContext: {},
      sessionState: stateWithQuestion({ relayed: false }),
      sessionWritable: new WritableStream(),
    });
    expect(resumed).not.toHaveBeenCalled();
    expect(committed).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({ interactionId: "own-ask-1", outcome: "expired" }),
        type: "interaction.settled",
      }),
    );
  });
});
