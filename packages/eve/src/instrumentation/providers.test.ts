import { instrumentationScope } from "#instrumentation/scope.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { turnIdempotencyKey } from "#instrumentation/lifecycle.js";
import {
  EVE_EVALUATION_ENV_FLAG,
  EVE_EVALUATION_RUN_ID_ENV,
} from "#internal/application/dev-environment.js";
import {
  finalizeInstrumentationProviders,
  getInstrumentationProviders,
  registerInstrumentationProvider,
  seedInstrumentationProviders,
  shutdownInstrumentationProviders,
} from "#instrumentation/providers.js";
import { finalizeInstrumentationProvidersAsync } from "#instrumentation/providers-bootstrap.js";
import { DEVELOPMENT_WORKER_APP_ROOT_ENV } from "#internal/application/dev-environment.js";
import { defineInstrumentation } from "#public/instrumentation/index.js";
import { agentRuns, localTraces, otelIntegration } from "#public/instrumentation/otel.js";
import {
  disableInstrumentation,
  type InstrumentationSetupContext,
} from "#public/instrumentation/provider.js";

const REGISTRY_GLOBAL_KEY = Symbol.for("eve.harness-instrumentation-providers");
const RUNTIME_GLOBAL_KEY = Symbol.for("eve.instrumentation-runtime");

const traceContext = (audience: "public" | "private" | "unknown") => ({
  agentName: "weather",
  audience,
  channel: { kind: "http" as const },
  environment: "production" as const,
  principalType: "anonymous",
});

function register(slot: string, value: unknown): Promise<void> {
  return registerInstrumentationProvider({ agentName: "weather-agent", slot, value });
}

describe("registerInstrumentationProvider", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    delete (globalThis as Record<symbol, unknown>)[REGISTRY_GLOBAL_KEY];
    delete (globalThis as Record<symbol, unknown>)[RUNTIME_GLOBAL_KEY];
  });

  it("registers a provider under its slot", async () => {
    const provider = defineInstrumentation({ events: {} });
    await register("otel", provider);

    expect(getInstrumentationProviders()).toEqual([{ provider, slot: "otel" }]);
  });

  it("preserves registration order across slots", async () => {
    await register("agent-runs", defineInstrumentation({}));
    await register("local", defineInstrumentation({}));

    expect(getInstrumentationProviders().map(({ slot }) => slot)).toEqual(["agent-runs", "local"]);
  });

  it("awaits setup with the resolved provider context", async () => {
    const contexts: InstrumentationSetupContext[] = [];
    await register(
      "otel",
      defineInstrumentation({
        setup: (context) => {
          contexts.push(context);
        },
        shutdown: () => {},
      }),
    );

    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.agentName).toBe("weather-agent");
    expect(contexts[0]?.environment).toMatch(/^(development|preview|production)$/);
    expect(contexts[0]?.evaluation).toBeUndefined();
    expect(contexts[0]?.frameworkVersion).toEqual(expect.any(String));
  });

  it("reports Vercel preview separately from production", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    const contexts: InstrumentationSetupContext[] = [];

    await register(
      "otel",
      defineInstrumentation({ setup: (context) => void contexts.push(context) }),
    );

    expect(contexts[0]?.environment).toBe("preview");
  });

  it("reports an evaluation server to setup", async () => {
    vi.stubEnv(EVE_EVALUATION_ENV_FLAG, "1");
    vi.stubEnv(EVE_EVALUATION_RUN_ID_ENV, "eval-run-1");

    const contexts: InstrumentationSetupContext[] = [];
    await register(
      "otel",
      defineInstrumentation({
        setup: (context) => {
          contexts.push(context);
        },
      }),
    );

    expect(contexts[0]?.evaluation).toEqual({ runId: "eval-run-1" });
  });

  it("registers nothing for a disabled slot", async () => {
    await register("local", disableInstrumentation());

    expect(getInstrumentationProviders()).toEqual([]);
  });

  it("removes an already-registered provider when a later file disables the slot", async () => {
    await register("local", defineInstrumentation({}));
    await register("local", disableInstrumentation());

    expect(getInstrumentationProviders()).toEqual([]);
  });

  it.each([
    ["a bare object", { events: {} }],
    ["a function", () => {}],
    ["undefined", undefined],
    ["null", null],
  ])("throws when the default export is %s", async (_label, value) => {
    await expect(register("otel", value)).rejects.toThrow(
      /The default export of "instrumentation\/otel" is not an instrumentation provider/,
    );
  });

  it("rejects the removed capture option", async () => {
    const provider = defineInstrumentation({ capture: "metadata" } as never);

    await expect(register("audit", provider)).rejects.toThrow(
      /instrumentation\/audit.*no longer supports `capture`.*Use `tracePolicy`/u,
    );
    expect(getInstrumentationProviders()).toEqual([]);
  });
});

