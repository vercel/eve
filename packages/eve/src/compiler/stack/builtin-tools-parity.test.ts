import { describe, expect, it } from "vitest";

import packageJson from "../../../package.json" with { type: "json" };
import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionIdKey } from "#context/keys.js";
import { forgetSessionLive } from "#definitions/cached-slot.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { resolveStep, stepCatalog, type HarnessStack } from "#definitions/harness/stack.js";
import { runAgentRouterTask } from "#execution/tools/agent-router.js";
import { startsTasks } from "#harness/execute-tool.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import {
  runWorkflowProgramExecute,
  runWorkflowProgramTask,
} from "#hosts/workflow/dynamic-workflow/tool.js";
import {
  sessionAgentFromConfig,
  toServerCoreAgentInput,
} from "#hosts/runtime/lower-agent-config.js";
import { agent } from "#public/tools/agent.js";
import { agentRouter } from "#public/tools/agent-router.js";
import { askQuestion } from "#public/tools/ask-question.js";
import { bash } from "#public/tools/bash.js";
import editFile from "#public/tools/edit-file.js";
import { glob } from "#public/tools/glob.js";
import { grep } from "#public/tools/grep.js";
import { noReply } from "#public/tools/no-reply.js";
import { readFile } from "#public/tools/read-file.js";
import { sleep } from "#public/tools/sleep.js";
import webFetch, { createWebFetch } from "#public/tools/web-fetch.js";
import { webSearch } from "#public/tools/web-search.js";
import { workflow } from "#public/tools/workflow.js";
import { writeFile } from "#public/tools/write-file.js";
import { defineDynamic, defineWorkflowTool } from "#public/tools/index.js";
import type { DynamicToolEntry } from "#tools/dynamic.js";

const NON_TOOL_EXPORTS = new Set(["./tools/approval"]);

const BUILTIN_TOOL_MATRIX: Readonly<Record<string, () => readonly DynamicToolEntry[]>> = {
  "./tools/agent": () => [agent()],
  "./tools/agent_router": () => [agentRouter()],
  "./tools/ask_question": () => [askQuestion],
  "./tools/bash": () => [bash],
  "./tools/edit_file": () => [editFile],
  "./tools/glob": () => [glob],
  "./tools/grep": () => [grep],
  "./tools/no_reply": () => [noReply],
  "./tools/read_file": () => [readFile],
  "./tools/sleep": () => [sleep],
  "./tools/web_fetch": () => [webFetch, createWebFetch({ provider: "exa" })],
  "./tools/web_search": () => [webSearch({ provider: "exa" })],
  "./tools/workflow": () => [
    workflow({ mode: "task" }),
    workflow({ mode: "execute" }),
    workflow({ mode: "execute", tools: true }),
  ],
  "./tools/write_file": () => [writeFile],
};

function withCompiledWorkflowIds<T>(fn: () => Promise<T>): Promise<T> {
  const targets: readonly [object, string][] = [
    [runAgentRouterTask, "workflow//eve-test//agent-router"],
    [runWorkflowProgramExecute, "workflow//eve-test//workflow-execute"],
    [runWorkflowProgramTask, "workflow//eve-test//workflow-task"],
  ];
  const saved = targets.map(([target]) => Object.getOwnPropertyDescriptor(target, "workflowId"));
  for (const [target, workflowId] of targets) {
    Object.defineProperty(target, "workflowId", {
      configurable: true,
      value: workflowId,
      writable: true,
    });
  }
  return fn().finally(() => {
    targets.forEach(([target], index) => {
      const prev = saved[index];
      if (prev === undefined) Reflect.deleteProperty(target, "workflowId");
      else Object.defineProperty(target, "workflowId", prev);
    });
  });
}

