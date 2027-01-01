#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { Session as InspectorSession } from "node:inspector/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import v8 from "node:v8";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const DEFAULT_EVE_DIST_SRC = join(REPO_ROOT, "packages", "eve", "dist", "src");
const DEFAULT_ITERATIONS = 3;
const DEFAULT_WARMUP = 1;
const DEFAULT_SAMPLING_INTERVAL_US = 200;
const WORKLOAD_NAMES = [
  "dynamic-catalog-scale",
  "memory-and-harness",
  "long-history-compaction",
  "orchestrator-fanout",
];

const NOISE_FUNCTION_NAMES = new Set(["(root)", "(idle)", "(program)", "(garbage collector)"]);

const PHASE_KEYS = ["model", "selectTools", "instructions", "turnContext", "request", "call"];

export function normalizeProfileUrl(rawUrl, repoRoot = REPO_ROOT) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    return "(native)";
  }
  let normalized = rawUrl;
  if (normalized.startsWith("file://")) {
    try {
      normalized = fileURLToPath(normalized);
    } catch {
      normalized = normalized.slice("file://".length);
    }
  }
  normalized = normalized.replaceAll("\\", "/");
  const cleanRoot = repoRoot.replaceAll("\\", "/").replace(/\/+$/u, "");
  if (normalized.startsWith(`${cleanRoot}/`)) {
    normalized = normalized.slice(cleanRoot.length + 1);
  }
  const distMarker = "/packages/eve/dist/src/";
  const distIndex = normalized.indexOf(distMarker);
  if (distIndex !== -1) {
    return `eve/${normalized.slice(distIndex + distMarker.length)}`;
  }
  if (normalized.startsWith("packages/eve/dist/src/")) {
    return `eve/${normalized.slice("packages/eve/dist/src/".length)}`;
  }
  const srcMarker = "/packages/eve/src/";
  const srcIndex = normalized.indexOf(srcMarker);
  if (srcIndex !== -1) {
    return `eve/${normalized.slice(srcIndex + srcMarker.length)}`;
  }
  if (normalized.startsWith("packages/eve/src/")) {
    return `eve/${normalized.slice("packages/eve/src/".length)}`;
  }
  const scriptsMarker = "/scripts/";
  const scriptsIndex = normalized.lastIndexOf(scriptsMarker);
  if (scriptsIndex !== -1 && !normalized.includes("node_modules")) {
    return `scripts/${normalized.slice(scriptsIndex + scriptsMarker.length)}`;
  }
  const nmMarker = "/node_modules/";
  const nmIndex = normalized.lastIndexOf(nmMarker);
  if (nmIndex !== -1) {
    return `node_modules/${normalized.slice(nmIndex + nmMarker.length)}`;
  }
  return normalized;
}

export function isEveProfileLocation(location) {
  return (
    location.startsWith("eve/") &&
    !location.startsWith("eve/vendor/") &&
    !location.startsWith("eve/evals/mock-model")
  );
}

export function aggregateCpuProfile(profile, options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const topLimit = options.topLimit ?? 12;
  const nodes = Array.isArray(profile?.nodes) ? profile.nodes : [];
  const samples = Array.isArray(profile?.samples) ? profile.samples : [];
  const timeDeltas = Array.isArray(profile?.timeDeltas) ? profile.timeDeltas : [];

  const nodeById = new Map();
  const parentById = new Map();

  for (const node of nodes) {
    nodeById.set(node.id, node);
    if (Array.isArray(node.children)) {
      for (const childId of node.children) {
        parentById.set(childId, node.id);
      }
    }
  }

  const labelCache = new Map();
  const describeNode = (nodeId) => {
    const cached = labelCache.get(nodeId);
    if (cached !== undefined) return cached;
    const node = nodeById.get(nodeId);
    const frame = node?.callFrame ?? {};
    const functionName =
      typeof frame.functionName === "string" && frame.functionName.length > 0
        ? frame.functionName
        : "(anonymous)";
    const file = normalizeProfileUrl(frame.url ?? "", repoRoot);
    const line =
      Number.isInteger(frame.lineNumber) && frame.lineNumber >= 0 ? frame.lineNumber + 1 : 0;
    const col =
      Number.isInteger(frame.columnNumber) && frame.columnNumber >= 0 ? frame.columnNumber + 1 : 0;
    const minifiedLine = line === 1 && col > 80;
    const location =
      line <= 0
        ? file
        : minifiedLine
          ? functionName === "(anonymous)"
            ? `${file}:1:${col}`
            : file
          : `${file}:${line}`;
    const key = `${functionName} @ ${location}`;
    const info = {
      file,
      functionName,
      isEve: isEveProfileLocation(file),
      isNoise:
        NOISE_FUNCTION_NAMES.has(functionName) ||
        file.startsWith("scripts/perf-observe") ||
        file === "(native)",
      key,
      line,
      location,
    };
    labelCache.set(nodeId, info);
    return info;
  };

  const statsByKey = new Map();
  let totalSampledUs = 0;
  let gcUs = 0;
  let idleUs = 0;

  const ensureEntry = (info) => {
    let entry = statsByKey.get(info.key);
    if (entry === undefined) {
      entry = {
        file: info.file,
        functionName: info.functionName,
        hitCount: 0,
        isEve: info.isEve,
        isNoise: info.isNoise,
        key: info.key,
        line: info.line,
        location: info.location,
        selfUs: 0,
        totalUs: 0,
      };
      statsByKey.set(info.key, entry);
    }
    return entry;
  };

  const sampleCount = Math.min(samples.length, timeDeltas.length);
  for (let index = 0; index < sampleCount; index += 1) {
    const nodeId = samples[index];
    const deltaUs = timeDeltas[index];
    if (!Number.isFinite(deltaUs) || deltaUs < 0) continue;

    const leafInfo = describeNode(nodeId);
    totalSampledUs += deltaUs;
    if (leafInfo.functionName === "(garbage collector)") gcUs += deltaUs;
    if (leafInfo.functionName === "(idle)") idleUs += deltaUs;

    const leafEntry = ensureEntry(leafInfo);
    leafEntry.selfUs += deltaUs;
    leafEntry.hitCount += 1;

    const seenInStack = new Set();
    let currentId = nodeId;
    while (currentId !== undefined) {
      const info = describeNode(currentId);
      if (!seenInStack.has(info.key)) {
        seenInStack.add(info.key);
        ensureEntry(info).totalUs += deltaUs;
      }
      currentId = parentById.get(currentId);
    }
  }

  const activeUs = Math.max(1, totalSampledUs - idleUs);
  const toFunctionSummary = (entry) => ({
    file: entry.file,
    functionName: entry.functionName,
    hitCount: entry.hitCount,
    isEve: entry.isEve,
    key: entry.key,
    line: entry.line,
    location: entry.location,
    selfMs: roundMs(entry.selfUs / 1_000),
    selfPct: Number(((entry.selfUs / activeUs) * 100).toFixed(2)),
    totalMs: roundMs(entry.totalUs / 1_000),
  });

  const allFunctions = [...statsByKey.values()]
    .filter((entry) => !entry.isNoise && entry.selfUs > 0)
    .sort(
      (left, right) =>
        right.selfUs - left.selfUs ||
        right.totalUs - left.totalUs ||
        left.key.localeCompare(right.key, "en"),
    )
    .map(toFunctionSummary);

  const topEveFunctions = allFunctions.filter((entry) => entry.isEve).slice(0, topLimit);

  return {
    activeMs: roundMs((totalSampledUs - idleUs) / 1_000),
    functions: allFunctions,
    gcMs: roundMs(gcUs / 1_000),
    idleMs: roundMs(idleUs / 1_000),
    sampleCount,
    topEveFunctions,
    totalSampledMs: roundMs(totalSampledUs / 1_000),
  };
}

