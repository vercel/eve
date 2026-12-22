import { z } from "zod";

import { conforming, envelopeOf, id } from "../common.js";
import type { SandboxStoppedData, SandboxUsage } from "./sandbox.js";

const nonNegativeNumber = z.number().finite().nonnegative();
const nonNegativeInt = z.number().int().nonnegative();

const sandboxUsageSchema = conforming<SandboxUsage>()(
  z.object({
    activeCpuMs: nonNegativeNumber.optional(),
    durationMs: nonNegativeNumber.optional(),
    memoryMb: nonNegativeNumber.optional(),
    networkEgressBytes: nonNegativeInt.optional(),
    networkIngressBytes: nonNegativeInt.optional(),
    providerSessionId: id.optional(),
    region: z.string().min(1).optional(),
    vcpus: nonNegativeNumber.optional(),
  }),
);

const sandboxStoppedDataSchema = conforming<SandboxStoppedData>()(
  z.object({
    provider: z.string().min(1),
    reason: z.string().min(1),
    usage: sandboxUsageSchema,
  }),
);

export const sandboxSchemas = {
  "sandbox.stopped": envelopeOf("sandbox.stopped", sandboxStoppedDataSchema),
};
