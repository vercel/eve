import { defineChannel, POST, type TurnPolicy } from "eve/channels";

const AUTH = {
  attributes: { source: "canary-threads" },
  authenticator: "threads",
  principalId: "canary-threads",
  principalType: "service",
} as const;

export default defineChannel({
  routes: [
    POST("/threads/:threadId/messages", async (request, { from, params }) => {
      const body = (await request.json().catch(() => ({}))) as {
        message?: string;
        turnPolicy?: TurnPolicy;
      };
      const session = await from(params.threadId ?? "").send(body.message ?? "", {
        auth: AUTH,
        turnPolicy: body.turnPolicy,
      });
      return Response.json({ ok: true, sessionId: session.sessionId });
    }),
    POST("/threads/:threadId/stop", async (_request, { from, params }) => {
      const result = await from(params.threadId ?? "").cancel();
      return Response.json(result);
    }),
    POST("/threads/:threadId/new", async (_request, { from, params }) => {
      const result = await from(params.threadId ?? "").end({ reason: "Canary /new reset" });
      return Response.json({ acknowledgement: "Started a new conversation.", ...result });
    }),
    POST("/threads/:threadId/compact", async (_request, { from, params }) => {
      const result = await from(params.threadId ?? "").compact();
      return Response.json(result);
    }),
    POST("/threads/:threadId/owner", async (_request, { params, resolveSession }) => {
      const session = await resolveSession(params.threadId ?? "");
      return Response.json({ sessionId: session?.id ?? null });
    }),
  ],
  turnPolicy: "queue",
});
