import { createInstrumentationHooks } from "#instrumentation/hooks.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import {
  AuthKey,
  ChannelInstrumentationKey,
  ConversationIdKey,
  InitiatorAuthKey,
  OccurrenceIdKey,
  OtelTraceEnabledKey,
  ParentTraceContextKey,
  ParentSessionKey,
  ScheduleIdKey,
  SessionTitleKey,
  SessionTraceSeedKey,
  TraceRootKey,
} from "#context/keys.js";
import { setChannelContext } from "#execution/channel-context.js";
import { commitOf } from "#harness/session-machine/commit.js";
import { enterSessionProjectionAt } from "#harness/session-machine/current.js";
import { type InstrumentationHooks } from "#instrumentation/lifecycle.js";
import { instrumentMemoryOperation } from "#instrumentation/memory.js";
import type { StepInstrumentation, StepInstrumentationAttempt } from "#harness/types.js";
import {
  bindInstrumentationRuntime,
  bindSessionInstrumentation,
  initializeSessionInstrumentation,
  registerInstrumentationRuntime,
  type ExecutionInstrumentation,
  type InstrumentationRuntime,
} from "#instrumentation/runtime.js";
import { AgentSpanIdGenerator } from "@vercel/agent-runs";
import { ContextAgentTraceStateStore } from "#instrumentation/tracing/eve/agent-trace-context-store.js";
import type { TraceCapturePolicy } from "#instrumentation/tracing/eve/otel-declaration.js";
import { readForwardedAudienceBaggage, writeForwardedAudienceBaggage } from "#protocol/baggage.js";
import { ConversationContextKey } from "#context/conversation-context.js";
import { captureLogRecords } from "#testing/log-records.js";

const boundSession = {
  agentName: "test-agent",
  rootSessionId: "session-1",
  sessionId: "session-1",
};

const allowsInputs: TraceCapturePolicy = () => ({
  emit: true,
  recordInputs: true,
  recordOutputs: false,
});

function createRuntime(
  hooks: InstrumentationHooks,
  tracePolicy?: TraceCapturePolicy,
): InstrumentationRuntime {
  return {
    forceFlush: async () => undefined,
    idGenerator: new AgentSpanIdGenerator(),
    hooks,
    otelSettings: {
      tracePolicy,
      traceChannelRequests: false,
    },
    runInContext: (_operation, execute) => execute(),
    shutdown: async () => undefined,
  };
}

function createContext(audience: "private" | "public" | "unknown" = "public"): ContextContainer {
  const ctx = new ContextContainer();
  ctx.set(ChannelInstrumentationKey, {
    kind: "channel:test",
    metadata: {},
  });
  ctx.set(ConversationContextKey, {
    audience,
    channel: { kind: "channel:test", name: "test" },
    environment: "production",
    principalType: "anonymous",
  });
  return ctx;
}

async function emitAttemptModelStarted(attempt: StepInstrumentationAttempt) {
  const integrations = attempt.telemetry?.integrations;
  const bridge = Array.isArray(integrations) ? integrations[0] : integrations;
  Reflect.apply(bridge!.onStart!, bridge, [
    { modelId: "test-model", operationId: "ai.streamText", provider: "test" },
  ]);
  await Reflect.apply(bridge!.onStepStart!, bridge, [{ stepNumber: 0 }]);
}

async function readTelemetry(instrumentation: ExecutionInstrumentation | undefined) {
  return instrumentation?.prepareExecution().runStep(
    {
      environment: "test",
      eveVersion: "0.0.0",
      hasInput: false,
      session: { sessionId: "session-1" },
    },
    async (scope) =>
      scope.prepareAttempt({ runId: "run_0", attempt: 0, stepIndex: 0, turnId: "turn-1" })
        .telemetry,
  );
}

beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("eve.instrumentation-runtime")];
});

function initializeRemoteSession(
  tracePolicy: TraceCapturePolicy,
  input: {
    readonly ceiling?: { readonly recordInputs: boolean; readonly recordOutputs: boolean };
    readonly liveAudience?: "private" | "public" | "unknown";
    readonly originAudience?: "private" | "public" | "unknown";
  } = {},
): ContextContainer {
  const originAudience = input.originAudience ?? "public";
  const ctx = createContext(input.liveAudience ?? originAudience);
  registerInstrumentationRuntime({
    ...createRuntime({ capturesContent: true, publish: vi.fn() }, tracePolicy),
    idGenerator: new AgentSpanIdGenerator(),
    prepareSessionTrace: vi.fn().mockResolvedValue(undefined),
  });
  ctx.set(ParentTraceContextKey, {
    forwardedTracePolicy: {
      ceiling: input.ceiling ?? { recordInputs: true, recordOutputs: true },
      originAudience,
    },
    spanId: "c".repeat(16),
    traceFlags: 1,
    traceId: "d".repeat(32),
  });
  const logs = captureLogRecords();
  initializeSessionInstrumentation({ agentName: "remote-agent", ctx });
  expect(logs.records).toContainEqual(
    expect.objectContaining({ level: "info", message: "resolved forwarded trace policy" }),
  );
  return ctx;
}

