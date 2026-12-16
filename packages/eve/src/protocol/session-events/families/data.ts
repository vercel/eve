import { z } from "#compiled/zod/index.js";

import { conforming, envelopeOf, id, jsonValue } from "../common.js";
import type { Envelope, JsonValue } from "../envelope.js";

/** Options for emitting app-defined custom data onto a session stream. */
export interface EmitDataOptions {
  /**
   * Stable identifier within the same scope and `kind`. Emitting again with the same `id`
   * reconciles (replaces) the earlier durable item in projection and message parts.
   */
  readonly id?: string;
  /**
   * Override whether this event is scoped to the whole session (`"session"`) or the active turn
   * (`"turn"`). Defaults to `"session"` for session/delivery hooks and server session handles,
   * and `"turn"` for tools and in-turn hooks.
   */
  readonly scope?: "session" | "turn";
}

/** The payload of `data.emitted`: app-defined structured data. */
export interface DataEmittedData {
  readonly kind: string;
  readonly id?: string;
  readonly value: JsonValue;
}

/** Durable fact recording app-defined data on the session stream. */
export type DataEmitted = Envelope<"data.emitted", DataEmittedData>;

/** Any fact in the `data` family. */
export type DataFact = DataEmitted;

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
