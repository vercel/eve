#!/usr/bin/env node
import path from "node:path";
import { version } from "typescript";
import { API, flattenDiagnosticMessage } from "typescript/sync";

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

const isDeclarationFile = (file) =>
  /\.d\.[cm]?ts$/.test(file) || (file.endsWith(".ts") && path.basename(file).includes(".d."));

using api = new API();
const cfg = api.readConfigFile(TSCONFIG);
if (cfg.error) throw new Error(flattenDiagnosticMessage(cfg.error, "\n"));
const parsed = api.parseJsonConfigFileContent(cfg.config, {
  configDirectory: path.dirname(TSCONFIG),
});
using program = api.createProgram([ENTRY], {
  ...parsed.options,
  composite: false,
  incremental: false,
  noEmit: true,
});

const allFiles = program.getSourceFileNames();
const dtsCount = allFiles.filter(isDeclarationFile).length;
const repoFiles = new Map(
  allFiles
    .filter((file) => !isDeclarationFile(file))
    .map((file) => [rel(file), file])
    .filter(([r]) => !r.startsWith("..") && !r.includes("node_modules/")),
);

const adj = new Map();
for (const [from, file] of repoFiles) {
  const sf = program.getSourceFile(file);
  const next = new Set();
  for (const spec of sf?.imports ?? []) {
    const resolved = program.getResolvedModuleFromModuleSpecifier(spec, file)?.resolvedFileName;
    if (resolved && !resolved.endsWith(".d.ts") && repoFiles.has(rel(resolved)))
      next.add(rel(resolved));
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
  `[eve-core-ts-graph] ts=${version} program=${allFiles.length} repoTs=${repoFiles.size} dts=${dtsCount} reachable=${reachable.length} eveSrc=${eveSrcCount} sqlite=${reachable.some((f) => f.includes("sqlite"))}`,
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
