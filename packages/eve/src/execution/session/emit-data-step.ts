import { publishSessionEvents, type SessionStepInput } from "#execution/publish-session-events.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import { buildDataPublication } from "#harness/session-machine/data.js";
import type { JsonValue } from "#protocol/session-events/envelope.js";

export interface EmitDataStepPayload {
  readonly dataKind: string;
  readonly value: JsonValue;
  readonly id?: string;
}

export async function emitDataStep(
  input: SessionStepInput & { readonly data: EmitDataStepPayload },
) {
  "use step";
  const publication = buildDataPublication({
    kind: input.data.dataKind,
    value: input.data.value,
    options: input.data.id === undefined ? undefined : { id: input.data.id },
  });
  return await withSessionStateDelta(input, (state) => publishSessionEvents(state, [publication]));
}
