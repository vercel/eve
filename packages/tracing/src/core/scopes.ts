import { randomBytes } from "node:crypto";
import { boundedTraceError } from "../adapters/serialization.js";
import {
  reportTracingError,
  wrappedOperation,
  type ApprovalInput,
  type ApprovalOperation,
  type AttemptInput,
  type AttemptOperation,
  type MemoryOpInput,
  type ModelCallReturn,
  type ModelOperation,
  type ModelStreamReturn,
  type Operation,
  type ToolInput,
  type ToolOperation,
} from "../operations.js";
import { intersectCapture, withoutDeclinedContent } from "./content-policy.js";
import { withAgentHandoff } from "./delegation.js";
import { mcpLifecycle, memoryToolLifecycle } from "./mcp.js";
import { boundedSerializer, snapshotRecord, validSnapshot } from "./snapshot.js";
import {
  applyAttributes,
  capturedScopeData as capturedData,
  completeScope,
  parentKinds,
  prepareScope,
  usageAttributes,
} from "./span-kinds.js";
import type {
  AgentTelemetry,
  Attributes,
  CaptureDecision,
  ContentSerializer,
  ExecutionContext,
  ModelOptions,
  ScopeData,
  ScopeIdentity,
  ScopeRecord,
  ScopeTerminal,
  TraceErrorHandler,
  TraceLink,
  TraceReference,
  Usage,
} from "./types.js";
import { createSpanWriter, runTraceContext, type TraceOperation } from "./writer.js";

const UNFINISHED_CHILDREN = 10000;
const NO_CAPTURE: CaptureDecision = { emit: false, recordInputs: false, recordOutputs: false };
const DEFERRED_WHEN_DURABLE = new Set<ScopeData["type"]>(["activation", "tool", "approval"]);
const OUTLIVES_ATTEMPT = new Set<ScopeData["type"]>(["tool", "approval"]);

interface Construction extends Partial<ScopeRecord> {
  readonly key: string;
  readonly deferred?: boolean;
  readonly executionContext?: ExecutionContext;
  readonly sample?: boolean;
}

export interface ScopeControl {
  readonly handle: Operation;
  readonly callId?: string;
  readonly settled: boolean;
  readonly children: readonly ScopeControl[];
  record(): ScopeRecord;
  useContext(context: ExecutionContext): void;
  narrow(capture: CaptureDecision): void;
  refine(data: ScopeData, startTimeMs?: number): void;
  release(result: ScopeTerminal): Promise<void>;
  usage(usage: Usage, key?: string): Promise<void>;
  turnContent(content: { readonly input?: string; readonly output?: string }): void;
  waitUntil(completion: Promise<void>): void;
}

const segment = (value: string | number): string => encodeURIComponent(String(value));

function semanticKey(data: ScopeData): string | undefined {
  if (data.type === "step")
    return `step:${segment(data.options.index)}:${segment(data.options.attempt ?? 0)}`;
  if (data.type === "tool") return `tool:${segment(data.options.callId)}`;
  if (data.type === "approval") return `approval:${segment(data.options.requestId)}`;
  return undefined;
}

const terminalOf = (
  result: ScopeTerminal & { errorType?: string; result?: unknown },
): ScopeTerminal =>
  ({
    ...result,
    model: "result" in result ? result.result : result.model,
    failed: result.failed || result.outcome === "failed",
    errorCode: "errorType" in result ? result.errorType : result.errorCode,
  }) as ScopeTerminal;

