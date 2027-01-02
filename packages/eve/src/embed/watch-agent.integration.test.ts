import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { createSession } from "#hosts/local/dev-session.js";
import { watchAgent } from "#embed/watch-agent.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

vi.setConfig({ testTimeout: 60_000 });

function agentSource(modelKey: string): string {
  return `import { defineAgent, defineDynamic } from "eve";

export default defineAgent({
  defaultTools: false,
  model: defineDynamic(() => ({
    model: (globalThis as Record<string, unknown>)[${JSON.stringify(modelKey)}],
    modelContextWindowTokens: 200_000,
  })),
});
`;
}

async function endEmbeddedSession(
  session: Awaited<ReturnType<typeof createSession>>,
): Promise<void> {
  try {
    const delivery = await session.end();
    await delivery.result();
  } catch {}
}

function hasToolResultAfterLastUser(prompt: LanguageModelV4CallOptions["prompt"]): boolean {
  let lastUser = -1;
  let lastTool = -1;
  for (let i = 0; i < prompt.length; i += 1) {
    if (prompt[i]!.role === "user") lastUser = i;
    if (prompt[i]!.role === "tool") lastTool = i;
  }
  return lastTool > lastUser;
}

describe("watchAgent", () => {
  const createAppRoot = useTemporaryAppRoots();

  it("hot-swaps edited instructions and tools on the same live session without stranding", async () => {
    const modelKey = `__eveWatchAgentModel_${randomUUID()}`;
    const app = await createAppRoot("eve-watch-agent-", {
      files: {
        "agent/agent.ts": agentSource(modelKey),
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
          if (!hasToolResultAfterLastUser(options.prompt)) {
            return toolCallStreamResult({
              input: "{}",
              toolCallId: `call-${callCount}`,
              toolName: "greet",
            });
          }
          seenToolOutputs.push(toolResults.at(-1) ?? "");
          return textStreamResult(`Turn ${seenToolOutputs.length} done.`);
        },
        modelId: "watch-agent-scripted",
        provider: "eve-test",
      }),
    );
    (globalThis as Record<string, unknown>)[modelKey] = model;

    let watched: Awaited<ReturnType<typeof watchAgent>> | undefined;
    let session: Awaited<ReturnType<typeof createSession>> | undefined;
    try {
      watched = await watchAgent(app.agentRoot, { appRoot: app.appRoot });
      session = await createSession(watched.agent);

      const first = await (await session.send("Run greet.")).result();
      expect(first.reply).toBe("Turn 1 done.");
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
      expect(watched.generation).toBeGreaterThanOrEqual(1);

      const second = await (await session.send("Run greet again.")).result();
      expect(second.reply).toBe("Turn 2 done.");
      expect(seenSystem.at(-1)).toContain("Version two instructions.");
      expect(seenToolOutputs[1]).toContain("hello v2");
    } finally {
      if (session !== undefined) await endEmbeddedSession(session);
      await watched?.close();
      delete (globalThis as Record<string, unknown>)[modelKey];
    }
  });

  it("reports reload errors via onError when an unsupported file is added mid-session", async () => {
    const modelKey = `__eveWatchAgentModel_${randomUUID()}`;
    const app = await createAppRoot("eve-watch-agent-needs-build-", {
      files: {
        "agent/agent.ts": agentSource(modelKey),
        "agent/instructions.md": "You are Ada.\n",
      },
    });
    const errors: unknown[] = [];
    const watched = await watchAgent(app.agentRoot, {
      appRoot: app.appRoot,
      onError: (error) => errors.push(error),
    });
    try {
      await writeFile(
        join(app.agentRoot, "sandbox.ts"),
        `export default () => { throw new Error("custom"); };\n`,
      );
      await watched.reload("sandbox.ts");
      expect(errors.length).toBeGreaterThanOrEqual(1);
      expect((errors[0] as Error).message).toContain("defineSandbox()");
    } finally {
      await watched.close();
    }
  });

  it("reloads transitive local helper modules imported by a tool", async () => {
    const modelKey = `__eveWatchAgentModel_${randomUUID()}`;
    const app = await createAppRoot("eve-watch-agent-transitive-", {
      files: {
        "agent/agent.ts": agentSource(modelKey),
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
          if (!hasToolResultAfterLastUser(options.prompt)) {
            return toolCallStreamResult({
              input: "{}",
              toolCallId: `call-${callCount}`,
              toolName: "greet",
            });
          }
          seenToolOutputs.push(toolResults.at(-1) ?? "");
          return textStreamResult(`Turn ${seenToolOutputs.length} done.`);
        },
        modelId: "watch-agent-transitive-scripted",
        provider: "eve-test",
      }),
    );
    (globalThis as Record<string, unknown>)[modelKey] = model;

    let watched: Awaited<ReturnType<typeof watchAgent>> | undefined;
    let session: Awaited<ReturnType<typeof createSession>> | undefined;
    try {
      watched = await watchAgent(app.agentRoot, { appRoot: app.appRoot });
      session = await createSession(watched.agent);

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
      if (session !== undefined) await endEmbeddedSession(session);
      await watched?.close();
      delete (globalThis as Record<string, unknown>)[modelKey];
    }
  });
  it("reloads when a local module imported from outside the agent root changes", async () => {
    const modelKey = `__eveWatchAgentModel_${randomUUID()}`;
    const app = await createAppRoot("eve-watch-agent-outside-", {
      files: {
        "agent/agent.ts": agentSource(modelKey),
        "agent/instructions.md": "You are Ada.\n",
        "agent/tools/greet.ts": `import { defineTool } from "eve/tools";
import { MESSAGE } from "../../shared/message.ts";

export default defineTool({
  description: "Greet.",
  execute: async () => ({ greeting: MESSAGE }),
  inputSchema: { type: "object", properties: {} },
});
`,
        "shared/message.ts": `export const MESSAGE = "shared v1";\n`,
        "shared/unused.ts": `export const UNUSED = 1;\n`,
      },
    });
    const reloads: (string | undefined)[] = [];
    let notifyReload: (() => void) | undefined;
    const watched = await watchAgent(app.agentRoot, {
      appRoot: app.appRoot,
      debounceMs: 10,
      onReload: ({ changedPath }) => {
        reloads.push(changedPath);
        notifyReload?.();
      },
    });
    const nextReload = (timeoutMs: number) =>
      new Promise<boolean>((resolveReload) => {
        const timer = setTimeout(() => resolveReload(false), timeoutMs);
        notifyReload = () => {
          clearTimeout(timer);
          resolveReload(true);
        };
      });
    try {
      const sharedPath = join(app.appRoot, "shared", "message.ts");
      const reloaded = nextReload(5_000);
      await writeFile(sharedPath, `export const MESSAGE = "shared v2";\n`);
      expect(await reloaded).toBe(true);
      expect(reloads.at(-1)).toBe(sharedPath);

      const ignored = nextReload(1_000);
      await writeFile(join(app.appRoot, "shared", "unused.ts"), `export const UNUSED = 2;\n`);
      expect(await ignored).toBe(false);

      const toolReloaded = nextReload(5_000);
      await writeFile(
        join(app.agentRoot, "tools/greet.ts"),
        `import { defineTool } from "eve/tools";

export default defineTool({
  description: "Greet.",
  execute: async () => ({ greeting: "inline" }),
  inputSchema: { type: "object", properties: {} },
});
`,
      );
      expect(await toolReloaded).toBe(true);
      expect(reloads.at(-1)).toBe(join(app.agentRoot, "tools", "greet.ts"));
      const dropped = nextReload(1_000);
      await writeFile(sharedPath, `export const MESSAGE = "shared v3";\n`);
      expect(await dropped).toBe(false);
    } finally {
      await watched.close();
    }
  });
});
