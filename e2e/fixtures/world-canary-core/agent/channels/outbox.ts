import { defineChannel, POST } from "eve/channels";

const deliveries = new Map<string, string>();
const occurrences = new Map<string, string>();

export function recordScheduleOccurrence(name: string, sessionId: string): void {
  occurrences.set(name, sessionId);
}

export function getScheduleOccurrence(name: string): string | undefined {
  return occurrences.get(name);
}

export function getScheduleDelivery(name: string): string | undefined {
  return deliveries.get(name);
}

export default defineChannel<
  { scheduleName: string },
  { scheduleName: string },
  { scheduleName: string }
>({
  context: (state) => ({ scheduleName: state.scheduleName }),
  events: {
    "content.completed": ({ data }, { channel }) => {
      if (data.phase !== "reply" || typeof data.value !== "string") return;
      deliveries.set(channel.scheduleName, data.value);
    },
  },
  async receive(input, { from }) {
    return await from(input.target.scheduleName).send(input.message, {
      auth: input.auth,
      state: { scheduleName: input.target.scheduleName },
    });
  },
  routes: [
    POST("/outbox/status", async (req) => {
      const body = (await req.json().catch(() => ({}))) as { name?: string };
      const name = body.name ?? "";
      return Response.json({
        delivery: deliveries.get(name) ?? null,
        sessionId: occurrences.get(name) ?? null,
      });
    }),
  ],
  state: { scheduleName: "" },
});
