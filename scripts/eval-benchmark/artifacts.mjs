import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { readJsonSync } from "../lib/reports.mjs";

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const jsonl = (records) => records.map((row) => `${JSON.stringify(row)}\n`).join("");
export const optionalJson = (path) =>
  path !== undefined && existsSync(path) ? readJsonSync(path) : undefined;

export function cliArgs(script, usage) {
  const args = process.argv.slice(2);
  if (args.length < usage.split(" ").length) {
    console.error(`Usage: node scripts/eval-benchmark/${script}.mjs ${usage}`);
    process.exit(1);
  }
  return args;
}

export function recordInput(planPath, legsDir, readLegs) {
  const githubRunId = process.env.GITHUB_RUN_ID;
  if (githubRunId === undefined)
    throw new Error("GITHUB_RUN_ID is required to key benchmark records.");
  const plan = readJsonSync(planPath);
  return {
    plan,
    legs: readLegs(plan, legsDir),
    githubRunId,
    runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT ?? "1"),
  };
}

export function writeRecords(outPath, records, label) {
  writeFileSync(outPath, jsonl(records));
  const missing = records.filter((record) => record.missing !== null).length;
  console.error(`Wrote ${records.length} ${label} (${missing} missing) to ${outPath}.`);
}

// Process one item independently: every outcome contributes one count and one diagnostic.
export async function reportItem(counts, label, work) {
  try {
    const [status, detail] = await work();
    counts[status] += 1;
    console.error(`${label}: ${detail}`);
  } catch (error) {
    counts.failed += 1;
    console.error(`${label}: failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export const MIRROR_PREFIX = "imports/workflow-stress";
export const MAX_ARCHIVE_BYTES = 200 * 1024 * 1024;

export function stressOptions() {
  const {
    values: { repo, branch, "dry-run": dryRun },
  } = parseArgs({
    options: {
      "dry-run": { type: "boolean", default: false },
      repo: { type: "string", default: "vercel/eve" },
      branch: { type: "string", default: "changeset-release/main" },
    },
  });
  return { repo, branch, dryRun };
}

export function githubToken() {
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (token) return token;
  try {
    return execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
  } catch {
    throw new Error(
      "A GitHub token is required: set GITHUB_TOKEN or GH_TOKEN, or run `gh auth login`.",
    );
  }
}

export async function github(url, token, { label = url, optional = false } = {}) {
  const response = await fetch(url, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
    },
  });
  if (optional && response.status === 404) return null;
  if (!response.ok)
    throw new Error(`GET ${label} failed: ${response.status} ${response.statusText}`);
  return response;
}

export async function githubPages(path, token, max, label, entries = (body) => body) {
  const all = [];
  for (let page = 1; page <= max; page++) {
    const labelPath = `${path}&per_page=100&page=${page}`;
    const response = await github(new URL(labelPath, "https://api.github.com"), token, {
      label: labelPath,
    });
    const items = entries(await response.json());
    all.push(...items);
    if (items.length < 100) return all;
  }
  throw new Error(`More than ${max} pages of ${label}.`);
}

export function tempDirectory(prefix) {
  const path = mkdtempSync(join(tmpdir(), prefix));
  return { path, [Symbol.dispose]: () => rmSync(path, { recursive: true, force: true }) };
}

export function openArchive(dir, bytes) {
  const zip = join(dir, "artifact.zip");
  writeFileSync(zip, bytes);
  return (mode, ...args) =>
    execFileSync("unzip", [mode, zip, ...args], { encoding: "utf8", maxBuffer: MAX_ARCHIVE_BYTES });
}
