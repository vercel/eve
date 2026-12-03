import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";

import { diagnoseAuthoredSources } from "#compiler/authored-checks.js";

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  readFile: vi.fn(),
}));

function diagnoseApproval(operations: string, toolName: string) {
  const logicalPath = "connections/api.ts";
  vi.mocked(readFile).mockResolvedValueOnce(`
    import { defineOpenAPIConnection } from "eve/connections";
    import overrides from "./overrides";
    export default defineOpenAPIConnection({
      operations: ${operations},
      approval: ({ toolName }) => toolName === ${JSON.stringify(toolName)},
    });
  `);
  return diagnoseAuthoredSources({
    bindings: {
      api: {
        backing: {
          kind: "filesystem",
          sourcePath: `/app/agent/${logicalPath}`,
          externalDependencies: [],
        },
        logicalPath,
        owner: { kind: "application" },
        usage: { compile: true, runtimeEntry: true },
      },
    },
    connections: [
      {
        connectionName: "api",
        description: "An API",
        logicalPath,
        protocol: "openapi",
        sourceId: "api",
        sourceKind: "module",
        url: "https://example.com/openapi.json",
      },
    ],
    remoteAgents: [],
    subagents: [],
    tools: [],
  });
}

it.each([
  ['{ allow: ["read"], ...overrides }', "api__write"],
  ['{ block: ["delete"], ...overrides }', "api__delete"],
])(
  "does not reject %s comparisons to %s when a spread could override the filter",
  async (operations, toolName) => {
    await expect(diagnoseApproval(operations, toolName)).resolves.toEqual([]);
  },
);

it.each([
  ["Get /users", "api__Get_users"],
  [`${"a".repeat(64)}extra`, `api__${"a".repeat(64)}`],
])(
  "accepts an approval for the runtime tool name of allowed operation %s",
  async (operationId, toolName) => {
    await expect(
      diagnoseApproval(`{ allow: [${JSON.stringify(operationId)}] }`, toolName),
    ).resolves.toEqual([]);
  },
);
