import { expect, it } from "vitest";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import {
  resolveConnectionValue,
  resolveDynamicConnectionValue,
} from "#compiler/resolve/resources.js";

const source = {
  connectionName: "slow",
  logicalPath: "connections/slow.ts",
  sourceId: "connections/slow",
  sourceKind: "module" as const,
};

it.each(["static", "dynamic"] as const)("keeps a %s MCP connection's listing timeout", (kind) => {
  const authored = defineMcpClientConnection({
    description: "Slow server",
    listingTimeoutMs: 30_000,
    url: "https://slow.example.com/mcp",
  });

  const resolved =
    kind === "static"
      ? resolveConnectionValue(source, authored, { kind: "application" }).definition
      : resolveDynamicConnectionValue(authored, source);
  expect(resolved).toHaveProperty("listingTimeoutMs", 30_000);
});
