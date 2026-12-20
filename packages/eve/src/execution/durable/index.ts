import { asSchema, type ToolCallPart } from "ai";

import { stepCatalog, type HarnessStack } from "#definitions/harness/stack.js";
import { programAdmission, ProgramSearchScopeKey } from "#execution/code-mode/admission.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import { stepSourceOf, type SessionStore, type StepRuntime } from "#execution/core/step-session.js";
import {
  registrationOf,
  registrations,
  withRegistration,
  type DurableBatchCallRecord,
  type DurableCancelProjection,
  type DurableCancelView,
} from "#execution/core/tool-registration.js";
import {
  batchFingerprint,
  BUILTIN_DURABLE_CONTINUATION_KIND,
  durableChildCallId,
  durableContinuationRecoveryHooks,
  durableContinuationsOf,
  isDurableChildCall,
  outcomeFromInterrupted,
  outcomeFromPart,
  recoverDurableInterrupted,
  resumeDurableBatch,
  type CompletedBatchEntry,
  type DurableToolOutcome,
  type DurableToolRequest,
  type InternalDurableToolRequest,
  type PendingBatchEntry,
  type RecoveredDurableCall,
} from "#execution/durable/continuation.js";
import {
  attemptTelemetryOf,
  parkOrDispatchBatch,
  resolveHitlHandlers,
  withOwnOutputs,
} from "#execution/core/hitl-handlers.js";
import { frameworkToolNames } from "#execution/model-port/call/tools.js";
import { createPresentedRuntimeActionRequestFromToolCall } from "#execution/tool-port/action-presentation.js";
import { BatchResultBudgetError, executeCalls } from "#execution/tool-port/call-executor.js";
import { checkToolCallInput } from "#execution/tool-port/tool-call-io.js";
import { toJsonValue } from "#harness/call-facts.js";
import { approvedClearance } from "#harness/clearance.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { interruptCalls, requestCall, startCall } from "#harness/session-machine/calls.js";
import { decideApproval, isRunnableTool } from "#harness/tools.js";
import { throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { StepResult } from "#harness/types.js";
import { asksAbout, inspectHooked, withdrawAsks } from "#hosts/fenced/asks.js";
import {
  createBuiltinDurableDriver,
  DEFAULT_DURABLE_JOURNAL_MAX_BYTES,
  DURABLE_CALL_CANCELLED,
  DurableBatchTimeoutError,
  DurableJournalLimitError,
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
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import type { ToolDefinition } from "#tools/definition.js";
import { toModelSchema } from "#tools/schema.js";

const DEFAULT_DURABLE_MAX_CONCURRENCY = 32;
const fullDrivers = new WeakSet<ContinuationDriver>();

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
  type InternalDurableToolRequest,
};

const errMsg = (error: unknown) => (error instanceof Error ? error.message : String(error));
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
  if (def === undefined || store.view().projection.view.calls[callId]?.status !== "requested")
    return;
  const c =
    approvedClearance(store.view().projection.view, callId) ??
    (await decideApproval(def, { abortSignal: runtime.config.abortSignal, callId, input }))
      .clearance;
  if (c !== undefined) await store.publish(startCall(c));
}

