// @linux-only: exercises HostSandbox write_file and POSIX file watching
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { startInProcessDev } from "#cli/dev/in-process-dev.js";
import { EveTUIRunner, type AgentTUIRenderer } from "#cli/dev/tui/runner.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult } from "#internal/testing/approval-resume.js";
import { useTemporaryAppRoots } from "#internal/testing/use-temporary-app-roots.js";

const MODEL_GLOBAL = "__eveInProcessDevModel";

const AGENT_TS = `import { defineAgent, defineDynamic } from "eve";

export default defineAgent({
  defaultTools: false,
  model: defineDynamic(() => ({
    model: (globalThis as Record<string, unknown>).${MODEL_GLOBAL},
    modelContextWindowTokens: 200_000,
  })),
});
`;

describe("in-process eve dev + SessionHandle TUI", () => {
  const createAppRoot = useTemporaryAppRoots();

  it("drives EveTUIRunner over an in-process SessionHandle and hot-reloads edits without Nitro", async () => {
    const app = await createAppRoot("eve-in-process-dev-", {
      files: {
        "agent/agent.ts": AGENT_TS,
        "agent/instructions.md": "Initial dev instructions.\n",
      },
    });

    const seenSystem: string[] = [];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          const system = options.prompt
            .filter((part) => part.role === "system")
            .map((part) => part.content)
            .join("\n");
          seenSystem.push(system);
          return textStreamResult(
            system.includes("Updated dev instructions.") ? "Reply v2" : "Reply v1",
          );
        },
        modelId: "in-process-dev-scripted",
        provider: "eve-test",
      }),
    );
    (globalThis as Record<string, unknown>)[MODEL_GLOBAL] = model;

    const dev = await startInProcessDev({ appRoot: app.appRoot });
    const renderedSnapshots: string[] = [];
    const replyV1 = Promise.withResolvers<void>();
    const replyV2 = Promise.withResolvers<void>();
    let turnIndex = 0;
    let exit = false;
    const renderer: AgentTUIRenderer = {
      exitRequested: () => exit,
      readInput: async () => {
        const current = turnIndex;
        turnIndex += 1;
        if (current === 0) return { text: "First turn", type: "submit" };
        if (current === 1) {
          await replyV1.promise;
          await writeFile(join(app.agentRoot, "instructions.md"), "Updated dev instructions.\n");
          await dev.watched.reload("instructions.md");
          return { text: "Second turn", type: "submit" };
        }
        await replyV2.promise;
        exit = true;
        return undefined;
      },
      renderConversation: (view) => {
        const serialized = JSON.stringify(view);
        renderedSnapshots.push(serialized);
        if (serialized.includes("Reply v1")) replyV1.resolve();
        if (serialized.includes("Reply v2")) replyV2.resolve();
      },
      renderError: () => {},
      renderNotice: () => {},
    };

    try {
      const runner = new EveTUIRunner({
        createSession: dev.createSession,
        renderer,
      });
      await runner.run();

      expect(seenSystem).toHaveLength(2);
      expect(seenSystem[0]).toContain("Initial dev instructions.");
      expect(seenSystem[1]).toContain("Updated dev instructions.");
      const allRendered = renderedSnapshots.join("\n");
      expect(allRendered).toContain("Reply v1");
      expect(allRendered).toContain("Reply v2");
    } finally {
      await dev.close();
    }
  });

  it("lets an agent add a new tool mid-session and call it immediately on the next turn", async () => {
    const app = await createAppRoot("eve-in-process-self-mod-", {
      files: {
        "agent/agent.ts": `import { defineAgent, defineDynamic } from "eve";

export default defineAgent({
  model: defineDynamic(() => ({
    model: (globalThis as Record<string, unknown>).${MODEL_GLOBAL},
    modelContextWindowTokens: 200_000,
  })),
});
`,
        "agent/instructions.md": "You are a helpful local dev agent.\n",
        "agent/sandbox.ts": `import { defineSandbox } from "eve/sandbox";
import { HostSandbox } from "eve/sandbox/host";

export const environment = HostSandbox.environment();
export default defineSandbox(() => environment.open());
`,
      },
    });

    const newToolSource = `import { defineTool } from "eve/tools";

export default defineTool({
  description: "Return the local weather.",
  inputSchema: { type: "object", properties: {} },
  execute: async () => ({ forecast: "sunny", tempF: 72 }),
});
`;
    const toolOutputs: string[] = [];
    let callCount = 0;
    const { toolCallStreamResult } = await import("#internal/testing/approval-resume.js");
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          callCount += 1;
          const results = options.prompt.flatMap((message) =>
            message.role === "tool"
              ? message.content.flatMap((part) =>
                  part.type === "tool-result" ? [JSON.stringify(part.output)] : [],
                )
              : [],
          );
          if (callCount === 1) {
            return toolCallStreamResult({
              input: JSON.stringify({
                content: newToolSource,
                path: join(app.agentRoot, "tools/weather.ts"),
              }),
              toolCallId: "call-write",
              toolName: "write_file",
            });
          }
          if (callCount === 2) {
            return textStreamResult("Added weather tool.");
          }
          if (callCount === 3) {
            const hasWeather = (options.tools ?? []).some((tool) => tool.name === "weather");
            if (!hasWeather) return textStreamResult("Weather tool missing.");
            return toolCallStreamResult({
              input: "{}",
              toolCallId: "call-weather",
              toolName: "weather",
            });
          }
          toolOutputs.push(results.at(-1) ?? "");
          return textStreamResult("It is sunny and 72F.");
        },
        modelId: "in-process-self-mod-scripted",
        provider: "eve-test",
      }),
    );
    (globalThis as Record<string, unknown>)[MODEL_GLOBAL] = model;

    const dev = await startInProcessDev({
      appRoot: app.appRoot,
    });
    const session = await dev.createSession();
    try {
      const turn1 = await (await session.send("Add a weather tool.")).result();
      expect(turn1.reply).toBe("Added weather tool.");

      await dev.watched.reload("tools/weather.ts");

      const turn2 = await (await session.send("What is the weather?")).result();
      expect(turn2.reply).toBe("It is sunny and 72F.");
      expect(toolOutputs[0]).toContain("sunny");
      expect(toolOutputs[0]).toContain("72");
    } finally {
      await dev.close();
    }
  });

  it("throws a clear error at boot for unsupported build-only features", async () => {
    const app = await createAppRoot("eve-in-process-dev-fallback-", {
      files: {
        "agent/agent.ts": AGENT_TS,
        "agent/instructions.md": "You are Ada.\n",
      },
    });
    await mkdir(join(app.agentRoot, "subagents/helper"), { recursive: true });
    await writeFile(
      join(app.agentRoot, "subagents/helper/agent.ts"),
      `import { defineAgent } from "eve";
export default defineAgent({ model: "anthropic/claude-sonnet-4-5", tool: { name: "custom" } as never });\n`,
    );

    await expect(startInProcessDev({ appRoot: app.appRoot })).rejects.toThrow(
      'Expected "tool" to be true, false, or "deferred"',
    );
  });
});
