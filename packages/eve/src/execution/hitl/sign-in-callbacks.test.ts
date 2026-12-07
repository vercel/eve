import { describe, expect, it, vi } from "vitest";

import { ContextContainer } from "#context/container.js";
import type { SessionStore } from "#execution/step-session.js";
import { authHookToken, CallbackBaseUrlKey } from "#harness/authorization-attempts.js";
import { interactionSettled } from "#harness/interaction-facts.js";
import { transition } from "#harness/session-machine/commit.js";
import type { SessionView } from "#harness/session-machine/view.js";
import type { HarnessSession } from "#harness/types.js";
import { createEveConnectionCallbackRoutePath } from "#protocol/routes.js";
import { initialSessionProjection } from "#protocol/session-projection.js";
import { emptySessionView } from "#protocol/session-projection/fold.js";
import type { InteractionRow } from "#protocol/session-projection/tables.js";
import { applyEndingSignIns, ResumeSignInKey, type ResumeSignIn } from "./sign-in-callbacks.js";

const resumed: { token: string; params: unknown }[] = [];
const resume = vi.fn<ResumeSignIn>(async (token, payload) => {
  const first = payload.payloads[0] as
    | { authorizationCallback?: { callback?: { params?: unknown } } }
    | undefined;
  resumed.push({ token, params: first?.authorizationCallback?.callback?.params });
});

const OWN = "https://v.example";

function signInRow(interactionId: string, asker?: string, waitsOn?: string): InteractionRow {
  const token = authHookToken(asker ?? "parent");
  return {
    interactionId,
    introducedAt: 0,
    startedAt: "1970-01-01T00:00:00.000Z",
    ...(asker !== undefined && { origin: { interactionId: `attempt-${asker}`, sessionId: asker } }),
    request: {
      kind: "sign-in",
      prompt: "Sign in to GitHub",
      signIn: {
        callbackUrl: `${OWN}${createEveConnectionCallbackRoutePath("github", `attempt-${asker ?? "parent"}`, token)}`,
        grant: "github/vercel-v",
        name: "github",
        ...(waitsOn !== undefined && { waitsOn }),
      },
    },
    status: "open",
    subject: { callId: `call-${interactionId}` },
  };
}

function parentStep() {
  const rows = [
    signInRow("shown"),
    signInRow("child-a-sign-in", "child-a", "shown"),
    signInRow("child-b-sign-in", "child-b", "shown"),
  ];
  const view = {
    ...emptySessionView(),
    interactions: Object.fromEntries(rows.map((row) => [row.interactionId, row])),
  };
  const ctx = new ContextContainer();
  ctx.set(CallbackBaseUrlKey, OWN);
  ctx.setVirtualContext(ResumeSignInKey, resume);
  const apply = vi.fn<SessionStore["apply"]>(async () => {});
  const session = {
    compaction: {},
    continuationToken: "ct",
    history: [],
    sessionId: "parent",
  } satisfies HarnessSession;
  const sessionView: SessionView = {
    projection: { ...initialSessionProjection(), view },
    relayedRequestIds: new Set(),
    responders: {},
    signIns: [],
    turn: { remembered: {}, suspended: [] },
  };
  return {
    ctx,
    store: {
      apply,
      session: () => session,
      view: () => sessionView,
    } satisfies Pick<SessionStore, "apply" | "session" | "view">,
  };
}

describe("applyEndingSignIns", () => {
  it("fails the children's sign-ins that wait on a card a newer attempt or a message ends", async () => {
    for (const [outcome, reason] of [
      ["abandoned", "Superseded by a newer authorization attempt."],
      ["withdrawn", "Cancelled because a new message arrived."],
    ] as const) {
      resumed.length = 0;
      const { ctx, store } = parentStep();
      const change = transition({
        events: [interactionSettled("shown", outcome, { reason })],
        turn: { remembered: {}, suspended: [] },
      });
      await applyEndingSignIns(ctx, store, change);
      expect(resumed, outcome).toEqual([
        { params: { error: reason }, token: authHookToken("child-a") },
        { params: { error: reason }, token: authHookToken("child-b") },
      ]);
      expect(store.apply).toHaveBeenCalledWith(change, undefined);
    }
  });

  it("leaves the waiting sign-ins to the answer when the card is accepted or declined", async () => {
    for (const outcome of ["accepted", "declined"] as const) {
      resumed.length = 0;
      const { ctx, store } = parentStep();
      await applyEndingSignIns(
        ctx,
        store,
        transition({
          events: [interactionSettled("shown", outcome)],
          turn: { remembered: {}, suspended: [] },
        }),
      );
      expect(resumed, outcome).toEqual([]);
    }
  });
});
