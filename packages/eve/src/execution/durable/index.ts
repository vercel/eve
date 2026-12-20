import { asSchema, type ToolCallPart } from "ai";

import { stepCatalog, type HarnessStack } from "#definitions/harness/stack.js";
import {
  cancelOwnedBatchDescendants,
  type ContinuationDriver,
} from "#execution/core/continuation-driver.js";
import {
  attemptTelemetryOf,
  parkOrDispatchBatch,
  resolveHitlHandlers,
  withOwnOutputs,
} from "#execution/core/hitl-handlers.js";
import { stepSourceOf, type SessionStore, type StepRuntime } from "#execution/core/step-session.js";
import {
  registrationOf,
  type DurableBatchCallRecord,
  type DurableCancelProjection,
  type DurableCancelView,
  type DurableToolAdmission,
} from "#execution/core/tool-registration.js";
import {
  batchFingerprint,
  BUILTIN_DURABLE_CONTINUATION_KIND,
  durableChildCallId,
  durableContinuationRecoveryHooks,
  durableContinuationsOf,
  isDurableChildCall,
  matchesBatchFingerprint,
  outcomeFromInterrupted,
  outcomeFromPart,
  recoverDurableInterrupted,
  resumeDurableBatch,
  type CompletedBatchEntry,
  type DurableToolOutcome,
  type DurableToolRequest,
  type PendingBatchEntry,
  type RecoveredDurableCall,
} from "#execution/durable/continuation.js";
import { frameworkToolNames } from "#execution/model-port/call/tools.js";
import { createPresentedRuntimeActionRequestFromToolCall } from "#execution/tool-port/action-presentation.js";
import {
  BatchResultBudgetError,
  executeCalls,
  raceAbort,
  settleFailedCall,
} from "#execution/tool-port/call-executor.js";
import { scheduleBatchIfConfigured } from "#execution/tool-port/tool-scheduling.js";
import { checkToolCallInput } from "#execution/tool-port/tool-call-io.js";
import { toJsonValue } from "#harness/call-facts.js";
import { approvedClearance } from "#harness/clearance.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { interruptCalls, requestCall, startCall } from "#harness/session-machine/calls.js";
import { decideApproval, isRunnableTool } from "#harness/tools.js";
import { throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { StepResult } from "#harness/types.js";
import { inspectHooked } from "#hosts/fenced/asks.js";
import {
  createDurableTool,
  DEFAULT_DURABLE_JOURNAL_MAX_BYTES,
  DURABLE_CALL_CANCELLED,
  DurableBatchTimeoutError,
  DurableJournalLimitError,
  withStackDurableContinuation,
  type CoreDurableToolBody,
  type CoreDurableToolContext,
  type DurableBatchPlugin,
  type DurableCursor,
  type DurableToolAskOutcome,
  type DurableToolBatchContext,
  type DurableToolBody,
  type DurableToolCallBatchOptions,
  type DurableToolConfig,
  type DurableToolContext,
  type DurableToolQuestion,
} from "#hosts/fenced/durable-tools.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import { SUPERSEDED_BY_MESSAGE } from "#protocol/session-projection/reader.js";
import { toErrorMessage } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import type { ToolDefinition } from "#tools/definition.js";
import { toModelSchema } from "#tools/schema.js";

const DEFAULT_DURABLE_MAX_CONCURRENCY = 32;

export class DurableToolOutputError extends Error {
  readonly output: JsonValue;
  constructor(output: JsonValue, message = "Durable tool failed.") {
    super(message);
    this.name = "DurableToolOutputError";
    this.output = output;
  }
}

export {
  BUILTIN_DURABLE_CONTINUATION_KIND,
  DEFAULT_DURABLE_JOURNAL_MAX_BYTES,
  durableChildCallId,
  durableContinuationRecoveryHooks,
  durableContinuationsOf,
  DurableBatchTimeoutError,
  DurableJournalLimitError,
  isDurableChildCall,
  type CoreDurableToolBody,
  type CoreDurableToolContext,
  type DurableBatchCallRecord,
  type DurableCancelProjection,
  type DurableCancelView,
  type DurableCursor,
  type DurableToolAskOutcome,
  type DurableToolBatchContext,
  type DurableToolBody,
  type DurableToolCallBatchOptions,
  type DurableToolConfig,
  type DurableToolContext,
  type DurableToolOutcome,
  type DurableToolQuestion,
  type DurableToolRequest,
};

const fail = (
  code: string,
  message: string,
  outcome?: "failed" | "interrupted",
): DurableToolOutcome => ({ code, message, ok: false, ...(outcome !== undefined && { outcome }) });
const NOT_RUN = fail("INTERRUPTED", "This call did not run.", "interrupted");
const diverged = (name: string) =>
  `EXECUTE_REPLAY_DIVERGED: after an interruption the program made a different call than before, so "${name}" was not called. Programs must make the same calls when they run again.`;

async function startParent(
  runtime: StepRuntime,
  store: SessionStore,
  callId: string,
  def: HarnessToolDefinition | undefined,
  input: JsonValue,
): Promise<void> {
  if (!def || store.view().projection.view.calls[callId]?.status !== "requested") return;
  const c =
    approvedClearance(store.view().projection.view, callId) ??
    (await decideApproval(def, { abortSignal: runtime.config.abortSignal, callId, input }))
      .clearance;
  if (c !== undefined) await store.publish(startCall(c));
}

function resolveBatchEntry(
  catalog: StepCatalog,
  admission: DurableToolAdmission | undefined,
  req: DurableToolRequest,
):
  | { readonly outcome: DurableToolOutcome }
  | {
      readonly entry: HarnessToolDefinition;
      readonly input: unknown;
      readonly isAgent: boolean;
      readonly outputSchema: JsonObject | undefined;
    } {
  const custom = admission?.checkEntry?.(catalog, req.name, req.input);
  if (custom !== undefined) {
    return "issue" in custom
      ? { outcome: fail(custom.code ?? "INVALID_TOOL", custom.issue) }
      : {
          entry: custom.entry,
          input: custom.input,
          isAgent: custom.isAgent === true,
          outputSchema: custom.outputSchema ?? req.outputSchema,
        };
  }
  if (req.name === SEARCH_TOOL_NAME) {
    return {
      outcome: fail(
        "INVALID_TOOL",
        `"${req.name}" cannot be called directly; use ctx.toolDirectory.`,
      ),
    };
  }
  const entry = catalog.callable.get(req.name) ?? catalog.get(req.name);
  if (!entry) return { outcome: fail("NOT_FOUND", `No tool named "${req.name}".`) };
  if (entry.endsTurn !== undefined && entry.endsTurn !== false) {
    return {
      outcome: fail("UNAVAILABLE", `"${req.name}" ends the turn and cannot be called here.`),
    };
  }
  return { entry, input: req.input, isAgent: false, outputSchema: req.outputSchema };
}

const durableBatchPlugin: DurableBatchPlugin = {
  cancelDescendants: (runtime, store, callId) =>
    cancelOwnedBatchDescendants(runtime, store, callId, DURABLE_CALL_CANCELLED),
  createCallTools(env) {
    const { callId, definition, extra, runtime, state, store } = env;
    const reg = definition && registrationOf(definition);
    const admission = reg?.kind === "durable" && reg.mode === "full" ? reg.admission : undefined;
    const { abortSignal: signal, steeringSignal } = runtime.config;
    const cancelOnSteer = env.onSteer === "cancel";
    const steered = () => cancelOnSteer && steeringSignal?.aborted === true;
    const excludedSet = new Set(state.excludedTools ?? []);
    const completedBatches: Record<string, CompletedBatchEntry> = isObject(extra.completedBatches)
      ? { ...(extra.completedBatches as Record<string, CompletedBatchEntry>) }
      : {};
    const admittedAgentCalls = new Set<string>(
      Array.isArray(extra.admittedAgentCalls)
        ? extra.admittedAgentCalls.filter((id): id is string => typeof id === "string")
        : [],
    );
    let cachedCatalog: StepCatalog | undefined;

    const loadCatalog = async (): Promise<StepCatalog> => {
      if (cachedCatalog) return cachedCatalog;
      const base = env.catalog ?? (await stepCatalog(stepSourceOf(runtime, store)));
      cachedCatalog = !env.catalog && excludedSet.size > 0 ? base.narrow(excludedSet) : base;
      runtime.setFrameworkTools(frameworkToolNames(cachedCatalog));
      return cachedCatalog;
    };

    const validateOutcome = async (
      catalog: StepCatalog,
      req: DurableToolRequest,
      outcome: DurableToolOutcome,
    ): Promise<DurableToolOutcome> => {
      if (!outcome.ok) return outcome;
      const entry = catalog.callable.get(req.name) ?? catalog.get(req.name);
      const schema =
        entry?.outputSchema ??
        (await admission?.resolveOutputSchema?.(catalog, req.name, entry, outcome.value));
      if (schema === undefined) return outcome;
      const checked = await asSchema(toModelSchema(schema, "output")).validate?.(outcome.value);
      return checked === undefined || checked.success
        ? outcome
        : fail(
            "INVALID_OUTPUT",
            `InvalidToolOutput: "${req.name}" returned a value that doesn't match its output schema: ${toErrorMessage(checked.error)}`,
          );
    };

    const commitBatch = async (
      batchId: string,
      entry: CompletedBatchEntry,
      clearRecovered = false,
    ) => {
      completedBatches[batchId] = entry;
      if (admittedAgentCalls.size > 0) extra.admittedAgentCalls = [...admittedAgentCalls];
      delete extra.pendingBatch;
      if (clearRecovered) delete extra.recovered;
      extra.completedBatches = { ...completedBatches };
      await env.persist();
    };

    const savePending = (
      batchId: string,
      calls: PendingBatchEntry["calls"],
      fingerprint: string,
      results: ReadonlyMap<number, DurableToolOutcome>,
      clearRecovered = false,
    ) => {
      if (admittedAgentCalls.size > 0) extra.admittedAgentCalls = [...admittedAgentCalls];
      extra.pendingBatch = {
        batchId,
        calls,
        fingerprint,
        settled: Object.fromEntries([...results].map(([i, v]) => [String(i), v])),
      } satisfies PendingBatchEntry;
      if (clearRecovered) delete extra.recovered;
    };

    const callTools = async (
      batchId: string,
      requests: readonly DurableToolRequest[],
      batchOptions?: DurableToolCallBatchOptions,
    ): Promise<readonly DurableToolOutcome[]> => {
      const seen = new Set<string>();
      for (const req of requests) {
        if (seen.has(req.id))
          throw new Error(`Duplicate request id "${req.id}" in durable tool batch "${batchId}".`);
        seen.add(req.id);
      }
      if (env.stopped()) return env.stop();
      const leaveBatch = env.enterBatch();
      if (leaveBatch === "step")
        throw new Error("ctx.callTools() cannot be called while a ctx.step() is in flight.");
      if (leaveBatch === "batch")
        throw new Error(
          "ctx.callTools() cannot be called concurrently; pass multiple requests to a single ctx.callTools() call instead.",
        );
      try {
        const fp = batchFingerprint(requests);
        const existing = Object.hasOwn(completedBatches, batchId)
          ? completedBatches[batchId]
          : undefined;
        if (existing) {
          if (
            existing.compacted ||
            !matchesBatchFingerprint(existing.fingerprint, requests, fp) ||
            !existing.outcomes
          ) {
            throw new Error(`Durable tool replay mismatch for batch "${batchId}".`);
          }
          if (existing.scheduleError !== undefined) {
            const replayed = new Error(existing.scheduleError);
            if (existing.scheduleErrorName !== undefined)
              replayed.name = existing.scheduleErrorName;
            if (existing.scheduleErrorCode !== undefined) {
              Object.assign(replayed, { code: existing.scheduleErrorCode });
            }
            throw replayed;
          }
          if (existing.validated) return existing.outcomes;
          const catalog = await loadCatalog();
          if (env.stopped()) return env.stop();
          const toValidate = existing.unvalidatedIndices && new Set(existing.unvalidatedIndices);
          const outcomes = await Promise.all(
            requests.map((r, i) =>
              !toValidate || toValidate.has(i)
                ? validateOutcome(catalog, r, existing.outcomes![i]!)
                : Promise.resolve(existing.outcomes![i]!),
            ),
          );
          if (env.stopped()) return env.stop();
          const { unvalidatedIndices: _dropped, ...rest } = existing;
          await commitBatch(batchId, { ...rest, outcomes, validated: true });
          return outcomes;
        }
        if (batchOptions?.timeoutMs !== undefined && batchOptions.timeoutMs <= 0) {
          throw new DurableBatchTimeoutError(0);
        }
        const pending = isObject(extra.pendingBatch)
          ? (extra.pendingBatch as PendingBatchEntry)
          : undefined;
        if (
          pending &&
          (pending.batchId !== batchId ||
            !matchesBatchFingerprint(pending.fingerprint, requests, fp))
        ) {
          throw new Error(`Durable tool replay mismatch for batch "${batchId}".`);
        }
        if (requests.length === 0) {
          await commitBatch(batchId, { calls: [], fingerprint: fp, outcomes: [], validated: true });
          return [];
        }

        const catalog = await loadCatalog();
        if (env.stopped()) return env.stop();
        await startParent(runtime, store, callId, definition, state.input);
        if (env.stopped()) return env.stop();
        const event = state.event ?? store.position();
        const recovered = isObject(extra.recovered)
          ? (extra.recovered as Readonly<Record<string, RecoveredDurableCall>>)
          : undefined;
        const results = new Map<number, DurableToolOutcome>();

        type PreparedBatchItem =
          | { readonly index: number; readonly outcome: DurableToolOutcome }
          | {
              readonly childCallId: string;
              readonly entry: HarnessToolDefinition;
              readonly index: number;
              readonly isAgent: boolean;
              readonly toolInput: JsonObject;
              readonly toolName: string;
            };

        const prepared: PreparedBatchItem[] = await Promise.all(
          requests.map(async (req, index): Promise<PreparedBatchItem> => {
            const childCallId = durableChildCallId(callId, batchId, req.id);
            const prev =
              recovered && Object.hasOwn(recovered, childCallId)
                ? recovered[childCallId]
                : undefined;
            if (prev && (prev.started || prev.outcome !== undefined)) {
              const out =
                prev.name !== "" && prev.name !== req.name
                  ? fail("REPLAY_DIVERGED", diverged(req.name), "failed")
                  : outcomeFromInterrupted({ ...prev, outcome: prev.outcome as never });
              return { index, outcome: await validateOutcome(catalog, req, out) };
            }
            const resolved = resolveBatchEntry(catalog, admission, req);
            if ("outcome" in resolved) return { index, outcome: resolved.outcome };
            const checked = await checkToolCallInput(resolved.entry, resolved.input, childCallId);
            if (checked.kind !== "valid") {
              const msg =
                checked.kind === "threw"
                  ? toErrorMessage(checked.error)
                  : (admission?.formatInputIssue?.(catalog, resolved.entry, checked.message) ??
                    checked.message);
              return { index, outcome: fail("INVALID_INPUT", msg) };
            }
            const isCoreSub = registrationOf(resolved.entry)?.kind === "delegate";
            if (isCoreSub && resolved.outputSchema !== undefined) {
              return {
                index,
                outcome: fail(
                  "INVALID_INPUT",
                  `Tool "${req.name}" does not support outputSchema on core-subagent continuations.`,
                ),
              };
            }
            const toolInput: JsonObject =
              resolved.outputSchema !== undefined
                ? { ...checked.value, outputSchema: resolved.outputSchema }
                : checked.value;
            return {
              childCallId,
              entry: resolved.entry,
              index,
              isAgent: resolved.isAgent || (isCoreSub && toolInput.op === undefined),
              toolInput,
              toolName: req.name,
            };
          }),
        );

        const admitted: {
          readonly childCallId: string;
          readonly index: number;
          readonly toolCall: ToolCallPart;
          readonly toolInput: JsonObject;
          readonly toolName: string;
        }[] = [];
        const entryByName = new Map<string, HarnessToolDefinition>();
        const callsView = () => store.view().projection.view.calls;
        const interruptIds: string[] = [];

        for (const item of prepared) {
          if ("outcome" in item) {
            results.set(item.index, item.outcome);
            continue;
          }
          const toolCall: ToolCallPart = {
            input: item.toolInput,
            toolCallId: item.childCallId,
            toolName: item.toolName,
            type: "tool-call",
          };
          const prevCall = callsView()[item.childCallId];
          if (steered()) {
            if (prevCall?.status === "requested") interruptIds.push(item.childCallId);
            results.set(item.index, NOT_RUN);
            continue;
          }
          if (prevCall) {
            if (prevCall.capability.name !== item.toolName || prevCall.status !== "requested") {
              results.set(item.index, fail("REPLAY_DIVERGED", diverged(item.toolName), "failed"));
              continue;
            }
            if (item.isAgent) admittedAgentCalls.add(item.childCallId);
          } else {
            if (item.isAgent && batchOptions?.maxSubagents !== undefined) {
              if (admittedAgentCalls.size >= batchOptions.maxSubagents) {
                results.set(
                  item.index,
                  fail(
                    "AGENT_LIMIT_REACHED",
                    `EXECUTE_AGENT_LIMIT_REACHED: a program may call agents at most ${String(batchOptions.maxSubagents)} times; "${item.toolName}" was not called.`,
                  ),
                );
                continue;
              }
              admittedAgentCalls.add(item.childCallId);
            }
            const { action, hidden, presentationLabel } =
              createPresentedRuntimeActionRequestFromToolCall({
                toolCall: toolCall as never,
                tools: catalog,
              });
            await store.publish(
              requestCall({ action, hidden, label: presentationLabel, owner: { callId } }),
            );
          }
          entryByName.set(item.toolName, item.entry);
          admitted.push({ ...item, toolCall });
        }

        if (env.stopped()) return env.stop();
        const batchCalls = requests.map((r) => ({
          callId: durableChildCallId(callId, batchId, r.id),
          id: r.id,
          input: r.input,
          name: r.name,
        }));
        const maxConcurrency =
          batchOptions?.maxConcurrency && batchOptions.maxConcurrency > 0
            ? Math.min(DEFAULT_DURABLE_MAX_CONCURRENCY, Math.floor(batchOptions.maxConcurrency))
            : DEFAULT_DURABLE_MAX_CONCURRENCY;
        if (admitted.length > 0) {
          savePending(batchId, batchCalls, fp, results);
          await env.persist();
          if (env.stopped()) return env.stop();
        }
        const timeoutMs = batchOptions?.timeoutMs;
        let batchAbort: AbortController | undefined;
        let batchTimer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        const onOuterAbort = () => batchAbort?.abort(signal?.reason);
        if (timeoutMs !== undefined && admitted.length > 0) {
          if (timeoutMs <= 0) throw new DurableBatchTimeoutError(0);
          batchAbort = new AbortController();
          if (signal?.aborted) batchAbort.abort(signal.reason);
          else signal?.addEventListener("abort", onOuterAbort, { once: true });
          batchTimer = setTimeout(() => {
            timedOut = true;
            batchAbort?.abort(new DurableBatchTimeoutError(timeoutMs));
          }, timeoutMs);
          if (typeof batchTimer === "object" && batchTimer !== null && "unref" in batchTimer) {
            (batchTimer as { unref?: () => void }).unref?.();
          }
        }
        let executed: Awaited<ReturnType<typeof executeCalls>> | undefined;
        try {
          const effectiveSignal = batchAbort?.signal ?? signal;
          const admittedCalls = admitted.map((a) => ({
            callId: a.childCallId,
            input: a.toolInput,
            toolName: a.toolName,
          }));
          const schedulePromise = scheduleBatchIfConfigured(
            runtime.config.harness,
            store,
            admittedCalls,
          );
          let batchSchedule: Awaited<typeof schedulePromise>;
          try {
            batchSchedule =
              effectiveSignal === undefined
                ? await schedulePromise
                : await raceAbort(schedulePromise, effectiveSignal);
          } catch (scheduleError) {
            if (effectiveSignal?.aborted || timedOut) throw scheduleError;
            const msg =
              scheduleError instanceof Error ? scheduleError.message : String(scheduleError);
            for (const a of admitted) {
              await settleFailedCall(
                { callId: a.childCallId, toolName: a.toolName },
                scheduleError,
                store.publish,
              );
              results.set(a.index, {
                code: "SCHEDULE_FAILED",
                message: msg,
                ok: false,
                outcome: "failed",
              });
            }
            if (interruptIds.length > 0) {
              await store.publish(interruptCalls(interruptIds, SUPERSEDED_BY_MESSAGE));
            }
            const outcomes = requests.map((_, i) => results.get(i) ?? NOT_RUN);
            await commitBatch(
              batchId,
              {
                calls: batchCalls,
                fingerprint: fp,
                outcomes,
                scheduleError: msg,
                ...(scheduleError instanceof Error &&
                  scheduleError.name !== "Error" && { scheduleErrorName: scheduleError.name }),
                ...(typeof (scheduleError as { readonly code?: unknown })?.code === "string" && {
                  scheduleErrorCode: (scheduleError as { readonly code: string }).code,
                }),
                validated: true,
              },
              true,
            );
            throw scheduleError;
          }
          executed =
            admittedCalls.length === 0
              ? undefined
              : await executeCalls(admittedCalls, {
                  abortSignal: batchAbort?.signal ?? signal,
                  allowTaskPromotion: false,
                  approvalMemory: resolveHitlHandlers(runtime.config)?.humanInputContext(store)
                    .approvalMemory,
                  beforeToolStart: async () => {
                    await runtime.config.checkpoint?.(store.session());
                  },
                  continuations: runtime.config.continuations,
                  ctx: runtime.ctx,
                  event,
                  ...(state.excludedTools !== undefined && {
                    excludedTools: state.excludedTools,
                  }),
                  maxConcurrency,
                  maxResultBytes: DEFAULT_DURABLE_JOURNAL_MAX_BYTES,
                  messages: store.session().history,
                  mode: "evaluate",
                  publish: store.publish,
                  ...(batchSchedule !== undefined && { schedule: batchSchedule }),
                  ...(cancelOnSteer && steeringSignal !== undefined && { shouldStop: steered }),
                  telemetry: attemptTelemetryOf(runtime, store, callId),
                  tools: withOwnOutputs({
                    directory: catalog.directory,
                    get: (n) => entryByName.get(n) ?? catalog.get(n),
                  }),
                });
        } catch (error) {
          if (error instanceof BatchResultBudgetError) {
            throw new DurableJournalLimitError(error.actualBytes, error.limitBytes);
          }
          if (timedOut && !signal?.aborted) {
            throw new DurableBatchTimeoutError(timeoutMs!);
          }
          throw error;
        } finally {
          if (batchTimer !== undefined) clearTimeout(batchTimer);
          if (batchAbort !== undefined) signal?.removeEventListener("abort", onOuterAbort);
        }

        throwIfTurnAborted(signal);
        if (timedOut) throw new DurableBatchTimeoutError(timeoutMs!);

        const parkedIds = new Set<string>(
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
          const rawById = new Map(executed.toolResults.map((r) => [r.toolCallId, r.output]));
          const idxById = new Map(admitted.map((a) => [a.childCallId, a.index]));
          await Promise.all(
            [...executed.settled, ...executed.denied].map(async ({ part }) => {
              const idx = idxById.get(part.toolCallId);
              if (idx === undefined) return;
              results.set(
                idx,
                await validateOutcome(
                  catalog,
                  requests[idx]!,
                  outcomeFromPart(part.output, rawById.get(part.toolCallId)),
                ),
              );
            }),
          );
        }

        if (steered()) {
          const calls = callsView();
          for (const a of admitted) {
            if (
              !results.has(a.index) &&
              !parkedIds.has(a.childCallId) &&
              calls[a.childCallId]?.status === "requested"
            )
              interruptIds.push(a.childCallId);
          }
        }
        if (interruptIds.length > 0)
          await store.publish(interruptCalls(interruptIds, SUPERSEDED_BY_MESSAGE));

        if (parkedIds.size === 0 || !executed) {
          const outcomes = requests.map((_, i) => results.get(i) ?? NOT_RUN);
          await commitBatch(
            batchId,
            { calls: batchCalls, fingerprint: fp, outcomes, validated: true },
            true,
          );
          return outcomes;
        }

        savePending(batchId, batchCalls, fp, results, true);
        const orderedCalls = admitted
          .filter((a) => parkedIds.has(a.childCallId))
          .map((a) => a.toolCall);

        return env.park(async (): Promise<StepResult> => {
          await env.persist({ hookTokens: [`batch:${callId}`] });
          const res = await parkOrDispatchBatch(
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
              workflowCalls: executed.workflow.map(({ callId: id, input, toolName }) => ({
                input,
                toolCallId: id,
                toolName,
              })),
            },
          );
          return res.outcome.kind === "continue"
            ? { ...res, outcome: { kind: "continue", checkpoint: true } }
            : res;
        });
      } finally {
        leaveBatch();
      }
    };

    return {
      callTool: (id, name, input, o) =>
        callTools(
          `call:${id}`,
          [
            {
              id,
              input,
              kind: "call",
              name,
              ...(o?.outputSchema && { outputSchema: o.outputSchema }),
            },
          ],
          o?.maxSubagents === undefined ? undefined : { maxSubagents: o.maxSubagents },
        ).then((r) => r[0]!),
      callTools,
      cursor: {
        read: <T extends JsonValue = JsonValue>() => extra.cursor as T | undefined,
        save: async (cursor, options) => {
          if (env.stopped()) return;
          const prevExtra = { ...extra };
          const prevEntries: Record<string, CompletedBatchEntry> = {};
          extra.cursor = cursor;
          for (const id of options?.compactBatchesBefore ?? []) {
            const entry = Object.hasOwn(completedBatches, id) ? completedBatches[id] : undefined;
            if (!entry || entry.compacted) continue;
            prevEntries[id] = entry;
            completedBatches[id] = {
              calls: entry.calls.map(({ callId: cid, id: rid, name }) => ({
                callId: cid,
                id: rid,
                name,
              })),
              compacted: true,
            };
          }
          if (Object.keys(prevEntries).length > 0) extra.completedBatches = { ...completedBatches };
          try {
            await env.persist();
          } catch (error) {
            for (const key of ["cursor", "completedBatches"] as const) {
              if (Object.hasOwn(prevExtra, key)) extra[key] = prevExtra[key]!;
              else delete extra[key];
            }
            Object.assign(completedBatches, prevEntries);
            throw error;
          }
        },
      },
      fail: (output: JsonValue, message?: string): never => {
        throw new DurableToolOutputError(output, message);
      },
      runOpenTool: async (name: string, input: unknown) => {
        if (excludedSet.has(name)) {
          throw new Error(`"${name}" is not available in this call.`);
        }
        const catalog = await loadCatalog();
        const entry = catalog.get(name);
        if (entry === undefined || !isRunnableTool(entry)) return undefined;
        if (entry.approval !== undefined) {
          throw new Error(`"${name}" requires approval and cannot run inline.`);
        }
        const value = await entry.execute(input ?? {}, {
          abortSignal: signal,
          ctx: runtime.ctx,
          messages: [],
          toolCallId: callId,
          toolDirectory: catalog.directory,
        });
        return { value: toJsonValue(value) };
      },
      toolPolicy: (name: string) => {
        if (excludedSet.has(name)) return "excluded";
        const entry = (cachedCatalog ?? env.catalog)?.get(name);
        return entry?.approval !== undefined && isRunnableTool(entry) ? "gated" : "open";
      },
    };
  },
  errorOutput: (error) => (error instanceof DurableToolOutputError ? error.output : undefined),
  async formatCancel({ callId, definition, runtime, state, store }) {
    const reg = definition && registrationOf(definition);
    const onCancel = reg?.kind === "durable" && reg.mode === "full" ? reg.onCancel : undefined;
    if (!onCancel) return undefined;
    await startParent(runtime, store, callId, definition, state.input);
    const completed = isObject(state.completedBatches)
      ? (state.completedBatches as Readonly<Record<string, CompletedBatchEntry>>)
      : {};
    const batches = Object.entries(completed).flatMap(([batchId, e]) =>
      e.compacted || !e.outcomes
        ? []
        : [
            {
              batchId,
              calls: e.calls.map((c, i) => ({
                callId: c.callId,
                id: c.id,
                input: c.input ?? null,
                name: c.name,
                outcome: e.outcomes![i]!,
              })),
            },
          ],
    );
    const pending = isObject(state.pendingBatch)
      ? (state.pendingBatch as PendingBatchEntry)
      : undefined;
    if (pending && !Object.hasOwn(completed, pending.batchId)) {
      const table = store.view().projection.view.calls;
      batches.push({
        batchId: pending.batchId,
        calls: pending.calls.map((c, i) => {
          const row = table[c.callId];
          const outcome: DurableToolOutcome =
            pending.settled[String(i)] ??
            (row?.status === "settled"
              ? outcomeFromInterrupted({
                  ...(row.error && { error: row.error.message }),
                  name: row.capability.name,
                  outcome: row.outcome,
                  ...(row.output !== undefined && { output: row.output }),
                  started: true,
                })
              : {
                  code: "INTERRUPTED",
                  message: DURABLE_CALL_CANCELLED,
                  ok: false,
                  outcome: "abandoned",
                });
          return { ...c, outcome };
        }),
      });
    }
    return onCancel({
      batches,
      ...(state.cursor !== undefined && { cursor: state.cursor as JsonValue }),
      input: state.input,
    });
  },
  inspect(_runtime, store) {
    const owned = new Set(store.view().turn.batches.flatMap((b) => (b.owner ? [b.owner] : [])));
    return inspectHooked(store, BUILTIN_DURABLE_CONTINUATION_KIND).map((s) =>
      owned.has(s.callId) ? { ...s, waiting: { hookTokens: [`batch:${s.callId}`] as const } } : s,
    );
  },
  recoverInterrupted: recoverDurableInterrupted,
  resumeBatch: resumeDurableBatch,
};

export function withStackDurableBatchContinuation(
  continuations: readonly ContinuationDriver[] | undefined,
  harness: HarnessStack,
  now?: () => number,
): readonly ContinuationDriver[] | undefined {
  return withStackDurableContinuation(continuations, harness, now, durableBatchPlugin);
}

export function defineDurableTool<Input = unknown>(
  config: DurableToolConfig<Input>,
): ToolDefinition<Input, JsonValue> {
  const { admission, onCancel, onSteer, program, run, visibility, ...rest } = config;
  return createDurableTool<Input>(
    { ...rest, ...(visibility === "deferred" && { deferred: true }) },
    {
      ...(admission !== undefined && { admission }),
      build: withStackDurableBatchContinuation,
      kind: "durable",
      mode: "full",
      ...(onCancel !== undefined && { onCancel }),
      onSteer: onSteer ?? "keep",
      ...(program !== undefined && { program }),
      run,
    },
  );
}