describe("initializeSessionInstrumentation", () => {
  it("applies the receiver trace policy to a forwarded public audience", () => {
    const ctx = initializeRemoteSession(() => ({
      emit: true,
      recordInputs: false,
      recordOutputs: true,
    }));

    expect(ctx.get(SessionTraceSeedKey)).toMatchObject({
      decision: { action: "record", recordInputs: false, recordOutputs: true },
      traceFlags: 1,
    });
  });

  it("retains full capture for a sampled public remote trace", async () => {
    const ctx = initializeRemoteSession(() => true);

    expect(ctx.get(SessionTraceSeedKey)).toMatchObject({
      decision: { action: "record", recordInputs: true, recordOutputs: true },
      traceFlags: 1,
    });
    expect(ctx.get(ParentTraceContextKey)).toMatchObject({ traceFlags: 1 });
    expect(ctx.get(ParentTraceContextKey)).toMatchObject({
      spanId: "c".repeat(16),
      traceId: "d".repeat(32),
    });
    expect(ctx.get(SessionTraceSeedKey)?.spanId).not.toBe("c".repeat(16));
    expect(ctx.get(SessionTraceSeedKey)?.traceId).toBe("d".repeat(32));
    expect(ctx.get(ParentTraceContextKey)).not.toHaveProperty("forwardedTracePolicy");
    expect(ctx.get(SessionTraceSeedKey)?.forwardedTracePolicy).toEqual({
      ceiling: { recordInputs: true, recordOutputs: true },
      originAudience: "public",
    });
    expect(
      await readTelemetry(
        bindSessionInstrumentation({
          agentName: "remote-agent",
          ctx,
          rootSessionId: "session-1",
          sessionId: "session-1",
        }),
      ),
    ).toMatchObject({ recordInputs: true, recordOutputs: true });
  });

  it.each([
    ["unknown", true],
    ["private", false],
  ] as const)(
    "applies the live %s delivery audience independently from a public origin",
    async (deliveryAudience, recordsContent) => {
      const ctx = initializeRemoteSession(() => true, { liveAudience: deliveryAudience });

      const telemetry = await readTelemetry(
        bindSessionInstrumentation({
          agentName: "remote-agent",
          ctx,
          rootSessionId: "session-1",
          sessionId: "session-1",
        }),
      );
      expect(telemetry).toMatchObject({
        recordInputs: recordsContent,
        recordOutputs: recordsContent,
      });
    },
  );

  it("does not let a forwarded policy override a receiver drop decision", () => {
    const ctx = initializeRemoteSession(() => false);

    expect(ctx.get(SessionTraceSeedKey)).toMatchObject({
      decision: { action: "drop" },
      traceFlags: 0,
    });
    expect(ctx.get(ParentTraceContextKey)).toMatchObject({
      decision: { action: "drop" },
      traceFlags: 0,
    });
  });

  it("allows private content only within both hop ceilings", async () => {
    const ctx = initializeRemoteSession(
      () => ({ emit: true, recordInputs: true, recordOutputs: true }),
      {
        ceiling: { recordInputs: true, recordOutputs: false },
        liveAudience: "unknown",
        originAudience: "private",
      },
    );

    expect(ctx.get(SessionTraceSeedKey)?.decision).toEqual({
      action: "record",
      recordInputs: true,
      recordOutputs: false,
      explicitContentAudience: "private",
    });
    await expect(
      readTelemetry(
        bindSessionInstrumentation({
          agentName: "remote-agent",
          ctx,
          rootSessionId: "session-1",
          sessionId: "session-1",
        }),
      ),
    ).resolves.toMatchObject({ recordInputs: true, recordOutputs: false });
  });

  it("redacts runtime-context model input when the forwarded ceiling denies inputs", async () => {
    const logs = captureLogRecords();
    const ctx = createContext("public");
    const runtime: InstrumentationRuntime = {
      ...createRuntime({ capturesContent: true, publish: vi.fn() }, () => ({
        emit: true,
        recordInputs: true,
        recordOutputs: true,
      })),
      runtimeContextResolvers: [(event) => ({ messageCount: event.modelInput.messages.length })],
    };
    registerInstrumentationRuntime({
      ...runtime,
      idGenerator: new AgentSpanIdGenerator(),
      prepareSessionTrace: vi.fn().mockResolvedValue(undefined),
    });
    ctx.set(ParentTraceContextKey, {
      forwardedTracePolicy: {
        ceiling: { recordInputs: false, recordOutputs: true },
        originAudience: "public",
      },
      spanId: "c".repeat(16),
      traceFlags: 1,
      traceId: "d".repeat(32),
    });
    initializeSessionInstrumentation({ agentName: "remote-agent", ctx });

    const messageCount = await bindSessionInstrumentation({
      agentName: "remote-agent",
      ctx,
      rootSessionId: "session-1",
      sessionId: "session-1",
    })
      ?.prepareExecution()
      .runStep(
        {
          environment: "test",
          eveVersion: "0.0.0",
          hasInput: true,
          session: { sessionId: "session-1" },
        },
        async (scope) =>
          scope.resolveRuntimeContext({
            attempt: 0,
            emissionState: {
              runId: "run_0",
              sessionStarted: true,
              sequence: 0,
              stepIndex: 0,
              turnId: "turn-1",
            },
            environment: "test",
            modelInput: {
              instructions: "private",
              messages: [{ content: "secret", role: "user" }],
            },
            session: { sessionId: "session-1" } as never,
          })?.["messageCount"],
      );

    expect(messageCount).toBe(0);
    expect(logs.records).toContainEqual(
      expect.objectContaining({
        level: "info",
        message: "resolved forwarded trace policy",
        fields: expect.objectContaining({ ceilingEffective: "i0o1", ceilingIn: "i0o1" }),
      }),
    );
  });

  it("narrows monotonically across a three-hop chain", () => {
    const receiverPolicies = [
      { emit: true, recordInputs: true, recordOutputs: true },
      { emit: true, recordInputs: false, recordOutputs: true },
      { emit: true, recordInputs: true, recordOutputs: false },
    ] as const;
    let ceiling = { recordInputs: true, recordOutputs: true };

    for (const receiverPolicy of receiverPolicies) {
      const previous = ceiling;
      const ctx = initializeRemoteSession(() => receiverPolicy, {
        ceiling: previous,
        originAudience: "private",
      });
      const decision = ctx.get(SessionTraceSeedKey)?.decision;
      expect(decision?.action).toBe("record");
      if (decision?.action !== "record") throw new Error("Expected a record decision");
      ceiling = {
        recordInputs: decision.recordInputs,
        recordOutputs: decision.recordOutputs,
      };
      expect(Number(ceiling.recordInputs)).toBeLessThanOrEqual(Number(previous.recordInputs));
      expect(Number(ceiling.recordOutputs)).toBeLessThanOrEqual(Number(previous.recordOutputs));
      const relayed = readForwardedAudienceBaggage(
        writeForwardedAudienceBaggage(undefined, {
          ceiling,
          originAudience: "private",
        }) ?? null,
      );
      expect(relayed).toEqual({ ceiling, originAudience: "private" });
      if (typeof relayed !== "object") throw new Error("Expected a relayed trace assertion");
      ceiling = relayed.ceiling;
    }

    expect(ceiling).toEqual({ recordInputs: false, recordOutputs: false });
  });

  it("drops the independent trace when a local parent decision drops", () => {
    const ctx = createContext("public");
    ctx.set(ParentTraceContextKey, {
      decision: { action: "drop" },
      spanId: "c".repeat(16),
      traceFlags: 1,
      traceId: "d".repeat(32),
    });
    registerInstrumentationRuntime({
      ...createRuntime({ capturesContent: true, publish: vi.fn() }, () => false),
      idGenerator: new AgentSpanIdGenerator(),
      prepareSessionTrace: vi.fn().mockResolvedValue(undefined),
    });
    initializeSessionInstrumentation({
      agentName: "local-subagent",
      ctx,
    });

    expect(ctx.get(SessionTraceSeedKey)).toMatchObject({
      decision: { action: "drop" },
      traceFlags: 0,
    });
    expect(ctx.get(ParentTraceContextKey)).toMatchObject({ traceFlags: 1 });
  });

  it("does not widen an unsampled parent with a record decision", () => {
    registerInstrumentationRuntime(createRuntime({ capturesContent: true, publish: vi.fn() }));
    const ctx = createContext("public");
    ctx.set(ParentTraceContextKey, {
      decision: { action: "record", recordInputs: true, recordOutputs: true },
      spanId: "c".repeat(16),
      traceFlags: 0,
      traceId: "d".repeat(32),
    });
    initializeSessionInstrumentation({ agentName: "local-subagent", ctx });
    expect(ctx.get(SessionTraceSeedKey)).toMatchObject({
      decision: { action: "drop" },
      traceFlags: 0,
    });
    expect(ctx.get(SessionTraceSeedKey)?.traceId).toBe("d".repeat(32));
  });
});

