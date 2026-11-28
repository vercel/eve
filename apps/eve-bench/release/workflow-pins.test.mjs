import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

function step(action, name) {
  const block = action.split(`    - name: ${name}\n`)[1]?.split("    - name: ")[0];
  assert.ok(block, `missing step: ${name}`);
  return block;
}

function script(block) {
  return block
    .split("      run: |\n")[1]
    .split("\n")
    .map((line) => line.slice(8))
    .join("\n");
}

test("composite action requires the caller's model without a default", async () => {
  const action = await readFile(new URL("../action.yml", import.meta.url), "utf8");
  assert.match(
    action,
    /\n  model:\n    description: Model identifier passed to the selected harness\n    required: true\n  attempts:/u,
  );
});

test("composite action installs workspace control plane via pnpm with standalone fallback", async () => {
  const action = await readFile(new URL("../action.yml", import.meta.url), "utf8");
  const install = step(action, "Install eve-bench control plane");
  assert.match(install, /pnpm-workspace\.yaml/u);
  assert.match(install, /--filter @eve-internal\/eve-bench\.\.\./u);
  assert.match(install, /cd "\$BENCHMARK_ACTION" && npm ci/u);
  assert.doesNotMatch(install, /npm ci --prefix/u);
});

test("the action resolves stored results in-process and keeps the existing publication pipeline", async () => {
  const action = await readFile(new URL("../action.yml", import.meta.url), "utf8");
  assert.doesNotMatch(
    action,
    /artifact-id|download-artifact|\.eve-bench-references|\.eve-bench-baseline/u,
  );
  assert.match(action, /\n  blob-token:\n    description: [^\n]*\n    default: ""\n/u);
  assert.match(action, /\n  publish:\n    description: [^\n]*auto[^\n]*\n    default: auto\n/u);
  assert.equal((action.match(/- name: /gu) ?? []).length, 11);
  const candidate = step(action, "Run benchmark");
  assert.match(candidate, /EVE_BENCH_BLOB_READ_WRITE_TOKEN: \$\{\{ inputs.blob-token \}\}/u);
  assert.match(candidate, /INPUT_PUBLISH: \$\{\{ inputs.publish \}\}/u);
  assert.match(candidate, /INPUT_TEMPLATE: \$\{\{ inputs.template \}\}/u);
  assert.match(candidate, /INPUT_KEEP_TEMPLATE: \$\{\{ inputs.keep-template \}\}/u);
  assert.doesNotMatch(action, /inputs.compare|INPUT_COMPARE|--compare|\n  compare:/u);
  assert.match(
    action,
    /\n  harness:\n    description: Comma-separated harnesses[^\n]*\n    default: eve\n/u,
  );
  assert.match(
    action,
    /\n  agent-repository:\n    description: [^\n]*required when harness includes eve[^\n]*\n    default: ""\n/u,
  );
  assert.match(
    action,
    /\n  template:\n    description: [^\n]*\n    default: ""\n  keep-template:\n    description: [^\n]*\n    default: "false"\n/u,
  );
  assert.match(candidate, /INPUT_EXECUTION: \$\{\{ inputs.execution \}\}/u);
  assert.match(candidate, /INPUT_COHORT: \$\{\{ inputs.cohort \}\}/u);
  assert.match(candidate, /BENCHMARK_PREPARE: \$\{\{ inputs.prepare \}\}/u);
  assert.match(candidate, /::add-mask::\$EVE_BENCH_BLOB_READ_WRITE_TOKEN/u);
  assert.match(
    step(action, "Validate pinned revisions and paths"),
    /publish must be auto, true, or false/u,
  );
  assert.match(
    step(action, "Publish Actions summary"),
    /cat "\$OUTPUT_DIR\/report.md" >> "\$GITHUB_STEP_SUMMARY"/u,
  );
  assert.match(
    step(action, "Update bot-owned PR comment"),
    /github-publication.mjs" "\$OUTPUT_DIR\/report.json" "\$OUTPUT_DIR\/comment.md"/u,
  );
  assert.match(
    step(action, "Upload machine-readable benchmark artifact"),
    /path: \$\{\{ inputs.output \}\}\//u,
  );
  for (const block of action.split("    - name: ").slice(1)) {
    if (block.includes("      run: |\n")) {
      assert.doesNotMatch(
        script(block),
        /\$\{\{/u,
        "inputs must flow through environment variables, not shell source",
      );
    }
  }
});

test("the action validation script accepts only auto, true, or false for publish", async () => {
  const action = await readFile(new URL("../action.yml", import.meta.url), "utf8");
  const validation = script(step(action, "Validate pinned revisions and paths"));
  const env = { ...process.env, OUTPUT_DIR: "results" };
  for (const value of ["auto", "true", "false"]) {
    await promisify(execFile)("bash", ["-e", "-c", validation], {
      env: { ...env, INPUT_PUBLISH: value },
    });
  }
  assert.doesNotMatch(validation, /INPUT_HARNESS|AGENT_REF/u);
  for (const value of ["", "yes", "AUTO"]) {
    await assert.rejects(
      promisify(execFile)("bash", ["-e", "-c", validation], {
        env: { ...env, INPUT_PUBLISH: value },
      }),
      /publish must be auto, true, or false/u,
    );
  }
  for (const badOutput of ["", ".", "./", "./.", "..", "../outside", "/tmp/outside"]) {
    await assert.rejects(
      promisify(execFile)("bash", ["-e", "-c", validation], {
        env: { ...env, INPUT_PUBLISH: "auto", OUTPUT_DIR: badOutput },
      }),
      /output must be a subdirectory within the caller workspace/u,
    );
  }
});

test("the action generates and forwards an invocation execution ID", async () => {
  const action = await readFile(new URL("../action.yml", import.meta.url), "utf8");
  const generate = step(action, "Generate benchmark execution ID");
  assert.match(generate, /id: execution/u);
  assert.match(generate, /crypto\.randomUUID\(\)/u);
  assert.match(action, /execution-id:\n    description: Generated identifier/u);
  assert.match(action, /value: \$\{\{ steps\.execution\.outputs\.id \}\}/u);
  assert.match(
    step(action, "Run benchmark"),
    /INPUT_EXECUTION_ID: \$\{\{ steps\.execution\.outputs\.id \}\}/u,
  );
  assert.doesNotMatch(action.slice(0, action.indexOf("outputs:")), /\n  execution-id:/u);
});

test("the action candidate shell forwards publish, the blob token, and the consumer model literally", async (t) => {
  const action = await readFile(new URL("../action.yml", import.meta.url), "utf8");
  const workspace = await mkdtemp(join(tmpdir(), "eve-action-args-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await mkdir(join(workspace, "release"));
  await writeFile(
    join(workspace, "release/action-runner.mjs"),
    "console.log(JSON.stringify({ args: process.argv.slice(2), token: process.env.EVE_BENCH_BLOB_READ_WRITE_TOKEN }));\n",
  );
  const env = {
    ...process.env,
    BENCHMARK_ACTION: workspace,
    BENCHMARK_REVISION: "a".repeat(40),
    INPUT_HARNESS: "eve",
    INPUT_AGENT_REF: "b".repeat(40),
    INPUT_AGENT_REPOSITORY: "example/agent",
    INPUT_AGENT_PATHS: '["agent"]',
    INPUT_ENVS_FROM_AGENT_URLS: "",
    INPUT_MODEL: "consumer/model with spaces",
    INPUT_DATASET: "terminal-bench-2.0",
    INPUT_ATTEMPTS: "1",
    INPUT_CONCURRENCY: "4",
    INPUT_VCPUS: "4",
    INPUT_NATIVE_BUILD: "false",
    OUTPUT_DIR: "results",
    INPUT_EVE: "",
    INPUT_TASK: "fix-git",
    INPUT_COHORT: "smoke",
    INPUT_PUBLISH: "auto",
    INPUT_EXECUTION: "local",
    BENCHMARK_PREPARE: "npm run build",
    INPUT_TEMPLATE: "snap_fixture",
    INPUT_KEEP_TEMPLATE: "true",
    EVE_BENCH_BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_fixture",
  };
  const { stdout } = await promisify(execFile)(
    "bash",
    ["-e", "-c", script(step(action, "Run benchmark"))],
    { cwd: workspace, env },
  );
  const masked = stdout.split("\n").filter((line) => line.startsWith("::add-mask::"));
  assert.deepEqual(masked, ["::add-mask::vercel_blob_rw_fixture"]);
  const { args, token } = JSON.parse(stdout.split("\n").find((line) => line.startsWith("{")));
  const value = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(value("--publish"), "auto");
  assert.equal(value("--template"), "snap_fixture");
  assert.equal(value("--keep-template"), "true");
  assert.equal(value("--harness"), "eve");
  assert.equal(value("--agent-repository"), "example/agent");
  assert.equal(value("--agent-ref"), "b".repeat(40));
  assert.equal(value("--model"), env.INPUT_MODEL);
  assert.equal(value("--task"), "fix-git");
  assert.equal(value("--cohort"), "smoke");
  assert.ok(!args.includes("--dataset"), "cohort must override the action dataset default");
  assert.equal(value("--execution"), "local");
  assert.equal(value("--prepare"), "npm run build");
  assert.equal(token, "vercel_blob_rw_fixture");
  assert.ok(!args.includes("--baseline-artifact-id") && !args.includes("--reference-artifact-ids"));
});
