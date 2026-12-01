import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { NeedsBuildError } from "#embed/needs-build-error.js";
import { createSession } from "#embed/session.js";
import { watchAgent } from "#embed/watch-agent.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallStreamResult } from "#internal/testing/approval-resume.js";
import { useTemporaryAppRoots } from "#internal/testing/use-temporary-app-roots.js";

const MODEL_GLOBAL = "__eveWatchAgentModel";

const AGENT_TS = `import { defineAgent, defineDynamic } from "eve";

export default defineAgent({
  defaultTools: false,
  model: defineDynamic(() => ({
    model: (globalThis as Record<string, unknown>).${MODEL_GLOBAL},
    modelContextWindowTokens: 200_000,
  })),
});
`;

describe("watchAgent", () => {
  const createAppRoot = useTemporaryAppRoots();

  it("hot-swaps edited instructions and tools on the same live session without stranding", async () => {
    const app = await createAppRoot("eve-watch-agent-", {
      files: {
        "agent/agent.ts": AGENT_TS,
        "agent/instructions.md": "Version one instructions.\n",
        "agent/tools/greet.ts": `import { defineTool } from "eve/tools";

export default defineTool({
  description: "Greet.",
  execute: async () => ({ greeting: "hello v1" }),
  inputSchema: { type: "object", properties: {} },
});
`,
      },
    });

    const seenSystem: string[] = [];
    const seenToolOutputs: string[] = [];
    let callCount = 0;
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          callCount += 1;
          const system = options.prompt
            .filter((part) => part.role === "system")
            .map((part) => part.content)
            .join("\n");
          seenSystem.push(system);
          const toolResults = options.prompt.flatMap((message) =>
            message.role === "tool"
              ? message.content.flatMap((part) =>
                  part.type === "tool-result" ? [JSON.stringify(part.output)] : [],
                )
              : [],
          );
          if (callCount === 1 || callCount === 3) {
            return toolCallStreamResult({
              input: "{}",
              toolCallId: `call-${callCount}`,
              toolName: "greet",
            });
          }
          seenToolOutputs.push(toolResults.at(-1) ?? "");
          return textStreamResult(`Turn ${callCount} done.`);
        },
        modelId: "watch-agent-scripted",
        provider: "eve-test",
      }),
    );
    (globalThis as Record<string, unknown>)[MODEL_GLOBAL] = model;

    const watched = await watchAgent(app.agentRoot, { appRoot: app.appRoot });
    const session = await createSession(watched.agent);
    try {
      const first = await (await session.send("Run greet.")).result();
      expect(first.reply).toBe("Turn 2 done.");
      expect(seenSystem[0]).toContain("Version one instructions.");
      expect(seenToolOutputs[0]).toContain("hello v1");

      await writeFile(join(app.agentRoot, "instructions.md"), "Version two instructions.\n");
      await writeFile(
        join(app.agentRoot, "tools/greet.ts"),
        `import { defineTool } from "eve/tools";

export default defineTool({
  description: "Greet.",
  execute: async () => ({ greeting: "hello v2" }),
  inputSchema: { type: "object", properties: {} },
});
`,
      );
      await watched.reload("tools/greet.ts");
      expect(watched.generation).toBe(1);

      const second = await (await session.send("Run greet again.")).result();
      expect(second.reply).toBe("Turn 4 done.");
      expect(seenSystem[2]).toContain("Version two instructions.");
      expect(seenToolOutputs[1]).toContain("hello v2");
    } finally {
      await session.close();
      await watched.close();
    }
  });

  it("reports NeedsBuildError via onNeedsBuild when a build-only file is added mid-session", async () => {
    const app = await createAppRoot("eve-watch-agent-needs-build-", {
      files: {
        "agent/agent.ts": AGENT_TS,
        "agent/instructions.md": "You are Ada.\n",
      },
    });
    const needsBuild: NeedsBuildError[] = [];
    const watched = await watchAgent(app.agentRoot, {
      appRoot: app.appRoot,
      onNeedsBuild: (error) => needsBuild.push(error),
    });
    try {
      await mkdir(join(app.agentRoot, "subagents/helper"), { recursive: true });
      await writeFile(
        join(app.agentRoot, "subagents/helper/agent.ts"),
        `import { defineAgent } from "eve";
export default defineAgent({ model: "anthropic/claude-sonnet-4-5", tool: false });\n`,
      );
      await watched.reload("subagents/helper/agent.ts");
      expect(needsBuild).toHaveLength(1);
      expect(needsBuild[0]).toBeInstanceOf(NeedsBuildError);
      expect(needsBuild[0]!.reason).toBe("subagent-tool-config");
    } finally {
      await watched.close();
    }
  });

  it("reloads transitive local helper modules imported by a tool", async () => {
    const app = await createAppRoot("eve-watch-agent-transitive-", {
      files: {
        "agent/agent.ts": AGENT_TS,
        "agent/instructions.md": "You are Ada.\n",
        "agent/lib/message.ts": `export const MESSAGE = "helper v1";\n`,
        "agent/tools/greet.ts": `import { defineTool } from "eve/tools";
import { MESSAGE } from "../lib/message.ts";

export default defineTool({
  description: "Greet.",
  execute: async () => ({ greeting: MESSAGE }),
  inputSchema: { type: "object", properties: {} },
});
`,
      },
    });

    const seenToolOutputs: string[] = [];
    let callCount = 0;
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          callCount += 1;
          const toolResults = options.prompt.flatMap((message) =>
            message.role === "tool"
              ? message.content.flatMap((part) =>
                  part.type === "tool-result" ? [JSON.stringify(part.output)] : [],
                )
              : [],
          );
          if (callCount === 1 || callCount === 3) {
            return toolCallStreamResult({
              input: "{}",
              toolCallId: `call-${callCount}`,
              toolName: "greet",
            });
          }
          seenToolOutputs.push(toolResults.at(-1) ?? "");
          return textStreamResult(`Turn ${callCount} done.`);
        },
        modelId: "watch-agent-transitive-scripted",
        provider: "eve-test",
      }),
    );
    (globalThis as Record<string, unknown>)[MODEL_GLOBAL] = model;

    const watched = await watchAgent(app.agentRoot, { appRoot: app.appRoot });
    const session = await createSession(watched.agent);
    try {
      await (await session.send("Run greet.")).result();
      expect(seenToolOutputs[0]).toContain("helper v1");

      await writeFile(
        join(app.agentRoot, "lib/message.ts"),
        `export const MESSAGE = "helper v2";\n`,
      );
      await watched.reload("lib/message.ts");

      await (await session.send("Run greet again.")).result();
      expect(seenToolOutputs[1]).toContain("helper v2");
    } finally {
      await session.close();
      await watched.close();
    }
  });
});