describe("bindInstrumentationRuntime", () => {
  it("carries the bound trace session through methods called under another session's context", async () => {
    const publish = vi.fn();
    const prepareSessionTrace = vi.fn(async (_event: unknown) => ({
      spanId: "a".repeat(16),
      traceId: "b".repeat(32),
      traceFlags: 1,
    }));
    const prepareTurnTrace = vi.fn(async (_event: unknown) => ({
      spanId: "a".repeat(16),
      traceId: "b".repeat(32),
      traceFlags: 1,
    }));
    const ctx = createContext();
    ctx.set(TraceRootKey, { kind: "own" });
    const other = createContext();
    other.set(TraceRootKey, { kind: "inherited", sessionId: "unrelated" });
    const bound = bindInstrumentationRuntime(
      {
        ...createRuntime({ capturesContent: true, publish }),
        prepareSessionTrace,
        prepareTurnTrace,
        memoryOperations: true,
      },
      ctx,
      boundSession,
    )!;
    await contextStorage.run(other, async () => {
      await bound.preparePreamble({ sequence: 0, sessionStarted: false, turnId: "turn_0" });
      await bound.memory!.execute(
        {
          idempotencyKey: "memory",
          operationName: "search_memory",
          phase: "turn.started",
          slot: "notes",
          storeId: "store",
        },
        async () => ({ value: undefined }),
      );
      await bound.prepareExecution().runStep(
        {
          environment: "test",
          eveVersion: "test",
          hasInput: true,
          session: { sessionId: boundSession.sessionId },
        },
        async (step) => {
          const attempt = step.prepareAttempt({
            runId: "run_0",
            attempt: 0,
            stepIndex: 0,
            turnId: "turn_0",
          });
          await emitAttemptModelStarted(attempt);
        },
      );
    });
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: expect.objectContaining({ traceSessionId: boundSession.sessionId }),
        type: "model.started",
      }),
    );
    expect(prepareSessionTrace.mock.calls[0]?.[0]).toMatchObject({
      traceSessionId: boundSession.sessionId,
    });
    expect(prepareTurnTrace.mock.calls[0]?.[0]).toMatchObject({
      traceSessionId: boundSession.sessionId,
    });
    expect(
      publish.mock.calls
        .map(([event]) => event)
        .filter((event) => event.type.startsWith("memory."))
        .every((event) => event.traceSessionId === boundSession.sessionId),
    ).toBe(true);
  });
  it("initializes conversation identity without worker controls when no runtime is loaded", () => {
    const ctx = new ContextContainer();
    expect(bindInstrumentationRuntime(undefined, ctx, boundSession)).toBeUndefined();
    expect(ctx.get(ConversationIdKey)).toBe(boundSession.rootSessionId);
  });

  it.each([true, false])("preserves effective correlation (runtime installed: %s)", (installed) => {
    const ctx = createContext();
    ctx.set(ParentSessionKey, {
      callId: "call",
      sessionId: "parent",
      rootSessionId: "effective-root",
      turn: { id: "turn", sequence: 0 },
    });
    const runtime = installed
      ? createRuntime({ capturesContent: true, publish: vi.fn() })
      : undefined;
    bindInstrumentationRuntime(runtime, ctx, boundSession);
    expect(ctx.get(ConversationIdKey)).toBe("effective-root");
    ctx.set(ConversationIdKey, "original-conversation");
    bindInstrumentationRuntime(runtime, ctx, boundSession);
    expect(ctx.get(ConversationIdKey)).toBe("original-conversation");
  });

  it("keeps the durable audience when projection metadata changes", async () => {
    const ctx = createContext("public");
    const instrumentation = bindInstrumentationRuntime(
      createRuntime({ capturesContent: true, publish: vi.fn() }),
      ctx,
      boundSession,
    );

    ctx.set(ChannelInstrumentationKey, {
      kind: "channel:test",
      metadata: { audience: "private" },
    });

    expect(await readTelemetry(instrumentation)).toMatchObject({
      recordInputs: true,
      recordOutputs: true,
    });
  });

  it("binds provider hooks to the step-entry agent and channel", async () => {
    const boundHooks: InstrumentationHooks = { capturesContent: false, publish: vi.fn() };
    const forTrace = vi.fn(() => boundHooks);
    const ctx = createContext("private");
    const instrumentation = bindInstrumentationRuntime(
      createRuntime({ capturesContent: false, forTrace, publish: vi.fn() }),
      ctx,
      { ...boundSession, agentName: "Weather Display Name" },
    );

    await readTelemetry(instrumentation);

    expect(forTrace).toHaveBeenCalledExactlyOnceWith(
      {
        agentName: "Weather Display Name",
        audience: "private",
        channel: { kind: "channel:test", name: "test" },
        environment: "production",
        principalType: "anonymous",
      },
      { ceiling: undefined, ctx },
    );
  });

  it.each([
    ["public", undefined, true],
    ["private", undefined, false],
    ["public", { action: "drop" }, false],
    ["public", { action: "record", recordInputs: false, recordOutputs: true }, false],
    ["public", { action: "record", recordInputs: true, recordOutputs: false }, false],
    ["public", { action: "record", recordInputs: false, recordOutputs: false }, false],
    ["public", { action: "record", recordInputs: true, recordOutputs: true }, true],
  ] as const)(
    "prepares %s turn traces with decision %j and permitted principal summaries",
    async (audience, decision, includesId) => {
      const ctx = createContext(audience);
      if (decision !== undefined) {
        ctx.set(SessionTraceSeedKey, {
          decision,
          spanId: "1".repeat(16),
          traceFlags: decision.action === "drop" ? 0 : 1,
          traceId: "2".repeat(32),
        });
      }
      ctx.set(AuthKey, {
        attributes: { email: "current@example.com" },
        authenticator: "api-key",
        principalId: "current-secret",
        principalType: "service",
      });
      ctx.set(InitiatorAuthKey, {
        attributes: { email: "initiator@example.com" },
        authenticator: "oidc",
        principalId: "initiator-secret",
        principalType: "user",
      });
      const prepareTurnTrace = vi.fn().mockResolvedValue({
        spanId: "1".repeat(16),
        traceFlags: 1,
        traceId: "2".repeat(32),
      });
      const instrumentation = bindInstrumentationRuntime(
        {
          ...createRuntime({ capturesContent: false, publish: vi.fn() }),
          prepareTurnTrace,
        },
        ctx,
        boundSession,
      );

      await instrumentation?.preparePreamble({
        sequence: 0,
        sessionStarted: true,
        turnId: "turn-1",
      });

      const event = prepareTurnTrace.mock.calls[0]?.[0];
      expect(event).toMatchObject({
        currentPrincipal: { type: "service" },
        initiatorPrincipal: { type: "user" },
      });
      if (includesId) {
        expect(event?.currentPrincipal?.id).toBe("current-secret");
        expect(event?.initiatorPrincipal?.id).toBe("initiator-secret");
      } else {
        expect(event?.currentPrincipal).not.toHaveProperty("id");
        expect(event?.initiatorPrincipal).not.toHaveProperty("id");
      }
      expect(JSON.stringify(event)).not.toContain("@example.com");
    },
  );

  it("prepares root activation metadata before turn sampling", async () => {
    const ctx = createContext("public");
    ctx.set(ScheduleIdKey, "daily-report");
    ctx.set(SessionTitleKey, "Prepare the daily report");
    const seed = {
      spanId: "1".repeat(16),
      traceFlags: 1,
      traceId: "2".repeat(32),
    };
    const prepareSessionTrace = vi.fn().mockResolvedValue(seed);
    const prepareTurnTrace = vi.fn().mockResolvedValue(seed);
    const instrumentation = bindInstrumentationRuntime(
      {
        ...createRuntime({ capturesContent: true, publish: vi.fn() }),
        prepareSessionTrace,
        prepareTurnTrace,
      },
      ctx,
      boundSession,
    );

    await instrumentation?.preparePreamble({
      sequence: 0,
      sessionStarted: false,
      turnId: "turn-1",
    });

    expect(prepareSessionTrace).toHaveBeenCalledWith(
      expect.objectContaining({
        channelKind: "channel:test",
        scheduleId: "daily-report",
        title: "Prepare the daily report",
      }),
      ctx,
    );
    expect(prepareSessionTrace.mock.invocationCallOrder[0]).toBeLessThan(
      prepareTurnTrace.mock.invocationCallOrder[0]!,
    );
  });

  it("propagates scheduleOccurrenceId from session context onto turn.settled", async () => {
    const publish = vi.fn();
    const ctx = createContext("private");
    enterSessionProjectionAt(ctx, undefined);
    ctx.set(ScheduleIdKey, "daily-report");
    ctx.set(OccurrenceIdKey, "exec-42");
    const instrumentation = bindInstrumentationRuntime(
      createRuntime({ capturesContent: false, publish }),
      ctx,
      boundSession,
    );
    const settled = commitOf([
      { data: { outcome: "completed", turnId: "turn_0" }, type: "turn.settled" },
    ]);

    const direct = instrumentation?.createHandleEvent({ handleEvent: async () => undefined });
    await contextStorage.run(ctx, () => direct!(settled));

    await instrumentation?.prepareExecution().runStep(
      {
        environment: "test",
        eveVersion: "0.0.0",
        hasInput: false,
        session: { sessionId: "session-1" },
      },
      async (scope) => {
        const handle = scope.createHandleEvent({ handleEvent: async () => undefined });
        await contextStorage.run(ctx, () => handle!(settled));
      },
    );

    expect(publish).toHaveBeenCalledTimes(2);
    for (const [event] of publish.mock.calls) {
      expect(event).toMatchObject({
        outcome: "completed",
        scheduleOccurrenceId: "exec-42",
        turnId: "turn_0",
        type: "turn.settled",
      });
    }
  });

  it("keeps the step-entry audience for the rest of the step", async () => {
    const publish = vi.fn();
    const ctx = createContext("private");
    const instrumentation = bindInstrumentationRuntime(
      createRuntime({ capturesContent: true, publish }),
      ctx,
      boundSession,
    );

    const telemetry = await instrumentation?.prepareExecution().runStep(
      {
        environment: "test",
        eveVersion: "0.0.0",
        hasInput: false,
        session: { sessionId: "session-1" },
      },
      async (scope) => {
        ctx.set(ChannelInstrumentationKey, {
          kind: "channel:test",
          metadata: { audience: "public" },
        });
        const attempt = scope.prepareAttempt({
          runId: "run_0",
          attempt: 0,
          stepIndex: 0,
          turnId: "turn-1",
        });
        await emitAttemptModelStarted(attempt);
        return attempt.telemetry;
      },
    );

    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: expect.objectContaining({ channelAudience: "private" }),
        type: "model.started",
      }),
    );
    expect(telemetry).toMatchObject({ recordInputs: false, recordOutputs: false });
  });

  it.each([
    ["public", true],
    ["private", false],
  ] as const)(
    "gives AI SDK integrations the %s audience's content decision without OpenTelemetry",
    async (audience, recordsContent) => {
      const instrumentation = bindInstrumentationRuntime(
        {
          ...createRuntime({ capturesContent: true, publish: vi.fn() }),
          otelSettings: undefined,
        },
        createContext(audience),
        boundSession,
      );

      const telemetry = await instrumentation?.prepareExecution().runStep(
        {
          environment: "test",
          eveVersion: "0.0.0",
          hasInput: true,
          session: { sessionId: "session-1" },
        },
        async (scope) =>
          scope.prepareAttempt({ runId: "run_0", attempt: 0, stepIndex: 0, turnId: "turn-1" })
            .telemetry,
      );

      expect(telemetry).toMatchObject({
        recordInputs: recordsContent,
        recordOutputs: recordsContent,
      });
    },
  );

  it.each([
    ["an authored file's", { parallel: [{ name: "sentry", tracePolicy: allowsInputs }] }],
    ["eve's own", { serialBefore: [{ name: "internal:otel", tracePolicy: allowsInputs }] }],
  ] as const)(
    "does not let %s policy open AI SDK inputs on a private call",
    async (_label, groups) => {
      const instrumentation = bindInstrumentationRuntime(
        {
          ...createRuntime(createInstrumentationHooks(groups)),
          ownsAgentSpans: true,
        },
        createContext("private"),
        boundSession,
      );

      const telemetry = await instrumentation?.prepareExecution().runStep(
        {
          environment: "test",
          eveVersion: "0.0.0",
          hasInput: true,
          session: { sessionId: "session-1" },
        },
        async (scope) =>
          scope.prepareAttempt({ runId: "run_0", attempt: 0, stepIndex: 0, turnId: "turn-1" })
            .telemetry,
      );

      expect(telemetry).toMatchObject({ recordInputs: false, recordOutputs: false });
    },
  );

  it.each([
    ["without OpenTelemetry", { otelSettings: undefined }],
    [
      "under an authored file's content policy",
      {
        hooks: createInstrumentationHooks({
          parallel: [
            {
              name: "sentry",
              tracePolicy: () => ({ emit: true, recordInputs: true, recordOutputs: true }),
            },
          ],
        }),
        ownsAgentSpans: true,
      },
    ],
  ] as const)("keeps a forwarded no-content ceiling %s", async (_label, overrides) => {
    const ctx = createContext("public");
    ctx.set(SessionTraceSeedKey, {
      decision: { action: "record", recordInputs: false, recordOutputs: false },
      forwardedTracePolicy: {
        ceiling: { recordInputs: false, recordOutputs: false },
        originAudience: "public",
      },
      spanId: "1".repeat(16),
      traceFlags: 1,
      traceId: "2".repeat(32),
    });
    const instrumentation = bindInstrumentationRuntime(
      { ...createRuntime({ capturesContent: true, publish: vi.fn() }), ...overrides },
      ctx,
      boundSession,
    );

    const telemetry = await instrumentation?.prepareExecution().runStep(
      {
        environment: "test",
        eveVersion: "0.0.0",
        hasInput: true,
        session: { sessionId: "session-1" },
      },
      async (scope) =>
        scope.prepareAttempt({ runId: "run_0", attempt: 0, stepIndex: 0, turnId: "turn-1" })
          .telemetry,
    );

    expect(telemetry).toMatchObject({ recordInputs: false, recordOutputs: false });
  });

  it("uses one framework-owned span tree when the runtime owns agent spans", async () => {
    const originalIntegrations = globalThis.AI_SDK_TELEMETRY_INTEGRATIONS;
    const authoredIntegration = { onStart: vi.fn() };
    globalThis.AI_SDK_TELEMETRY_INTEGRATIONS = [authoredIntegration];
    const runtime = {
      ...createRuntime({ capturesContent: true, publish: vi.fn() }),
      memoryOperations: true,
      ownsAgentSpans: true,
    };
    const instrumentation = bindInstrumentationRuntime(runtime, createContext(), boundSession);

    try {
      const result = await instrumentation?.prepareExecution().runStep(
        {
          environment: "test",
          eveVersion: "0.0.0",
          hasInput: true,
          session: { sessionId: "session-1", state: {} as Record<string, unknown> },
        },
        async (scope) => ({
          integrations: scope.prepareAttempt({
            runId: "run_0",
            attempt: 0,
            stepIndex: 0,
            turnId: "turn-1",
          }).telemetry?.integrations,
          session: scope.session,
        }),
      );

      expect(result?.session.state?.["eve.harness.turnTrace"]).toBeUndefined();
      expect(result?.integrations).toEqual([
        expect.objectContaining({ onStart: expect.any(Function) }),
        authoredIntegration,
      ]);
      expect(globalThis.AI_SDK_TELEMETRY_INTEGRATIONS).toEqual([authoredIntegration]);
    } finally {
      globalThis.AI_SDK_TELEMETRY_INTEGRATIONS = originalIntegrations;
    }
  });

  it("does not publish memory operations without a memory instrumentation provider", async () => {
    const publish = vi.fn();
    const execute = vi.fn(async () => ({ value: "recalled" }));
    const instrumentation = bindInstrumentationRuntime(
      createRuntime({ capturesContent: true, publish }),
      createContext(),
      boundSession,
    );

    const result = await instrumentation?.prepareExecution().runStep(
      {
        environment: "test",
        eveVersion: "0.0.0",
        hasInput: false,
        session: { sessionId: "session-1" },
      },
      async () =>
        await instrumentMemoryOperation(
          instrumentation?.memory,
          {
            idempotencyKey: "memory:search",
            operationName: "search_memory",
            phase: "turn.started",
            slot: "profile",
            storeId: "memscope1_scope",
            turnId: "turn-1",
          },
          execute,
        ),
    );

    expect(result).toBe("recalled");
    expect(execute).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([
    { name: "local subagent", traceRoot: undefined, expected: "conversation-root" },
    { name: "remote agent", traceRoot: { kind: "own" } as const, expected: "session-1" },
    {
      name: "remote agent's local subagent",
      traceRoot: { kind: "inherited", sessionId: "remote-root" } as const,
      expected: "remote-root",
    },
  ])("preserves the lifecycle lineage root for a $name", async ({ traceRoot, expected }) => {
    const publish = vi.fn();
    const ctx = createContext();
    ctx.set(ParentSessionKey, {
      callId: "call-1",
      rootSessionId: "conversation-root",
      sessionId: "parent-session",
      turn: { id: "parent-turn", sequence: 0 },
    });
    if (traceRoot !== undefined) ctx.set(TraceRootKey, traceRoot);
    const instrumentation = bindInstrumentationRuntime(
      {
        ...createRuntime({ capturesContent: true, publish }),
        memoryOperations: true,
      },
      ctx,
      boundSession,
    );

    await instrumentMemoryOperation(
      instrumentation?.memory,
      {
        idempotencyKey: "memory:search",
        operationName: "search_memory",
        phase: "turn.started",
        slot: "profile",
        storeId: "memscope1_scope",
        turnId: "turn-1",
      },
      async () => ({
        outputRecords: [{ content: "The user prefers dark mode.", id: "preference" }],
        recordCount: 1,
        value: undefined,
      }),
    );

    expect(ctx.get(ConversationIdKey)).toBe("conversation-root");
    expect(publish.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({
        rootSessionId: "conversation-root",
        traceSessionId: expected,
        sessionId: "session-1",
        type: "memory.operation.started",
      }),
      expect.objectContaining({
        outcome: "completed",
        recordCount: 1,
        rootSessionId: "conversation-root",
        traceSessionId: expected,
        sessionId: "session-1",
        type: "memory.operation.settled",
      }),
    ]);
  });

  it("isolates concurrent step decisions and audiences", async () => {
    const ctx = createContext("private");
    const runtime: InstrumentationRuntime = {
      ...createRuntime({ capturesContent: true, publish: vi.fn() }),
      runtimeContextResolvers: [(event) => ({ messageCount: event.modelInput.messages.length })],
    };
    const instrumentation = bindInstrumentationRuntime(
      runtime,
      ctx,
      boundSession,
    )?.prepareExecution();
    let releaseFirst!: () => void;
    const waitForSecond = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const stepInput = {
      environment: "test",
      eveVersion: "0.0.0",
      hasInput: false,
      session: { sessionId: "session-1" },
    };
    const readScopedState = (scope: StepInstrumentation<{ sessionId: string }>) => ({
      messageCount: scope.resolveRuntimeContext({
        attempt: 0,
        emissionState: {
          runId: "run_0",
          sessionStarted: true,
          sequence: 0,
          stepIndex: 0,
          turnId: "turn-1",
        },
        environment: "test",
        modelInput: { instructions: undefined, messages: [{ content: "secret", role: "user" }] },
        session: { sessionId: "session-1" } as never,
      })?.["messageCount"],
      telemetry: scope.prepareAttempt({
        runId: "run_0",
        attempt: 0,
        stepIndex: 0,
        turnId: "turn-1",
      }).telemetry,
    });

    const first = instrumentation?.runStep(stepInput, async (scope) => {
      await waitForSecond;
      return readScopedState(scope);
    });
    ctx.set(ChannelInstrumentationKey, {
      kind: "channel:test",
      metadata: { audience: "public" },
    });
    ctx.set(ConversationContextKey, {
      audience: "public",
      channel: { kind: "channel:test", name: "test" },
      environment: "production",
      principalType: "anonymous",
    });
    const second = instrumentation?.runStep(stepInput, async (scope) => readScopedState(scope));
    releaseFirst();

    await expect(first).resolves.toMatchObject({
      messageCount: 0,
      telemetry: { recordInputs: false, recordOutputs: false },
    });
    await expect(second).resolves.toMatchObject({
      messageCount: 1,
      telemetry: { recordInputs: true, recordOutputs: true },
    });
  });

  it("uses the directional decision from the existing trace seed", async () => {
    const ctx = createContext();
    ctx.set(SessionTraceSeedKey, {
      decision: { action: "record", recordInputs: true, recordOutputs: false },
      spanId: "1".repeat(16),
      traceFlags: 1,
      traceId: "2".repeat(32),
    });
    const instrumentation = bindInstrumentationRuntime(
      createRuntime({ capturesContent: true, publish: vi.fn() }),
      ctx,
      boundSession,
    );

    expect(await readTelemetry(instrumentation)).toMatchObject({
      recordInputs: true,
      recordOutputs: false,
    });
  });

  it("fails a malformed durable trace decision closed", async () => {
    const ctx = createContext();
    ctx.set(SessionTraceSeedKey, {
      decision: {
        action: "record",
        recordInputs: "yes",
        recordOutputs: true,
      } as never,
      spanId: "1".repeat(16),
      traceFlags: 1,
      traceId: "2".repeat(32),
    });

    expect(
      await readTelemetry(
        bindInstrumentationRuntime(
          createRuntime({ capturesContent: true, publish: vi.fn() }),
          ctx,
          boundSession,
        ),
      ),
    ).toMatchObject({ recordInputs: false, recordOutputs: false });
  });

  it("fails a malformed durable forwarded assertion closed", async () => {
    const ctx = createContext();
    ctx.set(SessionTraceSeedKey, {
      decision: { action: "record", recordInputs: true, recordOutputs: true },
      forwardedTracePolicy: { originAudience: "public" } as never,
      spanId: "1".repeat(16),
      traceFlags: 1,
      traceId: "2".repeat(32),
    });

    expect(
      await readTelemetry(
        bindInstrumentationRuntime(
          createRuntime({ capturesContent: true, publish: vi.fn() }),
          ctx,
          boundSession,
        ),
      ),
    ).toMatchObject({ recordInputs: false, recordOutputs: false });
  });

  it("applies the live audience ceiling to a seeded decision", async () => {
    const ctx = createContext("private");
    ctx.set(SessionTraceSeedKey, {
      decision: { action: "record", recordInputs: true, recordOutputs: true },
      spanId: "1".repeat(16),
      traceFlags: 1,
      traceId: "2".repeat(32),
    });
    const instrumentation = bindInstrumentationRuntime(
      createRuntime({ capturesContent: true, publish: vi.fn() }),
      ctx,
      boundSession,
    );

    expect(await readTelemetry(instrumentation)).toMatchObject({
      recordInputs: false,
      recordOutputs: false,
    });
  });

  it("retains content after a local subagent adapter refresh", async () => {
    const ctx = createContext("public");
    ctx.set(SessionTraceSeedKey, {
      decision: { action: "record", recordInputs: true, recordOutputs: true },
      spanId: "1".repeat(16),
      traceFlags: 1,
      traceId: "2".repeat(32),
    });

    setChannelContext(ctx, { kind: "subagent", state: { persisted: true } });

    expect(ctx.get(ConversationContextKey)?.audience).toBe("public");
    expect(
      await readTelemetry(
        bindInstrumentationRuntime(
          createRuntime({ capturesContent: true, publish: vi.fn() }),
          ctx,
          boundSession,
        ),
      ),
    ).toMatchObject({ recordInputs: true, recordOutputs: true });
  });

  it("derives a legacy seed decision from trace flags", async () => {
    const policy = vi.fn(() => true);
    const ctx = createContext();
    ctx.set(SessionTraceSeedKey, {
      spanId: "1".repeat(16),
      traceFlags: 0,
      traceId: "2".repeat(32),
    });
    const instrumentation = bindInstrumentationRuntime(
      createRuntime({ capturesContent: true, publish: vi.fn() }, policy),
      ctx,
      boundSession,
    );

    expect(await readTelemetry(instrumentation)).toMatchObject({
      recordInputs: false,
      recordOutputs: false,
    });
    expect(policy).not.toHaveBeenCalled();
  });
});

