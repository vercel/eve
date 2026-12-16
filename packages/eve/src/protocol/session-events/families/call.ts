import { z } from "#compiled/zod/index.js";

import {
  cause,
  conforming,
  envelopeOf,
  errorInfo,
  id,
  jsonValue,
  known,
  valueReference,
} from "../common.js";
import type {
  CallInputData,
  CallOutcome,
  CallOwner,
  CallProgressData,
  CallRequestedData,
  CallSettledData,
  CallStartedData,
  CapabilityKind,
  ClearedBy,
} from "./call-types.js";

export type * from "./call-types.js";

const owner = conforming<CallOwner>()(
  z.union([z.object({ runId: id }), z.object({ callId: id }), z.object({ turnId: id })]),
);

export const clearedBySchema = conforming<ClearedBy>()(
  z.union([z.object({ policy: z.string() }), z.object({ interactionId: id })]),
);

export const callSchemas = {
  "call.requested": envelopeOf(
    "call.requested",
    conforming<CallRequestedData>()(
      z.object({
        callId: id,
        capability: z.object({
          kind: known<CapabilityKind>(),
          name: z.string(),
          remote: z.literal(true).optional(),
          label: z.string().optional(),
          hidden: z.literal(true).optional(),
        }),
        input: jsonValue.optional(),
        inputError: errorInfo.optional(),
        inputRef: valueReference.optional(),
        owner,
      }),
    ),
  ),
  "call.settled": envelopeOf(
    "call.settled",
    conforming<CallSettledData>()(
      z.object({
        callId: id,
        cause: cause.optional(),
        error: errorInfo.optional(),
        outcome: known<CallOutcome>(),
        output: jsonValue.optional(),
        outputOf: z.object({ callId: id }).optional(),
        outputRef: valueReference.optional(),
        reason: z.string().optional(),
        label: z.string().optional(),
      }),
    ),
  ),
  "call.started": envelopeOf(
    "call.started",
    conforming<CallStartedData>()(
      z.object({ callId: id, clearedBy: clearedBySchema.optional(), taskId: id.optional() }),
    ),
  ),
};

export const callProgressSchemas = {
  "call.input": envelopeOf(
    "call.input",
    conforming<CallInputData>()(
      z.object({
        callId: id,
        delta: z.string(),
        kind: known<CapabilityKind>().optional(),
        name: z.string().optional(),
      }),
    ),
  ),
  "call.progress": envelopeOf(
    "call.progress",
    conforming<CallProgressData>()(
      z.object({ callId: id, output: jsonValue, label: z.string().optional() }),
    ),
  ),
};
