import { cp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const monorepoRoot = fileURLToPath(new URL("../../..", import.meta.url));

const packageDocsDir = join(packageRoot, "docs");
const oldDistDocsDir = join(packageRoot, "dist", "docs");

await rm(packageDocsDir, { recursive: true, force: true });
await rm(oldDistDocsDir, { recursive: true, force: true });
await cp(join(monorepoRoot, "docs"), packageDocsDir, { recursive: true });

// Expand `"eve:include"` partial directives into clean Markdown links in the
// packaged docs (for coding agents reading node_modules/eve/docs/).
const INCLUDE_LINE_RE = /^\[([^\]]+)\]\((\.\/_parts\/[^\s)]+)\s+"eve:include"\)$/gm;
async function walkMarkdown(dir) {
  const entries = await readdir(dir);
  const out = [];
  for (const entry of entries) {
    const full = join(dir, entry);
    const info = await stat(full);
    if (info.isDirectory()) out.push(...(await walkMarkdown(full)));
    else if (entry.endsWith(".md") || entry.endsWith(".mdx")) out.push(full);
  }
  return out;
}
for (const file of await walkMarkdown(packageDocsDir)) {
  const source = await readFile(file, "utf8");
  if (!source.includes('"eve:include"')) continue;
  const rewritten = source.replace(
    INCLUDE_LINE_RE,
    (_, label, target) => `See [${label}](${target}).`,
  );
  if (rewritten !== source) await writeFile(file, rewritten);
}

const benchmarkPage = join(packageDocsDir, "code-extension.mdx");
const page = await readFile(benchmarkPage, "utf8").catch((error) => {
  if (error.code === "ENOENT") return null;
  throw error;
});
if (page !== null) {
  const { renderBenchmarkMarkdown } = await import("../../../apps/docs/lib/evals/eve-format.ts");
  const snapshot = JSON.parse(
    await readFile(join(monorepoRoot, "apps/docs/lib/evals/eve-benchmark.json"), "utf8"),
  );
  await writeFile(
    benchmarkPage,
    page.replace(/<EveBenchmark dataset="([^"]+)" \/>/gu, (_, dataset) =>
      renderBenchmarkMarkdown(snapshot.datasets[dataset], dataset),
    ),
  );
}