describe("bindSessionInstrumentation", () => {
  it("installs the AI SDK warning logger through the bound facade", () => {
    const originalLogger = globalThis.AI_SDK_LOG_WARNINGS;
    try {
      globalThis.AI_SDK_LOG_WARNINGS = undefined;
      registerInstrumentationRuntime(createRuntime({ capturesContent: true, publish: vi.fn() }));

      const instrumentation = bindSessionInstrumentation({
        agentName: "test-agent",
        ctx: createContext(),
        rootSessionId: "session-1",
        sessionId: "session-1",
      })?.prepareExecution();
      instrumentation?.installAiSdkWarningLogger();

      expect(globalThis.AI_SDK_LOG_WARNINGS).toBeTypeOf("function");
    } finally {
      globalThis.AI_SDK_LOG_WARNINGS = originalLogger;
    }
  });

  it("uses a persisted decision without migrating the durable context", async () => {
    const policy = vi.fn(() => true);
    registerInstrumentationRuntime(
      createRuntime({ capturesContent: true, publish: vi.fn() }, policy),
    );
    const ctx = createContext();
    new ContextAgentTraceStateStore(ctx).set("session", "session-1", {
      context: { spanId: "1".repeat(16), traceFlags: 1, traceId: "2".repeat(32) },
      decision: { action: "record", recordInputs: false, recordOutputs: true },
      rootSessionId: "session-1",
      traceSessionId: "session-1",
    });

    const instrumentation = bindSessionInstrumentation({
      agentName: "test-agent",
      ctx,
      rootSessionId: "session-1",
      sessionId: "session-1",
    });

    expect(await readTelemetry(instrumentation)).toMatchObject({
      recordInputs: false,
      recordOutputs: true,
    });
    expect(ctx.get(SessionTraceSeedKey)).toBeUndefined();
    expect(policy).not.toHaveBeenCalled();
  });

  it("reevaluates policy for seedless steps", async () => {
    const policy = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    registerInstrumentationRuntime(
      createRuntime({ capturesContent: true, publish: vi.fn() }, policy),
    );
    const ctx = createContext();
    const instrumentation = bindSessionInstrumentation({
      agentName: "test-agent",
      ctx,
      rootSessionId: "session-1",
      sessionId: "session-1",
    });

    expect(await readTelemetry(instrumentation)).toMatchObject({
      recordInputs: false,
      recordOutputs: false,
    });
    expect(await readTelemetry(instrumentation)).toMatchObject({
      recordInputs: true,
      recordOutputs: true,
    });
    expect(policy).toHaveBeenCalledTimes(2);
    expect(ctx.get(SessionTraceSeedKey)).toBeUndefined();
  });

  it("does not treat the legacy OTel marker as an admission decision", async () => {
    const policy = vi.fn(() => true);
    registerInstrumentationRuntime(
      createRuntime({ capturesContent: true, publish: vi.fn() }, policy),
    );
    const ctx = createContext();
    ctx.set(OtelTraceEnabledKey, false);
    const instrumentation = bindSessionInstrumentation({
      agentName: "test-agent",
      ctx,
      rootSessionId: "session-1",
      sessionId: "session-1",
    });

    expect(await readTelemetry(instrumentation)).toMatchObject({
      recordInputs: true,
      recordOutputs: true,
    });
    expect(policy).toHaveBeenCalledOnce();
    expect(ctx.get(SessionTraceSeedKey)).toBeUndefined();
  });
});