async function resolveFromHarness(harness: HarnessStack, toolName: string) {
  const sessionId = `parity-${toolName}-${Math.random().toString(36).slice(2)}`;
  const ctx = new ContextContainer();
  ctx.set(SessionIdKey, sessionId);
  enterSessionProjection(ctx, undefined);
  const step = {
    config: { harness },
    ctx,
    finalReplyOnly: false,
    session: { history: [], state: {} } as never,
  };
  await contextStorage.run(ctx, () => resolveStep(step, { evaluate: { conversation: [] } }));
  const live = (await contextStorage.run(ctx, () => stepCatalog(step))).get(toolName);
  forgetSessionLive(sessionId);
  const { draft } = await contextStorage.run(ctx, () => resolveStep(step, { metadataOnly: true }));
  const metadata = (await contextStorage.run(ctx, () => draft.tools())).entries.get(
    toolName,
  )?.definition;
  return { live, metadata };
}

async function resolveTool(
  toolName: string,
  entry: unknown,
  options?: { readonly approval?: () => "user-approval"; readonly tool?: false },
) {
  const sessionAgent = sessionAgentFromConfig({
    ...(options?.approval && { approval: options.approval }),
    defaultTools: false,
    model: "openai/gpt-5.4",
    ...(options?.tool === false && { tool: false }),
    tools: { [toolName]: entry as never },
  });
  return resolveFromHarness(await sessionAgent.harness(), toolName);
}

