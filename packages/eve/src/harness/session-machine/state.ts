import type { ModelMessage } from "ai";
import type { RememberedApproval, RememberRequest } from "#approval/evaluation.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import type { SkillLoadProvenance } from "#shared/step-catalog.js";
import type { AuthorizationChallenge } from "#harness/authorization.js";
import type { HarnessStepInput, SessionStateMap } from "#harness/types.js";
import type { ToolContinuation } from "#kernel/continuation.js";
import type { GenericWorkPhase, WorkPhaseKind } from "#kernel/work-phase.js";
import { SESSION_STATE_KEYS, sessionStateSlot } from "#kernel/session-state.js";
import type { InteractionRequest } from "#protocol/session-events/families/interaction.js";
import type { RuntimeWorkflowTaskRequest } from "#shared/runtime-action-types.js";
import type { JsonObject } from "#shared/json.js";

type ToolResponsePart = Extract<ModelMessage, { role: "tool" }>["content"][number];
export type WorkToolResultPart = Extract<ToolResponsePart, { type: "tool-result" }>;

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

export interface ApprovalHold {
  readonly interactionId: string;
  readonly remember?: RememberRequest;
  readonly callerOnly?: true;
  readonly responseAuth?: true;
  readonly request: InteractionRequest;
}

export type WorkPhase = GenericWorkPhase<
  ApprovalHold,
  AuthorizationChallenge,
  SessionAuthContext,
  RuntimeWorkflowTaskRequest,
  WorkToolResultPart["output"],
  SkillLoadProvenance
>;

export type PhaseOf<K extends WorkPhaseKind> = Extract<WorkPhase, { readonly kind: K }>;

export interface Work {
  readonly call: {
    readonly toolName: string;
    readonly input: JsonObject;
    readonly version?: string;
  };
  readonly phase: WorkPhase;
}

export interface Batch {
  readonly key: StepCoordinates;
  readonly owner?: string;
  readonly assistant: readonly ModelMessage[];
  readonly excludedTools?: readonly string[];
  readonly endsTurn?: true;
  readonly requester?: SessionAuthContext | null;
  readonly work: Readonly<Record<string, Work>>;
}

export interface HarnessNextState {
  readonly continuations: Readonly<Record<string, number>>;
  readonly tags: Readonly<Record<string, string>>;
  readonly steps: number;
  readonly lastReason?: "call";
}

export interface TurnState {
  readonly queued?: HarnessStepInput;
  readonly batches: readonly Batch[];
  readonly detached?: readonly ToolContinuation[];
  readonly endingStepTurnId?: string;
  readonly remembered: Readonly<Record<string, RememberedApproval>>;
  readonly next?: HarnessNextState;
}

export const EMPTY_TURN_STATE: TurnState = { batches: [], remembered: {} };

const TURN_STATE = sessionStateSlot<TurnState>(SESSION_STATE_KEYS.turnState);

export function readTurnState(state: SessionStateMap | undefined): TurnState {
  const raw = TURN_STATE.read(state);
  if (raw === undefined) return EMPTY_TURN_STATE;
  if (
    typeof raw !== "object" ||
    raw === null ||
    !Array.isArray(raw.batches) ||
    "suspended" in raw
  ) {
    throw new Error(
      `Session state "${TURN_STATE.key}" holds a pre-v20 turn shape without batches; migrate the checkpoint before reading it.`,
    );
  }
  return raw;
}

export function writeTurnState<T extends { readonly state?: SessionStateMap }>(
  session: T,
  turn: TurnState,
): T {
  const persisted: TurnState = {
    batches: turn.batches,
    remembered: turn.remembered,
    ...(turn.detached?.length && { detached: turn.detached }),
    ...(turn.endingStepTurnId !== undefined && { endingStepTurnId: turn.endingStepTurnId }),
    ...(turn.queued !== undefined && { queued: turn.queued }),
    ...(turn.next !== undefined && { next: turn.next }),
  };
  const empty =
    persisted.batches.length === 0 &&
    !persisted.detached?.length &&
    persisted.endingStepTurnId === undefined &&
    persisted.queued === undefined &&
    persisted.next === undefined &&
    Object.keys(persisted.remembered).length === 0;
  return { ...session, state: TURN_STATE.write(session.state, empty ? undefined : persisted) };
}
