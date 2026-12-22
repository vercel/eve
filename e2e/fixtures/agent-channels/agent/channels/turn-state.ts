import { defineChannel, GET, POST, type ActiveTurnSnapshot, type TurnPolicy } from "eve/channels";
import { parseAnswers } from "eve/client";
import { resumeHook } from "eve/workflow/api";

import { briefHookToken } from "../lib/turn-state";

const USERS = {
  alice: {
    attributes: {
      action_token: "alice-secret-action-token",
      email: "alice@example.com",
    },
    authenticator: "e2e-turn-state",
    issuer: "e2e:turn-state",
    principalId: "user_alice",
    principalType: "user" as const,
  },
  bob: {
    attributes: {
      action_token: "bob-secret-action-token",
      email: "bob@example.com",
    },
    authenticator: "e2e-turn-state",
    issuer: "e2e:turn-state",
    principalId: "user_bob",
    principalType: "user" as const,
  },
};

export default defineChannel({
  routes: [
    GET(
      "/eve/v1/turn-state/threads/:threadId/state",
      async (_request, { params, resolveSession }) => {
        const session = await resolveSession(params.threadId!);
        if (session === undefined) {
          return Response.json({ exists: false, sessionId: null, snapshot: null });
        }
        const snapshot: ActiveTurnSnapshot = await session.getTurnState();
        return Response.json({ exists: true, sessionId: session.id, snapshot });
      },
    ),
    POST("/eve/v1/turn-state/threads/:threadId/send", async (request, { from, params }) => {
      const body = (await request.json()) as {
        readonly message: string;
        readonly turnPolicy?: TurnPolicy;
        readonly user: "alice" | "bob";
      };
      const delivery = await from(params.threadId!).send(body.message, {
        auth: USERS[body.user],
        ...(body.turnPolicy !== undefined && { turnPolicy: body.turnPolicy }),
      });
      return Response.json({ deliveryId: delivery.deliveryId, sessionId: delivery.sessionId });
    }),
    POST("/eve/v1/turn-state/threads/:threadId/respond", async (request, { from, params }) => {
      const body = (await request.json()) as {
        readonly answers: unknown;
        readonly user: "alice" | "bob";
      };
      const delivery = await from(params.threadId!).respond(parseAnswers(body.answers), {
        auth: USERS[body.user],
      });
      return Response.json({ deliveryId: delivery.deliveryId, sessionId: delivery.sessionId });
    }),
    POST("/eve/v1/turn-state/gates/:gateKey/release", async (request, { params }) => {
      const body = (await request.json()) as { readonly value: string };
      await resumeHook(briefHookToken(params.gateKey!), body.value);
      return Response.json({ released: true });
    }),
  ],
});