export function summarizeDurations(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return { count: 0, maxMs: 0, meanMs: 0, medianMs: 0, minMs: 0, p95Ms: 0 };
  }
  const sorted = [...values].sort((left, right) => left - right);
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    count: sorted.length,
    maxMs: roundMs(sorted.at(-1)),
    meanMs: roundMs(sum / sorted.length),
    medianMs: roundMs(percentile(sorted, 0.5)),
    minMs: roundMs(sorted[0]),
    p95Ms: roundMs(percentile(sorted, 0.95)),
  };
}

function percentile(sorted, p) {
  const pos = (sorted.length - 1) * p;
  const low = Math.floor(pos);
  const high = Math.ceil(pos);
  return sorted[low] + (sorted[high] - sorted[low]) * (pos - low);
}

function roundMs(value) {
  return Number(value.toFixed(3));
}

export function compareProfiles(baseReport, headReport) {
  const baseWorkloads = baseReport?.workloads ?? {};
  const headWorkloads = headReport?.workloads ?? {};
  const workloadNames = [
    ...new Set([...Object.keys(baseWorkloads), ...Object.keys(headWorkloads)]),
  ].sort((left, right) => left.localeCompare(right, "en"));

  const workloads = {};
  const baseHot = new Map();
  const headHot = new Map();

  for (const name of workloadNames) {
    const base = baseWorkloads[name];
    const head = headWorkloads[name];
    if (base !== undefined && head !== undefined) {
      const baseMedian = base.total.medianMs;
      const headMedian = head.total.medianMs;
      const deltaMs = roundMs(headMedian - baseMedian);
      const deltaPct = baseMedian > 0 ? Number(((deltaMs / baseMedian) * 100).toFixed(2)) : 0;

      const phaseDiffs = {};
      const phaseNames = new Set([
        ...Object.keys(base.phases ?? {}),
        ...Object.keys(head.phases ?? {}),
      ]);
      for (const phase of phaseNames) {
        const b = base.phases?.[phase]?.medianMs ?? 0;
        const h = head.phases?.[phase]?.medianMs ?? 0;
        phaseDiffs[phase] = {
          baseMs: roundMs(b),
          deltaMs: roundMs(h - b),
          headMs: roundMs(h),
        };
      }

      workloads[name] = {
        baseMedianMs: baseMedian,
        baseP95Ms: base.total.p95Ms,
        deltaMs,
        deltaPct,
        headMedianMs: headMedian,
        headP95Ms: head.total.p95Ms,
        heapDeltaKB: {
          base: base.heap?.deltaKB ?? 0,
          delta: roundMs((head.heap?.deltaKB ?? 0) - (base.heap?.deltaKB ?? 0)),
          head: head.heap?.deltaKB ?? 0,
        },
        phases: phaseDiffs,
      };
    }

    for (const fn of base?.cpu?.functions ?? []) {
      if (!fn.isEve) continue;
      const prev = baseHot.get(fn.key) ?? {
        functionName: fn.functionName,
        key: fn.key,
        location: fn.location,
        selfMs: 0,
      };
      prev.selfMs += fn.selfMs;
      baseHot.set(fn.key, prev);
    }

    for (const fn of head?.cpu?.functions ?? []) {
      if (!fn.isEve) continue;
      const prev = headHot.get(fn.key) ?? {
        functionName: fn.functionName,
        key: fn.key,
        location: fn.location,
        selfMs: 0,
      };
      prev.selfMs += fn.selfMs;
      headHot.set(fn.key, prev);
    }
  }

  const allFnKeys = new Set([...baseHot.keys(), ...headHot.keys()]);
  const functionDiffs = [];
  for (const key of allFnKeys) {
    const baseEntry = baseHot.get(key);
    const headEntry = headHot.get(key);
    const baseSelfMs = roundMs(baseEntry?.selfMs ?? 0);
    const headSelfMs = roundMs(headEntry?.selfMs ?? 0);
    const deltaMs = roundMs(headSelfMs - baseSelfMs);
    const deltaPct =
      baseSelfMs > 0 ? Number(((deltaMs / baseSelfMs) * 100).toFixed(1)) : headSelfMs > 0 ? 100 : 0;
    functionDiffs.push({
      baseSelfMs,
      deltaMs,
      deltaPct,
      functionName: headEntry?.functionName ?? baseEntry?.functionName ?? "(anonymous)",
      headSelfMs,
      key,
      location: headEntry?.location ?? baseEntry?.location ?? "(unknown)",
    });
  }

  const topRegressions = functionDiffs
    .filter((entry) => entry.deltaMs > 0)
    .sort((left, right) => right.deltaMs - left.deltaMs || left.key.localeCompare(right.key, "en"))
    .slice(0, 10);

  const topImprovements = functionDiffs
    .filter((entry) => entry.deltaMs < 0)
    .sort((left, right) => left.deltaMs - right.deltaMs || left.key.localeCompare(right.key, "en"))
    .slice(0, 10);

  return {
    baseLabel: baseReport?.metadata?.label ?? baseReport?.metadata?.sha ?? "base",
    headLabel: headReport?.metadata?.label ?? headReport?.metadata?.sha ?? "head",
    topImprovements,
    topRegressions,
    workloads,
  };
}

