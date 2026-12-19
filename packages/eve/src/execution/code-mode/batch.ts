import { asSchema, type ToolCallPart, type ToolResultPart } from "ai";

import { stepCatalog, type HarnessStack } from "#definitions/harness/stack.js";
import * as cd from "#execution/core/continuation-driver.js";
import * as hitl from "#execution/core/hitl-handlers.js";
import { stepSourceOf, type SessionStore, type StepRuntime } from "#execution/core/step-session.js";
import * as TR from "#execution/core/tool-registration.js";
import { frameworkToolNames } from "#execution/model-port/call/tools.js";
import { createPresentedRuntimeActionRequestFromToolCall } from "#execution/tool-port/action-presentation.js";
import * as CE from "#execution/tool-port/call-executor.js";
import { checkToolCallInput } from "#execution/tool-port/tool-call-io.js";
import { scheduleBatchIfConfigured } from "#execution/tool-port/tool-scheduling.js";
import { TOOL_EXECUTION_DENIED_MESSAGE } from "#harness/approval-outcome.js";
import { toJsonValue } from "#harness/call-facts.js";
import { approvedClearance } from "#harness/clearance.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { interruptedCallResult, type InterruptedCall } from "#harness/interrupted-attempt.js";
import { interruptCalls, requestCall, startCall } from "#harness/session-machine/calls.js";
import type {
  ContinuationTransitionHooks,
  StoppedBatchCall,
} from "#harness/session-machine/transitions.js";
import { batchContinuations, type Batch, type SessionView } from "#harness/session-machine/view.js";
import { decideApproval, isRunnableTool } from "#harness/tools.js";
import { throwIfTurnAborted } from "#harness/turn-cancellation.js";
import * as DT from "#hosts/fenced/durable-tools.js";
import type { ToolContinuation } from "#kernel/continuation.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import { SUPERSEDED_BY_MESSAGE } from "#protocol/session-projection/reader.js";
import { toErrorMessage } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import type { ToolDefinition } from "#tools/definition.js";
import { toModelSchema } from "#tools/schema.js";

export const BUILTIN_DURABLE_CONTINUATION_KIND = DT.BUILTIN_DURABLE_CONTINUATION_KIND;

