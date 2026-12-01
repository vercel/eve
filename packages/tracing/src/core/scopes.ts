import { randomBytes } from "node:crypto";
import { boundedTraceError } from "../adapters/serialization.js";
import {
  reportTracingError,
  wrappedOperation,
  type ApprovalInput,
  type ApprovalOperation,
  type AttemptInput,
  type AttemptOperation,
  type Completion,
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
  ActiveOperation,
  AgentTelemetry,
  Attributes,
  CaptureDecision,
  ContentSerializer,
  ExecutionContext,
  ModelOptions,
  PreparedSpan,
  ScopeData,
  ScopeIdentity,
  ScopeRecord,
  ScopeTerminal,
  SpanWriter,
  TraceErrorHandler,
  TraceLink,
  TraceReference,
  Usage,
} from "./types.js";

const UNFINISHED_CHILDREN = 10000;
const NO_CAPTURE: CaptureDecision = { emit: false, recordInputs: false, recordOutputs: false };
const DEFERRED_WHEN_DURABLE = new Set<ScopeData["type"]>(["activation", "tool", "approval"]);
const OUTLIVES_ATTEMPT = new Set<ScopeData["type"]>(["tool", "approval"]);
const ZERO_REFERENCE: TraceReference = {
  traceId: "0".repeat(32),
  spanId: "0".repeat(16),
  traceFlags: 0,
};

interface Construction extends Partial<ScopeRecord> {
  readonly key: string;
  readonly deferred?: boolean;
  readonly executionContext?: ExecutionContext;
  readonly sample?: boolean;
}

export interface TraceOperation extends SpanWriter {
  readonly capture: CaptureDecision;
  readonly finished: boolean;
  run<T>(execute: () => T): T;
  narrow(capture: CaptureDecision): void;
}

