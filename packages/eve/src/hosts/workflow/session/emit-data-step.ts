import { publishSessionEvents, type SessionStepInput } from "#execution/publish-session-events.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import { commitDataFact } from "#harness/session-machine/data.js";
import type { DataEmittedData } from "#protocol/session-events/families/data.js";

export async function emitDataStep(input: SessionStepInput & { readonly data: DataEmittedData }) {
  "use step";
  return await withSessionStateDelta(input, (state) =>
    publishSessionEvents(state, [commitDataFact(input.data)]),
  );
}
