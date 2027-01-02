import { FACT_CATALOG, isFactType, isProgressType } from "#protocol/session-events/catalog.js";
import { isObject } from "#protocol/session-events/json.js";
import {
  type Family,
  isOpen,
  parentOf,
  type Ref,
  refOf,
  tableOf,
  turnOf,
} from "#protocol/session-projection/tree.js";
import type { StoredLine, Usage } from "#protocol/session-events/envelope.js";
import type { Fact, Progress } from "#protocol/session-events/facts.js";
import type {
  CallPreview,
  DataRow,
  PartPreview,
  SessionPreviews,
  SessionView,
  UsageTotals,
} from "./tables.js";

export type Retention = "complete" | "operational";

export interface FoldOptions {
  readonly retention?: Retention;
  readonly keep?: (table: TableName, id: string) => boolean;
}

export type TableName =
  | "deliveries"
  | "turns"
  | "runs"
  | "parts"
  | "calls"
  | "tasks"
  | "interactions"
  | "responses"
  | "children"
  | "changes";

const ZERO: Usage = { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 0, outputTokens: 0 };

function dictionary<T>(source?: Readonly<Record<string, T>>): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, source);
}

const TABLE_NAMES: readonly TableName[] = [
  "calls",
  "changes",
  "children",
  "deliveries",
  "interactions",
  "parts",
  "responses",
  "runs",
  "tasks",
  "turns",
];

function emptyTables(source?: SessionView): MutableTables {
  const out = {} as Record<TableName, Record<string, unknown>>;
  for (const name of TABLE_NAMES) {
    out[name] = dictionary(source?.[name] as Readonly<Record<string, unknown>> | undefined);
  }
  return out as MutableTables;
}

export function emptySessionView(): SessionView {
  return {
    ...emptyTables(),
    data: [],
    position: 0,
    session: { status: "new", turnCount: 0 },
    usage: { byKind: dictionary(), total: ZERO },
  };
}

export function emptyPreviews(): SessionPreviews {
  return { calls: dictionary(), parts: dictionary() };
}

type Writable<T> = { -readonly [K in keyof T]: T[K] };
type MutableTables = {
  -readonly [K in TableName]: Writable<SessionView[K]>;
};
type MutableView = Writable<SessionView> & MutableTables;
type MutablePreviews = { -readonly [K in keyof SessionPreviews]: Writable<SessionPreviews[K]> };

export function foldLine(
  view: SessionView,
  line: StoredLine,
  position: number,
  options: FoldOptions & { readonly previews?: SessionPreviews } = {},
): void {
  const state = view as MutableView;
  if (position < state.position) return;
  if (options.retention === "operational") prune(state, options.keep);
  state.position = position + 1;
  const previews = options.previews as MutablePreviews | undefined;
  if ("progress" in line) {
    if (previews !== undefined) foldProgress(state, previews, line.progress);
    return;
  }
  if (!Array.isArray(line.facts)) return;
  for (const fact of line.facts) foldFact(state, previews, fact, { at: line.at, position });
}

export function foldLines(
  view: SessionView,
  lines: Iterable<StoredLine>,
  startPosition: number,
  options: FoldOptions & { readonly previews?: SessionPreviews } = {},
): void {
  let position = startPosition;
  for (const line of lines) {
    foldLine(view, line, position, options);
    position += 1;
  }
}

/** One event as a reader received it back: the record, and where its line put it. */
export interface ReceivedEvent {
  readonly type: string;
  readonly data?: unknown;
  readonly scope?: unknown;
  readonly meta: {
    readonly position: { readonly line: number; readonly index: number };
    readonly at: string;
    readonly endOfLine?: boolean;
  };
}

export function copyView(view: SessionView): SessionView {
  return {
    ...view,
    ...emptyTables(view),
    data: [...(view.data ?? [])],
  };
}

export function foldReceivedEvent(
  view: SessionView,
  event: { readonly type: string; readonly meta?: Partial<ReceivedEvent["meta"]> },
  previews?: SessionPreviews,
): void {
  const state = view as MutableView;
  const line = event.meta?.position?.line ?? state.position;
  const trailing =
    isProgressType(event.type) &&
    line === state.position - 1 &&
    (event.meta?.position?.index ?? 0) > 0;
  if (line < state.position && !trailing) return;
  const into = previews as MutablePreviews | undefined;
  if (isFactType(event.type))
    foldFact(state, into, event, { at: event.meta?.at ?? "", position: line });
  else if (into !== undefined && isProgressType(event.type)) foldProgress(state, into, event);
  if (event.meta?.endOfLine !== false) state.position = line + 1;
}

