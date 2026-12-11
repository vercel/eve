import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { route } from "./eve-bench.mjs";
import { LOCAL_PASSTHROUGH, parseRunArgs, SANDBOX_PASSTHROUGH, USAGE } from "./run.mjs";

const execFileAsync = promisify(execFile);
const runScript = fileURLToPath(new URL("./run.mjs", import.meta.url));

test("parseRunArgs parses defaults, deduplicates harnesses, and strips bare --", () => {
  const parsed = parseRunArgs([
    "-a",
    "eve,codex",
    "--harness",
    "codex,pi",
    "--execution",
    "vercel-sandbox",
    "--model",
    "google/gemini-3.8-flash",
    "--agent-dir",
    "./agent",
    "--",
    "--attempts",
    "3",
  ]);
  assert.deepEqual(parsed.problems, []);
  assert.deepEqual(parsed.options.harnesses, ["eve", "codex", "pi"]);
  assert.equal(parsed.options.usesAgent, true);
  assert.equal(parsed.options.execution, "vercel-sandbox");
  assert.equal(parsed.options.model, "google/gemini-3.8-flash");
  assert.equal(parsed.options.agentDir, "./agent");
  assert.equal(parsed.options.vcpus, "4");
  assert.equal(parsed.options.concurrency, "4");
  assert.equal(parsed.options.reasoning, "high");
  assert.equal(parsed.options.keepTemplate, false);
  assert.deepEqual(parsed.rest, ["--attempts", "3"]);
});

test("parseRunArgs reports missing required options and flags missing values before another flag", () => {
  const empty = parseRunArgs([]);
  assert.ok(empty.problems.some((p) => p.includes("-a/--harness is required")));
  assert.ok(empty.problems.some((p) => p.includes("--model is required")));

  const dangling = parseRunArgs(["-a", "--model", "openai/gpt-5"]);
  assert.ok(dangling.problems.some((p) => p.includes("--harness requires a value")));
  assert.equal(dangling.options.model, "openai/gpt-5");
});

test("parseRunArgs enforces local vs vercel-sandbox constraints and harness validation", () => {
  const multiLocal = parseRunArgs(["-a", "codex,pi", "--model", "openai/gpt-5"]);
  assert.ok(
    multiLocal.problems.some((p) => p.includes("--execution local runs exactly one harness")),
  );

  const localSandboxOnlyFlags = parseRunArgs([
    "-a",
    "codex",
    "--model",
    "openai/gpt-5",
    "--template",
    "snap_1",
    "--contenders",
    "codex@head",
    "--agent-dir",
    "./agent",
  ]);
  assert.ok(
    localSandboxOnlyFlags.problems.some((p) =>
      p.includes("--template and --keep-template require --execution vercel-sandbox"),
    ),
  );
  assert.ok(
    localSandboxOnlyFlags.problems.some((p) =>
      p.includes("--contenders applies to the vercel-sandbox runner's report"),
    ),
  );
  assert.ok(
    localSandboxOnlyFlags.problems.some((p) => p.includes("--agent-dir only applies to eve")),
  );

  const multiTemplate = parseRunArgs([
    "-a",
    "codex,pi",
    "--execution",
    "vercel-sandbox",
    "--model",
    "openai/gpt-5",
    "--template",
    "snap_1",
  ]);
  assert.ok(
    multiTemplate.problems.some((p) => p.includes("--template applies to a single harness")),
  );

  const invalid = parseRunArgs([
    "-a",
    "bogus",
    "--model",
    "openai/gpt-5",
    "--execution",
    "remote",
    "--reasoning",
    "ultra",
  ]);
  assert.ok(invalid.problems.some((p) => p.includes("unknown harness bogus")));
  assert.ok(
    invalid.problems.some((p) => p.includes("--execution must be local or vercel-sandbox")),
  );
  assert.ok(invalid.problems.some((p) => p.includes("--reasoning must be one of")));
});