export function renderObserveMarkdown(report) {
  const workloadEntries = Object.entries(report.workloads);
  const lines = [
    "## V8 Performance Observatory",
    "",
    `Node \`${report.metadata.nodeVersion}\` · Sampling \`${report.metadata.samplingIntervalUs} µs\` · Iterations \`${report.metadata.iterations}\` (warmup \`${report.metadata.warmup}\`)${report.metadata.sha ? ` · Ref \`${report.metadata.sha}\`` : ""}`,
    "",
    "### Workload latency & heap",
    "",
    "| Workload | Turns/iter | Median | p95 | Min | Max | Heap Delta | Peak Heap Delta |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...workloadEntries.map(([name, w]) =>
      [
        `| \`${name}\``,
        w.turnsPerIteration,
        formatMs(w.total.medianMs),
        formatMs(w.total.p95Ms),
        formatMs(w.total.minMs),
        formatMs(w.total.maxMs),
        formatKB(w.heap.deltaKB),
        `${formatKB(w.heap.peakDeltaKB)} |`,
      ].join(" | "),
    ),
    "",
    "### Phase breakdown (median per iteration)",
    "",
    "| Workload | model | selectTools | instructions | turnContext | request | call |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...workloadEntries.map(
      ([name, w]) =>
        [
          `| \`${name}\``,
          ...PHASE_KEYS.map((phase) => formatMs(w.phases?.[phase]?.medianMs ?? 0)),
        ].join(" | ") + " |",
    ),
  ];

  const aggregated = new Map();
  let totalActiveMs = 0;
  for (const [, w] of workloadEntries) {
    totalActiveMs += w.cpu.activeMs;
    for (const fn of w.cpu.functions) {
      if (!fn.isEve) continue;
      const existing = aggregated.get(fn.key) ?? {
        functionName: fn.functionName,
        location: fn.location,
        selfMs: 0,
        totalMs: 0,
      };
      existing.selfMs += fn.selfMs;
      existing.totalMs += fn.totalMs;
      aggregated.set(fn.key, existing);
    }
  }

  const top12 = [...aggregated.values()]
    .sort((left, right) => right.selfMs - left.selfMs || right.totalMs - left.totalMs)
    .slice(0, 12);

  if (top12.length > 0) {
    lines.push(
      "",
      "### Top 12 V8 self-time hotspots (eve)",
      "",
      "| Rank | Function | Location | Self ms | Self % | Total ms |",
      "| ---: | --- | --- | ---: | ---: | ---: |",
      ...top12.map((fn, index) => {
        const pct = totalActiveMs > 0 ? ((fn.selfMs / totalActiveMs) * 100).toFixed(1) : "0.0";
        return [
          `| ${index + 1}`,
          `\`${fn.functionName}\``,
          `\`${fn.location}\``,
          formatMs(fn.selfMs),
          `${pct}%`,
          `${formatMs(fn.totalMs)} |`,
        ].join(" | ");
      }),
    );
  }

  return `${lines.join("\n")}\n`;
}

export function renderCompareMarkdown(diff) {
  const workloadEntries = Object.entries(diff.workloads);
  const lines = [
    `## V8 Performance Observatory Diff (\`${diff.baseLabel}\` → \`${diff.headLabel}\`)`,
    "",
    "### Workload latency & heap deltas",
    "",
    "| Workload | Base Median | Head Median | Delta | Base p95 | Head p95 | Heap Delta (Base → Head) |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...workloadEntries.map(([name, entry]) =>
      [
        `| \`${name}\``,
        formatMs(entry.baseMedianMs),
        formatMs(entry.headMedianMs),
        `${formatSignedMs(entry.deltaMs)} (${formatSignedPct(entry.deltaPct)})`,
        formatMs(entry.baseP95Ms),
        formatMs(entry.headP95Ms),
        `${formatKB(entry.heapDeltaKB.base)} → ${formatKB(entry.heapDeltaKB.head)} |`,
      ].join(" | "),
    ),
  ];

  lines.push("", "### Top 10 V8 self-time regressions", "");
  if (diff.topRegressions.length === 0) {
    lines.push("_No V8 self-time regressions observed._");
  } else {
    lines.push(
      "| Delta | Function | Location | Base Self | Head Self |",
      "| ---: | --- | --- | ---: | ---: |",
      ...diff.topRegressions.map((entry) =>
        [
          `| ${formatSignedMs(entry.deltaMs)}`,
          `\`${entry.functionName}\``,
          `\`${entry.location}\``,
          formatMs(entry.baseSelfMs),
          `${formatMs(entry.headSelfMs)} |`,
        ].join(" | "),
      ),
    );
  }

  lines.push("", "### Top 10 V8 self-time improvements", "");
  if (diff.topImprovements.length === 0) {
    lines.push("_No V8 self-time improvements observed._");
  } else {
    lines.push(
      "| Delta | Function | Location | Base Self | Head Self |",
      "| ---: | --- | --- | ---: | ---: |",
      ...diff.topImprovements.map((entry) =>
        [
          `| ${formatSignedMs(entry.deltaMs)}`,
          `\`${entry.functionName}\``,
          `\`${entry.location}\``,
          formatMs(entry.baseSelfMs),
          `${formatMs(entry.headSelfMs)} |`,
        ].join(" | "),
      ),
    );
  }

  return `${lines.join("\n")}\n`;
}

function formatMs(ms) {
  return `${ms.toFixed(2)} ms`;
}

function formatSignedMs(ms) {
  return `${ms >= 0 ? "+" : ""}${ms.toFixed(2)} ms`;
}

function formatSignedPct(pct) {
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

function formatKB(kb) {
  return `${kb >= 0 ? "+" : ""}${kb.toFixed(0)} KB`;
}

export function parseCliArgs(argv) {
  const options = {
    iterations: DEFAULT_ITERATIONS,
    samplingIntervalUs: DEFAULT_SAMPLING_INTERVAL_US,
    warmup: DEFAULT_WARMUP,
    workloads: [],
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--compare") {
      const basePath = argv[index + 1];
      const headPath = argv[index + 2];
      if (basePath === undefined || headPath === undefined) {
        throw new Error("--compare requires <base.json> <head.json>");
      }
      options.compare = [basePath, headPath];
      index += 2;
      continue;
    }

    const value = argv[index + 1];
    switch (arg) {
      case "--workload":
        if (value === undefined) throw new Error("--workload requires a value");
        for (const item of value.split(",")) {
          const trimmed = item.trim();
          if (trimmed.length > 0) options.workloads.push(trimmed);
        }
        index += 1;
        break;
      case "--iterations":
        options.iterations = parsePositiveInt("--iterations", value);
        index += 1;
        break;
      case "--warmup":
        options.warmup = parseNonnegativeInt("--warmup", value);
        index += 1;
        break;
      case "--sampling-interval":
        options.samplingIntervalUs = parsePositiveInt("--sampling-interval", value);
        index += 1;
        break;
      case "--json":
        if (value === undefined) throw new Error("--json requires a path");
        options.json = value;
        index += 1;
        break;
      case "--markdown":
        if (value === undefined) throw new Error("--markdown requires a path");
        options.markdown = value;
        index += 1;
        break;
      case "--cpu-prof-dir":
        if (value === undefined) throw new Error("--cpu-prof-dir requires a directory");
        options.cpuProfDir = value;
        index += 1;
        break;
      case "--base":
        if (value === undefined) throw new Error("--base requires a git ref");
        options.base = value;
        index += 1;
        break;
      case "--eve-root":
        if (value === undefined) throw new Error("--eve-root requires a path");
        options.eveRoot = value;
        index += 1;
        break;
      case "--label":
        if (value === undefined) throw new Error("--label requires a value");
        options.label = value;
        index += 1;
        break;
      default:
        throw new Error(
          `Unknown option "${arg}". Usage: perf-observe.mjs [--workload <name>] [--iterations <n>] [--json <path>] [--markdown <path>] [--cpu-prof-dir <dir>] [--compare <base.json> <head.json>] [--base <git-ref>]`,
        );
    }
  }

  const selected = options.workloads.length > 0 ? options.workloads : [...WORKLOAD_NAMES];
  for (const name of selected) {
    if (!WORKLOAD_NAMES.includes(name)) {
      throw new Error(
        `Unknown workload "${name}". Available workloads: ${WORKLOAD_NAMES.join(", ")}`,
      );
    }
  }
  options.workloads = selected;
  return options;
}