interface At {
  readonly at: string;
  readonly position: number;
}

function foldFact(
  view: MutableView,
  previews: MutablePreviews | undefined,
  raw: unknown,
  at: At,
): void {
  if (raw === null || typeof raw !== "object") return;
  const fact = raw as Fact;
  if (!isFactType(fact.type) || fact.data === null || typeof fact.data !== "object") return;
  if (view.session.status === "ended") return;
  if (
    (fact.type === "model.requested" ||
      fact.type === "call.requested" ||
      fact.type === "child.opened") &&
    !isObject(fact.data.owner)
  )
    return;
  const introduced = { introducedAt: at.position, startedAt: at.at };

  if (foldLifecycle(view, fact, introduced, at)) {
    foldSpecifics(view, previews, fact, at);
    return;
  }

  switch (fact.type) {
    case "session.started": {
      if (view.session.status !== "new") return;
      const { parent, runtime } = fact.data;
      view.session = { ...view.session, parent, runtime, startedAt: at.at, status: "open" };
      return;
    }
    case "session.ended": {
      const { cause, error, outcome } = fact.data;
      if (typeof outcome !== "string") return;
      view.session = {
        ...view.session,
        cause,
        closedAt: at.position,
        endedAt: at.at,
        error,
        outcome,
        status: "ended",
      };
      return;
    }
    case "child.sent": {
      const { callId, childDeliveryId: deliveryId, sessionId } = fact.data;
      const child = view.children[sessionId];
      if (child === undefined || child.deliveries?.some((sent) => sent.deliveryId === deliveryId))
        return;
      view.children[sessionId] = {
        ...child,
        deliveries: [...(child.deliveries ?? []), { callId, deliveryId }],
      };
      return;
    }
    case "data.emitted": {
      const { id, kind, value } = fact.data;
      if (typeof kind !== "string" || kind.length === 0) return;
      const scope = fact.scope;
      const existingData = view.data ?? [];
      const index =
        id === undefined
          ? -1
          : existingData.findIndex(
              (row) => row.kind === kind && row.id === id && row.turnId === scope?.turnId,
            );
      const prev = index === -1 ? undefined : existingData[index];
      const row = {
        introducedAt: prev?.introducedAt ?? introduced.introducedAt,
        startedAt: prev?.startedAt ?? introduced.startedAt,
        ...(id !== undefined && { id }),
        kind,
        ...(scope?.turnId !== undefined && { turnId: scope.turnId }),
        ...(scope?.taskId !== undefined && { taskId: scope.taskId }),
        ...(scope?.runId !== undefined && { runId: scope.runId }),
        ...(scope?.changeId !== undefined && { changeId: scope.changeId }),
        updatedAt: at.position,
        updatedAtTime: at.at,
        value,
      };
      const next = [...existingData];
      if (index === -1) next.push(row);
      else next[index] = row;
      view.data = next;
      return;
    }
    case "usage.recorded": {
      const { byModel, kind, owner, usage } = fact.data;
      if (usage === null || typeof usage !== "object") return;
      const runModelId =
        byModel === undefined && isObject(owner) && "runId" in owner
          ? view.runs[owner.runId]?.modelId
          : undefined;
      view.usage = addToTotals(view.usage, kind, usage, byModel, runModelId);
      if (!isObject(owner)) return;
      if ("runId" in owner) {
        const run = view.runs[owner.runId];
        if (run !== undefined) view.runs[run.runId] = { ...run, usage: addUsage(run.usage, usage) };
      } else if ("callId" in owner) {
        const call = view.calls[owner.callId];
        if (call !== undefined) {
          view.calls[call.callId] = { ...call, usage: addUsage(call.usage, usage) };
        }
      }
      return;
    }
  }
}

type LifecycleRule = {
  readonly table: TableName;
  readonly status?: string;
  readonly from?: string;
  readonly rename?: Readonly<Record<string, string>>;
  readonly omit?: readonly string[];
};

