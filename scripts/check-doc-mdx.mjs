#!/usr/bin/env node
/**
 * Compiles every docs page with the MDX compiler, the way the docs site does
 * (Markdown or MDX by extension), so a syntax error such as a leaked `</...>`
 * or unbalanced JSX fails here instead of in the site build. `@mdx-js/mdx` is
 * a transitive dependency of fumadocs-mdx that the repository root cannot
 * import by bare specifier, so it is resolved from the pnpm store.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { docsMarkdownFiles, docsRoot, finishDocsCheck, repoRoot } from "./lib/maintenance.mjs";

function findMdxPackage() {
  const store = join(repoRoot, "node_modules/.pnpm");
  let match;
  try {
    match = readdirSync(store).find((name) => name.startsWith("@mdx-js+mdx@"));
  } catch {
    return null;
  }
  return match ? join(store, match, "node_modules/@mdx-js/mdx/index.js") : null;
}

const mdxPath = findMdxPackage();
if (!mdxPath) {
  process.stderr.write(
    "[docs:mdx] could not resolve @mdx-js/mdx from the pnpm store; run `pnpm install`.\n",
  );
  process.exit(1);
}
const { compile } = await import(pathToFileURL(mdxPath).href);

const files = docsMarkdownFiles().filter((file) => file !== "README.md");
const failures = [];
for (const file of files) {
  try {
    await compile(readFileSync(join(docsRoot, file), "utf8"), {
      format: file.endsWith(".mdx") ? "mdx" : "md",
    });
  } catch (error) {
    failures.push({ file, issue: String(error?.message ?? error).split("\n")[0] });
  }
}

finishDocsCheck("docs:mdx", failures, `${files.length} docs compile.`);
