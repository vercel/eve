import type { ToolContinuation } from "#kernel/continuation.js";

export interface WorkClearing<TResponder = unknown> {
  readonly interactionId?: string;
  readonly responder?: TResponder;
}

export type DriverPhasePayload = Omit<ToolContinuation, "callId">;

export type GenericWorkPhase<
  TApproval = unknown,
  TSignIn = unknown,
  TResponder = unknown,
  TTask = unknown,
  TResult = unknown,
  TSkillLoad = unknown,
> =
  | { readonly kind: "pending" }
  | { readonly kind: "awaiting_approval"; readonly approval: TApproval }
  | ({
      readonly kind: "awaiting_sign_in";
      readonly signIns: readonly TSignIn[];
    } & WorkClearing<TResponder>)
  | ({ readonly kind: "ready" } & WorkClearing<TResponder>)
  | { readonly kind: "running_driver"; readonly driver: DriverPhasePayload }
  | { readonly kind: "running_task"; readonly task: TTask }
  | { readonly kind: "settled"; readonly result: TResult; readonly skillLoad?: TSkillLoad };

export type WorkPhaseKind = GenericWorkPhase["kind"];

export interface PhaseHolder {
  readonly phase: GenericWorkPhase;
}

type WorkInPhase<TWork extends PhaseHolder, K extends WorkPhaseKind> = TWork & {
  readonly phase: Extract<TWork["phase"], { readonly kind: K }>;
};

export type WorkPhaseEvent<
  TApproval = unknown,
  TSignIn = unknown,
  TResponder = unknown,
  TTask = unknown,
  TResult = unknown,
  TSkillLoad = unknown,
> =
  | { readonly type: "request_approval"; readonly approval: TApproval }
  | { readonly type: "approve"; readonly clearing: WorkClearing<TResponder> }
  | {
      readonly type: "require_sign_in";
      readonly clearing?: WorkClearing<TResponder>;
      readonly signIns: readonly TSignIn[];
    }
  | { readonly type: "start_driver"; readonly driver: DriverPhasePayload }
  | { readonly type: "end_driver" }
  | { readonly type: "start_task"; readonly task: TTask }
  | {
      readonly type: "settle";
      readonly result: TResult;
      readonly skillLoad?: TSkillLoad;
    };

export function inWorkPhase<TWork extends PhaseHolder, K extends WorkPhaseKind>(
  work: TWork | undefined,
  ...kinds: readonly K[]
): work is WorkInPhase<TWork, K> {
  return work !== undefined && kinds.some((kind) => kind === work.phase.kind);
}

export function isWorkApproved<TWork extends PhaseHolder>(
  work: TWork | undefined,
): work is WorkInPhase<TWork, "ready" | "awaiting_sign_in"> {
  return inWorkPhase(work, "ready", "awaiting_sign_in");
}

export function isWorkSettled<TWork extends PhaseHolder>(
  work: TWork | undefined,
): work is WorkInPhase<TWork, "settled"> {
  return inWorkPhase(work, "settled");
}

export function isLiveWorkPhaseKind(kind: WorkPhaseKind): boolean {
  return (
    kind === "awaiting_approval" ||
    kind === "awaiting_sign_in" ||
    kind === "ready" ||
    kind === "running_driver" ||
    kind === "running_task"
  );
}

export function isWorkBatchComplete(workMap: Readonly<Record<string, PhaseHolder>>): boolean {
  return Object.values(workMap).every(isWorkSettled);
}

export function shouldStopBatchOnFailure(batch: {
  readonly owner?: string;
  readonly work: Readonly<Record<string, PhaseHolder>>;
}): boolean {
  return (
    batch.owner !== undefined ||
    Object.values(batch.work).some((work) =>
      inWorkPhase(work, "ready", "awaiting_sign_in", "running_driver"),
    )
  );
}

export function shouldStopBatchOnCancel(
  batch: {
    readonly turnId: string;
    readonly work: Readonly<Record<string, PhaseHolder>>;
  },
  activeTurnId: string | undefined,
): boolean {
  return (
    (activeTurnId !== undefined && batch.turnId === activeTurnId) ||
    Object.values(batch.work).some((work) =>
      inWorkPhase(work, "running_task", "running_driver", "ready", "awaiting_sign_in"),
    )
  );
}

export function readyPhaseOf<TResponder = unknown>(
  clearing: WorkClearing<TResponder>,
): { readonly kind: "ready" } & WorkClearing<TResponder> {
  return {
    kind: "ready",
    ...(clearing.interactionId !== undefined && { interactionId: clearing.interactionId }),
    ...(clearing.responder !== undefined && { responder: clearing.responder }),
  };
}

export function settledPhaseOf<TResult, TSkillLoad = undefined>(
  result: TResult,
  skillLoad?: TSkillLoad,
): { readonly kind: "settled"; readonly result: TResult; readonly skillLoad?: TSkillLoad } {
  return { kind: "settled", result, ...(skillLoad !== undefined && { skillLoad }) };
}

export function reduceWorkPhase<
  TApproval,
  TSignIn,
  TResponder,
  TTask,
  TResult,
  TSkillLoad = unknown,
>(
  current: GenericWorkPhase<TApproval, TSignIn, TResponder, TTask, TResult, TSkillLoad>,
  event: WorkPhaseEvent<TApproval, TSignIn, TResponder, TTask, TResult, TSkillLoad>,
): GenericWorkPhase<TApproval, TSignIn, TResponder, TTask, TResult, TSkillLoad> {
  if (current.kind === "settled") {
    return current;
  }
  switch (event.type) {
    case "request_approval":
      return { approval: event.approval, kind: "awaiting_approval" };
    case "approve":
      return readyPhaseOf(event.clearing);
    case "require_sign_in": {
      const prior =
        current.kind === "ready" || current.kind === "awaiting_sign_in" ? current : undefined;
      const ready = readyPhaseOf<TResponder>({
        interactionId: event.clearing?.interactionId ?? prior?.interactionId,
        responder: event.clearing?.responder ?? prior?.responder,
      });
      const existing = current.kind === "awaiting_sign_in" ? current.signIns : [];
      const signIns = [...existing, ...event.signIns];
      return signIns.length > 0 ? { ...ready, kind: "awaiting_sign_in", signIns } : ready;
    }
    case "start_driver":
      return { driver: event.driver, kind: "running_driver" };
    case "end_driver":
      return current.kind === "running_driver" ? { kind: "pending" } : current;
    case "start_task":
      return { kind: "running_task", task: event.task };
    case "settle":
      return settledPhaseOf(event.result, event.skillLoad);
  }
}
