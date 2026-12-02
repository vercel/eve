#!/usr/bin/env node
/**
 * CI guard enforcing a per-file size ceiling on `docs/` Markdown files so
 * coding agents can read any doc page in a single tool call without hitting
 * harness output truncation or disk-spill limits:
 *
 *   - Claude Code Bash output cap: 30,000 chars (spills to disk above that)
 *   - eve built-in `offloadContent` default: 20,000 bytes (~5,000 tokens)
 *   - Codex CLI `tool_output_token_limit`: 10,000 tokens (~35-40 KB)
 *   - OpenCode / Pi / eve `read_file`: 50 KiB (51,200 B) / 2,000 lines
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_DOC_BYTES = 20_000;

// Temporary exceptions for pre-existing oversized docs (removed in #7085).
// Entries may not grow; new docs must stay <= MAX_DOC_BYTES.
export const GRANDFATHERED_MAX_BYTES = {
  "agent-config.md": 40_354,
  "channels/board.mdx": 24_591,
  "channels/custom.mdx": 50_636,
  "channels/discord/reference.mdx": 30_864,
  "channels/eve.mdx": 37_405,
  "channels/mcp.mdx": 30_948,
  "channels/slack/index.mdx": 22_208,
  "channels/slack/reference.mdx": 99_897,
  "code-extension.mdx": 20_465,
  "concepts/built-in-tools.md": 32_475,
  "concepts/execution-model-and-durability.mdx": 33_040,
  "concepts/sessions-runs-and-streaming.md": 48_229,
  "connections/index.mdx": 29_286,
  "connections/mcp.mdx": 24_491,
  "dynamic-schedules.mdx": 33_619,
  "extensions/index.md": 23_350,
  "guides/auth-and-route-protection.md": 34_325,
  "guides/client/streaming.mdx": 20_127,
  "guides/dynamic-capabilities/index.md": 23_668,
  "guides/frontend/use-eve-agent/index.mdx": 32_531,
  "guides/hooks.md": 21_227,
  "guides/remote-agents.md": 20_561,
  "human-in-the-loop.md": 28_725,
  "memory/index.mdx": 20_563,
  "reference/cli/index.md": 42_224,
  "reference/typescript-api.md": 41_959,
  "sandbox/custom-providers.mdx": 20_467,
  "tools/index.mdx": 30_858,
  "tools/workflows.mdx": 59_665,
};

const DEFAULT_DOCS_DIR = resolve(fileURLToPath(new URL("../docs", import.meta.url)));

function walkMarkdown(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = `${dir}/${entry}`;
    if (statSync(full).isDirectory()) {
      out.push(...walkMarkdown(full));
    } else if (entry.endsWith(".md") || entry.endsWith(".mdx")) {
      out.push(full);
    }
  }
  return out;
}

function normalizedByteLength(absPath) {
  return Buffer.byteLength(readFileSync(absPath, "utf8").replaceAll("\r\n", "\n"), "utf8");
}

function formatKB(bytes) {
  return `${(bytes / 1000).toFixed(1)} KB (${bytes.toLocaleString("en-US")} B)`;
}

export function checkDocSizes(options = {}) {
  const {
    docsDir = DEFAULT_DOCS_DIR,
    maxBytes = MAX_DOC_BYTES,
    exceptions = GRANDFATHERED_MAX_BYTES,
  } = options;

  const files = walkMarkdown(docsDir);
  const failures = [];

  for (const absPath of files) {
    const rel = relative(docsDir, absPath).split("\\").join("/");
    const size = normalizedByteLength(absPath);
    const limit = exceptions[rel] ?? maxBytes;
    if (size > limit) {
      failures.push({
        file: rel,
        issue:
          exceptions[rel] !== undefined
            ? `grandfathered doc grew from ${formatKB(limit)} to ${formatKB(size)} (ceiling is ${formatKB(maxBytes)}); split new content into a focused file`
            : `${formatKB(size)} exceeds the ${formatKB(maxBytes)} per-doc ceiling; split into smaller focused files`,
      });
    }
  }

  failures.sort((a, b) => a.file.localeCompare(b.file));
  return { failures, checkedCount: files.length };
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? "")) {
  const { failures, checkedCount } = checkDocSizes();
  if (failures.length === 0) {
    process.stdout.write(
      `[docs:size] ok — ${checkedCount} files checked (ceiling ${MAX_DOC_BYTES.toLocaleString("en-US")} B).\n`,
    );
    process.exit(0);
  }

  process.stderr.write("[docs:size] FAIL\n\n");
  for (const { file, issue } of failures) {
    process.stderr.write(`  docs/${file}\n    → ${issue}\n\n`);
  }
  process.stderr.write(
    `Every Markdown file under docs/ must be <= ${MAX_DOC_BYTES.toLocaleString("en-US")} bytes (~5,000 tokens) so coding agents can read a page in a single tool call without truncation or disk-spill loops.\n`,
  );
  process.exit(1);
}
