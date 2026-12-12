import { jsonSchema } from "ai";
import { describe, expect, it } from "vitest";

import { resolveModelProfile } from "#execution/model-port/model-profile.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { StepCatalog } from "#shared/step-catalog.js";

import { prepareModelTools } from "./tools.js";

function stubCatalog(definition: HarnessToolDefinition, note: string): StepCatalog {
  const entries = new Map([[definition.name, definition]]);
  const callable = {
    agentApproval: undefined,
    channels: [],
    connections: [],
    deferred: new Map(),
    describe: (tool: HarnessToolDefinition) => `${tool.description}\n\n${note}`,
    entries,
    get: (name: string) => entries.get(name),
    registry: undefined,
    resolve: () => undefined,
    skills: new Map(),
    subagent: false,
  };
  return {
    ...callable,
    advertised: entries,
    callable,
    narrow: () => stubCatalog(definition, note),
    subagent: false,
  };
}

describe("prepareModelTools", () => {
  const finish: HarnessToolDefinition = {
    description: "Finish it.",
    execute: async () => "done",
    inputSchema: jsonSchema({ properties: {}, type: "object" }),
    name: "finish",
  };
  const profile = resolveModelProfile({
    modelId: "test-model",
    provider: "test",
    specificationVersion: "v3",
  } as never);

  it("keeps catalog.describe notes when selectedTools passes the raw definition description", async () => {
    const catalog = stubCatalog(finish, "NOTE: Calling this tool ends your turn.");
    const prepared = await prepareModelTools({
      catalog,
      profile,
      selectedTools: {
        finish: {
          deferred: false,
          description: "Finish it.",
          name: "finish",
        },
      },
    });
    expect(prepared.finish?.description).toBe(
      "Finish it.\n\nNOTE: Calling this tool ends your turn.",
    );
  });

  it("uses selectedTools description when a layer explicitly changes it", async () => {
    const catalog = stubCatalog(finish, "NOTE: Calling this tool ends your turn.");
    const prepared = await prepareModelTools({
      catalog,
      profile,
      selectedTools: {
        finish: {
          deferred: false,
          description: "Custom finish description.",
          name: "finish",
        },
      },
    });
    expect(prepared.finish?.description).toBe("Custom finish description.");
  });
});
