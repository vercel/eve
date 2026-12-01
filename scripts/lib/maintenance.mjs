import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";

/** The repository root, independent of the working directory. */
export const repoRoot = resolve(import.meta.dirname, "../..");

/** The published docs content. */
export const docsRoot = join(repoRoot, "docs");

/** Reads and parses a JSON file. */
export const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

/** Writes a value as two-space-indented JSON with a trailing newline. */
export const writeJson = (path, value) =>
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

/** Loads the TypeScript compiler the repository pins through API Extractor. */
export function loadTypeScript() {
  const require = createRequire(import.meta.url);
  return createRequire(require.resolve("@microsoft/api-extractor/package.json"))("typescript");
}

/** Every `.md` and `.mdx` file under docs/, depth first, as docs-relative POSIX paths. */
export function docsMarkdownFiles(dir = docsRoot) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return docsMarkdownFiles(path);
    return /\.mdx?$/.test(name) ? [relative(docsRoot, path).split("\\").join("/")] : [];
  });
}

/**
 * Prints a docs check's result and exits: `[label] ok — <ok>` with code 0, or
 * every `{ file, issue }` failure followed by `footer` with code 1.
 */
export function finishDocsCheck(label, failures, ok, footer = "") {
  if (failures.length === 0) {
    process.stdout.write(`[${label}] ok — ${ok}\n`);
    process.exit(0);
  }
  process.stderr.write(`[${label}] FAIL\n\n`);
  for (const { file, issue } of failures)
    process.stderr.write(`  docs/${file}\n    → ${issue}\n\n`);
  process.stderr.write(footer);
  process.exit(1);
}
