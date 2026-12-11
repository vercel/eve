import { readDurableSession, type DurableSessionState } from "#execution/durable-session-store.js";
import {
  enterSessionStep,
  followInterruptedAttempt,
  readOrphanedLines,
  type Entered,
} from "#execution/publish-session-events.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type {
  SessionStateDelta,
  SessionStateTransition,
  SessionStateValues,
  WithSessionStateDelta,
} from "#execution/session/state-delta.js";
import {
  packSerializedContext,
  packSessionState,
  unpackSerializedContext,
  unpackSessionState,
} from "#execution/session/compact-state-leaves.js";
import { isPlainObject, markDeeplyFrozen, type PlainObject } from "#shared/value-delta.js";
import {
  applyValueDelta,
  diffValue,
  snapshotMutableParts,
  type ValueDelta,
} from "#execution/session/value-delta.js";

const SESSION_VALUE_KEYS = ["serializedContext", "sessionState", "history"] as const;

type StepValues = Partial<SessionStateValues> & {
  readonly sessionWritable?: WritableStream<Uint8Array>;
};

function storedByReference(): boolean {
  return process.env.WORKFLOW_VM !== "quickjs";
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (!Array.isArray(value) && !isPlainObject(value)) return value;
  if (!markDeeplyFrozen(value)) return value;
  if (!Object.isFrozen(value)) Object.freeze(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      deepFreeze(value[index]);
    }
  } else {
    for (const key in value) {
      if (Object.hasOwn(value, key)) deepFreeze((value as PlainObject)[key]);
    }
  }
  return value;
}

function nextVersion(given: unknown, delta: ValueDelta): unknown {
  return deepFreeze(applyValueDelta(given, delta));
}

export async function withSessionStateDelta<
  I extends Partial<SessionStateValues>,
  R extends Partial<SessionStateValues>,
>(input: I, work: (step: Entered<I>) => Promise<R>): Promise<WithSessionStateDelta<R>>;
export async function withSessionStateDelta(
  input: StepValues,
  work: (step: Entered<StepValues>) => Promise<Partial<SessionStateValues>>,
): Promise<SessionStateTransition> {
  const rawBase = Object.fromEntries(
    SESSION_VALUE_KEYS.map((key) => [key, snapshotMutableParts(input[key])]),
  );
  const unpackedContext =
    input.serializedContext === undefined
      ? undefined
      : unpackSerializedContext(input.serializedContext);
  const unpackedState =
    input.sessionState === undefined ? undefined : unpackSessionState(input.sessionState);
  const unpackedInput: StepValues =
    unpackedContext === input.serializedContext && unpackedState === input.sessionState
      ? input
      : {
          ...input,
          ...(unpackedContext !== undefined && { serializedContext: unpackedContext }),
          ...(unpackedState !== undefined && { sessionState: unpackedState }),
        };
  const base = {
    serializedContext:
      unpackedContext === input.serializedContext ? rawBase.serializedContext : unpackedContext,
    sessionState: unpackedState === input.sessionState ? rawBase.sessionState : unpackedState,
    history: rawBase.history,
  };
  const step = enterSessionStep(unpackedInput);
  const { sessionWritable } = step;
  if (sessionWritable !== undefined && base.sessionState !== undefined) {
    const checkpoint = base.sessionState as DurableSessionState;
    const session = readDurableSession(checkpoint);
    await readOrphanedLines({
      rerun: step.rerun,
      sessionId: checkpoint.sessionId,
      position: storedProjection(session.state).view.position,
      sessionWritable,
    });
  }
  const { serializedContext, sessionState, history, ...result } = await work(step);
  const candidateState = sessionState ?? base.sessionState;
  const next = {
    serializedContext,
    sessionState:
      candidateState === undefined || sessionWritable === undefined
        ? sessionState
        : followInterruptedAttempt(sessionWritable, candidateState as DurableSessionState),
    history,
  };
  const stateDelta: { -readonly [K in keyof SessionStateDelta]: SessionStateDelta[K] } = {};
  const byReference = storedByReference();
  for (const key of SESSION_VALUE_KEYS) {
    const delta = next[key] === undefined ? undefined : diffValue(base[key], next[key]);
    if (delta === undefined) continue;
    if (!byReference) {
      stateDelta[key] = delta;
      continue;
    }
    const packedNext =
      key === "serializedContext"
        ? packSerializedContext(next.serializedContext!)
        : key === "sessionState"
          ? packSessionState(next.sessionState!)
          : next.history;
    const packedDelta =
      packedNext === next[key] && rawBase[key] === base[key]
        ? delta
        : diffValue(rawBase[key], packedNext);
    if (packedDelta === undefined) continue;
    stateDelta[key] = { kind: "value", value: nextVersion(input[key], packedDelta) };
  }
  return { ...result, stateDelta };
}
