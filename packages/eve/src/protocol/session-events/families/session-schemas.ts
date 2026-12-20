import { z } from "#compiled/zod/index.js";

import { cause, conforming, envelopeOf, errorInfo, id, known } from "../common.js";
import type { SessionEndedData, SessionOutcome, SessionStartedData } from "./session.js";

export const traceContext = z.object({
  spanId: z.string(),
  traceFlags: z.number().int(),
  traceId: z.string(),
});

const sessionStartedData = conforming<SessionStartedData>()(
  z.object({
    parent: z.object({ callId: id, sessionId: id }).optional(),
    predecessor: z.object({ sessionId: id }).optional(),
    runtime: z
      .object({
        agentId: z.string(),
        agentName: z.string().optional(),
        build: z
          .object({
            deployedAt: z.string().optional(),
            gitBranch: z.string().optional(),
            gitSha: z.string().optional(),
          })
          .optional(),
        eveVersion: z.string(),
      })
      .optional(),
    trace: traceContext.optional(),
  }),
);

const sessionEndedData = conforming<SessionEndedData>()(
  z.object({
    cause: cause.optional(),
    error: errorInfo.optional(),
    outcome: known<SessionOutcome>(),
  }),
);

export const sessionSchemas = {
  "session.ended": envelopeOf("session.ended", sessionEndedData),
  "session.started": envelopeOf("session.started", sessionStartedData),
};
