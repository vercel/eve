import { defineChannel, POST } from "eve/channels";

export default defineChannel({
  routes: [
    POST("/webhook", async (req, { from }) => {
      const body = (await req.json().catch(() => ({}))) as {
        idempotencyKey?: string;
        message?: string;
        threadId?: string;
      };
      const delivery = await from(`webhook:${body.threadId ?? crypto.randomUUID()}`).send(
        body.message ?? "Webhook ping.",
        {
          auth: {
            attributes: {},
            authenticator: "webhook",
            principalId: "webhook-canary",
            principalType: "service",
          },
          idempotencyKey: body.idempotencyKey,
        },
      );
      return Response.json({
        deliveryId: delivery.deliveryId,
        ok: true,
        sessionId: delivery.sessionId,
      });
    }),
  ],
});
