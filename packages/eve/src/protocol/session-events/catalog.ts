import type { CallOutcome } from "./families/call-types.js";
import type { ContextOutcome } from "./families/context.js";
import type { DeliveryOutcome } from "./families/delivery.js";
import type { InteractionOutcome } from "./families/interaction.js";
import type { ModelOutcome } from "./families/model.js";
import type { ResponseOutcome } from "./families/response.js";
import type { SessionOutcome } from "./families/session.js";
import type { TaskOutcome } from "./families/task.js";
import type { TurnOutcome } from "./families/turn.js";
import type { Fact, Progress } from "./facts.js";

/** The family a fact or progress record belongs to: the `family` part of its `family.verb` type. */
export type Family =
  | "session"
  | "delivery"
  | "turn"
  | "model"
  | "content"
  | "call"
  | "task"
  | "interaction"
  | "response"
  | "child"
  | "context"
  | "data"
  | "usage";

/**
 * A fact's role in its family's lifecycle: it introduces an entity, updates an open one, ends it,
 * introduces and ends it at once (a content part), or records something with no lifecycle.
 */
export type FactRole = "introduces" | "updates" | "terminal" | "complete" | "record";

/** How a fact type fits the session lifecycle: its family, its role, and the field naming its entity. */
export interface FactDescriptor {
  readonly family: Family;
  readonly role: FactRole;
  /** The payload field that names the entity the fact is about. */
  readonly idField: string;
}

/** Every outcome a `session.ended` fact can carry, as a runtime list of {@link SessionOutcome} values. */
export const SESSION_OUTCOMES = [
  "completed",
  "failed",
] as const satisfies readonly SessionOutcome[];
/** Every outcome a `delivery.settled` fact can carry, as a runtime list of {@link DeliveryOutcome} values. */
export const DELIVERY_OUTCOMES = [
  "handled",
  "awaiting-input",
  "applied",
  "ignored",
  "refused",
  "failed",
] as const satisfies readonly DeliveryOutcome[];
/** Every outcome a `turn.settled` fact can carry, as a runtime list of {@link TurnOutcome} values. */
export const TURN_OUTCOMES = [
  "completed",
  "failed",
  "cancelled",
] as const satisfies readonly TurnOutcome[];
/** Every outcome a `model.settled` fact can carry, as a runtime list of {@link ModelOutcome} values. */
export const MODEL_OUTCOMES = [
  "completed",
  "failed",
  "interrupted",
  "abandoned",
] as const satisfies readonly ModelOutcome[];
/** Every outcome a `call.settled` fact can carry, as a runtime list of {@link CallOutcome} values. */
export const CALL_OUTCOMES = [
  "completed",
  "failed",
  "rejected",
  "interrupted",
  "abandoned",
] as const satisfies readonly CallOutcome[];
/** Every outcome a `task.ended` fact can carry, as a runtime list of {@link TaskOutcome} values. */
export const TASK_OUTCOMES = [
  "completed",
  "failed",
  "cancelled",
] as const satisfies readonly TaskOutcome[];
/** Every outcome an `interaction.settled` fact can carry, as a runtime list of {@link InteractionOutcome} values. */
export const INTERACTION_OUTCOMES = [
  "accepted",
  "declined",
  "invalid",
  "failed",
  "withdrawn",
  "interrupted",
  "abandoned",
  "expired",
] as const satisfies readonly InteractionOutcome[];
/** Every outcome a `response.settled` fact can carry, as a runtime list of {@link ResponseOutcome} values. */
export const RESPONSE_OUTCOMES = [
  "applied",
  "refused",
  "failed",
  "withdrawn",
  "abandoned",
  "expired",
] as const satisfies readonly ResponseOutcome[];
/** Every outcome a `context.settled` fact can carry, as a runtime list of {@link ContextOutcome} values. */
export const CONTEXT_OUTCOMES = [
  "completed",
  "failed",
  "cancelled",
  "interrupted",
] as const satisfies readonly ContextOutcome[];

type TerminalType = Extract<Fact["type"], `${string}.${"ended" | "settled"}`>;

/** Each terminal's closed outcome set. A value outside it is a contract violation. */
export const TERMINAL_OUTCOMES: { readonly [TType in TerminalType]: readonly string[] } = {
  "call.settled": CALL_OUTCOMES,
  "context.settled": CONTEXT_OUTCOMES,
  "delivery.settled": DELIVERY_OUTCOMES,
  "interaction.settled": INTERACTION_OUTCOMES,
  "model.settled": MODEL_OUTCOMES,
  "response.settled": RESPONSE_OUTCOMES,
  "session.ended": SESSION_OUTCOMES,
  "task.ended": TASK_OUTCOMES,
  "turn.settled": TURN_OUTCOMES,
};

