import { contextStorage, loadContext } from "#context/container.js";
import { ContextKey } from "#context/key.js";
import { parseJsonValue, type JsonValue } from "#shared/json.js";
import { SERIALIZED_INSTRUMENTATION_STATE_KEYS } from "#shared/serialized-observability-state.js";

export { preserveSerializedInstrumentationState } from "#shared/serialized-observability-state.js";

interface StateRecord {
  abandoned?: true;
  attemptId?: string;
  sessionId?: string;
  turnId?: string;
  value?: JsonValue;
}

export interface InstrumentationStateOwner {
  readonly attemptId?: string;
  readonly sessionId?: string;
  readonly turnId?: string;
}

export interface InstrumentationStateSlot {
  get(): JsonValue | undefined;
  set(value: JsonValue | undefined): void;
}

type StateMap = Readonly<Record<string, StateRecord>>;

function cloneAndFreezeJson(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return Object.freeze(value.map(cloneAndFreezeJson));
  if (typeof value !== "object" || value === null) return value;
  const copy: Record<string, JsonValue> = {};
  for (const [k, v] of Object.entries(value)) copy[k] = cloneAndFreezeJson(v);
  return Object.freeze(copy);
}

function deserializeState(data: unknown): StateMap {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return {};
  const state: Record<string, StateRecord> = {};
  for (const [k, v] of Object.entries(data)) {
    if (typeof v !== "object" || v === null || Array.isArray(v)) continue;
    const r = v as Record<string, unknown>;
    const parsed: StateRecord = {};
    if (r["abandoned"] === true) parsed.abandoned = true;
    if (typeof r["attemptId"] === "string") parsed.attemptId = r["attemptId"];
    if (typeof r["sessionId"] === "string") parsed.sessionId = r["sessionId"];
    if (typeof r["turnId"] === "string") parsed.turnId = r["turnId"];
    if (r["value"] !== undefined) parsed.value = cloneAndFreezeJson(r["value"] as JsonValue);
    state[k] = parsed;
  }
  return state;
}

const InstrumentationStateKey = new ContextKey<StateMap>(
  SERIALIZED_INSTRUMENTATION_STATE_KEYS.providerState,
  { codec: { deserialize: deserializeState, serialize: (s) => s } },
);

const stateKey = (provider: string, idempotencyKey: string) => `${provider}\0${idempotencyKey}`;

const writeState = (update: (s: StateMap) => StateMap) => {
  if (contextStorage.getStore() !== undefined)
    loadContext().set(InstrumentationStateKey, (s) => update(s ?? {}));
};

const withOwner = (record: StateRecord, owner: InstrumentationStateOwner): StateRecord => ({
  ...record,
  ...(owner.attemptId !== undefined && { attemptId: owner.attemptId }),
  ...(owner.sessionId !== undefined && { sessionId: owner.sessionId }),
  ...(owner.turnId !== undefined && { turnId: owner.turnId }),
});

export function instrumentationStateSlot(
  provider: string,
  idempotencyKey: string,
  owner: InstrumentationStateOwner = {},
): InstrumentationStateSlot & { revoke(): void } {
  const key = stateKey(provider, idempotencyKey);
  let active = true;
  return {
    get() {
      if (!active) return undefined;
      const v = contextStorage.getStore()?.get(InstrumentationStateKey)?.[key]?.value;
      return v === undefined ? undefined : cloneAndFreezeJson(v);
    },
    revoke() {
      active = false;
    },
    set(value) {
      if (!active) return;
      const staged = value === undefined ? undefined : cloneAndFreezeJson(parseJsonValue(value));
      writeState((state) => {
        if (staged === undefined) {
          const next = { ...state };
          delete next[key];
          return next;
        }
        return {
          ...state,
          [key]: withOwner(
            { value: staged, ...(state[key]?.abandoned === true && { abandoned: true }) },
            owner,
          ),
        };
      });
    },
  };
}

export function abandonInstrumentationState(
  provider: string,
  idempotencyKey: string,
  owner: InstrumentationStateOwner = {},
): void {
  const key = stateKey(provider, idempotencyKey);
  writeState((state) => {
    const cur = state[key];
    return {
      ...state,
      [key]: withOwner(
        { abandoned: true, ...(cur?.value !== undefined && { value: cur.value }) },
        {
          attemptId: owner.attemptId ?? cur?.attemptId,
          sessionId: owner.sessionId ?? cur?.sessionId,
          turnId: owner.turnId ?? cur?.turnId,
        },
      ),
    };
  });
}

export const isInstrumentationStateAbandoned = (
  provider: string,
  idempotencyKey: string,
): boolean =>
  contextStorage.getStore()?.get(InstrumentationStateKey)?.[stateKey(provider, idempotencyKey)]
    ?.abandoned === true;

function releaseMatching(matches: (key: string, record: StateRecord) => boolean): void {
  const current = contextStorage.getStore()?.get(InstrumentationStateKey);
  if (current === undefined || !Object.entries(current).some(([k, r]) => matches(k, r))) return;
  writeState((state) => {
    const next = { ...state };
    for (const [k, r] of Object.entries(state)) if (matches(k, r)) delete next[k];
    return next;
  });
}

export const releaseAllInstrumentationState = (idempotencyKey: string): void =>
  releaseMatching((k) => k.endsWith(`\0${idempotencyKey}`));

export const releaseAllInstrumentationAttemptState = (attemptId: string): void =>
  releaseMatching((_k, r) => r.attemptId === attemptId);

export const releaseAllInstrumentationTurnState = (sessionId: string, turnId?: string): void =>
  releaseMatching(
    (_k, r) => r.sessionId === sessionId && (turnId === undefined || r.turnId === turnId),
  );
