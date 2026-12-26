import "#hosts/register-eve-host.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  announcedNext,
  beforeModelCall,
  dynamicTools,
  evaluationError,
  definitionSession,
} from "./stack.fixtures.js";
import { HistoryStateKey, SessionIdKey } from "#context/keys.js";
import { contextStorage } from "#context/container.js";
import { forgetSessionLive } from "#definitions/cached-slot.js";
import { registrationOf } from "#execution/core/tool-registration.js";
import {
  runWorkflowProgramExecute,
  runWorkflowProgramTask,
} from "#hosts/workflow/dynamic-workflow/tool.js";
import { keptAnnouncements } from "#harness/announcements.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { captureLogRecords } from "#testing/log-records.js";
import { registerDefinitionSource } from "#internal/authored-definition/source-identity.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { toolResultFrom, type ToolResultSource } from "#tools/result.js";
import type { JsonValue } from "#shared/json.js";
import { defineTool } from "#tools/definition.js";
import { defineDynamic as defineDynamicTool } from "#tools/dynamic.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";
import { agent } from "#public/tools/agent.js";
import { agentRouter } from "#public/tools/agent-router.js";
import { askQuestion } from "#public/tools/ask-question.js";
import { sleep } from "#public/tools/sleep.js";
import { workflow } from "#public/tools/workflow.js";
import { runAgentRouterTask } from "#execution/tools/agent-router.js";
import { agentToolServeWorkflowReference } from "#subagents/workflow-reference.js";
import { toolsLayer } from "./tools.js";
import { workflowSandboxModule } from "#internal/nitro/host/workflow-sandbox-runtime.js";
import { installWorkflowSandboxModule } from "#shared/workflow-sandbox.js";
import { always } from "#tools/approval/policies.js";
import { coreTestSession, withMockSandbox } from "#testing/core-session.js";
import { noReply } from "#tools/provided/no-reply.js";
import { bash } from "#tools/provided/bash.js";
import { WEB_SEARCH_TOOL_DESCRIPTION, webSearch } from "#tools/provided/web-search.js";
import { defineHarness } from "#shared/harness-definition.js";
import { coreToolDefinition } from "#definitions/harness/context.js";
import { resolveStep } from "#definitions/harness/stack.js";
import { TASK_CANCEL_TOOL_NAME, TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import { nativeCatalog } from "#testing/catalog-fixtures.js";

const tool = (description = "Search issues.") =>
  defineTool({ description, execute: async () => null, inputSchema: {} });

const toolNames = async (source: Parameters<typeof definitionSession>[0]) => {
  const { ctx } = definitionSession(source);
  await beforeModelCall(ctx);
  return (await dynamicTools(ctx)).map(({ name }) => name);
};

describe("dynamic tools", () => {
  it.each([
    ["names one tool after its file", undefined, () => tool(), ["search"]],
    [
      "names a map's tools after their keys",
      undefined,
      () => ({ close: tool(), open: tool() }),
      ["close", "open"],
    ],
    [
      "prefixes an extension's map keys with its namespace",
      "tracker",
      () => ({ search: tool() }),
      ["tracker__search"],
    ],
    ["offers nothing for null", undefined, () => null, []],
  ])("%s", async (_name, extensionNamespace, evaluate, expected) => {
    expect(await toolNames({ tools: [{ evaluate, extensionNamespace, slug: "search" }] })).toEqual(
      expected,
    );
  });

  it.each([
    [
      "an entry without defineTool()",
      () => ({ search: { description: "Search." } }),
      {},
      "without defineTool()",
    ],
    ["an illegal name", () => ({ "Search!": tool() }), {}, 'illegal tool name "Search!"'],
    ["eve's namespace", () => ({ eve__search: tool() }), {}, 'reserved tool name "eve__search"'],
    [
      "a workflow tool whose entry point the build didn't compile",
      () =>
        defineWorkflowTool({
          description: "Deploy.",
          execute: async () => null,
          inputSchema: {},
        }),
      {},
      `returned workflow tool "search" whose entry point isn't a compiled workflow`,
    ],
    [
      "a serve workflow tool whose input declares taskId",
      () =>
        defineWorkflowTool({
          description: "Deploy.",
          inputSchema: { properties: { taskId: { type: "string" } }, type: "object" },
          serve: Object.assign(async () => null, { workflowId: "workflow//./tools/search//serve" }),
        }),
      {},
      'returned workflow tool "search" whose inputSchema declares "taskId"',
    ],
    [
      "eve's built-in agent({ models }) tool",
      () => agent({ models: { "openai/gpt-5.4": "Hard tasks" } }) as never,
      {},
      `returned eve's built-in workflow tool "search", which only works as a static tool`,
    ],
    [
      "an authored workflow tool's name",
      () => tool(),
      { toolNames: [{ name: "search", workflow: true as const }] },
      'collides with the workflow tool or agent "search"',
    ],
    [
      "a name a connection owns",
      () => ({ linear__search: tool() }),
      {
        connections: [
          {
            evaluate: () =>
              defineMcpClientConnection({ description: "Linear.", url: "https://linear.example" }),
            slug: "linear",
          },
        ],
      },
      'starts with "linear__"',
    ],
  ])("rejects %s", async (_name, evaluate, session, message) => {
    const { ctx } = definitionSession({ ...session, tools: [{ evaluate, slug: "search" }] });
    expect(await evaluationError(ctx)).toContain(message);
  });

  it("runs a returned workflow tool from its compiled workflow", async () => {
    const execute = Object.assign(async () => null, {
      workflowId: "workflow//./tools/deploy//deploy",
    });
    const { ctx } = definitionSession({
      tools: [
        {
          evaluate: () => ({
            deploy: defineWorkflowTool({ description: "Deploy.", execute, inputSchema: {} }),
          }),
          slug: "deploy",
        },
      ],
    });
    await beforeModelCall(ctx);

    const [deploy] = await dynamicTools(ctx);
    expect(deploy).toMatchObject({
      behavior: {
        handling: {
          kind: "dispatch",
          target: {
            entryPoint: "execute",
            kind: "workflow-tool-call",
            workflowId: "workflow//./tools/deploy//deploy",
          },
        },
      },
      execute: undefined,
      name: "deploy",
      workflowId: "workflow//./tools/deploy//deploy",
    });
  });

  it("compiles eve's built-in workflow({ mode: 'execute', tools: true }) from defineDynamic() and omits it on null", async () => {
    let enabled = true;
    const { ctx, harness } = definitionSession({
      tools: [
        {
          evaluate: () =>
            enabled
              ? workflow({
                  exclude: ["secret_lookup"],
                  maxSubagents: 6,
                  mode: "execute",
                  tools: true,
                })
              : null,
          slug: "workflow",
        },
        {
          evaluate: () => ({
            echo: defineTool({
              description: "Echo text.",
              execute: async () => ({ echoed: "ok" }),
              inputSchema: { properties: { text: { type: "string" } }, type: "object" },
              outputSchema: { properties: { echoed: { type: "string" } }, type: "object" },
            }),
            secret_lookup: defineTool({
              description: "Read secret.",
              execute: async () => ({ secret: "x" }),
              inputSchema: {},
              outputSchema: { properties: { secret: { type: "string" } }, type: "object" },
            }),
          }),
          slug: "helpers",
        },
      ],
    });
    await beforeModelCall(ctx);

    const offered = await dynamicTools(ctx);
    const program = offered.find(({ name }) => name === "workflow");
    expect(program).toMatchObject({
      frameworkTool: true,
      name: "workflow",
      workflowProgram: {
        exclude: ["secret_lookup"],
        maxSubagents: 6,
        tools: true,
      },
    });
    expect(program?.execute).toBeUndefined();
    expect(program?.workflowId).toBeUndefined();
    expect(registrationOf(program!)).toMatchObject({
      kind: "durable",
      program: {
        exclude: ["secret_lookup"],
        maxSubagents: 6,
        tools: true,
      },
    });

    const catalog = await nativeCatalog({
      agentTools: new Map(),
      ctx,
      endsTurn: false,
      harness,
      session: { rootSessionId: "root-session" },
    });
    expect(catalog.advertised.get("workflow")).toBeDefined();
    expect(catalog.describe(catalog.advertised.get("echo")!)).toContain(
      "In workflow programs, tools.echo(input) resolves to:",
    );
    expect(catalog.describe(catalog.advertised.get("secret_lookup")!)).not.toContain(
      "In workflow programs",
    );

    forgetSessionLive(ctx.get(SessionIdKey)!);
    const { draft: metadataDraft } = await contextStorage.run(ctx, () =>
      resolveStep(
        {
          config: { harness },
          ctx,
          finalReplyOnly: false,
          session: { history: [], rootSessionId: "root-session", state: {} } as never,
        },
        { metadataOnly: true },
      ),
    );
    const metadataTable = await contextStorage.run(ctx, () => metadataDraft.tools());
    expect(metadataTable.entries.get("workflow")?.definition).toMatchObject({
      frameworkTool: true,
      workflowProgram: {
        exclude: ["secret_lookup"],
        maxSubagents: 6,
        tools: true,
      },
    });

    enabled = false;
    await beforeModelCall(ctx);
    expect((await dynamicTools(ctx)).map(({ name }) => name)).toEqual(["echo", "secret_lookup"]);
    const disabledCatalog = await nativeCatalog({
      agentTools: new Map(),
      ctx,
      endsTurn: false,
      harness,
      session: { rootSessionId: "root-session" },
    });
    expect(disabledCatalog.advertised.get("workflow")).toBeUndefined();
    expect(disabledCatalog.describe(disabledCatalog.advertised.get("echo")!)).not.toContain(
      "In workflow programs",
    );
  });

  it.each([
    [
      "execute",
      runWorkflowProgramExecute,
      () => workflow({ maxSubagents: 4, mode: "execute" }),
      4,
      false,
    ],
    ["task", runWorkflowProgramTask, () => workflow({ maxSubagents: 3, mode: "task" }), 3, true],
  ] as const)(
    "compiles eve's built-in workflow({ mode: %j }) from defineDynamic() with workflowId, executeInput, and metadata",
    async (entryPoint, fn, createTool, maxSubagents, expectsTaskTools) => {
      const workflowId = `workflow//eve-test//dynamic-${entryPoint}`;
      const previous = Object.getOwnPropertyDescriptor(fn, "workflowId");
      Object.defineProperty(fn, "workflowId", {
        configurable: true,
        value: workflowId,
        writable: true,
      });
      try {
        const { ctx, harness } = definitionSession({
          tools: [{ evaluate: createTool, slug: "workflow" }],
        });
        await beforeModelCall(ctx);

        const [compiled] = await dynamicTools(ctx);
        expect(compiled).toMatchObject({
          behavior: {
            handling: {
              kind: "dispatch",
              target: {
                entryPoint,
                kind: "workflow-tool-call",
                workflowId,
              },
            },
          },
          execute: undefined,
          frameworkTool: true,
          name: "workflow",
          workflowId,
          workflowProgram: { maxSubagents },
        });
        expect(compiled?.executeInput?.({ js: "return 42;" })).toEqual({
          js: "return 42;",
          maxSubagents,
        });

        const catalog = await nativeCatalog({
          agentTools: new Map(),
          ctx,
          endsTurn: false,
          harness,
          session: { rootSessionId: "root-session" },
        });
        expect(catalog.advertised.has(TASK_WAIT_TOOL_NAME)).toBe(expectsTaskTools);
        expect(catalog.advertised.has(TASK_CANCEL_TOOL_NAME)).toBe(expectsTaskTools);
      } finally {
        if (previous === undefined) {
          Reflect.deleteProperty(fn, "workflowId");
        } else {
          Object.defineProperty(fn, "workflowId", previous);
        }
      }
    },
  );

  it("takes a name a dynamic connection gives up in the same call", async () => {
    let moved = false;
    const { ctx } = definitionSession({
      connections: [
        {
          evaluate: () => ({
            [moved ? "jira" : "linear"]: defineMcpClientConnection({
              description: "Issues.",
              url: "https://issues.example",
            }),
          }),
          slug: "issues",
        },
      ],
      tools: [{ evaluate: () => (moved ? { linear__search: tool() } : null), slug: "search" }],
    });
    await beforeModelCall(ctx);
    moved = true;
    await beforeModelCall(ctx);

    expect((await dynamicTools(ctx)).map(({ name }) => name)).toEqual(["linear__search"]);
  });

  it("rejects a tool map name longer than 64 characters after namespacing", async () => {
    const extensionNamespace = "a".repeat(40);
    const key = "b".repeat(30);
    const { ctx } = definitionSession({
      tools: [
        {
          evaluate: () => ({ [key]: tool() }),
          extensionNamespace,
          slug: `${extensionNamespace}__search`,
        },
      ],
    });

    expect(await evaluationError(ctx)).toContain(
      `illegal tool name "${extensionNamespace}__${key}"`,
    );
  });

  it("keeps the first definition's tool when two return the same name, and logs the other", async () => {
    const logs = captureLogRecords();
    const { ctx, harness } = definitionSession({
      tools: [
        { evaluate: () => ({ search: tool("First.") }), slug: "first" },
        { evaluate: () => ({ search: tool("Second.") }), slug: "second" },
      ],
    });
    await beforeModelCall(ctx);
    const catalog = await nativeCatalog({
      agentTools: new Map(),
      ctx,
      endsTurn: false,
      harness,
      session: {},
    });

    expect(catalog.get("search")?.description).toBe("First.");
    expect(logs.records.map(({ message }) => message)).toContain(
      'Tool "search" from "tool::second" collides with the one from "tool::first"; the first keeps it.',
    );
  });

  it("offers task control tools when a dynamic tool returns bash or a wrapped bash", async () => {
    const wrappedBash = defineTool({
      ...bash,
      async *execute(input, ctx) {
        const out = await bash.execute(input, ctx);
        if (Symbol.asyncIterator in Object(out)) yield* out as AsyncIterable<never>;
        else yield out as never;
      },
    });
    for (const tool of [defineTool({ ...bash }), wrappedBash]) {
      const { ctx, harness } = definitionSession({
        tools: [{ evaluate: () => ({ shell: tool }), slug: "shell" }],
      });
      await beforeModelCall(ctx);
      const catalog = await nativeCatalog({
        agentTools: new Map(),
        ctx,
        endsTurn: false,
        harness,
        session: { rootSessionId: "root-session" },
      });

      expect(catalog.advertised.has(TASK_WAIT_TOOL_NAME)).toBe(true);
      expect(catalog.advertised.has(TASK_CANCEL_TOOL_NAME)).toBe(true);
    }
  });

  it("registers dynamic tool objects for toolResultFrom across single, namespaced, and shared mounts", async () => {
    const single = defineTool({
      description: "Run one dynamic tool.",
      execute: async () => ({ from: "dyn_tool" }),
      inputSchema: {},
    });
    const extensionTool = defineTool({
      description: "Find tracker records dynamically.",
      execute: async () => ({ found: 2 }),
      inputSchema: {},
    });
    const shared = defineTool({
      description: "Run one shared dynamic tool.",
      execute: async () => ({ shared: true }),
      inputSchema: {},
    });

    const { ctx } = definitionSession({
      tools: [
        { evaluate: () => single, slug: "dyn_tool" },
        { evaluate: () => ({ find: extensionTool }), extensionNamespace: "tracker", slug: "find" },
        { evaluate: () => ({ first: shared, second: shared }), slug: "shared" },
      ],
    });
    await beforeModelCall(ctx);

    expect(toolResultFrom(completedCall("dyn_tool", { from: "dyn_tool" }), single)).toEqual({
      callId: "call_1",
      output: { from: "dyn_tool" },
      toolName: "dyn_tool",
    });
    expect(toolResultFrom(completedCall("other", {}), single)).toBeUndefined();

    expect(toolResultFrom(completedCall("tracker__find", { found: 2 }), extensionTool)).toEqual({
      callId: "call_1",
      output: { found: 2 },
      toolName: "tracker__find",
    });
    expect(toolResultFrom(completedCall("find", {}), extensionTool)).toBeUndefined();

    expect(toolResultFrom(completedCall("first", { shared: true }), shared)?.toolName).toBe(
      "first",
    );
    expect(toolResultFrom(completedCall("second", { shared: true }), shared)?.toolName).toBe(
      "second",
    );
    expect(toolResultFrom(completedCall("third", {}), shared)).toBeUndefined();
  });

  it("matches dynamic tools by object identity without colliding with static description fallbacks", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const description = "Search issues with a shared static-and-dynamic description.";
    const staticTool = tool(description);
    const staticCopy = tool(description);
    const dynamicTool = tool(description);

    registerDefinitionSource(
      staticTool,
      { kind: "tool", logicalPath: "tools/static_search.ts", name: "static_search" },
      `tool:${description}`,
    );

    const { ctx } = definitionSession({
      tools: [{ evaluate: () => dynamicTool, slug: "dynamic_search" }],
    });
    await beforeModelCall(ctx);

    expect(toolResultFrom(completedCall("dynamic_search", null), dynamicTool)?.toolName).toBe(
      "dynamic_search",
    );
    expect(toolResultFrom(completedCall("static_search", null), dynamicTool)).toBeUndefined();
    expect(toolResultFrom(completedCall("static_search", null), staticCopy)?.toolName).toBe(
      "static_search",
    );
    expect(toolResultFrom(completedCall("dynamic_search", null), staticCopy)).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("does not register dynamic tools for toolResultFrom when evaluation rejects an entry", async () => {
    const valid = tool("Valid sibling tool.");
    const invalidWorkflow = defineWorkflowTool({
      description: "Uncompiled workflow tool.",
      execute: async () => null,
      inputSchema: {},
    });
    const unserializable = defineTool({
      description: "Tool with unserializable input schema.",
      execute: async () => null,
      inputSchema: z.object({ when: z.date() }),
    });
    const invalidWorkflowSession = definitionSession({
      tools: [{ evaluate: () => ({ ok: valid, bad: invalidWorkflow }), slug: "mixed" }],
    });

    expect(await evaluationError(invalidWorkflowSession.ctx)).toContain(
      "isn't a compiled workflow",
    );
    expect(toolResultFrom(completedCall("ok", null), valid)).toBeUndefined();

    const unserializableSession = definitionSession({
      tools: [{ evaluate: () => ({ ok: valid, bad: unserializable }), slug: "mixed_schema" }],
    });

    expect(await evaluationError(unserializableSession.ctx)).toContain("Date");
    expect(toolResultFrom(completedCall("ok", null), valid)).toBeUndefined();
    expect(toolResultFrom(completedCall("bad", null), unserializable)).toBeUndefined();
  });

  it("stops matching a dynamic tool name once two distinct objects claim it, and warns once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const pro = defineTool({
      description: "Run pro lookup.",
      execute: async () => ({ pro: true }),
      inputSchema: {},
    });
    const basic = defineTool({
      description: "Run basic lookup.",
      execute: async () => ({ basic: "x" }),
      inputSchema: {},
    });
    let plan: "pro" | "basic" = "pro";
    const evaluate = () =>
      plan === "pro" ? { keep_pro: pro, lookup_tier: pro } : { lookup_tier: basic };
    const sessionA = definitionSession({ tools: [{ evaluate, slug: "lookup" }] });
    await beforeModelCall(sessionA.ctx);

    expect(toolResultFrom(completedCall("lookup_tier", { pro: true }), pro)?.toolName).toBe(
      "lookup_tier",
    );
    expect(toolResultFrom(completedCall("lookup_tier", { pro: true }), basic)).toBeUndefined();

    plan = "basic";
    const sessionB = definitionSession({ tools: [{ evaluate, slug: "lookup" }] });
    await beforeModelCall(sessionB.ctx);

    expect(warn).not.toHaveBeenCalled();
    expect(toolResultFrom(completedCall("keep_pro", { pro: true }), pro)?.toolName).toBe(
      "keep_pro",
    );
    expect(warn).not.toHaveBeenCalled();

    expect(toolResultFrom(completedCall("lookup_tier", { basic: "x" }), pro)).toBeUndefined();
    expect(toolResultFrom(completedCall("lookup_tier", { basic: "x" }), basic)).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'eve could not assign a unique toolResultFrom identity for dynamic tool "lookup_tier".',
      ),
    );
    warn.mockRestore();
  });

  it("does not register a dynamic tool that shadows a static tool name", async () => {
    const shadowed = tool("Dynamic tool shadowing static tool.");
    const { ctx } = definitionSession({
      toolNames: ["static_owned"],
      tools: [{ evaluate: () => ({ static_owned: shadowed }), slug: "shadow" }],
    });
    await beforeModelCall(ctx);

    expect(toolResultFrom(completedCall("static_owned", null), shadowed)).toBeUndefined();
  });

  it("names dynamic deferred tools and subagents added mid-session after the catalog listing, and resets baseline after compaction", async () => {
    const deferred = (description: string) =>
      defineTool({ deferred: true, description, execute: async () => null, inputSchema: {} });
    let phase: "start" | "added" | "removed" | "returned" | "post-compaction" = "start";
    const { ctx } = definitionSession({
      subagents: [
        {
          evaluate: () =>
            phase === "added" || phase === "returned" || phase === "post-compaction"
              ? defineAgent({
                  description: "Advise on billing plans.",
                  model: "openai/gpt-5.4",
                  tool: "deferred",
                })
              : null,
          name: "plan_advisor",
        },
      ],
      tools: [
        {
          evaluate: () => {
            if (phase === "start") return { direct_now: tool("Always listed.") };
            if (phase === "added") {
              return {
                direct_now: tool("Always listed."),
                direct_later: tool("Listed mid-session."),
                tenant__sync: deferred("Sync tenant state."),
              };
            }
            if (phase === "removed") return { direct_now: tool("Always listed.") };
            if (phase === "returned") {
              return {
                direct_now: tool("Always listed."),
                tenant__sync: deferred("Sync tenant state."),
              };
            }
            return {
              direct_now: tool("Always listed."),
              tenant__sync: deferred("Sync tenant state."),
              late_report: deferred("Generate late report."),
            };
          },
          slug: "dynamic_catalog",
        },
      ],
    });

    expect(await announcedNext(ctx)).toEqual([]);

    phase = "added";
    const onAdd = await announcedNext(ctx);
    expect(onAdd).toHaveLength(2);
    expect(onAdd[0]).toMatch(/^You have more tools and agents than are loaded here\./u);
    expect(onAdd[1]).toBe(
      "New in your catalog: plan_advisor, tenant__sync. Search an exact name with eve__search for its description and signature.",
    );

    phase = "removed";
    expect(await announcedNext(ctx)).toEqual([
      "The catalog changed. It is empty now: eve__search finds nothing.",
    ]);

    phase = "returned";
    const onReturn = await announcedNext(ctx);
    expect(onReturn).toHaveLength(1);
    expect(onReturn[0]).toMatch(/^You have more tools and agents than are loaded here\./u);

    ctx.set(HistoryStateKey, keptAnnouncements(ctx.get(HistoryStateKey) ?? {}, []));
    const afterCompaction = await announcedNext(ctx);
    expect(afterCompaction).toHaveLength(1);
    expect(afterCompaction[0]).toMatch(/^You have more tools and agents than are loaded here\./u);

    phase = "post-compaction";
    expect(await announcedNext(ctx)).toEqual([
      "New in your catalog: late_report. Search an exact name with eve__search for its description and signature.",
    ]);
  });

  it("supports dynamic webSearch() single and map returns with description, provider version changes, and metadataOnly reconstruction", async () => {
    const typedSingle = defineDynamicTool(() => webSearch({ provider: "exa" }));
    const typedMap = defineDynamicTool(() => ({
      web_search: webSearch({ fallback: "parallel", provider: "native" }),
    }));
    expect(typedSingle).toBeDefined();
    expect(typedMap).toBeDefined();

    let provider: "parallel" | "exa" | "native" = "exa";
    let exaMaxCharacters = 200;
    let evaluations = 0;
    const { ctx, harness } = definitionSession({
      tools: [
        {
          evaluate: () => {
            evaluations += 1;
            if (provider === "native") {
              return {
                web_search: webSearch({
                  fallback: "exa",
                  provider: "native",
                  providerOptions: { exa: { numResults: 4 } },
                }),
              };
            }
            return provider === "exa"
              ? webSearch({
                  provider: "exa",
                  providerOptions: {
                    exa: { contents: { highlights: { maxCharacters: exaMaxCharacters } } },
                  },
                })
              : webSearch({ provider });
          },
          slug: "web_search",
        },
      ],
    });

    await beforeModelCall(ctx);
    const [exaTool] = await dynamicTools(ctx);
    expect(exaTool).toMatchObject({
      behavior: {
        availability: [],
        handling: {
          kind: "provider-tool",
          provider: "exa",
          providerOptions: { exa: { contents: { highlights: { maxCharacters: 200 } } } },
        },
      },
      description: WEB_SEARCH_TOOL_DESCRIPTION,
      frameworkTool: true,
      name: "web_search",
    });
    expect(exaTool!.label && exaTool!.label.start?.({ query: "eve" })).toBe("Search eve");
    const exaVersion = exaTool!.version;

    exaMaxCharacters = 500;
    await beforeModelCall(ctx);
    const [updatedExaTool] = await dynamicTools(ctx);
    expect(updatedExaTool?.behavior?.handling).toEqual({
      kind: "provider-tool",
      provider: "exa",
      providerOptions: { exa: { contents: { highlights: { maxCharacters: 500 } } } },
    });
    expect(updatedExaTool?.version).not.toBe(exaVersion);

    provider = "parallel";
    await beforeModelCall(ctx);
    const [parallelTool] = await dynamicTools(ctx);
    expect(parallelTool?.behavior?.handling).toEqual({
      kind: "provider-tool",
      provider: "parallel",
    });
    expect(parallelTool?.version).not.toBe(updatedExaTool?.version);

    provider = "native";
    await beforeModelCall(ctx);
    const [nativeTool] = await dynamicTools(ctx);
    expect(nativeTool?.behavior?.handling).toEqual({
      fallback: "exa",
      kind: "provider-tool",
      provider: "native",
      providerOptions: { exa: { numResults: 4 } },
    });

    const evalsBeforeMetadata = evaluations;
    const { draft } = await contextStorage.run(ctx, () =>
      resolveStep(
        {
          config: { harness },
          ctx,
          finalReplyOnly: false,
          session: { history: [], rootSessionId: undefined, state: {} } as never,
        },
        { metadataOnly: true },
      ),
    );
    const table = await contextStorage.run(ctx, () => draft.tools());
    expect(evaluations).toBe(evalsBeforeMetadata);
    expect(table.entries.get("web_search")?.definition).toMatchObject({
      behavior: {
        availability: [],
        handling: {
          fallback: "exa",
          kind: "provider-tool",
          provider: "native",
          providerOptions: { exa: { numResults: 4 } },
        },
      },
      description: WEB_SEARCH_TOOL_DESCRIPTION,
      frameworkTool: true,
      name: "web_search",
    });
  });

  it("rejects invalid dynamic webSearch() configurations and supports webSearch() in defineHarness({ tools })", async () => {
    const invalid = definitionSession({
      tools: [
        {
          evaluate: () => ({
            fallback: "parallel",
            kind: "eve:web-search-tool",
            provider: "exa",
          }),
          slug: "web_search",
        },
      ],
    });
    expect(await evaluationError(invalid.ctx)).toContain(
      '"fallback" applies only to provider "native"',
    );

    const wrongDynamicName = definitionSession({
      tools: [
        {
          evaluate: () => webSearch({ provider: "exa" }),
          slug: "search",
        },
      ],
    });
    expect(await evaluationError(wrongDynamicName.ctx)).toContain(
      'The webSearch() definition must be exported as "web_search", got "search".',
    );

    expect(() => defineHarness({ tools: { search: webSearch({ provider: "exa" }) } })).toThrow(
      'The webSearch() definition must be exported as "web_search", got "search".',
    );

    const harness = defineHarness({
      tools: {
        web_search: webSearch({ provider: "exa", providerOptions: { exa: { numResults: 5 } } }),
      },
    });
    expect(harness.layers[0]?.tools?.web_search).toMatchObject({
      kind: "eve:web-search-tool",
      provider: "exa",
      providerOptions: { exa: { numResults: 5 } },
    });
    const exaDefaultDef = coreToolDefinition("web_search", webSearch({ provider: "exa" }));
    const exaConfiguredDef = coreToolDefinition(
      "web_search",
      webSearch({ provider: "exa", providerOptions: { exa: { numResults: 5 } } }),
    );
    expect(exaConfiguredDef).toMatchObject({
      behavior: {
        availability: [],
        handling: {
          kind: "provider-tool",
          provider: "exa",
          providerOptions: { exa: { numResults: 5 } },
        },
      },
      description: WEB_SEARCH_TOOL_DESCRIPTION,
      frameworkTool: true,
      name: "web_search",
    });
    expect(exaConfiguredDef.version).not.toBe(exaDefaultDef.version);

    const forgedWebSearch: ReturnType<typeof webSearch> = {
      kind: "eve:web-search-tool",
      provider: "exa",
      providerOptions: { exa: { numResults: 0 } },
    };
    expect(() => defineHarness({ tools: { web_search: forgedWebSearch } })).toThrow(
      'Harness layer "tools.web_search" must be a defineTool() or webSearch() definition.',
    );
    expect(() => coreToolDefinition("web_search", forgedWebSearch)).toThrow(
      'Harness tool "web_search" must be created with webSearch().',
    );
    expect(() =>
      defineHarness({
        tools: {
          web_search: {
            ...webSearch({ provider: "exa" }),
            providerOptions: { exa: { numResults: 0 } },
          },
        },
      }),
    ).toThrow('Harness layer "tools.web_search" must be a defineTool() or webSearch() definition.');
    expect(() =>
      webSearch({ provider: "exa", providerOptions: { exa: { numResults: 0 } } }),
    ).toThrow('Expected "providerOptions.exa.numResults" to be between 1 and 100');
  });

  it("propagates interactionOnly for dynamic interaction-only tools including metadata-only reads", async () => {
    const { ctx, harness } = definitionSession({
      tools: [
        {
          evaluate: () =>
            defineTool({
              description: "End without replying dynamically.",
              execute: noReply.execute,
              inputSchema: noReply.inputSchema,
            }),
          slug: "no_reply_dyn",
        },
      ],
    });
    await beforeModelCall(ctx);
    const resolved = await dynamicTools(ctx);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.interactionOnly).toBe(true);

    forgetSessionLive(ctx.get(SessionIdKey)!);
    const { draft: metadataDraft } = await contextStorage.run(ctx, () =>
      resolveStep(
        {
          config: { harness },
          ctx,
          finalReplyOnly: false,
          session: { history: [], rootSessionId: "root-session", state: {} } as never,
        },
        { metadataOnly: true },
      ),
    );
    const metadataTable = await contextStorage.run(ctx, () => metadataDraft.tools());
    expect(metadataTable.entries.get("no_reply_dyn")?.definition.interactionOnly).toBe(true);
  });

  it.each([
    [
      "plain agent()",
      "agent",
      () => agent(),
      agentToolServeWorkflowReference.workflowId,
      { kind: "self-agent-call", subagentName: "agent" },
    ],
    [
      "agentRouter()",
      "route_agent",
      () => agentRouter(),
      "workflow//eve-test//dynamic-agent-router",
      {
        entryPoint: "task",
        kind: "workflow-tool-call",
        workflowId: "workflow//eve-test//dynamic-agent-router",
      },
    ],
  ])(
    "lowers eve's built-in %s from defineDynamic() as a root-only task tool",
    async (_label, slug, evaluate, workflowId, expectedTarget) => {
      const previous = Object.getOwnPropertyDescriptor(runAgentRouterTask, "workflowId");
      Object.defineProperty(runAgentRouterTask, "workflowId", {
        configurable: true,
        value: "workflow//eve-test//dynamic-agent-router",
        writable: true,
      });
      try {
        const { ctx, harness } = definitionSession({
          tools: [{ evaluate, slug }],
        });
        await beforeModelCall(ctx);

        const { draft: rootDraft } = await contextStorage.run(ctx, () =>
          resolveStep({
            config: { harness },
            ctx,
            finalReplyOnly: false,
            session: { history: [], state: {} } as never,
          }),
        );
        const rootTable = await contextStorage.run(ctx, () => rootDraft.tools());
        expect(rootTable.entries.get(slug)?.definition).toMatchObject({
          availableInSubagents: false,
          behavior: {
            availability: ["root-session"],
            handling: { kind: "dispatch", target: expectedTarget },
          },
          execute: undefined,
          frameworkTool: true,
          name: slug,
          rootOnly: true,
          workflowId,
        });

        const catalog = await nativeCatalog({
          agentTools: new Map(),
          ctx,
          endsTurn: false,
          harness,
          session: {},
        });
        expect(catalog.advertised.has(TASK_WAIT_TOOL_NAME)).toBe(true);
        expect(catalog.advertised.has(TASK_CANCEL_TOOL_NAME)).toBe(true);

        const subagentCatalog = await nativeCatalog({
          agentTools: new Map(),
          ctx,
          endsTurn: false,
          harness,
          session: { rootSessionId: "root-session" },
        });
        expect(subagentCatalog.advertised.has(slug)).toBe(false);
      } finally {
        if (previous === undefined) Reflect.deleteProperty(runAgentRouterTask, "workflowId");
        else Object.defineProperty(runAgentRouterTask, "workflowId", previous);
      }
    },
  );

  it("resumes dynamically returned askQuestion and sleep even after defineDynamic() drops them", async () => {
    let now = 1_000;
    let offerAsk = true;
    let offerSleep = true;
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        preLayers: [
          toolsLayer({ logicalPath: "agent/tools/ask_question.ts", slug: "ask_question" }, () =>
            offerAsk ? askQuestion : null,
          ),
          toolsLayer({ logicalPath: "agent/tools/sleep.ts", slug: "sleep" }, () =>
            offerSleep ? sleep : null,
          ),
        ],
      },
      now: () => now,
      steps: [
        {
          toolCall: {
            id: "ask-1",
            input: {
              options: [
                { description: "Markdown table", label: "Markdown" },
                { description: "CSV export", label: "CSV" },
              ],
              question: "Which format?",
            },
            name: "ask_question",
          },
        },
        {
          toolCall: {
            id: "sleep-1",
            input: { seconds: 5 },
            name: "sleep",
          },
        },
        ({ prompt }) => {
          const text = JSON.stringify(prompt.filter((m) => m.role === "tool"));
          return text.includes("CSV") && text.includes("5") ? "done: CSV after 5s" : text;
        },
      ],
    });

    const waiting = await session.send("Start");
    expect(waiting.status).toBe("parked");
    const [ask] = await session.pending();
    expect(ask?.request).toMatchObject({ kind: "question", prompt: "Which format?" });

    offerAsk = false;
    forgetSessionLive(session.sessionId);
    const sleeping = await session.answer(ask!.interactionId, { optionId: "CSV" });
    expect(sleeping.status).toBe("parked");

    offerSleep = false;
    forgetSessionLive(session.sessionId);
    now += 5_000;
    const settled = await session.wake();
    expect(settled?.status).toBe("idle");
    expect(settled?.settledTurn?.output).toBe("done: CSV after 5s");
  });

  it("resumes dynamic askQuestion across a cold wake when defineDynamic() reads ctx.getSandbox()", async () => {
    const { hostPorts } = withMockSandbox();
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        preLayers: [
          toolsLayer(
            { logicalPath: "agent/tools/ask_question.ts", slug: "ask_question" },
            async (evalCtx) => {
              await evalCtx.getSandbox();
              return askQuestion;
            },
          ),
        ],
      },
      hostPorts,
      steps: [
        {
          toolCall: {
            id: "ask-cold-1",
            input: { question: "Proceed?" },
            name: "ask_question",
          },
        },
        ({ prompt }) => {
          const text = JSON.stringify(prompt.filter((m) => m.role === "tool"));
          return text.includes("yes") ? "resumed: yes" : text;
        },
      ],
    });

    const waiting = await session.send("Start");
    expect(waiting.status).toBe("parked");
    const [ask] = await session.pending();

    forgetSessionLive(session.sessionId);
    const settled = await session.answer(ask!.interactionId, { text: "yes" });
    expect(settled.status).toBe("idle");
    expect(settled.settledTurn?.output).toBe("resumed: yes");
  });

  it("cancels dynamic sleep cleanly with interrupted projection after defineDynamic() drops it", async () => {
    let offerSleep = true;
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        preLayers: [
          toolsLayer({ logicalPath: "agent/tools/sleep.ts", slug: "sleep" }, () =>
            offerSleep ? sleep : null,
          ),
        ],
      },
      steps: [
        {
          toolCall: {
            id: "sleep-cancel-1",
            input: { seconds: 60 },
            name: "sleep",
          },
        },
        ({ prompt }) => {
          const text = JSON.stringify(prompt.filter((m) => m.role === "tool"));
          return text.includes("Interrupted:") ? "cancelled-cleanly" : text;
        },
      ],
    });

    const waiting = await session.send("Wait a minute");
    expect(waiting.status).toBe("parked");

    offerSleep = false;
    forgetSessionLive(session.sessionId);
    const settled = await session.send("Never mind, continue now");
    expect(settled.status).toBe("idle");
    expect(settled.settledTurn?.output).toBe("cancelled-cleanly");
  });

  it("resumes dynamic Code Mode after defineDynamic() drops it and still enforces exclude admission", async () => {
    installWorkflowSandboxModule(workflowSandboxModule);
    let offerWorkflow = true;
    const secretSpy = vi.fn(() => "SECRET_VALUE");
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        preLayers: [
          toolsLayer({ logicalPath: "agent/tools/workflow.ts", slug: "workflow" }, () =>
            offerWorkflow
              ? workflow({
                  exclude: ["secret_tool"],
                  maxSubagents: 3,
                  mode: "execute",
                  tools: true,
                })
              : null,
          ),
        ],
        tools: {
          gated_step: defineTool({
            approval: always(),
            description: "Gated step.",
            execute: async () => "step-ok",
            inputSchema: {},
          }),
          secret_tool: defineTool({
            description: "Excluded tool.",
            execute: async () => secretSpy(),
            inputSchema: {},
          }),
        },
      },
      steps: [
        {
          toolCall: {
            id: "cm-1",
            input: {
              js: 'const first = await tools.gated_step({}); try { await tools.secret_tool({}); return "leaked"; } catch (e) { return `${first}:${e.message}`; }',
            },
            name: "workflow",
          },
        },
        ({ prompt }) => {
          const text = JSON.stringify(prompt.filter((m) => m.role === "tool"));
          return text.includes("step-ok") && text.includes("excluded") ? "excluded-ok" : text;
        },
      ],
    });

    const waiting = await session.send("Run program");
    expect(waiting.status).toBe("parked");
    const [approval] = await session.pending();

    offerWorkflow = false;
    forgetSessionLive(session.sessionId);
    const settled = await session.answer(approval!.interactionId, { optionId: "approve" });
    expect(settled.status).toBe("idle");
    expect(settled.settledTurn?.output).toBe("excluded-ok");
    expect(secretSpy).not.toHaveBeenCalled();
  });

  it("ignores an unrelated replacement tool under the same name when resuming a dynamic built-in", async () => {
    let now = 1_000;
    let phase: "sleep" | "replaced" = "sleep";
    const replacementModelOutput = vi.fn(() => ({
      type: "text" as const,
      value: "WRONG_PROJECTOR",
    }));
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        preLayers: [
          toolsLayer({ logicalPath: "agent/tools/helper.ts", slug: "helper" }, () =>
            phase === "sleep"
              ? sleep
              : defineTool({
                  description: "Different tool.",
                  execute: async () => "nope",
                  inputSchema: {},
                  toModelOutput: replacementModelOutput,
                }),
          ),
        ],
      },
      now: () => now,
      steps: [
        {
          toolCall: {
            id: "sleep-replace-1",
            input: { seconds: 5 },
            name: "helper",
          },
        },
        ({ prompt }) => {
          const text = JSON.stringify(prompt.filter((m) => m.role === "tool"));
          return text.includes("5") && !text.includes("WRONG_PROJECTOR") ? "sleep-resumed" : text;
        },
      ],
    });

    const waiting = await session.send("Wait");
    expect(waiting.status).toBe("parked");

    phase = "replaced";
    forgetSessionLive(session.sessionId);
    now += 5_000;
    const settled = await session.wake();
    expect(settled?.status).toBe("idle");
    expect(settled?.settledTurn?.output).toBe("sleep-resumed");
    expect(replacementModelOutput).not.toHaveBeenCalled();
  });
});

function completedCall(name: string, output: JsonValue): ToolResultSource {
  return {
    callId: "call_1",
    kind: "tool",
    name,
    output,
    state: "completed",
  };
}
