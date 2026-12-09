import { describe, expect, it, vi } from "vitest";

import { ContextContainer } from "#context/container.js";
import { authHookToken, CallbackBaseUrlKey } from "#execution/hitl/authorization-attempts.js";
import { interactionSettled } from "#harness/interaction-facts.js";
import { createEveConnectionCallbackRoutePath } from "#protocol/routes.js";
import { emptySessionView } from "#protocol/session-projection/fold.js";
import type { InteractionRow } from "#protocol/session-projection/tables.js";
import { settleEndingSignIns, ResumeSignInKey, type ResumeSignIn } from "./sign-in-callbacks.js";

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

function parentSignIns() {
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
  return { ctx, view };
}

describe("settleEndingSignIns", () => {
  it("fails the children's sign-ins that wait on a card a newer attempt or a message ends", async () => {
    for (const [outcome, reason] of [
      ["abandoned", "Superseded by a newer authorization attempt."],
      ["withdrawn", "Cancelled because a new message arrived."],
    ] as const) {
      resumed.length = 0;
      const { ctx, view } = parentSignIns();
      await settleEndingSignIns(ctx, "parent", view, [
        interactionSettled("shown", outcome, { reason }),
      ]);
      expect(resumed, outcome).toEqual([
        { params: { error: reason }, token: authHookToken("child-a") },
        { params: { error: reason }, token: authHookToken("child-b") },
      ]);
    }
  });

  it("leaves the waiting sign-ins to the answer when the card is accepted or declined", async () => {
    for (const outcome of ["accepted", "declined"] as const) {
      resumed.length = 0;
      const { ctx, view } = parentSignIns();
      await settleEndingSignIns(ctx, "parent", view, [interactionSettled("shown", outcome)]);
      expect(resumed, outcome).toEqual([]);
    }
  });
});