const LIFECYCLE: Partial<Record<Fact["type"], LifecycleRule>> = /*#__PURE__*/ (() => {
  const lr = (
    table: TableName,
    status?: string,
    extra?: Omit<LifecycleRule, "status" | "table">,
  ): LifecycleRule => ({ ...(status !== undefined && { status }), table, ...extra });
  return {
    "call.requested": lr("calls", "requested"),
    "call.settled": lr("calls", "settled"),
    "call.started": lr("calls", "running", { from: "requested" }),
    "child.opened": lr("children"),
    "content.completed": lr("parts"),
    "context.settled": lr("changes", "settled"),
    "context.started": lr("changes", "running"),
    "delivery.admitted": lr("deliveries", "admitted"),
    "delivery.consumed": lr("deliveries", "consumed", { from: "admitted", omit: ["history"] }),
    "delivery.settled": lr("deliveries", "settled"),
    "interaction.opened": lr("interactions", "open"),
    "interaction.settled": lr("interactions", "settled"),
    "model.requested": lr("runs", "requested"),
    "model.settled": lr("runs", "settled"),
    "model.started": lr("runs", "running"),
    "response.admitted": lr("responses", "admitted", { from: "submitted" }),
    "response.settled": lr("responses", "settled"),
    "response.submitted": lr("responses", "submitted"),
    "task.ended": lr("tasks", "ended"),
    "task.started": lr("tasks", "running"),
    "turn.settled": lr("turns", "settled", { rename: { cause: "endedBy" } }),
    "turn.started": lr("turns", "running", { omit: ["trace"] }),
  };
})();

const FOLD_FIELDS = /*#__PURE__*/ new Set([
  "introducedAt",
  "startedAt",
  "closedAt",
  "endedAt",
  "consumedAt",
  "step",
  "runs",
  "status",
]);

function foldLifecycle(
  view: MutableView,
  fact: Fact,
  introduced: { readonly introducedAt: number; readonly startedAt: string },
  at: At,
): boolean {
  const rule = LIFECYCLE[fact.type];
  if (rule === undefined) return false;
  const { idField, role } = FACT_CATALOG[fact.type];
  const rawData = fact.data as Record<string, unknown>;
  const omit = rule.omit;
  const rename = rule.rename;
  const data = Object.create(null) as Record<string, unknown>;
  for (const key in rawData) {
    if (!Object.hasOwn(rawData, key)) continue;
    if (FOLD_FIELDS.has(key) || (omit !== undefined && omit.includes(key))) continue;
    data[rename?.[key] ?? key] = rawData[key];
  }
  const id = data[idField];
  if (typeof id !== "string") return false;
  const rows = view[rule.table] as Record<
    string,
    { readonly status?: unknown; closedAt?: number; endedAt?: string }
  >;
  const row = rows[id];
  const closed = (entry: { readonly status?: unknown }) =>
    entry.status === "settled" || entry.status === "ended";
  if (rule.status !== undefined) data.status = rule.status;
  switch (role) {
    case "introduces":
    case "complete":
      if (row !== undefined) return false;
      rows[id] = { ...introduced, ...data } as (typeof rows)[string];
      return true;
    case "updates":
      if (row === undefined || (rule.from !== undefined ? row.status !== rule.from : closed(row)))
        return false;
      rows[id] = { ...row, ...data };
      return true;
    case "terminal":
      if (row === undefined || closed(row) || typeof data.outcome !== "string") return false;
      rows[id] = { ...row, ...data, closedAt: at.position, endedAt: at.at };
      return true;
    default:
      return false;
  }
}

