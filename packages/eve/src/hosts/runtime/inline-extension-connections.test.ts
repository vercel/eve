import { describe, expect, it } from "vitest";

import { defineDynamic, defineOpenAPIConnection } from "#public/connections/index.js";
import { memory } from "#hosts/runtime/fenced-strategy.js";
import type { InlineConnectionsDefinition } from "#hosts/runtime/blueprint.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { createScriptedModel } from "#testing/scripted-model.js";

const crm = defineOpenAPIConnection({
  baseUrl: "https://crm.example.test",
  description: "Customer CRM account records.",
  spec: {
    info: { title: "CRM API", version: "1.0.0" },
    openapi: "3.0.3",
    paths: {
      "/accounts/{accountId}": {
        get: {
          operationId: "getAccount",
          parameters: [
            { in: "path", name: "accountId", required: true, schema: { type: "string" } },
          ],
          responses: { "200": { description: "Account JSON" } },
          summary: "Get account",
        },
      },
    },
  },
});

async function searchedToolNames(
  connections: InlineConnectionsDefinition | undefined,
  extensionConnections?: InlineConnectionsDefinition,
): Promise<string> {
  const scripted = createScriptedModel([
    { toolCall: { id: "s-1", input: { query: "getAccount" }, name: "eve__search" } },
    "done",
  ]);
  const agent = createAgent(
    {
      ...(connections !== undefined && { connections }),
      ...(extensionConnections !== undefined && {
        extensions: { core: { connections: extensionConnections } },
      }),
      model: scripted.model,
      modelContextWindowTokens: 128_000,
    },
    { storage: memory() },
  );
  try {
    const result = await (await agent.session("s-search").send("Find accounts")).result();
    expect(result.status).toBe("completed");
    return JSON.stringify(scripted.calls[1]?.prompt.at(-1) ?? "");
  } finally {
    await agent.close();
  }
}

describe("dynamic connections mounted by an inline extension", () => {
  it("prefixes connections from a mapped defineDynamic() with the extension namespace", async () => {
    const output = await searchedToolNames(undefined, { live: defineDynamic(() => ({ crm })) });
    expect(output).toContain("core__crm__getAccount");
  });

  it("leaves application-owned dynamic connections unprefixed", async () => {
    const output = await searchedToolNames({ live: defineDynamic(() => ({ crm })) });
    expect(output).toContain("crm__getAccount");
    expect(output).not.toContain("core__");
  });
});
