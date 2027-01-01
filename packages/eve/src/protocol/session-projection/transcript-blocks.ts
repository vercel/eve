import type { ErrorInfo, JsonValue } from "#protocol/session-events/envelope.js";
import type { CallOutcome, CapabilityKind } from "#protocol/session-events/families/call-types.js";
import type { ContentPhase } from "#protocol/session-events/families/content.js";
import type { ContextKind, ContextOutcome } from "#protocol/session-events/families/context.js";
import type {
  InteractionKind,
  InteractionOutcome,
  InteractionRequest,
} from "#protocol/session-events/families/interaction.js";
import type { Fact, Progress } from "#protocol/session-events/facts.js";
import type { TurnOutcome } from "#protocol/session-events/families/turn.js";
import { displayTitle } from "#protocol/session-projection/display-name.js";

/** Fact or progress event consumed by {@link reduceTranscriptBlocks}. */
export type TranscriptSessionEvent = Fact | Progress;

/** Lifecycle status of a tool call rendered inside a {@link ToolGroupBlock}. */
export type TranscriptToolStatus = "running" | "completed" | "error" | "denied";

/** Projected tool call entry rendered inside a {@link ToolGroupBlock}. */
export interface TranscriptToolCall {
  readonly callId: string;
  readonly name: string;
  readonly label: string;
  readonly capabilityKind: CapabilityKind;
  readonly status: TranscriptToolStatus;
  readonly hidden?: true;
  readonly parentCallId?: string;
  readonly inputText?: string;
  readonly input?: JsonValue;
  readonly progressOutput?: JsonValue;
  readonly output?: JsonValue;
  readonly error?: ErrorInfo;
  readonly outcome?: CallOutcome;
  readonly reason?: string;
  readonly taskId?: string;
}

/** Assistant text block rendered in a turn transcript. */
export interface TextBlock {
  readonly kind: "text";
  readonly id: string;
  readonly turnId: string;
  readonly stepIndex: number;
  readonly runId?: string;
  readonly partId: string;
  readonly text: string;
  readonly phase: ContentPhase;
  readonly streaming: boolean;
  readonly interrupted?: true;
}

/** Assistant reasoning block rendered in a turn transcript. */
export interface ReasoningBlock {
  readonly kind: "reasoning";
  readonly id: string;
  readonly turnId: string;
  readonly stepIndex: number;
  readonly runId?: string;
  readonly partId: string;
  readonly text: string;
  readonly streaming: boolean;
  readonly interrupted?: true;
}

/** Grouped tool-call block rendered in a turn transcript. */
export interface ToolGroupBlock {
  readonly kind: "tool-group";
  readonly id: string;
  readonly turnId: string;
  readonly stepIndex: number;
  readonly runId?: string;
  readonly calls: readonly TranscriptToolCall[];
}

/** Pending human approval interaction block rendered in a turn transcript. */
export interface PendingApprovalBlock {
  readonly kind: "pending-approval";
  readonly id: string;
  readonly turnId: string;
  readonly stepIndex: number;
  readonly interactionId: string;
  readonly callId?: string;
  readonly interactionKind: InteractionKind;
  readonly request: InteractionRequest;
  readonly status: "pending" | "resolved";
  readonly outcome?: InteractionOutcome;
  readonly reason?: string;
  readonly response?: Readonly<Record<string, JsonValue>>;
}

/** Context compaction or clear activity block rendered in a turn transcript. */
export interface ContextActivityBlock {
  readonly kind: "context-activity";
  readonly id: string;
  readonly turnId?: string;
  readonly stepIndex?: number;
  readonly changeId: string;
  readonly activityKind: ContextKind;
  readonly status: "running" | ContextOutcome;
  readonly trigger?: { readonly inputTokens: number };
  readonly error?: ErrorInfo;
}

/** Union of all renderable blocks produced by {@link reduceTranscriptBlocks}. */
export type TranscriptBlock =
  | TextBlock
  | ReasoningBlock
  | ToolGroupBlock
  | PendingApprovalBlock
  | ContextActivityBlock;

/** Turn-level lifecycle metadata tracked by {@link TranscriptBlockState}. */
export interface TranscriptTurnMeta {
  readonly turnId: string;
  readonly status: "running" | "settled";
  readonly outcome?: TurnOutcome;
  readonly stepCount: number;
  readonly error?: ErrorInfo;
}

/** Immutable reducer state produced by {@link createTranscriptBlockState} and {@link reduceTranscriptBlocks}. */
export interface TranscriptBlockState {
  readonly blocks: readonly TranscriptBlock[];
  readonly blocksByTurn: Readonly<Record<string, readonly TranscriptBlock[]>>;
  readonly turnOrder: readonly string[];
  readonly turns: Readonly<Record<string, TranscriptTurnMeta>>;
  readonly activeTurnId?: string;
  readonly ignoredRuns?: readonly string[];
  readonly requestedCalls?: readonly string[];
  readonly runs?: Readonly<
    Record<
      string,
      { readonly settled?: boolean; readonly turnId: string; readonly stepIndex: number }
    >
  >;
}

