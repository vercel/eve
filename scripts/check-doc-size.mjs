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
  const { docsDir = DEFAULT_DOCS_DIR, maxBytes = MAX_DOC_BYTES } = options;

  const files = walkMarkdown(docsDir);
  const failures = [];

  for (const absPath of files) {
    const rel = relative(docsDir, absPath).split("\\").join("/");
    const size = normalizedByteLength(absPath);
    if (size > maxBytes) {
      failures.push({
        file: rel,
        issue: `${formatKB(size)} exceeds the ${formatKB(maxBytes)} per-doc ceiling; split into smaller focused files or _parts/ partials`,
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
