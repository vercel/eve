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
import { forgetSessionLive } from "./cached-slot.js";
import { parentModelLayer } from "#compiler/stack/compiled-stack.js";
import { chooseModel, currentModel } from "./harness/stack.js";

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
          layers: [
            parentModelLayer,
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
    forgetSessionLive("child-session");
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

    const choice = await chooseModel({ layers: [parentModelLayer], naked: false }, ctx, {
      container: ctx,
      mode: "evaluate",
      where: {},
    });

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

    const choice = await chooseModel({ layers: [parentModelLayer], naked: false }, ctx, {
      container: ctx,
      mode: "evaluate",
      where: {},
    });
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
      chooseModel({ layers: [parentModelLayer], naked: false }, removedCtx, {
        container: removedCtx,
        mode: "evaluate",
        where: {},
      }),
    ).rejects.toThrow('is no longer a resolver function in "tools/agent.ts"');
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
        layers: [
          parentModelLayer,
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