interface RunLocation {
  readonly settled?: boolean;
  readonly turnId: string;
  readonly stepIndex: number;
}

interface PartLocation {
  readonly blockId: string;
  readonly kind: "text" | "reasoning";
  readonly turnId: string;
  readonly stepIndex: number;
  readonly runId?: string;
  readonly completed: boolean;
}

interface CallLocation {
  readonly groupBlockId: string;
  readonly turnId: string;
  readonly stepIndex: number;
  readonly runId?: string;
}

function isCallRequested(index: ReducerIndex, turnId: string, callId: string): boolean {
  return index.requestedCallKeys.has(`${turnId}\0${callId}`);
}

interface BlockLocation {
  readonly blockId: string;
  readonly turnId?: string;
}

interface ReducerIndex {
  readonly runs: Readonly<Record<string, RunLocation>>;
  readonly ignoredRuns: ReadonlySet<string>;
  readonly parts: Readonly<Record<string, PartLocation>>;
  readonly calls: Readonly<Record<string, CallLocation>>;
  readonly requestedCallKeys: ReadonlySet<string>;
  readonly toolGroups: Readonly<Record<string, string>>;
  readonly approvals: Readonly<Record<string, BlockLocation>>;
  readonly contexts: Readonly<Record<string, BlockLocation>>;
}

const EMPTY_BLOCKS: readonly TranscriptBlock[] = Object.freeze([]);
const EMPTY_INDEX: ReducerIndex = {
  approvals: {},
  calls: {},
  contexts: {},
  ignoredRuns: new Set(),
  parts: {},
  requestedCallKeys: new Set(),
  runs: {},
  toolGroups: {},
};

const indexByState = new WeakMap<TranscriptBlockState, ReducerIndex>();

function attachIndex(state: TranscriptBlockState, index: ReducerIndex): TranscriptBlockState {
  indexByState.set(state, index);
  return state;
}

function rebuildIndex(state: TranscriptBlockState): ReducerIndex {
  const runs: Record<string, RunLocation> = { ...state.runs };
  const parts: Record<string, PartLocation> = {};
  const calls: Record<string, CallLocation> = {};
  const toolGroups: Record<string, string> = {};
  const approvals: Record<string, BlockLocation> = {};
  const contexts: Record<string, BlockLocation> = {};
  for (const block of state.blocks) {
    switch (block.kind) {
      case "text":
      case "reasoning":
        parts[block.partId] = {
          blockId: block.id,
          completed: !block.streaming,
          kind: block.kind,
          ...(block.runId !== undefined && { runId: block.runId }),
          stepIndex: block.stepIndex,
          turnId: block.turnId,
        };
        break;
      case "tool-group":
        toolGroups[toolGroupKey(block.turnId, block.stepIndex, block.runId)] = block.id;
        for (const call of block.calls) {
          calls[call.callId] = {
            groupBlockId: block.id,
            ...(block.runId !== undefined && { runId: block.runId }),
            stepIndex: block.stepIndex,
            turnId: block.turnId,
          };
        }
        break;
      case "pending-approval":
        approvals[block.interactionId] = { blockId: block.id, turnId: block.turnId };
        break;
      case "context-activity":
        contexts[block.changeId] = {
          blockId: block.id,
          ...(block.turnId !== undefined && { turnId: block.turnId }),
        };
        break;
    }
  }
  return {
    approvals,
    calls,
    contexts,
    ignoredRuns: new Set(state.ignoredRuns ?? []),
    parts,
    requestedCallKeys: new Set(state.requestedCalls ?? []),
    runs,
    toolGroups,
  };
}

function indexOf(state: TranscriptBlockState): ReducerIndex {
  let index = indexByState.get(state);
  if (index === undefined) {
    index = rebuildIndex(state);
    indexByState.set(state, index);
  }
  return index;
}

function toolGroupKey(turnId: string, stepIndex: number, runId: string | undefined): string {
  return `${turnId}:${String(stepIndex)}:${runId ?? ""}`;
}

function currentStepIndex(state: TranscriptBlockState, turnId: string): number {
  const turn = state.turns[turnId];
  return turn === undefined ? 0 : Math.max(0, turn.stepCount - 1);
}

function toolStatusOfOutcome(outcome: CallOutcome): TranscriptToolStatus {
  switch (outcome) {
    case "completed":
      return "completed";
    case "rejected":
      return "denied";
    default:
      return "error";
  }
}

function ensureTurn(
  state: TranscriptBlockState,
  turnId: string,
): {
  readonly turns: Readonly<Record<string, TranscriptTurnMeta>>;
  readonly turnOrder: readonly string[];
  readonly blocksByTurn: Readonly<Record<string, readonly TranscriptBlock[]>>;
} {
  if (state.turns[turnId] !== undefined) {
    return {
      blocksByTurn: state.blocksByTurn,
      turnOrder: state.turnOrder,
      turns: state.turns,
    };
  }
  return {
    blocksByTurn:
      state.blocksByTurn[turnId] !== undefined
        ? state.blocksByTurn
        : { ...state.blocksByTurn, [turnId]: EMPTY_BLOCKS },
    turnOrder: [...state.turnOrder, turnId],
    turns: {
      ...state.turns,
      [turnId]: { stepCount: 0, status: "running", turnId },
    },
  };
}

