import { z } from "#compiled/zod/index.js";

import { conforming, envelopeOf, id, jsonValue } from "../common.js";
import type { DataEmittedData } from "./data.js";

const dataPayloadSchema = conforming<DataEmittedData>()(
  z.object({
    id: id.optional(),
    kind: z.string().min(1),
    value: jsonValue,
  }),
);

export const dataSchemas = {
  "data.emitted": envelopeOf("data.emitted", dataPayloadSchema),
};
