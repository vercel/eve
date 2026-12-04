import type { ModelMessage } from "ai";
import type { RememberedApproval, RememberRequest } from "#approval/evaluation.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { AuthorizationChallenge } from "#harness/authorization.js";
import type { HarnessStepInput, SessionStateMap } from "#harness/types.js";
import type { ToolContinuation } from "#kernel/continuation.js";
import type { InteractionRequest } from "#protocol/session-events/families/interaction.js";
import type { RuntimeWorkflowTaskRequest } from "#shared/action-types.js";
import type { JsonObject, JsonValue } from "#shared/json.js";

const TURN_STATE_KEY = "eve.harness.turnState";

export interface StepCoordinates {
  readonly sequence: number;
  readonly stepIndex: number;
  readonly turnId: string;
}

export interface ApprovalAsk {
  readonly callerOnly?: true;
  readonly remember?: RememberRequest;
  readonly interactionId: string;
  readonly call: {
    readonly callId: string;
    readonly toolName: string;
    readonly input: JsonObject;
    readonly version?: string;
  };
  readonly request: InteractionRequest;
}

export interface ApprovedCall {
  readonly call: ApprovalAsk["call"];
  readonly interactionId?: string;
  readonly signIns?: readonly AuthorizationChallenge[];
  readonly responder?: SessionAuthContext;
}

export interface SuspendedStep {
  readonly event: StepCoordinates;
  readonly messages: readonly ModelMessage[];
  readonly requests: readonly ApprovalAsk[];
  readonly approved?: readonly ApprovedCall[];
  readonly tasks: readonly RuntimeWorkflowTaskRequest[];
  readonly endsTurn?: true;
  readonly responseAuthRequiredRequestIds?: readonly string[];
  readonly requester?: SessionAuthContext | null;
  readonly program?: { readonly callId: string };
}

export interface TurnState {
  readonly queued?: HarnessStepInput;
  readonly suspended: readonly SuspendedStep[];
  readonly remembered: Readonly<Record<string, RememberedApproval>>;
  readonly continuations?: readonly ToolContinuation[];
  readonly missingFinalOutputRetries?: { readonly count: number; readonly turnId: string };
}

export const EMPTY_TURN_STATE: TurnState = { remembered: {}, suspended: [] };

type LegacyTurnState = TurnState & {
  readonly programs?: readonly ({ readonly callId: string } & JsonObject)[];
};

export function readTurnState(state: SessionStateMap | undefined): TurnState {
  const raw = state?.[TURN_STATE_KEY] as LegacyTurnState | undefined;
  if (raw === undefined) return EMPTY_TURN_STATE;
  if (raw.programs === undefined) return raw;
  const { programs, ...rest } = raw;
  if (programs.length === 0) return rest;
  const migrated: ToolContinuation[] = programs.map((program) => ({
    callId: program.callId,
    kind: "code-mode",
    onSteer: "cancel",
    state: program as JsonValue,
    version: 1,
  }));
  const existing = rest.continuations ?? [];
  const existingIds = new Set(existing.map((c) => c.callId));
  return {
    ...rest,
    continuations: [...existing, ...migrated.filter((c) => !existingIds.has(c.callId))],
  };
}

export function writeTurnState<T extends { readonly state?: SessionStateMap }>(
  session: T,
  turn: TurnState,
): T {
  const state = { ...session.state };
  if (
    turn.suspended.length === 0 &&
    turn.queued === undefined &&
    (turn.continuations?.length ?? 0) === 0 &&
    turn.missingFinalOutputRetries === undefined &&
    Object.keys(turn.remembered).length === 0
  ) {
    delete state[TURN_STATE_KEY];
  } else {
    state[TURN_STATE_KEY] = turn;
  }
  return { ...session, state: Object.keys(state).length === 0 ? undefined : state };
}
