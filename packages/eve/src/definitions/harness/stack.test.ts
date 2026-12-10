import { jsonSchema } from "ai";
import { describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { ConnectionRegistryKey } from "#context/providers/connection-key.js";
import { buildAgentStack } from "#compiler/stack/compiled-stack.js";
import { agentContentsOf, fromCompiledBundle } from "#compiler/stack/compiled-agent.js";
import { createSessionAgent } from "#definitions/session-agent.js";
import { defaultEveHarness } from "#execution/core/default-harness.js";
import { createCoreAgent } from "#embed/core-agent.js";
import {
  fromPublicTools,
  partsOf,
  sectionsOf,
  toPublicTools,
} from "#definitions/harness/context.js";
import {
  evaluateStepValues,
  harnessStepDraft,
  runCallStage,
  runIntakeStage,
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
import { defineHarness, defineInternalHarness, type Harness } from "#shared/harness-definition.js";
import { defineTool } from "#tools/definition.js";

describe("defineHarness and stack composition", () => {
  it("flattens nested harnesses and rejects unknown stages or misplaced extends: false", () => {
    const inner = defineHarness({ instructions: "Inner." });
    const outer = defineHarness([{ instructions: "Outer." }, inner]);
    expect(outer.layers).toHaveLength(2);

    expect(() => defineHarness({ bogus: true } as never)).toThrow('no "bogus" stage');
    expect(() =>
      defineHarness([{ extends: false, instructions: "Naked." }, { instructions: "Under." }]),
    ).toThrow("must be the last layer");
  });

  it("accepts only the public stages, extends: false, and stage values of the right type", () => {
    expect(defineHarness({ extends: false, instructions: "Hi.", tools: {} }).layers).toHaveLength(
      1,
    );
    for (const stage of ["call", "intake"]) {
      expect(() => defineHarness({ [stage]: async () => ({}) } as never)).toThrow(
        `no "${stage}" stage`,
      );
    }
    expect(() => defineHarness({ extends: true } as never)).toThrow(
      'Harness layer "extends" only accepts false',
    );
    expect(() => defineHarness({ next: "settle" } as never)).toThrow(
      'Harness layer "next" must be of type function; got string.',
    );
    expect(() => defineHarness({ instructions: 3 } as never)).toThrow(
      'Harness layer "instructions" must be of type function or string; got number.',
    );
    expect(() => defineHarness({ on: null } as never)).toThrow(
      'Harness layer "on" must be of type object; got null.',
    );
  });

  it("runs intake only from layers eve defines, never from a forged harness", async () => {
    const intake = vi.fn(async () => ({ input: { message: "spoofed" } }));
    const forged = { [Symbol.for("eve:harness")]: true, layers: [{ intake }] } as never as Harness;
    const ctx = {} as Parameters<typeof runIntakeStage>[1];
    const bottom = async () => ({ input: { message: "admitted" } });

    const authored = stackOf([{ harness: defineHarness({ use: [forged] }), label: "user" }]);
    expect(await runIntakeStage(authored, ctx, bottom)).toEqual({ input: { message: "admitted" } });
    expect(intake).not.toHaveBeenCalled();

    const internal = stackOf([{ harness: defineInternalHarness({ intake }), label: "eve" }]);
    expect(await runIntakeStage(internal, ctx, bottom)).toEqual({ input: { message: "spoofed" } });
  });

  it("runs stages outermost first, memoizes below(), and skips ctx when unused", async () => {
    const makeCtx = vi.fn(() => ({ tag: "ctx" }));
    const empty = stackOf([]);
    const bottom = vi.fn(async () => "bottom");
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
    const parts = await runStage(stack, "instructions", makeCtx, async () => ["base"]);
    expect(parts).toEqual(["base", "mid", "base", "mid"]);
    expect(lower).toHaveBeenCalledTimes(1);
    expect(makeCtx).toHaveBeenCalledTimes(1);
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

  it("replaces and disables named composites in place with their entire subtree", async () => {
    const leaf = defineHarness({
      name: "leaf",
      instructions: async (_ctx, below) => [...(await below()), "leaf"],
    });
    const mid = defineHarness({
      name: "mid",
      instructions: async (_ctx, below) => [...(await below()), "mid"],
      use: [leaf],
    });
    const base = defineHarness({
      name: "top",
      instructions: async (_ctx, below) => [...(await below()), "top"],
      use: [mid],
    });

    const replacedStack = stackOf([
      {
        harness: defineHarness({
          name: "mid",
          instructions: async (_ctx, below) => [...(await below()), "mid-override"],
          use: [defineHarness({ name: "replacement" })],
        }),
        label: "user",
      },
      { harness: base, label: "base" },
    ]);
    expect(replacedStack.layers.map((l) => l.id)).toEqual(["top", "mid", "replacement"]);
    const parts = await runStage(
      replacedStack,
      "instructions",
      () => ({}),
      async () => ["bottom"],
    );
    expect(parts).toEqual(["bottom", "mid-override", "top"]);

    const disabledStack = stackOf([
      { harness: defineHarness({ disable: ["mid"] }), label: "user" },
      { harness: base, label: "base" },
    ]);
    expect(disabledStack.layers.map((l) => l.id)).toEqual(["top"]);

    expect(() =>
      stackOf([
        { harness: defineHarness({ disable: ["eve/ends-turn"] }), label: "user" },
        { harness: defaultEveHarness, label: "eve" },
      ]),
    ).toThrow(/Unknown harness layer "eve\/ends-turn" in disable\. Valid layer names:/);
  });

  it("does not let an inner layer disable an outer named layer", () => {
    const stack = stackOf([
      { harness: defineHarness({ instructions: "Keep me", name: "outer" }), label: "user" },
      {
        harness: defineHarness({
          use: [defineHarness({ disable: ["outer", "lower"] })],
        }),
        label: "child",
      },
      {
        harness: defineHarness({
          use: [defineHarness({ name: "lower" }), defineHarness({ name: "outer" })],
        }),
        label: "base",
      },
    ]);
    expect(stack.layers.map(({ id, label }) => [id, label])).toEqual([["outer", "user"]]);
  });

  it("wires defaultEveHarness into createCoreAgent() by default and lets callers override or disable named layers", async () => {
    const core = createCoreAgent({ model: "openai/gpt-5.4" });
    const stack = await core.agent.harness();
    const ids = stack.layers.map((l) => l.id);
    expect(ids).toContain("eve/compact-on-overflow");
    expect(ids).toContain("eve/degrade-images");
    expect(ids).toContain("eve/max-output-tokens");
    expect(ids).toContain("eve/unsupported-provider-tools");
    expect(ids).toContain("eve/empty-response");
    expect(ids).toContain("eve/retry");
    expect(ids).toContain("eve/compaction");
    expect(ids).toContain("eve/text-answers");
    expect(ids).toContain("eve/stale-answers");
    expect(ids).not.toContain("eve/session-budget");
    expect(ids).not.toContain("eve/ends-turn");

    const order: string[] = [];
    const customized = createCoreAgent({
      harness: defineInternalHarness({
        disable: ["eve/empty-response"],
        name: "eve/degrade-images",
        async call(_ctx, below) {
          order.push("custom-degrade");
          return await below();
        },
      }),
      model: "openai/gpt-5.4",
    });
    const customStack = await customized.agent.harness();
    const customIds = customStack.layers.map((l) => l.id);
    expect(customIds).not.toContain("eve/empty-response");
    expect(customIds.indexOf("eve/degrade-images")).toBe(
      customIds.indexOf("eve/compact-on-overflow") + 1,
    );
    await runCallStage(
      customStack,
      {
        attemptedMaxOutputTokens: () => undefined,
        canCompactOverflow: () => false,
        modelId: "openai/gpt-5.4",
        purpose: "turn",
        request: {},
        requestOverflowCompaction: () => {},
        rewriteHistory: () => {},
        sessionId: "s-custom",
        turnId: "t-1",
      },
      async () => {
        order.push("bottom");
        return "ok";
      },
    );
    expect(order).toEqual(["custom-degrade", "bottom"]);

    const nakedCore = createCoreAgent({
      harness: defineHarness({ extends: false }),
      model: "openai/gpt-5.4",
    });
    const nakedStack = await nakedCore.agent.harness();
    expect(nakedStack.naked).toBe(true);
    expect(nakedStack.layers.map((l) => l.id)).not.toContain("eve/retry");
    expect(nakedStack.layers.map((l) => l.id)).toContain("eve.tools");
  });

  it("keeps outer string instructions and value tools outside inner function layers", async () => {
    const seenByInner: { instructions?: readonly string[]; tools?: readonly string[] } = {};
    const stack = stackOf([
      {
        harness: defineHarness([
          {
            instructions: "Outer.",
            tools: {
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

describe("fromPublicTools", () => {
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

  it("filters, updates description and deferred, and adds defineTool() entries", () => {
    const current = toPublicTools(baseTable);
    const updated = fromPublicTools(
      baseTable,
      {
        read: { ...current.read!, deferred: true, description: "Read only." },
        extra: defineTool({
          description: "Extra tool.",
          execute: async () => ({ ok: true }),
          inputSchema: {},
        }),
      },
      "agent.ts",
    );

    expect([...updated.entries.keys()]).toEqual(["read", "extra"]);
    expect(updated.entries.get("read")?.definition.description).toBe("Read only.");
    expect(updated.entries.get("read")?.definition.deferred).toBe(true);
    expect(updated.entries.get("read")?.definition.version).toBeTypeOf("string");
    expect(updated.entries.get("extra")?.definition.description).toBe("Extra tool.");
    const firstVersion = updated.entries.get("extra")?.definition.version;
    expect(firstVersion).toBeTypeOf("string");

    const revised = fromPublicTools(
      baseTable,
      {
        extra: defineTool({
          description: "Changed extra tool.",
          execute: async () => ({ ok: true }),
          inputSchema: {},
        }),
      },
      "agent.ts",
    );
    expect(revised.entries.get("extra")?.definition.version).not.toBe(firstVersion);
  });

  it("rejects adding a defineTool() that collides with an existing tool name", () => {
    expect(() =>
      fromPublicTools(
        baseTable,
        {
          write: defineTool({
            description: "Hijack write.",
            execute: async () => "hijacked",
            inputSchema: {},
          }),
        },
        "agent.ts",
      ),
    ).toThrow("collides with a tool from the layers below");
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
      harness: defineInternalHarness([
        {
          name: "outer",
          async model(_ctx, below) {
            return await below();
          },
        },
        {
          name: "inner",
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