describe("seedInstrumentationProviders", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    delete (globalThis as Record<symbol, unknown>)[REGISTRY_GLOBAL_KEY];
    delete (globalThis as Record<symbol, unknown>)[RUNTIME_GLOBAL_KEY];
    vi.stubEnv("EVE_TRACES", "off");
    vi.stubEnv("VERCEL_ENV", undefined);
    vi.stubEnv(DEVELOPMENT_WORKER_APP_ROOT_ENV, "/tmp/eve-seed-test");
  });

  it("sorts default local traces with authored destinations", async () => {
    seedInstrumentationProviders();
    await register("backend", otelIntegration());

    expect(getInstrumentationProviders().map(({ slot }) => slot)).toEqual(["backend", "local"]);
  });

  it.each(["preview", "production"])("seeds Agent Runs in Vercel %s", (environment) => {
    vi.stubEnv(DEVELOPMENT_WORKER_APP_ROOT_ENV, undefined);
    vi.stubEnv("VERCEL_ENV", environment);

    seedInstrumentationProviders();

    expect(getInstrumentationProviders().map(({ slot }) => slot)).toEqual(["agent-runs"]);
  });

  it("does not seed Agent Runs in Vercel development", () => {
    vi.stubEnv(DEVELOPMENT_WORKER_APP_ROOT_ENV, undefined);
    vi.stubEnv("VERCEL_ENV", "development");

    seedInstrumentationProviders();

    expect(getInstrumentationProviders()).toEqual([]);
  });

  it("lets an authored reserved slot reconfigure or disable its default", async () => {
    seedInstrumentationProviders();
    const authored = localTraces({ exportPolicy: { span: () => ({ emit: false }) } });
    await register("local", authored);
    expect(getInstrumentationProviders()).toEqual([{ provider: authored, slot: "local" }]);

    await register("local", disableInstrumentation());
    expect(getInstrumentationProviders()).toEqual([]);
  });

  it("lets an authored Agent Runs slot reconfigure the hosted default", async () => {
    vi.stubEnv(DEVELOPMENT_WORKER_APP_ROOT_ENV, undefined);
    vi.stubEnv("VERCEL_ENV", "production");
    seedInstrumentationProviders();
    const authored = agentRuns({ exportPolicy: { span: () => ({ emit: false }) } });

    await register("agent-runs", authored);

    expect(getInstrumentationProviders()).toEqual([{ provider: authored, slot: "agent-runs" }]);
  });

  it("sorts built-ins, authored slots, and reserved-slot replacements together", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    seedInstrumentationProviders();
    await register("zeta", defineInstrumentation({}));
    await register("audit", defineInstrumentation({}));
    await register("local", localTraces({ exportPolicy: { span: () => ({ emit: false }) } }));

    expect(getInstrumentationProviders().map(({ slot }) => slot)).toEqual([
      "agent-runs",
      "audit",
      "local",
      "zeta",
    ]);
  });
});

