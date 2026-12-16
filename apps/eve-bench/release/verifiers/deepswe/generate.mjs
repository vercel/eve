#!/usr/bin/env node
// Regenerates the DeepSWE task.toml corrections for datasets/deepswe-lean.json.
//
// DeepSWE's verifiers, collect hooks, and reward.json run unmodified in eve-bench's separate
// verifier mode. The corrections are benchmark policy only:
//   - the agent timeout is capped at the CI budget (upstream allows three hours);
//   - every harness gets the same neutral git identity. The images configure none and the
//     prompt requires a commit, so otherwise the score depends on whether a harness invents
//     an author, not on the code.
//
// Usage: node release/verifiers/deepswe/generate.mjs <deep-swe checkout> <task>...
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const AGENT_TIMEOUT_SEC = 1200;
const GIT_IDENTITY = ["GIT_AUTHOR", "GIT_COMMITTER"]
  .flatMap((role) => [`${role}_NAME = "eve-bench"\n`, `${role}_EMAIL = "eve-bench@localhost"\n`])
  .join("");
const here = dirname(fileURLToPath(import.meta.url));
const [checkout, ...tasks] = process.argv.slice(2);
if (!checkout || tasks.length === 0)
  throw new Error("usage: generate.mjs <deep-swe checkout> <task>...");

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const corrections = [];

for (const task of tasks) {
  const toml = await readFile(join(checkout, "tasks", task, "task.toml"), "utf8");
  const timeout = /^(\[agent\]\nnetwork_mode = "[^"]*"\ntimeout_sec = )[0-9.]+$/mu;
  if (!timeout.test(toml)) throw new Error(`${task}: unexpected [agent] layout`);
  if (!/^\[environment\.env\]\n\[/mu.test(toml))
    throw new Error(`${task}: expected an empty [environment.env]`);
  const corrected = toml
    .replace(timeout, `$1${AGENT_TIMEOUT_SEC}.0`)
    .replace(/^\[environment\.env\]\n/mu, `[environment.env]\n${GIT_IDENTITY}`);

  await mkdir(join(here, task), { recursive: true });
  await writeFile(join(here, task, "task.toml"), corrected);
  corrections.push({
    task,
    files: {
      "task.toml": {
        sourceSha256: sha256(toml),
        replacement: `release/verifiers/deepswe/${task}/task.toml`,
      },
    },
  });
}

process.stdout.write(`${JSON.stringify(corrections, null, 2)}\n`);