function parsePositiveInt(flag, value) {
  const parsed = Number.parseInt(value ?? "", 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return parsed;
}

function parseNonnegativeInt(flag, value) {
  const parsed = Number.parseInt(value ?? "", 10);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${flag} must be a nonnegative integer`);
  }
  return parsed;
}

export async function loadEveModules(eveDistSrc) {
  if (!existsSync(join(eveDistSrc, "embed", "core-session.js"))) {
    throw new Error(
      `Built eve runtime not found at ${eveDistSrc}. Run \`pnpm --filter eve build:runtime\` (or \`pnpm build\`) first.`,
    );
  }
  const load = (relPath) => import(pathToFileURL(join(eveDistSrc, relPath)).href);
  const loadFirst = (...relPaths) => {
    const found = relPaths.find((relPath) => existsSync(join(eveDistSrc, relPath)));
    return load(found ?? relPaths[0]);
  };
  const [
    coreSession,
    coreAgent,
    agentPlan,
    stackTools,
    instrLayer,
    instrAuthor,
    stateAuthor,
    memoryDef,
    memoryPublic,
    harnessDef,
    textCompactionMod,
    cachedSlot,
    runtimeEffects,
    mockModelMod,
    zodMod,
  ] = await Promise.all([
    load("embed/core-session.js"),
    load("embed/core-agent.js"),
    loadFirst("runtime-stack/agent-plan.js", "compiler/stack/agent-plan.js"),
    loadFirst("runtime-stack/tools.js", "compiler/stack/tools.js"),
    load("execution/instructions/layer.js"),
    load("definitions/authoring/instructions.js"),
    load("definitions/authoring/state.js"),
    load("memory/definition.js"),
    load("public/memory/index.js"),
    load("shared/harness-definition.js"),
    load("execution/compaction/strategies/text.js"),
    load("definitions/cached-slot.js"),
    existsSync(join(eveDistSrc, "runtime-stack/runtime-effects.js"))
      ? load("runtime-stack/runtime-effects.js")
      : Promise.resolve(undefined),
    load("evals/mock-model.js"),
    import(pathToFileURL(join(eveDistSrc, "..", "..", "node_modules", "zod", "index.js")).href),
  ]);

  return {
    assembleAgentPlanLayers: agentPlan.assembleAgentPlanLayers,
    createCoreAgent: coreAgent.createCoreAgent,
    createCoreSession: coreSession.createCoreSession,
    defineHarness: harnessDef.defineHarness,
    defineInstructions: instrAuthor.defineInstructions,
    defineMemory: memoryPublic.defineMemory,
    defineMemoryProvider: memoryPublic.defineMemoryProvider,
    defineState: stateAuthor.defineState,
    defineTool: coreAgent.defineTool,
    dynamicInstructionsLayer: instrLayer.dynamicInstructionsLayer,
    forgetSessionLive: cachedSlot.forgetSessionLive,
    memory: coreSession.memory,
    memoryLayer: memoryDef.memoryLayer,
    mockModel: mockModelMod.mockModel,
    runEffects: runtimeEffects?.runEffects ?? cachedSlot.runEffects,
    textCompaction: textCompactionMod.textCompaction,
    toolLayerFor: stackTools.toolLayerFor,
    z: zodMod.z,
  };
}

function build16KBMemo(scope, epoch) {
  const rows = Array.from({ length: 64 }, (_, index) => ({
    code: `${scope}-e${epoch}-${String(index + 1).padStart(3, "0")}`,
    domain: `catalog.domain.${String((index % 8) + 1)}`,
    flags: ["read", "search", index % 2 === 0 ? "write" : "audit"],
    policy: `Deterministic policy block for ${scope} epoch ${epoch} row ${index + 1}: validate tenant isolation, audit every mutation, and apply field masks.`,
  }));
  return { epoch, rows, scope, tag: `${scope}:e${epoch}` };
}

function makePhaseRecorderHarness(eve) {
  let active = emptyPhaseAccumulator();
  const harness = eve.defineHarness({
    async model(_ctx, below) {
      const t0 = performance.now();
      const result = await below();
      active.model += performance.now() - t0;
      return result;
    },
    async selectTools(_ctx, below) {
      const t0 = performance.now();
      const result = await below();
      active.selectTools += performance.now() - t0;
      return result;
    },
    async instructions(_ctx, below) {
      const t0 = performance.now();
      const result = await below();
      active.instructions += performance.now() - t0;
      return result;
    },
    async turnContext(_ctx, below) {
      const t0 = performance.now();
      const result = await below();
      active.turnContext += performance.now() - t0;
      return result;
    },
    async request(_ctx, below) {
      const t0 = performance.now();
      const result = await below();
      active.request += performance.now() - t0;
      return result;
    },
    async call(_ctx, below) {
      const t0 = performance.now();
      const result = await below();
      active.call += performance.now() - t0;
      return result;
    },
  });
  return {
    harness,
    reset() {
      active = emptyPhaseAccumulator();
    },
    snapshot() {
      return { ...active };
    },
  };
}

function emptyPhaseAccumulator() {
  return { call: 0, instructions: 0, model: 0, request: 0, selectTools: 0, turnContext: 0 };
}

function makePlan(overrides = {}) {
  return {
    connections: { dynamic: [] },
    hooks: [],
    id: "perf-observe-agent",
    instructions: { dynamic: [] },
    memory: [],
    model: { layers: [] },
    schedules: [],
    skills: { dynamic: [] },
    subagents: [],
    tools: { dynamic: [] },
    ...overrides,
  };
}

function createStepLifecycle(eve) {
  let line = 0;
  return {
    async onPublish({ abortSignal, ctx, harness, history, publication, view }) {
      const progress = !Array.isArray(publication);
      const events = [publication]
        .flat()
        .flatMap((entry) =>
          entry && typeof entry === "object" && "events" in entry ? entry.events : [entry],
        );
      if (events.length === 0) return;
      if (!progress) line += 1;
      const currentLine = Math.max(1, line);
      const written = events.map((event, index) => ({
        event: {
          ...event,
          meta: { at: "2026-12-28T00:00:00.000Z", position: { index, line: currentLine } },
        },
        position: { index, line: currentLine },
        progress,
        view,
      }));
      await eve.runEffects(ctx, { abortSignal, conversation: history, written }, harness);
    },
  };
}

