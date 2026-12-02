import { existsSync, readFileSync } from "node:fs";
import { cp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const monorepoRoot = fileURLToPath(new URL("../../..", import.meta.url));

const packageDocsDir = join(packageRoot, "docs");
const oldDistDocsDir = join(packageRoot, "dist", "docs");

await rm(packageDocsDir, { recursive: true, force: true });
await rm(oldDistDocsDir, { recursive: true, force: true });
await cp(join(monorepoRoot, "docs"), packageDocsDir, { recursive: true });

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

function summarizePartial(partText, bytes) {
  const headings = [];
  const symbols = new Set();
  const lines = partText.split("\n");
  let inCode = false;

  for (const line of lines) {
    if (line.startsWith("```")) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const h = /^#{2,4}\s+(.+)$/.exec(line);
    if (h) {
      const clean = h[1]
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .trim();
      if (clean && headings.length < 6) headings.push(clean);
    }
    // Extract concise API identifiers from inline code spans
    if (symbols.size < 10) {
      for (const m of line.matchAll(/`([a-zA-Z_$][\w$.-]{2,36})(?:\(\))?`/g)) {
        const sym = m[1];
        if (
          /^(true|false|null|undefined|string|number|boolean|object|array|error|docs|agent|node|pnpm|npm|https?|GET|POST|PUT|DELETE|HEAD|PATCH)$/i.test(
            sym,
          )
        ) {
          continue;
        }
        if (sym.includes("/") || /^\d/.test(sym) || /^[a-z]+$/.test(sym)) continue;
        symbols.add(sym);
        if (symbols.size >= 10) break;
      }
    }
  }

  const sizeLabel = `${(bytes / 1000).toFixed(1)} KB`;
  const parts = [];
  if (headings.length) parts.push(`Sections: ${headings.map((h) => `*${h}*`).join(", ")}`);
  if (symbols.size) parts.push(`APIs: ${[...symbols].map((s) => `\`${s}\``).join(", ")}`);
  return { sizeLabel, detail: parts.join(" · ") };
}

// Expand `"eve:include"` partial directives into rich, scannable index entries
// showing exact headings, API symbols, and byte size so coding agents can read
// only the partial they need.
for (const file of await walkMarkdown(packageDocsDir)) {
  const source = await readFile(file, "utf8");
  if (!source.includes('"eve:include"')) continue;
  const matches = [...source.matchAll(INCLUDE_LINE_RE)];
  if (!matches.length) continue;

  let rewritten = source;
  for (const match of matches) {
    const [full, label, target] = match;
    const absTarget = resolve(dirname(file), target);
    let replacement = `- **[${label}](${target})**`;
    if (existsSync(absTarget)) {
      const partText = await readFile(absTarget, "utf8");
      const bytes = Buffer.byteLength(partText, "utf8");
      const { sizeLabel, detail } = summarizePartial(partText, bytes);
      replacement = detail
        ? `- **[${label}](${target})** (${sizeLabel}) — ${detail}`
        : `- **[${label}](${target})** (${sizeLabel})`;
    }
    rewritten = rewritten.replace(full, replacement);
  }
  if (rewritten !== source) await writeFile(file, rewritten);
}

// Generate a compact, compiler-verified API-INDEX.md listing every public
// `eve/*` import subpath and its exported values/types so coding agents don't
// need to inspect `node_modules/eve/package.json` or `node_modules/eve/dist/`.
function generateApiIndex() {
  const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  const require = createRequire(import.meta.url);
  const ts = createRequire(
    require.resolve("@microsoft/api-extractor/package.json", { paths: [monorepoRoot] }),
  )("typescript");

  const entries = [];
  for (const [key, value] of Object.entries(pkg.exports ?? {})) {
    if (key === "./package.json" || key.startsWith("./internal/")) continue;
    const declaration = typeof value === "object" ? value.types : value;
    if (typeof declaration !== "string" || !declaration.endsWith(".d.ts")) continue;
    const distDecl = resolve(packageRoot, declaration);
    const srcImpl = resolve(
      packageRoot,
      declaration.replace(/^\.\/dist\//u, "").replace(/\.d\.ts$/u, ".ts"),
    );
    const sourcePath = existsSync(distDecl) ? distDecl : existsSync(srcImpl) ? srcImpl : null;
    if (!sourcePath) continue;
    const specifier = key === "." ? "eve" : `eve/${key.slice(2)}`;
    entries.push({ specifier, sourcePath });
  }

  const program = ts.createProgram(
    entries.map((e) => e.sourcePath),
    {
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      target: ts.ScriptTarget.ES2022,
      customConditions: ["eve-source"],
      noEmit: true,
      skipLibCheck: true,
    },
  );
  const checker = program.getTypeChecker();

  const GROUPS = [
    {
      title: "Core & Agent Authoring",
      doc: "./agent-config.md",
      match: (s) =>
        [
          "eve",
          "eve/instructions",
          "eve/skills",
          "eve/context",
          "eve/local-dev",
          "eve/server",
        ].includes(s),
    },
    {
      title: "Tools, Approvals & Workflows",
      doc: "./tools/index.mdx",
      match: (s) => s.startsWith("eve/tools") || s.startsWith("eve/workflow"),
    },
    {
      title: "Channels & Auth",
      doc: "./channels/index.mdx",
      match: (s) => s.startsWith("eve/channels") || s === "eve/agents/auth",
    },
    {
      title: "Connections",
      doc: "./connections/index.mdx",
      match: (s) => s.startsWith("eve/connections"),
    },
    {
      title: "Sandboxes",
      doc: "./sandbox/index.mdx",
      match: (s) => s.startsWith("eve/sandbox"),
    },
    {
      title: "Memory & Schedules",
      doc: "./memory/index.mdx",
      match: (s) => s.startsWith("eve/memory") || s.startsWith("eve/schedules"),
    },
    {
      title: "Hooks, Sessions, Events & Instrumentation",
      doc: "./guides/hooks.md",
      match: (s) =>
        s.startsWith("eve/hooks") ||
        s.startsWith("eve/sessions") ||
        s.startsWith("eve/events") ||
        s.startsWith("eve/instrumentation"),
    },
    {
      title: "Client SDK & Framework Adapters",
      doc: "./guides/frontend/index.mdx",
      match: (s) =>
        [
          "eve/client",
          "eve/react",
          "eve/vue",
          "eve/svelte",
          "eve/solid",
          "eve/next",
          "eve/vercel",
          "eve/nuxt",
          "eve/sveltekit",
          "eve/tanstack",
          "eve/vite",
        ].includes(s),
    },
    {
      title: "Evals",
      doc: "./evals/index.mdx",
      match: (s) => s.startsWith("eve/evals"),
    },
    {
      title: "Extensions & Models",
      doc: "./extensions/index.md",
      match: (s) => s.startsWith("eve/extension") || s.startsWith("eve/models") || s === "eve/ai",
    },
    {
      title: "Experimental",
      doc: "./reference/typescript-api.md",
      match: (s) => s.startsWith("eve/experimental/"),
    },
  ];

  const rowsByGroup = new Map(GROUPS.map((g) => [g.title, []]));
  const otherRows = [];

  for (const { specifier, sourcePath } of entries) {
    const sf = program.getSourceFile(sourcePath);
    if (!sf) continue;
    const modSym = checker.getSymbolAtLocation(sf);
    if (!modSym) continue;
    const exports = checker.getExportsOfModule(modSym);
    const values = [];
    const types = [];
    for (const sym of exports) {
      const name = sym.getName();
      if (name === "default") continue;
      let target = sym;
      if ((sym.flags & ts.SymbolFlags.Alias) !== 0) {
        try {
          target = checker.getAliasedSymbol(sym);
        } catch {
          target = sym;
        }
      }
      const isValue = (target.flags & ts.SymbolFlags.Value) !== 0;
      if (isValue) values.push(name);
      else types.push(name);
    }
    values.sort();
    types.sort();
    const parts = [];
    if (values.length) {
      const shown = values.slice(0, 32).join(", ");
      parts.push(values.length > 32 ? `${shown}, … (+${values.length - 32})` : shown);
    }
    if (types.length) {
      const limit = values.length ? 6 : 12;
      const shown = types.slice(0, limit).join(", ");
      parts.push(
        `types: ${types.length > limit ? `${shown}, … (+${types.length - limit})` : shown}`,
      );
    }
    const line = `- \`${specifier}\`: ${parts.join(" · ") || "(default export)"}`;
    const group = GROUPS.find((g) => g.match(specifier));
    if (group) rowsByGroup.get(group.title).push(line);
    else otherRows.push(line);
  }

  const out = [
    "# eve Public API Index",
    "",
    "Auto-generated from this installed `eve` package's public exports. Use this index to find exact import subpaths and exported value/type names without reading `node_modules/eve/package.json` or `node_modules/eve/dist/`.",
    "",
  ];
  for (const g of GROUPS) {
    const rows = rowsByGroup.get(g.title);
    if (!rows?.length) continue;
    out.push(`## ${g.title} ([docs](${g.doc}))`, "", ...rows, "");
  }
  if (otherRows.length) {
    out.push("## Other", "", ...otherRows, "");
  }
  return `${out.join("\n").trim()}\n`;
}

const apiIndex = generateApiIndex();
await writeFile(join(packageDocsDir, "API-INDEX.md"), apiIndex);

// Link API-INDEX.md right at the top of packaged docs/README.md
const readmePath = join(packageDocsDir, "README.md");
if (existsSync(readmePath)) {
  const readme = await readFile(readmePath, "utf8");
  const needle = "## Find the page for your task";
  if (readme.includes(needle) && !readme.includes("./API-INDEX.md")) {
    await writeFile(
      readmePath,
      readme.replace(
        needle,
        `For exact import subpaths, exported functions, and types in this installed version, read [API Index](./API-INDEX.md) instead of inspecting \`node_modules/eve/dist/\`.\n\n${needle}`,
      ),
    );
  }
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
