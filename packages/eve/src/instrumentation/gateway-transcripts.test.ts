import { createInstrumentationHooks } from "#instrumentation/hooks.js";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { createGateway, type Telemetry } from "ai";
import { Experimental_DecisionMockModelV4 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AgentSpanIdGenerator, otelTelemetry } from "@vercel/agent-runs";
import { ContextContainer, contextStorage } from "#context/container.js";
import { ConversationContextKey, type ConversationContext } from "#context/conversation-context.js";
import {
  ParentTraceContextKey,
  SessionIdKey,
  SessionKey,
  type SessionTraceSeed,
} from "#context/keys.js";
import {
  type InstrumentationEvent,
  type InstrumentationModelCallStartedEvent,
  type InstrumentationModelCallTerminalEvent,
  type InstrumentationProviderDefinition,
} from "#instrumentation/lifecycle.js";
import {
  bindSessionInstrumentation,
  registerInstrumentationRuntime,
  type InstrumentationRuntime,
} from "#instrumentation/runtime.js";
import { initializeSessionInstrumentation } from "#instrumentation/session-init.js";
import { createAgentOtelInstrumentation } from "#instrumentation/tracing/eve/agent-otel-provider.js";
import { ContextAgentTraceStateStore } from "#instrumentation/tracing/eve/agent-trace-context-store.js";
import { auto as autoModel } from "#models/auto.js";
import { readForwardedAudienceBaggage, writeForwardedAudienceBaggage } from "#protocol/baggage.js";
import { decide } from "#public/ai/index.js";
import { DYNAMIC_SENTINEL } from "#shared/dynamic-sentinel.js";
import { defineHarness } from "#shared/harness-definition.js";
import {
  FAIL_CLOSED_FORWARDED_TRACE_ASSERTION,
  type TraceCapturePolicy,
} from "#shared/trace-policy.js";
import { createBareStepRunner } from "#testing/bare-core-session.js";
import { fresh, openaiWithFetch, textReply, turn } from "#testing/openai-responses.js";
import { foldingHandler } from "#testing/session-machine.js";
import { auto as autoApproval, type AutoApprovalOptions } from "#tools/approval/policies.js";

const RUNTIME_SYMBOL = Symbol.for("eve.instrumentation-runtime");

interface CapturedRequest {
  readonly url: string;
  readonly body: {
    readonly providerOptions?: {
      readonly gateway?: Record<string, unknown>;
      readonly openai?: Record<string, unknown>;
    };
  };
}

interface CapturedTelemetryEvent {
  readonly operationId: string | undefined;
  readonly recordInputs: boolean | undefined;
  readonly recordOutputs: boolean | undefined;
  readonly messages: unknown;
  readonly state: unknown;
  readonly questions: unknown;
  readonly callEndContent?: readonly unknown[];
}

const gatewayFinish = {
  finishReason: { raw: undefined, unified: "stop" },
  type: "finish",
  usage: {
    inputTokens: { cacheRead: undefined, cacheWrite: undefined, noCache: 40, total: 40 },
    outputTokens: { reasoning: undefined, text: 5, total: 5 },
  },
};