function buildDynamicCatalogWorkload(eve) {
  const toolSchema = eve.z.object({
    id: eve.z.string().optional(),
    query: eve.z.string().optional(),
  });
  const counterState = eve.defineState("perf.catalog.counter", () => ({ updates: 0 }));

  const makeToolDef = (name, tag, deferred = false) =>
    eve.defineTool({
      ...(deferred && { deferred: true }),
      description: `Catalog operation ${name} (${tag}).`,
      execute: (input) => ({ handled: name, id: input?.id ?? null, tag }),
      inputSchema: toolSchema,
    });

  const dynamicTools = [];
  let epoch = 0;
  let toggleOn = true;

  // 40 single-tool dynamic slots (20 session-cached, 20 turn-keyed) = 40 tools
  for (let index = 0; index < 40; index += 1) {
    const slug = `single-${String(index + 1).padStart(2, "0")}`;
    const turnKeyed = index >= 20;
    dynamicTools.push(
      eve.toolLayerFor({
        evaluate: async (ctx) => {
          const key = turnKeyed ? [slug, epoch] : [slug, ctx.session.id];
          const data = await ctx.memo(key, () => build16KBMemo(slug, turnKeyed ? epoch : 0));
          return makeToolDef(slug, data.tag);
        },
        kind: "tool",
        logicalPath: `tools/${slug}.ts`,
        slug,
        sourceId: `tools/${slug}.ts`,
        sourceKind: "module",
      }),
    );
  }

  // 30 multi-tool dynamic slots (15x2 + 15x3) = 75 tools
  for (let index = 0; index < 30; index += 1) {
    const slug = `multi-${String(index + 1).padStart(2, "0")}`;
    const count = index < 15 ? 2 : 3;
    const turnKeyed = index % 3 === 0;
    dynamicTools.push(
      eve.toolLayerFor({
        evaluate: async (ctx) => {
          const key = turnKeyed ? [slug, epoch] : [slug, ctx.session.id];
          const data = await ctx.memo(key, () => build16KBMemo(slug, turnKeyed ? epoch : 0));
          const entries = {};
          for (let sub = 0; sub < count; sub += 1) {
            const name = `${slug}_${sub + 1}`;
            entries[name] = makeToolDef(name, data.tag);
          }
          return entries;
        },
        kind: "tool",
        logicalPath: `tools/${slug}.ts`,
        slug,
        sourceId: `tools/${slug}.ts`,
        sourceKind: "module",
      }),
    );
  }

  // 10 conditional toggled dynamic slots (10x3) = 30 tools
  for (let index = 0; index < 10; index += 1) {
    const slug = `toggle-${String(index + 1).padStart(2, "0")}`;
    dynamicTools.push(
      eve.toolLayerFor({
        evaluate: async (ctx) => {
          if (!toggleOn) return null;
          const data = await ctx.memo([slug, ctx.session.id], () => build16KBMemo(slug, 0));
          return {
            [`${slug}_a`]: makeToolDef(`${slug}_a`, data.tag),
            [`${slug}_b`]: makeToolDef(`${slug}_b`, data.tag),
            [`${slug}_c`]: makeToolDef(`${slug}_c`, data.tag),
          };
        },
        kind: "tool",
        logicalPath: `tools/${slug}.ts`,
        slug,
        sourceId: `tools/${slug}.ts`,
        sourceKind: "module",
      }),
    );
  }

  // 15 deferred dynamic slots (10x4 + 5x3) = 55 deferred tools -> total 200 dynamic tools
  for (let index = 0; index < 15; index += 1) {
    const slug = `deferred-${String(index + 1).padStart(2, "0")}`;
    const count = index < 10 ? 4 : 3;
    dynamicTools.push(
      eve.toolLayerFor({
        evaluate: async (ctx) => {
          const data = await ctx.memo([slug, ctx.session.id], () => build16KBMemo(slug, 0));
          const entries = {};
          for (let sub = 0; sub < count; sub += 1) {
            const name = `${slug}_${sub + 1}`;
            entries[name] = makeToolDef(name, data.tag, true);
          }
          return entries;
        },
        kind: "tool",
        logicalPath: `tools/${slug}.ts`,
        slug,
        sourceId: `tools/${slug}.ts`,
        sourceKind: "module",
      }),
    );
  }

  // 80 dynamic instruction slots (55 session-cached + 25 turn-keyed)
  const dynamicInstructions = Array.from({ length: 80 }, (_, index) => {
    const slug = `instr-${String(index + 1).padStart(2, "0")}`;
    const turnKeyed = index >= 55;
    return eve.dynamicInstructionsLayer({
      evaluate: async (ctx) => {
        const key = turnKeyed ? [slug, epoch] : [slug, ctx.session.id];
        const data = await ctx.memo(key, () => build16KBMemo(slug, turnKeyed ? epoch : 0));
        return eve.defineInstructions({
          content: `Policy section ${slug} (${data.tag}): enforce structured tenant response schema.`,
        });
      },
      kind: "instructions",
      logicalPath: `instructions/${slug}.ts`,
      slug,
      sourceId: `instructions/${slug}.ts`,
      sourceKind: "module",
    });
  });

  const turns = [
    { epoch: 0, kind: "cold", text: "turn-1 cold", toggle: true },
    { epoch: 0, kind: "warm-hit", text: "turn-2 warm", toggle: true },
    { epoch: 0, kind: "warm-hit", text: "turn-3 warm", toggle: true },
    { epoch: 1, kind: "memo-update", text: "turn-4 memo-update", toggle: true },
    { epoch: 1, kind: "partial-toggle", text: "turn-5 toggle-off", toggle: false },
    { epoch: 1, kind: "partial-toggle", text: "turn-6 toggle-on", toggle: true },
    { epoch: 1, kind: "2-step-tool", text: "turn-7 [TWO_STEP]", toggle: true },
    { epoch: 1, kind: "warm-hit", text: "turn-8 warm", toggle: true },
    { epoch: 2, kind: "memo-update", text: "turn-9 memo-update", toggle: true },
  ];

  return {
    name: "dynamic-catalog-scale",
    turnsPerIteration: turns.length,
    async runIteration() {
      const recorder = makePhaseRecorderHarness(eve);
      const model = eve.mockModel({
        modelId: "perf-catalog-model",
        respond(request) {
          const msg = request.lastUserMessage ?? "";
          if (msg.includes("[TWO_STEP]")) {
            const hasStep1 = request.toolResults.some((r) => r.id.startsWith("perf-step1"));
            const hasStep2 = request.toolResults.some((r) => r.id.startsWith("perf-step2"));
            if (!hasStep1) {
              return {
                toolCalls: [
                  { id: "perf-step1-state", input: {}, name: "state_counter" },
                  { id: "perf-step1-dyn", input: { id: "a1" }, name: "single-01" },
                ],
              };
            }
            if (!hasStep2) {
              return {
                toolCalls: [{ id: "perf-step2-dyn", input: { query: "q2" }, name: "multi-01_1" }],
              };
            }
            return `two-step-ok:tools=${request.tools.length}`;
          }
          return `ack:tools=${request.tools.length}`;
        },
      });

      const plan = makePlan({
        harness: eve.defineHarness([
          recorder.harness,
          eve.defineHarness({
            instructions: async (_ctx, below) => [
              ...(await below()),
              { text: "Outer catalog policy." },
            ],
          }),
        ]),
        id: "perf-dynamic-catalog",
        instructions: { dynamic: dynamicInstructions },
        tools: { dynamic: dynamicTools },
      });

      const agent = {
        ...eve.assembleAgentPlanLayers(plan),
        id: "perf-dynamic-catalog",
        model,
        modelContextWindowTokens: 1_000_000,
        tools: {
          state_counter: eve.defineTool({
            description: "Updates durable counter state.",
            execute: () => {
              counterState.update((s) => ({ updates: s.updates + 1 }));
              return counterState.get();
            },
            inputSchema: eve.z.object({}),
          }),
        },
      };

      const session = eve.createCoreSession({ agent, storage: eve.memory() });
      try {
        for (const turn of turns) {
          epoch = turn.epoch;
          toggleOn = turn.toggle;
          await session.send(turn.text);
        }
        return recorder.snapshot();
      } finally {
        eve.forgetSessionLive(session.sessionId);
        await session.close();
      }
    },
  };
}