function foldSpecifics(
  view: MutableView,
  previews: MutablePreviews | undefined,
  fact: Fact,
  at: At,
): void {
  switch (fact.type) {
    case "delivery.consumed": {
      const row = view.deliveries[fact.data.deliveryId]!;
      view.deliveries[row.deliveryId] = { ...row, consumedAt: at.position };
      return;
    }
    case "turn.started":
      view.session = {
        ...view.session,
        latestTurnId: fact.data.turnId,
        turnCount: view.session.turnCount + 1,
      };
      delete view.selection;
      return;
    case "model.requested": {
      const { owner, runId } = fact.data;
      const turn = "turnId" in owner ? view.turns[owner.turnId] : undefined;
      if (turn === undefined) return;
      const step = turn.runs ?? 0;
      view.turns[turn.turnId] = { ...turn, runs: step + 1 };
      view.runs[runId] = { ...view.runs[runId]!, step };
      return;
    }
    case "model.settled": {
      const { outcome, runId } = fact.data;
      if (previews !== undefined) dropRunPreviews(view, previews, runId);
      if (outcome !== "abandoned") return;
      const owner = view.runs[runId]?.owner;
      const turn = owner !== undefined && "turnId" in owner ? view.turns[owner.turnId] : undefined;
      if (turn === undefined || turn.status === "settled") return;
      if (turn.reply?.some((id) => view.parts[id]?.runId === runId)) {
        const { reply: _dropped, ...rest } = turn;
        view.turns[turn.turnId] = rest;
      }
      return;
    }
    case "call.requested":
    case "call.settled":
      if (previews !== undefined) delete previews.calls[fact.data.callId];
      return;
    case "content.completed": {
      const { partId, phase, runId } = fact.data;
      if (previews !== undefined) delete previews.parts[partId];
      const runOwner = runId === undefined ? undefined : view.runs[runId]?.owner;
      const turnId =
        runId === undefined
          ? fact.scope?.turnId
          : runOwner !== undefined && "turnId" in runOwner
            ? runOwner.turnId
            : undefined;
      if (runId === undefined && turnId !== undefined)
        view.parts[partId] = { ...view.parts[partId]!, turnId };
      const turn = turnId === undefined ? undefined : view.turns[turnId];
      if (phase === "reply" && turn !== undefined && turn.status !== "settled") {
        const sameStep = (turn.reply ?? []).filter((id) => {
          const part = view.parts[id];
          return part !== undefined && part.runId === runId;
        });
        view.turns[turn.turnId] = { ...turn, reply: [...sameStep, partId] };
      }
      return;
    }
    case "task.started": {
      const callId = fact.data.startedBy.callId;
      const call = view.calls[callId];
      if (call !== undefined && call.status === "running" && call.taskId === undefined) {
        view.calls[callId] = { ...call, taskId: fact.data.taskId };
      }
      return;
    }
    case "context.settled": {
      const { outcome, selects } = fact.data;
      if (outcome === "completed" && "selects" in fact.data && selects !== undefined)
        view.selection = selects;
      return;
    }
  }
}

function foldProgress(view: SessionView, previews: MutablePreviews, raw: unknown): void {
  if (raw === null || typeof raw !== "object") return;
  const progress = raw as Progress;
  if (
    !isProgressType(progress.type) ||
    progress.data === null ||
    typeof progress.data !== "object"
  ) {
    return;
  }
  if (view.session.status === "ended") return;
  switch (progress.type) {
    case "content.delta": {
      const { delta, kind, partId } = progress.data;
      if (view.parts[partId] !== undefined || typeof delta !== "string") return;
      const preview: PartPreview | undefined = previews.parts[partId];
      if (preview !== undefined) {
        previews.parts[partId] = { ...preview, text: preview.text + delta };
      } else if (kind !== undefined) {
        const runId = progress.scope?.runId;
        if (runId !== undefined && view.runs[runId]?.status === "settled") return;
        previews.parts[partId] = { kind, partId, runId, text: delta };
      }
      return;
    }
    case "call.input": {
      const { callId, delta, kind, name } = progress.data;
      if (view.calls[callId] !== undefined || typeof delta !== "string") return;
      const preview: CallPreview | undefined = previews.calls[callId];
      if (preview !== undefined) {
        previews.calls[callId] = { ...preview, input: preview.input + delta };
      } else if (name !== undefined) {
        const runId = progress.scope?.runId;
        if (runId !== undefined && view.runs[runId]?.status === "settled") return;
        const announced: CallPreview = { callId, input: delta, name, runId };
        previews.calls[callId] = kind === undefined ? announced : { ...announced, kind };
      }
      return;
    }
    case "call.progress": {
      const { callId, output, label } = progress.data;
      const call = view.calls[callId];
      if (call === undefined || call.status === "settled") return;
      const preview: CallPreview | undefined = previews.calls[callId];
      previews.calls[callId] = {
        callId,
        input: preview?.input ?? "",
        name: call.capability.name,
        output,
        runId: "runId" in call.owner ? call.owner.runId : undefined,
        ...(label !== undefined && { label }),
      };
      return;
    }
  }
}

