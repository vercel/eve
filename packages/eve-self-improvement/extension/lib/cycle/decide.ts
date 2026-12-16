import type { Evidence, Experiment, ReportStatus } from "../types.js";

export type CycleAction = "analyze" | "code" | "wait" | "done";

export type NextActionContext =
  | { readonly kind: "resume" }
  | { readonly kind: "step" }
  | { readonly kind: "review"; readonly decision: "fix" | "accept" | "wait" };

export type ReportOutcome =
  | { readonly kind: "experiment" }
  | {
      readonly kind: "no-selection";
      readonly evidence: Pick<Evidence, "complete" | "observationsComplete">;
      readonly findingsCount: number;
    }
  | {
      readonly kind:
        | "already-running"
        | "recovery-blocked"
        | "setup-blocked"
        | "revert-blocked"
        | "interrupted";
    };

export function nextAction(
  experiment: Pick<Experiment, "status" | "candidate">,
  context: NextActionContext = { kind: "step" },
): CycleAction {
  if (context.kind === "review") {
    if (experiment.status === "coding") return "code";
    if (context.decision === "wait" || experiment.status === "blocked") return "done";
    return "wait";
  }
  if (experiment.status === "analyzing") return "analyze";
  if (experiment.status === "coding") return "code";
  if (context.kind === "resume" && !experiment.candidate) return "code";
  return "wait";
}

export function reportStatusFor(
  experiment: Pick<Experiment, "status"> | null | undefined,
  outcome: ReportOutcome = { kind: "experiment" },
): ReportStatus {
  switch (outcome.kind) {
    case "experiment":
      return experiment?.status ?? "no-change";
    case "no-selection":
      return !outcome.evidence.complete ||
        (!outcome.evidence.observationsComplete && outcome.findingsCount === 0)
        ? "insufficient-evidence"
        : "no-findings";
    default:
      return outcome.kind;
  }
}