const desc = (family: Family, idField: string, role: FactRole): FactDescriptor => ({
  family,
  idField,
  role,
});
const I: FactRole = "introduces";
const U: FactRole = "updates";
const T: FactRole = "terminal";
const R: FactRole = "record";

/** Every fact type the session stream records, mapped to its {@link FactDescriptor}. */
export const FACT_CATALOG: { readonly [TType in Fact["type"]]: FactDescriptor } = {
  "call.requested": /*#__PURE__*/ desc("call", "callId", I),
  "call.settled": /*#__PURE__*/ desc("call", "callId", T),
  "call.started": /*#__PURE__*/ desc("call", "callId", U),
  "child.opened": /*#__PURE__*/ desc("child", "sessionId", I),
  "child.sent": /*#__PURE__*/ desc("child", "sessionId", R),
  "content.completed": /*#__PURE__*/ desc("content", "partId", "complete"),
  "context.settled": /*#__PURE__*/ desc("context", "changeId", T),
  "context.started": /*#__PURE__*/ desc("context", "changeId", I),
  "data.emitted": /*#__PURE__*/ desc("data", "", R),
  "delivery.admitted": /*#__PURE__*/ desc("delivery", "deliveryId", I),
  "delivery.consumed": /*#__PURE__*/ desc("delivery", "deliveryId", U),
  "delivery.settled": /*#__PURE__*/ desc("delivery", "deliveryId", T),
  "interaction.opened": /*#__PURE__*/ desc("interaction", "interactionId", I),
  "interaction.settled": /*#__PURE__*/ desc("interaction", "interactionId", T),
  "model.requested": /*#__PURE__*/ desc("model", "runId", I),
  "model.retried": /*#__PURE__*/ desc("model", "runId", U),
  "model.settled": /*#__PURE__*/ desc("model", "runId", T),
  "model.started": /*#__PURE__*/ desc("model", "runId", U),
  "response.admitted": /*#__PURE__*/ desc("response", "responseId", U),
  "response.settled": /*#__PURE__*/ desc("response", "responseId", T),
  "response.submitted": /*#__PURE__*/ desc("response", "responseId", I),
  "session.ended": /*#__PURE__*/ desc("session", "", T),
  "session.started": /*#__PURE__*/ desc("session", "", I),
  "task.ended": /*#__PURE__*/ desc("task", "taskId", T),
  "task.started": /*#__PURE__*/ desc("task", "taskId", I),
  "turn.paused": /*#__PURE__*/ desc("turn", "turnId", U),
  "turn.settled": /*#__PURE__*/ desc("turn", "turnId", T),
  "turn.started": /*#__PURE__*/ desc("turn", "turnId", I),
  "usage.recorded": /*#__PURE__*/ desc("usage", "", R),
};

/** How a progress record type maps to its family and the field naming the entity it previews. */
export interface ProgressDescriptor {
  readonly family: Family;
  readonly idField: string;
}

export const PROGRESS_CATALOG: { readonly [TType in Progress["type"]]: ProgressDescriptor } = {
  "call.input": { family: "call", idField: "callId" },
  "call.progress": { family: "call", idField: "callId" },
  "content.delta": { family: "content", idField: "partId" },
};

/** The `type` of any fact the session stream records, such as `turn.started`. */
export type FactType = Fact["type"];
/** The `type` of any progress record, such as `content.delta`. */
export type ProgressType = Progress["type"];

export function isFactType(type: unknown): type is FactType {
  return typeof type === "string" && Object.hasOwn(FACT_CATALOG, type);
}

export function isProgressType(type: unknown): type is ProgressType {
  return typeof type === "string" && Object.hasOwn(PROGRESS_CATALOG, type);
}

export function isTerminalType(type: unknown): type is TerminalType {
  return isFactType(type) && FACT_CATALOG[type].role === "terminal";
}

export function isKnownOutcome(type: TerminalType, outcome: unknown): boolean {
  return typeof outcome === "string" && TERMINAL_OUTCOMES[type].includes(outcome);
}

export function contentPhase(phase: unknown): "narration" | "reply" {
  return phase === "reply" ? "reply" : "narration";
}