function dropRunPreviews(view: SessionView, previews: MutablePreviews, runId: string): void {
  for (const [partId, preview] of Object.entries(previews.parts)) {
    if (preview.runId === runId) delete previews.parts[partId];
  }
  for (const [callId, preview] of Object.entries(previews.calls)) {
    if (preview.runId === runId && view.calls[callId] === undefined) delete previews.calls[callId];
  }
}

function prune(view: MutableView, keep: FoldOptions["keep"]): void {
  const pinned = new Set<string>();
  const pinPath = (start: Ref | undefined) => {
    const stack = start === undefined ? [] : [start];
    while (stack.length > 0) {
      const ref = stack.pop()!;
      const key = `${tableOf(ref.family)}:${ref.id}`;
      if (pinned.has(key)) continue;
      pinned.add(key);
      const parent = parentOf(view, ref);
      if (parent !== undefined) stack.push(parent);
      const madeBy = ref.family === "call" ? refOf(view.calls[ref.id]?.owner) : undefined;
      if (madeBy !== undefined) stack.push(madeBy);
    }
  };
  for (const family of ["call", "run", "change", "interaction", "delivery"] as const) {
    const table = view[tableOf(family)];
    for (const id in table) {
      if (isOpen(view, { family, id })) pinPath({ family, id });
    }
  }
  for (const id in view.responses) {
    const row = view.responses[id]!;
    if (row.status === "settled") continue;
    pinPath({ family: "response", id: row.responseId });
    pinPath({ family: "delivery", id: row.deliveryId });
  }
  const turns = liveTurns(view);
  const latest = view.session.latestTurnId;
  for (const partId of (latest === undefined ? undefined : view.turns[latest]?.reply) ?? [])
    pinned.add(`parts:${partId}`);
  const retained = (family: Family, id: string) => {
    const tableName = tableOf(family);
    if (pinned.has(`${tableName}:${id}`) || keep?.(tableName, id) === true) return true;
    const turnId =
      family === "part"
        ? undefined
        : family === "delivery"
          ? view.deliveries[id]?.turnId
          : turnOf(view, { family, id });
    return turnId !== undefined && turns.has(turnId);
  };
  const dropWhere = <TRow>(
    family: Family,
    rows: Record<string, TRow>,
    closed: (row: TRow) => boolean,
  ) => {
    for (const id in rows) {
      if (closed(rows[id]!) && !retained(family, id)) delete rows[id];
    }
  };
  const isSettled = (row: { readonly status?: unknown }) => row.status === "settled";
  for (const family of [
    "delivery",
    "turn",
    "run",
    "call",
    "interaction",
    "response",
    "change",
  ] as const) {
    dropWhere(
      family,
      view[tableOf(family)] as Record<string, { readonly status?: unknown }>,
      isSettled,
    );
  }
  dropWhere("part", view.parts, () => true);
  dropWhere("task", view.tasks, (row) => row.status === "ended");
  for (const id in view.children) {
    const row = view.children[id]!;
    const owner =
      "callId" in row.owner ? view.calls[row.owner.callId] : view.tasks[row.owner.taskId];
    if (owner === undefined) delete view.children[id];
    else if (row.deliveries !== undefined) view.children[id] = { ...row, deliveries: undefined };
  }
  for (const id in view.calls) {
    const row = view.calls[id]!;
    if (row.status === "settled" && !pinned.has(`calls:${row.callId}`)) withholdLarge(view, row);
  }
  const dataRows = view.data ?? [];
  if (dataRows.length > 0) {
    const kept = dataRows.filter((row) => {
      const size =
        row.kind.length + (row.id?.length ?? 0) + (JSON.stringify(row.value)?.length ?? 0);
      if (size > MAX_KEPT_VALUE_LENGTH) return false;
      if (row.turnId !== undefined) return turns.has(row.turnId);
      return row.id !== undefined;
    });
    const sessionRows = kept.filter((row) => row.turnId === undefined);
    const turnRows = kept.filter((row) => row.turnId !== undefined);
    const retainLatest = (rows: readonly DataRow[]) =>
      rows.length <= MAX_KEPT_DATA_ROWS
        ? new Set(rows)
        : new Set([...rows].sort((a, b) => a.updatedAt - b.updatedAt).slice(-MAX_KEPT_DATA_ROWS));
    if (sessionRows.length > MAX_KEPT_DATA_ROWS || turnRows.length > MAX_KEPT_DATA_ROWS) {
      const retainedSession = retainLatest(sessionRows);
      const retainedTurn = retainLatest(turnRows);
      view.data = kept.filter((row) =>
        row.turnId === undefined ? retainedSession.has(row) : retainedTurn.has(row),
      );
    } else {
      view.data = kept;
    }
  }
}

