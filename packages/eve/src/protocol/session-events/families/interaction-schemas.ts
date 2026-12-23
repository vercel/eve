import { z } from "zod";

import { cause, conforming, envelopeOf, id, jsonValue, known } from "../common.js";
import type {
  InteractionDisplay,
  InteractionKind,
  InteractionOpenedData,
  InteractionOptionStyle,
  InteractionOutcome,
  InteractionRequest,
  InteractionSettledData,
  InteractionSubject,
} from "./interaction.js";

const subject = conforming<InteractionSubject>()(
  z.union([
    z.object({ callId: id }),
    z.object({ turnId: id }),
    z.object({ taskId: id }),
    z.object({ responseId: id }),
  ]),
);

export const interactionRequestSchema = conforming<InteractionRequest>()(
  z.object({
    acceptsTypedAnswers: z.boolean().optional(),
    allowFreeform: z.boolean().optional(),
    data: jsonValue.optional(),
    display: known<InteractionDisplay>().optional(),
    expiresAt: z.string().optional(),
    initialOptionId: z.string().optional(),
    kind: known<InteractionKind>(),
    link: z.object({ label: z.string().optional(), url: z.string() }).optional(),
    options: z
      .array(
        z.object({
          description: z.string().optional(),
          id: z.string(),
          label: z.string(),
          style: known<InteractionOptionStyle>().optional(),
        }),
      )
      .optional(),
    prompt: z.string(),
    signIn: z
      .object({
        callbackUrl: z.string().optional(),
        displayName: z.string().optional(),
        expiresAt: z.string().optional(),
        grant: z.string().optional(),
        instructions: z.string().optional(),
        name: z.string(),
        principal: z
          .object({ id: z.string().optional(), issuer: z.string().optional(), type: z.string() })
          .optional(),
        url: z.string().optional(),
        userCode: z.string().optional(),
        waitsOn: z.string().optional(),
      })
      .optional(),
    title: z.string().optional(),
  }),
);

export const interactionSchemas = {
  "interaction.opened": envelopeOf(
    "interaction.opened",
    conforming<InteractionOpenedData>()(
      z.object({
        audience: z.object({ principalIds: z.array(z.string()) }).optional(),
        interactionId: id,
        origin: z
          .object({
            call: z
              .object({ callId: id, input: jsonValue.optional(), name: z.string() })
              .optional(),
            interactionId: id,
            sessionId: id,
          })
          .optional(),
        request: interactionRequestSchema,
        subject,
      }),
    ),
  ),
  "interaction.settled": envelopeOf(
    "interaction.settled",
    conforming<InteractionSettledData>()(
      z.object({
        cause: cause.optional(),
        interactionId: id,
        outcome: known<InteractionOutcome>(),
        reason: z.string().optional(),
        response: z.record(z.string(), jsonValue).optional(),
      }),
    ),
  ),
};
