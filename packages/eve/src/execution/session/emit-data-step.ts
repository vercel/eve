import { readDurableSession } from "#execution/durable-session-read.js";
import { publishSessionEvents, type SessionStepInput } from "#execution/publish-session-events.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import { buildDataPublication } from "#harness/session-machine/data.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { JsonValue } from "#protocol/session-events/envelope.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";

export interface EmitDataStepPayload {
  readonly dataKind: string;
  readonly value: JsonValue;
  readonly id?: string;
  readonly scope?: "session" | "turn";
  readonly transient?: boolean;
}

export async function emitDataStep(
  input: SessionStepInput & { readonly data: EmitDataStepPayload },
) {
  "use step";
  return await withSessionStateDelta(input, (state) => {
    const turnId =
      input.data.scope === "turn"
        ? activeTurnIdOf(storedProjection(readDurableSession(state.sessionState).state))
        : undefined;
    const publication = buildDataPublication({
      kind: input.data.dataKind,
      value: input.data.value,
      options: {
        ...(input.data.id !== undefined && { id: input.data.id }),
        ...(input.data.scope !== undefined && { scope: input.data.scope }),
        ...(input.data.transient !== undefined && { transient: input.data.transient }),
      },
      ...(turnId !== undefined && { scope: { turnId } }),
    });
    return publishSessionEvents(state, [publication]);
  });
}
