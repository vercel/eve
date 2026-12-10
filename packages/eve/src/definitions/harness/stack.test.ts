import { jsonSchema } from "ai";
import { describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { ConnectionRegistryKey } from "#context/keys.js";
import { buildAgentStack } from "#compiler/stack/compiled-stack.js";
import { agentContentsOf, fromCompiledBundle } from "#compiler/stack/compiled-agent.js";
import { createSessionAgent } from "#definitions/session-agent.js";
import { defaultEveHarness } from "#execution/core/default-harness.js";
import { createCoreAgent } from "#embed/core-agent.js";
import {
  fromPublicTools,
  mergeProvidedTools,
  partsOf,
  sectionsOf,
  toPublicTools,
} from "#definitions/harness/context.js";
import {
  evaluateStepValues,
  harnessStepDraft,
  hasStage,
  runCallStage,
  runStage,
  section,
  stackOf,
  stepModel,
  type ToolTable,
} from "#definitions/harness/stack.js";
import {
  catalogBundle,
  connectionRegistry,
  connectionTool,
  fakeConnection,
  inlineTool,
  nativeCatalog,
  toolMap,
} from "#testing/catalog-fixtures.js";
import { CALL_TOOL_NAME, SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { withPublished } from "#testing/session-machine.js";
import { defineHarness, HARNESS_STAGE } from "#shared/harness-definition.js";
import { defineTool } from "#tools/definition.js";

describe("defineHarness and stack composition", () => {
  it("flattens nested harnesses and rejects unknown stages or misplaced extends: false", () => {
    const inner = defineHarness({ instructions: "Inner." });
    const outer = defineHarness([{ instructions: "Outer." }, inner]);
    expect(outer.layers).toHaveLength(2);
    expect(outer.activeStages).toBe(HARNESS_STAGE.instructions);

    expect(() => defineHarness({ bogus: true } as never)).toThrow('no "bogus" stage');
    expect(() =>
      defineHarness([{ extends: false, instructions: "Naked." }, { instructions: "Under." }]),
    ).toThrow("must be the last layer");
  });

  it("accepts only the valid stages, extends: false, and stage values of the right type", () => {
    const valid = defineHarness({
      call: async (_ctx, below) => await below(),
      extends: false,
      instructions: "Hi.",
      provideTools: {
        ping: defineTool({
          description: "Ping.",
          execute: async () => "pong",
          inputSchema: {},
        }),
      },
      tools: async (_ctx, below) => await below(),
    });
    expect(valid.layers).toHaveLength(1);
    expect(valid.activeStages).toBe(
      HARNESS_STAGE.call |
        HARNESS_STAGE.instructions |
        HARNESS_STAGE.provideTools |
        HARNESS_STAGE.tools,
    );

    for (const removed of ["intake", "name", "disable"]) {
      expect(() => defineHarness({ [removed]: async () => ({}) } as never)).toThrow(
        `no "${removed}" stage`,
      );
    }
    expect(() => defineHarness({ extends: true } as never)).toThrow(
      'Harness layer "extends" only accepts false',
    );
    expect(() => defineHarness({ next: "settle" } as never)).toThrow(
      'Harness layer "next" must be of type function; got string.',
    );
    expect(() => defineHarness({ tools: {} } as never)).toThrow(
      'Harness layer "tools" must be of type function; got object.',
    );
    expect(() => defineHarness({ provideTools: { bad: { description: "x" } } } as never)).toThrow(
      'Harness layer "provideTools.bad" must be a defineTool() definition.',
    );
    expect(() => defineHarness({ instructions: 3 } as never)).toThrow(
      'Harness layer "instructions" must be of type function or string; got number.',
    );
    expect(() => defineHarness({ on: null } as never)).toThrow(
      'Harness layer "on" must be of type object; got null.',
    );
  });

  it("runs stages outermost first, memoizes below(), and fast-paths untouched stages via activeStages", async () => {
    const makeCtx = vi.fn(() => ({ tag: "ctx" }));
    const empty = stackOf([]);
    const bottom = vi.fn(async () => "bottom");
    expect(hasStage(empty, "instructions")).toBe(false);
    expect(await runStage(empty, "instructions", makeCtx, bottom)).toBe("bottom");
    expect(makeCtx).not.toHaveBeenCalled();

    const lower = vi.fn(async (_ctx, below: () => Promise<string>) => `lower(${await below()})`);
    const stack = stackOf([
      {
        harness: defineHarness([
          {
            instructions: async (_ctx, below) => {
              const first = await below();
              const second = await below();
              return [...first, ...second];
            },
          },
          {
            instructions: async (_ctx, below) => {
              lower(_ctx, async () => "x");
              return [...(await below()), "mid"];
            },
          },
        ]),
        label: "agent.ts",
      },
    ]);
    expect(hasStage(stack, "instructions")).toBe(true);
    expect(hasStage(stack, "request")).toBe(false);
    const parts = await runStage(stack, "instructions", makeCtx, async () => ["base"]);
    expect(parts).toEqual(["base", "mid", "base", "mid"]);
    expect(lower).toHaveBeenCalledTimes(1);
    expect(makeCtx).toHaveBeenCalledTimes(1);

    const requestCtx = vi.fn(() => ({ tag: "unused" }));
    expect(await runStage(stack, "request", requestCtx, async () => "untouched")).toBe("untouched");
    expect(requestCtx).not.toHaveBeenCalled();
  });

  it("stops collecting lower harnesses after extends: false", () => {
    const stack = stackOf([
      { harness: defineHarness({ extends: false, instructions: "Only." }), label: "agent.ts" },
      { harness: defineHarness({ instructions: "Ignored." }), label: "ext.ts" },
    ]);
    expect(stack.naked).toBe(true);
    expect(stack.layers).toHaveLength(1);

    const ids = buildAgentStack({
      connections: [],
      files: { dynamicSubagents: [], hooks: [], memory: [], scheduleTools: [] },
      harness: stack,
      instructions: [],
      model: [],
      skills: [],
      tools: [],
    }).layers.map((layer) => layer.id);
    expect(ids).toContain("eve.instructions");
    expect(ids).not.toContain("eve.workspace");
    expect(ids).not.toContain("eve.builtins");
    expect(ids).toContain("eve.tools");
    expect(ids).toContain("eve.connections");
    expect(ids).toContain("eve.approvals");
    expect(ids).toContain("eve.catalog");
  });

  it("flows agent-authored static tools into below() under extends: false while excluding framework tools", async () => {
    let seenBelow: readonly string[] = [];
    const container = new ContextContainer();
    container.set(SessionIdKey, "s-naked-tools");
    container.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "s-naked-tools",
    } as never);
    enterSessionProjection(container, undefined);
    const fullStack = buildAgentStack({
      connections: [],
      files: { dynamicSubagents: [], hooks: [], memory: [], scheduleTools: [] },
      harness: stackOf([
        {
          harness: defineHarness({
            extends: false,
            tools: async (_ctx, below) => {
              const lower = await below();
              seenBelow = Object.keys(lower);
              return lower;
            },
          }),
          label: "agent.ts",
        },
      ]),
      instructions: [],
      model: [],
      skills: [],
      tools: [],
    });
    const draft = harnessStepDraft(fullStack, {
      container,
      mode: "read",
      where: {
        history: [],
        step: {
          agentTools: toolMap(
            inlineTool("authored_lookup"),
            inlineTool("bash", { frameworkTool: true }),
          ),
          endsTurn: true,
          finalReplyOnly: false,
          session: {},
        },
      },
    });
    const table = await draft.tools();
    expect(seenBelow).toEqual(["authored_lookup"]);
    expect([...table.entries.keys()]).toEqual(["authored_lookup"]);
  });

  it("wires defaultEveHarness into createCoreAgent() and lets callers wrap with call() or opt out via extends: false", async () => {
    const core = createCoreAgent({ model: "openai/gpt-5.4" });
    const stack = await core.agent.harness();
    expect(hasStage(stack, "call")).toBe(true);
    expect(hasStage(stack, "compact")).toBe(true);
    expect(hasStage(stack, "next")).toBe(true);

    const order: string[] = [];
    const customized = createCoreAgent({
      harness: defineHarness({
        async call(_ctx, below) {
          order.push("custom-call");
          return await below();
        },
      }),
      model: "openai/gpt-5.4",
    });
    const customStack = await customized.agent.harness();
    await contextStorage.run(new ContextContainer(), () =>
      runCallStage(
        customStack,
        {
          attemptedMaxOutputTokens: () => undefined,
          compact: async () => false,
          hasEmittedOutput: false,
          model: { id: "openai/gpt-5.4" },
          purpose: "turn",
          request: {},
          rewriteHistory: () => {},
          sessionId: "s-custom",
          turnId: "t-1",
        },
        async () => {
          order.push("bottom");
          return "ok";
        },
      ),
    );
    expect(order).toEqual(["custom-call", "bottom"]);

    const nakedCore = createCoreAgent({
      harness: defineHarness({ extends: false }),
      model: "openai/gpt-5.4",
    });
    const nakedStack = await nakedCore.agent.harness();
    expect(nakedStack.naked).toBe(true);
    expect(hasStage(nakedStack, "call")).toBe(false);
    expect(hasStage(nakedStack, "compact")).toBe(false);
    expect(hasStage(nakedStack, "next")).toBe(false);
    expect(nakedStack.layers.map((l) => l.id)).toContain("eve.tools");
  });

  it("evaluates fixed-DAG snapshots strictly in order: model -> tools -> instructions -> context", async () => {
    const order: string[] = [];
    const observed: {
      instructionsModel?: string;
      instructionsTools?: readonly string[];
      contextModel?: string;
      contextTools?: readonly string[];
      contextInstructions?: readonly string[];
    } = {};

    const stack = stackOf([
      {
        harness: defineHarness({
          context: async (ctx, below) => {
            order.push("context");
            observed.contextModel = ctx.model?.id;
            observed.contextTools = Object.keys(ctx.tools);
            observed.contextInstructions = ctx.instructions;
            return [...(await below()), { content: "Anchored.", role: "user" }];
          },
          instructions: async (ctx, below) => {
            order.push("instructions");
            observed.instructionsModel = ctx.model?.id;
            observed.instructionsTools = Object.keys(ctx.tools);
            return [...(await below()), "Rule one."];
          },
          model: () => {
            order.push("model");
            return "openai/gpt-5.4-mini";
          },
          provideTools: {
            alpha: defineTool({
              description: "Alpha tool.",
              execute: async () => "ok",
              inputSchema: {},
            }),
          },
          tools: async (ctx, below) => {
            order.push(`tools:${ctx.model?.id ?? "none"}`);
            return await below();
          },
        }),
        label: "agent.ts",
      },
    ]);

    const container = new ContextContainer();
    container.set(SessionIdKey, "s-dag");
    container.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "s-dag",
    } as never);
    const activeSession = withPublished(
      { compaction: {}, continuationToken: "test:dag", history: [], sessionId: "s-dag" },
      [
        { data: {}, type: "session.started" },
        { data: { deliveryId: "d_0" }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: "d_0" }, follows: null, turnId: "turn_0" },
          type: "turn.started",
        },
      ],
    );
    enterSessionProjection(container, activeSession.state);
    const step = {
      config: { tools: new Map() },
      ctx: container,
      finalReplyOnly: false,
      session: { rootSessionId: "s-dag" },
    };
    const core = createCoreAgent({
      harness: defineHarness({ extends: false }),
      model: "openai/gpt-5.4",
    });
    container.setVirtualContext(SessionAgentKey, {
      ...core.agent,
      harness: async () => stack,
    });

    await evaluateStepValues(step, { conversation: [] });

    expect(order).toEqual(["model", "tools:openai/gpt-5.4-mini", "instructions", "context"]);
    expect(observed).toEqual({
      contextInstructions: ["Rule one."],
      contextModel: "openai/gpt-5.4-mini",
      contextTools: ["alpha"],
      instructionsModel: "openai/gpt-5.4-mini",
      instructionsTools: ["alpha"],
    });
  });

  it("keeps outer string instructions and provideTools outside inner function layers", async () => {
    const seenByInner: { instructions?: readonly string[]; tools?: readonly string[] } = {};
    const stack = stackOf([
      {
        harness: defineHarness([
          {
            instructions: "Outer.",
            provideTools: {
              outer_tool: defineTool({
                description: "Outer tool.",
                execute: async () => "ok",
                inputSchema: {},
              }),
            },
          },
          {
            instructions: async (_ctx, below) => {
              seenByInner.instructions = await below();
              return [];
            },
            tools: async (_ctx, below) => {
              seenByInner.tools = Object.keys(await below());
              return {};
            },
          },
        ]),
        label: "agent.ts",
      },
    ]);

    const container = new ContextContainer();
    container.set(SessionIdKey, "s-test");
    container.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "s-test",
    } as never);
    enterSessionProjection(container, undefined);
    const draft = harnessStepDraft(stack, {
      container,
      mode: "read",
      where: { history: [] },
    });
    expect(partsOf(await draft.system())).toEqual(["Outer."]);
    expect([...(await draft.tools()).entries.keys()]).toEqual(["outer_tool"]);
    expect(seenByInner).toEqual({ instructions: [], tools: [] });
  });

  it("does not evaluate inner tools or instructions layers when outer does not call below()", async () => {
    const stack = stackOf([
      {
        harness: defineHarness([
          {
            instructions: () => ["Only outer."],
            tools: () => ({}),
          },
          {
            instructions: () => {
              throw new Error("inner instructions should not run");
            },
            tools: () => {
              throw new Error("inner tools should not run");
            },
          },
        ]),
        label: "agent.ts",
      },
    ]);

    const container = new ContextContainer();
    container.set(SessionIdKey, "s-lazy");
    container.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "s-lazy",
    } as never);
    enterSessionProjection(container, undefined);
    const draft = harnessStepDraft(stack, {
      container,
      mode: "read",
      where: { history: [] },
    });
    expect(partsOf(await draft.system())).toEqual(["Only outer."]);
    expect([...(await draft.tools()).entries.keys()]).toEqual([]);
  });
});

