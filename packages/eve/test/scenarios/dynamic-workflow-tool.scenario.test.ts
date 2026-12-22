import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { Client } from "../../src/client/client.js";
import { resolveLocalWorkflowWorldDataDirectory } from "../../src/hosts/workflow/runtime/local-world-data-directory.js";
import { resolvePackageRoot } from "../../src/internal/application/package.js";
import { buildApplication } from "../../src/internal/nitro/host.js";
import { startProductionServer } from "../../src/internal/nitro/host/start-production-server.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

const AUTH = { basic: { username: "alice", password: "fixture" } };
const EVE_PACKAGE_ROOT = resolvePackageRoot();
const createScratchDirectory = useTemporaryDirectories({ scope: "file" });

let appRoot: string;
let outputDir: string;

function stubProductionEnv(): void {
  vi.stubEnv("EVE_MOCK_AUTHORED_MODELS", "");
  vi.stubEnv("NODE_ENV", "production");
}

async function listJsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listJsFiles(full)));
    } else if (entry.name.endsWith(".mjs") || entry.name.endsWith(".js")) {
      files.push(full);
    }
  }
  return files;
}

describe("dynamic workflow() tools in a production Nitro server", () => {
  beforeAll(async () => {
    stubProductionEnv();
    try {
      appRoot = await createScratchDirectory("eve-dynamic-workflow-nitro-");
      const files: Record<string, string> = {
        "package.json": JSON.stringify({
          dependencies: { eve: "*" },
          name: "dynamic-workflow-nitro",
          private: true,
          type: "module",
        }),
        "agent/agent.ts": `import { defineAgent } from "eve";
import { mockModel } from "eve/evals";
export default defineAgent({
  defaultTools: false,
  model: mockModel(async (request) => {
    const text = JSON.stringify(request.messages);
    if (text.includes("Ping child")) return "Child reply.";
    const lastUser = [...request.messages].reverse().find((m) => m.role === "user");
    const lastUserText = JSON.stringify(lastUser ?? "");
    if (text.includes('"queued":42') || text.includes('\\\\"queued\\\\":42')) {
      return "TASK_OK:42";
    }
    if (lastUserText.includes("RUN_EXECUTE")) {
      if (request.toolResults.length === 0) {
        return {
          toolCalls: [
            {
              name: "workflow",
              input: {
                js: 'const first = await ctx.agent("agent", { message: "Ping child" }); try { await ctx.agent("agent", { message: "Ping child" }); return { answer: 6 * 7, first, limited: false }; } catch (error) { return { answer: 6 * 7, first, limited: error.message.includes("WORKFLOW_PROGRAM_SUBAGENT_LIMIT_REACHED") }; }',
              },
            },
          ],
        };
      }
      return "EXEC_OK:" + JSON.stringify(request.toolResults.at(-1)?.output);
    }
    if (lastUserText.includes("RUN_TASK")) {
      if (request.toolResults.length === 0) {
        return {
          toolCalls: [{ name: "workflow", input: { js: "return { queued: 21 * 2 };" } }],
        };
      }
      if (request.toolResults.length === 1) {
        return { toolCalls: [{ name: "eve__task_wait", input: {} }] };
      }
      return "TASK_WAIT_DONE";
    }
    return "UNKNOWN";
  }),
  modelContextWindowTokens: 32_000,
});`,
        "agent/tools/workflow.ts": `import { defineDynamic } from "eve/tools";
import { workflow } from "eve/tools/workflow";
export default defineDynamic((ctx) => {
  const input = JSON.stringify(ctx.turn?.input ?? "");
  if (input.includes("RUN_EXECUTE")) return workflow({ maxSubagents: 1, mode: "execute" });
  if (input.includes("RUN_TASK")) return workflow({ maxSubagents: 2, mode: "task" });
  return null;
});`,
        "agent/instructions.md": "Run the requested workflow mode.\n",
        "agent/channels/eve.ts": `import { httpBasic } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";
export default eveChannel({ auth: httpBasic({ username: "alice", password: "fixture" }) });`,
      };
      for (const [relativePath, content] of Object.entries(files)) {
        const fullPath = join(appRoot, relativePath);
        await mkdir(dirname(fullPath), { recursive: true });
        await writeFile(fullPath, content);
      }
      await mkdir(join(appRoot, "node_modules"), { recursive: true });
      await symlink(EVE_PACKAGE_ROOT, join(appRoot, "node_modules", "eve"), "dir");
      outputDir = await buildApplication(appRoot, { skipSandboxPrewarm: true });
    } finally {
      vi.unstubAllEnvs();
    }
  }, 180_000);

  afterEach(() => vi.unstubAllEnvs());

  it("code-splits the QuickJS workflow sandbox out of the startup entry into a lazy chunk", async () => {
    const serverDir = join(outputDir, "server");
    const entrySource = await readFile(join(serverDir, "index.mjs"), "utf8");
    expect(entrySource).not.toContain("[Unprintable QuickJS value]");

    const allFiles = await listJsFiles(serverDir);
    const matching: string[] = [];
    for (const file of allFiles) {
      const code = await readFile(file, "utf8");
      if (code.includes("[Unprintable QuickJS value]")) matching.push(file);
    }
    expect(matching.length).toBeGreaterThan(0);
    expect(matching.every((file) => file !== join(serverDir, "index.mjs"))).toBe(true);
    for (const chunkPath of matching) {
      const chunkFileName = chunkPath.split("/").at(-1)!;
      expect(entrySource).not.toContain(`from "./_chunks/${chunkFileName}"`);
      expect(entrySource).not.toContain(`import "./_chunks/${chunkFileName}"`);
    }
  });

  it("executes dynamic workflow({ mode: 'execute' }) and workflow({ mode: 'task' }) end to end", async () => {
    stubProductionEnv();
    const dataDir = resolveLocalWorkflowWorldDataDirectory(appRoot);
    await rm(dataDir, { force: true, recursive: true });

    const server = await startProductionServer(appRoot, { host: "127.0.0.1", port: 0 });
    try {
      const client = new Client({ baseUrl: server.url, auth: AUTH });

      const execSession = (await client.sessions.create()).session;
      const execResult = await (
        await execSession.send("RUN_EXECUTE")
      ).result({
        signal: AbortSignal.timeout(60_000),
      });
      expect(execResult.reply).toContain("EXEC_OK:");
      expect(execResult.reply).toContain('"answer":42');
      expect(execResult.reply).toContain('"first":"Child reply."');
      expect(execResult.reply).toContain('"limited":true');

      const taskSession = (await client.sessions.create()).session;
      const taskResult = await (
        await taskSession.send("RUN_TASK")
      ).result({
        signal: AbortSignal.timeout(60_000),
      });
      expect(taskResult.reply).toBe("TASK_OK:42");
    } finally {
      await server.close();
    }
  }, 120_000);
});