function buildMemoryAndHarnessWorkload(eve) {
  const emptySchema = eve.z.object({});
  const captured = new Map();

  const memLayer = eve.memoryLayer({
    ...eve.defineMemory({
      namespace: "perf-workspace",
      provider: eve.defineMemoryProvider({
        capture: {
          async "turn.completed"(ctx) {
            captured.set(ctx.memory.scope.key, (captured.get(ctx.memory.scope.key) ?? 0) + 1);
          },
        },
        recall: {
          async "turn.started"(ctx) {
            const input = JSON.stringify(ctx.turn.input);
            const match = /SHIFT=([A-Z]+)/u.exec(input);
            if (!match?.[1]) return null;
            return { messages: [{ content: `ANCHOR=${match[1]}`, id: "shift-anchor" }] };
          },
        },
      }),
      scope: ({ session }) => session.id,
      supersede: "append",
    }),
    exportName: "default",
    logicalPath: "memory/workspace.ts",
    slot: "workspace",
    sourceId: "memory/workspace.ts",
    sourceKind: "module",
  });

  const dynamicTools = Array.from({ length: 12 }, (_, index) => {
    const slug = `ws-tool-${index + 1}`;
    return eve.toolLayerFor({
      evaluate: async (ctx) => {
        const data = await ctx.memo([slug, ctx.session.id], () => build16KBMemo(slug, 0));
        return eve.defineTool({
          description: `Workspace tool ${slug} (${data.tag}).`,
          execute: () => ({ ok: true, slug }),
          inputSchema: emptySchema,
        });
      },
      kind: "tool",
      logicalPath: `tools/${slug}.ts`,
      slug,
      sourceId: `tools/${slug}.ts`,
      sourceKind: "module",
    });
  });

  const dynamicInstructions = Array.from({ length: 12 }, (_, index) => {
    const slug = `ws-instr-${index + 1}`;
    return eve.dynamicInstructionsLayer({
      evaluate: async (ctx) => {
        const data = await ctx.memo([slug, ctx.session.id], () => build16KBMemo(slug, 0));
        return eve.defineInstructions({ content: `Workspace rule ${slug} (${data.tag}).` });
      },
      kind: "instructions",
      logicalPath: `instructions/${slug}.ts`,
      slug,
      sourceId: `instructions/${slug}.ts`,
      sourceKind: "module",
    });
  });

  const turns = [
    "SHIFT=ALPHA open shift",
    "SHIFT=BETA [OVERRIDE_TC] override turn 2",
    "SHIFT=GAMMA continue shift",
    "SHIFT=DELTA [CALL_WS] sync workspace",
    "SHIFT=EPSILON verify state",
    "SHIFT=ZETA close shift",
  ];

  return {
    name: "memory-and-harness",
    turnsPerIteration: turns.length,
    async runIteration() {
      const recorder = makePhaseRecorderHarness(eve);
      const routedModel = eve.mockModel({
        modelId: "perf-routed-model",
        respond(request) {
          const msg = request.lastUserMessage ?? "";
          if (msg.includes("[CALL_WS]") && !request.toolResults.some((r) => r.id === "ws-call-1")) {
            return { toolCalls: [{ id: "ws-call-1", input: {}, name: "ws-tool-1" }] };
          }
          return `mem-ok:${request.messages.length}`;
        },
      });

      const plan = makePlan({
        harness: eve.defineHarness([
          recorder.harness,
          eve.defineHarness({
            async model() {
              return { model: routedModel, modelContextWindowTokens: 1_000_000 };
            },
            async turnContext(ctx, below) {
              if (ctx.input.includes("[OVERRIDE_TC]")) {
                return [{ content: "OVERRIDE=DIRECT", role: "user" }];
              }
              return await below();
            },
          }),
        ]),
        id: "perf-memory-harness",
        instructions: { dynamic: dynamicInstructions },
        memory: [memLayer],
        tools: { dynamic: dynamicTools },
      });

      const agent = {
        ...eve.assembleAgentPlanLayers(plan),
        id: "perf-memory-harness",
        model: routedModel,
        modelContextWindowTokens: 1_000_000,
      };

      const session = eve.createCoreSession({
        agent,
        hostPorts: { stepLifecycle: createStepLifecycle(eve) },
        storage: eve.memory(),
      });
      try {
        for (const text of turns) {
          await session.send(text);
        }
        return recorder.snapshot();
      } finally {
        eve.forgetSessionLive(session.sessionId);
        await session.close();
      }
    },
  };
}

function buildLongHistoryCompactionWorkload(eve) {
  const opaqueBlob = "opaque-provider-blob-segment-".repeat(64);
  const payloadSchema = eve.z.object({ id: eve.z.string() });

  const makePayload = (id) => ({
    id,
    records: Array.from({ length: 20 }, (_, i) => ({
      index: i + 1,
      note: `Detailed audit record ${i + 1} for ${id} carrying structured state and verification metrics.`,
      value: (i + 1) * 13,
    })),
  });

  // 20 exchanges -> expands to 80 real model messages (user + tool-call + tool-result + assistant).
  const seededHistory = [];
  for (let i = 1; i <= 20; i += 1) {
    const id = `PKT-${String(i).padStart(2, "0")}`;
    seededHistory.push(
      { role: "user", text: `Archive packet ${id}` },
      {
        parts: [
          {
            input: { id },
            name: "fetch_payload",
            output: makePayload(id),
            type: "tool",
          },
          { text: `Archived ${id}.`, type: "text" },
        ],
        role: "assistant",
      },
    );
  }

  const turns = [
    "[TOOL_LOOP] Process packet PKT-21",
    "[COMPACT_CHECK] Verify compacted history turn 1",
    "[COMPACT_CHECK] Verify compacted history turn 2",
  ];

  return {
    name: "long-history-compaction",
    turnsPerIteration: turns.length,
    async runIteration() {
      const recorder = makePhaseRecorderHarness(eve);
      const compactorModel = eve.mockModel({
        modelId: "perf-compactor",
        respond: () =>
          "CHECKPOINT_SUMMARY: Archived PKT-01 through PKT-21 with all verification records preserved.",
      });
      const turnModel = eve.mockModel({
        modelId: "perf-long-horizon",
        respond(request) {
          const msg = request.lastUserMessage ?? "";
          if (msg.includes("[TOOL_LOOP]")) {
            if (!request.toolResults.some((r) => r.id === "live-pkt-21")) {
              return {
                toolCalls: [{ id: "live-pkt-21", input: { id: "PKT-21" }, name: "fetch_payload" }],
              };
            }
            return `loop-done:messages=${request.messages.length}`;
          }
          return `followup:messages=${request.messages.length}`;
        },
      });

      const compactHarness = eve.textCompaction({
        keepRecentTokens: 2_000,
        model: compactorModel,
        thresholdTokens: 8_000,
      });

      const plan = makePlan({
        harness: eve.defineHarness([
          recorder.harness,
          compactHarness,
          eve.defineHarness({
            async request(ctx, below) {
              const req = await below();
              if (ctx.purpose !== "turn") return req;
              return {
                ...req,
                providerOptions: {
                  ...req.providerOptions,
                  synthetic: { opaqueBlob, step: ctx.step },
                },
              };
            },
          }),
        ]),
        id: "perf-long-history",
      });

      const agent = {
        ...eve.assembleAgentPlanLayers(plan),
        id: "perf-long-history",
        model: turnModel,
        modelContextWindowTokens: 1_000_000,
        tools: {
          fetch_payload: eve.defineTool({
            description: "Returns a large structured JSON payload.",
            execute: (input) => makePayload(input.id),
            inputSchema: payloadSchema,
          }),
        },
      };

      const session = eve.createCoreSession({ agent, storage: eve.memory() });
      try {
        await session.deliver({ history: seededHistory, message: turns[0] }, { detached: false });
        await session.send(turns[1]);
        await session.send(turns[2]);
        return recorder.snapshot();
      } finally {
        eve.forgetSessionLive(session.sessionId);
        await session.close();
      }
    },
  };
}

