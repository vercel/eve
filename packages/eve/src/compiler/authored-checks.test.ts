import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";

import {
  COMPILE_APPROVAL_TOOL_NAME_UNKNOWN,
  diagnoseAuthoredSources,
} from "#compiler/authored-checks.js";

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  readFile: vi.fn(),
}));

function diagnoseApproval(properties: string, toolName: string) {
  const logicalPath = "connections/api.ts";
  vi.mocked(readFile).mockResolvedValueOnce(`
    import { defineOpenAPIConnection } from "eve/connections";
    import overrides from "./overrides";
    import base from "./base";
    export default defineOpenAPIConnection({
      ${properties},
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
  ['operations: { allow: ["read"], ...overrides }', "api__write"],
  ['operations: { block: ["delete"], ...overrides }', "api__delete"],
  ['operations: { allow: ["read"] }, ...overrides', "api__write"],
])(
  "does not reject %s comparisons to %s when a spread could override the filter",
  async (properties, toolName) => {
    await expect(diagnoseApproval(properties, toolName)).resolves.toEqual([]);
  },
);

it("rejects an approval for an operation excluded by a literal filter after a spread", async () => {
  await expect(
    diagnoseApproval('...base, operations: { allow: ["read"] }', "api__write"),
  ).resolves.toMatchObject([
    {
      code: COMPILE_APPROVAL_TOOL_NAME_UNKNOWN,
      message: expect.stringContaining("operations.allow"),
    },
  ]);
});

it.each([
  ["Get /users", "api__Get_users"],
  ["---get__user---", "api__get__user"],
  [`${"a".repeat(64)}extra`, `api__${"a".repeat(64)}`],
])(
  "accepts an approval for the runtime tool name of allowed operation %s",
  async (operationId, toolName) => {
    await expect(
      diagnoseApproval(`operations: { allow: [${JSON.stringify(operationId)}] }`, toolName),
    ).resolves.toEqual([]);
  },
);
