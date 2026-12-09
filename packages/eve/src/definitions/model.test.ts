import { afterEach, describe, expect, it, vi } from "vitest";

import { ROOT_COMPILED_AGENT_NODE_ID } from "#compiler/manifest.js";
import { ContextContainer } from "#context/container.js";
import type { ContextAccessor } from "#context/key.js";
import { AgentSessionRuntimeOverridesKey, DynamicSubagentAgentConfigKey } from "#context/keys.js";
import { createModelMetadata } from "#internal/model-catalog.js";
import { defineModel } from "#models/definition.js";
import { agent } from "#public/tools/agent.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import { readAgentToolModels } from "#tools/agent-models.js";
import { chooseModel, currentModel, parentModel } from "./model.js";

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

  await chooseModel([{ model: { reference } }], ctx);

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
    const parent = parentModel.contribute({
      container: ctx,
      history: undefined,
      keep: async () => undefined,
      signal: new AbortController().signal,
    });
    return (await chooseModel([{ model: () => agentDynamic }, parent], ctx))?.reference.id;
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

describe("parentModel with sourceModelResolver", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const toolSource = {
    logicalPath: "tools/agent.ts",
    sourceId: "tools-agent",
    sourceKind: "module" as const,
  };
  const emptyMetadata = createModelMetadata(null);

  function evaluateParentModel(ctx: ContextContainer) {
    const choosesModel = vi.fn();
    const internalCtx = {
      abortSignal: new AbortController().signal,
      channel: { kind: "channel:http", metadata: {} },
      ctx,
      getSandbox: () => {
        throw new Error("getSandbox unavailable");
      },
      history: undefined,
      memo: async (
        _key: unknown,
        fn: (occ: { idempotencyKey: string; abortSignal: AbortSignal }) => unknown,
      ) => await fn({ abortSignal: new AbortController().signal, idempotencyKey: "k" }),
      messages: async () => [],
      model: { id: "" },
      now: new Date("2026-12-08T00:00:00.000Z"),
      session: {
        auth: {
          current: {
            attributes: {},
            authenticator: "test",
            principalId: "alice",
            principalType: "user",
          },
          initiator: null,
        },
        id: "child-session",
      },
      turn: null,
      view: {},
    } as never;

    const contribution = parentModel.contribute({
      container: ctx,
      history: undefined,
      keep: async (evaluate, options) => {
        choosesModel(options?.choosesModel);
        const kept = await evaluate(internalCtx, undefined);
        return kept ?? undefined;
      },
      signal: new AbortController().signal,
    });
    return { choosesModel, contribution };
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

    const ctx = new ContextContainer();
    ctx.set(AgentSessionRuntimeOverridesKey, {
      model: {
        contextWindowTokens: 1_000_000,
        id: "anthropic/claude-opus-5.5",
        reasoning: "high",
        source: toolSource,
        sourceModelResolver: true,
      },
    });
    ctx.set(SessionAgentKey, {
      compiled: {
        modelMetadata: async () => emptyMetadata,
        resolvedAgent: {
          tools: [{ ...toolSource, agentToolModels: readAgentToolModels(tool), name: "agent" }],
        },
      },
    } as never);

    const { choosesModel, contribution } = evaluateParentModel(ctx);
    const choice = await chooseModel([contribution], ctx);

    expect(choosesModel).toHaveBeenCalledWith(true);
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

  it("loads the resolver from moduleMap when not hydrated inline and fails clearly if removed on redeploy", async () => {
    const tool = agent({ models: (selection) => selection.model });
    const ctx = new ContextContainer();
    ctx.set(AgentSessionRuntimeOverridesKey, {
      model: {
        contextWindowTokens: 1_000_000,
        id: "anthropic/claude-opus-5.5",
        reasoning: "provider-default",
        source: toolSource,
        sourceModelResolver: true,
      },
    });
    ctx.set(SessionAgentKey, {
      compiled: {
        modelMetadata: async () => emptyMetadata,
        moduleMap: {
          nodes: {
            [ROOT_COMPILED_AGENT_NODE_ID]: {
              modules: { "tools-agent": { default: tool } },
            },
          },
        },
        resolvedAgent: { tools: [] },
      },
    } as never);

    const { contribution } = evaluateParentModel(ctx);
    const choice = await chooseModel([contribution], ctx);
    expect(choice?.reference).toMatchObject({
      contextWindowTokens: 1_000_000,
      id: "anthropic/claude-opus-5.5",
      reasoning: "provider-default",
    });

    const removedCtx = new ContextContainer();
    removedCtx.set(AgentSessionRuntimeOverridesKey, {
      model: {
        id: "anthropic/claude-opus-5.5",
        source: toolSource,
        sourceModelResolver: true,
      },
    });
    removedCtx.set(SessionAgentKey, {
      compiled: {
        modelMetadata: async () => emptyMetadata,
        moduleMap: {
          nodes: {
            [ROOT_COMPILED_AGENT_NODE_ID]: {
              modules: { "tools-agent": { default: agent({ models: "*" }) } },
            },
          },
        },
        resolvedAgent: { tools: [] },
      },
    } as never);

    const { contribution: removedContribution } = evaluateParentModel(removedCtx);
    await expect(chooseModel([removedContribution], removedCtx)).rejects.toThrow(
      'is no longer a resolver function in "tools/agent.ts"',
    );
  });

  it("keeps the given reference in restore mode before the resolver slot is evaluated instead of falling through to agentModel", async () => {
    const ctx = new ContextContainer();
    ctx.set(AgentSessionRuntimeOverridesKey, {
      model: {
        contextWindowTokens: 1_000_000,
        id: "anthropic/claude-opus-5.5",
        reasoning: "high",
        source: toolSource,
        sourceModelResolver: true,
      },
    });
    const contribution = parentModel.contribute({
      container: ctx,
      history: undefined,
      keep: async () => undefined,
      signal: new AbortController().signal,
    });

    const choice = await chooseModel(
      [{ model: () => ({ reference: { id: "openai/gpt-5.4" } }) }, contribution],
      ctx,
    );
    expect(choice?.reference).toMatchObject({
      contextWindowTokens: 1_000_000,
      id: "anthropic/claude-opus-5.5",
      reasoning: "high",
      sourceModelResolver: true,
    });
  });
});