function buildOrchestratorFanoutWorkload(eve) {
  const batchSize = 8;
  const fanoutSchema = eve.z.object({
    batch: eve.z.string(),
    index: eve.z.number().int(),
  });

  const makeObserver = (name) => {
    let seen = 0;
    return eve.defineHarness({
      on: {
        "call.requested": () => {
          seen += 1;
        },
        "call.settled": () => {
          seen += 1;
        },
        "model.settled": () => {
          seen += 1;
        },
        "model.started": () => {
          seen += 1;
        },
        "turn.settled": () => {
          seen += 1;
        },
        "turn.started": () => {
          seen += 1;
          void name;
          void seen;
        },
      },
    });
  };

  const dynamicTools = Array.from({ length: 16 }, (_, index) => {
    const slug = `orch-helper-${index + 1}`;
    return eve.toolLayerFor({
      evaluate: async (ctx) => {
        const data = await ctx.memo([slug, ctx.session.id], () => build16KBMemo(slug, 0));
        return eve.defineTool({
          description: `Orchestrator helper ${slug} (${data.tag}).`,
          execute: () => ({ helper: slug }),
          inputSchema: eve.z.object({}),
        });
      },
      kind: "tool",
      logicalPath: `tools/${slug}.ts`,
      slug,
      sourceId: `tools/${slug}.ts`,
      sourceKind: "module",
    });
  });

  return {
    name: "orchestrator-fanout",
    turnsPerIteration: 4,
    async runIteration() {
      const recorder = makePhaseRecorderHarness(eve);
      const model = eve.mockModel({
        modelId: "perf-orchestrator",
        respond(request) {
          const msg = request.lastUserMessage ?? "";
          const match = /BATCH=(\w+)/u.exec(msg);
          const batch = match?.[1] ?? "b0";
          const firstId = `fan-${batch}-1`;
          if (!request.toolResults.some((r) => r.id === firstId)) {
            return {
              toolCalls: Array.from({ length: batchSize }, (_, index) => ({
                id: `fan-${batch}-${index + 1}`,
                input: { batch, index: index + 1 },
                name: "fanout_worker",
              })),
            };
          }
          return `fanout-done:${batch}`;
        },
      });

      const plan = makePlan({
        harness: eve.defineHarness([
          recorder.harness,
          makeObserver("obs-1"),
          makeObserver("obs-2"),
          makeObserver("obs-3"),
          makeObserver("obs-4"),
        ]),
        id: "perf-orchestrator",
        tools: { dynamic: dynamicTools },
      });

      const agent = {
        ...eve.assembleAgentPlanLayers(plan),
        id: "perf-orchestrator",
        model,
        modelContextWindowTokens: 1_000_000,
        tools: {
          fanout_worker: eve.defineTool({
            description: "Executes one parallel fan-out item.",
            execute: (input) => ({ batch: input.batch, index: input.index, ok: true }),
            inputSchema: fanoutSchema,
          }),
        },
      };

      const storage = eve.memory();
      const sessionId = `perf-orch-${crypto.randomUUID()}`;
      const session1 = eve.createCoreSession({ agent, sessionId, storage });
      try {
        await session1.send("BATCH=b1 initial fanout");
        await session1.send("BATCH=b2 warm fanout");
      } finally {
        await session1.close();
      }

      // Cold restore/install over persisted storage (forgetting in-memory live cache).
      eve.forgetSessionLive(sessionId);
      const session2 = eve.createCoreSession({ agent, sessionId, storage });
      try {
        await session2.send("BATCH=b3 cold restore fanout");
        await session2.send("BATCH=b4 post-restore fanout");
        return recorder.snapshot();
      } finally {
        eve.forgetSessionLive(sessionId);
        await session2.close();
      }
    },
  };
}

async function profileWorkload(workload, options) {
  for (let w = 0; w < options.warmup; w += 1) {
    await workload.runIteration();
  }

  const heapBefore = v8.getHeapStatistics().used_heap_size;
  let peakHeap = heapBefore;
  const totalDurations = [];
  const phaseSamples = Object.fromEntries(PHASE_KEYS.map((key) => [key, []]));

  const inspector = new InspectorSession();
  inspector.connect();
  let cpuProfile;
  try {
    await inspector.post("Profiler.enable");
    await inspector.post("Profiler.setSamplingInterval", {
      interval: options.samplingIntervalUs,
    });
    await inspector.post("Profiler.start");

    for (let iteration = 0; iteration < options.iterations; iteration += 1) {
      const startedAt = performance.now();
      const phases = await workload.runIteration();
      totalDurations.push(performance.now() - startedAt);
      for (const key of PHASE_KEYS) {
        phaseSamples[key].push(phases[key] ?? 0);
      }
      const currentHeap = v8.getHeapStatistics().used_heap_size;
      if (currentHeap > peakHeap) peakHeap = currentHeap;
    }

    const heapAfterLoop = v8.getHeapStatistics().used_heap_size;
    if (heapAfterLoop > peakHeap) peakHeap = heapAfterLoop;
    const stopped = await inspector.post("Profiler.stop");
    cpuProfile = stopped.profile;
    await inspector.post("Profiler.disable");
    return buildWorkloadResult(workload, {
      cpuProfile,
      heapAfter: heapAfterLoop,
      heapBefore,
      options,
      peakHeap,
      phaseSamples,
      totalDurations,
    });
  } finally {
    inspector.disconnect();
  }
}