function findToolControl(parent: ScopeControl, callId: string): ToolOperation | undefined {
  for (const next of parent.children) {
    if (next.handle.type === "tool" && next.callId === callId) return next.handle as ToolOperation;
    if (next.handle.type === "step" || next.handle.type === "tool") {
      const found = findToolControl(next, callId);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

export function createScopes(input: {
  readonly telemetry: AgentTelemetry;
  readonly serializer: ContentSerializer;
  readonly durable: boolean;
  readonly onError?: TraceErrorHandler;
}) {
  const { telemetry, durable, onError } = input;
  const serializer = boundedSerializer(input.serializer, onError);
  const engine = createSpanWriter({ telemetry, onError });
  const report: TraceErrorHandler = (error, ctx) => {
    try {
      onError?.(error, ctx);
    } catch {}
  };

  function snapshotContent(value: unknown): unknown {
    const json = serializer.json(value);
    try {
      return json === undefined ? undefined : JSON.parse(json);
    } catch {
      return undefined;
    }
  }

  function reserve(
    data: ScopeData,
    key: string,
    parent: TraceReference | undefined,
    prepared: ReturnType<typeof prepareScope>,
    capture: CaptureDecision,
  ): TraceReference | undefined {
    const ids = telemetry.ids;
    if (
      !durable ||
      ids === undefined ||
      data.type === "model" ||
      data.type === "decision" ||
      data.type === "memory"
    )
      return undefined;
    if (data.type === "activation") {
      const traceId = parent?.traceId ?? ids.traceId(key);
      const flags =
        parent !== undefined
          ? capture.emit
            ? parent.traceFlags & 1
            : 0
          : capture.emit && (telemetry.samples?.(traceId, prepared) ?? true)
            ? 1
            : 0;
      return { traceId, spanId: ids.spanId(key), traceFlags: flags };
    }
    return parent && { ...parent, spanId: ids.spanId(key), isRemote: false };
  }

  async function construct(
    identity: ScopeIdentity,
    capture: CaptureDecision,
    data: ScopeData,
    parent: ScopeControl | undefined,
    attempt: ScopeRecord["attempt"],
    binding: Construction,
    onChange: () => Promise<void>,
  ): Promise<ScopeControl> {
    try {
      return await constructOperation(identity, capture, data, parent, attempt, binding, onChange);
    } catch (error) {
      report(error, { phase: "start", operation: data.type, reference: binding.reference });
      return constructOperation(
        identity,
        NO_CAPTURE,
        capturedData(data, NO_CAPTURE),
        parent,
        attempt,
        {
          ...binding,
          sample: false,
          reference: {
            traceId:
              binding.reference?.traceId ??
              parent?.handle.reference.traceId ??
              binding.parent?.traceId ??
              randomBytes(16).toString("hex"),
            spanId: binding.reference?.spanId ?? randomBytes(8).toString("hex"),
            traceFlags: 0,
          },
        },
        onChange,
      );
    }
  }

  async function constructOperation(
    identity: ScopeIdentity,
    capture: CaptureDecision,
    data: ScopeData,
    parent: ScopeControl | undefined,
    attempt: ScopeRecord["attempt"],
    binding: Construction,
    onChange: () => Promise<void>,
  ): Promise<ScopeControl> {
    if (
      binding.terminal?.error !== null &&
      typeof binding.terminal?.error === "object" &&
      !(binding.terminal.error instanceof Error) &&
      "message" in binding.terminal.error &&
      typeof binding.terminal.error.message === "string"
    ) {
      const error = new Error(binding.terminal.error.message);
      error.name = binding.terminal.errorCode ?? "Error";
      binding = { ...binding, terminal: { ...binding.terminal, error } };
    }

    const { key } = binding;
    let startTimeMs = binding.startTimeMs ?? Date.now();
    const parentReference = binding.parent ?? parent?.handle.reference;
    if (capture.emit) capture = intersectCapture(capture, telemetry.active()?.capture);
    let actualCapture = capture;
    let actualData = capturedData(data, actualCapture);
    let prepared = prepareScope(
      {
        identity,
        data: actualData,
        attempt,
        capture: actualCapture,
        key,
        parent: parentReference,
        startTimeMs,
        links: binding.links,
      },
      serializer,
    );
    prepared = { ...prepared, attributes: { ...prepared.attributes, ...binding.attributes } };
    actualData = snapshotRecord(
      {
        key,
        identity,
        data: actualData,
        capture: actualCapture,
        reference: binding.reference ?? {
          traceId: "0".repeat(32),
          spanId: "0".repeat(16),
          traceFlags: 0,
        },
        startTimeMs,
      },
      serializer,
    ).data;

    const deferred = binding.deferred ?? (durable && DEFERRED_WHEN_DURABLE.has(actualData.type));
    let host = binding.executionContext;
    let reference =
      binding.reference ?? reserve(data, key, parentReference, prepared, actualCapture);
    if (binding.sample === true && reference !== undefined) {
      reference = {
        ...reference,
        traceFlags:
          (reference.traceFlags & 1) !== 0 &&
          actualCapture.emit &&
          (parentReference !== undefined ||
            (telemetry.samples?.(reference.traceId, prepared) ?? true))
            ? 1
            : 0,
      };
    }

    let operation: TraceOperation | undefined = deferred
      ? undefined
      : engine.start(prepared, actualCapture, host, reference);
    const retainedReference = reference ?? operation?.reference;
    if (retainedReference === undefined)
      throw new Error("A deferred trace scope requires a reserved reference.");

    const sampled = (retainedReference.traceFlags & 1) !== 0;
    actualCapture = {
      emit: actualCapture.emit && sampled,
      recordInputs: actualCapture.emit && sampled && actualCapture.recordInputs,
      recordOutputs: actualCapture.emit && sampled && actualCapture.recordOutputs,
    };
    actualData = capturedData(actualData, actualCapture);

    const turnContentParent = parent?.handle.type === "step" ? parent : undefined;
    let finished = binding.finished ?? false;
    let terminalResult = binding.terminal;
    const children = new Map<string, ScopeControl>();
    const pending = new Set<Promise<void>>();
    let childSequence = binding.childSequence ?? 0;
    let totalUsage = binding.usage;
    const usageKeys = new Set(binding.usageKeys ?? []);
    const enrichment: Record<string, Attributes[string]> = {};

    const current = (): CaptureDecision =>
      intersectCapture(actualCapture, telemetry.active()?.capture);

    function enrich(attributes: Attributes): void {
      const permitted = (withoutDeclinedContent(attributes, current()) ?? attributes) as Attributes;
      Object.assign(enrichment, permitted);
      if (operation !== undefined) applyAttributes(operation, permitted);
    }

    function updateScope(update: { attributes?: Attributes; links?: readonly TraceLink[] }): void {
      if (finished) return;
      const attrs = (withoutDeclinedContent(update.attributes ?? {}, current()) ??
        update.attributes) as Attributes;
      prepared = {
        ...prepared,
        attributes: { ...prepared.attributes, ...attrs },
        links: update.links ?? prepared.links,
      };
      if (operation !== undefined) applyAttributes(operation, attrs);
      void onChange();
    }

    function recordErr(error?: unknown, errorType?: string): void {
      terminalResult = {
        ...terminalResult,
        failed: true,
        error: current().recordOutputs
          ? error instanceof Error
            ? boundedTraceError(error)
            : snapshotContent(error)
          : undefined,
        errorCode: errorType ?? (error instanceof Error ? error.name : undefined),
      };
      if (operation !== undefined) operation.fail(terminalResult.error, terminalResult.errorCode);
      void onChange();
    }

    async function closeChildren(result: ScopeTerminal, all: boolean): Promise<void> {
      const container = actualData.type === "step" || actualData.type === "activation";
      for (const next of children.values())
        if (all || !container || !OUTLIVES_ATTEMPT.has(next.handle.type))
          await next.release({ failed: result.failed, error: result.error, outcome: "abandoned" });
    }

    async function finish(result: ScopeTerminal): Promise<void> {
      if (pending.size > 0) await Promise.allSettled(pending);
      if (finished) return;
      const cap = current();
      if (!cap.recordOutputs) result = { ...result, error: undefined };
      if (terminalResult?.failed) {
        result = {
          ...result,
          outcome: result.outcome === "completed" ? "failed" : result.outcome,
          failed: true,
          error: terminalResult.error,
          errorCode: result.errorCode ?? terminalResult.errorCode,
        };
      }
      finished = true;
      terminalResult = result;
      await closeChildren(result, result.failed === true || !durable);
      operation ??= engine.start(prepared, actualCapture, host, retainedReference);
      const terminal =
        actualData.type === "activation" && result.usage === undefined
          ? { ...result, usage: totalUsage }
          : result;
      try {
        completeScope(
          operation,
          actualData,
          terminal,
          { ...cap, emit: actualCapture.emit },
          startTimeMs,
          serializer,
        );
      } catch (error) {
        report(error, {
          phase: "complete",
          operation: actualData.type,
          reference: retainedReference,
        });
      }
      applyAttributes(operation, enrichment);
      if (actualData.type === "model" && result.model !== undefined) {
        await parent?.usage(result.model.usage, key);
        if (
          cap.recordOutputs &&
          actualCapture.recordOutputs &&
          result.model.content !== undefined
        ) {
          const output = serializer.outputMessages(result.model.content, result.model.finishReason);
          if (output !== undefined) turnContentParent?.turnContent({ output });
        }
      }
      operation.end(result.endTimeMs);
      await onChange();
    }

    const mcp = mcpLifecycle({ serializer, ...actualCapture, write: enrich, error: recordErr });
    const memory = actualData.type === "tool" ? memoryToolLifecycle(enrich) : undefined;

    async function startChild(
      childData: ScopeData,
      childKey?: string,
      options: { readonly links?: readonly TraceLink[]; readonly startTimeMs?: number } = {},
    ): Promise<Operation> {
      if (!parentKinds(childData).includes(actualData.type))
        throw new Error("The operation is not permitted in this trace scope.");
      const name =
        childKey === undefined
          ? ((durable ? semanticKey(childData) : undefined) ??
            `${childData.type}:${childSequence++}`)
          : `${childData.type}:${segment(childKey)}`;
      const fullKey = `${key}/${name}`;
      const existing = children.get(fullKey);
      if (durable && existing !== undefined && !existing.settled) {
        existing.refine(childData, options.startTimeMs);
        return existing.handle;
      }
      if (finished) throw new Error("The operation is not permitted in this trace scope.");
      for (const [k, prev] of children) if (prev.settled) children.delete(k);
      let childCapture = actualCapture;
      if (children.size >= UNFINISHED_CHILDREN) {
        report(new Error("Trace unfinished-child limit reached."), {
          phase: "start",
          operation: childData.type,
          reference: retainedReference,
        });
        childCapture = NO_CAPTURE;
      }
      if (childData.type === "model" && operation !== undefined)
        applyAttributes(operation, { "agent.model.id": childData.options.modelId });
      const next = await construct(
        identity,
        childCapture,
        childData,
        control,
        childData.type === "step"
          ? { index: childData.options.index, attempt: childData.options.attempt ?? 0 }
          : attempt,
        {
          key: fullKey,
          executionContext: host,
          links: options.links,
          startTimeMs: options.startTimeMs,
        },
        onChange,
      );
      if (childCapture.emit || children.size < UNFINISHED_CHILDREN) children.set(fullKey, next);
      await onChange();
      return next.handle;
    }

    function findChild<T extends Operation>(target: ScopeData): T | undefined {
      const name = semanticKey(target);
      const found = name === undefined ? undefined : children.get(`${key}/${name}`);
      return found === undefined || found.settled ? undefined : (found.handle as T);
    }

    const toolOp = wrappedOperation(
      ({ startTimeMs: s, ...opts }: ToolInput) =>
        startChild({ type: "tool", options: opts }, undefined, {
          startTimeMs: s,
        }) as Promise<ToolOperation>,
      undefined,
      onError,
    );
    const memoryOp = wrappedOperation(
      (opts: MemoryOpInput) => startChild({ type: "memory", options: opts }),
      undefined,
      onError,
    );
    const approvalOps = (call?: { callId: string; toolName: string }) => ({
      findApproval: (requestId: string) =>
        findChild<ApprovalOperation>({ type: "approval", options: { requestId, ...call } }),
      approval: wrappedOperation(
        (opts: ApprovalInput) => startChild({ type: "approval", options: { ...opts, ...call } }),
        { outcome: "ignored" },
        onError,
      ),
    });

    const extra =
      actualData.type === "activation"
        ? {
            memory: memoryOp,
            ...approvalOps(),
            links: (links: readonly TraceLink[]) => updateScope({ links }),
            modelCall: (opts: ModelOptions, k?: string) =>
              startChild({ type: "model", options: opts }, k),
            findAttempt: ({ stepIndex, attempt: a }: { stepIndex: number; attempt: number }) =>
              findChild<AttemptOperation>({
                type: "step",
                options: { index: stepIndex, attempt: a },
              }),
            findTool: (callId: string) => findToolControl(control, callId),
            attempt: wrappedOperation(
              (opts: AttemptInput) =>
                startChild(
                  {
                    type: "step",
                    options: {
                      index: opts.stepIndex,
                      attempt: opts.attempt,
                      runtimeContext: opts.runtimeContext,
                      channel: opts.channel,
                    },
                  },
                  undefined,
                  { links: opts.links },
                ) as Promise<AttemptOperation>,
              undefined,
              onError,
            ),
          }
        : actualData.type === "step"
          ? (() => {
              const delegation = (kind: string) =>
                wrappedOperation(
                  (opts: { callId: string; agentName: string }) =>
                    startChild({
                      type: "tool",
                      options: { callId: opts.callId, name: opts.agentName, kind },
                    }) as Promise<ToolOperation>,
                  undefined,
                  onError,
                );
              async function modelCall<T>(
                opts: ModelOptions,
                execute?: string | (() => ModelCallReturn<T> | PromiseLike<ModelCallReturn<T>>),
              ): Promise<ModelOperation | T> {
                if (typeof execute !== "function")
                  return startChild({ type: "model", options: opts }, execute);
                const h = await startChild({ type: "model", options: opts });
                try {
                  const res = await h.run(execute);
                  await h
                    .complete({ outcome: "completed", result: res })
                    .catch((e) => reportTracingError(onError, e, "complete"));
                  return res.result;
                } catch (err) {
                  await h.fail(err).catch((e) => reportTracingError(onError, e, "complete"));
                  throw err;
                }
              }
              return {
                memory: memoryOp,
                tool: toolOp,
                callSubAgent: delegation("subagent-call"),
                callRemoteAgent: delegation("remote-agent-call"),
                modelCall: modelCall as AttemptOperation["modelCall"],
                async modelStream<T>(
                  opts: ModelOptions,
                  execute: () => ModelStreamReturn<T> | PromiseLike<ModelStreamReturn<T>>,
                ) {
                  const h = await startChild({ type: "model", options: opts });
                  try {
                    const val = await h.run(execute);
                    control.waitUntil(
                      Promise.resolve(val.completion)
                        .then(
                          (res) => h.complete({ outcome: "completed", result: res }),
                          (err) => h.fail(err),
                        )
                        .catch((e) => reportTracingError(onError, e, "complete")),
                    );
                    return val.result;
                  } catch (err) {
                    await h.fail(err).catch((e) => reportTracingError(onError, e, "complete"));
                    throw err;
                  }
                },
              };
            })()
          : actualData.type === "tool"
            ? {
                memory: memoryOp,
                tool: toolOp,
                ...approvalOps({
                  callId: actualData.options.callId,
                  toolName: actualData.options.name,
                }),
              }
            : {};

    const handle: Operation = Object.defineProperties(
      {
        type: actualData.type,
        reference: retainedReference,
        startTimeMs,
        parent: parentReference,
        finished,
        capture: actualCapture,
        attributes: (attributes: Attributes) => updateScope({ attributes }),
        recordError: recordErr,
        complete: async (result = terminalResult ?? {}) => {
          if (!finished) await finish(terminalOf(result));
        },
        fail(error: unknown) {
          recordErr(error);
          return handle.complete({ outcome: "failed", failed: true });
        },
        run<T>(execute: () => T, ceiling?: CaptureDecision): T {
          if (finished) throw new Error("The trace scope has already finished.");
          const scoped = intersectCapture(
            intersectCapture(actualCapture, ceiling),
            telemetry.active()?.capture,
          );
          const delegation =
            actualData.type === "tool" &&
            (actualData.options.kind === "subagent-call" ||
              actualData.options.kind === "remote-agent-call")
              ? actualData.options
              : undefined;
          const callback = delegation
            ? () =>
                withAgentHandoff(
                  {
                    caller: retainedReference,
                    conversationId: identity.conversationId,
                    parentRunId: identity.runId,
                    parentCallId: delegation.callId,
                    agentName: delegation.name,
                    capture: scoped,
                  },
                  execute,
                )
            : execute;
          return runTraceContext(
            telemetry,
            { type: actualData.type, reference: retainedReference, capture: scoped, mcp, memory },
            callback,
            host,
          );
        },
        ...extra,
      },
      {
        startTimeMs: { get: () => startTimeMs, enumerable: true },
        parent: { get: () => parentReference, enumerable: true },
        finished: { get: () => finished, enumerable: true },
        capture: { get: () => actualCapture, enumerable: true },
      },
    );

    const control: ScopeControl = {
      handle,
      callId: actualData.type === "tool" ? actualData.options.callId : undefined,
      get settled() {
        return finished && [...children.values()].every((c) => c.settled);
      },
      get children() {
        return [...children.values()].filter((c) => !c.settled);
      },
      waitUntil(completion) {
        pending.add(completion);
        parent?.waitUntil(completion);
        void completion.then(
          () => pending.delete(completion),
          () => pending.delete(completion),
        );
      },
      useContext(ctx) {
        host = ctx;
        for (const c of children.values()) c.useContext(ctx);
      },
      refine(next, earlierStart) {
        if (finished || operation !== undefined) return;
        if (earlierStart !== undefined && earlierStart < startTimeMs) startTimeMs = earlierStart;
        if (next.type === "tool" && actualData.type === "tool") {
          const known = actualData.options;
          actualData = capturedData(
            {
              type: "tool",
              options: {
                ...known,
                kind: known.kind ?? next.options.kind,
                arguments:
                  known.arguments ??
                  (current().recordInputs ? snapshotContent(next.options.arguments) : undefined),
              },
            },
            actualCapture,
          );
        }
        const again = prepareScope(
          {
            identity,
            data: actualData,
            attempt,
            capture: actualCapture,
            key,
            parent: parentReference,
            startTimeMs,
            links: prepared.links,
          },
          serializer,
        );
        const defined = Object.fromEntries(
          Object.entries(again.attributes).filter(([, v]) => v !== undefined),
        );
        prepared = {
          ...prepared,
          name: again.name,
          kind: again.kind,
          startTimeMs,
          attributes: { ...prepared.attributes, ...defined },
        };
        void onChange();
      },
      narrow(next) {
        actualCapture = { ...intersectCapture(actualCapture, next), emit: actualCapture.emit };
        actualData = capturedData(actualData, actualCapture);
        const kept = (withoutDeclinedContent(prepared.attributes, actualCapture) ??
          prepared.attributes) as Attributes;
        prepared = {
          ...prepared,
          attributes:
            actualData.type === "activation"
              ? {
                  ...kept,
                  "agent.trace.content.input": actualCapture.recordInputs,
                  "agent.trace.content.output": actualCapture.recordOutputs,
                }
              : kept,
        };
        const permitted = withoutDeclinedContent(enrichment, actualCapture) ?? enrichment;
        for (const k of Object.keys(enrichment)) if (!(k in permitted)) delete enrichment[k];
        if (!actualCapture.recordOutputs && terminalResult?.error !== undefined)
          terminalResult = { ...terminalResult, error: undefined };
        operation?.narrow(actualCapture);
        for (const c of children.values()) c.narrow(actualCapture);
        void onChange();
      },
      async release(result) {
        if (finished) await closeChildren(result, result.failed === true || !durable);
        else await finish(terminalOf(result));
      },
      record: () =>
        snapshotRecord(
          {
            version: 1,
            finished,
            terminal: terminalResult,
            usage: totalUsage,
            usageKeys: [...usageKeys],
            attributes: { ...prepared.attributes, ...enrichment },
            childSequence,
            children: [...children.values()].filter((c) => !c.settled).map((c) => c.record()),
            key,
            identity,
            data: actualData,
            capture: actualCapture,
            reference: retainedReference,
            parent: parentReference,
            startTimeMs,
            attempt,
            links: prepared.links,
          },
          serializer,
        ),
      async usage(usage, callKey) {
        if (callKey !== undefined && usageKeys.has(callKey)) return;
        if (callKey !== undefined) usageKeys.add(callKey);
        if (operation !== undefined) applyAttributes(operation, usageAttributes(usage));
        const add = (a?: number, b?: number) => (b === undefined ? a : (a ?? 0) + b);
        totalUsage = {
          inputTokens: add(totalUsage?.inputTokens, usage.inputTokens),
          outputTokens: add(totalUsage?.outputTokens, usage.outputTokens),
          costUsd: add(totalUsage?.costUsd, usage.costUsd),
        };
        await parent?.usage(usage, callKey);
      },
      turnContent(content) {
        if (actualData.type !== "activation") return parent?.turnContent(content);
        if (finished) return;
        const attrs: Record<string, Attributes[string]> = {};
        if (
          content.input !== undefined &&
          prepared.attributes["gen_ai.input.messages"] === undefined
        )
          attrs["gen_ai.input.messages"] = content.input;
        if (content.output !== undefined) attrs["gen_ai.output.messages"] = content.output;
        if (Object.keys(attrs).length > 0) updateScope({ attributes: attrs });
      },
    };

    for (const saved of binding.children ?? []) {
      children.set(
        saved.key,
        await construct(
          saved.identity,
          intersectCapture(saved.capture, actualCapture),
          saved.data,
          control,
          saved.attempt,
          { ...saved, deferred: true, executionContext: host },
          onChange,
        ),
      );
    }
    if (!finished && operation !== undefined && actualData.type === "step")
      operation.addEvent("step.started", undefined, startTimeMs);
    const inputMessages = prepared.attributes["gen_ai.input.messages"];
    if (!finished && actualData.type === "model" && typeof inputMessages === "string")
      turnContentParent?.turnContent({ input: inputMessages });
    return control;
  }

  return {
    start(facts: {
      identity: ScopeIdentity;
      key: string;
      capture: CaptureDecision;
      data: ScopeData;
      parent?: TraceReference;
      reference?: TraceReference;
      startTimeMs?: number;
      links?: readonly TraceLink[];
      context?: ExecutionContext;
      onChange?: () => Promise<void>;
    }): Promise<ScopeControl> {
      return construct(
        facts.identity,
        facts.capture,
        facts.data,
        undefined,
        undefined,
        {
          key: facts.key,
          parent: facts.parent,
          reference: facts.reference,
          sample: facts.reference !== undefined && facts.data.type === "activation",
          startTimeMs: facts.startTimeMs,
          links: facts.links,
          executionContext: facts.context,
        },
        facts.onChange ?? (() => Promise.resolve()),
      );
    },
    async restore(
      snapshot: unknown,
      options: {
        capture?: CaptureDecision;
        context?: ExecutionContext;
        onChange?: () => Promise<void>;
      } = {},
    ): Promise<ScopeControl | undefined> {
      if (!validSnapshot(snapshot)) {
        report(new Error("Invalid tracing checkpoint."), { phase: "restore" });
        return undefined;
      }
      return construct(
        snapshot.identity,
        intersectCapture(snapshot.capture, options.capture),
        snapshot.data,
        undefined,
        snapshot.attempt,
        { ...snapshot, deferred: true, executionContext: options.context },
        options.onChange ?? (() => Promise.resolve()),
      );
    },
  };
}