function appendBlock(
  state: TranscriptBlockState,
  block: TranscriptBlock,
  index: ReducerIndex,
): TranscriptBlockState {
  const turnId = block.turnId;
  if (turnId === undefined) {
    return attachIndex({ ...state, blocks: [...state.blocks, block] }, index);
  }
  const ensured = ensureTurn(state, turnId);
  const prevTurnBlocks = ensured.blocksByTurn[turnId] ?? EMPTY_BLOCKS;
  return attachIndex(
    {
      ...state,
      blocks: [...state.blocks, block],
      blocksByTurn: { ...ensured.blocksByTurn, [turnId]: [...prevTurnBlocks, block] },
      turnOrder: ensured.turnOrder,
      turns: ensured.turns,
    },
    index,
  );
}

function updateBlock(
  state: TranscriptBlockState,
  blockId: string,
  turnId: string | undefined,
  updater: (block: TranscriptBlock) => TranscriptBlock,
  index: ReducerIndex,
): TranscriptBlockState {
  const globalPos = state.blocks.findIndex((block) => block.id === blockId);
  if (globalPos < 0) return state;
  const current = state.blocks[globalPos]!;
  const updated = updater(current);
  if (updated === current) return state;
  const nextBlocks = [...state.blocks];
  nextBlocks[globalPos] = updated;
  if (turnId === undefined) {
    return attachIndex({ ...state, blocks: nextBlocks }, index);
  }
  const turnBlocks = state.blocksByTurn[turnId];
  if (turnBlocks === undefined) {
    return attachIndex({ ...state, blocks: nextBlocks }, index);
  }
  const turnPos = turnBlocks.findIndex((block) => block.id === blockId);
  if (turnPos < 0) {
    return attachIndex({ ...state, blocks: nextBlocks }, index);
  }
  const nextTurnBlocks = [...turnBlocks];
  nextTurnBlocks[turnPos] = updated;
  return attachIndex(
    {
      ...state,
      blocks: nextBlocks,
      blocksByTurn: { ...state.blocksByTurn, [turnId]: nextTurnBlocks },
    },
    index,
  );
}

function updateToolCallById(
  state: TranscriptBlockState,
  loc: CallLocation,
  callId: string,
  updater: (call: TranscriptToolCall) => TranscriptToolCall,
  index: ReducerIndex,
): TranscriptBlockState {
  return updateBlock(
    state,
    loc.groupBlockId,
    loc.turnId,
    (block) => {
      if (block.kind !== "tool-group") return block;
      const callPos = block.calls.findIndex((call) => call.callId === callId);
      if (callPos < 0) return block;
      const existing = block.calls[callPos]!;
      const nextCall = updater(existing);
      if (nextCall === existing) return block;
      const nextCalls = [...block.calls];
      nextCalls[callPos] = nextCall;
      return { ...block, calls: nextCalls };
    },
    index,
  );
}

function appendCallToGroup(
  state: TranscriptBlockState,
  index: ReducerIndex,
  turnId: string,
  stepIndex: number,
  runId: string | undefined,
  call: TranscriptToolCall,
): TranscriptBlockState {
  const key = toolGroupKey(turnId, stepIndex, runId);
  const existingGroupId = index.toolGroups[key];
  const loc: CallLocation = {
    groupBlockId: existingGroupId ?? `tools:${key}`,
    ...(runId !== undefined && { runId }),
    stepIndex,
    turnId,
  };
  if (existingGroupId !== undefined) {
    const prevLoc = index.calls[call.callId];
    const prevPos =
      prevLoc === undefined
        ? -1
        : state.blocks.findIndex((block) => block.id === prevLoc.groupBlockId);
    const groupPos = state.blocks.findIndex((block) => block.id === existingGroupId);
    const nextCallsIndex =
      prevLoc !== undefined && prevPos > groupPos
        ? index.calls
        : {
            ...index.calls,
            [call.callId]: loc,
          };
    const nextIndex: ReducerIndex = {
      ...index,
      calls: nextCallsIndex,
    };
    return updateBlock(
      state,
      existingGroupId,
      turnId,
      (block) => {
        if (block.kind !== "tool-group") return block;
        const existingPos = block.calls.findIndex((entry) => entry.callId === call.callId);
        if (existingPos < 0) return { ...block, calls: [...block.calls, call] };
        const nextCalls = [...block.calls];
        nextCalls[existingPos] = call;
        return { ...block, calls: nextCalls };
      },
      nextIndex,
    );
  }
  const groupBlockId = `tools:${key}`;
  const group: ToolGroupBlock = {
    calls: [call],
    id: groupBlockId,
    kind: "tool-group",
    ...(runId !== undefined && { runId }),
    stepIndex,
    turnId,
  };
  const nextIndex: ReducerIndex = {
    ...index,
    calls: {
      ...index.calls,
      [call.callId]: loc,
    },
    toolGroups: { ...index.toolGroups, [key]: groupBlockId },
  };
  return appendBlock(state, group, nextIndex);
}

