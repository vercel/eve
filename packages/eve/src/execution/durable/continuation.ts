import type { ToolResultPart } from "ai";

import type { DurableBatchCallRecord } from "#execution/core/tool-registration.js";
import { TOOL_EXECUTION_DENIED_MESSAGE } from "#harness/approval-outcome.js";
import { toJsonValue } from "#harness/call-facts.js";
import { interruptedCallResult, type InterruptedCall } from "#harness/interrupted-attempt.js";
import type {
  ContinuationTransitionHooks,
  StoppedBatchCall,
} from "#harness/session-machine/transitions.js";
import { batchContinuations, type Batch, type SessionView } from "#harness/session-machine/view.js";
import {
  BUILTIN_DURABLE_CONTINUATION_KIND,
  readDurableContinuationState,
  type DurableContinuationRecord,
  type DurableToolOutcome,
  type DurableToolRequest,
} from "#hosts/fenced/durable-tools.js";
import type { ToolContinuation } from "#kernel/continuation.js";
import { isObject } from "#shared/guards.js";
import type { JsonValue } from "#shared/json.js";

export {
  BUILTIN_DURABLE_CONTINUATION_KIND,
  type DurableBatchCallRecord,
  type DurableToolOutcome,
  type DurableToolRequest,
};

export type InternalDurableToolRequest =
  | DurableToolRequest
  | { readonly id: string; readonly kind: "search"; readonly input: JsonValue };

export type CompletedBatchCallRef = {
  readonly callId: string;
  readonly id: string;
  readonly input?: JsonValue;
  readonly name: string;
};

export type CompletedBatchEntry = {
  readonly calls: readonly CompletedBatchCallRef[];
  readonly compacted?: true;
  readonly fingerprint?: string;
  readonly outcomes?: readonly DurableToolOutcome[];
  readonly unvalidatedIndices?: readonly number[];
  readonly validated?: true;
};

export type PendingBatchEntry = {
  readonly batchId: string;
  readonly calls: readonly {
    readonly callId: string;
    readonly id: string;
    readonly input: JsonValue;
    readonly name: string;
  }[];
  readonly fingerprint: string;
  readonly settled: Readonly<Record<string, DurableToolOutcome>>;
};

export type RecoveredDurableCall = {
  readonly error?: string;
  readonly name: string;
  readonly outcome?: string;
  readonly output?: JsonValue;
  readonly started: boolean;
};

export type DurableContinuationState = DurableContinuationRecord & {
  readonly admittedAgentCalls?: readonly string[];
  readonly completedBatches?: Readonly<Record<string, CompletedBatchEntry>>;
  readonly cursor?: JsonValue;
  readonly pendingBatch?: PendingBatchEntry;
  readonly recovered?: Readonly<Record<string, RecoveredDurableCall>>;
};

export const durableChildCallId = (
  parentCallId: string,
  batchId: string,
  requestId: string,
): string => `${parentCallId}/${encodeURIComponent(batchId)}/${encodeURIComponent(requestId)}`;

export const isDurableChildCall = (parentCallId: string, callId: string): boolean => {
  const prefix = `${parentCallId}/`;
  if (!callId.startsWith(prefix)) return false;
  const rest = callId.slice(prefix.length);
  const slash = rest.indexOf("/");
  return slash >= 0 && rest.indexOf("/", slash + 1) === -1;
};

export const durableContinuationsOf = (
  turn: Pick<SessionView["turn"], "batches">,
): readonly ToolContinuation[] =>
  batchContinuations(turn.batches).filter((e) => e.kind === BUILTIN_DURABLE_CONTINUATION_KIND);

export const readDurableState = (entry: ToolContinuation): DurableContinuationState | undefined =>
  readDurableContinuationState(entry) as DurableContinuationState | undefined;

const canonicalJson = (v: unknown): string =>
  v === null || typeof v !== "object"
    ? JSON.stringify(v)
    : Array.isArray(v)
      ? `[${v.map(canonicalJson).join(",")}]`
      : `{${Object.entries(v as Record<string, unknown>)
          .filter(([, x]) => x !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, x]) => `${JSON.stringify(k)}:${canonicalJson(x)}`)
          .join(",")}}`;

export const batchFingerprint = (requests: readonly InternalDurableToolRequest[]): string =>
  canonicalJson(
    requests.map((r) =>
      r.kind === "call" ? [r.id, r.kind, r.name, r.input, r.outputSchema] : [r.id, r.kind, r.input],
    ),
  );

export function outcomeFromPart(
  output: ToolResultPart["output"],
  rawOutput?: unknown,
): DurableToolOutcome {
  if (output.type === "execution-denied") {
    return {
      code: "DENIED",
      message: output.reason ?? TOOL_EXECUTION_DENIED_MESSAGE,
      ok: false,
      outcome: "rejected",
    };
  }
  if (output.type === "error-text" || output.type === "error-json") {
    const v = output.value;
    return {
      code: "TOOL_ERROR",
      message:
        typeof v === "string"
          ? v
          : isObject(v) && typeof v.message === "string"
            ? v.message
            : JSON.stringify(v),
      ok: false,
      outcome: "failed",
    };
  }
  return {
    ok: true,
    value:
      rawOutput !== undefined
        ? toJsonValue(rawOutput)
        : output.type === "text" || output.type === "json"
          ? (output.value as JsonValue)
          : toJsonValue(output.value),
  };
}