describe("finalizeInstrumentationProviders", () => {
  const turnStarted = {
    idempotencyKey: turnIdempotencyKey("session-1", "turn-1"),
    rootSessionId: "session-1",
    sequence: 0,
    sessionId: "session-1",
    turnId: "turn-1",
    type: "turn.started",
  } as const;

  beforeEach(() => {
    vi.unstubAllEnvs();
    delete (globalThis as Record<symbol, unknown>)[REGISTRY_GLOBAL_KEY];
    delete (globalThis as Record<symbol, unknown>)[RUNTIME_GLOBAL_KEY];
  });

  it("publishes to an authored handler", async () => {
    const started = vi.fn();
    await register("rows", defineInstrumentation({ events: { "turn.started": started } }));

    const runtime = finalizeInstrumentationProviders({ serviceName: "weather-agent" });
    await runtime.hooks.forTrace!(traceContext("unknown")).publish(turnStarted);

    expect(started).toHaveBeenCalledOnce();
    expect(started.mock.calls[0]?.[0]).toMatchObject({ turnId: "turn-1" });
  });

  it("publishes one durable tool lifecycle without duplicate SDK callbacks", async () => {
    const started = vi.fn((_event, ctx) => ctx.state.set({ started: true }));
    const completed = vi.fn((_event, ctx) => expect(ctx.state.get()).toEqual({ started: true }));
    await register(
      "audit",
      defineInstrumentation({
        events: {
          "call.requested": started,
          "call.settled": completed,
        },
      }),
    );
    const runtime = finalizeInstrumentationProviders({ serviceName: "weather-agent" });
    const hooks = runtime.hooks.forTrace!(traceContext("unknown"));
    const scope = instrumentationScope(
      {
        runId: "attempt",
        attempt: 0,
        sessionId: "session-1",
        turnId: "turn-1",
      },
      0,
    );
    await hooks.publish({
      type: "call.requested",
      idempotencyKey: "call",
      callId: "call-1",
      toolName: "weather",
      capability: { kind: "tool", name: "weather" },
      frameworkTool: false,
      input: undefined,
      scope,
    });
    await runtime.runInContext(
      {
        type: "tool.call",
        idempotencyKey: "execution",
        callId: "call-1",
        toolName: "weather",
        input: undefined,
        scope,
      },
      () => Promise.resolve(),
    );
    await hooks.publish({
      outcome: "completed",
      type: "model.settled",
      idempotencyKey: "attempt",
      scope,
    });
    await hooks.publish({
      type: "call.settled",
      idempotencyKey: "call",
      outcome: "completed",
      usage: { inputTokens: 10 },
      scope,
    });
    expect(started).toHaveBeenCalledOnce();
    expect(completed).toHaveBeenCalledOnce();
    expect(completed.mock.calls[0]?.[0]).toMatchObject({
      outcome: "completed",
      usage: { inputTokens: 10 },
    });
  });

  it("still runs execution when no destination was declared", async () => {
    await register("rows", defineInstrumentation({}));

    const runtime = finalizeInstrumentationProviders({ serviceName: "weather-agent" });
    const result = await runtime.runInContext(
      {
        idempotencyKey: "tool:session-1:turn-1:0:0:call-1:0",
        scope: instrumentationScope(
          {
            runId: "session-1:turn-1:0:0",
            attempt: 0,
            sessionId: "session-1",
            turnId: "turn-1",
          },
          0,
        ),
        type: "tool.call",
      },
      () => Promise.resolve("ran"),
    );

    expect(result).toBe("ran");
  });

  it("drains and releases every provider", async () => {
    const flush = vi.fn();
    const shutdown = vi.fn();
    await register("rows", defineInstrumentation({ flush, shutdown }));

    const runtime = finalizeInstrumentationProviders({ serviceName: "weather-agent" });
    await runtime.forceFlush();
    await shutdownInstrumentationProviders();
    await shutdownInstrumentationProviders();

    expect(flush).toHaveBeenCalledOnce();
    expect(shutdown).toHaveBeenCalledOnce();
  });

  it("finalizes non-OTel providers asynchronously with an idGenerator matching the sync runtime", async () => {
    const flush = vi.fn();
    const shutdown = vi.fn();
    await register("rows", defineInstrumentation({ flush, shutdown }));

    const runtime = await finalizeInstrumentationProvidersAsync({ serviceName: "weather-agent" });

    expect(runtime.ownsAgentSpans).toBe(false);
    expect(runtime.otelSettings).toBeUndefined();
    expect(runtime.idGenerator).toBeDefined();
    expect(runtime.idGenerator?.allocateSpanId()).toMatch(/^[0-9a-f]{16}$/);
    expect(runtime.idGenerator?.generateTraceId()).toMatch(/^[0-9a-f]{32}$/);

    await runtime.forceFlush();
    await shutdownInstrumentationProviders();
    expect(flush).toHaveBeenCalledOnce();
    expect(shutdown).toHaveBeenCalledOnce();
  });
});
