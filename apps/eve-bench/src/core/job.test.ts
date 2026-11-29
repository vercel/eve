import assert from "node:assert/strict";
import test from "node:test";

import { collectMcpServers } from "./job.ts";
import type { McpServer, Task } from "./task.ts";

const server = {
  name: "d0-fixture",
  transport: "streamable-http",
  url: "http://d0-fixture:8000/mcp",
  args: [] as string[],
};

function task(name: string, mcpServers: readonly McpServer[] = [server]): Task {
  return {
    name,
    dir: `/tmp/${name}`,
    instruction: "",
    agentTimeoutMs: 60_000,
    verifierTimeoutMs: 60_000,
    buildTimeoutMs: 60_000,
    environment: { dockerfileDir: `/tmp/${name}/environment`, allowInternet: false, env: {} },
    mcpServers,
    verifierEnv: {},
    verifier: { mode: "shared", collect: [] },
    artifacts: [],
  };
}

test("collectMcpServers gives harness preparation the selected task server union", () => {
  assert.deepEqual(collectMcpServers([task("one"), task("two")]), [server]);

  const other = { ...server, name: "other", url: "http://other:8000/mcp" };
  assert.deepEqual(collectMcpServers([task("one"), task("two", [other])]), [server, other]);

  const withArgs = { ...server, args: ["--tenant", "two"] };
  assert.deepEqual(collectMcpServers([task("one"), task("two", [withArgs])]), [server, withArgs]);
});
