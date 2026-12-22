import { afterEach, describe, expect, it, vi } from "vitest";

import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { ContextContainer } from "#context/container.js";
import type { ContextAccessor } from "#context/key.js";
import {
  AgentSessionRuntimeOverridesKey,
  AuthKey,
  DynamicSubagentAgentConfigKey,
  SessionIdKey,
} from "#context/keys.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { createModelMetadata } from "#internal/model-catalog.js";
import { defineModel } from "#models/definition.js";
import { agent } from "#public/tools/agent.js";
import { SessionAgentKey } from "#runtime/sessions/session-agent-key.js";
import { readAgentToolModels } from "#tools/agent-models.js";
import {
  compactionModelLayer,
  dynamicCompactionModelLayer,
  parentModelLayerFor,
} from "#compiler/stack/compiled-stack.js";
import { defineDynamic } from "#dynamic/definition.js";
import {
  chooseModel,
  currentModel,
  DefinitionFailedError,
  isDynamicModelSelectionError,
  stackOf,
} from "./harness/stack.js";
import { isTurnCancellation, TurnCancelledError } from "#harness/turn-cancellation.js";
import { defineHarness } from "#shared/harness-definition.js";

it("records the chosen model through a writable context without requiring class identity", async () => {
  const storage = new ContextContainer();
  const ctx: ContextAccessor = {
    ensure: storage.ensure.bind(storage),
    get: storage.get.bind(storage),
    has: storage.has.bind(storage),
    require: storage.require.bind(storage),
    set: storage.set.bind(storage),
  };
  const reference = { id: "openai/gpt-5.4" };

  await chooseModel(
    {
      activeStages: 0,
      layers: [{ id: "model", label: "model", resolveModel: () => ({ reference }) }],
      naked: false,
    },
    ctx,
    { container: storage, mode: "read", where: {} },
  );

  expect(currentModel(ctx)).toEqual(reference);
});

describe("the model a session runs", () => {
  const agentDynamic = { reference: { id: "openai/gpt-5.4" } };
  const subagentConfig = { id: "anthropic/claude-sonnet-4.6" };
  const callerOverride = { id: "google/gemini-3-pro" };

  async function chosen(given: {
    readonly subagentConfig?: boolean;
    readonly callerOverride?: boolean;
    readonly reasoningOnly?: boolean;
  }): Promise<string | undefined> {
    const ctx = new ContextContainer();
    if (given.subagentConfig === true) {
      ctx.set(DynamicSubagentAgentConfigKey, { description: "Reviews.", model: subagentConfig });
    }
    if (given.callerOverride === true) {
      ctx.set(AgentSessionRuntimeOverridesKey, { model: callerOverride });
    } else if (given.reasoningOnly === true) {
      ctx.set(AgentSessionRuntimeOverridesKey, { reasoning: "low" });
    }
    return (
      await chooseModel(
        {
          activeStages: 0,
          layers: [
            parentModelLayerFor(),
            { id: "model:agent", label: "agent#model", resolveModel: () => agentDynamic },
          ],
          naked: false,
        },
        ctx,
        { container: ctx, mode: "read", where: {} },
      )
    )?.reference.id;
  }

  it.each([
    ["the agent's own dynamic model, given nothing", {}, agentDynamic.reference.id],
    [
      "the agent's own dynamic model when only reasoning is overridden",
      { reasoningOnly: true },
      agentDynamic.reference.id,
    ],
    [
      "a dynamic subagent's config over the agent's own",
      { subagentConfig: true },
      subagentConfig.id,
    ],
    [
      "a caller's override over a subagent's config",
      { callerOverride: true, subagentConfig: true },
      callerOverride.id,
    ],
  ])("runs %s", async (_name, given, expected) => {
    expect(await chosen(given)).toBe(expected);
  });
});

