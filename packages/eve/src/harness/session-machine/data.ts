import type { SessionPublication } from "#harness/types.js";
import { encodeLineBytes, type CommitLine, type Scope } from "#protocol/session-events/envelope.js";
import { validateCustomDataPayload } from "#protocol/session-events/custom-data.js";
import type { DataEmitted, DataEmittedData } from "#protocol/session-events/families/data.js";
import { commitOf } from "./commit.js";

export function commitDataFact(data: DataEmittedData, scope?: Scope): SessionPublication {
  const normalizedScope = scope !== undefined && Object.keys(scope).length > 0 ? scope : undefined;
  return commitOf([
    {
      type: "data.emitted",
      ...(normalizedScope !== undefined && { scope: normalizedScope }),
      data,
    },
  ]);
}

export function buildOutOfBandDataLineBytes(
  input: DataEmittedData,
  at: string = new Date().toISOString(),
): Uint8Array {
  const data = validateCustomDataPayload(
    input.kind,
    input.value,
    input.id === undefined ? undefined : { id: input.id },
  );
  const line: CommitLine<DataEmitted> = {
    at,
    facts: [{ type: "data.emitted", data }],
    outOfBand: true,
  };
  return encodeLineBytes(line);
}
