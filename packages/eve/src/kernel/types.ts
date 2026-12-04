export type KernelMode = "normal" | "clear_only" | "compact_only";

export type KernelPhase =
  | "enter"
  | "awaiting_clear"
  | "awaiting_compact"
  | "awaiting_runtime"
  | "awaiting_intake"
  | "awaiting_settle"
  | "awaiting_turn_input"
  | "awaiting_open_turn"
  | "awaiting_hook_check"
  | "awaiting_decisions"
  | "awaiting_program_stop"
  | "awaiting_program"
  | "awaiting_client_context"
  | "awaiting_model"
  | "done";

export interface KernelSnapshot {
  readonly activeTurnId: string | undefined;
  readonly awaitsProviderToolResult: boolean;
  readonly blocked: boolean;
  readonly endingStepCommitted: boolean;
  readonly hasQueuedClientContext: boolean;
  readonly hasQueuedTurnInput: boolean;
  readonly queuedMessagePresent: boolean;
  readonly runnableProgramId: string | undefined;
  readonly workingTaskIds: readonly string[];
}

export interface KernelState {
  readonly mode: KernelMode;
  readonly phase: KernelPhase;
  readonly runtimeEndsTurn: boolean;
  readonly runtimeWaited: boolean;
  readonly consumedMessage: boolean;
  readonly opensTurn: boolean;
  readonly hasDeliveries: boolean;
  readonly hasTurnMessages: boolean;
  readonly approvedCount: number;
  readonly settledApprovals: boolean;
  readonly snapshot: KernelSnapshot;
}

export type KernelEvent =
  | { readonly type: "step_entered" }
  | { readonly type: "context_cleared" }
  | { readonly type: "history_compacted" }
  | {
      readonly type: "runtime_settled";
      readonly ended: boolean;
      readonly endsTurn: boolean;
      readonly waited: boolean;
      readonly snapshot: KernelSnapshot;
    }
  | {
      readonly type: "human_input_admitted";
      readonly stopped: boolean;
      readonly consumedMessage: boolean;
      readonly opensTurn: boolean;
      readonly snapshot: KernelSnapshot;
    }
  | {
      readonly type: "human_input_settled";
      readonly approvedCount: number;
      readonly settledApprovals: boolean;
      readonly snapshot: KernelSnapshot;
    }
  | {
      readonly type: "turn_input_prepared";
      readonly hasTurnMessages: boolean;
      readonly hasDeliveries: boolean;
      readonly snapshot: KernelSnapshot;
    }
  | {
      readonly type: "turn_opened";
      readonly failed: boolean;
      readonly snapshot: KernelSnapshot;
    }
  | {
      readonly type: "hook_checked";
      readonly failed: boolean;
      readonly snapshot: KernelSnapshot;
    }
  | {
      readonly type: "human_decisions_applied";
      readonly stopped: boolean;
      readonly snapshot: KernelSnapshot;
    }
  | {
      readonly type: "program_stopped";
      readonly snapshot: KernelSnapshot;
    }
  | { readonly type: "program_completed" }
  | { readonly type: "client_context_taken" }
  | { readonly type: "model_completed" };

export type KernelEffect =
  | { readonly kind: "clear_context" }
  | { readonly kind: "compact_history" }
  | { readonly kind: "settle_runtime_work" }
  | { readonly kind: "admit_human_input"; readonly takeQueued: boolean }
  | { readonly kind: "settle_human_input" }
  | { readonly kind: "prepare_turn_input"; readonly queueTurnInputFirst: boolean }
  | { readonly kind: "open_turn" }
  | { readonly kind: "join_deliveries" }
  | { readonly kind: "check_hook_failure" }
  | { readonly kind: "apply_human_decisions" }
  | { readonly kind: "run_program"; readonly programId: string }
  | { readonly kind: "stop_program"; readonly programId: string }
  | { readonly kind: "take_queued_client_context" }
  | { readonly kind: "call_model" }
  | { readonly kind: "settle_turn" }
  | {
      readonly kind: "park";
      readonly queueCompactInput: boolean;
      readonly queueTurnInputFirst?: boolean;
    }
  | { readonly kind: "yield_queued" }
  | { readonly kind: "hold"; readonly taskIds: readonly string[] }
  | { readonly kind: "done" };

export type TerminalEffect = Extract<
  KernelEffect,
  { readonly kind: "park" | "yield_queued" | "hold" | "settle_turn" | "done" }
>;

export type WorkEffect = Exclude<KernelEffect, TerminalEffect>;

export interface AdvanceResult {
  readonly state: KernelState;
  readonly effect: KernelEffect;
}
