import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { KNOWN_INPUTS, parseArgs, validateConfig } from "./action-runner.mjs";

/** Action inputs consumed by other steps (credentials, Vercel identifiers, artifact upload), never passed as flags. */
const NOT_FORWARDED = [
  "gateway-key",
  "source-token",
  "github-token",
  "vercel-token",
  "vercel-team-id",
  "vercel-project-id",
  "blob-token",
  "artifact-name",
];
/** Runner options the action generates itself instead of reading from an input. */
const GENERATED = ["execution-id"];
const kebab = (key) => key.replaceAll(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`);

const action = await readFile(new URL("../action.yml", import.meta.url), "utf8");
const inputs = [
  ...action
    .split("\ninputs:\n")[1]
    .split("\noutputs:")[0]
    .matchAll(/^ {2}([a-z-]+):$/gmu),
].map((match) => match[1]);
const runStep = action.split("    - name: Run benchmark\n")[1].split("    - name: ")[0];
const runScript = runStep
  .split("      run: |\n")[1]
  .split("\n")
  .map((line) => line.slice(8))
  .join("\n");
const forwarded = [
  ...new Set([...runScript.matchAll(/--([a-z-]+) "\$/gu)].map((match) => match[1])),
];
const sorted = (values) => [...values].sort();

test("every action input is forwarded to action-runner.mjs or explicitly consumed elsewhere", () => {
  assert.ok(inputs.includes("model") && inputs.length >= 25, `parsed ${inputs.length} inputs`);
  for (const name of NOT_FORWARDED)
    assert.ok(inputs.includes(name), `${name} is allowlisted but not an input`);
  assert.deepEqual(
    sorted(forwarded),
    sorted([...inputs.filter((name) => !NOT_FORWARDED.includes(name)), ...GENERATED]),
  );
  assert.deepEqual(
    sorted(forwarded),
    sorted([...KNOWN_INPUTS].map(kebab)),
    "Run benchmark flags must equal action-runner.mjs KNOWN_INPUTS",
  );
});

test("every action input is documented in README.md", async () => {
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
  for (const name of inputs)
    assert.ok(readme.includes(`\`${name}\``), `README.md does not mention \`${name}\``);
});

test("the action forwards inputs that do not apply, so validateConfig rejects them instead of dropping them", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "eve-action-forward-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await mkdir(join(workspace, "release"));
  await writeFile(
    join(workspace, "release/action-runner.mjs"),
    "console.log(JSON.stringify(process.argv.slice(2)));\n",
  );
  const env = {
    ...process.env,
    BENCHMARK_ACTION: workspace,
    BENCHMARK_REVISION: "a".repeat(40),
    INPUT_EXECUTION: "vercel-sandbox",
    INPUT_HARNESS: "pi",
    INPUT_MODEL: "m",
    INPUT_DATASET: "swe-lean",
    INPUT_ATTEMPTS: "1",
    INPUT_CONCURRENCY: "4",
    INPUT_VCPUS: "4",
    INPUT_NATIVE_BUILD: "false",
    INPUT_REASONING: "high",
    OUTPUT_DIR: "results",
    INPUT_PUBLISH: "false",
    INPUT_KEEP_TEMPLATE: "false",
    INPUT_EXECUTION_ID: "id",
  };
  const run = async (extra) =>
    JSON.parse(
      (
        await promisify(execFile)("bash", ["-e", "-c", runScript], {
          cwd: workspace,
          env: { ...env, ...extra },
        })
      ).stdout
        .trim()
        .split("\n")
        .at(-1),
    );
  for (const [extra, flag, error] of [
    [
      { INPUT_AGENT_PATHS: '["agents/app"]' },
      "--agent-paths",
      /agentPaths only applies to the eve harness/u,
    ],
    [
      { INPUT_AGENT_REPOSITORY: "vercel/eve" },
      "--agent-repository",
      /agent-repository and agent-ref must be provided together/u,
    ],
    [
      { INPUT_AGENT_REF: "main" },
      "--agent-ref",
      /agent-repository and agent-ref must be provided together/u,
    ],
    [
      { INPUT_AGENT_REPOSITORY: "vercel/eve", INPUT_AGENT_REF: "main" },
      "--agent-ref",
      /agent-ref must be an immutable 40-character commit SHA/u,
    ],
  ]) {
    const args = await run(extra);
    assert.ok(args.includes(flag), `${flag} forwarded`);
    assert.throws(() => validateConfig(parseArgs(args)), error);
  }
});