export function outcomeFromInterrupted(
  call: InterruptedCall | undefined,
  options?: { readonly approved?: boolean },
): DurableToolOutcome {
  if (call?.outcome === "completed" && call.output !== undefined) {
    return { ok: true, value: call.output };
  }
  const o = call?.outcome;
  return o === "failed" || o === "rejected"
    ? {
        code: o === "rejected" ? "DENIED" : "TOOL_ERROR",
        message: call?.error ?? interruptedCallResult(call),
        ok: false,
        outcome: o,
      }
    : {
        code: "INTERRUPTED",
        message: interruptedCallResult(call, options),
        ok: false,
        outcome: "abandoned",
      };
}

export function resumeDurableBatch(
  continuation: ToolContinuation,
  batch: Batch,
  stoppedCallOf?: (callId: string) => StoppedBatchCall,
): ToolContinuation {
  const state = readDurableState(continuation);
  const pending = state?.pendingBatch;
  if (state === undefined || pending === undefined) return continuation;
  const unvalidatedIndices: number[] = [];
  const outcomes: DurableToolOutcome[] = [];
  const calls: CompletedBatchCallRef[] = pending.calls.map((e, i) => {
    const preSettled = Object.hasOwn(pending.settled, String(i))
      ? pending.settled[String(i)]
      : undefined;
    const w = batch.work[e.callId];
    const s = w?.phase.kind === "settled" ? undefined : stoppedCallOf?.(e.callId);
    const outcome =
      preSettled ??
      (w?.phase.kind === "settled"
        ? outcomeFromPart(w.phase.result)
        : s !== undefined && (s.call !== undefined || s.approved !== undefined)
          ? outcomeFromInterrupted(s.call, { approved: s.approved })
          : {
              code: "INTERRUPTED",
              message: s?.message ?? "This call did not run.",
              ok: false,
              outcome: "interrupted",
            });
    outcomes.push(outcome);
    if (preSettled === undefined && outcome.ok) {
      unvalidatedIndices.push(i);
    }
    return {
      callId: e.callId,
      id: e.id,
      input: e.input,
      name: e.name,
    };
  });
  const completedEntry: CompletedBatchEntry =
    unvalidatedIndices.length === 0
      ? { calls, fingerprint: pending.fingerprint, outcomes, validated: true }
      : { calls, fingerprint: pending.fingerprint, outcomes, unvalidatedIndices };
  const { pendingBatch: _p, recovered: _r, ...rest } = state;
  const { waiting: _w, ...unparked } = continuation;
  return {
    ...unparked,
    state: {
      ...rest,
      completedBatches: {
        ...state.completedBatches,
        [pending.batchId]: completedEntry,
      },
    } satisfies DurableContinuationState,
  };
}

export function recoverDurableInterrupted(
  continuation: ToolContinuation,
  calls: ReadonlyMap<string, InterruptedCall>,
  options?: { readonly fullProjection?: true },
): ToolContinuation {
  const state = readDurableState(continuation);
  if (state === undefined) return continuation;
  const matched = [...calls].filter(([id]) => isDurableChildCall(continuation.callId, id));
  if (matched.length === 0) return continuation;
  if (options?.fullProjection === true) {
    const committed = new Set(
      Object.entries(state.completedBatches ?? {}).flatMap(([batchId, batch]) =>
        batch.calls.map((c) => c.callId ?? durableChildCallId(continuation.callId, batchId, c.id)),
      ),
    );
    if (
      !matched.some(([id, c]) => (c.started && c.outcome === undefined) || !committed.has(id)) ||
      matched.every(([id, c]) => {
        const p = state.recovered?.[id];
        return p !== undefined && p.started === c.started && p.outcome === c.outcome;
      })
    ) {
      return continuation;
    }
  }
  return {
    ...continuation,
    state: {
      ...state,
      recovered: {
        ...state.recovered,
        ...Object.fromEntries(
          matched.map(([id, { error, name, outcome, output, started }]) => [
            id,
            {
              name,
              started,
              ...(error !== undefined && { error }),
              ...(outcome !== undefined && { outcome }),
              ...(output !== undefined && { output }),
            },
          ]),
        ),
      },
    } satisfies DurableContinuationState,
  };
}

export const durableContinuationRecoveryHooks: ContinuationTransitionHooks = {
  kind: BUILTIN_DURABLE_CONTINUATION_KIND,
  recoverInterrupted: recoverDurableInterrupted,
  resumeBatch: resumeDurableBatch,
};
