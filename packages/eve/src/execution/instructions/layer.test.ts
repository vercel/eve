import { describe, expect, it, vi } from "vitest";

import {
  announcedNext,
  beforeModelCall,
  definitionHarnessOf,
  evaluationError,
  definitionSession,
} from "#runtime-stack/stack.fixtures.js";
import { defineInstructions } from "#definitions/authoring/instructions.js";
import { buildAgentStack } from "#runtime-stack/compiled-stack.js";
import { staticToolsLayer, withCompiledStaticTools } from "#runtime-stack/tools.js";
import { resolveStep, stepSystem } from "#definitions/harness/stack.js";
import { restoreStack as restoreDefinitions } from "#runtime-stack/runtime-effects.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { SandboxKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { createFrameworkUserMessage } from "#harness/messages.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";

const system = async (ctx: ReturnType<typeof definitionSession>["ctx"]) => {
  const prompt = await stepSystem({
    config: { harness: definitionHarnessOf(ctx)! },
    ctx,
    finalReplyOnly: false,
    session: {},
  });
  return prompt.map((block) => block.text);
};

describe("dynamic instructions", () => {
  it("keeps system instructions in definition order, and drops one that returns null or blank text", async () => {
    let policy: string | null = "Follow the policy.";
    const { ctx } = definitionSession({
      instructions: [
        { evaluate: () => defineInstructions({ content: "Be brief." }), slug: "brief" },
        {
          evaluate: () => (policy === null ? null : defineInstructions({ content: policy })),
          slug: "policy",
        },
        { evaluate: () => defineInstructions({ content: "   " }), slug: "blank" },
      ],
    });
    await beforeModelCall(ctx);
    expect(await system(ctx)).toEqual(["Be brief.", "Follow the policy."]);

    policy = null;
    await beforeModelCall(ctx);
    expect(await system(ctx)).toEqual(["Be brief."]);
  });

  it("keeps user instructions out of the system prompt and adds no message for blank text", async () => {
    const { ctx } = definitionSession({
      instructions: [
        {
          evaluate: () => defineInstructions({ content: "Alice prefers tables.", role: "user" }),
          slug: "prefs",
        },
        { evaluate: () => defineInstructions({ content: "\n", role: "user" }), slug: "blank" },
      ],
    });
    expect(await announcedNext(ctx)).toEqual(["Alice prefers tables."]);
    expect(await system(ctx)).toEqual([]);
  });

  it("announces static user instructions once, as it does dynamic ones", async () => {
    const { ctx } = definitionSession({ userInstructions: ["  Pinned policy.  ", " \n "] });
    expect(await announcedNext(ctx)).toEqual(["Pinned policy."]);
    expect(await announcedNext(ctx)).toEqual([]);
  });

  it("doesn't announce a static user instruction a session from before holds in its history", async () => {
    const { ctx, harness } = definitionSession({ userInstructions: ["Pinned policy."] });
    const conversation = [createFrameworkUserMessage("context.instruction", "Pinned policy.")];
    await contextStorage.run(ctx, () => restoreDefinitions(ctx, { conversation, harness }));
    expect(await announcedNext(ctx)).toEqual([]);
  });

  it("rejects a value without defineInstructions()", async () => {
    const { ctx } = definitionSession({
      instructions: [{ evaluate: () => ({ content: "Be brief." }), slug: "brief" }],
    });
    expect(await evaluationError(ctx)).toContain("wrap with defineInstructions()");
  });
});

function workspaceContext(input: {
  readonly provider: "default" | "host";
  readonly rootEntries?: readonly string[];
  readonly sandboxCwd?: string;
}) {
  const ctx = new ContextContainer();
  const sessionId = `sess-${Math.random()}`;
  ctx.set(SessionIdKey, sessionId);
  ctx.set(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId,
  } as never);
  const harness = buildAgentStack({
    connections: { dynamic: [] },
    hooks: [],
    instructions: {
      dynamic: [],
      static: [
        {
          content: "Help the user.",
          name: "agent",
          owner: { kind: "application" },
          role: "system",
        },
      ],
    },
    memory: [],
    model: { layers: [] },
    sandboxProvider: input.provider,
    schedules: [],
    skills: { dynamic: [] },
    subagents: [],
    tools: { dynamic: [], staticLayer: staticToolsLayer },
    workspaceSpec: { rootEntries: input.rootEntries ?? [] },
  });
  enterSessionProjection(ctx, undefined);
  const getSandbox = vi.fn(async () => ({
    resolvePath: () => input.sandboxCwd ?? "/testbed",
  }));
  ctx.set(SandboxKey, { get: getSandbox } as never);
  return { ctx, getSandbox, harness };
}

