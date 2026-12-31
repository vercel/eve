import { jsonSchema } from "ai";
import { describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { ConnectionRegistryKey } from "#context/keys.js";
import { buildAgentStack } from "#compiler/stack/compiled-stack.js";
import { defineState } from "#definitions/authoring/state.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { captureLogRecords } from "#testing/log-records.js";
import { extractCausalDag, VirtualClock } from "#testing/perf-invariants.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import {
  fromPublicTools,
  mergeProvidedTools,
  partsOf,
  sectionsOf,
  toPublicTools,
} from "#definitions/harness/context.js";
import { staticToolsLayer, withCompiledStaticTools } from "#compiler/stack/tools.js";
import {
  buildCoreStepCatalog,
  DefinitionFailedError,
  resolveStep,
  harnessStepDraft,
  hasStage,
  runCallStage,
  runHarnessObservers,
  runRequestStage,
  section,
  SECTION_ORDER,
  stackOf,
  stepCatalogFromTable,
  chooseModel,
  stepModel,
  type HarnessLayer,
  type LazyToolSource,
  type ToolTable,
} from "#definitions/harness/stack.js";
import { toInputSchema } from "#tools/schema.js";
import {
  buildDirectoryHarness,
  announcementsFromDirectory,
} from "#execution/catalog/directory-harness.js";
import { defineRouteTool } from "#execution/catalog/route-tool.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import { harnessObserverContext } from "#definitions/harness/context.js";
import {
  connectionRegistry,
  connectionTool,
  fakeConnection,
  catalogAgent,
  inlineTool,
  nativeCatalog,
  toolMap,
} from "#testing/catalog-fixtures.js";
import { CALL_TOOL_NAME, SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { withPublished } from "#testing/session-machine.js";
import {
  activeStagesOf,
  defineHarness,
  EMPTY_TOOL_DIRECTORY,
  HARNESS_STAGE,
  normalizeInstructionsInput,
  type HarnessRequestContext,
  type InstructionBlock,
} from "#shared/harness-definition.js";
import { defineTool } from "#tools/definition.js";

describe("defineHarness and stack composition", () => {
  it("flattens nested harnesses and rejects unknown stages", () => {
    const inner = defineHarness({ instructions: "Inner." });
    const outer = defineHarness([{ instructions: "Outer." }, inner]);
    expect(outer.layers).toHaveLength(2);
    expect(activeStagesOf(outer)).toBe(HARNESS_STAGE.instructions);

    expect(() => defineHarness({ bogus: true } as never)).toThrow('no "bogus" stage');
    expect(() => defineHarness({ extends: false } as never)).toThrow('no "extends" stage');
  });

  it("accepts only the valid stages and stage values of the right type", () => {
    const valid = defineHarness({
      call: async (_ctx, below) => await below(),
      instructions: "Hi.",
      tools: {
        ping: defineTool({
          description: "Ping.",
          execute: async () => "pong",
          inputSchema: {},
        }),
      },
      selectTools: async (_ctx, below) => await below(),
    });
    expect(valid.layers).toHaveLength(1);
    expect(activeStagesOf(valid)).toBe(
      HARNESS_STAGE.call |
        HARNESS_STAGE.instructions |
        HARNESS_STAGE.tools |
        HARNESS_STAGE.selectTools,
    );

    for (const removed of ["context", "intake", "name", "disable", "extends"]) {
      expect(() => defineHarness({ [removed]: async () => ({}) } as never)).toThrow(
        `no "${removed}" stage`,
      );
    }
    expect(() => defineHarness({ next: "settle" } as never)).toThrow(
      'Harness layer "next" must be of type function; got string.',
    );
    expect(() => defineHarness({ selectTools: {} } as never)).toThrow(
      'Harness layer "selectTools" must be of type function; got object.',
    );
    expect(() => defineHarness({ tools: { bad: { description: "x" } } } as never)).toThrow(
      'Harness layer "tools.bad" must be a defineTool() or webSearch() definition.',
    );
    expect(() => defineHarness({ instructions: 3 } as never)).toThrow(
      'Harness layer "instructions" must be of type function, string, or array; got number.',
    );
    expect(() => defineHarness({ on: null } as never)).toThrow(
      'Harness layer "on" must be of type object; got null.',
    );
  });

  it("runs stages outermost first, memoizes below(), and fast-paths untouched stages via activeStages", async () => {
    const empty = stackOf([]);
    const baseReq = {
      instructions: [{ text: "base" }],
      messages: [{ content: "hi", role: "user" as const }],
      tools: {},
    };
    const makeCtx = vi.fn((): HarnessRequestContext => ({
      announce: () => {},
      attempt: 1,
      channel: { kind: "unknown", metadata: {} },
      getHistory: async () => [],
      getTasks: async () => undefined,
      getToolDirectory: async () => EMPTY_TOOL_DIRECTORY,
      input: "",
      model: { id: "openai/gpt-5.4" },
      now: new Date(0),
      purpose: "turn",
      session: { id: "s-req" } as never,
      step: 1,
      turn: null,
      view: {} as never,
    }));
    const bottom = vi.fn(async () => baseReq);
    expect(hasStage(empty, "request")).toBe(false);
    expect(await runRequestStage(empty, makeCtx, bottom)).toBe(baseReq);
    expect(makeCtx).not.toHaveBeenCalled();

    let innerCalls = 0;
    const stack = stackOf([
      {
        harness: defineHarness([
          {
            request: async (_ctx, below) => {
              const first = await below();
              const second = await below();
              expect(second).toBe(first);
              return { ...first, instructions: [...first.instructions, { text: "outer" }] };
            },
          },
          {
            request: async (_ctx, below) => {
              innerCalls += 1;
              const lower = await below();
              return { ...lower, instructions: [...lower.instructions, { text: "mid" }] };
            },
          },
        ]),
        label: "agent.ts",
      },
    ]);
    expect(hasStage(stack, "request")).toBe(true);
    expect(hasStage(stack, "instructions")).toBe(false);
    const shaped = await runRequestStage(stack, makeCtx, async () => baseReq);
    expect(shaped.instructions).toEqual([{ text: "base" }, { text: "mid" }, { text: "outer" }]);
    expect(innerCalls).toBe(1);
    expect(makeCtx).toHaveBeenCalledTimes(1);
  });

  it("drops implicit defaults under replaceDefaults / HarnessMount { replace } and false", () => {
    const concise = defineHarness({ instructions: "Concise." });
    const standalone = defineHarness({
      instructions: "Only.",
      use: [concise],
    });
    const companyPolicy = defineHarness({ instructions: "Company." });
    const validNested = defineHarness({ use: [companyPolicy, standalone] });
    expect(validNested.layers).toHaveLength(1);

    const stack = stackOf(
      [
        { harness: validNested, label: "agent.ts" },
        { harness: defineHarness({ instructions: "Ignored." }), implicit: true, label: "eve" },
      ],
      undefined,
      { replaceDefaults: true },
    );
    expect(stack.naked).toBe(true);
    expect(stack.layers).toHaveLength(3);

    const ids = buildAgentStack({
      connections: { dynamic: [], hasAny: true },
      harness: { replace: validNested },
      hooks: [],
      id: "agent.ts",
      instructions: { dynamic: [], static: [] },
      memory: [],
      model: { layers: [] },
      schedules: [],
      skills: { dynamic: [] },
      subagents: [],
      tools: { dynamic: [], staticLayer: staticToolsLayer },
    }).layers.map((layer) => layer.id);
    expect(ids).toContain("eve.instructions");
    expect(ids).not.toContain("eve.workspace");
    expect(ids).not.toContain("eve.builtins");
    expect(ids).toContain("eve.tools");
    expect(ids).toContain("eve.connections");
    expect(ids).toContain("eve.approvals");
    expect(ids).not.toContain("eve.catalog");
  });

  it("flows agent-authored static tools into below() under { replace } while excluding framework tools", async () => {
    let seenBelow: readonly string[] = [];
    const container = new ContextContainer();
    container.set(SessionIdKey, "s-naked-tools");
    container.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "s-naked-tools",
    } as never);
    enterSessionProjection(container, undefined);
    const fullStack = buildAgentStack({
      connections: { dynamic: [] },
      harness: {
        replace: defineHarness({
          selectTools: async (_ctx, below) => {
            const lower = await below();
            seenBelow = Object.keys(lower);
            return lower;
          },
        }),
      },
      hooks: [],
      id: "agent.ts",
      instructions: { dynamic: [] },
      memory: [],
      model: { layers: [] },
      schedules: [],
      skills: { dynamic: [] },
      subagents: [],
      tools: { dynamic: [], staticLayer: staticToolsLayer },
    });
    const draft = harnessStepDraft(
      withCompiledStaticTools(
        fullStack,
        toolMap(inlineTool("authored_lookup"), inlineTool("bash", { frameworkTool: true })),
      ),
      {
        container,
        mode: "read",
        where: {
          history: [],
          step: {
            endsTurn: true,
            finalReplyOnly: false,
            session: {},
          },
        },
      },
    );
    const table = await draft.tools();
    expect(seenBelow).toEqual(["authored_lookup", "bash"]);
    expect([...table.entries.keys()]).toEqual(["authored_lookup", "bash"]);
  });

  it("wires defaultCoreHarness into createCoreAgent() and lets callers wrap with call() or opt out via harness: false", async () => {
    const core = createCoreAgent({ model: "openai/gpt-5.4" });
    const stack = core.harness;
    expect(hasStage(stack, "call")).toBe(true);
    expect(hasStage(stack, "compact")).toBe(true);
    expect(hasStage(stack, "next")).toBe(true);
    expect(hasStage(stack, "request")).toBe(true);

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
    const customStack = customized.harness;
    await contextStorage.run(new ContextContainer(), () =>
      runCallStage(
        customStack,
        {
          compact: async () => false,
          getEstimatedInputTokens: async () => undefined,
          getTasks: async () => undefined,
          hasEmittedOutput: false,
          model: { id: "openai/gpt-5.4" },
          purpose: "turn",
          request: { instructions: [], messages: [], tools: {} },
          rewriteHistory: () => {},
          sessionId: "s-custom",
          step: 0,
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
      harness: false,
      model: "openai/gpt-5.4",
    });
    const nakedStack = nakedCore.harness;
    expect(nakedStack.naked).toBe(true);
    expect(hasStage(nakedStack, "call")).toBe(false);
    expect(nakedCore.tools.has("ask_question")).toBe(false);
    expect(nakedCore.tools.has("sleep")).toBe(false);

    const noToolsCore = createCoreAgent({
      defaultTools: false,
      model: "openai/gpt-5.4",
    });
    expect(hasStage(noToolsCore.harness, "call")).toBe(true);
    expect(hasStage(noToolsCore.harness, "compact")).toBe(true);
    expect(noToolsCore.tools.size).toBe(0);
    expect(hasStage(nakedStack, "compact")).toBe(false);
    expect(hasStage(nakedStack, "next")).toBe(false);
    expect(hasStage(nakedStack, "request")).toBe(false);
    expect(nakedStack.layers.map((l) => l.id)).toContain("eve.tools");
  });

  it("launches model, tools, instructions, and turnContext concurrently while resolving demand-driven getters", async () => {
    const order: string[] = [];
    const observed: {
      instructionsModel?: string;
      instructionsTools?: readonly string[];
      toolsModel?: string;
    } = {};

    const stack = stackOf([
      {
        harness: defineHarness({
          turnContext: async (_ctx, below) => {
            order.push("turnContext");
            return [...(await below()), { content: "Anchored.", role: "user" }];
          },
          instructions: async (ctx, below) => {
            const [lower, model, tools] = await Promise.all([
              below(),
              ctx.getModel(),
              ctx.getTools(),
            ]);
            order.push("instructions");
            observed.instructionsModel = model?.id;
            observed.instructionsTools = Object.keys(tools);
            return [...lower, "Rule one."];
          },
          model: () => {
            order.push("model");
            return "openai/gpt-5.4-mini";
          },
          tools: {
            alpha: defineTool({
              description: "Alpha tool.",
              execute: async () => "ok",
              inputSchema: {},
            }),
          },
          selectTools: async (ctx, below) => {
            const [lower, model] = await Promise.all([below(), ctx.getModel()]);
            observed.toolsModel = model?.id;
            order.push(`tools:${model?.id ?? "none"}`);
            return lower;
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
      config: { harness: stack },
      ctx: container,
      finalReplyOnly: false,
      session: { rootSessionId: "s-dag" },
    };

    const { turnContext } = await resolveStep(step, { evaluate: { conversation: [] } });

    expect(order).toContain("model");
    expect(order).toContain("tools:openai/gpt-5.4-mini");
    expect(order).toContain("instructions");
    expect(order).toContain("turnContext");
    expect(order.indexOf("model")).toBeLessThan(order.indexOf("tools:openai/gpt-5.4-mini"));
    expect(order.indexOf("tools:openai/gpt-5.4-mini")).toBeLessThan(order.indexOf("instructions"));
    expect(turnContext).toEqual([{ content: "Anchored.", role: "user" }]);
    expect(observed).toEqual({
      instructionsModel: "openai/gpt-5.4-mini",
      instructionsTools: ["alpha"],
      toolsModel: "openai/gpt-5.4-mini",
    });
  });

  it("keeps outer string instructions and tools outside inner function layers", async () => {
    const seenByInner: { instructions?: readonly InstructionBlock[]; tools?: readonly string[] } =
      {};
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
            selectTools: async (_ctx, below) => {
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
    expect(partsOf(await draft.system())).toEqual([{ text: "Outer." }]);
    expect([...(await draft.tools()).entries.keys()]).toEqual(["outer_tool"]);
    expect(seenByInner).toEqual({ instructions: [], tools: [] });
  });

  it("does not evaluate inner tools or instructions layers when outer does not call below()", async () => {
    const stack = stackOf([
      {
        harness: defineHarness([
          {
            instructions: () => ["Only outer."],
            selectTools: () => ({}),
          },
          {
            instructions: () => {
              throw new Error("inner instructions should not run");
            },
            selectTools: () => {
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
    expect(partsOf(await draft.system())).toEqual([{ text: "Only outer." }]);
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

    const reordered = sectionsOf(
      original,
      [{ cacheControl: true, text: "Approval note" }, "Base prompt", "Added"],
      "harness",
    );
    expect(reordered.map((entry) => [entry.part, entry.text, entry.cacheControl])).toEqual([
      ["own", "Approval note", true],
      ["base", "Base prompt", undefined],
      ["base", "Added", undefined],
    ]);
    expect(partsOf(reordered)).toEqual([
      { text: "Base prompt" },
      { text: "Added" },
      { cacheControl: true, text: "Approval note" },
    ]);
  });

  it("normalizes InstructionsInput, omits empty blocks, preserves cacheControl through static and callback layers, and rejects invalid blocks", async () => {
    expect(normalizeInstructionsInput("")).toEqual([]);
    expect(normalizeInstructionsInput("Plain.")).toEqual([{ text: "Plain." }]);
    expect(
      normalizeInstructionsInput([
        "",
        "First.",
        { cacheControl: true, text: "" },
        { cacheControl: true, text: "Cached." },
        { text: "Last." },
      ]),
    ).toEqual([{ text: "First." }, { cacheControl: true, text: "Cached." }, { text: "Last." }]);

    expect(() => normalizeInstructionsInput([123] as never, "policy")).toThrow(/policy\[0\]/);
    expect(() => normalizeInstructionsInput([{ text: 123 }] as never, "policy")).toThrow(
      /policy\[0\]\.text/,
    );
    expect(() =>
      normalizeInstructionsInput([{ cacheControl: false, text: "x" }] as never, "policy"),
    ).toThrow(/policy\[0\]\.cacheControl/);
    expect(() =>
      defineHarness({ instructions: [{ cacheControl: false, text: "x" }] as never }),
    ).toThrow(/instructions"\[0\]\.cacheControl/);

    const stack = stackOf([
      {
        harness: defineHarness([
          {
            instructions: ["", { cacheControl: true, text: "Static cached." }, "Static tail."],
          },
          {
            instructions: async (_ctx, below) => [
              ...(await below()),
              { cacheControl: true, text: "Dynamic cached." },
            ],
          },
        ]),
        label: "agent.ts",
      },
    ]);
    const container = new ContextContainer();
    container.set(SessionIdKey, "s-blocks");
    container.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "s-blocks",
    } as never);
    enterSessionProjection(container, undefined);
    const draft = harnessStepDraft(stack, {
      container,
      mode: "read",
      where: { history: [] },
    });
    expect(partsOf(await draft.system())).toEqual([
      { cacheControl: true, text: "Dynamic cached." },
      { cacheControl: true, text: "Static cached." },
      { text: "Static tail." },
    ]);
  });

  it("composes contiguous static framework base sections into one logical block before public layers without merging dynamic own parts or authored arrays", () => {
    const framework = [
      section("eve.instructions", "Agent prompt.", {
        order: SECTION_ORDER.instructions,
        staticPrefix: true,
      }),
      section("eve.workspace", "Workspace info.", {
        order: SECTION_ORDER.workspace,
        staticPrefix: true,
      }),
      section("eve.skills", "Skills catalog.", {
        order: SECTION_ORDER.skills,
        staticPrefix: true,
      }),
      section("dyn.note", "Dynamic own note.", {
        order: SECTION_ORDER.dynamicInstructions,
        part: "own",
      }),
      section("eve.approvals", "Approval note.", {
        order: SECTION_ORDER.approvals,
        part: "own",
      }),
    ];

    expect(partsOf(framework)).toEqual([
      { text: "Agent prompt.\n\nWorkspace info.\n\nSkills catalog." },
      { text: "Dynamic own note." },
      { text: "Approval note." },
    ]);

    const appended = sectionsOf(
      framework,
      [...partsOf(framework), "User block 1.", { cacheControl: true, text: "User block 2." }],
      "policy",
    );
    expect(partsOf(appended)).toEqual([
      { text: "Agent prompt.\n\nWorkspace info.\n\nSkills catalog." },
      { text: "User block 1." },
      { cacheControl: true, text: "User block 2." },
      { text: "Dynamic own note." },
      { text: "Approval note." },
    ]);

    const replaced = sectionsOf(framework, ["Authored A.", "Authored B."], "policy");
    expect(partsOf(replaced)).toEqual([{ text: "Authored A." }, { text: "Authored B." }]);

    const editedOwn = sectionsOf(
      framework,
      [partsOf(framework)[0]!, "Edited dynamic.", "Approval note."],
      "policy",
    );
    expect(editedOwn[1]?.part).toBe("own");
    expect(editedOwn[1]?.key).toBe("dyn.note");
  });
});

describe("runRequestStage", () => {
  const makeRequestCtx = (): HarnessRequestContext => ({
    announce: () => {},
    attempt: 1,
    channel: { kind: "unknown", metadata: {} },
    getHistory: async () => [],
    getTasks: async () => undefined,
    getToolDirectory: async () => EMPTY_TOOL_DIRECTORY,
    input: "",
    model: { id: "openai/gpt-5.4" },
    now: new Date(0),
    purpose: "turn",
    session: { id: "s-req" } as never,
    step: 1,
    turn: null,
    view: {} as never,
  });

  const baseRequest = async () => ({
    instructions: [{ text: "Base." }],
    messages: [{ content: "hi", role: "user" as const }],
    tools: {},
  });

  it("normalizes instructions and validates layer output with DefinitionFailedError, field, and message/part index while enforcing read-only state", async () => {
    const reqState = defineState("wave1b-run-request-stage", () => 0);
    const ctx = new ContextContainer();

    const passThroughStack = stackOf([
      {
        harness: defineHarness({
          request: async (_ctx, below) => await below(),
        }),
        label: "pass.ts",
      },
    ]);
    const untouched = await baseRequest();
    expect(await runRequestStage(passThroughStack, makeRequestCtx, async () => untouched)).toBe(
      untouched,
    );

    const normalizeStack = stackOf([
      {
        harness: defineHarness({
          request: async (_ctx, below) =>
            ({
              ...(await below()),
              instructions: ["", "Normalized.", { cacheControl: true, text: "Pinned." }],
            }) as never,
        }),
        label: "norm.ts",
      },
    ]);
    const normalized = await runRequestStage(normalizeStack, makeRequestCtx, baseRequest);
    expect(normalized.instructions).toEqual([
      { text: "Normalized." },
      { cacheControl: true, text: "Pinned." },
    ]);

    const modelSwapStack = stackOf([
      {
        harness: defineHarness({
          request: async (_ctx, below) => ({ ...(await below()), model: "other" }) as never,
        }),
        label: "swap.ts",
      },
    ]);
    await expect(runRequestStage(modelSwapStack, makeRequestCtx, baseRequest)).rejects.toThrow(
      DefinitionFailedError,
    );
    await expect(runRequestStage(modelSwapStack, makeRequestCtx, baseRequest)).rejects.toThrow(
      /swap\.ts.*cannot set "model"/,
    );

    const badPartStack = stackOf([
      {
        harness: defineHarness({
          request: async (_ctx, below) => ({
            ...(await below()),
            messages: [
              { content: "ok", role: "user" },
              {
                content: [
                  { text: "ok", type: "text" },
                  { text: 42, type: "text" },
                ] as never,
                role: "assistant",
              },
            ],
          }),
        }),
        label: "bad-part.ts",
      },
    ]);
    await expect(runRequestStage(badPartStack, makeRequestCtx, baseRequest)).rejects.toThrow(
      /bad-part\.ts.*messages\[1\]\.content\[1\]\.text/,
    );

    const badToolRoleStack = stackOf([
      {
        harness: defineHarness({
          request: async (_ctx, below) => ({
            ...(await below()),
            messages: [{ content: [{ text: "nope", type: "text" }] as never, role: "tool" }],
          }),
        }),
        label: "tool-role.ts",
      },
    ]);
    await expect(runRequestStage(badToolRoleStack, makeRequestCtx, baseRequest)).rejects.toThrow(
      /tool-role\.ts.*messages\[0\]\.content\[0\]\.type.*role "tool"/,
    );

    const badFileSourceStack = stackOf([
      {
        harness: defineHarness({
          request: async (_ctx, below) => ({
            ...(await below()),
            messages: [
              {
                content: [
                  { mediaType: "image/png", source: { kind: "bogus" }, type: "file" },
                ] as never,
                role: "user",
              },
            ],
          }),
        }),
        label: "bad-source.ts",
      },
    ]);
    await expect(runRequestStage(badFileSourceStack, makeRequestCtx, baseRequest)).rejects.toThrow(
      /bad-source\.ts.*messages\[0\]\.content\[0\]\.source\.kind/,
    );

    const badNestedOutputStack = stackOf([
      {
        harness: defineHarness({
          request: async (_ctx, below) => ({
            ...(await below()),
            messages: [
              {
                content: [
                  {
                    callId: "c1",
                    output: [{ mediaType: "image/png", source: { kind: "url" }, type: "file" }],
                    outputKind: "content",
                    toolName: "snap",
                    type: "tool-result",
                  },
                ] as never,
                role: "tool",
              },
            ],
          }),
        }),
        label: "bad-nested.ts",
      },
    ]);
    await expect(
      runRequestStage(badNestedOutputStack, makeRequestCtx, baseRequest),
    ).rejects.toThrow(/bad-nested\.ts.*messages\[0\]\.content\[0\]\.output\[0\]\.source\.url/);

    const writeStateStack = stackOf([
      {
        harness: defineHarness({
          request: async (_ctx, below) => {
            reqState.update((n) => n + 1);
            return await below();
          },
        }),
        label: "write.ts",
      },
    ]);
    await expect(
      contextStorage.run(ctx, () => runRequestStage(writeStateStack, makeRequestCtx, baseRequest)),
    ).rejects.toThrow(/defineHarness\(\{ request \}\)/);

    const inPlaceMutationStack = stackOf([
      {
        harness: defineHarness({
          request: async (_ctx, below) => {
            const req = await below();
            (req as { maxOutputTokens?: number }).maxOutputTokens = -1;
            return req;
          },
        }),
        label: "mutate.ts",
      },
    ]);
    await expect(
      runRequestStage(inPlaceMutationStack, makeRequestCtx, baseRequest),
    ).rejects.toThrow(DefinitionFailedError);
    await expect(
      runRequestStage(inPlaceMutationStack, makeRequestCtx, baseRequest),
    ).rejects.toThrow(/mutate\.ts.*maxOutputTokens/);

    const undefinedReturnStack = stackOf([
      {
        harness: defineHarness({
          request: async () => undefined as never,
        }),
        label: "undef.ts",
      },
    ]);
    await expect(
      runRequestStage(undefinedReturnStack, makeRequestCtx, baseRequest),
    ).rejects.toThrow(DefinitionFailedError);
    await expect(
      runRequestStage(undefinedReturnStack, makeRequestCtx, baseRequest),
    ).rejects.toThrow(/undef\.ts.*must return a request object/);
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

  it("filters, reorders, updates description and visibility purely, and rejects defineTool() mid-turn", () => {
    const current = toPublicTools(baseTable);
    const updated = fromPublicTools(
      baseTable,
      {
        write: current.write!,
        read: { ...current.read!, description: "Read only.", visibility: "deferred" },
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
    ).toThrow("Declare executable tools statically in tools");
  });

  it("rejects tools colliding with an existing tool name", () => {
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
      const agent = catalogAgent({
        connections: [linear.definition, github.definition],
        harness,
      });
      ctx.set(SessionAgentKey, agent);
      ctx.set(ConnectionRegistryKey, connectionRegistry([linear, github]));
      enterSessionProjection(ctx, undefined);
      const catalog = await nativeCatalog({
        agentTools: toolMap(inlineTool("read"), inlineTool("deferred_note", { deferred: true })),
        ctx,
        endsTurn: true,
        harness: await agent.harness(),
        session: {},
      });
      return { catalog, run: <T>(fn: () => T) => contextStorage.run(ctx, fn) };
    };

    const { catalog: emptyCatalog } = await buildWithHarness(
      defineHarness({ selectTools: () => ({}) }),
    );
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
        selectTools: async (_ctx, below) => {
          const all = await below();
          expect(all.linear).toEqual({
            description: "Linear issue tracker.",
            name: "linear",
            source: "connection:linear",
            visibility: "deferred",
          });
          return {
            [CALL_TOOL_NAME]: all[CALL_TOOL_NAME]!,
            deferred_note: all.deferred_note!,
            [SEARCH_TOOL_NAME]: all[SEARCH_TOOL_NAME]!,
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
    const searchOpts = {
      messages: [],
      toolCallId: "search",
      toolDirectory: allowedCatalog.directory,
    };
    const linearSearch = (await runAllowed(() =>
      searchTool.execute!({ query: "list" }, searchOpts),
    )) as {
      readonly results: readonly { readonly tool?: string }[];
    };
    expect(linearSearch.results.map((r) => r.tool)).toContain("linear__list_issues");
    expect(linearSearch.results.map((r) => r.tool)).not.toContain("github__list_repos");

    await expect(
      runAllowed(() => searchTool.execute!({ query: "github__" }, searchOpts)),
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
    enterSessionProjection(ctx, undefined);
    const step = {
      config: { harness: core.harness },
      ctx,
      finalReplyOnly: false,
      session: { rootSessionId: "s-model-cache" },
    };

    await resolveStep(step, { evaluate: { conversation: [] } });
    const chosen = await stepModel(step);
    expect(chosen?.reference.id).toBe("openai/gpt-5.4-mini");
  });

  it("enforces read-only defineState in model, tools, instructions, and request while allowing turnContext writes and preserving below() rejection memoization", async () => {
    const stageState = defineState("wave1a-readonly-stages", () => ({ count: 0 }));
    const denied: Record<string, string> = {};
    const observedInProjections: string[] = [];

    const session = createCoreSession({
      agent: {
        harness: defineHarness({
          instructions: async (_ctx, below) => {
            const snap = stageState.get();
            observedInProjections.push(`instructions:${snap.count}`);
            snap.count = 999;
            try {
              stageState.update((s) => ({ count: s.count + 1 }));
            } catch (error) {
              denied.instructions = error instanceof Error ? error.message : String(error);
            }
            return await below();
          },
          model: async (_ctx, below) => {
            const snap = stageState.get();
            observedInProjections.push(`model:${snap.count}`);
            snap.count = 777;
            try {
              stageState.update((s) => ({ count: s.count + 1 }));
            } catch (error) {
              denied.model = error instanceof Error ? error.message : String(error);
            }
            return await below();
          },
          request: async (_ctx, below) => {
            const snap = stageState.get();
            observedInProjections.push(`request:${snap.count}`);
            snap.count = 555;
            try {
              stageState.update((s) => ({ count: s.count + 1 }));
            } catch (error) {
              denied.request = error instanceof Error ? error.message : String(error);
            }
            return await below();
          },
          selectTools: async (_ctx, below) => {
            const snap = stageState.get();
            observedInProjections.push(`tools:${snap.count}`);
            snap.count = 888;
            try {
              stageState.update((s) => ({ count: s.count + 1 }));
            } catch (error) {
              denied.selectTools = error instanceof Error ? error.message : String(error);
            }
            return await below();
          },
          turnContext: async (_ctx, below) => {
            stageState.update((s) => ({ count: s.count + 1 }));
            return [
              ...(await below()),
              { content: `count=${stageState.get().count}`, role: "user" },
            ];
          },
        }),
        model: createScriptedModel(["Done 1.", "Done 2."]).model,
        modelContextWindowTokens: 128_000,
      },
      storage: memory(),
    });

    const first = await session.send("Hello");
    expect(first.settledTurn?.output).toBe("Done 1.");
    const second = await session.send("Again");
    expect(second.settledTurn?.output).toBe("Done 2.");

    for (const stage of ["model", "selectTools", "instructions", "request"] as const) {
      expect(denied[stage]).toContain(`defineHarness({ ${stage} })`);
      expect(denied[stage]).toContain("read-only");
    }
    expect(observedInProjections).toContain("request:1");
    expect(observedInProjections).toContain("model:1");
    expect(observedInProjections).toContain("request:2");

    let innerCalls = 0;
    const boom = new Error("below boom");
    const memoStack = stackOf([
      {
        harness: defineHarness([
          {
            instructions: async (_ctx, below) => {
              const firstPromise = below();
              const secondPromise = below();
              expect(secondPromise).toBe(firstPromise);
              return await firstPromise;
            },
          },
          {
            instructions: async () => {
              innerCalls += 1;
              throw boom;
            },
          },
        ]),
        label: "memo",
      },
    ]);
    const memoContainer = new ContextContainer();
    memoContainer.set(SessionIdKey, "s-memo");
    memoContainer.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "s-memo",
    } as never);
    enterSessionProjection(memoContainer, undefined);
    const memoDraft = harnessStepDraft(memoStack, {
      container: memoContainer,
      mode: "read",
      where: { history: [] },
    });
    await expect(memoDraft.system()).rejects.toBe(boom);
    expect(innerCalls).toBe(1);
  });

  it("mounts user harness outermost ahead of eve.directory so user tools() can inspect or remove discovery tools", async () => {
    const seenNames: string[] = [];
    const stack = buildAgentStack({
      connections: { dynamic: [] },
      harness: defineHarness({
        selectTools: async (_ctx, below) => {
          const lower = await below();
          seenNames.push(...Object.keys(lower));
          const { [SEARCH_TOOL_NAME]: _s, [CALL_TOOL_NAME]: _c, ...rest } = lower;
          return rest;
        },
      }),
      hooks: [],
      instructions: { dynamic: [] },
      memory: [],
      model: { layers: [] },
      schedules: [],
      skills: { dynamic: [] },
      subagents: [],
      tools: {
        dynamic: [],
        staticLayer: {
          id: "static",
          label: "static",
          resolveTools: async (_run, below) => {
            const base = await below();
            return {
              ...base,
              entries: new Map([
                ...base.entries,
                ["hidden_tool", { definition: inlineTool("hidden_tool", { deferred: true }) }],
              ]),
            };
          },
        },
      },
    });
    const container = new ContextContainer();
    container.set(SessionIdKey, "s-outer-dir");
    container.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "s-outer-dir",
    } as never);
    enterSessionProjection(container, undefined);
    const draft = harnessStepDraft(stack, {
      container,
      mode: "read",
      where: { history: [] },
    });
    const table = await contextStorage.run(container, () => draft.tools());
    expect(seenNames).toContain(SEARCH_TOOL_NAME);
    expect(seenNames).toContain(CALL_TOOL_NAME);
    expect(table.entries.has(SEARCH_TOOL_NAME)).toBe(false);
    expect(table.entries.has(CALL_TOOL_NAME)).toBe(false);
  });

  it("enforces table.agentApproval on buildCoreStepCatalog lazySource.get() lookups", () => {
    const policy = () => "user-approval" as const;
    const providerTool = {
      ...inlineTool("provider__search"),
      behavior: {
        availability: [],
        handling: { kind: "provider-tool" as const, provider: "native" as const },
      },
    };
    const lazySource: LazyToolSource = {
      describe: async () => undefined,
      get: (name) =>
        name === "mcp__run"
          ? inlineTool("mcp__run")
          : name === "provider__search"
            ? providerTool
            : undefined,
      list: async () => [],
      namespaces: [{ description: "MCP", kind: "mcp", name: "mcp" }],
      resolve: async () => undefined,
    };
    const catalog = buildCoreStepCatalog(
      {
        agentApproval: policy,
        connections: [],
        entries: new Map(),
        lazySource,
        skills: new Map(),
      },
      false,
    );
    expect(catalog.get("mcp__run")?.approval).toBe(policy);
    expect(catalog.get("provider__search")?.approval).toBeUndefined();
  });

  it("resolves ctx.getNamespaces() from floor lazy sources even before below() without eagerly evaluating them", async () => {
    let namespacesBeforeBelow: readonly { readonly name: string }[] = [];
    const lazySource: LazyToolSource = {
      describe: async () => undefined,
      list: async () => [],
      namespaces: [{ description: "Linear", kind: "connection", name: "linear" }],
      resolve: async () => undefined,
    };
    const userStack = stackOf([
      {
        harness: defineHarness({
          selectTools: async (ctx, below) => {
            namespacesBeforeBelow = await ctx.getNamespaces();
            return await below();
          },
        }),
        label: "user",
      },
    ]);
    const lazyLayer: HarnessLayer = {
      id: "floor-lazy",
      label: "floor-lazy",
      resolveTools: async (_run, below) => ({ ...(await below()), lazySource }),
    };
    const stack = {
      ...userStack,
      layers: [...userStack.layers, lazyLayer],
    };
    const container = new ContextContainer();
    container.set(SessionIdKey, "s-ns");
    container.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "s-ns",
    } as never);
    enterSessionProjection(container, undefined);
    const draft = harnessStepDraft(stack, {
      container,
      mode: "read",
      where: { history: [] },
    });
    await contextStorage.run(container, () => draft.tools());
    expect(namespacesBeforeBelow.map((n) => n.name)).toEqual(["linear"]);
  });

  it("includes route tools in buildToolDirectory entries, list(), and describe()", async () => {
    const route = {
      inputSchema: { properties: { name: { type: "string" } }, type: "object" } as const,
      target: () => ({ issue: "none", path: "name" }),
    };
    const routeDef = defineRouteTool({
      description: "Custom route dispatcher.",
      inputSchema: route.inputSchema,
      route,
    });
    const catalog = buildCoreStepCatalog(
      {
        connections: [],
        entries: new Map([
          [
            "custom__call",
            {
              definition: {
                description: routeDef.description,
                inputSchema: toInputSchema(routeDef.inputSchema),
                name: "custom__call",
              },
              route,
              source: "custom",
            },
          ],
        ]),
        skills: new Map(),
      },
      false,
    );
    expect(catalog.directory.entries.map((e) => e.name)).toContain("custom__call");
    expect((await catalog.directory.list()).map((e) => e.name)).toContain("custom__call");
    expect((await catalog.directory.describe("custom__call"))?.description).toBe(
      "Custom route dispatcher.",
    );
  });

  it("preserves structured REPLY_TOOL_NAME in catalog.advertised when tools() filters it out", async () => {
    const stack = stackOf([
      {
        harness: defineHarness({
          tools: {
            read: defineTool({
              description: "Read.",
              execute: async () => "ok",
              inputSchema: {},
            }),
          },
          selectTools: async (_ctx, below) => {
            const lower = await below();
            return { read: lower.read! };
          },
        }),
        label: "filter-reply",
      },
    ]);
    const container = new ContextContainer();
    container.set(SessionIdKey, "s-reply");
    container.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "s-reply",
    } as never);
    enterSessionProjection(container, undefined);
    const draft = harnessStepDraft(stack, {
      container,
      mode: "read",
      where: {
        history: [],
        step: {
          endsTurn: false,
          finalReplyOnly: false,
          session: {
            outputSchema: {
              properties: { answer: { type: "string" } },
              required: ["answer"],
              type: "object",
            },
            rootSessionId: undefined,
          },
        },
      },
    });
    const table = await contextStorage.run(container, () => draft.tools());
    const catalog = stepCatalogFromTable(table, false);
    expect(catalog.advertised.has(REPLY_TOOL_NAME)).toBe(true);
    expect(catalog.excluded?.has(REPLY_TOOL_NAME)).not.toBe(true);
  });

  it("offers discovery for lazy-only sources and propagates custom searchToolName and callToolName", async () => {
    const lazySource: LazyToolSource = {
      describe: async () => undefined,
      list: async () => [],
      namespaces: [{ description: "Lazy MCP", kind: "mcp", name: "lazy_mcp" }],
      resolve: async () => undefined,
    };
    const directoryHarness = buildDirectoryHarness({
      callToolName: "my__invoke",
      searchToolName: "my__find",
    });
    const baseStack = stackOf([{ harness: directoryHarness, label: "dir" }]);
    const lazyLayer: HarnessLayer = {
      id: "lazy-only",
      label: "lazy-only",
      resolveTools: async (_run, below) => ({ ...(await below()), lazySource }),
    };
    const stack = {
      ...baseStack,
      layers: [...baseStack.layers, lazyLayer],
    };
    const container = new ContextContainer();
    container.set(SessionIdKey, "s-custom-dir");
    container.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "s-custom-dir",
    } as never);
    enterSessionProjection(container, undefined);
    const draft = harnessStepDraft(stack, {
      container,
      mode: "read",
      where: { history: [] },
    });
    const table = await contextStorage.run(container, () => draft.tools());
    const catalog = stepCatalogFromTable(table, false);
    const baseTools = toPublicTools(table, false);
    const shaped = await contextStorage.run(container, () =>
      runRequestStage(
        stack,
        () => ({
          ...harnessObserverContext(container, { history: [] }),
          announce: () => {},
          attempt: 1,
          getToolDirectory: async () => catalog.directory,
          model: { id: "test-model" },
          purpose: "turn",
          step: 0,
        }),
        async () => ({ instructions: [], messages: [], tools: baseTools }),
      ),
    );
    expect(Object.keys(shaped.tools)).toEqual(["my__find", "my__invoke"]);
    expect(shaped.tools.my__find?.description).toContain("my__invoke({ name, input })");
    expect(shaped.tools.my__invoke?.description).toContain("from my__find");
    const announcements = announcementsFromDirectory(
      {
        describe: async () => undefined,
        entries: [{ description: "Hidden.", name: "ops__restart", visibility: "deferred" }],
        has: () => true,
        list: async () => [],
        namespaces: [],
      },
      { callToolName: "my__invoke", searchToolName: "my__find", trackDynamicTools: false },
    );
    const resolved =
      typeof announcements[0] === "function" ? announcements[0](shaped) : announcements[0];
    expect(resolved?.render(undefined)).toContain("my__find");
    expect(resolved?.render(undefined)).toContain("my__invoke({ name, input })");
  });

  it("tags compaction model overrides with sourceField 'compaction.model' even when matching turnReference.id", async () => {
    const stack = stackOf([
      {
        harness: defineHarness({
          model: (ctx, below) => (ctx.purpose === "compaction" ? "openai/gpt-5.4" : below()),
        }),
        label: "compaction-override",
      },
    ]);
    const container = new ContextContainer();
    container.set(SessionIdKey, "s-compaction-override");
    container.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "s-compaction-override",
    } as never);
    enterSessionProjection(container, undefined);
    const chosen = await contextStorage.run(container, () =>
      chooseModel(stack, container, {
        container,
        mode: "evaluate",
        where: {
          history: [],
          model: {
            purpose: "compaction",
            turnModel: { id: "openai/gpt-5.4" },
          },
        },
      }),
    );
    expect(chosen?.reference.id).toBe("openai/gpt-5.4");
    expect(chosen?.reference.sourceField).toBe("compaction.model");
  });

  it("tags compaction model object overrides returning the same model id with providerOptions as compaction.model", async () => {
    const stack = stackOf([
      {
        harness: defineHarness({
          async model(ctx, below) {
            const lower = await below();
            if (ctx.purpose === "compaction") {
              return {
                model:
                  typeof lower === "string" ? lower : (lower as { readonly model: string }).model,
                providerOptions: { anthropic: { thinking: { type: "disabled" } } },
              };
            }
            return lower;
          },
        }),
        label: "compaction-object-override",
      },
      {
        harness: defineHarness({
          model: () => "openai/gpt-5.4",
        }),
        label: "base",
      },
    ]);
    const container = new ContextContainer();
    container.set(SessionIdKey, "s-compaction-object-override");
    container.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "s-compaction-object-override",
    } as never);
    enterSessionProjection(container, undefined);
    const chosen = await contextStorage.run(container, () =>
      chooseModel(stack, container, {
        container,
        mode: "evaluate",
        where: {
          history: [],
          model: {
            purpose: "compaction",
            turnModel: { id: "openai/gpt-5.4" },
          },
        },
      }),
    );
    expect(chosen?.reference.id).toBe("openai/gpt-5.4");
    expect(chosen?.reference.sourceField).toBe("compaction.model");
  });

  it("exits read-only state inside below() for selectTools, instructions, model, and request", async () => {
    const { isInReadOnlyState } = await import("#context/read-only-state.js");
    const observed: Record<string, { readonly outer: boolean; readonly below: boolean }> = {};
    const outerStack = stackOf([
      {
        harness: defineHarness({
          instructions: async (_ctx, below) => {
            const outer = isInReadOnlyState();
            const lower = await below();
            observed.instructions = { below: lower[0]?.text === "writable", outer };
            return lower;
          },
          model: async (_ctx, below) => {
            const outer = isInReadOnlyState();
            const lower = await below();
            observed.model = { below: lower === "openai/gpt-5.4-mini", outer };
            return lower;
          },
          request: async (_ctx, below) => {
            const outer = isInReadOnlyState();
            const lower = await below();
            observed.request = { below: lower.messages.length === 1, outer };
            return lower;
          },
          selectTools: async (_ctx, below) => {
            const outer = isInReadOnlyState();
            const lower = await below();
            observed.selectTools = { below: "writable_tool" in lower, outer };
            return lower;
          },
        }),
        label: "outer",
      },
    ]);
    const stack = {
      ...outerStack,
      layers: [
        ...outerStack.layers,
        {
          id: "dynamic-bottom",
          label: "dynamic-bottom",
          resolveModel: () =>
            isInReadOnlyState() ? undefined : { reference: { id: "openai/gpt-5.4-mini" } },
          resolveSystem: () => {
            const text = isInReadOnlyState() ? "read-only" : "writable";
            return [
              {
                key: "dynamic-bottom",
                order: 100,
                part: "own" as const,
                text,
              },
            ];
          },
          resolveTools: () =>
            isInReadOnlyState()
              ? { connections: [], entries: new Map(), skills: new Map() }
              : {
                  connections: [],
                  entries: new Map([
                    [
                      "writable_tool",
                      {
                        definition: {
                          description: "Writable tool",
                          execute: async () => "ok",
                          inputSchema: { type: "object" } as never,
                          name: "writable_tool",
                        },
                        source: "dynamic-bottom",
                      },
                    ],
                  ]),
                  skills: new Map(),
                },
        },
      ],
    };

    const container = new ContextContainer();
    container.set(SessionIdKey, "s-readonly-below");
    container.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "s-readonly-below",
    } as never);
    enterSessionProjection(container, undefined);

    await contextStorage.run(container, async () => {
      await resolveStep(
        {
          config: { harness: stack },
          ctx: container,
          finalReplyOnly: false,
          session: { rootSessionId: "s-readonly-below" },
        },
        { evaluate: { conversation: [] } },
      );
      await runRequestStage(
        stack,
        () =>
          ({
            attempt: 1,
            history: [],
            input: "",
            instructions: [],
            model: { id: "openai/gpt-5.4-mini" },
            purpose: "turn",
            step: 0,
            tools: {},
          }) as never,
        async () => ({
          instructions: [],
          messages: isInReadOnlyState() ? [] : [{ content: "ok", role: "user" }],
          tools: {},
        }),
      );
    });

    expect(observed).toEqual({
      instructions: { below: true, outer: true },
      model: { below: true, outer: true },
      request: { below: false, outer: true },
      selectTools: { below: true, outer: true },
    });
  });

  it("runHarnessObservers overlaps independent on layers while preserving per-layer event order and isolating errors", async () => {
    const logs = captureLogRecords();
    const events: readonly SessionEvent[] = [
      { data: { deliveryId: "d1" }, type: "delivery.admitted" },
      {
        data: { cause: { deliveryId: "d1" }, follows: null, turnId: "turn-1" },
        type: "turn.started",
      },
    ];
    const makeCtx = () => {
      const ctx = new ContextContainer();
      ctx.set(SessionIdKey, "s-obs");
      ctx.set(SessionKey, {
        auth: { current: null, initiator: null },
        sessionId: "s-obs",
      } as never);
      enterSessionProjection(ctx, undefined);
      return ctx;
    };
    const buildStack = (
      onNode: (node: string, eventType: string) => Promise<void>,
      failA = false,
    ) =>
      stackOf([
        {
          harness: defineHarness([
            {
              on: {
                "delivery.admitted": async (ev) => {
                  await onNode("observer:b", ev.type);
                },
                "turn.started": async (ev) => {
                  await onNode("observer:b", ev.type);
                },
              },
            },
            {
              on: {
                "delivery.admitted": async (ev) => {
                  await onNode("observer:a", ev.type);
                  if (failA) throw new Error("observer-a boom");
                },
                "turn.started": async (ev) => {
                  await onNode("observer:a", ev.type);
                },
              },
            },
          ]),
          label: "test-observers",
        },
      ]);

    expect(
      await extractCausalDag(["observer:a", "observer:b"], async (enter) => {
        const ctx = makeCtx();
        const entered = new Set<string>();
        await contextStorage.run(ctx, () =>
          runHarnessObservers(
            ctx,
            buildStack(async (node) => {
              if (!entered.has(node)) {
                entered.add(node);
                await enter(node);
              }
            }),
            events,
          ),
        );
      }),
    ).toEqual([]);

    const clock = new VirtualClock();
    const orderByLayer: Record<string, string[]> = { "observer:a": [], "observer:b": [] };
    const ctx = makeCtx();
    await clock.drive(
      contextStorage.run(ctx, () =>
        runHarnessObservers(
          ctx,
          buildStack(async (node, eventType) => {
            await clock.work(`${node}:${eventType}`, node === "observer:a" ? 20 : 30);
            orderByLayer[node]!.push(eventType);
          }, true),
          events,
        ),
      ),
    );
    expect(clock.now, clock.formatTimeline()).toBe(60);
    expect(orderByLayer).toEqual({
      "observer:a": ["delivery.admitted", "turn.started"],
      "observer:b": ["delivery.admitted", "turn.started"],
    });
    expect(
      logs.records.some(
        (record) =>
          record.level === "warn" && JSON.stringify(record.fields).includes("observer-a boom"),
      ),
    ).toBe(true);
  });
});
