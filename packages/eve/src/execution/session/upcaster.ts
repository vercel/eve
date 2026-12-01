import {
  EARLIER_REMOTE_CALLER_CONTEXT_KEY_NAME,
  SESSION_CALLBACK_CONTEXT_KEY_NAME,
} from "#context/key-names.js";
import { DURABLE_SESSION_VERSION } from "#execution/durable-session-read.js";
import { CheckpointRefusal, refuse } from "#execution/session/checkpoint-refusal.js";
import { normalizeHistory } from "#execution/session/imported-conversation.js";
import {
  SESSION_CHECKPOINT_VERSION,
  type SessionCheckpoint,
} from "#execution/session/checkpoint.js";
import type { TaskRunAddress } from "#execution/tasks/table.js";
import { REACTIONS_STATE_KEY } from "#definitions/continuation.js";
import { SESSION_PROJECTION_STATE_KEY } from "#harness/session-machine/view.js";
import { initialSessionProjection, type SessionProjection } from "#protocol/session-projection.js";
import { isObject } from "#shared/guards.js";
import type { JsonValue } from "#shared/json.js";
import {
  DELIVERY_IDEMPOTENCY_WINDOW,
  MAX_DELIVERY_IDEMPOTENCY_KEY_LENGTH,
} from "#channel/delivery-idempotency.js";

type Data = Record<string, unknown>;

export interface PreV27Checkpoint<C = SessionCheckpoint> {
  readonly checkpoint: C;
  readonly turnCount: number;
  readonly retiredRuns?: readonly TaskRunAddress[];
}

export type PreV27CheckpointImport =
  | { readonly kind: "pre-v27"; readonly imported: PreV27Checkpoint<Data> }
  | { readonly kind: "busy"; readonly detail: string }
  | { readonly kind: "incompatible"; readonly detail: string };

export const MIN_SESSION_CHECKPOINT_VERSION = 18;

export type SessionCheckpointMigration =
  | { readonly kind: "current"; readonly checkpoint: SessionCheckpoint }
  | { readonly kind: "pre-v27"; readonly imported: PreV27Checkpoint }
  | { readonly kind: "busy"; readonly detail: string }
  | { readonly kind: "incompatible"; readonly detail: string };

const LEGACY_REMOTE_CALLER_KEY = "eve.legacyRemoteAgentCaller";
const OFFERED_CATALOG_TOOLS_KEY = "eve.offeredCatalogTools";
const HISTORY_STATE_KEY = "eve.historyState";
const CATALOG_SLOT = "eve.catalog";
const INCOMPATIBLE_RANGES = `10-17 import, ${String(MIN_SESSION_CHECKPOINT_VERSION)}-${String(SESSION_CHECKPOINT_VERSION)} upgrade`;

const CHECKPOINT_UPCASTS: Readonly<Record<number, (checkpoint: Data) => Data>> = {
  18: (checkpoint) => withDefinitionRecords(withoutStoredPrompt(checkpoint)),
};

export function isPreV27CheckpointVersion(version: unknown): version is number {
  return (
    typeof version === "number" && Number.isSafeInteger(version) && version >= 10 && version <= 17
  );
}

export function importPreV27Checkpoint(checkpoint: Data): PreV27CheckpointImport {
  try {
    return { kind: "pre-v27", imported: importCheckpoint(checkpoint) };
  } catch (error) {
    if (!(error instanceof CheckpointRefusal) && !(error instanceof SessionBusy)) throw error;
    return {
      kind: error instanceof SessionBusy ? "busy" : "incompatible",
      detail: `checkpoint version ${String(checkpoint.version)}: ${error.message}`,
    };
  }
}

export function preV27Projection(tailIndex: number, turnCount: number): SessionProjection {
  const projection = initialSessionProjection();
  return {
    ...projection,
    view: {
      ...projection.view,
      position: tailIndex + 1,
      session: {
        status: tailIndex < 0 ? "new" : "open",
        turnCount,
        ...(turnCount > 0 && { latestTurnId: `turn_${String(turnCount - 1)}` }),
      },
    },
  };
}