const durableBatchPlugin: DurableBatchPlugin = {
  async cancelDescendants(runtime, store, callId) {
    for (const batch of store.view().turn.batches.filter((b) => b.owner === callId)) {
      for (const [childId, work] of Object.entries(batch.work)) {
        const { phase } = work;
        if (phase.kind === "settled") continue;
        const d =
          phase.kind === "running_driver"
            ? runtime.config.continuations?.find((e) => e.kind === phase.driver.kind)
            : undefined;
        if (d !== undefined) await d.cancel(runtime, store, childId);
        else await withdrawAsks(store, asksAbout(store, childId), DURABLE_CALL_CANCELLED);
      }
    }
  },
  createCallTools(env) {
    const { callId, definition, extra, runtime, state, store } = env;
    const reg = definition === undefined ? undefined : registrationOf(definition);
    const admission =
      reg?.kind === "durable" && reg.mode === "full" && reg.admission === "program"
        ? programAdmission
        : undefined;
    const signal = runtime.config.abortSignal;
    const steeringSignal = runtime.config.steeringSignal;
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
      if (cachedCatalog !== undefined) return cachedCatalog;
      const base = await stepCatalog(stepSourceOf(runtime, store));
      cachedCatalog = excludedSet.size > 0 ? base.narrow(excludedSet) : base;
      runtime.setFrameworkTools(frameworkToolNames(cachedCatalog));
      return cachedCatalog;
    };
    runtime.ctx.setVirtualContext(ProgramSearchScopeKey, {
      ctx: runtime.ctx,
      excludedSet,
      loadCatalog,
    });

    const validateOutcome = async (
      catalog: StepCatalog,
      req: InternalDurableToolRequest,
      outcome: DurableToolOutcome,
    ): Promise<DurableToolOutcome> => {
      if (!outcome.ok || req.kind !== "call") return outcome;
      const entry = catalog.callable.get(req.name) ?? catalog.get(req.name);
      if (admission?.validateOutput !== undefined) {
        const issue = await admission.validateOutput(catalog, req.name, entry, outcome.value);
        return issue === undefined ? outcome : fail("INVALID_OUTPUT", issue);
      }
      if (entry?.outputSchema === undefined) return outcome;
      const checked = await asSchema(toModelSchema(entry.outputSchema, "output")).validate?.(
        outcome.value,
      );
      return checked === undefined || checked.success
        ? outcome
        : fail(
            "INVALID_OUTPUT",
            `InvalidToolOutput: "${req.name}" returned a value that doesn't match its output schema: ${errMsg(checked.error)}`,
          );
    };

    const callTools = async (
      batchId: string,
      requests: readonly InternalDurableToolRequest[],
      batchOptions?: DurableToolCallBatchOptions,
    ): Promise<readonly DurableToolOutcome[]> => {
      if (env.activeSteps() > 0) {
        throw new Error("ctx.callTools() cannot be called while a ctx.step() is in flight.");
      }
      if (env.activeBatches() > 0) {
        throw new Error(
          "ctx.callTools() cannot be called concurrently; pass multiple requests to a single ctx.callTools() call instead.",
        );
      }
      const seenRequestIds = new Set<string>();
      for (const req of requests) {
        if (seenRequestIds.has(req.id)) {
          throw new Error(`Duplicate request id "${req.id}" in durable tool batch "${batchId}".`);
        }
        seenRequestIds.add(req.id);
      }
      if (env.stopped()) return await env.never();
      env.enterBatch();
      try {
        const fp = batchFingerprint(requests);
        const existing = Object.hasOwn(completedBatches, batchId)
          ? completedBatches[batchId]
          : undefined;
        if (existing !== undefined) {
          if (
            existing.compacted === true ||
            existing.fingerprint !== fp ||
            existing.outcomes === undefined
          ) {
            throw new Error(`Durable tool replay mismatch for batch "${batchId}".`);
          }
          if (existing.validated === true) {
            return existing.outcomes;
          }
          const catalog = await loadCatalog();
          if (env.stopped()) return await env.never();
          const toValidate =
            existing.unvalidatedIndices === undefined
              ? undefined
              : new Set(existing.unvalidatedIndices);
          const validatedOutcomes = await Promise.all(
            requests.map((r, i) =>
              toValidate === undefined || toValidate.has(i)
                ? validateOutcome(catalog, r, existing.outcomes![i]!)
                : Promise.resolve(existing.outcomes![i]!),
            ),
          );
          if (env.stopped()) return await env.never();
          const { unvalidatedIndices: _dropped, ...existingRest } = existing;
          completedBatches[batchId] = {
            ...existingRest,
            outcomes: validatedOutcomes,
            validated: true,
          };
          extra.completedBatches = { ...completedBatches };
          await env.persist();
          return validatedOutcomes;
        }
        if (batchOptions?.timeoutMs !== undefined && batchOptions.timeoutMs <= 0) {
          throw new DurableBatchTimeoutError(0);
        }
        const pending = isObject(extra.pendingBatch)
          ? (extra.pendingBatch as PendingBatchEntry)
          : undefined;
        if (pending !== undefined && (pending.batchId !== batchId || pending.fingerprint !== fp)) {
          throw new Error(`Durable tool replay mismatch for batch "${batchId}".`);
        }
        if (requests.length === 0) {
          completedBatches[batchId] = {
            calls: [],
            fingerprint: fp,
            outcomes: [],
            validated: true,
          };
          delete extra.pendingBatch;
          extra.completedBatches = { ...completedBatches };
          await env.persist();
          return [];
        }

        const catalog = await loadCatalog();
        if (env.stopped()) return await env.never();
        await startParent(runtime, store, callId, definition, state.input);
        if (env.stopped()) return await env.never();
        const event = state.event ?? store.position();
        const recovered = isObject(extra.recovered)
          ? (extra.recovered as Readonly<Record<string, RecoveredDurableCall>>)
          : undefined;
        const results = new Map<number, DurableToolOutcome>();

        const prepared = await Promise.all(
          requests.map(async (req, index) => {
            const childCallId = durableChildCallId(callId, batchId, req.id);
            const targetName = req.kind === "search" ? SEARCH_TOOL_NAME : req.name;
            const prev =
              recovered !== undefined && Object.hasOwn(recovered, childCallId)
                ? recovered[childCallId]
                : undefined;
            if (prev !== undefined && (prev.started || prev.outcome !== undefined)) {
              const recoveredOutcome =
                prev.name !== "" && prev.name !== targetName
                  ? fail("REPLAY_DIVERGED", diverged(targetName), "failed")
                  : outcomeFromInterrupted({ ...prev, outcome: prev.outcome as never });
              return {
                index,
                outcome: await validateOutcome(catalog, req, recoveredOutcome),
              };
            }
            let entry: HarnessToolDefinition;
            let rawInput: unknown;
            let isAgent = false;
            let outputSchema: JsonObject | undefined;
            if (req.kind === "search") {
              if (excludedSet.has(SEARCH_TOOL_NAME)) {
                return {
                  index,
                  outcome: fail(
                    "UNAVAILABLE",
                    `"${SEARCH_TOOL_NAME}" is not available in this call.`,
                  ),
                };
              }
              const searchEntry = catalog.get(SEARCH_TOOL_NAME);
              if (!(searchEntry?.approval !== undefined && isRunnableTool(searchEntry))) {
                try {
                  const val =
                    admission?.search !== undefined
                      ? await admission.search(catalog, req.input, runtime.ctx)
                      : searchEntry !== undefined && isRunnableTool(searchEntry)
                        ? await searchEntry.execute(req.input ?? {}, {
                            abortSignal: signal,
                            ctx: runtime.ctx,
                            messages: store.session().history,
                            toolCallId: childCallId,
                          })
                        : undefined;
                  return {
                    index,
                    outcome:
                      val === undefined
                        ? fail(
                            "UNAVAILABLE",
                            `"${SEARCH_TOOL_NAME}" is not available in this session.`,
                          )
                        : ({ ok: true, value: toJsonValue(val) } as DurableToolOutcome),
                  };
                } catch (error) {
                  return { index, outcome: fail("TOOL_ERROR", errMsg(error)) };
                }
              }
              entry = searchEntry;
              rawInput = req.input ?? {};
            } else {
              const resolved = admission?.checkEntry(catalog, req.name, req.input);
              if (resolved !== undefined) {
                if ("issue" in resolved) {
                  return { index, outcome: fail(resolved.code ?? "INVALID_TOOL", resolved.issue) };
                }
                entry = resolved.entry;
                rawInput = resolved.input;
                isAgent = resolved.isAgent === true;
                outputSchema = resolved.outputSchema ?? req.outputSchema;
              } else {
                if (req.name === SEARCH_TOOL_NAME) {
                  return {
                    index,
                    outcome: fail(
                      "INVALID_TOOL",
                      `"${req.name}" cannot be called directly; use ctx.toolDirectory.`,
                    ),
                  };
                }
                const found = catalog.callable.get(req.name) ?? catalog.get(req.name);
                if (found === undefined) {
                  return { index, outcome: fail("NOT_FOUND", `No tool named "${req.name}".`) };
                }
                if (found.endsTurn !== undefined && found.endsTurn !== false) {
                  return {
                    index,
                    outcome: fail(
                      "UNAVAILABLE",
                      `"${req.name}" ends the turn and cannot be called here.`,
                    ),
                  };
                }
                entry = found;
                rawInput = req.input;
                outputSchema = req.outputSchema;
              }
            }
            const checked = await checkToolCallInput(entry, rawInput, childCallId);
            if (checked.kind !== "valid") {
              return {
                index,
                outcome: fail(
                  "INVALID_INPUT",
                  checked.kind === "threw"
                    ? errMsg(checked.error)
                    : (admission?.formatInputIssue?.(catalog, entry, checked.message) ??
                        checked.message),
                ),
              };
            }
            const isCoreSub = registrationOf(entry)?.kind === "delegate";
            if (isCoreSub && outputSchema !== undefined) {
              return {
                index,
                outcome: fail(
                  "INVALID_INPUT",
                  `Tool "${targetName}" does not support outputSchema on core-subagent continuations.`,
                ),
              };
            }
            const toolInput: JsonObject =
              outputSchema !== undefined ? { ...checked.value, outputSchema } : checked.value;
            return {
              childCallId,
              entry,
              index,
              isAgent: isAgent || (isCoreSub && toolInput.op === undefined),
              toolInput,
              toolName: targetName,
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
            if (item.outcome !== undefined) results.set(item.index, item.outcome);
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
          if (prevCall !== undefined) {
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

        if (env.stopped()) return await env.never();
        const batchCalls = requests.map((r) => ({
          callId: durableChildCallId(callId, batchId, r.id),
          id: r.id,
          input: r.input,
          name: r.kind === "search" ? SEARCH_TOOL_NAME : r.name,
        }));
        const maxConcurrency =
          batchOptions?.maxConcurrency !== undefined && batchOptions.maxConcurrency > 0
            ? Math.min(DEFAULT_DURABLE_MAX_CONCURRENCY, Math.floor(batchOptions.maxConcurrency))
            : DEFAULT_DURABLE_MAX_CONCURRENCY;
        if (admitted.length > 0) {
          if (admittedAgentCalls.size > 0) extra.admittedAgentCalls = [...admittedAgentCalls];
          extra.pendingBatch = {
            batchId,
            calls: batchCalls,
            fingerprint: fp,
            settled: Object.fromEntries([...results.entries()].map(([i, v]) => [String(i), v])),
          } satisfies PendingBatchEntry;
          await env.persist();
          if (env.stopped()) return await env.never();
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
          executed =
            admitted.length === 0
              ? undefined
              : await executeCalls(
                  admitted.map((a) => ({
                    callId: a.childCallId,
                    input: a.toolInput,
                    toolName: a.toolName,
                  })),
                  {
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
                    ...(cancelOnSteer && steeringSignal !== undefined && { shouldStop: steered }),
                    telemetry: attemptTelemetryOf(runtime, store, callId),
                    tools: withOwnOutputs({ get: (n) => entryByName.get(n) ?? catalog.get(n) }),
                  },
                );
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

        const parkedIds = new Set<string>();
        if (executed !== undefined) {
          const rawById = new Map(executed.toolResults.map((r) => [r.toolCallId, r.output]));
          const idxById = new Map(admitted.map((a) => [a.childCallId, a.index]));
          await Promise.all(
            [...executed.settled, ...executed.denied].map(async ({ part }) => {
              const idx = idxById.get(part.toolCallId);
              if (idx === undefined) return;
              const rawOutcome = outcomeFromPart(part.output, rawById.get(part.toolCallId));
              results.set(idx, await validateOutcome(catalog, requests[idx]!, rawOutcome));
            }),
          );
          for (const id of [
            ...executed.asks.map((a) => a.call.callId),
            ...executed.signIns.map((s) => s.callId),
            ...executed.continuations.map((c) => c.callId),
            ...executed.workflow.map((w) => w.callId),
          ]) {
            parkedIds.add(id);
          }
        }

        if (steered()) {
          const calls = callsView();
          for (const a of admitted) {
            if (
              !results.has(a.index) &&
              !parkedIds.has(a.childCallId) &&
              calls[a.childCallId]?.status === "requested"
            ) {
              interruptIds.push(a.childCallId);
            }
          }
        }
        if (interruptIds.length > 0) {
          await store.publish(interruptCalls(interruptIds, SUPERSEDED_BY_MESSAGE));
        }

        if (parkedIds.size === 0 || executed === undefined) {
          const validatedOutcomes = requests.map((_, i) => results.get(i) ?? NOT_RUN);
          completedBatches[batchId] = {
            calls: batchCalls,
            fingerprint: fp,
            outcomes: validatedOutcomes,
            validated: true,
          };
          if (admittedAgentCalls.size > 0) extra.admittedAgentCalls = [...admittedAgentCalls];
          delete extra.pendingBatch;
          delete extra.recovered;
          extra.completedBatches = { ...completedBatches };
          await env.persist();
          return validatedOutcomes;
        }

        const nextPending: PendingBatchEntry = {
          batchId,
          calls: batchCalls,
          fingerprint: fp,
          settled: Object.fromEntries([...results.entries()].map(([i, v]) => [String(i), v])),
        };
        if (admittedAgentCalls.size > 0) extra.admittedAgentCalls = [...admittedAgentCalls];
        extra.pendingBatch = nextPending;
        delete extra.recovered;
        const orderedCalls = admitted
          .filter((a) => parkedIds.has(a.childCallId))
          .map((a) => a.toolCall);

        env.setParkStep(async (): Promise<StepResult> => {
          await env.persist({ hookTokens: [`batch:${callId}`] });
          const res = await parkOrDispatchBatch(
            runtime,
            store,
            {
              event,
              ...(state.excludedTools !== undefined && { excludedTools: state.excludedTools }),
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

        env.suspend();
        return await env.never();
      } finally {
        env.leaveBatch();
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
              ...(o?.outputSchema !== undefined && { outputSchema: o.outputSchema }),
            },
          ],
          o?.maxSubagents === undefined ? undefined : { maxSubagents: o.maxSubagents },
        ).then((r) => r[0]!),
      callTools: callTools as DurableToolContext["callTools"],
      cursor: {
        read: <T extends JsonValue = JsonValue>() => extra.cursor as T | undefined,
        save: async (
          cursor: JsonValue,
          options?: { readonly compactBatchesBefore?: readonly string[] },
        ) => {
          if (env.stopped()) return;
          const hadCursor = Object.hasOwn(extra, "cursor");
          const prevCursor = extra.cursor;
          const hadCompleted = Object.hasOwn(extra, "completedBatches");
          const prevCompleted = extra.completedBatches;
          const prevEntries: Record<string, CompletedBatchEntry> = {};
          extra.cursor = cursor;
          for (const id of options?.compactBatchesBefore ?? []) {
            const entry = Object.hasOwn(completedBatches, id) ? completedBatches[id] : undefined;
            if (entry === undefined || entry.compacted === true) continue;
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
          if (Object.keys(prevEntries).length > 0) {
            extra.completedBatches = { ...completedBatches };
          }
          try {
            await env.persist();
          } catch (error) {
            if (hadCursor) extra.cursor = prevCursor!;
            else delete extra.cursor;
            for (const [id, entry] of Object.entries(prevEntries)) {
              completedBatches[id] = entry;
            }
            if (hadCompleted) extra.completedBatches = prevCompleted!;
            else delete extra.completedBatches;
            throw error;
          }
        },
      },
      fail: (output: JsonValue, message?: string): never => {
        throw new DurableToolOutputError(output, message);
      },
    };
  },
  errorOutput: (error) => (error instanceof DurableToolOutputError ? error.output : undefined),
  async formatCancel({ callId, definition, runtime, state, store }) {
    const reg = definition === undefined ? undefined : registrationOf(definition);
    const onCancel = reg?.kind === "durable" && reg.mode === "full" ? reg.onCancel : undefined;
    if (onCancel === undefined) return undefined;
    await startParent(runtime, store, callId, definition, state.input);
    const completed = isObject(state.completedBatches)
      ? (state.completedBatches as Readonly<Record<string, CompletedBatchEntry>>)
      : {};
    const batches = Object.entries(completed).flatMap(([batchId, entry]) =>
      entry.compacted === true || entry.outcomes === undefined
        ? []
        : [
            {
              batchId,
              calls: entry.calls.map((c, i) => ({
                callId: c.callId,
                id: c.id,
                input: c.input ?? null,
                name: c.name,
                outcome: entry.outcomes![i]!,
              })),
            },
          ],
    );
    const pending = isObject(state.pendingBatch)
      ? (state.pendingBatch as PendingBatchEntry)
      : undefined;
    if (pending !== undefined && !Object.hasOwn(completed, pending.batchId)) {
      const table = store.view().projection.view.calls;
      batches.push({
        batchId: pending.batchId,
        calls: pending.calls.map((c, i) => {
          const settled = pending.settled[String(i)];
          if (settled !== undefined) {
            return { callId: c.callId, id: c.id, input: c.input, name: c.name, outcome: settled };
          }
          const row = table[c.callId];
          const outcome: DurableToolOutcome =
            row?.status === "settled"
              ? outcomeFromInterrupted({
                  ...(row.error !== undefined && { error: row.error.message }),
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
                };
          return { callId: c.callId, id: c.id, input: c.input, name: c.name, outcome };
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
    const owned = new Set(
      store.view().turn.batches.flatMap((b) => (b.owner === undefined ? [] : [b.owner])),
    );
    return inspectHooked(store, BUILTIN_DURABLE_CONTINUATION_KIND).map((s) =>
      owned.has(s.callId) ? { ...s, waiting: { hookTokens: [`batch:${s.callId}`] as const } } : s,
    );
  },
  recoverInterrupted: recoverDurableInterrupted,
  resumeBatch: resumeDurableBatch,
};

export function createDurableBatchDriver(
  bodies: Readonly<Record<string, DurableToolBody<any>>>,
  options?: {
    readonly definitions?: Readonly<Record<string, HarnessToolDefinition>>;
    readonly maxJournalBytes?: number;
    readonly now?: () => number;
  },
): ContinuationDriver {
  const driver = createBuiltinDurableDriver(bodies, {
    batching: durableBatchPlugin,
    ...options,
  });
  fullDrivers.add(driver);
  return driver;
}

export function withStackDurableBatchContinuation(
  continuations: readonly ContinuationDriver[] | undefined,
  harness: HarnessStack,
  now?: () => number,
): readonly ContinuationDriver[] | undefined {
  if (continuations?.some((driver) => fullDrivers.has(driver)) === true) {
    return continuations;
  }
  const bodies: Record<string, DurableToolBody<any>> = {};
  const definitions: Record<string, HarnessToolDefinition> = {};
  for (const { definition, name, registration } of registrations(harness)) {
    if (registration.kind !== "durable" || registration.mode === "external") continue;
    if (!Object.hasOwn(bodies, name)) {
      bodies[name] = registration.run as DurableToolBody<any>;
      definitions[name] = definition;
    } else if (bodies[name] !== registration.run) {
      throw new Error(`Duplicate durable tool "${name}" provided in harness stack.`);
    }
  }
  const others = (continuations ?? []).filter(
    (driver) => driver.kind !== BUILTIN_DURABLE_CONTINUATION_KIND,
  );
  const driver = createDurableBatchDriver(bodies, { definitions, now });
  return [...others, driver];
}

export function defineDurableTool<Input = unknown>(
  config: DurableToolConfig<Input>,
): ToolDefinition<Input, JsonValue> {
  const { onCancel, onSteer, run, visibility, ...rest } = config;
  const tool: object = {
    ...rest,
    ...(visibility === "hidden" && { deferred: true }),
    [TOOL_BRAND]: true,
    ...withRegistration({
      admission: "default",
      build: withStackDurableBatchContinuation,
      kind: "durable",
      mode: "full",
      ...(onCancel !== undefined && { onCancel }),
      onSteer: onSteer ?? "keep",
      run,
    }),
  };
  return tool as ToolDefinition<Input, JsonValue>;
}
