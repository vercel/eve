import { describe, expect, it } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionIdKey, SessionKey } from "#context/keys.js";
import { buildDirectoryHarness } from "#execution/catalog/floor-layer.js";
import {
  buildAgentStack,
  parentModelLayerFor,
  settingsOf,
  type AgentPlan,
} from "./compiled-stack.js";
import { instructionsLayerFor } from "#execution/instructions/layer.js";
import { skillsLayerFor } from "#execution/skills/layer.js";
import { staticToolsLayer } from "./tools.js";
import { harnessObserverContext, toPublicTools } from "#definitions/harness/context.js";
import {
  harnessStepDraft,
  runRequestStage,
  stackOf,
  stepCatalogFromTable,
  type HarnessLayer,
} from "#definitions/harness/stack.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { CALL_TOOL_NAME, SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import {
  defineHarness,
  type HarnessMount,
  type HarnessAnnouncementInput,
  type HarnessRequest,
} from "#shared/harness-definition.js";
import { defineTool } from "#tools/definition.js";
import { UNSPECIFIED_INPUT_SCHEMA } from "#tools/schema.js";

const layer = (id: string, label = id): HarnessLayer => ({ id, label });

const ids = (plan: AgentPlan) => buildAgentStack(plan).layers.map(({ id }) => id);