export interface ScopeControl extends Operation {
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

export function runTraceContext<T>(
  telemetry: Pick<AgentTelemetry, "run" | "suppressed">,
  operation: ActiveOperation,
  execute: () => T,
  host?: ExecutionContext,
): T {
  let entered = false;
  const enter = () => {
    entered = true;
    return execute();
  };
  try {
    return telemetry.run(operation, enter, host);
  } catch (error) {
    if (entered) throw error;
    if (telemetry.suppressed !== undefined) {
      try {
        return telemetry.suppressed(enter);
      } catch (inner) {
        if (entered) throw inner;
      }
    }
    return execute();
  }
}

export function createSpanWriter(input: {
  telemetry: Pick<AgentTelemetry, "startSpan" | "run" | "suppressed">;
  onError?: TraceErrorHandler;
}) {
  const safely = <T>(
    execute: () => T,
    phase: "start" | "complete" = "complete",
    reference?: TraceReference,
  ) => {
    try {
      return execute();
    } catch (error) {
      try {
        input.onError?.(error, { phase, reference });
      } catch {}
      return undefined;
    }
  };
  return {
    start(
      span: PreparedSpan,
      capture: CaptureDecision,
      host?: ExecutionContext,
      reserved?: TraceReference,
    ): TraceOperation {
      const writer = capture.emit
        ? safely(
            () =>
              input.telemetry.startSpan(
                {
                  ...span,
                  attributes: (withoutDeclinedContent(span.attributes, capture) ??
                    span.attributes) as Attributes,
                },
                { reference: reserved, context: host },
              ),
            "start",
            reserved,
          )
        : undefined;
      const reference = writer?.reference ?? ZERO_REFERENCE;
      let finished = false;
      const permitted = (attributes: Attributes) =>
        (withoutDeclinedContent(attributes, capture) ?? attributes) as Attributes;
      return {
        reference,
        get capture() {
          return capture;
        },
        get finished() {
          return finished;
        },
        narrow(next) {
          capture = intersectCapture(capture, next);
        },
        setAttribute(key, value) {
          const kept = withoutDeclinedContent({ [key]: value }, capture);
          if (!finished && (kept === undefined || key in kept))
            safely(() =>
              writer?.setAttribute(key, kept === undefined ? value : (kept[key] as typeof value)),
            );
        },
        addEvent(name, attributes, timeMs) {
          if (!finished)
            safely(() => writer?.addEvent(name, attributes && permitted(attributes), timeMs));
        },
        fail(error, type) {
          if (!finished)
            safely(() =>
              writer?.fail(
                capture.recordOutputs ? error : undefined,
                type ?? (error instanceof Error ? error.name : undefined),
              ),
            );
        },
        setStatus(code) {
          if (!finished) safely(() => writer?.setStatus(code));
        },
        end(timeMs) {
          if (finished) return;
          finished = true;
          safely(() => writer?.end(timeMs));
        },
        run: (execute) =>
          finished
            ? execute()
            : runTraceContext(
                input.telemetry,
                { type: span.type, reference, capture },
                execute,
                host,
              ),
      };
    },
  };
}

const segment = (value: string | number): string => encodeURIComponent(String(value));

function semanticKey(data: ScopeData): string | undefined {
  if (data.type === "step")
    return `step:${segment(data.options.index)}:${segment(data.options.attempt ?? 0)}`;
  if (data.type === "tool") return `tool:${segment(data.options.callId)}`;
  if (data.type === "approval") return `approval:${segment(data.options.requestId)}`;
  return undefined;
}

const terminalOf = (result: Completion): ScopeTerminal => ({
  ...result,
  model: result.result ?? result.model,
  failed: result.failed || result.outcome === "failed",
  errorCode: result.errorType ?? result.errorCode,
});

function findToolControl(parent: ScopeControl, callId: string): ToolOperation | undefined {
  for (const next of parent.children) {
    if (next.type === "tool" && next.callId === callId) return next.handle as ToolOperation;
    if (next.type === "step" || next.type === "tool") {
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
  const { telemetry, durable } = input;
  const serializer = boundedSerializer(input.serializer, input.onError);
  const engine = createSpanWriter({ telemetry, onError: input.onError });
  const report: TraceErrorHandler = (error, context) => {
    try {
      input.onError?.(error, context);
    } catch {}
  };
  const noop = () => Promise.resolve();
  const underActive = (capture: CaptureDecision): CaptureDecision =>
    intersectCapture(capture, telemetry.active()?.capture);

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
    prepared: PreparedSpan,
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
    if (data.type !== "activation")
      return parent && { ...parent, spanId: ids.spanId(key), isRemote: false };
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

  async function construct(
    identity: ScopeIdentity,
    capture: CaptureDecision,
    data: ScopeData,
    parent: ScopeControl | undefined,
    attempt: ScopeRecord["attempt"],
    binding: Construction,
    onChange: () => Promise<void>,
  ): Promise<ScopeControl> {
    const build = (capture: CaptureDecision, data: ScopeData, binding: Construction) =>
      constructOperation(identity, capture, data, parent, attempt, binding, onChange);
    try {
      return await build(capture, data, binding);
    } catch (error) {
      report(error, { phase: "start", operation: data.type, reference: binding.reference });
      const reference = {
        traceId:
          binding.reference?.traceId ??
          parent?.reference.traceId ??
          binding.parent?.traceId ??
          randomBytes(16).toString("hex"),
        spanId: binding.reference?.spanId ?? randomBytes(8).toString("hex"),
        traceFlags: 0,
      };
      return build(NO_CAPTURE, capturedData(data, NO_CAPTURE), {
        ...binding,
        sample: false,
        reference,
      });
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
    const terminalError = binding.terminal?.error;
    if (
      terminalError !== null &&
      typeof terminalError === "object" &&
      !(terminalError instanceof Error) &&
      "message" in terminalError &&
      typeof terminalError.message === "string"
    ) {
      const error = new Error(terminalError.message);
      error.name = binding.terminal?.errorCode ?? "Error";
      binding = { ...binding, terminal: { ...binding.terminal, error } };
    }
    const { key } = binding;
    let startTimeMs = binding.startTimeMs ?? Date.now();
    const parentReference = binding.parent ?? parent?.reference;
    if (capture.emit) capture = underActive(capture);
    const captured = capturedData(data, capture);
    let prepared = prepareScope(
      {
        identity,
        data: captured,
        attempt,
        capture,
        key,
        parent: parentReference,
        startTimeMs,
        links: binding.links,
      },
      serializer,
    );
    prepared = { ...prepared, attributes: { ...prepared.attributes, ...binding.attributes } };
    let actualData = snapshotRecord(
      {
        key,
        identity,
        data: captured,
        capture,
        reference: binding.reference ?? ZERO_REFERENCE,
        startTimeMs,
      },
      serializer,
    ).data;
    const deferred = binding.deferred ?? (durable && DEFERRED_WHEN_DURABLE.has(actualData.type));
    let host = binding.executionContext;
    let reference = binding.reference ?? reserve(data, key, parentReference, prepared, capture);
    if (binding.sample === true && reference !== undefined) {
      reference = {
        ...reference,
        traceFlags:
          (reference.traceFlags & 1) !== 0 &&
          capture.emit &&
          (parentReference !== undefined ||
            (telemetry.samples?.(reference.traceId, prepared) ?? true))
            ? 1
            : 0,
      };
    }
    let operation = deferred ? undefined : engine.start(prepared, capture, host, reference);
    const retainedReference = reference ?? operation?.reference;
    if (retainedReference === undefined)
      throw new Error("A deferred trace scope requires a reserved reference.");
    const sampled = (retainedReference.traceFlags & 1) !== 0;
    let actualCapture = {
      emit: capture.emit && sampled,
      recordInputs: capture.emit && sampled && capture.recordInputs,
      recordOutputs: capture.emit && sampled && capture.recordOutputs,
    };
    actualData = capturedData(actualData, actualCapture);

    let finished = binding.finished ?? false;
    let terminalResult = binding.terminal;
    const children = new Map<string, ScopeControl>();
    const pending = new Set<Promise<void>>();
    let childSequence = binding.childSequence ?? 0;
    let totalUsage = binding.usage;
    const usageKeys = new Set(binding.usageKeys ?? []);
    const enrichment: Record<string, Attributes[string]> = {};
    let scope!: ScopeControl;

    const current = (): CaptureDecision => underActive(actualCapture);
    const currentWith = (ceiling?: CaptureDecision): CaptureDecision =>
      intersectCapture(underActive(actualCapture), ceiling);
    const permitted = (attributes: Attributes): Attributes =>
      (withoutDeclinedContent(attributes, current()) ?? attributes) as Attributes;

    function enrich(attributes: Attributes): void {
      const kept = permitted(attributes);
      Object.assign(enrichment, kept);
      if (operation !== undefined) applyAttributes(operation, kept);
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
        if (all || !container || !OUTLIVES_ATTEMPT.has(next.type))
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
          if (output !== undefined) turnContentParent()?.turnContent({ output });
        }
      }
      operation.end(result.endTimeMs);
      await onChange();
    }

    const mcp = mcpLifecycle({ serializer, ...actualCapture, write: enrich, error: recordErr });
    const memory = actualData.type === "tool" ? memoryToolLifecycle(enrich) : undefined;
    const turnContentParent = () => (parent?.type === "step" ? parent : undefined);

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
        return existing;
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
        scope,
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
      return next;
    }

    function findChild<T extends Operation>(target: ScopeData): T | undefined {
      const name = semanticKey(target);
      const found = name === undefined ? undefined : children.get(`${key}/${name}`);
      return found === undefined || found.settled ? undefined : (found.handle as T);
    }

    const begin = <H extends Operation>(
      childData: ScopeData,
      childKey?: string,
      options?: Parameters<typeof startChild>[2],
    ) => startChild(childData, childKey, options) as Promise<H>;
    const wrap = <I, H extends Operation>(start: (input: I) => Promise<H>, fallback?: Completion) =>
      wrappedOperation(start, fallback, input.onError);
    const toolOp = wrap<ToolInput, ToolOperation>(({ startTimeMs, ...options }: ToolInput) =>
      begin({ type: "tool", options }, undefined, { startTimeMs }),
    );
    const memoryOp = wrap<MemoryOpInput, Operation>((options) =>
      begin({ type: "memory", options }),
    );
    const approvalOps = (call?: { callId: string; toolName: string }) => ({
      findApproval: (requestId: string) =>
        findChild<ApprovalOperation>({ type: "approval", options: { requestId, ...call } }),
      approval: wrap<ApprovalInput, ApprovalOperation>(
        (options) => begin({ type: "approval", options: { ...options, ...call } }),
        { outcome: "ignored" },
      ),
    });
    const delegation = (kind: string) =>
      wrap<{ callId: string; agentName: string }, ToolOperation>((options) =>
        begin({ type: "tool", options: { callId: options.callId, name: options.agentName, kind } }),
      );
    const modelCall = async <T>(
      options: ModelOptions,
      execute?: string | (() => ModelCallReturn<T> | PromiseLike<ModelCallReturn<T>>),
    ): Promise<ModelOperation | T> => {
      if (typeof execute !== "function") return begin({ type: "model", options }, execute);
      const handle = await begin<ModelOperation>({ type: "model", options });
      try {
        const result = await handle.run(execute);
        await handle
          .complete({ outcome: "completed", result })
          .catch((error) => reportTracingError(input.onError, error, "complete"));
        return result.result;
      } catch (error) {
        await handle
          .fail(error)
          .catch((failure) => reportTracingError(input.onError, failure, "complete"));
        throw error;
      }
    };
    async function modelStream<T>(
      options: ModelOptions,
      execute: () => ModelStreamReturn<T> | PromiseLike<ModelStreamReturn<T>>,
    ): Promise<T> {
      const handle = await begin<ModelOperation>({ type: "model", options });
      try {
        const value = await handle.run(execute);
        scope.waitUntil(
          Promise.resolve(value.completion)
            .then(
              (result) => handle.complete({ outcome: "completed", result }),
              (error) => handle.fail(error),
            )
            .catch((error) => reportTracingError(input.onError, error, "complete")),
        );
        return value.result;
      } catch (error) {
        await handle
          .fail(error)
          .catch((failure) => reportTracingError(input.onError, failure, "complete"));
        throw error;
      }
    }
    const modelTools = { memory: memoryOp, tool: toolOp };
    const toolExtras = {
      ...modelTools,
      ...approvalOps(
        actualData.type === "tool"
          ? { callId: actualData.options.callId, toolName: actualData.options.name }
          : undefined,
      ),
    };
    const attemptExtras = {
      ...modelTools,
      callSubAgent: delegation("subagent-call"),
      callRemoteAgent: delegation("remote-agent-call"),
      modelCall,
      modelStream,
    };
    const turnExtras = {
      memory: memoryOp,
      ...approvalOps(),
      links: (links: readonly TraceLink[]) => updateScope({ links }),
      modelCall: (options: ModelOptions, childKey?: string) =>
        begin({ type: "model", options }, childKey),
      findAttempt: ({ stepIndex, attempt: index }: { stepIndex: number; attempt: number }) =>
        findChild<AttemptOperation>({
          type: "step",
          options: { index: stepIndex, attempt: index },
        }),
      findTool: (callId: string) => findToolControl(scope, callId),
      attempt: wrap<AttemptInput, AttemptOperation>((options) =>
        begin(
          {
            type: "step",
            options: {
              index: options.stepIndex,
              attempt: options.attempt,
              runtimeContext: options.runtimeContext,
              channel: options.channel,
            },
          },
          undefined,
          { links: options.links },
        ),
      ),
    };

    scope = {
      type: actualData.type,
      reference: retainedReference,
      parent: parentReference,
      get handle(): Operation {
        return scope;
      },
      callId: actualData.type === "tool" ? actualData.options.callId : undefined,
      get startTimeMs() {
        return startTimeMs;
      },
      get finished() {
        return finished;
      },
      get capture() {
        return actualCapture;
      },
      get settled() {
        return finished && [...children.values()].every((child) => child.settled);
      },
      get children() {
        return [...children.values()].filter((child) => !child.settled);
      },
      attributes: (attributes: Attributes) => updateScope({ attributes }),
      recordError: recordErr,
      complete: async (result = terminalResult ?? {}) => {
        if (!finished) await finish(terminalOf(result));
      },
      fail(error: unknown) {
        recordErr(error);
        return scope.complete({ outcome: "failed", failed: true });
      },
      run<T>(execute: () => T, ceiling?: CaptureDecision): T {
        if (finished) throw new Error("The trace scope has already finished.");
        const scoped = currentWith(ceiling);
        const delegated =
          actualData.type === "tool" &&
          (actualData.options.kind === "subagent-call" ||
            actualData.options.kind === "remote-agent-call")
            ? actualData.options
            : undefined;
        const callback = delegated
          ? () =>
              withAgentHandoff(
                {
                  caller: retainedReference,
                  conversationId: identity.conversationId,
                  parentRunId: identity.runId,
                  parentCallId: delegated.callId,
                  agentName: delegated.name,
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
      waitUntil(completion) {
        pending.add(completion);
        parent?.waitUntil(completion);
        void completion.then(
          () => pending.delete(completion),
          () => pending.delete(completion),
        );
      },
      useContext(context) {
        host = context;
        for (const child of children.values()) child.useContext(context);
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
        const kept = permitted(prepared.attributes);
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
        const allowed = withoutDeclinedContent(enrichment, actualCapture);
        if (allowed !== undefined)
          for (const k of Object.keys(enrichment)) if (!(k in allowed)) delete enrichment[k];
        if (!actualCapture.recordOutputs && terminalResult?.error !== undefined)
          terminalResult = { ...terminalResult, error: undefined };
        operation?.narrow(actualCapture);
        for (const child of children.values()) child.narrow(actualCapture);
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
            children: [...children.values()]
              .filter((child) => !child.settled)
              .map((child) => child.record()),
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
        const attributes: Record<string, Attributes[string]> = {};
        if (
          content.input !== undefined &&
          prepared.attributes["gen_ai.input.messages"] === undefined
        )
          attributes["gen_ai.input.messages"] = content.input;
        if (content.output !== undefined) attributes["gen_ai.output.messages"] = content.output;
        if (Object.keys(attributes).length > 0) updateScope({ attributes });
      },
      ...(actualData.type === "activation"
        ? turnExtras
        : actualData.type === "step"
          ? attemptExtras
          : actualData.type === "tool"
            ? toolExtras
            : {}),
    };

    for (const saved of binding.children ?? []) {
      children.set(
        saved.key,
        await construct(
          saved.identity,
          intersectCapture(saved.capture, actualCapture),
          saved.data,
          scope,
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
      turnContentParent()?.turnContent({ input: inputMessages });
    return scope;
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
        facts.onChange ?? noop,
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
        options.onChange ?? noop,
      );
    },
  };
}