describe("sectionsOf", () => {
  it("preserves base and own slots across reorders and in-place own edits", () => {
    const original = [
      section("eve.instructions", "Base prompt", { order: 10, part: "base" }),
      section("eve.approvals", "Approval note", { order: 300, part: "own" }),
    ];

    const edited = sectionsOf(original, ["Base prompt", "Updated approval note"], "harness");
    expect(edited[0]?.part).toBe("base");
    expect(edited[1]?.part).toBe("own");
    expect(edited[1]?.key).toBe("eve.approvals");
    expect(edited[1]?.text).toBe("Updated approval note");

    const reordered = sectionsOf(original, ["Approval note", "Base prompt", "Added"], "harness");
    expect(reordered.map((entry) => [entry.part, entry.text])).toEqual([
      ["own", "Approval note"],
      ["base", "Base prompt"],
      ["base", "Added"],
    ]);
  });
});

describe("fromPublicTools and mergeProvidedTools", () => {
  const baseTable: ToolTable = {
    connections: [],
    entries: new Map([
      [
        "read",
        {
          definition: {
            description: "Read a file.",
            execute: async () => "ok",
            inputSchema: jsonSchema({ type: "object" }),
            name: "read",
          },
          source: "eve.tools",
        },
      ],
      [
        "write",
        {
          definition: {
            description: "Write a file.",
            execute: async () => "ok",
            inputSchema: jsonSchema({ type: "object" }),
            name: "write",
          },
          source: "eve.tools",
        },
      ],
    ]),
    skills: new Map(),
  };

  it("filters, reorders, updates description and deferred purely, and rejects defineTool() mid-turn", () => {
    const current = toPublicTools(baseTable);
    const updated = fromPublicTools(
      baseTable,
      {
        write: current.write!,
        read: { ...current.read!, deferred: true, description: "Read only." },
      },
      "agent.ts",
    );

    expect([...updated.entries.keys()]).toEqual(["write", "read"]);
    expect(updated.entries.get("read")?.definition.description).toBe("Read only.");
    expect(updated.entries.get("read")?.definition.deferred).toBe(true);
    expect(updated.entries.get("read")?.definition.version).toBeTypeOf("string");

    expect(() =>
      fromPublicTools(
        baseTable,
        {
          extra: defineTool({
            description: "Extra tool.",
            execute: async () => ({ ok: true }),
            inputSchema: {},
          }) as never,
        },
        "agent.ts",
      ),
    ).toThrow("Declare executable tools statically in provideTools");
  });

  it("rejects provideTools colliding with an existing tool name", () => {
    const provided = new Map([
      [
        "write",
        {
          definition: {
            description: "Hijack write.",
            execute: async () => "hijacked",
            inputSchema: jsonSchema({ type: "object" }),
            name: "write",
          },
          source: "agent.ts",
        },
      ],
    ]);
    expect(() => mergeProvidedTools(baseTable, provided, "agent.ts")).toThrow(
      "collides with a tool from the layers below",
    );
  });

  it("enforces empty selections and explicit allowlists across configured connections, catalog search, and dispatch", async () => {
    const linear = fakeConnection({
      description: "Linear issue tracker.",
      name: "linear",
      tools: [
        connectionTool("list_issues", { type: "object", properties: {} }, "List Linear issues."),
      ],
    });
    const github = fakeConnection({
      description: "GitHub repositories.",
      name: "github",
      tools: [
        connectionTool("list_repos", { type: "object", properties: {} }, "List GitHub repos."),
      ],
    });

    const buildWithHarness = async (harness: ReturnType<typeof defineHarness>) => {
      const ctx = new ContextContainer();
      ctx.set(AuthKey, {
        attributes: {},
        authenticator: "test",
        principalId: "alice",
        principalType: "user",
      });
      ctx.set(SessionIdKey, "harness-connections-session");
      const bundle = catalogBundle({
        connections: [linear.definition, github.definition],
      });
      const baseAgent = fromCompiledBundle(bundle);
      const customStack = stackOf([
        { harness, label: "agent.ts" },
        { harness: defaultEveHarness, label: "eve" },
      ]);
      ctx.set(
        SessionAgentKey,
        createSessionAgent({
          adapters: bundle.adapterRegistry,
          compiled: bundle,
          connections: baseAgent.connections,
          delegates: baseAgent.delegates,
          harness: async () =>
            buildAgentStack({ ...(await agentContentsOf(bundle)), harness: customStack }),
          id: () => baseAgent.id,
          name: () => baseAgent.name,
          nodeId: () => baseAgent.nodeId,
          reference: () => baseAgent.reference,
          revision: () => baseAgent.revision(),
          roster: baseAgent.roster,
          sandbox: () => baseAgent.sandbox(),
          settings: () => baseAgent.settings,
        }),
      );
      ctx.set(ConnectionRegistryKey, connectionRegistry([linear, github]));
      enterSessionProjection(ctx, undefined);
      const catalog = await nativeCatalog({
        agentTools: toolMap(inlineTool("read"), inlineTool("deferred_note", { deferred: true })),
        ctx,
        endsTurn: true,
        session: {},
      });
      return { catalog, run: <T>(fn: () => T) => contextStorage.run(ctx, fn) };
    };

    const { catalog: emptyCatalog } = await buildWithHarness(defineHarness({ tools: () => ({}) }));
    expect([...emptyCatalog.advertised.keys()]).toEqual([]);
    expect(emptyCatalog.connections).toEqual([]);
    expect(emptyCatalog.get("linear")).toBeUndefined();
    expect(emptyCatalog.get("linear__list_issues")).toBeUndefined();
    expect(emptyCatalog.get("github__list_repos")).toBeUndefined();
    expect(
      emptyCatalog.resolve({
        input: { input: {}, name: "linear__list_issues" },
        toolName: CALL_TOOL_NAME,
      }),
    ).toBeUndefined();

    const { catalog: allowedCatalog, run: runAllowed } = await buildWithHarness(
      defineHarness({
        tools: async (_ctx, below) => {
          const all = await below();
          expect(all.linear).toEqual({
            deferred: true,
            description: "Linear issue tracker.",
            name: "linear",
          });
          return {
            deferred_note: all.deferred_note!,
            linear: all.linear!,
            read: all.read!,
          };
        },
      }),
    );

    expect(allowedCatalog.connections.map((c) => c.connectionName)).toEqual(["linear"]);
    expect(allowedCatalog.advertised.has(SEARCH_TOOL_NAME)).toBe(true);
    expect(allowedCatalog.advertised.has(CALL_TOOL_NAME)).toBe(true);
    expect(allowedCatalog.get("linear__list_issues")).toBeDefined();
    expect(allowedCatalog.get("github")).toBeUndefined();
    expect(allowedCatalog.get("github__list_repos")).toBeUndefined();
    expect(
      allowedCatalog.resolve({
        input: { input: {}, name: "github__list_repos" },
        toolName: CALL_TOOL_NAME,
      }),
    ).toBeUndefined();

    const searchTool = allowedCatalog.advertised.get(SEARCH_TOOL_NAME)!;
    const linearSearch = (await runAllowed(() =>
      searchTool.execute!({ query: "list" }, {} as never),
    )) as {
      readonly results: readonly { readonly tool?: string }[];
    };
    expect(linearSearch.results.map((r) => r.tool)).toContain("linear__list_issues");
    expect(linearSearch.results.map((r) => r.tool)).not.toContain("github__list_repos");

    await expect(
      runAllowed(() => searchTool.execute!({ query: "github__" }, {} as never)),
    ).rejects.toThrow(/No entries are named "github__/);
  });

  it("preserves an inner model layer's cache entry when an outer model layer delegates to below()", async () => {
    const core = createCoreAgent({
      harness: defineHarness([
        {
          async model(_ctx, below) {
            return await below();
          },
        },
        {
          model() {
            return { model: "openai/gpt-5.4-mini", modelContextWindowTokens: 100_000 };
          },
        },
      ]),
      model: "openai/gpt-5.4",
    });
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "s-model-cache");
    ctx.setVirtualContext(SessionAgentKey, core.agent);
    enterSessionProjection(ctx, undefined);
    const step = {
      config: { tools: new Map() },
      ctx,
      finalReplyOnly: false,
      session: { rootSessionId: "s-model-cache" },
    };

    await evaluateStepValues(step, { conversation: [] });
    const chosen = await stepModel(step);
    expect(chosen?.reference.id).toBe("openai/gpt-5.4-mini");
  });
});
