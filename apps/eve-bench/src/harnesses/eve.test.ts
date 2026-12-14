import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { assertInstalledEve, createEveHarness, eveSettings, runnerFiles } from "./eve/index.ts";
import { RUNNER_PROTOCOL } from "./eve/runner-protocol.ts";
import { NODE_VERSION } from "./node-runtime.ts";

const here = dirname(fileURLToPath(import.meta.url));

test("eve settings record the runner protocol and reasoning level", () => {
  assert.equal(typeof RUNNER_PROTOCOL, "number");
  assert.deepEqual(eveSettings("installed@1.5.0", "high"), {
    eve: "installed@1.5.0",
    reasoning: "high",
    nodeVersion: NODE_VERSION,
    runnerProtocol: RUNNER_PROTOCOL,
  });
  assert.deepEqual(eveSettings("prebuilt"), {
    eve: "prebuilt",
    nodeVersion: NODE_VERSION,
    runnerProtocol: RUNNER_PROTOCOL,
  });
});

test("eve settings record the compaction option only when set, so strategies are different contenders", () => {
  const authored = eveSettings("prebuilt", "high");
  assert.equal("compaction" in authored, false);
  assert.deepEqual(eveSettings("prebuilt", "high", { strategy: "text" }), {
    ...authored,
    compaction: "text",
  });
  assert.deepEqual(
    eveSettings("prebuilt", "high", {
      strategy: "reference",
      contextWindowTokens: 200_000,
      threshold: 0.5,
    }),
    {
      ...authored,
      compaction: "reference",
      contextWindowTokens: 200_000,
      compactionThreshold: 0.5,
    },
  );
  assert.notDeepEqual(
    eveSettings("prebuilt", "high", { strategy: "text" }),
    eveSettings("prebuilt", "high", { strategy: "text-bottom" }),
  );
});

test("eve harness sets compaction env vars only for the options present", () => {
  const ctx = {
    model: "anthropic/claude-sonnet-5.5",
    installDir: "/installed-agent",
    instructionPath: "/installed-agent/instruction.md",
    taskWorkdir: "/app",
    logsDir: "/logs/agent",
    mcpServers: [],
  };
  const env = (compaction?: Parameters<typeof createEveHarness>[0]["compaction"]) =>
    createEveHarness({ agentDir: "/tmp/my-agent", eve: { kind: "installed" }, compaction }).env(
      ctx,
    );
  const authored = env();
  assert.equal("EVE_BENCH_COMPACTION_STRATEGY" in authored, false);
  assert.equal("EVE_BENCH_CONTEXT_WINDOW_TOKENS" in authored, false);
  assert.equal("EVE_BENCH_COMPACTION_THRESHOLD" in authored, false);
  const strategyOnly = env({ strategy: "text-bottom" });
  assert.equal(strategyOnly.EVE_BENCH_COMPACTION_STRATEGY, "text-bottom");
  assert.equal("EVE_BENCH_CONTEXT_WINDOW_TOKENS" in strategyOnly, false);
  const full = env({ strategy: "default", contextWindowTokens: 64_000, threshold: 0.75 });
  assert.equal(full.EVE_BENCH_COMPACTION_STRATEGY, "default");
  assert.equal(full.EVE_BENCH_CONTEXT_WINDOW_TOKENS, "64000");
  assert.equal(full.EVE_BENCH_COMPACTION_THRESHOLD, "0.75");
});

test("eve harness rejects MCP server names that eve cannot use as connection names", async () => {
  const harness = createEveHarness({
    agentDir: "/tmp/my-agent",
    eve: { kind: "installed" },
  });
  await assert.rejects(
    harness.prepare({
      model: "openai/gpt-5.4",
      cacheDir: "/tmp/unused",
      taskDirs: [],
      mcpServers: [
        { name: "google_sheet", transport: "streamable-http", url: "http://x/mcp", args: [] },
      ],
    }),
    /rename MCP server "google_sheet"/u,
  );
});

test("eve harness passes standard benchmark env vars without EVE_DEV", () => {
  const harness = createEveHarness({
    agentDir: "/tmp/my-agent",
    eve: { kind: "installed" },
    reasoning: "high",
  });
  assert.equal(harness.name, "eve");
  assert.equal(harness.contender, "my-agent");
  const env = harness.env({
    model: "anthropic/claude-sonnet-5.5",
    installDir: "/installed-agent",
    instructionPath: "/installed-agent/instruction.md",
    taskWorkdir: "/app",
    logsDir: "/logs/agent",
    mcpServers: [
      { name: "fixture", transport: "streamable-http", url: "http://fixture/mcp", args: [] },
    ],
  });
  assert.equal(env.EVE_BENCH_MODEL, "anthropic/claude-sonnet-5.5");
  assert.equal(env.EVE_BENCH_REASONING, "high");
  assert.equal(env.EVE_BENCH_TASK_WORKDIR, "/app");
  assert.equal(env.EVE_BENCH_O11Y_PATH, "/logs/agent/observability.ndjson");
  assert.equal(env.EVE_BENCH_DEV_MODE, undefined);
});

test("assertInstalledEve validates node_modules/eve and reports dangling symlinks", async (t) => {
  const app = await mkdtemp(join(tmpdir(), "eve-installed-test-"));
  t.after(() => rm(app, { recursive: true, force: true }));
  await mkdir(join(app, "agent"), { recursive: true });
  await writeFile(
    join(app, "package.json"),
    JSON.stringify({ name: "sample", dependencies: { eve: "workspace:*" } }),
  );
  await mkdir(join(app, "node_modules"), { recursive: true });
  await symlink("../../missing-eve", join(app, "node_modules/eve"));

  await assert.rejects(assertInstalledEve(app), (error: Error) => {
    assert.match(error.message, /resolved node_modules\/eve/u);
    assert.match(
      error.message,
      new RegExp(resolve(app, "../missing-eve").replaceAll("/", "\\/"), "u"),
    );
    return true;
  });

  await rm(join(app, "node_modules/eve"));
  await mkdir(join(app, "node_modules/eve/dist"), { recursive: true });
  await mkdir(join(app, "node_modules/.bin"), { recursive: true });
  await writeFile(
    join(app, "node_modules/eve/package.json"),
    JSON.stringify({ name: "eve", version: "1.5.0" }),
  );
  await writeFile(join(app, "node_modules/.bin/eve"), "#!/bin/sh\n");

  const resolved = await assertInstalledEve(app);
  assert.equal(resolved.eveVersion, "1.5.0");
  assert.equal(resolved.eveBin, join(app, "node_modules/.bin/eve"));
});

test("eve stages every module runner.mjs imports", async () => {
  const pending = ["runner.mjs"];
  const imported = new Set<string>();
  while (pending.length) {
    const file = pending.pop()!;
    if (imported.has(file)) continue;
    imported.add(file);
    const source = await readFile(join(here, "eve", file), "utf8");
    for (const match of source.matchAll(/from\s+["']\.\/([^"']+)["']/gu)) pending.push(match[1]!);
  }
  assert.deepEqual([...runnerFiles].sort(), [...imported].sort());
});