export function withProjection(
  checkpoint: SessionCheckpoint,
  projection: SessionProjection,
): SessionCheckpoint {
  const { sessionState } = checkpoint;
  const { session } = sessionState.snapshot;
  return {
    ...checkpoint,
    sessionState: {
      ...sessionState,
      snapshot: {
        ...sessionState.snapshot,
        session: {
          ...session,
          state: { ...session.state, [SESSION_PROJECTION_STATE_KEY]: projection },
        },
      },
    },
  };
}

export function migrateSessionCheckpoint(checkpoint: unknown): SessionCheckpointMigration {
  if (!isObject(checkpoint)) return { kind: "incompatible", detail: "checkpoint is not an object" };
  const { version } = checkpoint;
  try {
    if (isPreV27CheckpointVersion(version)) return importPreV27Version(checkpoint, version);
    if (!isUpgradableVersion(version)) return outsideRanges(version);
    const current = upcastCheckpoint(checkpoint, version);
    if (!isCurrentCheckpoint(current)) return incomplete(version);
    return { kind: "current", checkpoint: current };
  } catch (error) {
    if (!(error instanceof CheckpointRefusal)) throw error;
    return {
      kind: "incompatible",
      detail: `checkpoint version ${String(version)}: ${error.message}`,
    };
  }
}

function isUpgradableVersion(version: unknown): version is number {
  return (
    typeof version === "number" &&
    Number.isSafeInteger(version) &&
    version >= MIN_SESSION_CHECKPOINT_VERSION &&
    version <= SESSION_CHECKPOINT_VERSION
  );
}

function outsideRanges(version: unknown): SessionCheckpointMigration {
  return {
    kind: "incompatible",
    detail: `checkpoint version ${JSON.stringify(version)} is outside the supported ranges: ${INCOMPATIBLE_RANGES}`,
  };
}

function importPreV27Version(checkpoint: Data, version: number): SessionCheckpointMigration {
  const result = importPreV27Checkpoint({ ...checkpoint, version });
  if (result.kind !== "pre-v27") return result;
  const { imported } = result;
  const upgraded = withDefinitionRecords(imported.checkpoint);
  if (!isCurrentCheckpoint(upgraded)) return incomplete(version);
  return { kind: "pre-v27", imported: { ...imported, checkpoint: upgraded } };
}

function upcastCheckpoint(checkpoint: Data, from: number): Data {
  let current = checkpoint;
  for (let version = from; version < SESSION_CHECKPOINT_VERSION; version++) {
    const upcast = CHECKPOINT_UPCASTS[version];
    if (upcast === undefined) refuse(`no upgrade from checkpoint version ${String(version)}`);
    current = { ...upcast(current), version: version + 1 };
  }
  return current;
}

function incomplete(version: number): SessionCheckpointMigration {
  return { kind: "incompatible", detail: `checkpoint version ${String(version)} is incomplete` };
}