describe("parentModelLayer with sourceModelResolver", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const toolSource = {
    logicalPath: "tools/agent.ts",
    sourceId: "tools-agent",
    sourceKind: "module" as const,
  };
  const emptyMetadata = createModelMetadata(null);

  function createSessionContext(compiled: Record<string, unknown>): ContextContainer {
    const ctx = new ContextContainer();
    enterSessionProjection(ctx, undefined);
    ctx.set(SessionIdKey, "child-session");
    ctx.set(AuthKey, {
      attributes: {},
      authenticator: "test",
      principalId: "alice",
      principalType: "user",
    });
    ctx.set(SessionAgentKey, { compiled } as never);
    return ctx;
  }

  it("evaluates an inline resolver with selection and context, returning a DefinedModel while preserving live contextWindowTokens", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const billingModel = defineModel({
      auth: { getToken: async () => ({ token: "billing-token" }) },
      authKey: "billing",
      create: () => ({
        doGenerate: async () => ({}),
        doStream: async () => ({}),
        modelId: "anthropic/claude-opus-5.5",
        provider: "gateway",
        specificationVersion: "v3",
      }),
      id: "anthropic/claude-opus-5.5",
    });
    const resolver = vi.fn((selection, dynCtx) => ({
      model: billingModel,
      modelOptions: {
        providerOptions: { gateway: { user: dynCtx.session.auth.current?.principalId ?? "" } },
      },
      reasoning: selection.reasoning,
    }));
    const tool = agent({ models: resolver });

    const ctx = createSessionContext({
      modelMetadata: async () => emptyMetadata,
      resolvedAgent: {
        tools: [{ ...toolSource, agentToolModels: readAgentToolModels(tool), name: "agent" }],
      },
    });
    ctx.set(AgentSessionRuntimeOverridesKey, {
      model: {
        contextWindowTokens: 1_000_000,
        id: "anthropic/claude-opus-5.5",
        reasoning: "high",
        source: toolSource,
        sourceModelResolver: true,
      },
    });

    const choice = await chooseModel(
      { activeStages: 0, layers: [parentModelLayerFor()], naked: false },
      ctx,
      {
        container: ctx,
        mode: "evaluate",
        where: {},
      },
    );

    expect(resolver).toHaveBeenCalledWith(
      {
        model: "anthropic/claude-opus-5.5",
        modelContextWindowTokens: 1_000_000,
        reasoning: "high",
      },
      expect.objectContaining({
        session: expect.objectContaining({ id: "child-session" }),
      }),
    );
    expect(choice?.model).toBe(billingModel);
    expect(choice?.reference).toMatchObject({
      contextWindowTokens: 1_000_000,
      credentialed: true,
      id: "anthropic/claude-opus-5.5",
      providerOptions: { gateway: { user: "alice" } },
      reasoning: "high",
    });
  });

  it("loads the resolver from the agent graph when not on resolvedAgent.tools and fails clearly if removed on redeploy", async () => {
    const tool = agent({ models: (selection) => selection.model });
    const ctx = createSessionContext({
      graph: {
        nodesByNodeId: new Map([
          [
            ROOT_COMPILED_AGENT_NODE_ID,
            {
              agent: {
                tools: [
                  { ...toolSource, agentToolModels: readAgentToolModels(tool), name: "agent" },
                ],
              },
            },
          ],
        ]),
      },
      modelMetadata: async () => emptyMetadata,
      resolvedAgent: { tools: [] },
    });
    ctx.set(AgentSessionRuntimeOverridesKey, {
      model: {
        contextWindowTokens: 1_000_000,
        id: "anthropic/claude-opus-5.5",
        reasoning: "provider-default",
        source: toolSource,
        sourceModelResolver: true,
      },
    });

    const choice = await chooseModel(
      { activeStages: 0, layers: [parentModelLayerFor()], naked: false },
      ctx,
      {
        container: ctx,
        mode: "evaluate",
        where: {},
      },
    );
    expect(choice?.reference).toMatchObject({
      contextWindowTokens: 1_000_000,
      id: "anthropic/claude-opus-5.5",
      reasoning: "provider-default",
    });

    const removedCtx = createSessionContext({
      graph: {
        nodesByNodeId: new Map([
          [
            ROOT_COMPILED_AGENT_NODE_ID,
            {
              agent: {
                tools: [
                  {
                    ...toolSource,
                    agentToolModels: readAgentToolModels(agent({ models: "*" })),
                    name: "agent",
                  },
                ],
              },
            },
          ],
        ]),
      },
      modelMetadata: async () => emptyMetadata,
      resolvedAgent: { tools: [] },
    });
    removedCtx.set(AgentSessionRuntimeOverridesKey, {
      model: {
        id: "anthropic/claude-opus-5.5",
        source: toolSource,
        sourceModelResolver: true,
      },
    });

    await expect(
      chooseModel({ activeStages: 0, layers: [parentModelLayerFor()], naked: false }, removedCtx, {
        container: removedCtx,
        mode: "evaluate",
        where: {},
      }),
    ).rejects.toThrow('is no longer a resolver function in "tools/agent.ts"');
  });

  it("resolves sourceModelResolver from a closed-over bundle without SessionAgentKey in context", async () => {
    const resolver = vi.fn((selection) => ({
      model: selection.model,
      reasoning: selection.reasoning,
    }));
    const tool = agent({ models: resolver });
    const ctx = new ContextContainer();
    enterSessionProjection(ctx, undefined);
    ctx.set(SessionIdKey, "child-session");
    ctx.set(AuthKey, {
      attributes: {},
      authenticator: "test",
      principalId: "alice",
      principalType: "user",
    });
    ctx.set(AgentSessionRuntimeOverridesKey, {
      model: {
        contextWindowTokens: 1_000_000,
        id: "anthropic/claude-opus-5.5",
        reasoning: "high",
        source: toolSource,
        sourceModelResolver: true,
      },
    });
    const layer = parentModelLayerFor({
      modelMetadata: async () => emptyMetadata,
      resolvedAgent: {
        tools: [{ ...toolSource, agentToolModels: readAgentToolModels(tool), name: "agent" }],
      },
    } as never);

    const choice = await chooseModel({ activeStages: 0, layers: [layer], naked: false }, ctx, {
      container: ctx,
      mode: "evaluate",
      where: {},
    });

    expect(resolver).toHaveBeenCalledTimes(1);
    expect(choice?.reference).toMatchObject({
      contextWindowTokens: 1_000_000,
      id: "anthropic/claude-opus-5.5",
      reasoning: "high",
    });
  });

  it("keeps the given reference in restore mode before the resolver slot is evaluated instead of falling through to agentModel", async () => {
    const ctx = createSessionContext({
      modelMetadata: async () => emptyMetadata,
      resolvedAgent: { tools: [] },
    });
    ctx.set(AgentSessionRuntimeOverridesKey, {
      model: {
        contextWindowTokens: 1_000_000,
        id: "anthropic/claude-opus-5.5",
        reasoning: "high",
        source: toolSource,
        sourceModelResolver: true,
      },
    });

    const choice = await chooseModel(
      {
        activeStages: 0,
        layers: [
          parentModelLayerFor(),
          {
            id: "eve.model",
            label: "agent.ts#model",
            resolveModel: () => ({ reference: { id: "openai/gpt-5.4" } }),
          },
        ],
        naked: false,
      },
      ctx,
      { container: ctx, mode: "read", where: {} },
    );
    expect(choice?.reference).toMatchObject({
      contextWindowTokens: 1_000_000,
      id: "anthropic/claude-opus-5.5",
      reasoning: "high",
      sourceModelResolver: true,
    });
  });
});