function stubTools(...names: string[]): Map<string, HarnessToolDefinition> {
  return new Map(
    names.map((name) => [
      name,
      { description: name, inputSchema: {}, name } as HarnessToolDefinition,
    ]),
  );
}

describe("workspace working directory instruction", () => {
  it("adds Current working directory: /workspace when a sandbox tool exists on an isolated provider without opening the sandbox", async () => {
    const { ctx, getSandbox, harness } = workspaceContext({ provider: "default" });
    const step = {
      config: { harness: withCompiledStaticTools(harness, stubTools("bash")) },
      ctx,
      finalReplyOnly: false,
      session: {},
    };
    await resolveStep(step, { evaluate: { conversation: [] } });
    const blocks = await stepSystem(step);
    const prompt = blocks.map((block) => block.text).join("\n\n");

    expect(blocks).toHaveLength(1);
    expect(prompt).toContain("Current working directory: /workspace");
    expect(getSandbox).not.toHaveBeenCalled();
  });

  it("omits Current working directory when no sandbox tools are offered", async () => {
    const { ctx, getSandbox, harness } = workspaceContext({ provider: "host" });
    const step = {
      config: {
        harness: withCompiledStaticTools(harness, stubTools("web_fetch")),
      },
      ctx,
      finalReplyOnly: false,
      session: {},
    };
    await resolveStep(step, { evaluate: { conversation: [] } });
    const prompt = (await stepSystem(step)).map((block) => block.text).join("\n\n");

    expect(prompt).not.toContain("Current working directory:");
    expect(getSandbox).not.toHaveBeenCalled();
  });

  it("resolves and caches HostSandbox cwd once per session and combines it with workspace entries", async () => {
    const { ctx, getSandbox, harness } = workspaceContext({
      provider: "host",
      rootEntries: ["README.md"],
      sandboxCwd: "/testbed",
    });
    const step = {
      config: {
        harness: withCompiledStaticTools(harness, stubTools("read_file")),
      },
      ctx,
      finalReplyOnly: false,
      session: {},
    };
    await resolveStep(step, { evaluate: { conversation: [] } });
    const first = (await stepSystem(step)).map((block) => block.text).join("\n\n");
    await resolveStep(step, { evaluate: { conversation: [] } });
    const second = (await stepSystem(step)).map((block) => block.text).join("\n\n");

    expect(first).toContain("Current working directory: /testbed");
    expect(first).toContain("Workspace\n- You have access to authored files");
    expect(second).toBe(first);
    expect(getSandbox).toHaveBeenCalledTimes(1);
  });

  it("createWorkspaceHarness resolves host cwd and workspaceSpec cleanly without ALS fallbacks", async () => {
    const { createWorkspaceHarness } = await import("#execution/instructions/layer.js");
    const resolveHostCwd = vi.fn(async () => "/explicit/host/cwd");
    const harness = createWorkspaceHarness({
      resolveHostCwd,
      sandboxProvider: "host",
      workspaceSpec: { rootEntries: ["GUIDE.md"] },
    });
    const layer = harness.layers[0]!.instructions as (
      ctx: { readonly getTools: () => Promise<Readonly<Record<string, unknown>>> },
      below: () => Promise<readonly { readonly text: string }[]>,
    ) => Promise<readonly { readonly text: string }[]>;
    const blocks = await layer(
      { getTools: async () => ({ bash: { description: "Run shell.", name: "bash" } }) },
      async () => [{ text: "Base prompt." }],
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.text).toContain("Current working directory: /explicit/host/cwd");
    expect(blocks[0]!.text).toContain("GUIDE.md");
    expect(resolveHostCwd).toHaveBeenCalledTimes(1);
  });
});