export class DurableBatchTimeoutError extends Error {
  readonly code = "DURABLE_BATCH_TIMEOUT";
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super(`Program timed out after ${String(timeoutMs)} ms.`);
    this.name = "DurableBatchTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

type CallRef = {
  readonly callId: string;
  readonly id: string;
  readonly input: JsonValue;
  readonly name: string;
};
type PendingBatch = {
  readonly batchId: string;
  readonly calls: readonly CallRef[];
  readonly settled: Readonly<Record<string, TR.DurableToolOutcome>>;
};
type BatchOutcomes = {
  readonly batchId: string;
  readonly calls: readonly CallRef[];
  readonly outcomes: readonly TR.DurableToolOutcome[];
  readonly unvalidatedIndices?: readonly number[];
};
type RecoveredCall = {
  readonly error?: string;
  readonly name: string;
  readonly outcome?: string;
  readonly output?: JsonValue;
  readonly started: boolean;
};
type BatchState = DT.ResumableContinuationRecord & {
  readonly admittedAgentCalls?: readonly string[];
  readonly pendingBatch?: PendingBatch;
  readonly pendingBatchOutcomes?: BatchOutcomes;
  readonly recovered?: Readonly<Record<string, RecoveredCall>>;
};

export const durableChildCallId = (parent: string, batch: string, req: string) =>
  `${parent}/${encodeURIComponent(batch)}/${encodeURIComponent(req)}`;

export const isDurableChildCall = (parent: string, id: string): boolean => {
  const slash = id.startsWith(`${parent}/`) ? id.indexOf("/", parent.length + 1) : -1;
  return slash >= 0 && id.indexOf("/", slash + 1) === -1;
};

export const durableContinuationsOf = (turn: Pick<SessionView["turn"], "batches">) =>
  batchContinuations(turn.batches).filter((e) => e.kind === BUILTIN_DURABLE_CONTINUATION_KIND);

export const readDurableState = (entry: ToolContinuation) =>
  DT.readResumableContinuationState(entry) as BatchState | undefined;

const fail = (
  code: string,
  message: string,
  outcome?: "abandoned" | "failed" | "interrupted" | "rejected",
): TR.DurableToolOutcome => ({ code, message, ok: false, ...(outcome && { outcome }) });

const NOT_RUN = fail("INTERRUPTED", "This call did not run.", "interrupted");

export function outcomeFromPart(
  output: ToolResultPart["output"],
  raw?: unknown,
): TR.DurableToolOutcome {
  if (output.type === "execution-denied")
    return fail("DENIED", output.reason ?? TOOL_EXECUTION_DENIED_MESSAGE, "rejected");
  if (output.type === "error-text" || output.type === "error-json") {
    const v = output.value;
    const msg =
      typeof v === "string"
        ? v
        : isObject(v) && typeof v.message === "string"
          ? v.message
          : JSON.stringify(v);
    return fail("TOOL_ERROR", msg, "failed");
  }
  return {
    ok: true,
    value:
      raw !== undefined
        ? toJsonValue(raw)
        : output.type === "text" || output.type === "json"
          ? (output.value as JsonValue)
          : toJsonValue(output.value),
  };
}

export function outcomeFromInterrupted(
  call: InterruptedCall | undefined,
  opts?: { readonly approved?: boolean },
): TR.DurableToolOutcome {
  if (call?.outcome === "completed" && call.output !== undefined)
    return { ok: true, value: call.output };
  const o = call?.outcome;
  if (o === "failed" || o === "rejected")
    return fail(
      o === "rejected" ? "DENIED" : "TOOL_ERROR",
      call?.error ?? interruptedCallResult(call),
      o,
    );
  return fail("INTERRUPTED", interruptedCallResult(call, opts), "abandoned");
}

export function resumeDurableBatch(
  continuation: ToolContinuation,
  batch: Batch,
  stoppedCallOf?: (callId: string) => StoppedBatchCall,
): ToolContinuation {
  const state = readDurableState(continuation);
  const pending = state?.pendingBatch;
  if (!state || !pending) return continuation;
  const unvalidated: number[] = [];
  const outcomes = pending.calls.map((e, i) => {
    const pre = Object.hasOwn(pending.settled, String(i)) ? pending.settled[String(i)] : undefined;
    const w = batch.work[e.callId];
    const s = w?.phase.kind === "settled" ? undefined : stoppedCallOf?.(e.callId);
    const out =
      pre ??
      (w?.phase.kind === "settled"
        ? outcomeFromPart(w.phase.result)
        : s && (s.call !== undefined || s.approved !== undefined)
          ? outcomeFromInterrupted(s.call, { approved: s.approved })
          : fail("INTERRUPTED", s?.message ?? "This call did not run.", "interrupted"));
    if (!pre && out.ok) unvalidated.push(i);
    return out;
  });
  const { pendingBatch: _p, recovered: _r, ...rest } = state;
  const { waiting: _w, ...unparked } = continuation;
  const pendingBatchOutcomes: BatchOutcomes = {
    batchId: pending.batchId,
    calls: pending.calls,
    outcomes,
    ...(unvalidated.length > 0 && { unvalidatedIndices: unvalidated }),
  };
  return { ...unparked, state: { ...rest, pendingBatchOutcomes } satisfies BatchState };
}

export function recoverDurableInterrupted(
  continuation: ToolContinuation,
  calls: ReadonlyMap<string, InterruptedCall>,
  options?: { readonly fullProjection?: true },
): ToolContinuation {
  const state = readDurableState(continuation);
  const matched = state
    ? [...calls].filter(([id]) => isDurableChildCall(continuation.callId, id))
    : [];
  if (!state || !matched.length) return continuation;
  if (
    options?.fullProjection &&
    !matched.some(([, c]) => c.started && c.outcome === undefined) &&
    matched.every(
      ([id, c]) =>
        state.recovered?.[id]?.started === c.started &&
        state.recovered?.[id]?.outcome === c.outcome,
    )
  ) {
    return continuation;
  }
  const recovered = Object.fromEntries(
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
  );
  return {
    ...continuation,
    state: { ...state, recovered: { ...state.recovered, ...recovered } } satisfies BatchState,
  };
}

export const durableContinuationRecoveryHooks: ContinuationTransitionHooks = {
  kind: BUILTIN_DURABLE_CONTINUATION_KIND,
  recoverInterrupted: recoverDurableInterrupted,
  resumeBatch: resumeDurableBatch,
};

async function startParent(
  rt: StepRuntime,
  store: SessionStore,
  callId: string,
  def: HarnessToolDefinition | undefined,
  input: JsonValue,
) {
  if (!def || store.view().projection.view.calls[callId]?.status !== "requested") return;
  const c =
    approvedClearance(store.view().projection.view, callId) ??
    (await decideApproval(def, { abortSignal: rt.config.abortSignal, callId, input })).clearance;
  if (c) await store.publish(startCall(c));
}

async function loadCatalog(
  env: DT.ResumableStepEnv,
  excluded: ReadonlySet<string>,
): Promise<StepCatalog> {
  const base = env.catalog ?? (await stepCatalog(stepSourceOf(env.runtime, env.store)));
  const catalog = !env.catalog && excluded.size > 0 ? base.narrow(excluded) : base;
  env.runtime.setFrameworkTools(frameworkToolNames(catalog));
  return catalog;
}

function collectPendingCalls(
  store: SessionStore,
  raw: DT.ResumableContinuationRecord,
): readonly TR.DurableBatchCallRecord[] {
  const { pendingBatch: pb, pendingBatchOutcomes: po } = raw as BatchState;
  if (po) return po.calls.map((c, i) => ({ ...c, outcome: po.outcomes[i]! }));
  if (!pb) return [];
  const table = store.view().projection.view.calls;
  return pb.calls.map((c, i) => {
    const row = table[c.callId];
    return {
      ...c,
      outcome:
        pb.settled[String(i)] ??
        (row?.status === "settled"
          ? outcomeFromInterrupted({
              ...(row.error && { error: row.error.message }),
              name: row.capability.name,
              outcome: row.outcome,
              ...(row.output !== undefined && { output: row.output }),
              started: true,
            })
          : fail("INTERRUPTED", DT.DURABLE_CALL_CANCELLED, "abandoned")),
    };
  });
}

function batchContextHelpers(env: DT.ResumableStepEnv): Partial<TR.ResumableToolContext> {
  const excluded = new Set(env.state.excludedTools ?? []);
  let cached: StepCatalog | undefined;
  return {
    runOpenTool: async (name, input) => {
      if (excluded.has(name)) throw new Error(`"${name}" is not available in this call.`);
      const catalog = (cached ??= await loadCatalog(env, excluded));
      const entry = catalog.get(name);
      if (!entry || !isRunnableTool(entry)) return undefined;
      if (entry.approval !== undefined)
        throw new Error(`"${name}" requires approval and cannot run inline.`);
      return {
        value: toJsonValue(
          await entry.execute(input ?? {}, {
            abortSignal: env.runtime.config.abortSignal,
            ctx: env.runtime.ctx,
            messages: [],
            toolCallId: env.callId,
            toolDirectory: catalog.directory,
          }),
        ),
      };
    },
    toolPolicy: (name) =>
      excluded.has(name)
        ? "excluded"
        : (cached ?? env.catalog)?.get(name)?.approval !== undefined &&
            isRunnableTool((cached ?? env.catalog)!.get(name)!)
          ? "gated"
          : "open",
  };
}

async function runCallToolsBatch(
  env: DT.ResumableStepEnv,
  wait: Extract<TR.ToolWait, { readonly callTools: readonly TR.DurableToolRequest[] }>,
): Promise<DT.ResumableWaitResult> {
  const { callId, definition, runtime, store } = env;
  const state = env.state as BatchState;
  const batchId = `batch:${state.round ?? 0}`;
  const requests = wait.callTools;
  const opts = wait.options;
  const reg = definition && TR.registrationOf(definition);
  const admission = reg?.kind === "durable" ? reg.admission : undefined;
  const { abortSignal: signal, steeringSignal } = runtime.config;
  const steered = () => env.onSteer === "cancel" && steeringSignal?.aborted === true;
  const excluded = new Set(state.excludedTools ?? []);

  const validateOut = async (
    cat: StepCatalog,
    req: TR.DurableToolRequest,
    out: TR.DurableToolOutcome,
  ) => {
    if (!out.ok) return out;
    const entry = cat.callable.get(req.name) ?? cat.get(req.name);
    const schema =
      entry?.outputSchema ??
      (await admission?.resolveOutputSchema?.(cat, req.name, entry, out.value));
    const checked = schema
      ? await asSchema(toModelSchema(schema, "output")).validate?.(out.value)
      : undefined;
    return !checked || checked.success
      ? out
      : fail(
          "INVALID_OUTPUT",
          `InvalidToolOutput: "${req.name}" returned a value that doesn't match its output schema: ${toErrorMessage(checked.error)}`,
        );
  };

  if (state.pendingBatchOutcomes) {
    let { outcomes } = state.pendingBatchOutcomes;
    if (state.pendingBatchOutcomes.unvalidatedIndices?.length) {
      const cat = await loadCatalog(env, excluded);
      const check = new Set(state.pendingBatchOutcomes.unvalidatedIndices);
      outcomes = await Promise.all(
        state.pendingBatchOutcomes.calls.map((c, i) =>
          check.has(i)
            ? validateOut(cat, requests[i] ?? { ...c, kind: "call" }, outcomes[i]!)
            : outcomes[i]!,
        ),
      );
    }
    await env.persist(undefined, {
      pendingBatch: undefined,
      pendingBatchOutcomes: undefined,
      recovered: undefined,
    });
    return { event: { kind: "tools", outcomes }, kind: "event" };
  }

  const seen = new Set<string>();
  for (const r of requests) {
    if (seen.has(r.id))
      throw new Error(`Duplicate request id "${r.id}" in durable tool batch "${batchId}".`);
    seen.add(r.id);
  }
  if (!requests.length) return { event: { kind: "tools", outcomes: [] }, kind: "event" };

  const admittedAgents = new Set(state.admittedAgentCalls ?? []);
  const catalog = await loadCatalog(env, excluded);
  await startParent(runtime, store, callId, definition, state.input);
  const event = state.event ?? store.position();
  const results = new Map<number, TR.DurableToolOutcome>();
  const admitted: {
    readonly callId: string;
    readonly entry: HarnessToolDefinition;
    readonly index: number;
    readonly input: JsonObject;
    readonly toolName: string;
  }[] = [];
  const entryByName = new Map<string, HarnessToolDefinition>();
  const callsView = () => store.view().projection.view.calls;
  const interruptIds: string[] = [];

  for (let index = 0; index < requests.length; index += 1) {
    const req = requests[index]!;
    const cid = durableChildCallId(callId, batchId, req.id);
    const prev =
      state.recovered && Object.hasOwn(state.recovered, cid) ? state.recovered[cid] : undefined;
    if (prev && (prev.started || prev.outcome !== undefined)) {
      results.set(
        index,
        await validateOut(
          catalog,
          req,
          outcomeFromInterrupted({ ...prev, outcome: prev.outcome as never }),
        ),
      );
      continue;
    }
    const custom = admission?.checkEntry?.(catalog, req.name, req.input);
    let entry: HarnessToolDefinition | undefined;
    let rawInput: unknown = req.input;
    let isAgent = false;
    let outputSchema = req.outputSchema;
    if (custom !== undefined) {
      if ("issue" in custom) {
        results.set(index, fail(custom.code ?? "INVALID_TOOL", custom.issue));
        continue;
      }
      ({ entry, input: rawInput } = custom);
      isAgent = custom.isAgent === true;
      outputSchema = custom.outputSchema ?? req.outputSchema;
    } else if (req.name === SEARCH_TOOL_NAME) {
      results.set(
        index,
        fail("INVALID_TOOL", `"${req.name}" cannot be called directly; use ctx.toolDirectory.`),
      );
      continue;
    } else {
      entry = catalog.callable.get(req.name) ?? catalog.get(req.name);
      if (!entry) {
        results.set(index, fail("NOT_FOUND", `No tool named "${req.name}".`));
        continue;
      }
      if (entry.endsTurn !== undefined && entry.endsTurn !== false) {
        results.set(
          index,
          fail("UNAVAILABLE", `"${req.name}" ends the turn and cannot be called here.`),
        );
        continue;
      }
    }
    const checked = await checkToolCallInput(entry, rawInput, cid);
    if (checked.kind !== "valid") {
      results.set(
        index,
        fail(
          "INVALID_INPUT",
          checked.kind === "threw"
            ? toErrorMessage(checked.error)
            : (admission?.formatInputIssue?.(catalog, entry, checked.message) ?? checked.message),
        ),
      );
      continue;
    }
    const isCoreSub = TR.isDelegateRegistration(TR.registrationOf(entry));
    if (isCoreSub && outputSchema !== undefined) {
      results.set(
        index,
        fail(
          "INVALID_INPUT",
          `Tool "${req.name}" does not support outputSchema on core-subagent continuations.`,
        ),
      );
      continue;
    }
    const input: JsonObject = outputSchema ? { ...checked.value, outputSchema } : checked.value;
    const countsAsAgent = isAgent || (isCoreSub && input.op === undefined);
    const prevCall = callsView()[cid];
    if (steered()) {
      if (prevCall?.status === "requested") interruptIds.push(cid);
      results.set(index, NOT_RUN);
      continue;
    }
    if (!prevCall) {
      if (
        countsAsAgent &&
        opts?.maxSubagents !== undefined &&
        admittedAgents.size >= opts.maxSubagents
      ) {
        results.set(
          index,
          fail(
            "AGENT_LIMIT_REACHED",
            `EXECUTE_AGENT_LIMIT_REACHED: a program may call agents at most ${String(opts.maxSubagents)} times; "${req.name}" was not called.`,
          ),
        );
        continue;
      }
      const { action, hidden, presentationLabel } = createPresentedRuntimeActionRequestFromToolCall(
        {
          toolCall: { input, toolCallId: cid, toolName: req.name, type: "tool-call" } as never,
          tools: catalog,
        },
      );
      await store.publish(
        requestCall({ action, hidden, label: presentationLabel, owner: { callId } }),
      );
    }
    if (countsAsAgent) admittedAgents.add(cid);
    entryByName.set(req.name, entry);
    admitted.push({ callId: cid, entry, index, input, toolName: req.name });
  }

  const batchCalls: CallRef[] = requests.map((r) => ({
    callId: durableChildCallId(callId, batchId, r.id),
    id: r.id,
    input: r.input,
    name: r.name,
  }));
  const snapshotBatch = (): PendingBatch => ({
    batchId,
    calls: batchCalls,
    settled: Object.fromEntries([...results].map(([i, v]) => [String(i), v])),
  });
  const agentPatch = admittedAgents.size > 0 ? { admittedAgentCalls: [...admittedAgents] } : {};
  if (admitted.length > 0)
    await env.persist(undefined, { ...agentPatch, pendingBatch: snapshotBatch() });
  else if (admittedAgents.size > 0) await env.persist(undefined, agentPatch);

  const timeoutMs = opts?.timeoutMs;
  let batchAbort: AbortController | undefined;
  let batchTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const onOuterAbort = () => batchAbort?.abort(signal?.reason);
  if (timeoutMs !== undefined && admitted.length > 0) {
    if (timeoutMs <= 0) throw new DurableBatchTimeoutError(0);
    batchAbort = new AbortController();
    if (signal?.aborted) batchAbort.abort(signal.reason);
    else signal?.addEventListener("abort", onOuterAbort, { once: true });
    batchTimer = setTimeout(
      () => ((timedOut = true), batchAbort?.abort(new DurableBatchTimeoutError(timeoutMs))),
      timeoutMs,
    );
    (batchTimer as { unref?: () => void }).unref?.();
  }

  let executed: Awaited<ReturnType<typeof CE.executeCalls>> | undefined;
  try {
    const effSig = batchAbort?.signal ?? signal;
    const sched = scheduleBatchIfConfigured(runtime.config.harness, store, admitted);
    let batchSchedule: Awaited<typeof sched>;
    try {
      batchSchedule = effSig ? await CE.raceAbort(sched, effSig) : await sched;
    } catch (err) {
      if (effSig?.aborted || timedOut) throw err;
      for (const a of admitted) await CE.settleFailedCall(a, err, store.publish);
      await env.persist(undefined, { pendingBatch: undefined });
      throw err;
    }
    if (admitted.length > 0) {
      executed = await CE.executeCalls(admitted, {
        abortSignal: effSig,
        approvalMemory: hitl.resolveHitlHandlers(runtime.config)?.humanInputContext(store)
          .approvalMemory,
        beforeToolStart: async () => void (await runtime.config.checkpoint?.(store.session())),
        continuations: runtime.config.continuations,
        ctx: runtime.ctx,
        event,
        ...(state.excludedTools && { excludedTools: state.excludedTools }),
        maxConcurrency:
          opts?.maxConcurrency && opts.maxConcurrency > 0
            ? Math.min(32, Math.floor(opts.maxConcurrency))
            : 32,
        maxResultBytes: DT.DEFAULT_DURABLE_JOURNAL_MAX_BYTES,
        messages: store.session().history,
        mode: "evaluate",
        publish: store.publish,
        ...(batchSchedule && { schedule: batchSchedule }),
        ...(env.onSteer === "cancel" && steeringSignal && { shouldStop: steered }),
        telemetry: hitl.attemptTelemetryOf(runtime, store, callId),
        tools: hitl.withOwnOutputs({
          directory: catalog.directory,
          get: (n) => entryByName.get(n) ?? catalog.get(n),
        }),
      });
    }
  } catch (error) {
    if (error instanceof CE.BatchResultBudgetError)
      throw new DT.DurableJournalLimitError(error.actualBytes, error.limitBytes);
    if (timedOut && !signal?.aborted) throw new DurableBatchTimeoutError(timeoutMs!);
    throw error;
  } finally {
    if (batchTimer) clearTimeout(batchTimer);
    if (batchAbort) signal?.removeEventListener("abort", onOuterAbort);
  }

  throwIfTurnAborted(signal);
  if (timedOut) throw new DurableBatchTimeoutError(timeoutMs!);

  const parked = new Set<string>(
    executed
      ? [
          ...executed.asks.map((a) => a.call.callId),
          ...executed.signIns.map((s) => s.callId),
          ...executed.continuations.map((c) => c.callId),
          ...executed.workflow.map((w) => w.callId),
        ]
      : [],
  );
  if (executed) {
    const raw = new Map(executed.toolResults.map((r) => [r.toolCallId, r.output]));
    const byId = new Map(admitted.map((a) => [a.callId, a.index]));
    await Promise.all(
      [...executed.settled, ...executed.denied].map(async ({ part }) => {
        const idx = byId.get(part.toolCallId);
        if (idx !== undefined)
          results.set(
            idx,
            await validateOut(
              catalog,
              requests[idx]!,
              outcomeFromPart(part.output, raw.get(part.toolCallId)),
            ),
          );
      }),
    );
  }
  if (steered()) {
    const calls = callsView();
    for (const a of admitted)
      if (!results.has(a.index) && !parked.has(a.callId) && calls[a.callId]?.status === "requested")
        interruptIds.push(a.callId);
  }
  if (interruptIds.length) await store.publish(interruptCalls(interruptIds, SUPERSEDED_BY_MESSAGE));

  if (!parked.size || !executed) {
    await env.persist(undefined, { pendingBatch: undefined, recovered: undefined });
    return {
      event: { kind: "tools", outcomes: requests.map((_, i) => results.get(i) ?? NOT_RUN) },
      kind: "event",
    };
  }

  const orderedCalls: ToolCallPart[] = admitted
    .filter((a) => parked.has(a.callId))
    .map((a) => ({
      input: a.input,
      toolCallId: a.callId,
      toolName: a.toolName,
      type: "tool-call",
    }));
  await env.persist(
    { hookTokens: [`batch:${callId}`] },
    { pendingBatch: snapshotBatch(), recovered: undefined },
  );
  const res = await hitl.parkOrDispatchBatch(
    runtime,
    store,
    {
      event,
      ...(state.excludedTools && { excludedTools: state.excludedTools }),
      messages: [{ content: orderedCalls, role: "assistant" }],
      program: { callId },
      tools: catalog,
    },
    {
      asks: executed.asks,
      clearances: executed.clearances,
      continuations: executed.continuations,
      signIns: executed.signIns,
      workflowCalls: executed.workflow.map(({ callId: toolCallId, input, toolName }) => ({
        input,
        toolCallId,
        toolName,
      })),
    },
  );
  return {
    kind: "parked",
    stepResult:
      res.outcome.kind === "continue"
        ? { ...res, outcome: { kind: "continue", checkpoint: true } }
        : res,
  };
}

export function withStackResumableBatchContinuation(
  continuations: readonly cd.ContinuationDriver[] | undefined,
  harness: HarnessStack,
  now?: () => number,
): readonly cd.ContinuationDriver[] | undefined {
  return DT.withStackResumableContinuation(continuations, harness, now, {
    extendContext: batchContextHelpers,
    onWait: async (env, wait) => {
      if (!("callTools" in wait))
        throw new Error(`Unsupported wait kind for "${env.state.toolName}".`);
      return await runCallToolsBatch(env, wait);
    },
    pendingCancelCalls: collectPendingCalls,
  }).map((driver) =>
    driver.kind !== BUILTIN_DURABLE_CONTINUATION_KIND
      ? driver
      : {
          ...driver,
          async cancel(rt, store, callId) {
            await cd.cancelOwnedBatchDescendants(rt, store, callId, DT.DURABLE_CALL_CANCELLED);
            const cur = cd.findContinuation(store, callId, BUILTIN_DURABLE_CONTINUATION_KIND);
            const rec = cur && DT.readResumableContinuationState(cur);
            if (cur && !cur.detached && rec) {
              const cat = rt.ctx ? await stepCatalog(stepSourceOf(rt, store)) : undefined;
              await startParent(
                rt,
                store,
                callId,
                cat?.resolve({ input: rec.input, toolName: rec.toolName })?.definition,
                rec.input,
              );
            }
            await driver.cancel(rt, store, callId);
          },
          inspect(rt, store) {
            const owned = new Set(
              store.view().turn.batches.flatMap((b) => (b.owner ? [b.owner] : [])),
            );
            const base = DT.inspectHooked(store, BUILTIN_DURABLE_CONTINUATION_KIND);
            const withChildren =
              rt.hostPorts?.host?.sessions?.inspectChildWaits?.(rt, store, base) ?? base;
            return withChildren.map((s) =>
              owned.has(s.callId)
                ? { ...s, waiting: { hookTokens: [`batch:${s.callId}`] as const } }
                : s,
            );
          },
          recoverInterrupted: recoverDurableInterrupted,
          resumeBatch: resumeDurableBatch,
        },
  );
}

export const defineBatchResumableTool = <
  TInput = unknown,
  TState extends JsonValue = JsonValue,
  TOutput = JsonValue,
>(
  config: TR.ResumableToolConfig<TInput, TState, TOutput>,
): ToolDefinition<TInput, TOutput> =>
  DT.defineResumableTool(config, { batch: true, build: withStackResumableBatchContinuation });