describe("initializeSessionInstrumentation", () => {
  function registerSeedRuntime(input: {
    readonly samplesTrace?: (traceId: string) => boolean;
    readonly tracePolicy?: TraceCapturePolicy;
  }): void {
    registerInstrumentationRuntime({
      ...createRuntime({ capturesContent: true, publish: vi.fn() }, input.tracePolicy),
      idGenerator: new AgentSpanIdGenerator(),
      prepareSessionTrace: async () => ({ spanId: "", traceFlags: 0, traceId: "" }),
      samplesTrace: input.samplesTrace,
    });
  }

  it("defers sampler admission until activation metadata is available", () => {
    const samplesTrace = vi.fn(() => false);
    registerSeedRuntime({ samplesTrace });
    const ctx = createContext();

    initializeSessionInstrumentation({ agentName: "test-agent", ctx });

    const seed = ctx.get(SessionTraceSeedKey);
    expect(seed?.traceFlags).toBe(1);
    expect(seed?.decision).toMatchObject({ action: "record" });
    expect(samplesTrace).not.toHaveBeenCalled();
  });

  it("keeps the seed sampled when the sampler admits the trace", () => {
    registerSeedRuntime({ samplesTrace: () => true });
    const ctx = createContext();

    initializeSessionInstrumentation({ agentName: "test-agent", ctx });

    expect(ctx.get(SessionTraceSeedKey)?.traceFlags).toBe(1);
  });

  it("stays sampled when no sampler capability is installed", () => {
    registerSeedRuntime({});
    const ctx = createContext();

    initializeSessionInstrumentation({ agentName: "test-agent", ctx });

    expect(ctx.get(SessionTraceSeedKey)?.traceFlags).toBe(1);
  });

  it("skips the sampler when policy already drops the trace", () => {
    const samplesTrace = vi.fn(() => true);
    registerSeedRuntime({ samplesTrace, tracePolicy: () => false });
    const ctx = createContext();

    initializeSessionInstrumentation({ agentName: "test-agent", ctx });

    expect(ctx.get(SessionTraceSeedKey)?.traceFlags).toBe(0);
    expect(samplesTrace).not.toHaveBeenCalled();
  });
});