function importCheckpoint(checkpoint: Data): PreV27Checkpoint<Data> {
  const sessionState = recordOf(checkpoint, "sessionState");
  const session = recordOf(recordOf(sessionState, "snapshot"), "session");
  if (typeof sessionState.sessionId !== "string") refuse("session id is missing");
  const state = session.state === undefined ? {} : recordOf(session, "state");
  const turnCount = readTurnCount(sessionState, state);
  const retiredRuns = retireIdleTasks(state["eve.taskTable"]);
  const history = Array.isArray(checkpoint.history) ? checkpoint.history : session.history;
  if (!Array.isArray(history)) refuse("session history is missing");
  const context = recordOf(checkpoint, "serializedContext");
  const earlierCaller = isObject(context[SESSION_CALLBACK_CONTEXT_KEY_NAME])
    ? context[LEGACY_REMOTE_CALLER_KEY] === undefined
      ? 2
      : 1
    : undefined;
  return {
    checkpoint: {
      admittedDeliveryKeys: Array.isArray(checkpoint.admittedDeliveryKeys)
        ? checkpoint.admittedDeliveryKeys
        : [],
      ...(earlierCaller === undefined
        ? checkpoint.capabilities !== undefined && { capabilities: checkpoint.capabilities }
        : { capabilities: { requestInput: false } }),
      history: importHistory(history),
      ...(checkpoint.retention !== undefined && { retention: checkpoint.retention }),
      serializedContext:
        earlierCaller === undefined
          ? context
          : {
              ...context,
              "eve.capabilities": { requestInput: false },
              [EARLIER_REMOTE_CALLER_CONTEXT_KEY_NAME]: earlierCaller,
            },
      sessionState: {
        continuationToken: sessionState.continuationToken,
        hasProxyInputRequests: false,
        sessionId: sessionState.sessionId,
        snapshot: {
          session: {
            agent: isObject(session.agent) ? session.agent : { system: "" },
            continuationToken: session.continuationToken,
            sessionId: session.sessionId,
            ...pick(session, ["outputSchema", "rootSessionId", "sandboxState"]),
            state: Object.fromEntries(
              Object.entries(state).filter(([key]) => !key.startsWith("eve.")),
            ),
          },
        },
        version: DURABLE_SESSION_VERSION,
      },
      sessionTimeoutMs: checkpoint.sessionTimeoutMs,
      version: SESSION_CHECKPOINT_VERSION,
    },
    turnCount,
    ...(retiredRuns.length > 0 && { retiredRuns }),
  };
}

function readTurnCount(sessionState: Data, state: Data): number {
  const projection = state[SESSION_PROJECTION_STATE_KEY];
  if (isObject(projection)) {
    if (projection.activeTurnId !== undefined) refuse("a turn is still open");
    return readCount(projection.nextSequence);
  }
  const emission = state["eve.harness.emission"] ?? sessionState.emissionState;
  if (!isObject(emission)) refuse("the session's turn position is missing");
  if (emission.turnId !== "") refuse("a turn is still open");
  return readCount(emission.sequence);
}

function readCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    refuse("the session's turn position is malformed");
  }
  return value;
}

function retireIdleTasks(table: unknown): TaskRunAddress[] {
  if (table === undefined) return [];
  if (!isObject(table) || !Array.isArray(table.tasks)) refuse("task table is malformed");
  const tasks: readonly unknown[] = table.tasks;
  if (
    tasks.some((task) => isObject(task) && Array.isArray(task.results) && task.results.length > 0)
  )
    throw new SessionBusy("session holds task results the model hasn't read");
  return tasks.flatMap((task): TaskRunAddress[] => {
    if (isObject(task) && task.run === undefined && !isWorking(task)) return [];
    const run = isObject(task) ? task.run : undefined;
    if (
      !isObject(task) ||
      isWorking(task) ||
      task.resumable !== true ||
      task.cancelled === true ||
      !isObject(run) ||
      run.started !== true ||
      typeof run.hookToken !== "string" ||
      typeof run.runId !== "string"
    ) {
      throw new SessionBusy("session holds a running task");
    }
    return [{ hookToken: run.hookToken, runId: run.runId }];
  });
}

function isWorking(task: Data): boolean {
  return (
    (Array.isArray(task.held) && task.held.length > 0) ||
    (Array.isArray(task.calls) && task.calls.length > 0)
  );
}

class SessionBusy extends Error {}

function importHistory(history: unknown[]) {
  try {
    return normalizeHistory(history as Parameters<typeof normalizeHistory>[0]);
  } catch (error) {
    refuse(`session history is malformed: ${error instanceof Error ? error.message : "unknown"}`);
  }
}