function liveTurns(view: SessionView): ReadonlySet<string> {
  const turns = new Set<string>();
  if (view.session.latestTurnId !== undefined) turns.add(view.session.latestTurnId);
  for (const id in view.calls) {
    const row = view.calls[id]!;
    if (row.status === "settled") continue;
    const turnId = turnOf(view, { family: "call", id: row.callId });
    if (turnId !== undefined) turns.add(turnId);
  }
  return turns;
}

const MAX_KEPT_VALUE_LENGTH = 16_384;
const MAX_KEPT_DATA_ROWS = 64;
const checkedSmallCalls = new WeakSet<object>();

function withholdLarge(view: MutableView, row: SessionView["calls"][string]): void {
  if (checkedSmallCalls.has(row)) return;
  const size = (value: unknown) => (value === undefined ? 0 : (JSON.stringify(value)?.length ?? 0));
  const inputSize = size(row.input);
  const outputSize = size(row.output);
  if (inputSize <= MAX_KEPT_VALUE_LENGTH && outputSize <= MAX_KEPT_VALUE_LENGTH) {
    checkedSmallCalls.add(row);
    return;
  }
  const { input, output, ...rest } = row;
  const next: {
    -readonly [K in keyof SessionView["calls"][string]]: SessionView["calls"][string][K];
  } = { ...rest };
  if (inputSize <= MAX_KEPT_VALUE_LENGTH) {
    next.input = input;
  } else {
    next.inputRef = { size: inputSize, mediaType: "application/json" };
  }
  if (outputSize <= MAX_KEPT_VALUE_LENGTH) {
    if (output !== undefined) next.output = output;
  } else {
    next.outputRef = { size: outputSize, mediaType: "application/json" };
  }
  checkedSmallCalls.add(next);
  view.calls[row.callId] = next;
}

function addUsage(a: Usage | undefined, b: Usage): Usage {
  if (a === undefined) return b;
  const sum: { -readonly [K in keyof Usage]: Usage[K] } = {
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
  if (a.costUsd !== undefined || b.costUsd !== undefined) {
    sum.costUsd = (a.costUsd ?? 0) + (b.costUsd ?? 0);
  }
  if (a.marketCostUsd !== undefined || b.marketCostUsd !== undefined) {
    sum.marketCostUsd = (a.marketCostUsd ?? 0) + (b.marketCostUsd ?? 0);
  }
  return sum;
}

function isSafeModelKey(key: string): boolean {
  return key.length > 0 && key !== "__proto__" && key !== "constructor" && key !== "prototype";
}

function addToTotals(
  totals: UsageTotals,
  kind: string,
  usage: Usage,
  factByModel?: Readonly<Record<string, Usage>>,
  runModelId?: string,
): UsageTotals {
  let byModel = totals.byModel;
  if (factByModel !== undefined && isObject(factByModel)) {
    let next: Record<string, Usage> | undefined;
    for (const [modelId, spent] of Object.entries(factByModel)) {
      if (!isSafeModelKey(modelId) || !isObject(spent)) continue;
      next ??= dictionary(totals.byModel);
      next[modelId] = addUsage(next[modelId], spent);
    }
    if (next !== undefined) byModel = next;
  } else if (runModelId !== undefined && isSafeModelKey(runModelId)) {
    byModel = dictionary({
      ...totals.byModel,
      [runModelId]: addUsage(totals.byModel?.[runModelId], usage),
    });
  }
  return {
    byKind: dictionary({ ...totals.byKind, [kind]: addUsage(totals.byKind[kind], usage) }),
    ...(byModel !== undefined && { byModel }),
    total: addUsage(totals.total, usage),
  };
}
