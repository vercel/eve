#!/usr/bin/env node
import path from "node:path";
import { ts } from "./guard-ast.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const EVE_SRC = "packages/eve/src/";
const ENTRY = path.join(ROOT, "packages/eve-core/src/index.ts");
const TSCONFIG = path.join(ROOT, "packages/eve-core/tsconfig.json");
const DEFAULT_TARGETS = [
  "execution/public-destination.ts",
  "execution/publish-session-events.ts",
  "execution/session-events/",
  "instrumentation/",
  "compiler/",
  "hosts/workflow/",
  "channel/",
  "runtime/types.ts",
  "runtime/channels/",
  "sandbox/",
  "execution/agent-sessions/",
  "internal/nitro/",
  "cli/",
  "sqlite",
];

const rel = (p) => path.relative(ROOT, path.resolve(p)).replaceAll("\\", "/");
const short = (p) => (p.startsWith(EVE_SRC) ? p.slice(EVE_SRC.length) : p);

const cfg = ts.readConfigFile(TSCONFIG, ts.sys.readFile);
if (cfg.error) throw new Error(ts.flattenDiagnosticMessageText(cfg.error.messageText, "\n"));
const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, path.dirname(TSCONFIG));
const program = ts.createProgram([ENTRY], {
  ...parsed.options,
  composite: false,
  incremental: false,
  noEmit: true,
});

const allFiles = program.getSourceFiles();
const dtsCount = allFiles.filter((sf) => sf.isDeclarationFile).length;
const repoFiles = new Map(
  allFiles
    .filter((sf) => !sf.isDeclarationFile)
    .map((sf) => [rel(sf.fileName), sf])
    .filter(([r]) => !r.startsWith("..") && !r.includes("node_modules/")),
);

const adj = new Map();
for (const [from, sf] of repoFiles) {
  const next = new Set();
  for (const spec of sf.imports ?? []) {
    const file = program.getResolvedModuleFromModuleSpecifier(spec, sf)?.resolvedModule
      ?.resolvedFileName;
    if (file && !file.endsWith(".d.ts") && repoFiles.has(rel(file))) next.add(rel(file));
  }
  adj.set(from, [...next].sort());
}

const entryRel = rel(ENTRY);
const parent = new Map([[entryRel, null]]);
for (const cur of parent.keys()) {
  for (const nxt of adj.get(cur) ?? []) {
    if (!parent.has(nxt)) parent.set(nxt, cur);
  }
}

const pathTo = (node) => {
  const out = [];
  for (let cur = node; cur !== null; cur = parent.get(cur) ?? null) out.push(short(cur));
  return out.reverse();
};

const reachable = [...parent.keys()];
const eveSrcCount = reachable.filter((f) => f.startsWith(EVE_SRC)).length;
console.log(
  `[eve-core-ts-graph] ts=${ts.version} program=${allFiles.length} repoTs=${repoFiles.size} dts=${dtsCount} reachable=${reachable.length} eveSrc=${eveSrcCount} sqlite=${reachable.some((f) => f.includes("sqlite"))}`,
);

for (const target of process.argv.length > 2 ? process.argv.slice(2) : DEFAULT_TARGETS) {
  const exact = target.includes("/") || target.endsWith(".ts");
  const hits = reachable.filter((f) =>
    exact ? short(f) === target || short(f).startsWith(target) : f.includes(target),
  );
  if (hits.length === 0) console.log(`  ${target}: 0`);
  else {
    const best = hits
      .map(pathTo)
      .sort((a, b) => a.length - b.length || a.at(-1).localeCompare(b.at(-1)))[0];
    console.log(`  ${target}: ${hits.length}  ${best.join(" -> ")}`);
  }
}
