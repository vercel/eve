import type { SessionView as SessionTables } from "#protocol/session-projection/tables.js";

const ANSWER_FIRST_KINDS: ReadonlySet<string> = new Set(["budget"]);

export interface ParkDecisionInput {
  readonly hasQueuedTurnInput: boolean;
  readonly hasRunnableContinuation: boolean;
  readonly hasSignIns: boolean;
  readonly ownOpenRequestIds: ReadonlySet<string>;
  readonly tables: SessionTables;
}

export type ParkOutcome = "continue" | "hold_request" | "stop";

export function resumesOnPerson(
  ownOpenRequestIds: ReadonlySet<string>,
  hasSignIns: boolean,
): boolean {
  return ownOpenRequestIds.size > 0 || hasSignIns;
}

export function holdsMessages(
  tables: SessionTables,
  ownOpenRequestIds: ReadonlySet<string>,
): boolean {
  for (const interactionId of ownOpenRequestIds) {
    if (ANSWER_FIRST_KINDS.has(tables.interactions[interactionId]?.request.kind ?? "")) {
      return true;
    }
  }
  return false;
}

export function decidePark(input: ParkDecisionInput): ParkOutcome {
  if (input.hasQueuedTurnInput && !holdsMessages(input.tables, input.ownOpenRequestIds)) {
    return "continue";
  }
  if (input.hasRunnableContinuation) return "continue";
  if (resumesOnPerson(input.ownOpenRequestIds, input.hasSignIns)) return "hold_request";
  return "stop";
}
