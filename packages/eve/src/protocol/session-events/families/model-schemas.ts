import { z } from "#compiled/zod/index.js";

import { conforming, envelopeOf, errorInfo, id, known } from "../common.js";
import type {
  ModelOutcome,
  ModelOwner,
  ModelRequestedData,
  ModelRetriedData,
  ModelSettledData,
  ModelStartedData,
} from "./model.js";

const attempt = z.number().int().nonnegative();

const owner = conforming<ModelOwner>()(
  z.union([z.object({ turnId: id }), z.object({ changeId: id })]),
);

export const modelSchemas = {
  "model.requested": envelopeOf(
    "model.requested",
    conforming<ModelRequestedData>()(z.object({ owner, runId: id })),
  ),
  "model.retried": envelopeOf(
    "model.retried",
    conforming<ModelRetriedData>()(z.object({ attempt, error: errorInfo, runId: id })),
  ),
  "model.settled": envelopeOf(
    "model.settled",
    conforming<ModelSettledData>()(
      z.object({
        error: errorInfo.optional(),
        finishReason: z.string().optional(),
        generationId: z.string().optional(),
        outcome: known<ModelOutcome>(),
        providerMetadata: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
        responseModelId: z.string().optional(),
        runId: id,
      }),
    ),
  ),
  "model.started": envelopeOf(
    "model.started",
    conforming<ModelStartedData>()(z.object({ attempt, modelId: z.string(), runId: id })),
  ),
};