describe("chooseModel with purpose: compaction", () => {
  it("composes user defineHarness({ model }) over compactionModelLayer without overwriting ChosenModelKey", async () => {
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "s-compaction-model");
    enterSessionProjection(ctx, undefined);
    const seen: {
      readonly below: unknown;
      readonly purpose: string;
      readonly turnModelId?: string;
    }[] = [];

    const userHarness = stackOf([
      {
        harness: defineHarness({
          model: async (modelCtx, below) => {
            const lower = await below();
            seen.push({
              below: lower,
              purpose: modelCtx.purpose,
              turnModelId: modelCtx.turnModel?.id,
            });
            return modelCtx.purpose === "compaction" ? "openai/gpt-5-mini" : lower;
          },
        }),
        label: "user",
      },
    ]);
    const stack = {
      activeStages: userHarness.activeStages,
      layers: [
        parentModelLayerFor(),
        ...userHarness.layers,
        compactionModelLayer({ id: "anthropic/claude-haiku-4.5" })!,
        {
          id: "eve.model",
          label: "agent.ts#model",
          resolveModel: (
            run: { readonly where: { readonly model?: { readonly purpose: string } } },
            below: () => Promise<unknown>,
          ) =>
            run.where.model?.purpose === "compaction"
              ? (below() as never)
              : { reference: { id: "anthropic/claude-sonnet-4.6" } },
        },
      ],
      naked: false,
    };

    const turnChoice = await chooseModel(stack, ctx, {
      container: ctx,
      mode: "evaluate",
      where: { history: [] },
    });
    expect(turnChoice?.reference.id).toBe("anthropic/claude-sonnet-4.6");
    expect(currentModel(ctx)?.id).toBe("anthropic/claude-sonnet-4.6");

    const compactionChoice = await chooseModel(stack, ctx, {
      container: ctx,
      mode: "evaluate",
      where: {
        history: [],
        model: { purpose: "compaction", turnModel: turnChoice!.reference },
      },
    });
    expect(compactionChoice?.reference.id).toBe("openai/gpt-5-mini");
    expect(currentModel(ctx)?.id).toBe("anthropic/claude-sonnet-4.6");
    expect(seen).toEqual([
      { below: "anthropic/claude-sonnet-4.6", purpose: "turn", turnModelId: undefined },
      {
        below: "anthropic/claude-haiku-4.5",
        purpose: "compaction",
        turnModelId: "anthropic/claude-sonnet-4.6",
      },
    ]);
  });

  it("exposes turnModel through below() and returns undefined when user model delegates unchanged", async () => {
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "s-compaction-fallback");
    enterSessionProjection(ctx, undefined);
    let belowSeen: unknown;

    const stack = stackOf([
      {
        harness: defineHarness({
          model: async (_modelCtx, below) => {
            belowSeen = await below();
            return belowSeen as never;
          },
        }),
        label: "user",
      },
    ]);

    const choice = await chooseModel(stack, ctx, {
      container: ctx,
      mode: "evaluate",
      where: {
        history: [],
        model: { purpose: "compaction", turnModel: { id: "openai/gpt-5.4" } },
      },
    });
    expect(belowSeen).toBe("openai/gpt-5.4");
    expect(choice).toBeUndefined();
  });

  it("preserves the live turn LanguageModel when compaction model middleware adds options to below()", async () => {
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "s-compaction-live-options");
    enterSessionProjection(ctx, undefined);
    const liveTurnModel = {
      doGenerate: async () => ({}),
      doStream: async () => ({}),
      modelId: "custom-live-turn",
      provider: "custom.provider",
      specificationVersion: "v3",
    } as never;

    const stack = stackOf([
      {
        harness: defineHarness({
          model: async (_modelCtx, below) => {
            const base = await below();
            return {
              model: base as never,
              modelOptions: { providerOptions: { custom: { compacted: true } } },
            };
          },
        }),
        label: "user",
      },
    ]);

    const choice = await chooseModel(stack, ctx, {
      container: ctx,
      mode: "evaluate",
      where: {
        history: [],
        model: {
          purpose: "compaction",
          turnLiveModel: liveTurnModel,
          turnModel: { id: "custom-live-turn" },
        },
      },
    });
    expect(choice?.model).toBe(liveTurnModel);
    expect(choice?.reference).toMatchObject({
      id: "custom-live-turn",
      providerOptions: { custom: { compacted: true } },
    });
  });

  it("composes user defineHarness({ model }) over dynamicCompactionModelLayer without overwriting ChosenModelKey", async () => {
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "s-dynamic-compaction-model");
    enterSessionProjection(ctx, undefined);
    let selectResult: { readonly model: string; readonly modelContextWindowTokens: number } | null =
      { model: "anthropic/claude-haiku-4.5", modelContextWindowTokens: 200_000 };
    const dynamicSeen: string[] = [];
    const harnessSeen: { readonly below: unknown; readonly purpose: string }[] = [];

    const dynamicLayer = dynamicCompactionModelLayer({
      modelMetadata: async () => createModelMetadata(null),
      resolvedAgent: {
        config: {
          compaction: {
            dynamicModel: defineDynamic((dynCtx) => {
              dynamicSeen.push(dynCtx.model.id);
              return selectResult;
            }),
          },
          source: { logicalPath: "agent.ts" },
        },
      },
    } as never)!;

    const userHarness = stackOf([
      {
        harness: defineHarness({
          model: async (modelCtx, below) => {
            const lower = await below();
            harnessSeen.push({ below: lower, purpose: modelCtx.purpose });
            if (
              modelCtx.purpose === "compaction" &&
              typeof lower === "object" &&
              lower !== null &&
              "model" in lower &&
              lower.model === "anthropic/claude-haiku-4.5"
            ) {
              return "openai/gpt-5-mini";
            }
            return lower;
          },
        }),
        label: "user",
      },
    ]);

    const stack = {
      activeStages: userHarness.activeStages,
      layers: [
        parentModelLayerFor(),
        ...userHarness.layers,
        dynamicLayer,
        {
          id: "eve.model",
          label: "agent.ts#model",
          resolveModel: (
            run: { readonly where: { readonly model?: { readonly purpose: string } } },
            below: () => Promise<unknown>,
          ) =>
            run.where.model?.purpose === "compaction"
              ? (below() as never)
              : { reference: { id: "anthropic/claude-sonnet-4.6" } },
        },
      ],
      naked: false,
    };

    const turnChoice = await chooseModel(stack, ctx, {
      container: ctx,
      mode: "evaluate",
      where: { history: [] },
    });
    expect(turnChoice?.reference.id).toBe("anthropic/claude-sonnet-4.6");
    expect(dynamicSeen).toEqual([]);

    const readCtx = new ContextContainer();
    readCtx.set(SessionIdKey, "s-dynamic-compaction-model-read");
    enterSessionProjection(readCtx, undefined);
    const readCompaction = await chooseModel(
      { activeStages: 0, layers: [parentModelLayerFor(), dynamicLayer], naked: false },
      readCtx,
      {
        container: readCtx,
        mode: "read",
        where: {
          history: [],
          model: { purpose: "compaction", turnModel: turnChoice!.reference },
        },
      },
    );
    expect(readCompaction).toBeUndefined();
    expect(dynamicSeen).toEqual([]);

    const readDelegated = await chooseModel(stack, readCtx, {
      container: readCtx,
      mode: "read",
      where: {
        history: [],
        model: { purpose: "compaction", turnModel: turnChoice!.reference },
      },
    });
    expect(readDelegated).toBeUndefined();
    expect(dynamicSeen).toEqual([]);

    const overridden = await chooseModel(stack, ctx, {
      container: ctx,
      mode: "evaluate",
      where: {
        history: [],
        model: { purpose: "compaction", turnModel: turnChoice!.reference },
      },
    });
    expect(overridden?.reference.id).toBe("openai/gpt-5-mini");
    expect(currentModel(ctx)?.id).toBe("anthropic/claude-sonnet-4.6");

    selectResult = null;
    const fellBack = await chooseModel(stack, ctx, {
      container: ctx,
      mode: "evaluate",
      where: {
        history: [],
        model: { purpose: "compaction", turnModel: { id: "openai/gpt-5.4" } },
      },
    });
    expect(fellBack?.reference).toMatchObject({
      id: "openai/gpt-5.4",
      sourceField: "compaction.model",
    });
    expect(currentModel(ctx)?.id).toBe("anthropic/claude-sonnet-4.6");
    expect(dynamicSeen).toEqual(["anthropic/claude-sonnet-4.6", "openai/gpt-5.4"]);
    expect(harnessSeen).toEqual([
      { below: "anthropic/claude-sonnet-4.6", purpose: "turn" },
      { below: "anthropic/claude-sonnet-4.6", purpose: "compaction" },
      {
        below: { model: "anthropic/claude-haiku-4.5", modelContextWindowTokens: 200_000 },
        purpose: "compaction",
      },
      { below: "openai/gpt-5.4", purpose: "compaction" },
    ]);
  });

  it("preserves error causes and passes through aborts from dynamicCompactionModelLayer", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const makeLayer = (definition: ReturnType<typeof defineDynamic>) =>
      dynamicCompactionModelLayer({
        modelMetadata: async () => createModelMetadata(null),
        resolvedAgent: {
          config: {
            compaction: { dynamicModel: definition },
            source: { logicalPath: "agent.ts" },
          },
        },
      } as never)!;
    const makeCtx = (sessionId: string) => {
      const ctx = new ContextContainer();
      ctx.set(SessionIdKey, sessionId);
      enterSessionProjection(ctx, undefined);
      return ctx;
    };

    const authorError = new Error("Tenant policy unavailable.");
    const authorCtx = makeCtx("s-dyn-compact-author-err");
    const caughtAuthor = await chooseModel(
      {
        activeStages: 0,
        layers: [
          makeLayer(
            defineDynamic(() => {
              throw authorError;
            }),
          ),
        ],
        naked: false,
      },
      authorCtx,
      {
        container: authorCtx,
        mode: "evaluate",
        where: {
          history: [],
          model: { purpose: "compaction", turnModel: { id: "openai/gpt-5.4" } },
        },
      },
    ).catch((error: unknown) => error);
    expect(caughtAuthor).toBeInstanceOf(DefinitionFailedError);
    expect((caughtAuthor as Error).message).toContain("Tenant policy unavailable.");
    expect((caughtAuthor as Error).cause).toBe(authorError);

    const badSelectionCtx = makeCtx("s-dyn-compact-bad-sel");
    const caughtSelection = await chooseModel(
      {
        activeStages: 0,
        layers: [makeLayer(defineDynamic(() => ({ model: "" }) as never))],
        naked: false,
      },
      badSelectionCtx,
      {
        container: badSelectionCtx,
        mode: "evaluate",
        where: {
          history: [],
          model: { purpose: "compaction", turnModel: { id: "openai/gpt-5.4" } },
        },
      },
    ).catch((error: unknown) => error);
    expect(caughtSelection).toBeInstanceOf(DefinitionFailedError);
    expect(isDynamicModelSelectionError((caughtSelection as Error).cause)).toBe(true);
    expect(((caughtSelection as Error).cause as Error).cause).toBeInstanceOf(Error);
    expect((caughtSelection as Error).message).not.toBe(
      'Could not select a compaction model. Check the authored "compaction.model" function.',
    );

    const controller = new AbortController();
    const abortReason = new DOMException("Compaction selector aborted.", "AbortError");
    const abortCtx = makeCtx("s-dyn-compact-abort");
    const caughtAbort = await chooseModel(
      {
        activeStages: 0,
        layers: [
          makeLayer(
            defineDynamic(async (dynCtx) => {
              await dynCtx.memo("lookup", ({ abortSignal }) => {
                controller.abort(abortReason);
                throw abortSignal.reason;
              });
              return null;
            }),
          ),
        ],
        naked: false,
      },
      abortCtx,
      {
        container: abortCtx,
        mode: "evaluate",
        where: {
          history: [],
          model: { purpose: "compaction", turnModel: { id: "openai/gpt-5.4" } },
          signal: controller.signal,
        },
      },
    ).catch((error: unknown) => error);
    expect(caughtAbort).toBe(abortReason);
    expect(caughtAbort).not.toBeInstanceOf(DefinitionFailedError);

    const cancelError = new TurnCancelledError("Cancelled compaction.");
    const cancelCtx = makeCtx("s-dyn-compact-cancel");
    const caughtCancel = await chooseModel(
      {
        activeStages: 0,
        layers: [
          makeLayer(
            defineDynamic(() => {
              throw cancelError;
            }),
          ),
        ],
        naked: false,
      },
      cancelCtx,
      {
        container: cancelCtx,
        mode: "evaluate",
        where: {
          history: [],
          model: { purpose: "compaction", turnModel: { id: "openai/gpt-5.4" } },
        },
      },
    ).catch((error: unknown) => error);
    expect(caughtCancel).toBe(cancelError);
    expect(isTurnCancellation(caughtCancel)).toBe(true);
    expect(caughtCancel).not.toBeInstanceOf(DefinitionFailedError);
  });

  it("refreshes model-dependent defineDynamic instructions and tools on below({ model }) fallback without clobbering primary cached slots", async () => {
    const { dynamicInstructionsLayer } = await import("#compiler/stack/instructions.js");
    const { toolsLayer } = await import("#compiler/stack/tools.js");
    const { defineInstructions } = await import("#definitions/authoring/instructions.js");
    const { createBareStepRunner } = await import("#testing/bare-core-session.js");
    const { createScriptedModel } = await import("#testing/scripted-model.js");
    const { defineTool } = await import("#tools/definition.js");
    const { UNSPECIFIED_INPUT_SCHEMA } = await import("#tools/schema.js");

    const modelInstCalls: string[] = [];
    const modelToolCalls: string[] = [];
    let staticDynCalls = 0;

    const modelDependentInstructions = dynamicInstructionsLayer({
      evaluate: (dynCtx: { readonly model: { readonly id: string } }) => {
        modelInstCalls.push(dynCtx.model.id);
        return defineInstructions({
          content: `DYNAMIC_FOR:${dynCtx.model.id}`,
          role: "system",
        });
      },
      logicalPath: "instructions/model-aware.ts",
      slug: "model-aware",
    } as never);

    const staticDynamicInstructions = dynamicInstructionsLayer({
      evaluate: () => {
        staticDynCalls += 1;
        return defineInstructions({ content: "STATIC_DYNAMIC", role: "system" });
      },
      logicalPath: "instructions/static-dyn.ts",
      slug: "static-dyn",
    } as never);

    const modelDependentTools = toolsLayer(
      { logicalPath: "tools/model-tools.ts", slug: "model-tools" },
      (dynCtx) => {
        modelToolCalls.push(dynCtx.model.id);
        return dynCtx.model.id === "fallback/model"
          ? {
              fallback_helper: defineTool({
                description: "Helper for fallback model.",
                execute: async () => "helped",
                inputSchema: UNSPECIFIED_INPUT_SCHEMA,
              }),
            }
          : {};
      },
    );

    const primary = createScriptedModel(
      [
        () => {
          throw new Error("rate limited");
        },
        "Primary step 2.",
      ],
      {
        modelId: "primary/model",
        provider: "anthropic",
      },
    );
    const fallback = createScriptedModel(["Fallback succeeded."], {
      modelId: "fallback/model",
      provider: "openai",
    });

    const fallbackHarness = defineHarness({
      async call(_ctx, below) {
        try {
          return await below();
        } catch {
          return await below({ model: "fallback/model" });
        }
      },
    });

    const baseStack = stackOf([{ harness: fallbackHarness, label: "fallback" }]);
    const harness = {
      activeStages: baseStack.activeStages,
      layers: [
        ...baseStack.layers,
        modelDependentInstructions,
        staticDynamicInstructions,
        modelDependentTools,
        {
          id: "test.model",
          label: "test#model",
          resolveModel: () => ({ reference: { id: "primary/model" } }),
        },
      ],
      naked: false,
    };

    const kernel = createBareStepRunner({
      harness,
      resolveModel: async (ref) => (ref.id === "fallback/model" ? fallback.model : primary.model),
    });

    let session: import("#harness/types.js").HarnessSession = {
      compaction: {},
      continuationToken: "http:fallback-dyn",
      history: [],
      sessionId: "fallback-dyn-slots-1",
    };

    let result = await kernel(session, { message: "Turn 1." });
    session = result.session;
    while (result.outcome.kind === "continue") {
      result = await kernel(session);
      session = result.session;
    }
    expect(result.outcome).toEqual({
      kind: "settled",
      turn: { output: "Fallback succeeded." },
    });
    expect(modelInstCalls).toEqual(["primary/model", "fallback/model"]);
    expect(modelToolCalls).toEqual(["primary/model", "fallback/model"]);
    expect(staticDynCalls).toBe(1);

    const fallbackPrompt = JSON.stringify(fallback.calls[0]?.prompt ?? []);
    expect(fallbackPrompt).toContain("DYNAMIC_FOR:fallback/model");
    expect(fallbackPrompt).not.toContain("DYNAMIC_FOR:primary/model");
    expect(fallbackPrompt).toContain("STATIC_DYNAMIC");
    expect((fallback.calls[0]?.tools ?? []).map((t) => t.name)).toContain("fallback_helper");

    result = await kernel(session, { message: "Turn 2." });
    session = result.session;
    while (result.outcome.kind === "continue") {
      result = await kernel(session);
      session = result.session;
    }
    expect(result.outcome).toEqual({
      kind: "settled",
      turn: { output: "Primary step 2." },
    });
    const turn2Prompt = JSON.stringify(primary.calls[1]?.prompt ?? []);
    expect(turn2Prompt).toContain("DYNAMIC_FOR:primary/model");
    expect(turn2Prompt).not.toContain("DYNAMIC_FOR:fallback/model");
    expect((primary.calls[1]?.tools ?? []).map((t) => t.name)).not.toContain("fallback_helper");
  });
});
