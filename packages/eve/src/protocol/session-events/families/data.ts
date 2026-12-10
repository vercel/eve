import { z } from "#compiled/zod/index.js";

import { conforming, envelopeOf, id, jsonValue } from "../common.js";
import { SessionLineTooLargeError, type Envelope, type JsonValue } from "../envelope.js";

const MAX_DATA_VALUE_BYTES = 1024 * 1024;
const encoder = new TextEncoder();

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

export function validateCustomDataPayload(
  kind: string,
  value: JsonValue,
  options?: Pick<EmitDataOptions, "id">,
): DataEmittedData {
  if (typeof kind !== "string" || kind.trim().length === 0) {
    throw new TypeError('emitData: "kind" must be a non-empty string.');
  }
  if (options?.id !== undefined && (typeof options.id !== "string" || options.id.length === 0)) {
    throw new TypeError('emitData: "id" must be a non-empty string when provided.');
  }
  let serializedValue: string | undefined;
  try {
    serializedValue = JSON.stringify(value);
  } catch (error) {
    throw new TypeError(
      `emitData("${kind}"): "value" must be JSON-serializable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (serializedValue === undefined) {
    throw new TypeError(`emitData("${kind}"): "value" must be JSON-serializable (got undefined).`);
  }
  const normalizedValue = JSON.parse(serializedValue) as JsonValue;
  const payload: DataEmittedData =
    options?.id === undefined
      ? { kind, value: normalizedValue }
      : { id: options.id, kind, value: normalizedValue };
  const bytes = encoder.encode(JSON.stringify(payload)).byteLength;
  if (bytes > MAX_DATA_VALUE_BYTES) {
    throw new SessionLineTooLargeError(bytes, MAX_DATA_VALUE_BYTES);
  }
  return payload;
}