function withDefinitionRecords(checkpoint: Data): Data {
  const context = checkpoint.serializedContext;
  if (!isObject(context)) return checkpoint;
  const {
    [OFFERED_CATALOG_TOOLS_KEY]: offered,
    [REACTIONS_STATE_KEY]: reactions,
    ...rest
  } = context;
  const { appended, ...state } = isObject(reactions) ? reactions : {};
  if (offered === undefined && appended === undefined) return checkpoint;
  const slots = isObject(state.slots) ? state.slots : {};
  const latest = isObject(state.latest) ? state.latest : {};
  const catalog = offeredCatalogTools(offered);
  const held = heldInstructions(appended, slots, checkpoint.history);
  const history = isObject(rest[HISTORY_STATE_KEY]) ? rest[HISTORY_STATE_KEY] : {};
  return {
    ...checkpoint,
    serializedContext: {
      ...rest,
      [REACTIONS_STATE_KEY]: {
        ...state,
        latest,
        slots: {
          ...(catalog !== undefined && {
            [CATALOG_SLOT]: {
              digest: "",
              since: typeof latest["*"] === "number" ? latest["*"] : 0,
              value: catalog,
            },
          }),
          ...slots,
        },
      },
      ...(held.length > 0 && {
        [HISTORY_STATE_KEY]: {
          ...history,
          announcements: { ...Object.fromEntries(held), ...(history.announcements as object) },
        },
      }),
    },
  };
}

function heldInstructions(appended: unknown, slots: Data, history: unknown): [string, string][] {
  const said = new Set(
    (Array.isArray(history) ? history : []).flatMap((message) =>
      isObject(message) && message.kind === "context.instruction" ? [message.content] : [],
    ),
  );
  return Object.entries(isObject(appended) ? appended : {}).flatMap(([id, digest]) => {
    const slot = slots[id];
    const value = isObject(slot) && isObject(slot.value) ? slot.value : {};
    return typeof digest === "string" && value.role === "user" && said.has(value.content)
      ? [[id, digest] as [string, string]]
      : [];
  });
}

function offeredCatalogTools(offered: unknown): Record<string, JsonValue> | undefined {
  if (!isObject(offered)) return undefined;
  const tools = {
    connections: offered.connections === true,
    searchableSkills: offered.searchableSkills === true,
    skills: offered.skills === true,
    tools: offered.tools === true,
  };
  return Object.values(tools).includes(true) ? tools : undefined;
}

function withoutStoredPrompt(checkpoint: Data): Data {
  const state = checkpoint.sessionState;
  if (!isObject(state) || !isObject(state.snapshot) || !isObject(state.snapshot.session)) {
    return checkpoint;
  }
  const { agent: _agent, ...session } = state.snapshot.session;
  return { ...checkpoint, sessionState: { ...state, snapshot: { ...state.snapshot, session } } };
}

function isCurrentCheckpoint(value: unknown): value is SessionCheckpoint {
  return (
    isObject(value) &&
    value.version === SESSION_CHECKPOINT_VERSION &&
    Array.isArray(value.admittedDeliveryKeys) &&
    value.admittedDeliveryKeys.length <= DELIVERY_IDEMPOTENCY_WINDOW &&
    value.admittedDeliveryKeys.every(
      (key) =>
        typeof key === "string" &&
        key.length > 0 &&
        key.length <= MAX_DELIVERY_IDEMPOTENCY_KEY_LENGTH,
    ) &&
    Array.isArray(value.history) &&
    isObject(value.serializedContext) &&
    isObject(value.sessionState)
  );
}

function pick(record: Data, keys: readonly string[]): Data {
  return Object.fromEntries(
    keys.flatMap((key) => (record[key] === undefined ? [] : [[key, record[key]]])),
  );
}

function recordOf(value: Data, key: string): Data {
  const field = value[key];
  if (!isObject(field)) refuse(`${key} is not an object`);
  return field;
}
