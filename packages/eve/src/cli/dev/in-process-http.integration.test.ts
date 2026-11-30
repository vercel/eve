import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { startInProcessHttpServer } from "#cli/dev/in-process-http.js";
import { Client } from "#client/index.js";
import { defineAgent } from "#definitions/code-agent.js";
import { importReloadableModule } from "#embed/import-ts-module.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult } from "#internal/testing/approval-resume.js";
import { useTemporaryAppRoots } from "#internal/testing/use-temporary-app-roots.js";

describe("in-process HTTP dev server and workflow-transformed module loading", () => {
  const createAppRoot = useTemporaryAppRoots();

  it("serves eve/client over a plain Node HTTP server with zero Nitro", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("Hello over plain Node HTTP."),
        modelId: "in-process-http-scripted",
        provider: "eve-test",
      }),
    );
    const agent = defineAgent({
      instructions: "Be concise.",
      model: { model, modelContextWindowTokens: 200_000 },
      name: "http-dev-agent",
    });

    const server = await startInProcessHttpServer({ agent });
    try {
      const client = new Client({ baseUrl: server.url });
      const health = await client.health();
      expect(health.ok).toBe(true);

      const { delivery, session } = await client.sessions.create({ message: "Hi" });
      const result = await delivery.result();
      expect(result.reply).toBe("Hello over plain Node HTTP.");
      expect(session.id).toBeTruthy();

      await (await session.end()).result();
    } finally {
      await server.close();
    }
  });

  it("transforms a use-workflow tool file per-file with rolldown + applyWorkflowTransform", async () => {
    const app = await createAppRoot("eve-workflow-transform-", {
      files: {
        "agent/tools/ship.ts": `export async function helperStep(value: string) {
  "use step";
  return value.toUpperCase();
}
`,
      },
    });
    const entryPath = join(app.agentRoot, "tools/ship.ts");
    const mod = await importReloadableModule({
      appRoot: app.appRoot,
      cacheBust: "1",
      entryPath,
      workflowTransform: "step",
    });
    expect(typeof mod.helperStep).toBe("function");
    expect(await (mod.helperStep as (v: string) => Promise<string>)("ship")).toBe("SHIP");

    await writeFile(
      entryPath,
      `export async function helperStep(value: string) {
  "use step";
  return value + "!";
}
`,
    );
    const mod2 = await importReloadableModule({
      appRoot: app.appRoot,
      cacheBust: "2",
      entryPath,
      workflowTransform: "step",
    });
    expect(await (mod2.helperStep as (v: string) => Promise<string>)("ship")).toBe("ship!");
  });
});