async function buildWorkloadResult(
  workload,
  { cpuProfile, heapAfter, heapBefore, options, peakHeap, phaseSamples, totalDurations },
) {
  if (options.cpuProfDir !== undefined && cpuProfile !== undefined) {
    await mkdir(options.cpuProfDir, { recursive: true });
    await writeFile(
      join(options.cpuProfDir, `${workload.name}.cpuprofile`),
      JSON.stringify(cpuProfile),
    );
  }

  const cpu = aggregateCpuProfile(cpuProfile, { repoRoot: options.repoRoot ?? REPO_ROOT });
  const phases = Object.fromEntries(
    PHASE_KEYS.map((key) => [key, summarizeDurations(phaseSamples[key])]),
  );

  return {
    cpu,
    heap: {
      afterBytes: heapAfter,
      beforeBytes: heapBefore,
      deltaKB: roundMs((heapAfter - heapBefore) / 1_024),
      peakBytes: peakHeap,
      peakDeltaKB: roundMs((peakHeap - heapBefore) / 1_024),
    },
    phases,
    total: summarizeDurations(totalDurations),
    turnsPerIteration: workload.turnsPerIteration,
  };
}

function currentGitSha(cwd = REPO_ROOT) {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

async function runWorkloads(options) {
  const eveDistSrc = resolve(options.eveRoot ?? DEFAULT_EVE_DIST_SRC);
  const eve = await loadEveModules(eveDistSrc);
  const builders = {
    "dynamic-catalog-scale": buildDynamicCatalogWorkload,
    "long-history-compaction": buildLongHistoryCompactionWorkload,
    "memory-and-harness": buildMemoryAndHarnessWorkload,
    "orchestrator-fanout": buildOrchestratorFanoutWorkload,
  };

  const workloads = {};
  for (const name of options.workloads) {
    const workload = builders[name](eve);
    workloads[name] = await profileWorkload(workload, options);
  }

  return {
    generatedAt: new Date().toISOString(),
    metadata: {
      eveRoot: eveDistSrc,
      iterations: options.iterations,
      label: options.label,
      nodeVersion: process.version,
      samplingIntervalUs: options.samplingIntervalUs,
      sha: options.label ?? currentGitSha(),
      warmup: options.warmup,
    },
    schemaVersion: 1,
    workloads,
  };
}

export function buildProfileSubprocessArgs(scriptPath, options, overrides) {
  return [
    scriptPath,
    "--iterations",
    String(options.iterations),
    "--warmup",
    String(options.warmup),
    "--sampling-interval",
    String(options.samplingIntervalUs),
    ...options.workloads.flatMap((w) => ["--workload", w]),
    ...(overrides.eveRoot !== undefined ? ["--eve-root", resolve(overrides.eveRoot)] : []),
    "--label",
    overrides.label,
    "--json",
    overrides.jsonPath,
  ];
}

async function runBaseComparison(options) {
  const scratchDir = await mkdtemp(join(tmpdir(), "eve-perf-observe-"));
  const worktreeDir = join(scratchDir, "base-worktree");
  const baseJson = join(scratchDir, "base.json");
  const headJson = join(scratchDir, "head.json");
  const scriptPath = fileURLToPath(import.meta.url);
  let worktreeAdded = false;

  try {
    try {
      process.stderr.write(`[perf:observe] Creating detached worktree for ${options.base}...\n`);
      execFileSync("git", ["worktree", "add", "--detach", worktreeDir, options.base], {
        cwd: REPO_ROOT,
        stdio: "inherit",
      });
      worktreeAdded = true;

      process.stderr.write(`[perf:observe] Installing & building eve in base worktree...\n`);
      execFileSync(
        "pnpm",
        ["install", "--filter", "eve...", "--prefer-offline", "--frozen-lockfile"],
        {
          cwd: worktreeDir,
          stdio: "inherit",
        },
      );

      const basePkg = JSON.parse(
        await readFile(join(worktreeDir, "packages", "eve", "package.json"), "utf8"),
      );
      const buildScript = basePkg.scripts?.["build:runtime"] ? "build:runtime" : "build";
      execFileSync("pnpm", ["--filter", "eve", "run", buildScript], {
        cwd: worktreeDir,
        stdio: "inherit",
      });

      process.stderr.write(`[perf:observe] Profiling base (${options.base})...\n`);
      const baseRun = spawnSync(
        process.execPath,
        buildProfileSubprocessArgs(scriptPath, options, {
          eveRoot: join(worktreeDir, "packages", "eve", "dist", "src"),
          jsonPath: baseJson,
          label: options.base,
        }),
        { cwd: REPO_ROOT, stdio: ["ignore", "ignore", "inherit"] },
      );
      if (baseRun.status !== 0) {
        throw new Error(`Base profile failed with exit code ${String(baseRun.status)}`);
      }
    } finally {
      if (worktreeAdded) {
        try {
          execFileSync("git", ["worktree", "remove", "--force", worktreeDir], {
            cwd: REPO_ROOT,
            stdio: "ignore",
          });
        } catch {
          // Best-effort cleanup; outer finally removes scratchDir.
        }
      }
    }

    process.stderr.write(`[perf:observe] Profiling HEAD...\n`);
    const headRun = spawnSync(
      process.execPath,
      buildProfileSubprocessArgs(scriptPath, options, {
        eveRoot: options.eveRoot,
        jsonPath: headJson,
        label: options.label ?? currentGitSha() ?? "HEAD",
      }),
      { cwd: REPO_ROOT, stdio: ["ignore", "ignore", "inherit"] },
    );
    if (headRun.status !== 0) {
      throw new Error(`HEAD profile failed with exit code ${String(headRun.status)}`);
    }

    const baseReport = JSON.parse(await readFile(baseJson, "utf8"));
    const headReport = JSON.parse(await readFile(headJson, "utf8"));
    const diff = compareProfiles(baseReport, headReport);
    const markdown = renderCompareMarkdown(diff);

    if (options.json !== undefined) {
      await writeOutput(options.json, `${JSON.stringify(diff, null, 2)}\n`);
    }
    if (options.markdown !== undefined) {
      await writeOutput(options.markdown, markdown);
    }
    process.stdout.write(markdown);
  } finally {
    await rm(scratchDir, { force: true, recursive: true });
  }
}

async function writeOutput(path, content) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));

  if (options.compare !== undefined) {
    const [basePath, headPath] = options.compare;
    const baseReport = JSON.parse(await readFile(basePath, "utf8"));
    const headReport = JSON.parse(await readFile(headPath, "utf8"));
    const diff = compareProfiles(baseReport, headReport);
    const markdown = renderCompareMarkdown(diff);
    if (options.json !== undefined) {
      await writeOutput(options.json, `${JSON.stringify(diff, null, 2)}\n`);
    }
    if (options.markdown !== undefined) {
      await writeOutput(options.markdown, markdown);
    }
    process.stdout.write(markdown);
    return;
  }

  if (options.base !== undefined) {
    await runBaseComparison(options);
    return;
  }

  const report = await runWorkloads(options);
  const markdown = renderObserveMarkdown(report);

  if (options.json !== undefined) {
    await writeOutput(options.json, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (options.markdown !== undefined) {
    await writeOutput(options.markdown, markdown);
  }
  process.stdout.write(markdown);
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  await main();
}
