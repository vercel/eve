import { z } from "zod";

import {
  conforming,
  envelopeOf,
  id,
  jsonObject,
  jsonValue,
  known,
  principal,
  userPart,
} from "../common.js";
import type {
  DeliveryAdmittedData,
  DeliveryConsumedData,
  DeliveryOutcome,
  DeliverySettledData,
  DeliverySource,
  ImportedFilePart,
  ImportedMessage,
  ImportedPart,
  ImportedTextPart,
  ImportedToolPart,
} from "./delivery.js";

const deliverySource = conforming<DeliverySource>()(
  z.union([
    z.object({
      channel: z.string(),
      channelName: z.string().optional(),
      scheduleId: z.string().optional(),
      hook: z.string().optional(),
    }),
    z.object({ control: z.string() }),
    z.object({ callback: z.string() }),
  ]),
);

const importedTextPart = conforming<ImportedTextPart>()(
  z.object({ text: z.string(), type: z.literal("text") }),
);

const importedFilePart = conforming<ImportedFilePart>()(
  z.object({
    filename: z.string().optional(),
    mediaType: z.string(),
    size: z.number().optional(),
    type: z.literal("file"),
    unavailable: z.literal(true).optional(),
    url: z.string().optional(),
  }),
);

const importedToolPart = conforming<ImportedToolPart>()(
  z.union([
    z.object({
      error: z.never().optional(),
      input: jsonObject.optional(),
      name: z.string(),
      output: jsonValue,
      type: z.literal("tool"),
    }),
    z.object({
      error: z.string(),
      input: jsonObject.optional(),
      name: z.string(),
      output: z.never().optional(),
      type: z.literal("tool"),
    }),
  ]),
);

const importedPart = conforming<ImportedPart>()(
  z.union([importedTextPart, importedFilePart, importedToolPart]),
);

const importedMessage = conforming<ImportedMessage>()(
  z.object({
    id: z.string().optional(),
    parts: z.array(importedPart).optional(),
    role: z.enum(["user", "assistant"]),
    text: z.string(),
  }),
);

export const deliverySchemas = {
  "delivery.admitted": envelopeOf(
    "delivery.admitted",
    conforming<DeliveryAdmittedData>()(
      z.object({
        deliveryId: id,
        metadata: jsonObject.optional(),
        principal: principal.optional(),
        reply: z.literal(true).optional(),
        source: deliverySource.optional(),
      }),
    ),
  ),
  "delivery.consumed": envelopeOf(
    "delivery.consumed",
    conforming<DeliveryConsumedData>()(
      z.object({
        deliveryId: id,
        history: z.array(importedMessage).optional(),
        parts: z.array(userPart),
        turnId: id,
      }),
    ),
  ),
  "delivery.settled": envelopeOf(
    "delivery.settled",
    conforming<DeliverySettledData>()(
      z.object({
        deliveryId: id,
        outcome: known<DeliveryOutcome>(),
        reason: z.string().optional(),
        turnId: id.optional(),
      }),
    ),
  ),
};
