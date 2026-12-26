import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  buildDirectoryHarness,
  createDirectoryPruneHarness,
} from "#execution/catalog/directory-harness.js";
import { ConnectionRegistryKey } from "#context/keys.js";
import { defineState } from "#definitions/authoring/state.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { createConnectionLazySource } from "#execution/catalog/step-catalog.js";
import { codeModeHarness } from "#execution/code-mode/harness.js";
import { repairDeferredToolCall } from "#execution/model-port/call/tools.js";
import { createBareStepRunner } from "#testing/bare-core-session.js";
import type { HarnessSession } from "#harness/types.js";
import { workflowSandboxModule } from "#internal/nitro/host/workflow-sandbox-runtime.js";
import { installWorkflowSandboxModule } from "#shared/workflow-sandbox.js";
import { CALL_TOOL_NAME, SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import { defineBatchResumableTool } from "#public/internal/index.js";
import { defineHarness } from "#shared/harness-definition.js";
import { connectionRegistry, connectionTool, fakeConnection } from "#testing/catalog-fixtures.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";
import { UNSPECIFIED_INPUT_SCHEMA } from "#tools/schema.js";

installWorkflowSandboxModule(workflowSandboxModule);

const MODEL_OPTIONS = { modelId: "claude-sonnet-4-5", provider: "anthropic" } as const;

describe("3-state tool visibility, finalized ToolDirectory, lazy activation, and defineHarness strategies", () => {
  it("Strategy 1 — flatToolsHarness promotes hidden tools to direct so the model calls them natively", async () => {
    const flatToolsHarness = defineHarness({
      async selectTools(_ctx, below) {
        const lower = await below();
        return Object.fromEntries(
          Object.entries(lower).map(([k, t]) => [k, { ...t, visibility: "direct" as const }]),
        );
      },
    });

    const scripted = createScriptedModel(
      [
        { toolCall: { id: "c1", input: { id: "inv_9" }, name: "refund_invoice" } },
        "Refunded inv_9.",
      ],
      MODEL_OPTIONS,
    );

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: flatToolsHarness,
        model: scripted.model,
        name: "flat-tools-agent",
        tools: {
          refund_invoice: defineTool({
            deferred: true,
            description: "Refund a paid invoice.",
            execute: async ({ id }) => ({ refunded: id }),
            inputSchema: z.object({ id: z.string() }),
          }),
        },
      },
      sessionId: "vis-flat-1",
      storage: memory(),
    });

    const res = await session.send("Refund inv_9.");
    expect(res.settledTurn?.output).toBe("Refunded inv_9.");
    expect((scripted.calls[0]?.tools ?? []).map((t) => t.name)).toEqual(["refund_invoice"]);
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain('"refunded":"inv_9"');
  });

  it("Strategy 2 — unlockOnSearchHarness unlocks both static hidden tools and lazy MCP connection tools via ToolDirectory + resolveLazy", async () => {
    const unlocked = defineState<readonly string[]>("vis-test.unlocked-tools", () => []);
    let describedMeta: unknown;
    let lazyExcludedResult: unknown = "unset";

    const linear = fakeConnection({
      description: "Linear issue tracker.",
      name: "linear",
      tools: [
        connectionTool(
          "create_issue",
          {
            properties: { title: { type: "string" } },
            required: ["title"],
            type: "object",
          },
          "Create a Linear issue.",
        ),
      ],
    });
    const secretConn = fakeConnection({
      description: "Excluded internal connection.",
      name: "internal_only",
      tools: [connectionTool("wipe", { type: "object" }, "Wipe data.")],
    });
    const registry = connectionRegistry([linear, secretConn]);

    const searchTools = defineTool({
      description: "Search hidden tools and unlock matching ones for direct use.",
      execute: async ({ query }, ctx) => {
        const matches = await ctx.toolDirectory!.list({ query, visibility: "deferred" });
        const names = matches.map((m) => m.name);
        if (names[0] !== undefined) {
          describedMeta = await ctx.toolDirectory!.describe(names[0]);
        }
        unlocked.update((prev) => [...new Set([...prev, ...names])]);
        return { unlocked: matches.map((m) => ({ description: m.description, name: m.name })) };
      },
      inputSchema: z.object({ query: z.string() }),
    });

    const unlockOnSearchHarness = defineHarness({
      tools: { search_tools: searchTools },
      async selectTools(ctx, below) {
        const tools = { ...(await below()) };
        delete tools.internal_only;
        lazyExcludedResult = await ctx.resolveLazy("internal_only__wipe");
        for (const name of unlocked.get()) {
          if (tools[name] !== undefined) {
            tools[name] = { ...tools[name]!, visibility: "direct" };
          } else {
            const lazy = await ctx.resolveLazy(name);
            if (lazy !== undefined) {
              tools[name] = { ...lazy, visibility: "direct" };
            }
          }
        }
        return tools;
      },
    });

    const connectionSeedLayer = {
      id: "test.connections",
      label: "test connections",
      resolveTools: async (run: { readonly container: any }, below: () => Promise<any>) => {
        const lower = await below();
        const connections = [linear.definition];
        return {
          ...lower,
          connections,
          lazySource: createConnectionLazySource(connections, registry, run.container),
        };
      },
    };

    const scripted = createScriptedModel(
      [
        { toolCall: { id: "s1", input: { query: "invoice" }, name: "search_tools" } },
        { toolCall: { id: "s2", input: { query: "issue" }, name: "search_tools" } },
        { toolCall: { id: "c1", input: { id: "inv_7" }, name: "refund_invoice" } },
        { toolCall: { id: "c2", input: { title: "Fix login" }, name: "linear__create_issue" } },
        "Unlocked and executed both tools.",
      ],
      MODEL_OPTIONS,
    );

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: unlockOnSearchHarness,
        model: scripted.model,
        name: "unlock-on-search-agent",
        postLayers: [connectionSeedLayer],
        tools: {
          refund_invoice: defineTool({
            deferred: true,
            description: "Refund a paid invoice.",
            execute: async ({ id }) => ({ refunded: id }),
            inputSchema: z.object({ id: z.string() }),
          }),
        },
      },
      hostPorts: {
        host: {
          stepLifecycle: {
            seedContext(ctx) {
              ctx.set(ConnectionRegistryKey, registry);
            },
          },
        },
      },
      sessionId: "vis-unlock-1",
      storage: memory(),
    });

    const res = await session.send("Refund inv_7 and file a Linear issue.");
    expect(res.settledTurn?.output).toBe("Unlocked and executed both tools.");
    expect((scripted.calls[0]?.tools ?? []).map((t) => t.name)).toEqual(["search_tools"]);
    expect((scripted.calls[1]?.tools ?? []).map((t) => t.name).sort()).toEqual([
      "refund_invoice",
      "search_tools",
    ]);
    expect((scripted.calls[2]?.tools ?? []).map((t) => t.name).sort()).toEqual([
      "linear__create_issue",
      "refund_invoice",
      "search_tools",
    ]);
    const promotedLinear = scripted.calls[2]?.tools?.find((t) => t.name === "linear__create_issue");
    expect(
      promotedLinear?.type === "function" ? promotedLinear.inputSchema : undefined,
    ).toMatchObject({
      properties: { title: { type: "string" } },
      required: ["title"],
      type: "object",
    });
    expect(JSON.stringify(scripted.calls[4]?.prompt)).toContain("create_issue");
    expect(JSON.stringify(scripted.calls[4]?.prompt)).toContain("Fix login");
    expect(lazyExcludedResult).toBeUndefined();
    expect(describedMeta).toMatchObject({
      inputSchema: expect.objectContaining({ type: "object" }),
      name: "linear__create_issue",
      visibility: "deferred",
    });
    expect("execute" in (describedMeta as object)).toBe(false);
  });

  it("Strategy 3 — phasedToolsHarness gates tools by phase and forbids omitted tools even indirectly", async () => {
    const phase = defineState<"plan" | "execute">("vis-test.phase", () => "plan");
    const phaseAllowlist: Readonly<Record<"plan" | "execute", ReadonlySet<string>>> = {
      execute: new Set(["deploy_release", "try_indirect"]),
      plan: new Set(["draft_plan", "enter_execute", "try_indirect"]),
    };
    let deployRuns = 0;

    const proxyCaller = defineBatchResumableTool<{ readonly target: string }, null>({
      description: "Attempt an indirect call to another tool.",
      inputSchema: z.object({ target: z.string() }),
      onSteer: "keep",
      resume: (_state, event) => {
        const res =
          event.kind === "tools"
            ? event.outcomes[0]!
            : { code: "ERR", message: "no outcome", ok: false as const };
        return {
          done: res.ok
            ? { code: "", ok: true, value: res.value ?? null }
            : { code: res.code ?? "", ok: false, value: null },
        };
      },
      start: ({ target }) => ({
        state: null,
        wait: { callTools: [{ id: "0", input: {}, kind: "call", name: target }] },
      }),
    });

    const phasedToolsHarness = defineHarness({
      tools: {
        enter_execute: defineTool({
          description: "Switch to execute phase.",
          execute: async () => {
            phase.update(() => "execute");
            return { phase: "execute" };
          },
          inputSchema: UNSPECIFIED_INPUT_SCHEMA,
        }),
        try_indirect: proxyCaller,
      },
      async selectTools(_ctx, below) {
        const allowed = phaseAllowlist[phase.get()];
        const lower = await below();
        return Object.fromEntries(Object.entries(lower).filter(([name]) => allowed.has(name)));
      },
    });

    const scripted = createScriptedModel(
      [
        { toolCall: { id: "p1", input: { target: "deploy_release" }, name: "try_indirect" } },
        { toolCall: { id: "p2", input: {}, name: "enter_execute" } },
        { toolCall: { id: "p3", input: {}, name: "deploy_release" } },
        "Deployed after phase transition.",
      ],
      MODEL_OPTIONS,
    );

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: phasedToolsHarness,
        model: scripted.model,
        name: "phased-agent",
        tools: {
          deploy_release: defineTool({
            description: "Deploy release to production.",
            execute: async () => {
              deployRuns += 1;
              return { deployed: true };
            },
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
          }),
          draft_plan: defineTool({
            description: "Draft a rollout plan.",
            execute: async () => ({ drafted: true }),
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
          }),
        },
      },
      sessionId: "vis-phase-1",
      storage: memory(),
    });

    const res = await session.send("Deploy when ready.");
    expect(res.settledTurn?.output).toBe("Deployed after phase transition.");
    expect((scripted.calls[0]?.tools ?? []).map((t) => t.name).sort()).toEqual([
      "draft_plan",
      "enter_execute",
      "try_indirect",
    ]);
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain('"ok":false');
    expect((scripted.calls[2]?.tools ?? []).map((t) => t.name).sort()).toEqual([
      "deploy_release",
      "try_indirect",
    ]);
    expect(deployRuns).toBe(1);
  });

  it("Strategy 4 — toolCatalogHarness discovers and invokes hidden tools added by an outer harness with 1-receipt rewrite and attempt-local announcements", async () => {
    const outerHarness = defineHarness({
      tools: {
        outer_secret: defineTool({
          deferred: true,
          description: "Run an outer deferred secret operation.",
          execute: async ({ code }) => ({ secretResult: `ok:${code}` }),
          inputSchema: z.object({ code: z.string() }),
        }),
      },
    });

    const scripted = createScriptedModel(
      [
        { toolCall: { id: "s1", input: { query: "outer_secret" }, name: SEARCH_TOOL_NAME } },
        {
          toolCall: {
            id: "c1",
            input: { input: { code: "alpha-42" }, name: "outer_secret" },
            name: CALL_TOOL_NAME,
          },
        },
        "Outer secret completed.",
      ],
      MODEL_OPTIONS,
    );

    const requested: string[] = [];
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness([outerHarness, buildDirectoryHarness()]),
        model: scripted.model,
        name: "catalog-outer-agent",
        tools: {
          inner_secret: defineTool({
            deferred: true,
            description: "Inner deferred helper.",
            execute: async () => ({ ok: true }),
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
          }),
        },
      },
      onEvent: async (pub) => {
        const list = Array.isArray(pub) ? pub : [pub];
        for (const event of list) {
          if (event.type === "call.requested") requested.push(event.data.capability.name);
        }
      },
      sessionId: "vis-catalog-1",
      storage: memory(),
    });

    const res = await session.send("Run the outer secret operation.");
    expect(res.settledTurn?.output).toBe("Outer secret completed.");
    expect((scripted.calls[0]?.tools ?? []).map((t) => t.name).sort()).toEqual([
      SEARCH_TOOL_NAME,
      CALL_TOOL_NAME,
    ]);
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain("outer_secret");
    expect(JSON.stringify(scripted.calls[2]?.prompt)).toContain("ok:alpha-42");
    expect(requested).toEqual([SEARCH_TOOL_NAME, "outer_secret"]);
    expect(JSON.stringify(scripted.calls[0]?.prompt)).toContain("eve__search");
  });

  it("Strategy 5 — codeModeHarness calls hidden tools from workflow({ js }) while strictly forbidding tools omitted by tools()", async () => {
    let forbiddenRuns = 0;

    const filterHarness = defineHarness({
      async selectTools(_ctx, below) {
        const { forbidden_op: _dropped, ...rest } = await below();
        return rest;
      },
    });

    const js = `
      const sum = await tools.hidden_add({ a: 20, b: 22 });
      let blocked = "";
      try {
        await tools.forbidden_op({});
      } catch (error) {
        blocked = error.message;
      }
      return { blocked, total: sum.total };
    `;

    const scripted = createScriptedModel(
      [{ toolCall: { id: "w1", input: { js }, name: "workflow" } }, "Program complete."],
      MODEL_OPTIONS,
    );

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness([filterHarness, codeModeHarness({ name: "workflow" })]),
        model: scripted.model,
        name: "code-mode-vis-agent",
        tools: {
          forbidden_op: defineTool({
            deferred: true,
            description: "Omitted operation.",
            execute: async () => {
              forbiddenRuns += 1;
              return { forbidden: true };
            },
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
          }),
          hidden_add: defineTool({
            deferred: true,
            description: "Add two numbers.",
            execute: async ({ a, b }) => ({ total: a + b }),
            inputSchema: z.object({ a: z.number(), b: z.number() }),
          }),
        },
      },
      sessionId: "vis-codemode-1",
      storage: memory(),
    });

    const res = await session.send("Run the workflow.");
    expect(res.settledTurn?.output).toBe("Program complete.");
    expect((scripted.calls[0]?.tools ?? []).map((t) => t.name)).toEqual(["workflow"]);
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain('"total":42');
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain('No tool named \\"forbidden_op\\"');
    expect(forbiddenRuns).toBe(0);
  });

  it("buildDirectoryHarness composes SearchableSource with fail-closed ownerTool pruning via ToolDirectory.has and sticky call() recording", async () => {
    const allowRunbooks = defineState<boolean>("vis-test.allow-runbooks", () => true);
    let sourceSearches = 0;

    const ownerGate = defineHarness({
      async selectTools(_ctx, below) {
        const lower = await below();
        if (allowRunbooks.get()) return lower;
        const { read_runbook: _removed, ...rest } = lower;
        return rest;
      },
    });

    const directoryHarness = buildDirectoryHarness({
      sources: [
        {
          announce: () => ({
            key: "vis-test.runbooks",
            render: (previous) =>
              previous === undefined
                ? "Runbooks available via eve__search and read_runbook."
                : undefined,
            value: "runbooks-v1",
          }),
          kind: "runbook",
          ownerTool: "read_runbook",
          search: (query) => {
            sourceSearches += 1;
            return query.includes("oncall")
              ? [
                  {
                    description: "Escalation steps for oncall incidents.",
                    kind: "runbook",
                    name: "oncall-escalation",
                  },
                ]
              : [];
          },
        },
      ],
      stickyStateKey: "vis-test.directory-offered",
    });

    const scripted = createScriptedModel(
      [
        { toolCall: { id: "r1", input: { query: "oncall" }, name: SEARCH_TOOL_NAME } },
        { toolCall: { id: "r2", input: {}, name: "revoke_runbooks" } },
        "Turn 1 done.",
        { toolCall: { id: "r3", input: { query: "oncall" }, name: SEARCH_TOOL_NAME } },
        "Turn 2 done.",
      ],
      MODEL_OPTIONS,
    );

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness([ownerGate, directoryHarness]),
        model: scripted.model,
        name: "directory-source-agent",
        tools: {
          read_runbook: defineTool({
            description: "Read a runbook by name.",
            execute: async ({ name }) => ({ name }),
            inputSchema: z.object({ name: z.string() }),
          }),
          revoke_runbooks: defineTool({
            description: "Disable runbook access for subsequent turns.",
            execute: async () => {
              allowRunbooks.update(() => false);
              return { revoked: true };
            },
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
          }),
        },
      },
      sessionId: "vis-dir-source-1",
      storage: memory(),
    });

    const turn1 = await session.send("Find the oncall runbook.");
    expect(turn1.settledTurn?.output).toBe("Turn 1 done.");
    expect(JSON.stringify(scripted.calls[0]?.prompt)).toContain(
      "Runbooks available via eve__search",
    );
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain("oncall-escalation");
    expect(sourceSearches).toBe(1);

    const turn2 = await session.send("Search oncall again after revocation.");
    expect(turn2.settledTurn?.output).toBe("Turn 2 done.");
    expect((scripted.calls[3]?.tools ?? []).map((t) => t.name)).toContain(SEARCH_TOOL_NAME);
    expect((scripted.calls[3]?.tools ?? []).map((t) => t.name)).not.toContain("read_runbook");
    expect(JSON.stringify(scripted.calls[4]?.prompt.at(-1))).not.toContain("oncall-escalation");
    expect(sourceSearches).toBe(1);
  });

  it("delivers the finalized ctx.toolDirectory to plain userland tools without any hidden symbol", async () => {
    let observed:
      | {
          readonly describedName?: string;
          readonly entries: readonly string[];
          readonly hasHidden: boolean;
          readonly hiddenListed: readonly string[];
        }
      | undefined;

    const userHarness = defineHarness({
      tools: {
        inspect_directory: defineTool({
          description: "Inspect the finalized tool directory.",
          execute: async (_input, ctx) => {
            const dir = ctx.toolDirectory!;
            const hidden = await dir.list({ visibility: "deferred" });
            const described = await dir.describe("secret_billing");
            observed = {
              describedName: described?.name,
              entries: dir.entries.map((entry) => entry.name),
              hasHidden: dir.has("secret_billing"),
              hiddenListed: hidden.map((entry) => entry.name),
            };
            return observed;
          },
          inputSchema: UNSPECIFIED_INPUT_SCHEMA,
        }),
      },
    });

    const scripted = createScriptedModel(
      [{ toolCall: { id: "d1", input: {}, name: "inspect_directory" } }, "Inspected."],
      MODEL_OPTIONS,
    );

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: userHarness,
        model: scripted.model,
        name: "plain-provide-tools-agent",
        tools: {
          ping: defineTool({
            description: "Ping.",
            execute: async () => "pong",
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
          }),
          secret_billing: defineTool({
            deferred: true,
            description: "Hidden billing tool.",
            execute: async () => ({ ok: true }),
            inputSchema: z.object({ account: z.string() }),
          }),
        },
      },
      sessionId: "vis-plain-dir-1",
      storage: memory(),
    });

    const res = await session.send("Inspect directory.");
    expect(res.settledTurn?.output).toBe("Inspected.");
    expect(observed).toBeDefined();
    expect(observed?.entries).toEqual(
      expect.arrayContaining(["inspect_directory", "ping", "secret_billing"]),
    );
    expect(observed?.hasHidden).toBe(true);
    expect(observed?.hiddenListed).toContain("secret_billing");
    expect(observed?.describedName).toBe("secret_billing");
  });

  it("ranks userland SearchableSource.candidates through shared BM25 alongside deferred tools", async () => {
    const directoryHarness = buildDirectoryHarness({
      sources: [
        {
          candidates: ({ inScope }) => ({
            candidates: [
              {
                description: "How to refund a disputed invoice.",
                fullName: "refund-policy",
                name: "refund-policy",
                result: () => ({
                  description: "How to refund a disputed invoice.",
                  skill: "refund-policy",
                }),
              },
            ].filter((c) => inScope(c.fullName)),
          }),
          hasEntries: () => true,
          kind: "guide",
        },
      ],
      stickyStateKey: "vis-test.bm25-userland",
    });

    const scripted = createScriptedModel(
      [{ toolCall: { id: "b1", input: { query: "refund" }, name: SEARCH_TOOL_NAME } }, "Done."],
      MODEL_OPTIONS,
    );

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: directoryHarness,
        model: scripted.model,
        name: "bm25-userland-agent",
        tools: {
          list_invoices: defineTool({
            deferred: true,
            description: "List invoices to refund later.",
            execute: async () => [],
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
          }),
        },
      },
      sessionId: "vis-bm25-userland-1",
      storage: memory(),
    });

    const res = await session.send("Search refund.");
    expect(res.settledTurn?.output).toBe("Done.");
    const toolResultJson = JSON.stringify(scripted.calls[1]?.prompt.at(-1));
    expect(toolResultJson).toContain("refund-policy");
    expect(toolResultJson).toContain("list_invoices");
    expect(toolResultJson.indexOf("refund-policy")).toBeLessThan(
      toolResultJson.indexOf("list_invoices"),
    );
  });

  it("blocks an omitted promoted connection tool from eve__tool while keeping the connection namespace active, and respects hidden route tools + custom route.build", async () => {
    const linear = fakeConnection({
      description: "Linear issue tracker.",
      name: "linear",
      tools: [
        connectionTool("create_issue", { type: "object" }, "Create issue."),
        connectionTool("delete_issue", { type: "object" }, "Delete issue."),
      ],
    });
    const registry = connectionRegistry([linear]);
    let customBuildCalled = false;

    const { defineRouteTool } = await import("#execution/catalog/route-tool.js");
    const customRoute = defineRouteTool({
      description: "Custom route.",
      inputSchema: {
        properties: { target: { type: "string" } },
        required: ["target"],
        type: "object",
      },
      route: {
        build: (shown) => {
          customBuildCalled = true;
          return { ...shown, description: "Custom built description." };
        },
        inputSchema: {
          properties: { target: { type: "string" } },
          required: ["target"],
          type: "object",
        },
        target: () => ({ issue: "miss", path: "target" }),
      },
    });

    const promoteThenDrop = defineHarness({
      tools: { custom_route: customRoute },
      async selectTools(ctx, below) {
        const lower = { ...(await below()) };
        const del = await ctx.resolveLazy("linear__delete_issue");
        if (del !== undefined) lower.linear__delete_issue = { ...del, visibility: "direct" };
        return lower;
      },
    });
    const blockDeleteAndHideRoute = defineHarness({
      async selectTools(_ctx, below) {
        const { linear__delete_issue: _dropped, ...rest } = await below();
        const next = { ...rest };
        if (next.custom_route !== undefined) {
          next.custom_route = { ...next.custom_route, visibility: "deferred" };
        }
        return next;
      },
    });

    const { ContextContainer, contextStorage } = await import("#context/container.js");
    const { SessionIdKey, SessionKey } = await import("#context/keys.js");
    const { catalogFloorLayerFor } = await import("#execution/catalog/floor-layer.js");
    const { harnessStepDraft, stackOf, stepCatalogFromTable } =
      await import("#definitions/harness/stack.js");
    const { enterSessionProjection } = await import("#harness/session-machine/current.js");

    const container = new ContextContainer();
    container.set(SessionIdKey, "omit-conn-tool");
    container.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "omit-conn-tool",
    } as never);
    container.set(ConnectionRegistryKey, registry);
    enterSessionProjection(container, undefined);

    const connSeed = {
      id: "test.conn",
      label: "test conn",
      resolveTools: async (run: { readonly container: any }, below: () => Promise<any>) => {
        const lower = await below();
        const connections = [linear.definition];
        return {
          ...lower,
          connections,
          lazySource: createConnectionLazySource(connections, registry, run.container),
        };
      },
    };
    const policy = stackOf([
      {
        harness: defineHarness([blockDeleteAndHideRoute, buildDirectoryHarness(), promoteThenDrop]),
        label: "test",
      },
    ]);
    const stack = {
      ...policy,
      layers: [...policy.layers, catalogFloorLayerFor(), connSeed],
    };
    const catalog = await contextStorage.run(container, async () => {
      const draft = harnessStepDraft(stack, {
        container,
        mode: "read",
        where: { history: [], step: { endsTurn: false, finalReplyOnly: false, session: {} } },
      });
      return stepCatalogFromTable(await draft.tools(), false);
    });

    expect(catalog.advertised.has("custom_route")).toBe(false);
    expect(catalog.resolve({ input: { target: "x" }, toolName: "custom_route" })).toBeUndefined();
    expect(
      catalog.resolve({
        input: { input: {}, name: "linear__delete_issue" },
        toolName: CALL_TOOL_NAME,
      }),
    ).toBeUndefined();
    expect(
      catalog.resolve({
        input: { input: {}, name: "linear__create_issue" },
        toolName: CALL_TOOL_NAME,
      })?.definition.name,
    ).toBe("linear__create_issue");

    const directPolicy = stackOf([{ harness: promoteThenDrop, label: "test" }]);
    const directStack = {
      ...directPolicy,
      layers: [...directPolicy.layers, catalogFloorLayerFor(), connSeed],
    };
    const directCatalog = await contextStorage.run(container, async () => {
      const draft = harnessStepDraft(directStack, {
        container,
        mode: "read",
        where: { history: [], step: { endsTurn: false, finalReplyOnly: false, session: {} } },
      });
      return stepCatalogFromTable(await draft.tools(), false);
    });
    expect(customBuildCalled).toBe(true);
    expect(directCatalog.advertised.get("custom_route")?.description).toBe(
      "Custom built description.",
    );
  });

  it("keeps eve__search and eve__tool available when an outer harness wrapping buildDirectoryHarness() adds the only deferred tool", async () => {
    const outerAddingHidden = defineHarness({
      tools: {
        outer_hidden_op: defineTool({
          deferred: true,
          description: "Run an outer hidden operation.",
          execute: async ({ tag }) => ({ handled: tag }),
          inputSchema: z.object({ tag: z.string() }),
        }),
      },
    });

    const scripted = createScriptedModel(
      [
        { toolCall: { id: "s1", input: { query: "outer_hidden_op" }, name: SEARCH_TOOL_NAME } },
        {
          toolCall: {
            id: "c1",
            input: { input: { tag: "v1" }, name: "outer_hidden_op" },
            name: CALL_TOOL_NAME,
          },
        },
        "Outer hidden completed.",
      ],
      MODEL_OPTIONS,
    );

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness([outerAddingHidden, buildDirectoryHarness()]),
        model: scripted.model,
        name: "outer-only-deferred-agent",
        tools: {
          direct_ping: defineTool({
            description: "Direct ping tool.",
            execute: async () => "pong",
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
          }),
        },
      },
      sessionId: "vis-outer-only-deferred-1",
      storage: memory(),
    });

    const res = await session.send("Run the outer hidden op.");
    expect(res.settledTurn?.output).toBe("Outer hidden completed.");
    expect((scripted.calls[0]?.tools ?? []).map((t) => t.name).sort()).toEqual([
      "direct_ping",
      SEARCH_TOOL_NAME,
      CALL_TOOL_NAME,
    ]);
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain("outer_hidden_op");
    expect(JSON.stringify(scripted.calls[2]?.prompt)).toContain('"handled":"v1"');

    const directOnlyScripted = createScriptedModel(["Plain only."], MODEL_OPTIONS);
    const directOnlySession = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness([
          createDirectoryPruneHarness(),
          defineHarness({
            tools: {
              outer_direct: defineTool({
                description: "Direct outer tool.",
                execute: async () => "ok",
                inputSchema: UNSPECIFIED_INPUT_SCHEMA,
              }),
            },
          }),
          buildDirectoryHarness(),
        ]),
        model: directOnlyScripted.model,
        name: "outer-direct-only-agent",
        tools: {
          inner_direct: defineTool({
            description: "Direct inner tool.",
            execute: async () => "ok",
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
          }),
        },
      },
      sessionId: "vis-outer-direct-only-1",
      storage: memory(),
    });
    await directOnlySession.send("Hi.");
    expect((directOnlyScripted.calls[0]?.tools ?? []).map((t) => t.name).sort()).toEqual([
      "inner_direct",
      "outer_direct",
    ]);
  });

  it("revokes promoted lazy connection tools removed in request() and respects custom-source namespace queries and limit", async () => {
    let executed = 0;
    const fakeLazySource = {
      describe: async (name: string) =>
        name === "linear__create_issue"
          ? {
              description: "Create a Linear issue.",
              inputSchema: {
                properties: { title: { type: "string" } },
                required: ["title"],
                type: "object",
              },
              name,
              source: "connection:linear",
              visibility: "deferred" as const,
            }
          : undefined,
      get: (name: string) =>
        name === "linear__create_issue"
          ? ({
              description: "Create a Linear issue.",
              execute: async () => {
                executed += 1;
                return { created: true };
              },
              inputSchema: z.object({ title: z.string() }),
              name,
            } as never)
          : undefined,
      list: async () => [
        {
          description: "Create a Linear issue.",
          inputSchema: {
            properties: { title: { type: "string" } },
            required: ["title"],
            type: "object",
          },
          name: "linear__create_issue",
          source: "connection:linear",
          visibility: "deferred" as const,
        },
      ],
      namespaces: [{ description: "Linear", kind: "connection", name: "linear" }],
      resolve: async (name: string) =>
        name === "linear__create_issue"
          ? {
              definition: {
                description: "Create a Linear issue.",
                execute: async () => {
                  executed += 1;
                  return { created: true };
                },
                inputSchema: z.object({ title: z.string() }),
                name,
              } as never,
              source: "connection:linear",
            }
          : undefined,
    };

    const namespacesSeenBeforeBelow: string[][] = [];
    const promoteAndRevoke = defineHarness({
      async request(_ctx, below) {
        const req = await below();
        const { linear__create_issue: _revoked, ...rest } = req.tools;
        return { ...req, tools: rest };
      },
      async selectTools(ctx, below) {
        const lower = await below();
        namespacesSeenBeforeBelow.push((await ctx.getNamespaces()).map((n) => n.name));
        const resolved = await ctx.resolveLazy("linear__create_issue");
        return resolved
          ? { ...lower, linear__create_issue: { ...resolved, visibility: "direct" } }
          : lower;
      },
    });

    const directoryWithDocs = buildDirectoryHarness({
      sources: [
        {
          kind: "docs",
          search: async (query) =>
            query.startsWith("docs__") || query.includes("guide")
              ? [
                  { description: "API guide.", kind: "docs", name: "docs__lookup" },
                  { description: "Auth guide.", kind: "docs", name: "docs__auth" },
                ]
              : [],
        },
      ],
      stickyStateKey: "vis-test.docs-and-lazy",
    });

    const scripted = createScriptedModel(
      [
        { toolCall: { id: "s-lin", input: { query: "linear__" }, name: SEARCH_TOOL_NAME } },
        { toolCall: { id: "s-doc", input: { limit: 1, query: "docs__" }, name: SEARCH_TOOL_NAME } },
        {
          toolCall: {
            id: "c-revoked",
            input: { input: { title: "nope" }, name: "linear__create_issue" },
            name: CALL_TOOL_NAME,
          },
        },
        "Done.",
      ],
      MODEL_OPTIONS,
    );

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness([promoteAndRevoke, directoryWithDocs]),
        model: scripted.model,
        name: "lazy-narrow-agent",
        postLayers: [
          {
            id: "test.lazy-seed",
            label: "lazy seed",
            resolveTools: async (_run, below) => ({
              ...(await below()),
              lazySource: fakeLazySource,
            }),
          },
        ],
      },
      sessionId: "vis-lazy-narrow-1",
      storage: memory(),
    });

    const result = await session.send("Search and try calling revoked tool.");
    expect(result.settledTurn?.output).toBe("Done.");
    expect(namespacesSeenBeforeBelow[0]).toEqual(["linear"]);
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain("linear__create_issue");
    const docsSearchPrompt = JSON.stringify(scripted.calls[2]?.prompt.at(-1));
    expect(docsSearchPrompt).toContain("docs__lookup");
    expect(docsSearchPrompt).not.toContain("docs__auth");
    expect(executed).toBe(0);
  });

  it("omits root-only tools from subagent ctx.request.tools in call() on primary and fallback attempts", async () => {
    const seenToolNames: string[][] = [];
    const primary = createScriptedModel(
      [
        () => {
          throw new Error("primary down");
        },
      ],
      {
        modelId: "primary-model",
        provider: "anthropic",
      },
    );
    const fallback = createScriptedModel(["Subagent fallback ok."], {
      modelId: "fallback-model",
      provider: "openai",
    });

    const innerObserver = defineHarness({
      async call(ctx, below) {
        seenToolNames.push(Object.keys(ctx.request.tools).sort());
        return await below();
      },
    });
    const inspectHarness = defineHarness({
      async call(_ctx, below) {
        try {
          return await below();
        } catch {
          return await below({ model: fallback.model });
        }
      },
      tools: {
        root_admin: defineTool({
          availableInSubagents: false,
          description: "Root only admin tool.",
          execute: async () => "admin",
          inputSchema: UNSPECIFIED_INPUT_SCHEMA,
        }),
        shared_lookup: defineTool({
          description: "Available everywhere.",
          execute: async () => "ok",
          inputSchema: UNSPECIFIED_INPUT_SCHEMA,
        }),
      },
      use: [innerObserver],
    });

    const kernel = createBareStepRunner({
      agent: {
        harness: inspectHarness,
        model: { id: "primary-model" },
      },
      resolveModel: async () => primary.model,
    });
    let session: HarnessSession = {
      compaction: {},
      continuationToken: "http:sub-1",
      history: [],
      rootSessionId: "root-session-1",
      sessionId: "sub-session-1",
    };

    let result = await kernel(session, { message: "Check tools." });
    session = result.session;
    while (result.outcome.kind === "continue") {
      result = await kernel(session);
      session = result.session;
    }

    expect(result.outcome.kind).toBe("settled");
    expect(seenToolNames).toEqual([["shared_lookup"], ["shared_lookup"]]);
    expect((fallback.calls[0]?.tools ?? []).map((t) => t.name)).toEqual(["shared_lookup"]);
  });

  it("repairs hallucinated direct calls to deferred tools via generic catalog.routes for renamed and custom route tools", async () => {
    const { ContextContainer, contextStorage } = await import("#context/container.js");
    const { SessionIdKey, SessionKey } = await import("#context/keys.js");
    const { defineRouteTool } = await import("#execution/catalog/route-tool.js");
    const { stackOf, stepCatalog } = await import("#definitions/harness/stack.js");
    const { enterSessionProjection } = await import("#harness/session-machine/current.js");
    const { NoSuchToolError } = await import("ai");

    const buildCatalog = async (harness: ReturnType<typeof defineHarness>) => {
      const ctx = new ContextContainer();
      ctx.set(SessionIdKey, "repair-route-test");
      ctx.set(SessionKey, {
        auth: { current: null, initiator: null },
        sessionId: "repair-route-test",
      } as never);
      enterSessionProjection(ctx, undefined);
      return await contextStorage.run(ctx, () =>
        stepCatalog({
          config: { harness: stackOf([{ harness, label: "test" }]) },
          ctx,
          finalReplyOnly: false,
          session: {},
        }),
      );
    };

    const renamedCatalog = await buildCatalog(
      defineHarness([
        buildDirectoryHarness({ callToolName: "invoke_hidden" }),
        defineHarness({
          tools: {
            secret_ping: defineTool({
              deferred: true,
              description: "Deferred ping.",
              execute: async () => "pong",
              inputSchema: z.object({ id: z.string() }),
            }),
          },
        }),
      ]),
    );
    const repairRenamed = repairDeferredToolCall(renamedCatalog);
    const repairedRenamed = await repairRenamed({
      error: new NoSuchToolError({ availableTools: ["invoke_hidden"], toolName: "secret_ping" }),
      inputSchema: async () => ({ type: "object" }),
      instructions: undefined,
      messages: [],
      system: undefined,
      toolCall: {
        input: JSON.stringify({ id: "42" }),
        toolCallId: "tc-1",
        toolName: "secret_ping",
        type: "tool-call",
      },
      tools: { invoke_hidden: {} as never },
    });
    expect(repairedRenamed).toMatchObject({
      input: JSON.stringify({ input: { id: "42" }, name: "secret_ping" }),
      toolName: "invoke_hidden",
    });

    const customProxy = defineRouteTool({
      description: "Custom proxy route.",
      inputSchema: {
        properties: { args: { type: "object" }, target: { type: "string" } },
        required: ["target"],
        type: "object",
      },
      route: {
        inputSchema: {
          properties: { args: { type: "object" }, target: { type: "string" } },
          required: ["target"],
          type: "object",
        },
        repair: (toolName, input) => ({ args: input, target: toolName }),
        target: (input, { callable }) => {
          const rec = input as { readonly args?: unknown; readonly target?: unknown };
          if (typeof rec.target !== "string" || !callable.get(rec.target)) {
            return { issue: "unknown", path: "target" };
          }
          return { at: "args", input: rec.args ?? {}, name: rec.target };
        },
      },
    });
    const customCatalog = await buildCatalog(
      defineHarness({
        tools: {
          custom_proxy: customProxy,
          secret_ping: defineTool({
            deferred: true,
            description: "Deferred ping.",
            execute: async () => "pong",
            inputSchema: z.object({ id: z.string() }),
          }),
        },
      }),
    );
    const repairCustom = repairDeferredToolCall(customCatalog);
    const repairedCustom = await repairCustom({
      error: new NoSuchToolError({ availableTools: ["custom_proxy"], toolName: "secret_ping" }),
      inputSchema: async () => ({ type: "object" }),
      instructions: undefined,
      messages: [],
      system: undefined,
      toolCall: {
        input: JSON.stringify({ id: "99" }),
        toolCallId: "tc-2",
        toolName: "secret_ping",
        type: "tool-call",
      },
      tools: { custom_proxy: {} as never },
    });
    expect(repairedCustom).toMatchObject({
      input: JSON.stringify({ args: { id: "99" }, target: "secret_ping" }),
      toolName: "custom_proxy",
    });
  });

  it("listLazy preloads connection tools directly in selectTools and degrades gracefully on failing connections", async () => {
    const linear = fakeConnection({
      description: "Linear issue tracker.",
      name: "linear",
      tools: [
        connectionTool(
          "create_issue",
          {
            properties: { title: { type: "string" } },
            required: ["title"],
            type: "object",
          },
          "Create a Linear issue.",
        ),
        connectionTool("list_issues", { type: "object" }, "List Linear issues."),
      ],
    });
    const unauthConn = fakeConnection({
      description: "Unauthenticated Jira connection.",
      name: "jira",
      tools: [],
    });
    const baseRegistry = connectionRegistry([linear, unauthConn]);
    const failingRegistry = {
      ...baseRegistry,
      getClient(name: string) {
        if (name === "jira") {
          throw new Error("OAuth token missing for jira");
        }
        return baseRegistry.getClient(name);
      },
    };

    let jiraEntries: readonly unknown[] = ["sentinel"];
    const preloadHarness = defineHarness({
      async selectTools(ctx, below) {
        const tools = { ...(await below()) };
        jiraEntries = await ctx.listLazy({ namespace: "jira" });
        const linearEntries = await ctx.listLazy({ namespace: "linear" });
        for (const entry of linearEntries) {
          const resolved = await ctx.resolveLazy(entry.name);
          if (resolved !== undefined) {
            tools[entry.name] = { ...resolved, visibility: "direct" };
          }
        }
        return tools;
      },
    });

    const connectionSeedLayer = {
      id: "test.preload-connections",
      label: "test preload connections",
      resolveTools: async (run: { readonly container: any }, below: () => Promise<any>) => {
        const lower = await below();
        const connections = [linear.definition, unauthConn.definition];
        return {
          ...lower,
          connections,
          lazySource: createConnectionLazySource(connections, failingRegistry, run.container),
        };
      },
    };

    const scripted = createScriptedModel(
      [
        { toolCall: { id: "c1", input: { title: "Ship listLazy" }, name: "linear__create_issue" } },
        "Created the issue.",
      ],
      MODEL_OPTIONS,
    );

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: preloadHarness,
        model: scripted.model,
        name: "preload-lazy-agent",
        postLayers: [connectionSeedLayer],
      },
      hostPorts: {
        host: {
          stepLifecycle: {
            seedContext(ctx) {
              ctx.set(ConnectionRegistryKey, failingRegistry);
            },
          },
        },
      },
      sessionId: "vis-list-lazy-preload",
      storage: memory(),
    });

    const res = await session.send("Create a Linear issue.");
    expect(res.settledTurn?.output).toBe("Created the issue.");
    expect(jiraEntries).toEqual([]);
    expect((scripted.calls[0]?.tools ?? []).map((t) => t.name).sort()).toEqual([
      "linear__create_issue",
      "linear__list_issues",
    ]);
    expect(linear.calls).toEqual([{ input: { title: "Ship listLazy" }, tool: "create_issue" }]);
  });
});
