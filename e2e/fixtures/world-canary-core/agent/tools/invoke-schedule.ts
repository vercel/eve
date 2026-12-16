import { schedules } from "eve/schedules";
import { defineTool } from "eve/tools";
import { z } from "zod";

import { getScheduleDelivery, getScheduleOccurrence } from "../channels/outbox.js";
import personal from "../schedules/requests.js";

export default defineTool({
  description: "Invoke a canary dynamic schedule and inspect its outbox delivery.",
  async execute({ name, operation }) {
    const client = await schedules(personal);
    const records = (await client.list({ limit: 100 })).data;
    const match = records.find((record) => record.name === name || record.displayName === name);
    if (match === undefined) throw new Error(`Schedule "${name}" not found.`);
    if (operation === "delivery") {
      return { content: getScheduleDelivery(match.name) ?? null };
    }
    await client.invoke(match.name);
    const sessionId = getScheduleOccurrence(match.name);
    if (!sessionId) throw new Error("Schedule invocation did not report dispatch.");
    return { accepted: true, managementName: match.name, sessionId };
  },
  inputSchema: z.strictObject({
    name: z.string().min(1),
    operation: z.enum(["delivery", "invoke"]),
  }),
});