const gatewaySse = (parts: readonly Record<string, unknown>[]) =>
  new Response(parts.map((part) => `data: ${JSON.stringify(part)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });

const gatewayText = (text: string) =>
  gatewaySse([
    { type: "stream-start", warnings: [] },
    { id: "t", type: "text-start" },
    { delta: text, id: "t", type: "text-delta" },
    { id: "t", type: "text-end" },
    gatewayFinish,
  ]);

const gatewayCompactionItem = () =>
  gatewaySse([
    { type: "stream-start", warnings: [] },
    {
      kind: "openai.compaction",
      providerMetadata: {
        openai: { encryptedContent: "ENCRYPTED-STATE", itemId: "cmp_1", type: "compaction" },
      },
      type: "custom",
    },
    gatewayFinish,
  ]);

const decisionQuestions = {
  team: {
    type: "choice",
    instructions: "Select the team that can help.",
    criteria: { billing: "Invoices and payments", support: "Product questions" },
  },
} as const;
const decisionState = { request: "Secret billing invoice for account 42." };

const conversationOf = (
  audience: ConversationContext["audience"],
  environment: ConversationContext["environment"] = "production",
): ConversationContext => ({
  audience,
  channel: { kind: "http" },
  environment,
  principalType: "anonymous",
});

let exporter: InMemorySpanExporter;
let manager: AsyncLocalStorageContextManager;
let provider: BasicTracerProvider;
let idGenerator: AgentSpanIdGenerator;
let previousTelemetryIntegrations: Telemetry[] | undefined;
let telemetryEvents: CapturedTelemetryEvent[];

function createCapturingGateway(
  requests: CapturedRequest[],
  options?: {
    readonly decisionAnswers?: Record<string, unknown>;
    readonly respondLanguage?: (body: CapturedRequest["body"]) => Response;
  },
) {
  return createGateway({
    apiKey: "test",
    baseURL: "https://gateway.test/v4/ai",
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = JSON.parse(String(init?.body)) as CapturedRequest["body"];
      requests.push({ url, body });
      if (url.endsWith("/decision-model")) {
        return Response.json({
          answers: options?.decisionAnswers ?? { team: { type: "choice", choice: "billing" } },
          providerMetadata: { gateway: { cost: 0.03 } },
          usage: { inputTokens: 20, outputTokens: 2 },
          warnings: [],
        });
      }
      return options?.respondLanguage?.(body) ?? gatewayText("Done.");
    },
  });
}

const clearRuntime = (): void => {
  delete (globalThis as Record<symbol, unknown>)[RUNTIME_SYMBOL];
};

function useOtelRuntime(
  tracePolicy?: TraceCapturePolicy,
  authoredProviders: readonly InstrumentationProviderDefinition[] = [],
): InstrumentationRuntime {
  clearRuntime();
  const agent = createAgentOtelInstrumentation({
    environment: "production",
    frameworkVersion: "test",
    idGenerator,
    recordInputs: true,
    recordOutputs: true,
    stateStore: new ContextAgentTraceStateStore(),
    telemetry: otelTelemetry({ provider, idGenerator, samplesTrace: () => true }),
    tracePolicy,
  });
  return registerInstrumentationRuntime({
    ...agent,
    hooks: createInstrumentationHooks({
      serialBefore: [{ ...agent.hook, name: "internal:otel" }],
      ...(authoredProviders.length > 0 ? { parallel: authoredProviders } : undefined),
    }),
    ownsAgentSpans: true,
    otelSettings: { traceChannelRequests: false, tracePolicy },
    forceFlush: () => provider.forceFlush(),
    shutdown: () => provider.shutdown(),
  });
}

function useHooksOnlyRuntime(
  authoredProviders: readonly InstrumentationProviderDefinition[] = [],
): InstrumentationRuntime {
  clearRuntime();
  return registerInstrumentationRuntime({
    hooks: createInstrumentationHooks(
      authoredProviders.length > 0 ? { parallel: authoredProviders } : {},
    ),
    otelSettings: undefined,
    runInContext: (_operation, execute) => execute(),
    forceFlush: async () => {},
    shutdown: async () => {},
  });
}

function createSessionContext(
  conversation: ConversationContext,
  options?: {
    readonly parentTraceContext?: SessionTraceSeed;
    readonly sessionId?: string;
    readonly initialize?: boolean;
  },
): ContextContainer {
  const ctx = new ContextContainer();
  ctx.set(SessionIdKey, options?.sessionId ?? "sess-gateway-transcripts");
  ctx.set(ConversationContextKey, conversation);
  if (options?.parentTraceContext !== undefined) {
    ctx.set(ParentTraceContextKey, options.parentTraceContext);
  }
  if (options?.initialize) initializeSessionInstrumentation({ agentName: "support", ctx });
  return ctx;
}

const runDecide = (
  ctx: ContextContainer,
  gateway: ReturnType<typeof createGateway>,
  providerOptions?: Record<string, Record<string, unknown>>,
) =>
  contextStorage.run(ctx, () =>
    decide({
      model: gateway.decisionModel("typesafe-ai/jev"),
      ...(providerOptions !== undefined && { providerOptions: providerOptions as never }),
      questions: decisionQuestions,
      state: decisionState,
    }),
  );

async function runAutoDecisions(
  ctx: ContextContainer,
  requests: CapturedRequest[],
  modelOptions?: AutoApprovalOptions["modelOptions"],
) {
  const selector = autoModel({
    modelOptions,
    model: createCapturingGateway(requests, {
      decisionAnswers: { route: { type: "choice", choice: "fast" } },
    }).decisionModel("typesafe-ai/jev"),
    options: {
      fast: { model: "openai/gpt-5-mini", description: "Fast answers" },
      deep: { model: "openai/gpt-5", description: "Deep reasoning" },
    },
  });
  await contextStorage.run(ctx, () =>
    selector[DYNAMIC_SENTINEL]({
      messages: async () => [{ role: "user", content: "Quick private question." }],
      memo: async (
        _key: unknown,
        fn: (occurrence: { abortSignal: AbortSignal; idempotencyKey: string }) => unknown,
      ) => fn({ abortSignal: new AbortController().signal, idempotencyKey: "k1" }),
      turn: {
        id: "turn-1",
        input: [{ kind: "text", text: "Quick private question." }],
        index: 0,
        kind: "user",
      },
    } as never),
  );

  const policy = autoApproval({
    modelOptions,
    model: createCapturingGateway(requests, {
      decisionAnswers: { permission: { type: "choice", choice: "clear" } },
    }).decisionModel("typesafe-ai/jev"),
  });
  return contextStorage.run(ctx, () =>
    policy({
      abortSignal: new AbortController().signal,
      session: {
        auth: { current: null, steeredBy: [] },
        id: ctx.require(SessionIdKey),
        messages: async () => [{ role: "user", content: "Run private lookup." }],
      },
      toolInput: { id: 1 },
      toolName: "lookup",
    } as never),
  );
}

async function runGatewayTurn(input: {
  readonly ctx: ContextContainer;
  readonly runtime?: InstrumentationRuntime;
  readonly gateway: ReturnType<typeof createGateway>;
  readonly providerOptions?: Record<string, Record<string, unknown>>;
  readonly thresholdPercent?: number;
  readonly harness?: readonly ReturnType<typeof defineHarness>[];
}): Promise<void> {
  const session = fresh();
  if (input.runtime !== undefined) registerInstrumentationRuntime(input.runtime);
  const bound = bindSessionInstrumentation({
    agentName: "support",
    ctx: input.ctx,
    rootSessionId: session.sessionId,
    sessionId: session.sessionId,
  });
  const kernel = createBareStepRunner({
    agent: {
      instructions: "You help Alice.",
      model: {
        contextWindowTokens: 4_000,
        id: "openai/gpt-5",
        ...(input.providerOptions !== undefined && {
          providerOptions: input.providerOptions as never,
        }),
      },
      ...(input.thresholdPercent !== undefined && { thresholdPercent: input.thresholdPercent }),
    },
    ctx: input.ctx,
    handleEvent: foldingHandler(),
    ...(input.harness !== undefined && { harness: input.harness }),
    instrumentation: bound?.prepareExecution(),
    resolveModel: async () => input.gateway("openai/gpt-5"),
    tools: new Map(),
  });
  await contextStorage.run(input.ctx, () => turn(kernel, session, "Secret question for Alice."));
}

async function runTurnAndDecide(ctx: ContextContainer, runtime?: InstrumentationRuntime) {
  const requests: CapturedRequest[] = [];
  const gateway = createCapturingGateway(requests);
  await runGatewayTurn({ ctx, runtime, gateway });
  await runDecide(ctx, gateway);
  return requests;
}

function forwardedSeed(
  traceIdChar: string,
  spanIdChar: string,
  ceiling: { readonly recordInputs: boolean; readonly recordOutputs: boolean },
): SessionTraceSeed {
  const encoded = writeForwardedAudienceBaggage(undefined, { originAudience: "public", ceiling });
  const parsed = readForwardedAudienceBaggage(encoded ?? null);
  expect(parsed).toEqual({ originAudience: "public", ceiling });
  if (parsed === "absent" || parsed === "malformed") {
    throw new Error("Expected parsed forwarded trace assertion");
  }
  return {
    traceId: traceIdChar.repeat(32),
    spanId: spanIdChar.repeat(16),
    traceFlags: 1,
    isRemote: true,
    forwardedTracePolicy: parsed,
  } as SessionTraceSeed;
}

function expectAllSuppressed(requests: readonly CapturedRequest[], count?: number) {
  if (count !== undefined) {
    expect(requests).toHaveLength(count);
    expect(telemetryEvents).toHaveLength(count);
  }
  for (const req of requests) expect(req.body.providerOptions?.gateway?.transcripts).toBe(false);
  for (const event of telemetryEvents) {
    expect(event.recordInputs).toBe(false);
    expect(event.recordOutputs).toBe(false);
  }
}

const compactionResponder = (answer: string) => (body: CapturedRequest["body"]) =>
  body.providerOptions?.openai?.compactionTrigger === true
    ? gatewayCompactionItem()
    : gatewayText(answer);

beforeEach(() => {
  exporter = new InMemorySpanExporter();
  idGenerator = new AgentSpanIdGenerator();
  provider = new BasicTracerProvider({
    idGenerator,
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  manager = new AsyncLocalStorageContextManager().enable();
  context.setGlobalContextManager(manager);
  trace.setGlobalTracerProvider(provider);

  previousTelemetryIntegrations = globalThis.AI_SDK_TELEMETRY_INTEGRATIONS
    ? [...globalThis.AI_SDK_TELEMETRY_INTEGRATIONS]
    : undefined;
  telemetryEvents = [];
  const recordTelemetry = (event: object) => {
    const operationId = Reflect.get(event, "operationId");
    const recordInputs = Reflect.get(event, "recordInputs");
    const recordOutputs = Reflect.get(event, "recordOutputs");
    telemetryEvents.push({
      operationId: typeof operationId === "string" ? operationId : undefined,
      recordInputs: typeof recordInputs === "boolean" ? recordInputs : undefined,
      recordOutputs: typeof recordOutputs === "boolean" ? recordOutputs : undefined,
      messages: "messages" in event ? Reflect.get(event, "messages") : undefined,
      state: "state" in event ? Reflect.get(event, "state") : undefined,
      questions: "questions" in event ? Reflect.get(event, "questions") : undefined,
    });
  };
  const captureIntegration: Telemetry = {
    onStart: recordTelemetry,
    onLanguageModelCallEnd(event) {
      const latest = telemetryEvents.at(-1);
      if (latest !== undefined) {
        telemetryEvents[telemetryEvents.length - 1] = { ...latest, callEndContent: event.content };
      }
    },
    experimental_onDecideStart: recordTelemetry,
  };
  globalThis.AI_SDK_TELEMETRY_INTEGRATIONS = [captureIntegration];
  clearRuntime();
});

afterEach(async () => {
  clearRuntime();
  if (previousTelemetryIntegrations === undefined) {
    delete globalThis.AI_SDK_TELEMETRY_INTEGRATIONS;
  } else {
    globalThis.AI_SDK_TELEMETRY_INTEGRATIONS = previousTelemetryIntegrations;
  }
  await provider.shutdown();
  trace.disable();
  context.disable();
  manager.disable();
});

describe("Gateway transcript suppression and AI SDK telemetry alignment", () => {
  describe("turns (/language-model)", () => {
    it("suppresses both Gateway transcripts and AI SDK telemetry content on private production turns, and leaves them enabled on public turns", async () => {
      const runtime = useOtelRuntime();

      const privateRequests: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("private"), { initialize: true }),
        runtime,
        gateway: createCapturingGateway(privateRequests),
      });
      expect(privateRequests[0]!.url).toContain("/language-model");
      expectAllSuppressed(privateRequests, 1);
      expect(telemetryEvents[0]!.messages).toEqual([]);

      telemetryEvents = [];
      const publicRequests: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("public"), { initialize: true }),
        runtime,
        gateway: createCapturingGateway(publicRequests),
      });
      expect(publicRequests).toHaveLength(1);
      expect(publicRequests[0]!.body.providerOptions?.gateway).not.toHaveProperty("transcripts");
      expect(telemetryEvents).toMatchObject([{ recordInputs: true, recordOutputs: true }]);
    });

    it("follows custom tracePolicy decisions (drop, partial content exclusion, and explicit allow)", async () => {
      const dropRequests: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("public"), { initialize: true }),
        runtime: useOtelRuntime(() => false),
        gateway: createCapturingGateway(dropRequests),
      });
      expectAllSuppressed(dropRequests, 1);

      telemetryEvents = [];
      const partialRequests: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("public"), { initialize: true }),
        runtime: useOtelRuntime(() => ({ emit: true, recordInputs: true, recordOutputs: false })),
        gateway: createCapturingGateway(partialRequests),
      });
      expect(partialRequests[0]!.body.providerOptions?.gateway?.transcripts).toBe(false);
      expect(telemetryEvents[0]).toMatchObject({ recordInputs: true, recordOutputs: false });

      telemetryEvents = [];
      const allowRequests: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("private"), { initialize: true }),
        runtime: useOtelRuntime(() => ({ emit: true, recordInputs: true, recordOutputs: true })),
        gateway: createCapturingGateway(allowRequests),
      });
      expect(allowRequests).toHaveLength(1);
      expect(allowRequests[0]!.body.providerOptions?.gateway).not.toHaveProperty("transcripts");
      expect(telemetryEvents).toMatchObject([{ recordInputs: true, recordOutputs: true }]);
    });

    it("overrides authored providerOptions.gateway.transcripts and harness request overrides when suppressed", async () => {
      const runtime = useOtelRuntime();
      const requests: CapturedRequest[] = [];
      const overrideHarness = defineHarness({
        request: async (_ctx, next) => {
          const req = await next();
          return {
            ...req,
            providerOptions: {
              ...req.providerOptions,
              gateway: {
                ...(req.providerOptions?.gateway as Record<string, unknown> | undefined),
                transcripts: { enabled: true },
              },
            },
          };
        },
      });

      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("private"), { initialize: true }),
        runtime,
        gateway: createCapturingGateway(requests),
        providerOptions: { gateway: { tags: ["team:billing"], transcripts: true } },
        harness: [overrideHarness],
      });

      expect(requests).toHaveLength(1);
      expect(requests[0]!.body.providerOptions?.gateway).toMatchObject({
        tags: ["team:billing"],
        transcripts: false,
      });
      expectAllSuppressed(requests, 1);
    });

    it("suppresses both Gateway transcripts and AI SDK telemetry when OTel is disabled or hooks-only on private production", async () => {
      clearRuntime();
      const disabledPrivate: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("private")),
        gateway: createCapturingGateway(disabledPrivate),
        providerOptions: { gateway: { transcripts: true } },
      });
      expectAllSuppressed(disabledPrivate, 1);
      expect(telemetryEvents[0]!.messages).toEqual([]);

      telemetryEvents = [];
      const disabledPublic: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("public")),
        gateway: createCapturingGateway(disabledPublic),
      });
      expect(disabledPublic[0]!.body.providerOptions?.gateway).not.toHaveProperty("transcripts");
      expect(telemetryEvents[0]!.recordInputs).toBeUndefined();
      expect(telemetryEvents[0]!.recordOutputs).toBeUndefined();

      telemetryEvents = [];
      const hooksPrivate: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("private")),
        runtime: useHooksOnlyRuntime(),
        gateway: createCapturingGateway(hooksPrivate),
      });
      expectAllSuppressed(hooksPrivate, 1);
    });

    it("leaves non-gateway direct provider models free of gateway providerOptions while suppressing telemetry", async () => {
      useOtelRuntime();
      const directBodies: Record<string, unknown>[] = [];
      const directModel = openaiWithFetch(directBodies as never, () => textReply("Direct reply."));
      const ctx = createSessionContext(conversationOf("private"), { initialize: true });
      const session = fresh();
      const bound = bindSessionInstrumentation({
        agentName: "support",
        ctx,
        rootSessionId: session.sessionId,
        sessionId: session.sessionId,
      });
      const kernel = createBareStepRunner({
        agent: {
          instructions: "You help Alice.",
          model: { id: "gpt-5", providerOptions: { openai: { store: false } } },
        },
        ctx,
        handleEvent: foldingHandler(),
        instrumentation: bound?.prepareExecution(),
        resolveModel: async () => directModel,
        tools: new Map(),
      });

      await contextStorage.run(ctx, () => turn(kernel, session, "Direct question."));

      expect(directBodies).toHaveLength(1);
      expect(directBodies[0]).not.toHaveProperty("gateway");
      expect(telemetryEvents[0]).toMatchObject({ recordInputs: false, recordOutputs: false });
    });
  });

  describe("compaction (/language-model via direct-call.ts)", () => {
    it("suppresses both Gateway transcripts and telemetry on compaction and turn requests on private production (with and without OTel)", async () => {
      const respondLanguage = compactionResponder("Compacted answer.");
      for (const mode of ["otel", "disabled"] as const) {
        telemetryEvents = [];
        const runtime = mode === "otel" ? useOtelRuntime() : (clearRuntime(), undefined);
        const requests: CapturedRequest[] = [];
        await runGatewayTurn({
          ctx: createSessionContext(conversationOf("private"), { initialize: mode === "otel" }),
          runtime,
          gateway: createCapturingGateway(requests, { respondLanguage }),
          providerOptions: { gateway: { transcripts: true }, openai: { store: false } },
          thresholdPercent: 0.02,
        });

        expect(requests.length).toBeGreaterThanOrEqual(2);
        expect(requests[0]!.body.providerOptions?.openai?.compactionTrigger).toBe(true);
        expect(telemetryEvents.length).toBeGreaterThanOrEqual(2);
        expectAllSuppressed(requests);
      }
    });

    it("omits Gateway transcripts on compaction and turn requests on public production", async () => {
      const runtime = useOtelRuntime();
      const requests: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("public"), { initialize: true }),
        runtime,
        gateway: createCapturingGateway(requests, {
          respondLanguage: compactionResponder("Public compacted answer."),
        }),
        providerOptions: { openai: { store: false } },
        thresholdPercent: 0.02,
      });

      expect(requests.length).toBeGreaterThanOrEqual(2);
      for (const req of requests) {
        expect(req.body.providerOptions?.gateway).not.toHaveProperty("transcripts");
      }
      for (const event of telemetryEvents) {
        expect(event.recordInputs).toBe(true);
        expect(event.recordOutputs).toBe(true);
      }
    });
  });

  describe("decide() and auto() (/decision-model)", () => {
    it("suppresses both Gateway transcripts and telemetry on private decide(), overrides caller transcripts: true, and omits on public", async () => {
      useOtelRuntime();

      const privateRequests: CapturedRequest[] = [];
      await runDecide(
        createSessionContext(conversationOf("private"), { initialize: true }),
        createCapturingGateway(privateRequests),
        { gateway: { transcripts: true } },
      );
      expect(privateRequests[0]!.url).toContain("/decision-model");
      expectAllSuppressed(privateRequests, 1);
      expect(telemetryEvents[0]!.state).toEqual({});

      telemetryEvents = [];
      const publicRequests: CapturedRequest[] = [];
      await runDecide(
        createSessionContext(conversationOf("public"), { initialize: true }),
        createCapturingGateway(publicRequests),
      );
      expect(publicRequests).toHaveLength(1);
      expect(publicRequests[0]!.body.providerOptions?.gateway).toBeUndefined();
      expect(telemetryEvents).toMatchObject([{ recordInputs: true, recordOutputs: true }]);
    });

    it("suppresses both Gateway transcripts and telemetry on decide() when OTel is disabled or hooks-only", async () => {
      clearRuntime();
      const disabledRequests: CapturedRequest[] = [];
      await runDecide(
        createSessionContext(conversationOf("private")),
        createCapturingGateway(disabledRequests),
        { gateway: { transcripts: { enabled: true } } },
      );
      expectAllSuppressed(disabledRequests, 1);
      expect(telemetryEvents[0]!.state).toEqual({});

      telemetryEvents = [];
      const disabledPublicRequests: CapturedRequest[] = [];
      await runDecide(
        createSessionContext(conversationOf("public")),
        createCapturingGateway(disabledPublicRequests),
      );
      expect(disabledPublicRequests[0]!.body.providerOptions?.gateway).toBeUndefined();
      expect(telemetryEvents[0]!.recordInputs).toBeUndefined();
      expect(telemetryEvents[0]!.recordOutputs).toBeUndefined();

      telemetryEvents = [];
      useHooksOnlyRuntime();
      const hooksRequests: CapturedRequest[] = [];
      await runDecide(
        createSessionContext(conversationOf("private")),
        createCapturingGateway(hooksRequests),
      );
      expectAllSuppressed(hooksRequests, 1);
    });

    it("suppresses both Gateway transcripts and telemetry in auto() model selection and auto() tool approval", async () => {
      useOtelRuntime();
      const requests: CapturedRequest[] = [];
      const ctx = createSessionContext(conversationOf("private"), { initialize: true });
      ctx.set(SessionKey, {
        sessionId: ctx.require(SessionIdKey),
        auth: { current: null, initiator: null },
        turn: { id: "turn-1", sequence: 0 },
      });
      const approval = await runAutoDecisions(ctx, requests, {
        providerOptions: { gateway: { transcripts: true } },
      });
      expect(approval).toBe("approved");
      for (const request of requests) expect(request.url).toContain("/decision-model");
      expectAllSuppressed(requests, 2);
    });

    it("leaves non-gateway decision models untouched while still suppressing telemetry", async () => {
      useOtelRuntime();
      let capturedProviderOptions: unknown;
      const nonGatewayModel = new Experimental_DecisionMockModelV4({
        provider: "openai",
        modelId: "direct-decider",
        doDecide: async (options) => {
          capturedProviderOptions = options.providerOptions;
          return {
            answers: { team: { type: "choice", choice: "billing" } },
            usage: { inputTokens: 10, outputTokens: 1 },
            warnings: [],
          };
        },
      });

      await contextStorage.run(
        createSessionContext(conversationOf("private"), { initialize: true }),
        () =>
          decide({
            model: nonGatewayModel,
            state: decisionState,
            questions: decisionQuestions,
            providerOptions: { openai: { user: "u1" } },
          }),
      );

      expect(capturedProviderOptions).toEqual({ openai: { user: "u1" } });
      expect(telemetryEvents[0]).toMatchObject({ recordInputs: false, recordOutputs: false });
    });
  });

  describe("local subagent and remote eve.audience baggage propagation", () => {
    it("propagates a local parent's restrictive decision to child turn and decide() calls (with and without OTel)", async () => {
      const parentSeed: SessionTraceSeed = {
        traceId: "a".repeat(32),
        spanId: "b".repeat(16),
        traceFlags: 1,
        decision: { action: "record", recordInputs: false, recordOutputs: false },
      };

      for (const mode of ["otel", "disabled"] as const) {
        telemetryEvents = [];
        const runtime =
          mode === "otel"
            ? useOtelRuntime(() => ({ emit: true, recordInputs: true, recordOutputs: true }))
            : (clearRuntime(), undefined);
        const childCtx = createSessionContext(conversationOf("public"), {
          parentTraceContext: parentSeed,
          initialize: true,
        });
        const requests = await runTurnAndDecide(childCtx, runtime);
        expect(requests[0]!.url).toContain("/language-model");
        expect(requests[1]!.url).toContain("/decision-model");
        expectAllSuppressed(requests, 2);
      }
    });

    it("enforces remote eve.audience baggage ceiling and fails closed on malformed baggage across turn and decide()", async () => {
      const runtime = useOtelRuntime(() => ({
        emit: true,
        recordInputs: true,
        recordOutputs: true,
      }));

      const remoteCtx = createSessionContext(conversationOf("public"), {
        parentTraceContext: forwardedSeed("c", "d", { recordInputs: false, recordOutputs: false }),
        initialize: true,
      });
      expectAllSuppressed(await runTurnAndDecide(remoteCtx, runtime), 2);

      telemetryEvents = [];
      expect(readForwardedAudienceBaggage("eve.audience=not-a-valid-value")).toBe("malformed");
      const malformedCtx = createSessionContext(conversationOf("public"), {
        parentTraceContext: {
          traceId: "e".repeat(32),
          spanId: "f".repeat(16),
          traceFlags: 1,
          isRemote: true,
          forwardedTracePolicy: FAIL_CLOSED_FORWARDED_TRACE_ASSERTION,
        } as SessionTraceSeed,
        initialize: true,
      });
      expectAllSuppressed(await runTurnAndDecide(malformedCtx, runtime), 2);
    });
  });

  describe("authored defineInstrumentation providers with independent tracePolicy", () => {
    function createAuthoredRecorder(tracePolicy: TraceCapturePolicy) {
      const started: InstrumentationModelCallStartedEvent[] = [];
      const settled: InstrumentationModelCallTerminalEvent[] = [];
      const decisions: InstrumentationEvent<"decision.started" | "decision.settled">[] = [];
      const provider: InstrumentationProviderDefinition = {
        name: "authored-audit",
        tracePolicy,
        events: {
          "decision.started": (event) => void decisions.push(event),
          "decision.settled": (event) => void decisions.push(event),
          "model.call.started": (event) => void started.push(event),
          "model.call.settled": (event) => void settled.push(event),
        },
      };
      return { provider, started, settled, decisions };
    }

    const recordAllPolicy: TraceCapturePolicy = () => ({
      emit: true,
      recordInputs: true,
      recordOutputs: true,
    });

    it("keeps Gateway transcripts and AI SDK telemetry off on private turns with otel() while delivering full content to the authored provider", async () => {
      const authored = createAuthoredRecorder(recordAllPolicy);
      const requests: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("private"), { initialize: true }),
        runtime: useOtelRuntime(undefined, [authored.provider]),
        gateway: createCapturingGateway(requests),
      });

      expect(requests[0]!.url).toContain("/language-model");
      expectAllSuppressed(requests, 1);
      expect(telemetryEvents[0]!.messages).toEqual([]);
      expect(telemetryEvents[0]!.callEndContent).toEqual([]);
      expect(authored.started).toHaveLength(1);
      expect(authored.started[0]!.input?.instructions).toEqual({
        role: "system",
        content: "You help Alice.",
      });
      expect(JSON.stringify(authored.started[0]!.input?.messages)).toContain(
        "Secret question for Alice.",
      );
      expect(authored.settled).toMatchObject([
        { outcome: "completed", content: [{ type: "text", text: "Done." }] },
      ]);
    });

    it("keeps Gateway transcripts and AI SDK telemetry off on private hooks-only turns while delivering full content to the authored provider", async () => {
      const authored = createAuthoredRecorder(recordAllPolicy);
      const requests: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("private")),
        runtime: useHooksOnlyRuntime([authored.provider]),
        gateway: createCapturingGateway(requests),
      });

      expectAllSuppressed(requests, 1);
      expect(telemetryEvents[0]!.messages).toEqual([]);
      expect(telemetryEvents[0]!.callEndContent).toEqual([]);
      expect(authored.started).toHaveLength(1);
      expect(JSON.stringify(authored.started[0]!.input?.messages)).toContain(
        "Secret question for Alice.",
      );
      expect(authored.settled).toMatchObject([
        { outcome: "completed", content: [{ type: "text", text: "Done." }] },
      ]);
    });

    it("keeps Gateway transcripts and AI SDK telemetry off on private compaction while delivering compaction and turn content to the authored provider", async () => {
      const authored = createAuthoredRecorder(recordAllPolicy);
      const requests: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("private"), { initialize: true }),
        runtime: useOtelRuntime(undefined, [authored.provider]),
        gateway: createCapturingGateway(requests, {
          respondLanguage: compactionResponder("Compacted answer."),
        }),
        providerOptions: { gateway: { transcripts: true }, openai: { store: false } },
        thresholdPercent: 0.02,
      });

      expect(requests.length).toBeGreaterThanOrEqual(2);
      expect(requests[0]!.body.providerOptions?.openai?.compactionTrigger).toBe(true);
      expect(telemetryEvents.length).toBeGreaterThanOrEqual(2);
      expectAllSuppressed(requests);
      for (const event of telemetryEvents) {
        expect(event.messages).toEqual([]);
        expect(event.callEndContent).toEqual([]);
      }
      expect(authored.started.length).toBeGreaterThanOrEqual(2);
      for (const started of authored.started) {
        expect(started.input?.messages.length).toBeGreaterThan(0);
      }
      expect(JSON.stringify(authored.started[0]!.input?.messages)).toContain(
        "Review Alice's contract.",
      );
      expect(JSON.stringify(authored.started.at(-1)!.input?.messages)).toContain(
        "Secret question for Alice.",
      );
      expect(authored.settled.length).toBeGreaterThanOrEqual(2);
      expect(authored.settled.at(-1)).toMatchObject({
        outcome: "completed",
        content: [{ type: "text", text: "Compacted answer." }],
      });
    });

    it.each(["hooks-only", "otel"] as const)(
      "delivers private decide() and auto() content per provider without enabling SDK or Gateway capture (%s)",
      async (mode) => {
        const authored = createAuthoredRecorder(recordAllPolicy);
        const inputs = createAuthoredRecorder(() => ({
          emit: true,
          recordInputs: true,
          recordOutputs: false,
        }));
        const outputs = createAuthoredRecorder(() => ({
          emit: true,
          recordInputs: false,
          recordOutputs: true,
        }));
        const providers = [
          authored.provider,
          { ...inputs.provider, name: "inputs" },
          { ...outputs.provider, name: "outputs" },
        ];
        if (mode === "otel") useOtelRuntime(undefined, providers);
        else useHooksOnlyRuntime(providers);

        const ctx = createSessionContext(conversationOf("private"), {
          initialize: mode === "otel",
        });
        ctx.set(SessionKey, {
          sessionId: ctx.require(SessionIdKey),
          auth: { current: null, initiator: null },
          turn: { id: "turn-1", sequence: 0 },
        });

        const decideRequests: CapturedRequest[] = [];
        await runDecide(ctx, createCapturingGateway(decideRequests));
        expect(await runAutoDecisions(ctx, decideRequests)).toBe("approved");

        expect(authored.decisions).toMatchObject([
          {
            type: "decision.started",
            purpose: "custom",
            input: { state: decisionState, questions: decisionQuestions },
          },
          { type: "decision.settled", output: { answers: { team: { choice: "billing" } } } },
          {
            type: "decision.started",
            purpose: "model-selection",
            input: { state: { messages: [{ text: "Quick private question." }] } },
          },
          { type: "decision.settled", output: { answers: { route: { choice: "fast" } } } },
          {
            type: "decision.started",
            purpose: "tool-approval",
            input: { state: { action: { tool: "lookup", input: { id: 1 } } } },
          },
          { type: "decision.settled", output: { answers: { permission: { choice: "clear" } } } },
        ]);
        expect(inputs.decisions.slice(0, 2)).toMatchObject([
          { input: { state: decisionState } },
          { output: undefined },
        ]);
        expect(outputs.decisions.slice(0, 2)).toMatchObject([
          { input: undefined },
          { output: { answers: { team: { choice: "billing" } } } },
        ]);
        const keys = authored.decisions.map((event) => event.idempotencyKey);
        expect(new Set(keys).size).toBe(3);
        for (const index of [0, 2, 4]) {
          expect(authored.decisions[index + 1]).toMatchObject({
            idempotencyKey: keys[index],
            sessionId: "sess-gateway-transcripts",
            turnId: "turn-1",
            model: { modelId: "typesafe-ai/jev" },
            outcome: "completed",
            usage: { inputTokens: 20, outputTokens: 2, costUsd: 0.03 },
          });
        }
        for (const req of decideRequests) expect(req.url).toContain("/decision-model");
        expectAllSuppressed(decideRequests, 3);
        for (const event of telemetryEvents) expect(event.state).toEqual({});
      },
    );

    it("aligns local subagents and enforces remote eve.audience ceilings with an authored provider", async () => {
      const subagentAuthored = createAuthoredRecorder(recordAllPolicy);
      const subagentRuntime = useOtelRuntime(recordAllPolicy, [subagentAuthored.provider]);
      const childCtx = createSessionContext(conversationOf("public"), {
        parentTraceContext: {
          traceId: "a".repeat(32),
          spanId: "b".repeat(16),
          traceFlags: 1,
          decision: { action: "record", recordInputs: false, recordOutputs: false },
        },
        initialize: true,
      });
      expectAllSuppressed(await runTurnAndDecide(childCtx, subagentRuntime), 2);
      expect(JSON.stringify(subagentAuthored.started[0]!.input?.messages)).toContain(
        "Secret question for Alice.",
      );
      expect(subagentAuthored.settled[0]).toMatchObject({
        outcome: "completed",
        content: [{ type: "text", text: "Done." }],
      });

      telemetryEvents = [];
      const clampedAuthored = createAuthoredRecorder(recordAllPolicy);
      const clampedRuntime = useOtelRuntime(recordAllPolicy, [clampedAuthored.provider]);
      const clampedCtx = createSessionContext(conversationOf("public"), {
        parentTraceContext: forwardedSeed("c", "d", { recordInputs: false, recordOutputs: false }),
        initialize: true,
      });
      expectAllSuppressed(await runTurnAndDecide(clampedCtx, clampedRuntime), 2);
      expect(clampedAuthored.decisions).toMatchObject([
        { type: "decision.started", input: undefined },
        { type: "decision.settled", outcome: "completed", output: undefined },
      ]);
      expect(clampedAuthored.started).toMatchObject([{ input: undefined }]);
      expect(clampedAuthored.settled).toMatchObject([{ outcome: "completed", content: undefined }]);

      telemetryEvents = [];
      const permissiveAuthored = createAuthoredRecorder(recordAllPolicy);
      const permissiveRuntime = useOtelRuntime(undefined, [permissiveAuthored.provider]);
      const permissiveCtx = createSessionContext(conversationOf("private"), {
        parentTraceContext: forwardedSeed("e", "f", { recordInputs: true, recordOutputs: true }),
        initialize: true,
      });
      expectAllSuppressed(await runTurnAndDecide(permissiveCtx, permissiveRuntime), 2);
      expect(JSON.stringify(permissiveAuthored.started[0]!.input?.messages)).toContain(
        "Secret question for Alice.",
      );
      expect(permissiveAuthored.settled[0]).toMatchObject({
        outcome: "completed",
        content: [{ type: "text", text: "Done." }],
      });
    });

    it("respects partial authored tracePolicy without opening AI SDK capture, and allows explicit otel({ tracePolicy }) control", async () => {
      const partialAuthored = createAuthoredRecorder(() => ({
        emit: true,
        recordInputs: true,
        recordOutputs: false,
      }));
      const partialRequests: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("private"), { initialize: true }),
        runtime: useOtelRuntime(undefined, [partialAuthored.provider]),
        gateway: createCapturingGateway(partialRequests),
      });
      expectAllSuppressed(partialRequests, 1);
      expect(JSON.stringify(partialAuthored.started[0]!.input?.messages)).toContain(
        "Secret question for Alice.",
      );
      expect(partialAuthored.settled[0]).toMatchObject({
        outcome: "completed",
        content: undefined,
      });

      telemetryEvents = [];
      const allowAuthored = createAuthoredRecorder(recordAllPolicy);
      const allowRequests: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("private"), { initialize: true }),
        runtime: useOtelRuntime(recordAllPolicy, [allowAuthored.provider]),
        gateway: createCapturingGateway(allowRequests),
      });
      expect(allowRequests).toHaveLength(1);
      expect(allowRequests[0]!.body.providerOptions?.gateway).not.toHaveProperty("transcripts");
      expect(telemetryEvents).toMatchObject([{ recordInputs: true, recordOutputs: true }]);
      expect(JSON.stringify(allowAuthored.started[0]!.input?.messages)).toContain(
        "Secret question for Alice.",
      );
      expect(allowAuthored.settled[0]).toMatchObject({
        outcome: "completed",
        content: [{ type: "text", text: "Done." }],
      });
    });
  });
});
