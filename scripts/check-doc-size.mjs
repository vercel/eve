#!/usr/bin/env node
/**
 * CI guard that enforces a per-file size ceiling on `docs/` Markdown files so
 * coding agents can read any doc page in a single tool call without triggering
 * harness truncation or disk-spill loops:
 *
 *   - Claude Code Bash output cap: 30,000 chars (spills to disk above that)
 *   - eve built-in `offloadContent` default: 20,000 bytes (~5,000 tokens)
 *   - Codex CLI `tool_output_token_limit`: 10,000 tokens (~35-40 KB)
 *   - OpenCode / Pi / eve `read_file`: 50 KiB (51,200 B) / 2,000 lines
 *
 * Every `.md`/`.mdx` file under `docs/` must stay at or below MAX_DOC_BYTES
 * (20,000 bytes). Pre-existing oversized pages are recorded in
 * `scripts/doc-size-baseline.json` so they cannot grow while being split.
 *
 *   node ./scripts/check-doc-size.mjs            validate against ceiling + baseline
 *   node ./scripts/check-doc-size.mjs --ratchet  lower or remove baseline entries that shrank
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_DOC_BYTES = 20_000;

const DEFAULT_DOCS_DIR = resolve(fileURLToPath(new URL("../docs", import.meta.url)));
const DEFAULT_BASELINE_PATH = resolve(
  fileURLToPath(new URL("./doc-size-baseline.json", import.meta.url)),
);

function walkMarkdown(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = `${dir}/${entry}`;
    const stat = statSync(full);
    if (stat.isDirectory()) {
      out.push(...walkMarkdown(full));
    } else if (entry.endsWith(".md") || entry.endsWith(".mdx")) {
      out.push(full);
    }
  }
  return out;
}

function formatKB(bytes) {
  return `${(bytes / 1000).toFixed(1)} KB (${bytes.toLocaleString("en-US")} B)`;
}

export function loadBaseline(baselinePath = DEFAULT_BASELINE_PATH) {
  if (!existsSync(baselinePath)) return {};
  const parsed = JSON.parse(readFileSync(baselinePath, "utf8"));
  return parsed.files ?? {};
}

export function checkDocSizes(options = {}) {
  const {
    docsDir = DEFAULT_DOCS_DIR,
    baseline = loadBaseline(options.baselinePath ?? DEFAULT_BASELINE_PATH),
    maxBytes = MAX_DOC_BYTES,
  } = options;

  const files = walkMarkdown(docsDir);
  const actualByRel = new Map();
  for (const absPath of files) {
    const rel = relative(docsDir, absPath).split("\\").join("/");
    actualByRel.set(rel, statSync(absPath).size);
  }

  const failures = [];
  const staleBaseline = [];

  for (const [rel, size] of [...actualByRel.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const recorded = baseline[rel];
    if (recorded === undefined) {
      if (size > maxBytes) {
        failures.push({
          file: rel,
          issue: `${formatKB(size)} exceeds the ${formatKB(maxBytes)} per-doc ceiling; split this page into smaller focused docs`,
        });
      }
      continue;
    }

    if (size > recorded) {
      failures.push({
        file: rel,
        issue: `grandfathered doc grew from ${formatKB(recorded)} to ${formatKB(size)} (ceiling is ${formatKB(maxBytes)}); move new material to a focused sibling page instead of growing this file`,
      });
    } else if (size <= maxBytes) {
      staleBaseline.push({
        file: rel,
        issue: `now ${formatKB(size)} (within the ${formatKB(maxBytes)} ceiling); remove \`${rel}\` from scripts/doc-size-baseline.json (run \`node ./scripts/check-doc-size.mjs --ratchet\`)`,
      });
    }
  }

  for (const rel of Object.keys(baseline).sort()) {
    if (!actualByRel.has(rel)) {
      staleBaseline.push({
        file: rel,
        issue: `baseline entry no longer exists; remove \`${rel}\` from scripts/doc-size-baseline.json (run \`node ./scripts/check-doc-size.mjs --ratchet\`)`,
      });
    }
  }

  return {
    failures: [...failures, ...staleBaseline],
    checkedCount: actualByRel.size,
    grandfatheredCount: Object.keys(baseline).length,
    actualByRel,
  };
}

export function ratchetBaseline(options = {}) {
  const {
    docsDir = DEFAULT_DOCS_DIR,
    baselinePath = DEFAULT_BASELINE_PATH,
    maxBytes = MAX_DOC_BYTES,
  } = options;

  const parsed = existsSync(baselinePath)
    ? JSON.parse(readFileSync(baselinePath, "utf8"))
    : {
        _description:
          "Ratcheting byte-size baseline for pre-existing docs/ files over MAX_DOC_BYTES (20,000 bytes). Existing entries may only shrink or be removed; never raise a baseline or add new files.",
        maxBytes,
        files: {},
      };
  const currentBaseline = parsed.files ?? {};

  const actualByRel = new Map();
  for (const absPath of walkMarkdown(docsDir)) {
    const rel = relative(docsDir, absPath).split("\\").join("/");
    actualByRel.set(rel, statSync(absPath).size);
  }

  const nextFiles = {};
  for (const rel of Object.keys(currentBaseline).sort()) {
    const actual = actualByRel.get(rel);
    if (actual === undefined) continue; // deleted or renamed
    if (actual <= maxBytes) continue; // now under ceiling
    // Never raise a recorded baseline.
    nextFiles[rel] = Math.min(currentBaseline[rel], actual);
  }

  const nextPayload = {
    _description: parsed._description,
    maxBytes,
    files: nextFiles,
  };
  writeFileSync(baselinePath, `${JSON.stringify(nextPayload, null, 2)}\n`);
  return nextFiles;
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? "")) {
  if (process.argv.includes("--ratchet")) {
    const next = ratchetBaseline();
    process.stdout.write(
      `[docs:size] ratcheted baseline — ${Object.keys(next).length} grandfathered file(s) remaining.\n`,
    );
    process.exit(0);
  }

  const { failures, checkedCount, grandfatheredCount } = checkDocSizes();
  if (failures.length === 0) {
    process.stdout.write(
      `[docs:size] ok — ${checkedCount} files checked (ceiling ${MAX_DOC_BYTES.toLocaleString("en-US")} B, ${grandfatheredCount} grandfathered).\n`,
    );
    process.exit(0);
  }

  process.stderr.write("[docs:size] FAIL\n\n");
  for (const { file, issue } of failures) {
    process.stderr.write(`  docs/${file}\n    → ${issue}\n\n`);
  }
  process.stderr.write(
    [
      `Every Markdown file under docs/ must be <= ${MAX_DOC_BYTES.toLocaleString("en-US")} bytes (~5,000 tokens)`,
      "so coding agents can read a page in a single tool call without truncation or disk-spill loops.",
      "Pre-existing oversized pages in scripts/doc-size-baseline.json may not grow; split new content",
      "into focused pages and run `node ./scripts/check-doc-size.mjs --ratchet` as pages shrink.",
      "",
    ].join("\n"),
  );
  process.exit(1);
}
