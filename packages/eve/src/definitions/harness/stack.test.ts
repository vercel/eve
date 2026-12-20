import { jsonSchema } from "ai";
import { describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { ConnectionRegistryKey } from "#context/keys.js";
import { buildAgentStack } from "#compiler/stack/compiled-stack.js";
import { agentContentsOf, fromCompiledBundle } from "#compiler/stack/compiled-agent.js";
import { defineState } from "#definitions/authoring/state.js";
import { createSessionAgent } from "#definitions/session-agent.js";
import { defaultEveHarness } from "#execution/core/default-harness.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import {
  fromPublicTools,
  mergeProvidedTools,
  partsOf,
  sectionsOf,
  toPublicTools,
} from "#definitions/harness/context.js";
import { withCompiledStaticTools } from "#compiler/stack/tools.js";
import {
  DefinitionFailedError,
  evaluateStepValues,
  harnessStepDraft,
  hasStage,
  runCallStage,
  runRequestStage,
  section,
  SECTION_ORDER,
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
import {
  defineHarness,
  HARNESS_STAGE,
  normalizeInstructionsInput,
  type HarnessRequestContext,
  type InstructionBlock,
} from "#shared/harness-definition.js";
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

    for (const removed of ["context", "intake", "name", "disable"]) {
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
      history: [],
      input: "",
      instructions: [{ text: "base" }],
      model: { id: "openai/gpt-5.4" },
      now: new Date(0),
      purpose: "turn",
      session: { id: "s-req" } as never,
      step: 1,
      tools: {},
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

  it("drops implicit defaults after extends: false and rejects later explicit siblings across nested use with the offending path", () => {
    const concise = defineHarness({ instructions: "Concise." });
    const standalone = defineHarness({
      extends: false,
      instructions: "Only.",
      use: [concise],
    });
    const companyPolicy = defineHarness({ instructions: "Company." });
    const validNested = defineHarness({ use: [companyPolicy, standalone] });
    expect(validNested.layers).toHaveLength(1);

    const wrapper = defineHarness({ use: [concise, standalone] });
    expect(() => defineHarness({ use: [standalone, companyPolicy] })).toThrow(
      /extends: false.*use\[0\].*must be the last layer.*use\[1\]/,
    );
    expect(() => defineHarness({ use: [wrapper, companyPolicy] })).toThrow(
      /extends: false.*use\[0\]\.use\[1\].*must be the last layer.*use\[1\]/,
    );
    expect(() => defineHarness([wrapper, companyPolicy])).toThrow(
      /extends: false.*\[0\]\.use\[1\].*must be the last layer.*\[1\]/,
    );
    expect(() => defineHarness({ extends: false, use: [standalone, concise] })).toThrow(
      /extends: false.*use\[0\].*must be the last layer.*use\[1\]/,
    );

    expect(() =>
      stackOf([
        { harness: validNested, label: "agent.ts" },
        { harness: defineHarness({ instructions: "Later." }), label: "ext.ts" },
      ]),
    ).toThrow(/extends: false.*agent\.ts\.use\[1\].*must be the last layer.*ext\.ts/);

    const stack = stackOf([
      { harness: validNested, label: "agent.ts" },
      { harness: defineHarness({ instructions: "Ignored." }), implicit: true, label: "eve" },
    ]);
    expect(stack.naked).toBe(true);
    expect(stack.layers).toHaveLength(3);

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
    expect(ids).not.toContain("eve.catalog");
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
    expect(seenBelow).toEqual(["authored_lookup"]);
    expect([...table.entries.keys()]).toEqual(["authored_lookup"]);
  });

  it("wires defaultEveHarness into createCoreAgent() and lets callers wrap with call() or opt out via extends: false", async () => {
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
          hasEmittedOutput: false,
          model: { id: "openai/gpt-5.4" },
          purpose: "turn",
          request: { instructions: [], messages: [], tools: {} },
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
    const nakedStack = nakedCore.harness;
    expect(nakedStack.naked).toBe(true);
    expect(hasStage(nakedStack, "call")).toBe(false);
    expect(hasStage(nakedStack, "compact")).toBe(false);
    expect(hasStage(nakedStack, "next")).toBe(false);
    expect(hasStage(nakedStack, "request")).toBe(false);
    expect(nakedStack.layers.map((l) => l.id)).toContain("eve.tools");
  });

  it("evaluates fixed-DAG snapshots strictly in order: model -> tools -> instructions -> turnContext", async () => {
    const order: string[] = [];
    const observed: {
      instructionsModel?: string;
      instructionsTools?: readonly string[];
      contextModel?: string;
      contextTools?: readonly string[];
      contextInstructions?: readonly InstructionBlock[];
    } = {};

    const stack = stackOf([
      {
        harness: defineHarness({
          turnContext: async (ctx, below) => {
            order.push("turnContext");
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
      config: { harness: stack },
      ctx: container,
      finalReplyOnly: false,
      session: { rootSessionId: "s-dag" },
    };

    await evaluateStepValues(step, { conversation: [] });

    expect(order).toEqual(["model", "tools:openai/gpt-5.4-mini", "instructions", "turnContext"]);
    expect(observed).toEqual({
      contextInstructions: [{ text: "Rule one." }],
      contextModel: "openai/gpt-5.4-mini",
      contextTools: ["alpha"],
      instructionsModel: "openai/gpt-5.4-mini",
      instructionsTools: ["alpha"],
    });
  });

  it("keeps outer string instructions and provideTools outside inner function layers", async () => {
    const seenByInner: { instructions?: readonly InstructionBlock[]; tools?: readonly string[] } =
      {};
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
    history: [],
    input: "",
    instructions: [{ text: "Base." }],
    model: { id: "openai/gpt-5.4" },
    now: new Date(0),
    purpose: "turn",
    session: { id: "s-req" } as never,
    step: 1,
    tools: {},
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
    enterSessionProjection(ctx, undefined);
    const step = {
      config: { harness: core.harness },
      ctx,
      finalReplyOnly: false,
      session: { rootSessionId: "s-model-cache" },
    };

    await evaluateStepValues(step, { conversation: [] });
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
          tools: async (_ctx, below) => {
            const snap = stageState.get();
            observedInProjections.push(`tools:${snap.count}`);
            snap.count = 888;
            try {
              stageState.update((s) => ({ count: s.count + 1 }));
            } catch (error) {
              denied.tools = error instanceof Error ? error.message : String(error);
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

    for (const stage of ["model", "tools", "instructions", "request"] as const) {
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
});