test("parseRunArgs handles --keep-template bare, true, false, and invalid values", () => {
  const base = ["-a", "codex", "--execution", "vercel-sandbox", "--model", "openai/gpt-5"];

  const bare = parseRunArgs([...base, "--keep-template", "--task", "fix-git"]);
  assert.deepEqual(bare.problems, []);
  assert.equal(bare.options.keepTemplate, true);
  assert.equal(bare.options.task, "fix-git");

  const explicitFalse = parseRunArgs([...base, "--keep-template", "false"]);
  assert.deepEqual(explicitFalse.problems, []);
  assert.equal(explicitFalse.options.keepTemplate, false);

  const explicitTrue = parseRunArgs([...base, "--keep-template", "true"]);
  assert.deepEqual(explicitTrue.problems, []);
  assert.equal(explicitTrue.options.keepTemplate, true);

  const bogus = parseRunArgs([...base, "--keep-template", "maybe"]);
  assert.ok(
    bogus.problems.some((p) => p.includes("--keep-template takes true or false, got maybe")),
  );
});

test("parseRunArgs validates passthrough flags per execution target and rejects unknown args", () => {
  const localOk = parseRunArgs([
    "-a",
    "codex",
    "--model",
    "openai/gpt-5",
    "--cohort",
    "smoke",
    "--native-build",
    "--wait",
    "--json",
  ]);
  assert.deepEqual(localOk.problems, []);
  assert.deepEqual(localOk.rest, ["--cohort", "smoke", "--native-build", "--wait", "--json"]);
  assert.equal(LOCAL_PASSTHROUGH.get("--cohort"), true);
  assert.equal(LOCAL_PASSTHROUGH.get("--wait"), false);

  const localMissingVal = parseRunArgs(["-a", "codex", "--model", "openai/gpt-5", "--cohort"]);
  assert.ok(localMissingVal.problems.some((p) => p.includes("--cohort requires a value")));

  const localRejectsSandboxFlag = parseRunArgs([
    "-a",
    "codex",
    "--model",
    "openai/gpt-5",
    "--publish",
    "false",
  ]);
  assert.ok(
    localRejectsSandboxFlag.problems.some((p) =>
      p.includes("--publish is not accepted by `jobs start` (--execution local)"),
    ),
  );

  const sandboxOk = parseRunArgs([
    "-a",
    "codex",
    "--execution",
    "vercel-sandbox",
    "--model",
    "openai/gpt-5",
    "--publish",
    "false",
    "--cohort",
    "smoke",
  ]);
  assert.deepEqual(sandboxOk.problems, []);
  assert.ok(SANDBOX_PASSTHROUGH.has("--publish"));

  const sandboxRejectsLocalFlag = parseRunArgs([
    "-a",
    "codex",
    "--execution",
    "vercel-sandbox",
    "--model",
    "openai/gpt-5",
    "stray-positional",
    "--wait",
    "ignored-value",
  ]);
  assert.ok(
    sandboxRejectsLocalFlag.problems.some((p) =>
      p.includes("unexpected argument stray-positional"),
    ),
  );
  assert.ok(
    sandboxRejectsLocalFlag.problems.some((p) =>
      p.includes(
        "--wait is not accepted by release/action-runner.mjs (--execution vercel-sandbox)",
      ),
    ),
  );
  assert.ok(
    !sandboxRejectsLocalFlag.problems.some((p) => p.includes("ignored-value")),
    "value following an unknown flag is consumed without emitting a duplicate positional error",
  );
});

test("eve-bench route dispatches run and -a/--harness to run.mjs and everything else to cli.ts", () => {
  assert.deepEqual(route(["run", "-a", "eve"]), { script: "./run.mjs", args: ["-a", "eve"] });
  assert.deepEqual(route(["-a", "codex"]), { script: "./run.mjs", args: ["-a", "codex"] });
  assert.deepEqual(route(["--harness", "pi"]), { script: "./run.mjs", args: ["--harness", "pi"] });
  assert.deepEqual(route(["jobs", "status", "j1"]), {
    script: "../src/surfaces/cli.ts",
    args: ["jobs", "status", "j1"],
  });
});

test("bin/run.mjs --help prints usage and invalid args exit 1 without invoking external CLIs", async () => {
  const { stdout } = await execFileAsync(process.execPath, [runScript, "--help"]);
  assert.equal(stdout.trim(), USAGE.trim());

  await assert.rejects(
    execFileAsync(process.execPath, [runScript, "--model", "openai/gpt-5"]),
    (error: unknown) => {
      assert.ok(error instanceof Error && "code" in error && "stderr" in error);
      assert.equal(error.code, 1);
      assert.match(String(error.stderr), /-a\/--harness is required/u);
      return true;
    },
  );
});
