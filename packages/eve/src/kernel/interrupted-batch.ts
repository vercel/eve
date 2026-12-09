import {
  isLiveWorkPhaseKind,
  isWorkApproved,
  type PhaseHolder,
  type WorkPhaseKind,
} from "#kernel/work-phase.js";

export interface InterruptedCallFacts {
  readonly started: boolean;
  readonly hasAttemptOutcome: boolean;
  readonly projectionCallStatus?: "requested" | "running" | "settled";
  readonly interactionSettled?: boolean;
  readonly interactionAccepted?: boolean;
}

export type InterruptedWorkAction = "mark_ready" | "settle_approval" | "settle_approved";

export interface InterruptedWorkUpdate {
  readonly callId: string;
  readonly action: InterruptedWorkAction;
}

export type InterruptedBatchDecision =
  | {
      readonly disposition: "stop";
      readonly reason: "started_call" | "no_live_work";
      readonly updates: readonly InterruptedWorkUpdate[];
    }
  | {
      readonly disposition: "keep";
      readonly reason: "unchanged" | "still_live";
      readonly updates: readonly InterruptedWorkUpdate[];
    };

export function recoverInterruptedBatch(
  workMap: Readonly<Record<string, PhaseHolder>>,
  inspectCall: (callId: string) => InterruptedCallFacts,
): InterruptedBatchDecision {
  const entries = Object.entries(workMap);
  const factsByCallId = new Map<string, InterruptedCallFacts>();
  for (const [callId, work] of entries) {
    const facts = inspectCall(callId);
    factsByCallId.set(callId, facts);
    if (work.phase.kind !== "running_driver" && facts.started) {
      return { disposition: "stop", reason: "started_call", updates: [] };
    }
  }

  const updates: InterruptedWorkUpdate[] = [];
  const nextKinds = new Map<string, WorkPhaseKind>();

  for (const [callId, work] of entries) {
    const facts = factsByCallId.get(callId)!;
    if (work.phase.kind === "awaiting_approval" && facts.interactionSettled === true) {
      if (
        facts.interactionAccepted === true &&
        facts.projectionCallStatus === "requested" &&
        !facts.started &&
        !facts.hasAttemptOutcome
      ) {
        updates.push({ action: "mark_ready", callId });
        nextKinds.set(callId, "ready");
      } else {
        updates.push({ action: "settle_approval", callId });
        nextKinds.set(callId, "settled");
      }
      continue;
    }
    if (
      isWorkApproved(work) &&
      (facts.hasAttemptOutcome || facts.projectionCallStatus === "settled")
    ) {
      updates.push({ action: "settle_approved", callId });
      nextKinds.set(callId, "settled");
      continue;
    }
    nextKinds.set(callId, work.phase.kind);
  }

  if (updates.length === 0) {
    return { disposition: "keep", reason: "unchanged", updates };
  }

  for (const kind of nextKinds.values()) {
    if (isLiveWorkPhaseKind(kind)) {
      return { disposition: "keep", reason: "still_live", updates };
    }
  }
  return { disposition: "stop", reason: "no_live_work", updates };
}
