import { jsonSchema } from "ai";
import { describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { ConnectionRegistryKey } from "#context/providers/connection-key.js";
import { agentDefinitionsOf } from "#definitions/agent-definitions.js";
import { draftOf } from "#definitions/combine.js";
import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import { section, type ToolTable } from "#definitions/definition.js";
import {
  catalogBundle,
  connectionRegistry,
  connectionTool,
  fakeConnection,
  inlineTool,
  nativeCatalog,
  toolMap,
} from "#internal/testing/catalog-fixtures.js";
import { CALL_TOOL_NAME, SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import {
  fromPublicTools,
  partsOf,
  sectionsOf,
  toPublicTools,
} from "#definitions/harness/context.js";
import { harnessDefinitions } from "#definitions/harness/definition.js";
import { runStage, stackOf } from "#definitions/harness/stack.js";
import { contributionsOf } from "#definitions/kernel.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { defineHarness } from "#shared/harness-definition.js";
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

    const ids = agentDefinitionsOf({
      connections: [],
      files: { dynamicSubagents: [], hooks: [], memory: [], scheduleTools: [] },
      harness: stack,
      instructions: [],
      model: [],
      skills: [],
      tools: [],
    }).map((definition) => definition.id);
    expect(ids).not.toContain("eve.instructions");
    expect(ids).not.toContain("eve.workspace");
    expect(ids).not.toContain("eve.builtins");
    expect(ids).toContain("eve.tools");
    expect(ids).toContain("eve.connections");
    expect(ids).toContain("eve.approvals");
    expect(ids).toContain("eve.catalog");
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
    const draft = draftOf(contributionsOf(harnessDefinitions(stack), container, { history: [] }));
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
    const draft = draftOf(contributionsOf(harnessDefinitions(stack), container, { history: [] }));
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
    const container = new ContextContainer();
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
      container,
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
      container,
    );
    expect(revised.entries.get("extra")?.definition.version).not.toBe(firstVersion);
  });

  it("rejects adding a defineTool() that collides with an existing tool name", () => {
    const container = new ContextContainer();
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
        container,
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
      const withHarness = {
        ...bundle,
        resolvedAgent: {
          ...bundle.resolvedAgent,
          config: {
            ...bundle.resolvedAgent.config!,
            experimental: { harness },
          },
        },
      };
      ctx.set(SessionAgentKey, fromCompiledBundle(withHarness));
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
});
