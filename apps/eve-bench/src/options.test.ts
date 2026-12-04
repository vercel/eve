import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { DatasetLock } from "./core/dataset.ts";
import type { Task } from "./core/task.ts";
import { parseRunArgs } from "../bin/run.mjs";
import { lock, selectHarness, selectNativeBuild, selectTasks } from "./options.ts";

function task(dir: string): Task {
  return {
    name: "example",
    dir,
    instruction: "test",
    agentTimeoutMs: 1,
    verifierTimeoutMs: 1,
    buildTimeoutMs: 1,
    environment: {
      dockerImage: "registry.example/task:pinned",
      dockerfileDir: join(dir, "environment"),
      allowInternet: true,
      env: {},
    },
    mcpServers: [],
    verifierEnv: {},
    verifier: { mode: "shared", collect: [] },
    artifacts: [],
  };
}

test("native build replaces a prebuilt image only when a Dockerfile exists", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eve-bench-native-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "environment"));
  await writeFile(join(dir, "environment/Dockerfile"), "FROM scratch\n");
  const original = task(dir);
  assert.equal(
    (await selectNativeBuild([original], false))[0]?.environment.dockerImage,
    original.environment.dockerImage,
  );
  assert.equal((await selectNativeBuild([original], true))[0]?.environment.dockerImage, undefined);
  await rm(join(dir, "environment/Dockerfile"));
  await assert.rejects(selectNativeBuild([original], true), /has no Dockerfile/);
});

test("lock gives an exact filename stem precedence over declared-name aliases", async (t) => {
  const root = await datasetRoot(t);
  await writeLock(root, "terminal-bench-2.0", datasetLock("terminal-bench", "2.0"));
  await writeLock(root, "other", datasetLock("terminal-bench-2.0", "other"));

  assert.deepEqual(await lock("terminal-bench-2.0", root), datasetLock("terminal-bench", "2.0"));
});

test("lock resolves a unique declared-name alias", async () => {
  const resolved = await lock("terminal-bench");
  assert.equal(resolved.name, "terminal-bench");
  assert.equal(resolved.version, "2.0");
});

test("lock preserves the missing-file error for an unknown alias", async (t) => {
  const root = await datasetRoot(t);
  await writeLock(root, "known-1", datasetLock("known", "1"));

  await assert.rejects(lock("unknown", root), (error: unknown) => {
    assert.ok(error instanceof Error && "code" in error);
    assert.equal(error.code, "ENOENT");
    assert.match(error.message, /unknown\.json/u);
    return true;
  });
});

test("lock rejects ambiguous declared-name aliases with versioned identifiers", async (t) => {
  const root = await datasetRoot(t);
  await writeLock(root, "shared-1.0", datasetLock("shared", "1.0"));
  await writeLock(root, "shared-2.0", datasetLock("shared", "2.0"));

  await assert.rejects(
    lock("shared", root),
    /Dataset name "shared" is ambiguous; pass one of these lock identifiers: shared-1\.0, shared-2\.0/u,
  );
});

test("default dataset selection stays disabled when multiple lock files exist", async () => {
  await assert.rejects(
    selectTasks({}),
    /pass --dataset or --cohort; multiple datasets are available/u,
  );
});

async function datasetRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "eve-bench-locks-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function writeLock(root: string, identifier: string, value: DatasetLock): Promise<void> {
  await writeFile(join(root, `${identifier}.json`), `${JSON.stringify(value)}\n`);
}

function datasetLock(name: string, version: string): DatasetLock {
  return {
    name,
    version,
    sources: [{ kind: "path", category: "terminal", dir: "fixture", tasks: ["task"] }],
  };
}

