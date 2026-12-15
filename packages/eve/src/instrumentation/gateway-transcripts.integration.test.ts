// @linux-only: gateway transcript suppression integration tests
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

import { AgentSpanIdGenerator, otelTelemetry } from "#compiled/@vercel/agent-runs/index.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { ConversationContextKey, type ConversationContext } from "#context/conversation-context.js";
import {
  ParentTraceContextKey,
  SessionIdKey,
  SessionKey,
  type SessionTraceSeed,
} from "#context/keys.js";
import {
  createInstrumentationHooks,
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
import {
  FAIL_CLOSED_FORWARDED_TRACE_ASSERTION,
  type TraceCapturePolicy,
} from "#shared/trace-policy.js";
import { DYNAMIC_SENTINEL } from "#shared/dynamic-sentinel.js";
import { defineHarness } from "#shared/harness-definition.js";
import { auto as autoApproval } from "#tools/approval/policies.js";
import { createTestKernel } from "#testing/kernel.js";
import { fresh, openaiWithFetch, textReply, turn } from "#testing/openai-responses.js";
import { foldingHandler } from "#testing/session-machine.js";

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

const gatewayUsage = {
  inputTokens: { cacheRead: undefined, cacheWrite: undefined, noCache: 40, total: 40 },
  outputTokens: { reasoning: undefined, text: 5, total: 5 },
};
const gatewayFinish = {
  finishReason: { raw: undefined, unified: "stop" },
  type: "finish",
  usage: gatewayUsage,
};

function gatewaySse(parts: readonly Record<string, unknown>[]): Response {
  return new Response(parts.map((part) => `data: ${JSON.stringify(part)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
}

function gatewayText(text: string): Response {
  return gatewaySse([
    { type: "stream-start", warnings: [] },
    { id: "t", type: "text-start" },
    { delta: text, id: "t", type: "text-delta" },
    { id: "t", type: "text-end" },
    gatewayFinish,
  ]);
}

function gatewayCompactionItem(): Response {
  return gatewaySse([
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
}

function gatewayDecisionJson(answers: Record<string, unknown>): Response {
  return new Response(
    JSON.stringify({
      answers,
      usage: { inputTokens: 20, outputTokens: 2 },
      warnings: [],
    }),
    {
      headers: { "content-type": "application/json" },
      status: 200,
    },
  );
}

const decisionQuestions = {
  team: {
    type: "choice",
    instructions: "Select the team that can help.",
    criteria: { billing: "Invoices and payments", support: "Product questions" },
  },
} as const;
const decisionState = { request: "Secret billing invoice for account 42." };

function conversationOf(
  audience: ConversationContext["audience"],
  environment: ConversationContext["environment"] = "production",
): ConversationContext {
  return {
    audience,
    channel: { kind: "http" },
    environment,
    principalType: "anonymous",
  };
}

let exporter: InMemorySpanExporter;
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
        return gatewayDecisionJson(
          options?.decisionAnswers ?? { team: { type: "choice", choice: "billing" } },
        );
      }
      return options?.respondLanguage?.(body) ?? gatewayText("Done.");
    },
  });
}

function useOtelRuntime(
  tracePolicy?: TraceCapturePolicy,
  authoredProviders: readonly InstrumentationProviderDefinition[] = [],
): InstrumentationRuntime {
  delete (globalThis as Record<symbol, unknown>)[RUNTIME_SYMBOL];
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
    otelSettings: {
      traceChannelRequests: false,
      tracePolicy,
    },
    forceFlush: () => provider.forceFlush(),
    shutdown: () => provider.shutdown(),
  });
}

function useHooksOnlyRuntime(
  authoredProviders: readonly InstrumentationProviderDefinition[] = [],
): InstrumentationRuntime {
  delete (globalThis as Record<symbol, unknown>)[RUNTIME_SYMBOL];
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

function clearRuntime(): void {
  delete (globalThis as Record<symbol, unknown>)[RUNTIME_SYMBOL];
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
  const sessionId = options?.sessionId ?? "sess-gateway-transcripts";
  ctx.set(SessionIdKey, sessionId);
  ctx.set(ConversationContextKey, conversation);
  if (options?.parentTraceContext !== undefined) {
    ctx.set(ParentTraceContextKey, options.parentTraceContext);
  }
  if (options?.initialize) {
    initializeSessionInstrumentation({ agentName: "support", ctx });
  }
  return ctx;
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
  if (input.runtime !== undefined) {
    registerInstrumentationRuntime(input.runtime);
  }
  const bound = bindSessionInstrumentation({
    agentName: "support",
    ctx: input.ctx,
    rootSessionId: session.sessionId,
    sessionId: session.sessionId,
  });
  const kernel = createTestKernel({
    agent: {
      instructions: "You help Alice.",
      model: {
        contextWindowTokens: 4_000,
        id: "openai/gpt-5",
        ...(input.providerOptions !== undefined && {
          providerOptions: input.providerOptions as never,
        }),
      },
      ...(input.thresholdPercent !== undefined && {
        thresholdPercent: input.thresholdPercent,
      }),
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

beforeEach(() => {
  exporter = new InMemorySpanExporter();
  idGenerator = new AgentSpanIdGenerator();
  provider = new BasicTracerProvider({
    idGenerator,
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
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
    onStart(event) {
      recordTelemetry(event);
    },
    onLanguageModelCallEnd(event) {
      const latest = telemetryEvents.at(-1);
      if (latest !== undefined) {
        telemetryEvents[telemetryEvents.length - 1] = {
          ...latest,
          callEndContent: event.content,
        };
      }
    },
    experimental_onDecideStart(event) {
      recordTelemetry(event);
    },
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
});

describe("Gateway transcript suppression and AI SDK telemetry alignment", () => {
  describe("turns (/language-model)", () => {
    it("suppresses both Gateway transcripts and AI SDK telemetry content on private production turns, and leaves them enabled on public turns", async () => {
      const runtime = useOtelRuntime();

      const privateRequests: CapturedRequest[] = [];
      const privateCtx = createSessionContext(conversationOf("private"), { initialize: true });
      await runGatewayTurn({
        ctx: privateCtx,
        runtime,
        gateway: createCapturingGateway(privateRequests),
      });

      expect(privateRequests).toHaveLength(1);
      expect(privateRequests[0]!.url).toContain("/language-model");
      expect(privateRequests[0]!.body.providerOptions?.gateway?.transcripts).toBe(false);
      expect(telemetryEvents).toHaveLength(1);
      expect(telemetryEvents[0]!.recordInputs).toBe(false);
      expect(telemetryEvents[0]!.recordOutputs).toBe(false);
      expect(telemetryEvents[0]!.messages).toEqual([]);

      telemetryEvents = [];
      const publicRequests: CapturedRequest[] = [];
      const publicCtx = createSessionContext(conversationOf("public"), { initialize: true });
      await runGatewayTurn({
        ctx: publicCtx,
        runtime,
        gateway: createCapturingGateway(publicRequests),
      });

      expect(publicRequests).toHaveLength(1);
      expect(publicRequests[0]!.body.providerOptions?.gateway).not.toHaveProperty("transcripts");
      expect(telemetryEvents).toHaveLength(1);
      expect(telemetryEvents[0]!.recordInputs).toBe(true);
      expect(telemetryEvents[0]!.recordOutputs).toBe(true);
    });

    it("follows custom tracePolicy decisions (drop, partial content exclusion, and explicit allow)", async () => {
      const dropRuntime = useOtelRuntime(() => false);
      const dropRequests: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("public"), { initialize: true }),
        runtime: dropRuntime,
        gateway: createCapturingGateway(dropRequests),
      });
      expect(dropRequests[0]!.body.providerOptions?.gateway?.transcripts).toBe(false);
      expect(telemetryEvents[0]!.recordInputs).toBe(false);
      expect(telemetryEvents[0]!.recordOutputs).toBe(false);

      telemetryEvents = [];
      const partialRuntime = useOtelRuntime(() => ({
        emit: true,
        recordInputs: true,
        recordOutputs: false,
      }));
      const partialRequests: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("public"), { initialize: true }),
        runtime: partialRuntime,
        gateway: createCapturingGateway(partialRequests),
      });
      expect(partialRequests[0]!.body.providerOptions?.gateway?.transcripts).toBe(false);
      expect(telemetryEvents[0]!.recordInputs).toBe(true);
      expect(telemetryEvents[0]!.recordOutputs).toBe(false);

      telemetryEvents = [];
      const allowRuntime = useOtelRuntime(() => ({
        emit: true,
        recordInputs: true,
        recordOutputs: true,
      }));
      const allowRequests: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("private"), { initialize: true }),
        runtime: allowRuntime,
        gateway: createCapturingGateway(allowRequests),
      });
      expect(allowRequests[0]!.body.providerOptions?.gateway).not.toHaveProperty("transcripts");
      expect(telemetryEvents[0]!.recordInputs).toBe(true);
      expect(telemetryEvents[0]!.recordOutputs).toBe(true);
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
      expect(telemetryEvents[0]!.recordInputs).toBe(false);
      expect(telemetryEvents[0]!.recordOutputs).toBe(false);
    });

    it("suppresses both Gateway transcripts and AI SDK telemetry when OTel is disabled or hooks-only on private production", async () => {
      clearRuntime();
      const disabledPrivate: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("private")),
        runtime: undefined,
        gateway: createCapturingGateway(disabledPrivate),
        providerOptions: { gateway: { transcripts: true } },
      });
      expect(disabledPrivate[0]!.body.providerOptions?.gateway?.transcripts).toBe(false);
      expect(telemetryEvents[0]!.recordInputs).toBe(false);
      expect(telemetryEvents[0]!.recordOutputs).toBe(false);
      expect(telemetryEvents[0]!.messages).toEqual([]);

      telemetryEvents = [];
      const disabledPublic: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("public")),
        runtime: undefined,
        gateway: createCapturingGateway(disabledPublic),
      });
      expect(disabledPublic[0]!.body.providerOptions?.gateway).not.toHaveProperty("transcripts");
      expect(telemetryEvents[0]!.recordInputs).toBeUndefined();
      expect(telemetryEvents[0]!.recordOutputs).toBeUndefined();

      telemetryEvents = [];
      const hooksRuntime = useHooksOnlyRuntime();
      const hooksPrivate: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("private")),
        runtime: hooksRuntime,
        gateway: createCapturingGateway(hooksPrivate),
      });
      expect(hooksPrivate[0]!.body.providerOptions?.gateway?.transcripts).toBe(false);
      expect(telemetryEvents[0]!.recordInputs).toBe(false);
      expect(telemetryEvents[0]!.recordOutputs).toBe(false);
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
      const kernel = createTestKernel({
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
      expect(telemetryEvents[0]!.recordInputs).toBe(false);
      expect(telemetryEvents[0]!.recordOutputs).toBe(false);
    });
  });

  describe("compaction (/language-model via direct-call.ts)", () => {
    it("suppresses both Gateway transcripts and telemetry on compaction and turn requests on private production (with and without OTel)", async () => {
      const respondLanguage = (body: CapturedRequest["body"]) =>
        body.providerOptions?.openai?.compactionTrigger === true
          ? gatewayCompactionItem()
          : gatewayText("Compacted answer.");

      for (const mode of ["otel", "disabled"] as const) {
        telemetryEvents = [];
        const runtime = mode === "otel" ? useOtelRuntime() : (clearRuntime(), undefined);
        const requests: CapturedRequest[] = [];
        await runGatewayTurn({
          ctx: createSessionContext(conversationOf("private"), { initialize: mode === "otel" }),
          runtime,
          gateway: createCapturingGateway(requests, { respondLanguage }),
          providerOptions: {
            gateway: { transcripts: true },
            openai: { store: false },
          },
          thresholdPercent: 0.02,
        });

        expect(requests.length).toBeGreaterThanOrEqual(2);
        expect(requests[0]!.body.providerOptions?.openai?.compactionTrigger).toBe(true);
        for (const req of requests) {
          expect(req.body.providerOptions?.gateway?.transcripts).toBe(false);
        }
        expect(telemetryEvents.length).toBeGreaterThanOrEqual(2);
        for (const event of telemetryEvents) {
          expect(event.recordInputs).toBe(false);
          expect(event.recordOutputs).toBe(false);
        }
      }
    });

    it("omits Gateway transcripts on compaction and turn requests on public production", async () => {
      const runtime = useOtelRuntime();
      const requests: CapturedRequest[] = [];
      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("public"), { initialize: true }),
        runtime,
        gateway: createCapturingGateway(requests, {
          respondLanguage: (body) =>
            body.providerOptions?.openai?.compactionTrigger === true
              ? gatewayCompactionItem()
              : gatewayText("Public compacted answer."),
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
      const privateGateway = createCapturingGateway(privateRequests);
      const privateCtx = createSessionContext(conversationOf("private"), { initialize: true });
      await contextStorage.run(privateCtx, () =>
        decide({
          model: privateGateway.decisionModel("typesafe-ai/jev"),
          state: decisionState,
          questions: decisionQuestions,
          providerOptions: { gateway: { transcripts: true } },
        }),
      );

      expect(privateRequests).toHaveLength(1);
      expect(privateRequests[0]!.url).toContain("/decision-model");
      expect(privateRequests[0]!.body.providerOptions?.gateway?.transcripts).toBe(false);
      expect(telemetryEvents).toHaveLength(1);
      expect(telemetryEvents[0]!.recordInputs).toBe(false);
      expect(telemetryEvents[0]!.recordOutputs).toBe(false);
      expect(telemetryEvents[0]!.state).toEqual({});

      telemetryEvents = [];
      const publicRequests: CapturedRequest[] = [];
      const publicGateway = createCapturingGateway(publicRequests);
      const publicCtx = createSessionContext(conversationOf("public"), { initialize: true });
      await contextStorage.run(publicCtx, () =>
        decide({
          model: publicGateway.decisionModel("typesafe-ai/jev"),
          state: decisionState,
          questions: decisionQuestions,
        }),
      );

      expect(publicRequests).toHaveLength(1);
      expect(publicRequests[0]!.body.providerOptions?.gateway).toBeUndefined();
      expect(telemetryEvents).toHaveLength(1);
      expect(telemetryEvents[0]!.recordInputs).toBe(true);
      expect(telemetryEvents[0]!.recordOutputs).toBe(true);
    });

    it("suppresses both Gateway transcripts and telemetry on decide() when OTel is disabled or hooks-only", async () => {
      clearRuntime();
      const disabledRequests: CapturedRequest[] = [];
      const disabledGateway = createCapturingGateway(disabledRequests);
      await contextStorage.run(createSessionContext(conversationOf("private")), () =>
        decide({
          model: disabledGateway.decisionModel("typesafe-ai/jev"),
          state: decisionState,
          questions: decisionQuestions,
          providerOptions: { gateway: { transcripts: { enabled: true } } },
        }),
      );
      expect(disabledRequests[0]!.body.providerOptions?.gateway?.transcripts).toBe(false);
      expect(telemetryEvents[0]!.recordInputs).toBe(false);
      expect(telemetryEvents[0]!.recordOutputs).toBe(false);
      expect(telemetryEvents[0]!.state).toEqual({});

      telemetryEvents = [];
      const disabledPublicRequests: CapturedRequest[] = [];
      const disabledPublicGateway = createCapturingGateway(disabledPublicRequests);
      await contextStorage.run(createSessionContext(conversationOf("public")), () =>
        decide({
          model: disabledPublicGateway.decisionModel("typesafe-ai/jev"),
          state: decisionState,
          questions: decisionQuestions,
        }),
      );
      expect(disabledPublicRequests[0]!.body.providerOptions?.gateway).toBeUndefined();
      expect(telemetryEvents[0]!.recordInputs).toBeUndefined();
      expect(telemetryEvents[0]!.recordOutputs).toBeUndefined();

      telemetryEvents = [];
      useHooksOnlyRuntime();
      const hooksRequests: CapturedRequest[] = [];
      const hooksGateway = createCapturingGateway(hooksRequests);
      await contextStorage.run(createSessionContext(conversationOf("private")), () =>
        decide({
          model: hooksGateway.decisionModel("typesafe-ai/jev"),
          state: decisionState,
          questions: decisionQuestions,
        }),
      );
      expect(hooksRequests[0]!.body.providerOptions?.gateway?.transcripts).toBe(false);
      expect(telemetryEvents[0]!.recordInputs).toBe(false);
      expect(telemetryEvents[0]!.recordOutputs).toBe(false);
    });

    it("suppresses both Gateway transcripts and telemetry in auto() model selection and auto() tool approval", async () => {
      useOtelRuntime();
      const requests: CapturedRequest[] = [];
      const gateway = createCapturingGateway(requests, {
        decisionAnswers: {
          route: { type: "choice", choice: "fast" },
        },
      });
      const ctx = createSessionContext(conversationOf("private"), { initialize: true });
      ctx.set(SessionKey, {
        id: "sess-auto",
        messages: async () => [{ role: "user", content: "Quick question." }],
        turn: { id: "turn-1", memo: async (_k: unknown, fn: () => unknown) => fn() },
      } as never);

      const selector = autoModel({
        model: gateway.decisionModel("typesafe-ai/jev"),
        modelOptions: { providerOptions: { gateway: { transcripts: true } } },
        options: {
          fast: { model: "openai/gpt-5-mini", description: "Fast answers" },
          deep: { model: "openai/gpt-5", description: "Deep reasoning" },
        },
      });
      await contextStorage.run(ctx, () =>
        selector[DYNAMIC_SENTINEL]({
          messages: async () => [{ role: "user", content: "Quick question." }],
          memo: async (
            _key: unknown,
            fn: (occurrence: { abortSignal: AbortSignal; idempotencyKey: string }) => unknown,
          ) => fn({ abortSignal: new AbortController().signal, idempotencyKey: "k1" }),
          turn: {
            id: "turn-1",
            input: [{ kind: "text", text: "Quick question." }],
            index: 0,
            kind: "user",
          },
        } as never),
      );

      expect(requests).toHaveLength(1);
      expect(requests[0]!.url).toContain("/decision-model");
      expect(requests[0]!.body.providerOptions?.gateway?.transcripts).toBe(false);
      expect(telemetryEvents[0]!.recordInputs).toBe(false);
      expect(telemetryEvents[0]!.recordOutputs).toBe(false);

      telemetryEvents = [];
      const approvalRequests: CapturedRequest[] = [];
      const approvalGateway = createCapturingGateway(approvalRequests, {
        decisionAnswers: {
          permission: { type: "choice", choice: "clear" },
        },
      });
      const policy = autoApproval({
        model: approvalGateway.decisionModel("typesafe-ai/jev"),
        modelOptions: { providerOptions: { gateway: { transcripts: true } } },
      });
      const approvalDecision = await contextStorage.run(ctx, () =>
        policy({
          abortSignal: new AbortController().signal,
          session: {
            auth: { current: null, steeredBy: [] },
            id: "sess-auto",
            messages: async () => [{ role: "user", content: "Run lookup." }],
          },
          toolInput: { id: 1 },
          toolName: "lookup",
        } as never),
      );

      expect(approvalDecision).toBe("approved");
      expect(approvalRequests).toHaveLength(1);
      expect(approvalRequests[0]!.url).toContain("/decision-model");
      expect(approvalRequests[0]!.body.providerOptions?.gateway?.transcripts).toBe(false);
      expect(telemetryEvents[0]!.recordInputs).toBe(false);
      expect(telemetryEvents[0]!.recordOutputs).toBe(false);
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

      const ctx = createSessionContext(conversationOf("private"), { initialize: true });
      await contextStorage.run(ctx, () =>
        decide({
          model: nonGatewayModel,
          state: decisionState,
          questions: decisionQuestions,
          providerOptions: { openai: { user: "u1" } },
        }),
      );

      expect(capturedProviderOptions).toEqual({ openai: { user: "u1" } });
      expect(telemetryEvents[0]!.recordInputs).toBe(false);
      expect(telemetryEvents[0]!.recordOutputs).toBe(false);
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
        const requests: CapturedRequest[] = [];
        const gateway = createCapturingGateway(requests);

        await runGatewayTurn({ ctx: childCtx, runtime, gateway });
        await contextStorage.run(childCtx, () =>
          decide({
            model: gateway.decisionModel("typesafe-ai/jev"),
            state: decisionState,
            questions: decisionQuestions,
          }),
        );

        expect(requests).toHaveLength(2);
        expect(requests[0]!.url).toContain("/language-model");
        expect(requests[1]!.url).toContain("/decision-model");
        for (const req of requests) {
          expect(req.body.providerOptions?.gateway?.transcripts).toBe(false);
        }
        expect(telemetryEvents).toHaveLength(2);
        for (const event of telemetryEvents) {
          expect(event.recordInputs).toBe(false);
          expect(event.recordOutputs).toBe(false);
        }
      }
    });

    it("enforces remote eve.audience baggage ceiling and fails closed on malformed baggage across turn and decide()", async () => {
      const runtime = useOtelRuntime(() => ({
        emit: true,
        recordInputs: true,
        recordOutputs: true,
      }));

      const encoded = writeForwardedAudienceBaggage(undefined, {
        originAudience: "public",
        ceiling: { recordInputs: false, recordOutputs: false },
      });
      const parsed = readForwardedAudienceBaggage(encoded ?? null);
      expect(parsed).toEqual({
        originAudience: "public",
        ceiling: { recordInputs: false, recordOutputs: false },
      });
      if (parsed === "absent" || parsed === "malformed") {
        throw new Error("Expected parsed forwarded trace assertion");
      }

      const remoteCtx = createSessionContext(conversationOf("public"), {
        parentTraceContext: {
          traceId: "c".repeat(32),
          spanId: "d".repeat(16),
          traceFlags: 1,
          isRemote: true,
          forwardedTracePolicy: parsed,
        } as SessionTraceSeed,
        initialize: true,
      });

      const requests: CapturedRequest[] = [];
      const gateway = createCapturingGateway(requests);
      await runGatewayTurn({ ctx: remoteCtx, runtime, gateway });
      await contextStorage.run(remoteCtx, () =>
        decide({
          model: gateway.decisionModel("typesafe-ai/jev"),
          state: decisionState,
          questions: decisionQuestions,
        }),
      );

      expect(requests).toHaveLength(2);
      for (const req of requests) {
        expect(req.body.providerOptions?.gateway?.transcripts).toBe(false);
      }
      expect(telemetryEvents).toHaveLength(2);
      for (const event of telemetryEvents) {
        expect(event.recordInputs).toBe(false);
        expect(event.recordOutputs).toBe(false);
      }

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

      const malformedRequests: CapturedRequest[] = [];
      const malformedGateway = createCapturingGateway(malformedRequests);
      await runGatewayTurn({ ctx: malformedCtx, runtime, gateway: malformedGateway });
      await contextStorage.run(malformedCtx, () =>
        decide({
          model: malformedGateway.decisionModel("typesafe-ai/jev"),
          state: decisionState,
          questions: decisionQuestions,
        }),
      );

      expect(malformedRequests).toHaveLength(2);
      for (const req of malformedRequests) {
        expect(req.body.providerOptions?.gateway?.transcripts).toBe(false);
      }
      expect(telemetryEvents).toHaveLength(2);
      for (const event of telemetryEvents) {
        expect(event.recordInputs).toBe(false);
        expect(event.recordOutputs).toBe(false);
      }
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
          "model.call.started": (event) => {
            started.push(event);
          },
          "model.call.settled": (event) => {
            settled.push(event);
          },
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
      const runtime = useOtelRuntime(undefined, [authored.provider]);
      const requests: CapturedRequest[] = [];

      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("private"), { initialize: true }),
        runtime,
        gateway: createCapturingGateway(requests),
      });

      expect(requests).toHaveLength(1);
      expect(requests[0]!.url).toContain("/language-model");
      expect(requests[0]!.body.providerOptions?.gateway?.transcripts).toBe(false);
      expect(telemetryEvents).toHaveLength(1);
      expect(telemetryEvents[0]!.recordInputs).toBe(false);
      expect(telemetryEvents[0]!.recordOutputs).toBe(false);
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
      expect(authored.settled).toHaveLength(1);
      expect(authored.settled[0]).toMatchObject({
        outcome: "completed",
        content: [{ type: "text", text: "Done." }],
      });
    });

    it("keeps Gateway transcripts and AI SDK telemetry off on private hooks-only turns while delivering full content to the authored provider", async () => {
      const authored = createAuthoredRecorder(recordAllPolicy);
      const runtime = useHooksOnlyRuntime([authored.provider]);
      const requests: CapturedRequest[] = [];

      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("private")),
        runtime,
        gateway: createCapturingGateway(requests),
      });

      expect(requests).toHaveLength(1);
      expect(requests[0]!.body.providerOptions?.gateway?.transcripts).toBe(false);
      expect(telemetryEvents).toHaveLength(1);
      expect(telemetryEvents[0]!.recordInputs).toBe(false);
      expect(telemetryEvents[0]!.recordOutputs).toBe(false);
      expect(telemetryEvents[0]!.messages).toEqual([]);
      expect(telemetryEvents[0]!.callEndContent).toEqual([]);

      expect(authored.started).toHaveLength(1);
      expect(JSON.stringify(authored.started[0]!.input?.messages)).toContain(
        "Secret question for Alice.",
      );
      expect(authored.settled).toHaveLength(1);
      expect(authored.settled[0]).toMatchObject({
        outcome: "completed",
        content: [{ type: "text", text: "Done." }],
      });
    });

    it("keeps Gateway transcripts and AI SDK telemetry off on private compaction while delivering compaction and turn content to the authored provider", async () => {
      const authored = createAuthoredRecorder(recordAllPolicy);
      const runtime = useOtelRuntime(undefined, [authored.provider]);
      const requests: CapturedRequest[] = [];
      const respondLanguage = (body: CapturedRequest["body"]) =>
        body.providerOptions?.openai?.compactionTrigger === true
          ? gatewayCompactionItem()
          : gatewayText("Compacted answer.");

      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("private"), { initialize: true }),
        runtime,
        gateway: createCapturingGateway(requests, { respondLanguage }),
        providerOptions: {
          gateway: { transcripts: true },
          openai: { store: false },
        },
        thresholdPercent: 0.02,
      });

      expect(requests.length).toBeGreaterThanOrEqual(2);
      expect(requests[0]!.body.providerOptions?.openai?.compactionTrigger).toBe(true);
      for (const req of requests) {
        expect(req.body.providerOptions?.gateway?.transcripts).toBe(false);
      }
      expect(telemetryEvents.length).toBeGreaterThanOrEqual(2);
      for (const event of telemetryEvents) {
        expect(event.recordInputs).toBe(false);
        expect(event.recordOutputs).toBe(false);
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
          id: "sess-auto-authored",
          messages: async () => [{ role: "user", content: "Quick private question." }],
          turn: { id: "turn-1", memo: async (_k: unknown, fn: () => unknown) => fn() },
        } as never);

        const decideRequests: CapturedRequest[] = [];
        const decideGateway = createCapturingGateway(decideRequests);
        await contextStorage.run(ctx, () =>
          decide({
            model: decideGateway.decisionModel("typesafe-ai/jev"),
            state: decisionState,
            questions: decisionQuestions,
          }),
        );

        const autoModelRequests: CapturedRequest[] = [];
        const autoModelGateway = createCapturingGateway(autoModelRequests, {
          decisionAnswers: { route: { type: "choice", choice: "fast" } },
        });
        const selector = autoModel({
          model: autoModelGateway.decisionModel("typesafe-ai/jev"),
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

        const approvalRequests: CapturedRequest[] = [];
        const approvalGateway = createCapturingGateway(approvalRequests, {
          decisionAnswers: { permission: { type: "choice", choice: "clear" } },
        });
        const policy = autoApproval({
          model: approvalGateway.decisionModel("typesafe-ai/jev"),
        });
        const approvalDecision = await contextStorage.run(ctx, () =>
          policy({
            abortSignal: new AbortController().signal,
            session: {
              auth: { current: null, steeredBy: [] },
              id: "sess-auto-authored",
              messages: async () => [{ role: "user", content: "Run private lookup." }],
            },
            toolInput: { id: 1 },
            toolName: "lookup",
          } as never),
        );

        expect(approvalDecision).toBe("approved");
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
            usage: { inputTokens: 20, outputTokens: 2 },
          });
        }
        const allRequests = [...decideRequests, ...autoModelRequests, ...approvalRequests];
        expect(allRequests).toHaveLength(3);
        for (const req of allRequests) {
          expect(req.url).toContain("/decision-model");
          expect(req.body.providerOptions?.gateway?.transcripts).toBe(false);
        }
        expect(telemetryEvents).toHaveLength(3);
        for (const event of telemetryEvents) {
          expect(event.recordInputs).toBe(false);
          expect(event.recordOutputs).toBe(false);
          expect(event.state).toEqual({});
        }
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
      const subagentRequests: CapturedRequest[] = [];
      const subagentGateway = createCapturingGateway(subagentRequests);
      await runGatewayTurn({ ctx: childCtx, runtime: subagentRuntime, gateway: subagentGateway });
      await contextStorage.run(childCtx, () =>
        decide({
          model: subagentGateway.decisionModel("typesafe-ai/jev"),
          state: decisionState,
          questions: decisionQuestions,
        }),
      );

      expect(subagentRequests).toHaveLength(2);
      for (const req of subagentRequests) {
        expect(req.body.providerOptions?.gateway?.transcripts).toBe(false);
      }
      expect(telemetryEvents).toHaveLength(2);
      for (const event of telemetryEvents) {
        expect(event.recordInputs).toBe(false);
        expect(event.recordOutputs).toBe(false);
      }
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
      const encodedFalse = writeForwardedAudienceBaggage(undefined, {
        originAudience: "public",
        ceiling: { recordInputs: false, recordOutputs: false },
      });
      const parsedFalse = readForwardedAudienceBaggage(encodedFalse ?? null);
      if (parsedFalse === "absent" || parsedFalse === "malformed") {
        throw new Error("Expected parsed false/false forwarded trace assertion");
      }
      const clampedCtx = createSessionContext(conversationOf("public"), {
        parentTraceContext: {
          traceId: "c".repeat(32),
          spanId: "d".repeat(16),
          traceFlags: 1,
          isRemote: true,
          forwardedTracePolicy: parsedFalse,
        } as SessionTraceSeed,
        initialize: true,
      });
      const clampedRequests: CapturedRequest[] = [];
      const clampedGateway = createCapturingGateway(clampedRequests);
      await runGatewayTurn({ ctx: clampedCtx, runtime: clampedRuntime, gateway: clampedGateway });
      await contextStorage.run(clampedCtx, () =>
        decide({
          model: clampedGateway.decisionModel("typesafe-ai/jev"),
          state: decisionState,
          questions: decisionQuestions,
        }),
      );

      expect(clampedRequests).toHaveLength(2);
      for (const req of clampedRequests) {
        expect(req.body.providerOptions?.gateway?.transcripts).toBe(false);
      }
      expect(telemetryEvents).toHaveLength(2);
      for (const event of telemetryEvents) {
        expect(event.recordInputs).toBe(false);
        expect(event.recordOutputs).toBe(false);
      }
      expect(clampedAuthored.decisions).toMatchObject([
        { type: "decision.started", input: undefined },
        { type: "decision.settled", outcome: "completed", output: undefined },
      ]);
      expect(clampedAuthored.started).toHaveLength(1);
      expect(clampedAuthored.started[0]!.input).toBeUndefined();
      expect(clampedAuthored.settled).toHaveLength(1);
      expect(clampedAuthored.settled[0]).toMatchObject({
        outcome: "completed",
        content: undefined,
      });

      telemetryEvents = [];
      const permissiveAuthored = createAuthoredRecorder(recordAllPolicy);
      const permissiveRuntime = useOtelRuntime(undefined, [permissiveAuthored.provider]);
      const encodedTrue = writeForwardedAudienceBaggage(undefined, {
        originAudience: "public",
        ceiling: { recordInputs: true, recordOutputs: true },
      });
      const parsedTrue = readForwardedAudienceBaggage(encodedTrue ?? null);
      if (parsedTrue === "absent" || parsedTrue === "malformed") {
        throw new Error("Expected parsed true/true forwarded trace assertion");
      }
      const permissiveCtx = createSessionContext(conversationOf("private"), {
        parentTraceContext: {
          traceId: "e".repeat(32),
          spanId: "f".repeat(16),
          traceFlags: 1,
          isRemote: true,
          forwardedTracePolicy: parsedTrue,
        } as SessionTraceSeed,
        initialize: true,
      });
      const permissiveRequests: CapturedRequest[] = [];
      const permissiveGateway = createCapturingGateway(permissiveRequests);
      await runGatewayTurn({
        ctx: permissiveCtx,
        runtime: permissiveRuntime,
        gateway: permissiveGateway,
      });
      await contextStorage.run(permissiveCtx, () =>
        decide({
          model: permissiveGateway.decisionModel("typesafe-ai/jev"),
          state: decisionState,
          questions: decisionQuestions,
        }),
      );

      expect(permissiveRequests).toHaveLength(2);
      for (const req of permissiveRequests) {
        expect(req.body.providerOptions?.gateway?.transcripts).toBe(false);
      }
      expect(telemetryEvents).toHaveLength(2);
      for (const event of telemetryEvents) {
        expect(event.recordInputs).toBe(false);
        expect(event.recordOutputs).toBe(false);
      }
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
      const partialRuntime = useOtelRuntime(undefined, [partialAuthored.provider]);
      const partialRequests: CapturedRequest[] = [];

      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("private"), { initialize: true }),
        runtime: partialRuntime,
        gateway: createCapturingGateway(partialRequests),
      });

      expect(partialRequests).toHaveLength(1);
      expect(partialRequests[0]!.body.providerOptions?.gateway?.transcripts).toBe(false);
      expect(telemetryEvents).toHaveLength(1);
      expect(telemetryEvents[0]!.recordInputs).toBe(false);
      expect(telemetryEvents[0]!.recordOutputs).toBe(false);
      expect(JSON.stringify(partialAuthored.started[0]!.input?.messages)).toContain(
        "Secret question for Alice.",
      );
      expect(partialAuthored.settled[0]).toMatchObject({
        outcome: "completed",
        content: undefined,
      });

      telemetryEvents = [];
      const allowAuthored = createAuthoredRecorder(recordAllPolicy);
      const allowRuntime = useOtelRuntime(recordAllPolicy, [allowAuthored.provider]);
      const allowRequests: CapturedRequest[] = [];

      await runGatewayTurn({
        ctx: createSessionContext(conversationOf("private"), { initialize: true }),
        runtime: allowRuntime,
        gateway: createCapturingGateway(allowRequests),
      });

      expect(allowRequests).toHaveLength(1);
      expect(allowRequests[0]!.body.providerOptions?.gateway).not.toHaveProperty("transcripts");
      expect(telemetryEvents).toHaveLength(1);
      expect(telemetryEvents[0]!.recordInputs).toBe(true);
      expect(telemetryEvents[0]!.recordOutputs).toBe(true);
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