function mapTurnBlocks(
  state: TranscriptBlockState,
  turnId: string,
  mapper: (block: TranscriptBlock) => TranscriptBlock | undefined,
): {
  readonly blocks: readonly TranscriptBlock[];
  readonly blocksByTurn: Readonly<Record<string, readonly TranscriptBlock[]>>;
  readonly changed: boolean;
} {
  let changed = false;
  const nextBlocks: TranscriptBlock[] = [];
  for (const block of state.blocks) {
    if (block.turnId !== turnId) {
      nextBlocks.push(block);
      continue;
    }
    const mapped = mapper(block);
    if (mapped !== block) changed = true;
    if (mapped !== undefined) nextBlocks.push(mapped);
  }
  if (!changed) {
    return { blocks: state.blocks, blocksByTurn: state.blocksByTurn, changed: false };
  }
  const prevTurn = state.blocksByTurn[turnId] ?? EMPTY_BLOCKS;
  const nextTurn: TranscriptBlock[] = [];
  for (const block of prevTurn) {
    const mapped = mapper(block);
    if (mapped !== undefined) nextTurn.push(mapped);
  }
  return {
    blocks: nextBlocks,
    blocksByTurn: { ...state.blocksByTurn, [turnId]: nextTurn },
    changed: true,
  };
}

function omitMatching<T>(
  record: Readonly<Record<string, T>>,
  shouldDrop: (value: T, key: string) => boolean,
): Readonly<Record<string, T>> {
  let dropped = false;
  const out: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    if (shouldDrop(value, key)) dropped = true;
    else out[key] = value;
  }
  return dropped ? out : record;
}

/** Creates an empty {@link TranscriptBlockState} ready to fold session events. */
export function createTranscriptBlockState(): TranscriptBlockState {
  return attachIndex(
    {
      blocks: EMPTY_BLOCKS,
      blocksByTurn: {},
      turnOrder: [],
      turns: {},
    },
    EMPTY_INDEX,
  );
}

