import { defineDynamicSchedules } from "eve/schedules";
import { inMemoryScheduleProvider } from "eve/schedules/testing";
import { z } from "zod";

import outbox, { recordScheduleOccurrence } from "../channels/outbox.js";

export default defineDynamicSchedules({
  approval: {
    disable: ({ session }) => (session.schedule === undefined ? "user-approval" : "not-applicable"),
  },
  auth: async ({ principal }) => ({
    attributes: { "fixture.email": "alice@example.test" },
    authenticator: principal.authenticator,
    issuer: principal.issuer,
    principalId: principal.principalId,
    principalType: principal.type,
    subject: principal.subject,
  }),
  description: "Manage canary dynamic schedules.",
  events: {
    "occurrence.dispatched": ({ occurrence, sessionIds }) => {
      if (sessionIds?.[0]) recordScheduleOccurrence(occurrence.name, sessionIds[0]);
    },
  },
  inputSchema: z
    .object({
      destination: z.literal("creator-email"),
      task: z.string().min(1).max(2000),
    })
    .strict(),
  provider: inMemoryScheduleProvider(),
  async run({ auth, occurrence, payload, to }) {
    const recipient = auth.attributes["fixture.email"];
    if (payload.destination !== "creator-email" || typeof recipient !== "string") {
      throw new Error("The creator has no authorized fixture email destination.");
    }
    await to(outbox, { scheduleName: occurrence.name }).send(
      `CANARY-SCHEDULE-FIRE name=${occurrence.name} recipient=${recipient} task=${payload.task}`,
    );
  },
});