describe("buildAgentStack", () => {
  it("places each kind of file among eve's runtime layers in outermost-first order", () => {
    const ordered = ids({
      connections: { dynamic: [layer("connection::github")], hasAny: true },
      hooks: [layer("hook:audit")],
      instructions: {
        dynamic: [layer("instructions:agent")],
        staticLayer: instructionsLayerFor(),
      },
      memory: [layer("memory:notes:recall")],
      model: { layers: [layer("eve.model"), layer("model:agent")], parent: parentModelLayerFor() },
      schedules: [layer("tool::schedule__digest")],
      skills: { dynamic: [layer("skill::triage")], staticLayer: skillsLayerFor() },
      subagents: [layer("subagent:subagents/research")],
      tools: { dynamic: [layer("tool::deploy")], staticLayer: staticToolsLayer },
    });
    expect(ordered[0]).toBe("eve.model.parent");
    expect(ordered[1]).toBe("harness:eve.directory.prune:17");
    expect(ordered[2]).toBe("harness:eve.directory:16");
    const floorStart = ordered.indexOf("eve.tools.runtime");
    expect(floorStart).toBeGreaterThan(2);
    expect(ordered.slice(3, floorStart).every((id) => id?.startsWith("harness:eve:"))).toBe(true);
    expect(ordered.slice(floorStart)).toEqual([
      "eve.tools.runtime",
      "eve.approvals",
      "eve.skills",
      "skill::triage",
      "eve.connections",
      "tool::schedule__digest",
      "tool::deploy",
      "memory:notes:recall",
      "subagent:subagents/research",
      "eve.tools",
      "connection::github",
      "instructions:agent",
      "eve.instructions",
      "model:agent",
      "eve.model",
      "hook:audit",
    ]);
  });

  it("drops default catalog discovery and advertises deferred tools directly under extends: false, while default composition defers them", async () => {
    const deferredTool: HarnessLayer = {
      id: "tool::deploy",
      label: "tool::deploy",
      resolveTools: async (_run, below) => {
        const table = await below();
        const entries = new Map(table.entries);
        entries.set("alpha", {
          definition: {
            description: "First ordinary tool.",
            execute: async () => "alpha",
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
            name: "alpha",
          },
          source: "tool:alpha",
        });
        entries.set("deploy", {
          definition: {
            deferred: true,
            description: "Deploy service.",
            execute: async () => "deployed",
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
            name: "deploy",
          },
          source: "tool:deploy",
        });
        entries.set("zeta", {
          definition: {
            description: "Last ordinary tool.",
            execute: async () => "zeta",
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
            name: "zeta",
          },
          source: "tool:zeta",
        });
        entries.set("root_admin", {
          definition: {
            deferred: true,
            description: "Root-only admin.",
            execute: async () => "admin",
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
            name: "root_admin",
            rootOnly: true,
          },
          source: "tool:root_admin",
        });
        return { ...table, entries };
      },
    };
    const buildFor = (harness?: HarnessMount) =>
      buildAgentStack({
        connections: { dynamic: [] },
        ...(harness !== undefined && { harness }),
        hooks: [],
        instructions: { dynamic: [] },
        memory: [],
        model: { layers: [] },
        schedules: [],
        skills: { dynamic: [] },
        subagents: [],
        tools: { dynamic: [deferredTool] },
      });
    const evaluate = async (
      stack: ReturnType<typeof buildAgentStack>,
      session: { readonly rootSessionId?: string } = {},
    ) => {
      const container = new ContextContainer();
      container.set(SessionIdKey, "compiled-stack-test");
      enterSessionProjection(container, undefined);
      const draft = harnessStepDraft(stack, {
        container,
        mode: "evaluate",
        where: {
          history: [],
          step: {
            endsTurn: false,
            finalReplyOnly: false,
            session,
          },
        },
      });
      return await contextStorage.run(container, async () => ({
        announcements: await draft.announcements(),
        catalog: stepCatalogFromTable(await draft.tools(), session.rootSessionId !== undefined),
      }));
    };

    const defaultStack = buildFor();
    const defaultEval = await evaluate(defaultStack);
    expect(defaultEval.catalog.advertised.has("deploy")).toBe(false);
    expect(defaultEval.catalog.deferred.has("deploy")).toBe(true);
    expect(defaultEval.catalog.advertised.has(SEARCH_TOOL_NAME)).toBe(true);
    expect(defaultEval.catalog.advertised.has(CALL_TOOL_NAME)).toBe(true);

    const standaloneStack = buildFor(false);
    const layerIds = standaloneStack.layers.map(({ id }) => id);
    expect(layerIds).not.toContain("eve.catalog");
    expect(layerIds).not.toContain("eve.attachments");
    expect(layerIds).not.toContain("eve.builtins");
    expect(layerIds).toContain("eve.tools.runtime");
    expect(layerIds).toContain("eve.approvals");

    const standaloneEval = await evaluate(standaloneStack, { rootSessionId: "root-1" });
    expect([...standaloneEval.catalog.advertised.keys()]).toEqual(["alpha", "deploy", "zeta"]);
    expect(standaloneEval.catalog.advertised.get("deploy")?.deferred).toBe(true);
    expect(standaloneEval.catalog.advertised.has("root_admin")).toBe(false);
    expect(standaloneEval.catalog.deferred.size).toBe(0);
    expect(standaloneEval.catalog.advertised.has(SEARCH_TOOL_NAME)).toBe(false);
    expect(standaloneEval.catalog.advertised.has(CALL_TOOL_NAME)).toBe(false);
    expect(
      standaloneEval.catalog.resolve({
        input: { input: {}, name: "deploy" },
        toolName: CALL_TOOL_NAME,
      }),
    ).toBeUndefined();
    expect(standaloneEval.announcements).toEqual({});

    const replacingWithToolsStack = buildFor({
      replace: defineHarness({ selectTools: async (_ctx, below) => await below() }),
    });
    const replacingWithToolsEval = await evaluate(replacingWithToolsStack, {
      rootSessionId: "root-1",
    });
    expect([...replacingWithToolsEval.catalog.advertised.keys()]).toEqual(["alpha", "zeta"]);
    expect([...replacingWithToolsEval.catalog.deferred.keys()]).toEqual(["deploy"]);
  });

  it("rebuilds rich StepCatalog when outer tools and tools() wrap toolCatalogHarness", async () => {
    const baseDeferred = defineTool({
      deferred: true,
      description: "Deferred base tool.",
      execute: async () => "base",
      inputSchema: UNSPECIFIED_INPUT_SCHEMA,
    });
    const kept = defineTool({
      description: "Original description.",
      execute: async () => "kept",
      inputSchema: UNSPECIFIED_INPUT_SCHEMA,
    });
    const dropped = defineTool({
      description: "Will be filtered out.",
      execute: async () => "dropped",
      inputSchema: UNSPECIFIED_INPUT_SCHEMA,
    });
    const providedExtra = defineTool({
      description: "Added by outer tools.",
      execute: async () => "extra",
      inputSchema: UNSPECIFIED_INPUT_SCHEMA,
    });
    const outerDeferred = defineTool({
      deferred: true,
      description: "Deferred tool added by outer tools.",
      execute: async () => "outer-deferred",
      inputSchema: UNSPECIFIED_INPUT_SCHEMA,
    });
    const inner = defineHarness({
      tools: { base_deferred: baseDeferred, dropped, kept },
    });
    const cataloged = defineHarness([
      defineHarness({
        tools: { extra_tool: providedExtra, outer_deferred: outerDeferred },
        selectTools: async (_ctx, below) => {
          const lower = await below();
          const { dropped: _removed, ...rest } = lower;
          return {
            ...rest,
            kept: {
              ...rest.kept!,
              description: "Updated description.",
              visibility: "deferred",
            },
          };
        },
      }),
      buildDirectoryHarness(),
      inner,
    ]);
    const container = new ContextContainer();
    container.set(SessionIdKey, "catalog-rebuild");
    container.setVirtualContext(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "catalog-rebuild",
    } as never);
    enterSessionProjection(container, undefined);
    const stack = stackOf([{ harness: cataloged, label: "test" }]);
    const draft = harnessStepDraft(stack, {
      container,
      mode: "read",
      where: {
        history: [],
        step: { endsTurn: false, finalReplyOnly: false, session: {} },
      },
    });
    const table = await draft.tools();
    const catalog = stepCatalogFromTable(table, false);

    expect(catalog.advertised.has("extra_tool")).toBe(true);
    expect(catalog.advertised.has("dropped")).toBe(false);
    expect(catalog.callable.entries.has("dropped")).toBe(false);
    expect(catalog.advertised.has("kept")).toBe(false);
    expect(catalog.deferred.get("kept")?.description).toBe("Updated description.");
    expect(catalog.deferred.has("base_deferred")).toBe(true);
    expect(catalog.deferred.has("outer_deferred")).toBe(true);
    expect(catalog.advertised.has(SEARCH_TOOL_NAME)).toBe(true);
    expect(catalog.advertised.has(CALL_TOOL_NAME)).toBe(true);
    expect(
      catalog.resolve({ input: { input: {}, name: "kept" }, toolName: CALL_TOOL_NAME })?.definition
        .name,
    ).toBe("kept");
    expect(
      catalog.resolve({ input: { input: {}, name: "outer_deferred" }, toolName: CALL_TOOL_NAME })
        ?.definition.name,
    ).toBe("outer_deferred");
    const searchResult = (await contextStorage.run(container, () =>
      catalog.advertised.get(SEARCH_TOOL_NAME)!.execute!(
        { query: "outer_deferred" },
        { messages: [], toolCallId: "search-0", toolDirectory: catalog.directory },
      ),
    )) as {
      readonly results: readonly { readonly tool?: string }[];
    };
    expect(searchResult.results.map((r) => r.tool)).toContain("outer_deferred");
  });

  it.each([
    { innerDeferred: true, label: "with existing inner deferred tools" },
    { innerDeferred: false, label: "when inner layers had no deferred tools" },
  ])(
    "refreshes search and call helpers when an outer harness provides a deferred tool ($label)",
    async ({ innerDeferred }) => {
      const inner = defineHarness({
        tools: innerDeferred
          ? {
              inner_deferred: defineTool({
                deferred: true,
                description: "Inner deferred tool.",
                execute: async () => "inner",
                inputSchema: UNSPECIFIED_INPUT_SCHEMA,
              }),
            }
          : {
              plain: defineTool({
                description: "Plain tool.",
                execute: async () => "plain",
                inputSchema: UNSPECIFIED_INPUT_SCHEMA,
              }),
            },
      });
      const outer = defineHarness({
        tools: {
          outer_secret: defineTool({
            deferred: true,
            description: "Outer deferred capability.",
            execute: async () => "from-outer",
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
          }),
        },
      });
      const container = new ContextContainer();
      container.set(SessionIdKey, `outer-deferred-${String(innerDeferred)}`);
      container.set(SessionKey, {
        auth: { current: null, initiator: null },
        sessionId: `outer-deferred-${String(innerDeferred)}`,
        turn: { id: "turn_0", sequence: 0 },
      });
      enterSessionProjection(container, undefined);
      const stack = stackOf([
        {
          harness: defineHarness([outer, buildDirectoryHarness(), inner]),
          label: "test",
        },
      ]);
      const draft = harnessStepDraft(stack, {
        container,
        mode: "read",
        where: {
          history: [],
          step: { endsTurn: false, finalReplyOnly: false, session: {} },
        },
      });
      const catalog = stepCatalogFromTable(await draft.tools(), false);

      expect(catalog.advertised.has("outer_secret")).toBe(false);
      expect(catalog.deferred.has("outer_secret")).toBe(true);
      const searchTool = catalog.advertised.get(SEARCH_TOOL_NAME);
      const callTool = catalog.advertised.get(CALL_TOOL_NAME);
      expect(searchTool).toBeDefined();
      expect(callTool).toBeDefined();

      const searchResult = (await searchTool!.execute!(
        { query: "outer_secret" },
        { ctx: container, messages: [], toolCallId: "search-1", toolDirectory: catalog.directory },
      )) as { readonly results: readonly { readonly tool?: string }[] };
      expect(searchResult.results.some((entry) => entry.tool === "outer_secret")).toBe(true);

      expect(
        catalog.resolve({ input: { input: {}, name: "outer_secret" }, toolName: CALL_TOOL_NAME })
          ?.definition.name,
      ).toBe("outer_secret");
      const invoked = await contextStorage.run(container, () =>
        callTool!.execute!(
          { input: {}, name: "outer_secret" },
          { ctx: container, messages: [], toolCallId: "call-1" },
        ),
      );
      expect(invoked).toBe("from-outer");
    },
  );

  it("keeps catalog request announcements attempt-local when two drafts share a session", async () => {
    const sharedCatalog = buildDirectoryHarness();
    const makeStack = (namespace: string) =>
      stackOf([
        {
          harness: defineHarness([
            sharedCatalog,
            defineHarness({
              tools: {
                [`${namespace}__run`]: defineTool({
                  deferred: true,
                  description: `Run ${namespace}.`,
                  execute: async () => namespace,
                  inputSchema: UNSPECIFIED_INPUT_SCHEMA,
                }),
              },
            }),
          ]),
          label: namespace,
        },
      ]);

    const container = new ContextContainer();
    container.set(SessionIdKey, "shared-session");
    enterSessionProjection(container, undefined);
    const stackAlpha = makeStack("alpha");
    const stackBeta = makeStack("beta");

    const draftAlpha = harnessStepDraft(stackAlpha, {
      container,
      mode: "read",
      where: { history: [], step: { endsTurn: false, finalReplyOnly: false, session: {} } },
    });
    const draftBeta = harnessStepDraft(stackBeta, {
      container,
      mode: "read",
      where: { history: [], step: { endsTurn: false, finalReplyOnly: false, session: {} } },
    });

    const tableAlpha = await draftAlpha.tools();
    const tableBeta = await draftBeta.tools();

    const collectRendered = async (
      stack: ReturnType<typeof makeStack>,
      toolTable: Awaited<ReturnType<typeof draftAlpha.tools>>,
    ) => {
      const pending: HarnessAnnouncementInput[] = [];
      const catalog = stepCatalogFromTable(toolTable, false);
      const tools = toPublicTools(toolTable);
      const baseRequest: HarnessRequest = { instructions: [], messages: [], tools };
      const shaped = await runRequestStage(
        stack,
        () => ({
          ...harnessObserverContext(container, { history: [] }),
          announce: (entry) => {
            pending.push(entry);
          },
          attempt: 1,
          getToolDirectory: async () => catalog.directory,
          model: { id: "test-model" },
          purpose: "turn",
          step: 0,
        }),
        async () => baseRequest,
      );
      return pending
        .map((entry) => (typeof entry === "function" ? entry(shaped) : entry))
        .filter((entry) => entry !== undefined)
        .map((entry) => entry.render(undefined))
        .filter((text): text is string => text !== undefined);
    };

    const alphaRendered = await collectRendered(stackAlpha, tableAlpha);
    const betaRendered = await collectRendered(stackBeta, tableBeta);

    expect(alphaRendered.join("\n")).toContain("alpha");
    expect(alphaRendered.join("\n")).not.toContain("beta");
    expect(betaRendered.join("\n")).toContain("beta");
    expect(betaRendered.join("\n")).not.toContain("alpha");
  });
});

describe("settingsOf", () => {
  it("reads the usage limit once, when a turn first asks, and turns `false` off", async () => {
    let reads = 0;
    const settings = settingsOf({
      sessionUsage: () => {
        reads += 1;
        return false;
      },
    });
    expect(reads).toBe(0);
    const resolved = settings.limits?.sessionUsage;
    expect(typeof resolved).toBe("function");
    expect((resolved as (u: never) => boolean)({} as never)).toBe(false);
    expect(settings.limits?.sessionUsage).toBe(resolved);
    expect(reads).toBe(1);
  });
});