describe("built-in tool static vs dynamic parity", () => {
  it("covers every public eve/tools/* export in package.json", () => {
    const exportedToolModules = Object.keys(packageJson.exports)
      .filter((key) => key.startsWith("./tools/") && !NON_TOOL_EXPORTS.has(key))
      .sort();
    expect(Object.keys(BUILTIN_TOOL_MATRIX).sort()).toEqual(exportedToolModules);
  });

  it("keeps static and dynamic lowering parity across every built-in tool", async () => {
    await withCompiledWorkflowIds(async () => {
      for (const [exportKey, buildTools] of Object.entries(BUILTIN_TOOL_MATRIX)) {
        const slug = exportKey.slice("./tools/".length);
        const variants = buildTools();
        for (let i = 0; i < variants.length; i += 1) {
          const toolEntry = variants[i]!;
          const toolName = variants.length === 1 ? slug : `${slug}_${i}`;
          const { live: staticDef } = await resolveTool(toolName, toolEntry);
          const { live: dynamicDef, metadata: metadataDef } = await resolveTool(
            toolName,
            defineDynamic(() => toolEntry),
          );

          expect(staticDef, `${toolName} static`).toBeDefined();
          expect(dynamicDef, `${toolName} dynamic`).toBeDefined();
          expect(metadataDef, `${toolName} metadataOnly`).toBeDefined();

          expect(dynamicDef?.frameworkTool, `${toolName} frameworkTool`).toBe(
            staticDef?.frameworkTool,
          );
          expect(dynamicDef?.interactionOnly, `${toolName} interactionOnly`).toBe(
            staticDef?.interactionOnly,
          );
          expect(dynamicDef?.availableInSubagents, `${toolName} availableInSubagents`).toBe(
            staticDef?.availableInSubagents,
          );
          expect(dynamicDef?.rootOnly, `${toolName} rootOnly`).toBe(staticDef?.rootOnly);
          expect(startsTasks(dynamicDef), `${toolName} startsTasks`).toBe(startsTasks(staticDef));
          expect(dynamicDef?.endsTurn, `${toolName} endsTurn`).toBe(staticDef?.endsTurn);
          expect(dynamicDef?.workflowProgram, `${toolName} workflowProgram`).toEqual(
            staticDef?.workflowProgram,
          );

          expect(metadataDef?.frameworkTool, `${toolName} metadata frameworkTool`).toBe(
            dynamicDef?.frameworkTool,
          );
          expect(metadataDef?.interactionOnly, `${toolName} metadata interactionOnly`).toBe(
            dynamicDef?.interactionOnly,
          );
          expect(
            metadataDef?.availableInSubagents,
            `${toolName} metadata availableInSubagents`,
          ).toBe(dynamicDef?.availableInSubagents);
          expect(metadataDef?.rootOnly, `${toolName} metadata rootOnly`).toBe(dynamicDef?.rootOnly);
          expect(
            (metadataDef as { readonly startsTasks?: boolean } | undefined)?.startsTasks === true,
            `${toolName} metadata startsTasks`,
          ).toBe(startsTasks(dynamicDef));
        }
      }
    });
  });

  it("exempts static and dynamic interaction-only built-in tools from agent-level approval", async () => {
    const approval = () => "user-approval" as const;
    for (const [name, entry] of [
      ["ask_question", askQuestion],
      ["sleep", sleep],
      ["no_reply", noReply],
    ] as const) {
      const { live: staticDef } = await resolveTool(name, entry, { approval });
      const { live: dynamicDef } = await resolveTool(
        name,
        defineDynamic(() => entry),
        { approval },
      );
      expect(staticDef?.interactionOnly, `${name} static interactionOnly`).toBe(true);
      expect(staticDef?.approval, `${name} static approval`).toBeUndefined();
      expect(dynamicDef?.interactionOnly, `${name} dynamic interactionOnly`).toBe(true);
      expect(dynamicDef?.approval, `${name} dynamic approval`).toBeUndefined();
    }
  });

  it("respects tool: false and non-workflow hosts for both static and dynamic agent()", async () => {
    const { live: staticHidden } = await resolveTool("agent", agent(), { tool: false });
    const { live: dynamicHidden } = await resolveTool(
      "agent",
      defineDynamic(() => agent()),
      { tool: false },
    );
    expect(staticHidden).toBeUndefined();
    expect(dynamicHidden).toBeUndefined();

    const inProcessLifecycle = { bindNode: () => ({}) } as never;
    const staticCore = createCoreAgent(
      toServerCoreAgentInput(
        { defaultTools: false, model: "openai/gpt-5.4", tools: { agent: agent() } },
        "agent",
        inProcessLifecycle,
      ),
    );
    const dynamicCore = createCoreAgent(
      toServerCoreAgentInput(
        {
          defaultTools: false,
          model: "openai/gpt-5.4",
          tools: { agent: defineDynamic(() => agent()) },
        },
        "agent",
        inProcessLifecycle,
      ),
    );
    expect((await resolveFromHarness(staticCore.harness, "agent")).live).toBeUndefined();
    expect((await resolveFromHarness(dynamicCore.harness, "agent")).live).toBeUndefined();
  });

  it("keeps agent({ models }) static-only at typecheck and runtime", async () => {
    const modelsTool = agent({ models: { "openai/gpt-5.4": "Hard tasks" } });
    expect((await resolveTool("agent", modelsTool)).live).toBeDefined();

    const verifyTypeError = () => {
      // @ts-expect-error agent({ models }) is static-only and cannot be returned from defineDynamic()
      defineDynamic(() => modelsTool);
    };
    expect(typeof verifyTypeError).toBe("function");

    await expect(
      resolveTool(
        "agent",
        defineDynamic(() => modelsTool as never),
      ),
    ).rejects.toThrow(
      'returned eve\'s built-in workflow tool "agent", which only works as a static tool',
    );
  });

  it("rejects dynamic tools colliding with a static workflow tool on sessionAgentFromConfig", async () => {
    const deployWorkflow = Object.assign(async () => "ok", {
      workflowId: "workflow//eve-test//deploy",
    });
    const sessionAgent = sessionAgentFromConfig({
      defaultTools: false,
      model: "openai/gpt-5.4",
      tools: {
        deploy: defineWorkflowTool({
          description: "Deploy.",
          execute: deployWorkflow,
          inputSchema: {},
        }),
        dynamic_tools: defineDynamic(() => ({ deploy: readFile })),
      },
    });
    await expect(resolveFromHarness(await sessionAgent.harness(), "deploy")).rejects.toThrow(
      'collides with the workflow tool or agent "deploy"',
    );
  });
});