test("codex and fx receive the job's reasoning level; claude-code and hermes run the same at every level", () => {
  const ctx = {
    model: "openai/gpt-5.4",
    installDir: "/i",
    instructionPath: "/i/p",
    taskWorkdir: "/app",
    logsDir: "/l",
    mcpServers: [],
  };
  const env = (name: string, reasoning: "low" | "high") =>
    selectHarness(name, { eve: "latest", reasoning }).env(ctx);
  assert.equal(env("codex", "low").CODEX_REASONING_EFFORT, "low");
  assert.equal(env("codex", "high").CODEX_REASONING_EFFORT, "high");
  assert.equal(env("fx", "low").EVE_BENCH_FX_REASONING, "low");
  assert.equal(env("fx", "high").EVE_BENCH_FX_REASONING, "high");
  for (const name of ["claude-code", "hermes"])
    assert.deepEqual(env(name, "low"), env(name, "high"));
});

test("eve requires an explicit agent directory", async () => {
  assert.throws(
    () => selectHarness("eve", { eve: "installed", reasoning: "low" }),
    /requires --agent/u,
  );
  const agentDir = join(tmpdir(), "eve-bench-missing-agent", "my-agent");
  const harness = selectHarness("eve", { eve: "installed", reasoning: "low", agentDir });
  await assert.rejects(
    harness.prepare({ model: "m", cacheDir: tmpdir(), mcpServers: [], taskDirs: [] }),
    (error: Error) => error.message.includes(agentDir),
  );
});

test("only claude-code and hermes opt out of task MCP servers", () => {
  const supported = ["oracle", "eve", "codex", "opencode", "pi", "fx"];
  for (const name of [...supported, "claude-code", "hermes"]) {
    const harness = selectHarness(name, {
      eve: "installed",
      reasoning: "high",
      agentDir: "/tmp/agent",
    });
    assert.equal(harness.supportsMcpServers !== false, supported.includes(name), name);
  }
});

test("selectHarness gives the eve harness the compaction option and no other harness", () => {
  const ctx = {
    model: "openai/gpt-5.4",
    installDir: "/i",
    instructionPath: "/i/p",
    taskWorkdir: "/app",
    logsDir: "/l",
    mcpServers: [],
  };
  const eve = selectHarness("eve", {
    eve: "installed",
    reasoning: "high",
    agentDir: "/tmp/agent",
    compaction: { strategy: "reference", threshold: 0.6 },
  }).env(ctx);
  assert.equal(eve.EVE_BENCH_COMPACTION_STRATEGY, "reference");
  assert.equal(eve.EVE_BENCH_COMPACTION_THRESHOLD, "0.6");
});

test("run flags combine into one compaction option and reject bad values", () => {
  const parse = (...flags: string[]) =>
    parseRunArgs(["-a", "eve", "--model", "m", "--agent-dir", "a", ...flags]);
  const ok = parse(
    "--compaction",
    "text",
    "--context-window",
    "128000",
    "--compaction-threshold",
    "0.8",
  );
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.options.compaction, {
    strategy: "text",
    contextWindowTokens: 128_000,
    threshold: 0.8,
  });
  assert.equal(parse().options.compaction, undefined);
  assert.match(
    parse("--compaction", "bogus").problems.join("\n"),
    /--compaction must be one of default, text, text-bottom, reference, native/u,
  );
  assert.match(parse("--context-window", "1000").problems.join("\n"), /require --compaction/u);
  assert.match(parse("--compaction-threshold", "0.5").problems.join("\n"), /require --compaction/u);
  for (const bad of ["0", "1.5", "abc", "12.5"])
    assert.match(
      parse("--compaction", "text", "--context-window", bad).problems.join("\n"),
      /--context-window must be a positive integer/u,
    );
  for (const bad of ["0", "1.1", "abc"])
    assert.match(
      parse("--compaction", "text", "--compaction-threshold", bad).problems.join("\n"),
      /--compaction-threshold must be greater than 0/u,
    );
  assert.match(
    parse("--compaction", "text", "--execution", "vercel-sandbox").problems.join("\n"),
    /--compaction requires --execution local/u,
  );
});
