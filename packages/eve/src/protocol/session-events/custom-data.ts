import { SessionLineTooLargeError, type JsonValue } from "./envelope.js";
import type { DataEmittedData, EmitDataOptions } from "./families/data.js";

const MAX_DATA_VALUE_BYTES = 1024 * 1024;
const encoder = new TextEncoder();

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