/** Folds a single session fact or progress event into {@link TranscriptBlockState}. */
export function reduceTranscriptBlocks(
  state: TranscriptBlockState,
  event: TranscriptSessionEvent,
): TranscriptBlockState {
  const index = indexOf(state);

  switch (event.type) {
    case "turn.started": {
      const { turnId } = event.data;
      if (state.turns[turnId] !== undefined) return state;
      const ensured = ensureTurn(state, turnId);
      return attachIndex(
        {
          ...state,
          activeTurnId: turnId,
          blocksByTurn: ensured.blocksByTurn,
          turnOrder: ensured.turnOrder,
          turns: ensured.turns,
        },
        index,
      );
    }

    case "turn.settled": {
      const { error, outcome, turnId } = event.data;
      const ensured = ensureTurn(state, turnId);
      const prevMeta = ensured.turns[turnId]!;
      const nextMeta: TranscriptTurnMeta = {
        ...prevMeta,
        ...(error !== undefined && { error }),
        outcome,
        status: "settled",
      };
      const settledBlockIds = new Set<string>();
      const mapped = mapTurnBlocks(
        { ...state, blocksByTurn: ensured.blocksByTurn },
        turnId,
        (block) => {
          if ((block.kind === "text" || block.kind === "reasoning") && block.streaming) {
            settledBlockIds.add(block.id);
            return { ...block, streaming: false };
          }
          return block;
        },
      );
      const nextParts =
        settledBlockIds.size === 0
          ? index.parts
          : Object.fromEntries(
              Object.entries(index.parts).map(([partId, entry]) => [
                partId,
                settledBlockIds.has(entry.blockId) ? { ...entry, completed: true } : entry,
              ]),
            );
      const nextIndex = settledBlockIds.size === 0 ? index : { ...index, parts: nextParts };
      const { activeTurnId: prevActive, ...rest } = state;
      const nextState: TranscriptBlockState = {
        ...rest,
        ...(prevActive !== undefined && prevActive !== turnId && { activeTurnId: prevActive }),
        blocks: mapped.blocks,
        blocksByTurn: mapped.blocksByTurn,
        turnOrder: ensured.turnOrder,
        turns: { ...ensured.turns, [turnId]: nextMeta },
      };
      return attachIndex(nextState, nextIndex);
    }

    case "model.requested": {
      const { owner, runId } = event.data;
      if (!("turnId" in owner)) {
        if (index.ignoredRuns.has(runId)) return state;
        const ignoredRuns = new Set(index.ignoredRuns);
        ignoredRuns.add(runId);
        return attachIndex({ ...state, ignoredRuns: [...ignoredRuns] }, { ...index, ignoredRuns });
      }
      if (index.runs[runId] !== undefined) return state;
      const { turnId } = owner;
      const ensured = ensureTurn(state, turnId);
      const prevMeta = ensured.turns[turnId]!;
      const stepIndex = prevMeta.stepCount;
      const nextIndex: ReducerIndex = {
        ...index,
        runs: { ...index.runs, [runId]: { stepIndex, turnId } },
      };
      return attachIndex(
        {
          ...state,
          blocksByTurn: ensured.blocksByTurn,
          runs: nextIndex.runs,
          turnOrder: ensured.turnOrder,
          turns: {
            ...ensured.turns,
            [turnId]: { ...prevMeta, stepCount: stepIndex + 1 },
          },
        },
        nextIndex,
      );
    }

    case "model.settled": {
      const { outcome, runId } = event.data;
      if (index.ignoredRuns.has(runId)) return state;
      const run = index.runs[runId];
      if (run === undefined) return state;
      if (outcome === "abandoned") {
        const mapped = mapTurnBlocks(state, run.turnId, (block) =>
          (block.kind === "text" || block.kind === "reasoning" || block.kind === "tool-group") &&
          block.runId === runId
            ? undefined
            : block,
        );
        if (!mapped.changed) return state;
        const droppedGroupKey = toolGroupKey(run.turnId, run.stepIndex, runId);
        const droppedReqKeys = new Set<string>();
        for (const [callId, loc] of Object.entries(index.calls)) {
          if (loc.runId === runId) droppedReqKeys.add(`${loc.turnId}\0${callId}`);
        }
        const nextRequestedCalls =
          state.requestedCalls === undefined || droppedReqKeys.size === 0
            ? state.requestedCalls
            : state.requestedCalls.filter((key) => !droppedReqKeys.has(key));
        const nextRequestedCallKeys =
          droppedReqKeys.size === 0 ? index.requestedCallKeys : new Set(nextRequestedCalls ?? []);
        const nextIndex: ReducerIndex = {
          ...index,
          calls: omitMatching(index.calls, (loc) => loc.runId === runId),
          parts: omitMatching(index.parts, (loc) => loc.runId === runId),
          requestedCallKeys: nextRequestedCallKeys,
          toolGroups: omitMatching(index.toolGroups, (_id, key) => key === droppedGroupKey),
        };
        return attachIndex(
          {
            ...state,
            blocks: mapped.blocks,
            blocksByTurn: mapped.blocksByTurn,
            ...(nextRequestedCalls !== undefined && { requestedCalls: nextRequestedCalls }),
          },
          nextIndex,
        );
      }
      const droppedCallIds = new Set<string>();
      const settledBlockIds = new Set<string>();
      let droppedGroup: boolean = false;
      const mapped = mapTurnBlocks(state, run.turnId, (block) => {
        if ((block.kind === "text" || block.kind === "reasoning") && block.runId === runId) {
          if (block.streaming) {
            settledBlockIds.add(block.id);
            return { ...block, streaming: false };
          }
          return block;
        }
        if (block.kind === "tool-group" && block.runId === runId) {
          const kept = block.calls.filter((call) => {
            const isPreviewOnly =
              !isCallRequested(index, block.turnId, call.callId) &&
              call.status === "running" &&
              call.input === undefined &&
              call.error === undefined &&
              call.outcome === undefined &&
              call.inputText !== undefined;
            if (isPreviewOnly) droppedCallIds.add(call.callId);
            return !isPreviewOnly;
          });
          if (kept.length === block.calls.length) return block;
          if (kept.length === 0) {
            droppedGroup = true;
            return undefined;
          }
          return { ...block, calls: kept };
        }
        return block;
      });
      const settledRuns = {
        ...index.runs,
        [runId]: { ...run, settled: true },
      };
      if (!mapped.changed) {
        return attachIndex({ ...state, runs: settledRuns }, { ...index, runs: settledRuns });
      }
      const droppedGroupKey = toolGroupKey(run.turnId, run.stepIndex, runId);
      const nextParts =
        settledBlockIds.size === 0
          ? index.parts
          : Object.fromEntries(
              Object.entries(index.parts).map(([partId, entry]) => [
                partId,
                settledBlockIds.has(entry.blockId) ? { ...entry, completed: true } : entry,
              ]),
            );
      const nextIndex: ReducerIndex = {
        ...index,
        runs: settledRuns,
        ...(settledBlockIds.size > 0 && { parts: nextParts }),
        ...(droppedCallIds.size > 0 && {
          calls: omitMatching(index.calls, (_loc, id) => droppedCallIds.has(id)),
          toolGroups: droppedGroup
            ? omitMatching(index.toolGroups, (_id, key) => key === droppedGroupKey)
            : index.toolGroups,
        }),
      };
      return attachIndex(
        { ...state, blocks: mapped.blocks, blocksByTurn: mapped.blocksByTurn, runs: settledRuns },
        nextIndex,
      );
    }

    case "content.delta": {
      const { delta, kind, partId } = event.data;
      const existing = index.parts[partId];
      if (existing !== undefined) {
        if (existing.completed || delta.length === 0) return state;
        return updateBlock(
          state,
          existing.blockId,
          existing.turnId,
          (block) =>
            block.kind === "text" || block.kind === "reasoning"
              ? { ...block, text: block.text + delta }
              : block,
          index,
        );
      }
      if (kind !== "text" && kind !== "reasoning") return state;
      const runId = event.scope?.runId;
      if (runId !== undefined && index.ignoredRuns.has(runId)) return state;
      const run = runId === undefined ? undefined : index.runs[runId];
      if (run?.settled === true) return state;
      const turnId = run?.turnId ?? event.scope?.turnId ?? state.activeTurnId;
      if (turnId === undefined) return state;
      const stepIndex = run?.stepIndex ?? currentStepIndex(state, turnId);
      const blockId = `${kind}:${partId}`;
      const block: TextBlock | ReasoningBlock =
        kind === "text"
          ? {
              id: blockId,
              kind: "text",
              partId,
              phase: "narration",
              ...(runId !== undefined && { runId }),
              stepIndex,
              streaming: true,
              text: delta,
              turnId,
            }
          : {
              id: blockId,
              kind: "reasoning",
              partId,
              ...(runId !== undefined && { runId }),
              stepIndex,
              streaming: true,
              text: delta,
              turnId,
            };
      const nextIndex: ReducerIndex = {
        ...index,
        parts: {
          ...index.parts,
          [partId]: {
            blockId,
            completed: false,
            kind: block.kind,
            ...(runId !== undefined && { runId }),
            stepIndex,
            turnId,
          },
        },
      };
      return appendBlock(state, block, nextIndex);
    }

    case "content.completed": {
      const { interrupted, kind, partId, phase, value } = event.data;
      if (kind !== "text" && kind !== "reasoning") return state;
      const runId = event.data.runId ?? event.scope?.runId;
      if (runId !== undefined && index.ignoredRuns.has(runId)) return state;
      const text = typeof value === "string" ? value : undefined;
      const existing = index.parts[partId];
      if (existing !== undefined) {
        const nextIndex: ReducerIndex = {
          ...index,
          parts: {
            ...index.parts,
            [partId]: {
              ...existing,
              completed: true,
              ...(runId !== undefined && { runId }),
            },
          },
        };
        return updateBlock(
          state,
          existing.blockId,
          existing.turnId,
          (block) => {
            if (block.kind === "text") {
              return {
                ...block,
                ...(interrupted === true && { interrupted: true }),
                phase,
                ...(runId !== undefined && { runId }),
                streaming: false,
                text: text ?? block.text,
              };
            }
            if (block.kind === "reasoning") {
              return {
                ...block,
                ...(interrupted === true && { interrupted: true }),
                ...(runId !== undefined && { runId }),
                streaming: false,
                text: text ?? block.text,
              };
            }
            return block;
          },
          nextIndex,
        );
      }
      if (text === undefined) return state;
      const run = runId === undefined ? undefined : index.runs[runId];
      const turnId = run?.turnId ?? event.scope?.turnId ?? state.activeTurnId;
      if (turnId === undefined) return state;
      const stepIndex = run?.stepIndex ?? currentStepIndex(state, turnId);
      const blockId = `${kind}:${partId}`;
      const block: TextBlock | ReasoningBlock =
        kind === "text"
          ? {
              id: blockId,
              ...(interrupted === true && { interrupted: true }),
              kind: "text",
              partId,
              phase,
              ...(runId !== undefined && { runId }),
              stepIndex,
              streaming: false,
              text,
              turnId,
            }
          : {
              id: blockId,
              ...(interrupted === true && { interrupted: true }),
              kind: "reasoning",
              partId,
              ...(runId !== undefined && { runId }),
              stepIndex,
              streaming: false,
              text,
              turnId,
            };
      const nextIndex: ReducerIndex = {
        ...index,
        parts: {
          ...index.parts,
          [partId]: {
            blockId,
            completed: true,
            kind: block.kind,
            ...(runId !== undefined && { runId }),
            stepIndex,
            turnId,
          },
        },
      };
      return appendBlock(state, block, nextIndex);
    }

    case "call.input": {
      const { callId, delta, kind, name } = event.data;
      const inputRun = event.scope?.runId !== undefined ? index.runs[event.scope.runId] : undefined;
      if (inputRun?.settled === true) return state;
      const inputTurnId = inputRun?.turnId ?? event.scope?.turnId ?? state.activeTurnId;
      const existing = index.calls[callId];
      if (
        existing !== undefined &&
        (inputTurnId === undefined || existing.turnId === inputTurnId)
      ) {
        if (isCallRequested(index, existing.turnId, callId) || delta.length === 0) return state;
        return updateToolCallById(
          state,
          existing,
          callId,
          (call) => ({ ...call, inputText: (call.inputText ?? "") + delta }),
          index,
        );
      }
      if (name === undefined) return state;
      const runId = event.scope?.runId;
      if (runId !== undefined && index.ignoredRuns.has(runId)) return state;
      const run = runId === undefined ? undefined : index.runs[runId];
      const turnId = run?.turnId ?? event.scope?.turnId ?? state.activeTurnId;
      if (turnId === undefined) return state;
      const stepIndex = run?.stepIndex ?? currentStepIndex(state, turnId);
      const call: TranscriptToolCall = {
        callId,
        capabilityKind: kind ?? "tool",
        inputText: delta,
        label: displayTitle(name),
        name,
        status: "running",
      };
      return appendCallToGroup(state, index, turnId, stepIndex, runId, call);
    }

    case "call.requested": {
      const { callId, capability, input, inputError, owner } = event.data;
      let turnId: string | undefined;
      let stepIndex: number | undefined;
      let runId: string | undefined;
      let parentCallId: string | undefined;
      if ("runId" in owner) {
        if (index.ignoredRuns.has(owner.runId)) return state;
        runId = owner.runId;
        const run = index.runs[owner.runId];
        turnId = run?.turnId ?? event.scope?.turnId ?? state.activeTurnId;
        stepIndex =
          run?.stepIndex ?? (turnId !== undefined ? currentStepIndex(state, turnId) : undefined);
      } else if ("callId" in owner) {
        parentCallId = owner.callId;
        const parent = index.calls[owner.callId];
        runId = parent?.runId ?? event.scope?.runId;
        turnId = parent?.turnId ?? event.scope?.turnId ?? state.activeTurnId;
        stepIndex =
          parent?.stepIndex ?? (turnId !== undefined ? currentStepIndex(state, turnId) : undefined);
      } else {
        turnId = owner.turnId;
        stepIndex = currentStepIndex(state, turnId);
      }
      if (turnId === undefined || stepIndex === undefined) return state;
      const label = capability.label ?? displayTitle(capability.name);
      const reqKey = `${turnId}\0${callId}`;
      const alreadyRequested = index.requestedCallKeys.has(reqKey);
      const nextRequestedCalls = alreadyRequested
        ? state.requestedCalls
        : [...(state.requestedCalls ?? []), reqKey];
      const nextRequestedCallKeys = alreadyRequested
        ? index.requestedCallKeys
        : new Set([...index.requestedCallKeys, reqKey]);
      const nextState = { ...state, requestedCalls: nextRequestedCalls };
      const nextIndexWithRequested: ReducerIndex = alreadyRequested
        ? index
        : { ...index, requestedCallKeys: nextRequestedCallKeys };
      const existing = index.calls[callId];
      if (existing !== undefined && existing.turnId === turnId) {
        return updateToolCallById(
          nextState,
          existing,
          callId,
          (call) => ({
            ...call,
            capabilityKind: capability.kind,
            ...(inputError !== undefined && { error: inputError, status: "error" }),
            ...(capability.hidden === true && { hidden: true }),
            ...(input !== undefined && { input }),
            label,
            name: capability.name,
            ...(parentCallId !== undefined && { parentCallId }),
          }),
          nextIndexWithRequested,
        );
      }
      const call: TranscriptToolCall = {
        callId,
        capabilityKind: capability.kind,
        ...(inputError !== undefined && { error: inputError }),
        ...(capability.hidden === true && { hidden: true }),
        ...(input !== undefined && { input }),
        label,
        name: capability.name,
        ...(parentCallId !== undefined && { parentCallId }),
        status: inputError !== undefined ? "error" : "running",
      };
      return appendCallToGroup(nextState, nextIndexWithRequested, turnId, stepIndex, runId, call);
    }

    case "call.started": {
      const { callId, taskId } = event.data;
      const existing = index.calls[callId];
      if (existing === undefined) return state;
      return updateToolCallById(
        state,
        existing,
        callId,
        (call) => ({
          ...call,
          status: call.outcome === undefined ? "running" : call.status,
          ...(taskId !== undefined && { taskId }),
        }),
        index,
      );
    }

    case "call.progress": {
      const { callId, label, output } = event.data;
      const existing = index.calls[callId];
      if (existing === undefined) return state;
      return updateToolCallById(
        state,
        existing,
        callId,
        (call) =>
          call.outcome !== undefined
            ? call
            : {
                ...call,
                ...(label !== undefined && { label }),
                progressOutput: output,
              },
        index,
      );
    }

    case "call.settled": {
      const { callId, error, label, outcome, output, outputOf, reason } = event.data;
      const existing = index.calls[callId];
      if (existing === undefined) return state;
      let resolvedOutput = output;
      if (resolvedOutput === undefined && outputOf !== undefined) {
        const refLoc = index.calls[outputOf.callId];
        if (refLoc !== undefined) {
          const refBlock = state.blocksByTurn[refLoc.turnId]?.find(
            (b): b is ToolGroupBlock => b.kind === "tool-group" && b.id === refLoc.groupBlockId,
          );
          resolvedOutput = refBlock?.calls.find((c) => c.callId === outputOf.callId)?.output;
        }
      }
      return updateToolCallById(
        state,
        existing,
        callId,
        (call) => ({
          ...call,
          ...(error !== undefined && { error }),
          ...(label !== undefined && { label }),
          outcome,
          ...(resolvedOutput !== undefined && { output: resolvedOutput }),
          ...(reason !== undefined && { reason }),
          status: toolStatusOfOutcome(outcome),
        }),
        index,
      );
    }

    case "interaction.opened": {
      const { interactionId, request, subject } = event.data;
      if (index.approvals[interactionId] !== undefined) return state;
      let turnId: string | undefined;
      let stepIndex: number | undefined;
      let callId: string | undefined;
      if ("callId" in subject) {
        callId = subject.callId;
        const loc = index.calls[callId];
        turnId = loc?.turnId ?? event.scope?.turnId ?? state.activeTurnId;
        stepIndex =
          loc?.stepIndex ?? (turnId !== undefined ? currentStepIndex(state, turnId) : undefined);
      } else if ("turnId" in subject) {
        turnId = subject.turnId;
        stepIndex = currentStepIndex(state, turnId);
      } else {
        turnId = event.scope?.turnId ?? state.activeTurnId;
        stepIndex = turnId !== undefined ? currentStepIndex(state, turnId) : undefined;
      }
      if (turnId === undefined || stepIndex === undefined) return state;
      const blockId = `approval:${interactionId}`;
      const block: PendingApprovalBlock = {
        ...(callId !== undefined && { callId }),
        id: blockId,
        interactionId,
        interactionKind: request.kind,
        kind: "pending-approval",
        request,
        status: "pending",
        stepIndex,
        turnId,
      };
      const nextIndex: ReducerIndex = {
        ...index,
        approvals: { ...index.approvals, [interactionId]: { blockId, turnId } },
      };
      return appendBlock(state, block, nextIndex);
    }

    case "interaction.settled": {
      const { interactionId, outcome, reason, response } = event.data;
      const loc = index.approvals[interactionId];
      if (loc === undefined) return state;
      return updateBlock(
        state,
        loc.blockId,
        loc.turnId,
        (block) =>
          block.kind === "pending-approval"
            ? {
                ...block,
                outcome,
                ...(reason !== undefined && { reason }),
                ...(response !== undefined && { response }),
                status: "resolved",
              }
            : block,
        index,
      );
    }

    case "context.started": {
      const { changeId, kind, trigger } = event.data;
      if (index.contexts[changeId] !== undefined) return state;
      const turnId = event.data.turnId ?? event.scope?.turnId;
      const stepIndex = turnId !== undefined ? currentStepIndex(state, turnId) : undefined;
      const blockId = `context:${changeId}`;
      const block: ContextActivityBlock = {
        activityKind: kind,
        changeId,
        id: blockId,
        kind: "context-activity",
        status: "running",
        ...(stepIndex !== undefined && { stepIndex }),
        ...(trigger !== undefined && { trigger }),
        ...(turnId !== undefined && { turnId }),
      };
      const nextIndex: ReducerIndex = {
        ...index,
        contexts: {
          ...index.contexts,
          [changeId]: { blockId, ...(turnId !== undefined && { turnId }) },
        },
      };
      return appendBlock(state, block, nextIndex);
    }

    case "context.settled": {
      const { changeId, error, kind, outcome } = event.data;
      const loc = index.contexts[changeId];
      if (loc !== undefined) {
        return updateBlock(
          state,
          loc.blockId,
          loc.turnId,
          (block) =>
            block.kind === "context-activity"
              ? {
                  ...block,
                  ...(error !== undefined && { error }),
                  status: outcome,
                }
              : block,
          index,
        );
      }
      const turnId = event.scope?.turnId;
      const stepIndex = turnId !== undefined ? currentStepIndex(state, turnId) : undefined;
      const blockId = `context:${changeId}`;
      const block: ContextActivityBlock = {
        activityKind: kind,
        changeId,
        ...(error !== undefined && { error }),
        id: blockId,
        kind: "context-activity",
        status: outcome,
        ...(stepIndex !== undefined && { stepIndex }),
        ...(turnId !== undefined && { turnId }),
      };
      const nextIndex: ReducerIndex = {
        ...index,
        contexts: {
          ...index.contexts,
          [changeId]: { blockId, ...(turnId !== undefined && { turnId }) },
        },
      };
      return appendBlock(state, block, nextIndex);
    }

    default:
      return state;
  }
}

/** Folds an ordered sequence of session events into {@link TranscriptBlockState}. */
export function reduceTranscriptBlockEvents(
  events: Iterable<TranscriptSessionEvent>,
  initial: TranscriptBlockState = createTranscriptBlockState(),
): TranscriptBlockState {
  let state = initial;
  for (const event of events) state = reduceTranscriptBlocks(state, event);
  return state;
}

/** Returns the ordered {@link TranscriptBlock} list for a specific turn ID. */
export function selectTurnTranscriptBlocks(
  state: TranscriptBlockState,
  turnId: string,
): readonly TranscriptBlock[] {
  return state.blocksByTurn[turnId] ?? EMPTY_BLOCKS;
}

/** Returns all open {@link PendingApprovalBlock} entries across the transcript state. */
export function selectPendingApprovals(
  state: TranscriptBlockState,
  turnId?: string,
): readonly PendingApprovalBlock[] {
  const source = turnId === undefined ? state.blocks : selectTurnTranscriptBlocks(state, turnId);
  return source.filter(
    (block): block is PendingApprovalBlock =>
      block.kind === "pending-approval" && block.status === "pending",
  );
}
