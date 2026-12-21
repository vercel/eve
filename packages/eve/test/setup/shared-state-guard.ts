import { afterAll, beforeAll, vi } from "vitest";

const OTEL_API = Symbol.for("opentelemetry.js.api.1");
const SETTLE_DEADLINE_MS = 1_000;
const SETTLE_POLL_MS = 25;
const GUARDED_RESOURCES = ["FSEventWrap", "TCPServerWrap"] as const;
const IGNORED_GLOBAL_NAMES = new Set([
  "AI_SDK_LOG_WARNINGS",
  "AI_SDK_TELEMETRY_INTEGRATIONS",
  "__clearDevState",
  "__eve_globals__",
  "__filePathToConsumerGroup",
  "__filePathToUrlPath",
  "__matchesFunctionsPattern",
  "__stripSrcPrefix",
  "__zod_globalConfig",
  "__zod_globalRegistry",
]);

const MUST_DRAIN_REGISTRIES = [
  "eve.harness-instrumentation-providers",
  "eve.held-session-agents",
  "eve.in-process-locks",
  "eve.in-process-webhooks",
  "eve.local-world-slots",
  "eve.local-worlds",
] as const;

const WORKFLOW_VM_KEY = "eve.workflow-vm";

const SHARED_SINGLETONS = [
  "console.error",
  "console.log",
  "console.warn",
  "Date.now",
  "Math.random",
  "process.emitWarning",
] as const;

interface Snapshot {
  readonly environment: Map<string, string | undefined>;
  readonly fetch: typeof globalThis.fetch;
  readonly globalNames: ReadonlySet<string>;
  readonly otel: ReadonlyMap<string, unknown>;
  readonly registries: ReadonlyMap<string, number>;
  readonly resources: ReadonlyMap<string, number>;
  readonly singletons: ReadonlyMap<string, unknown>;
  readonly workflowVm: unknown;
}

let startingState: Snapshot;

beforeAll(() => {
  startingState = snapshot();
});

afterAll(async () => {
  const endingState = snapshot();
  const changed = describeChanges(startingState, endingState);

  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (vi.isFakeTimers()) vi.useRealTimers();
  restoreEnvironment(startingState.environment);
  restoreFetch(startingState.fetch);
  restoreSingletons(startingState.singletons);
  restoreWorkflowVm(startingState.workflowVm);
  deleteAddedGlobals(startingState, endingState);

  changed.push(...(await leakedResources(startingState.resources)));

  if (changed.length > 0) {
    throw new Error(
      `This test file changed state its worker shares with the next file: ${changed.join(
        ", ",
      )}. Restore it before the file ends (delete the global, close the handle, restore the spy), or move the file to the isolated project.`,
    );
  }
}, 15_000);

function snapshot(): Snapshot {
  return {
    environment: new Map(Object.entries(process.env)),
    fetch: globalThis.fetch,
    globalNames: new Set(Object.getOwnPropertyNames(globalThis)),
    otel: new Map(Object.entries(otelApi()).filter(([name]) => name !== "version")),
    registries: new Map(
      MUST_DRAIN_REGISTRIES.map((key): [string, number] => [key, registrySize(key)]),
    ),
    resources: resourceCounts(),
    singletons: new Map(
      SHARED_SINGLETONS.map((name): [string, unknown] => [name, readSingleton(name)]),
    ),
    workflowVm: readWorkflowVm(),
  };
}

function describeChanges(before: Snapshot, after: Snapshot): string[] {
  const changed: string[] = [];

  if (after.fetch !== before.fetch) changed.push("globalThis.fetch (replaced)");
  if (after.workflowVm !== before.workflowVm) changed.push("eve.workflow-vm (left installed)");

  for (const name of after.globalNames) {
    if (!before.globalNames.has(name) && !IGNORED_GLOBAL_NAMES.has(name)) {
      changed.push(`globalThis.${name} (added)`);
    }
  }
  for (const name of before.globalNames) {
    if (!after.globalNames.has(name) && !IGNORED_GLOBAL_NAMES.has(name)) {
      changed.push(`globalThis.${name} (removed)`);
    }
  }
  for (const [name, value] of after.otel) {
    if (before.otel.get(name) !== value) changed.push(`the global OpenTelemetry ${name}`);
  }
  for (const name of before.otel.keys()) {
    if (!after.otel.has(name)) changed.push(`the global OpenTelemetry ${name} (removed)`);
  }
  for (const [name, value] of after.singletons) {
    if (before.singletons.get(name) !== value) changed.push(`${name} (spy left installed)`);
  }
  for (const [key, size] of after.registries) {
    const baseline = before.registries.get(key) ?? 0;
    if (size > baseline) changed.push(`${key} (${size - baseline} unreleased entries)`);
  }

  return changed;
}

function readEveGlobalSlot(key: string): unknown {
  const globals = (globalThis as { __eve_globals__?: Map<string, unknown> }).__eve_globals__;
  return globals?.get(key) ?? (globalThis as Record<symbol, unknown>)[Symbol.for(key)];
}

function registrySize(key: string): number {
  const value = readEveGlobalSlot(key);
  if (value instanceof Map) return value.size;
  if (typeof value === "object" && value !== null) {
    const record = value as { readonly keys?: unknown; readonly leasesByRun?: unknown };
    if (record.keys instanceof Map && record.leasesByRun instanceof Map) {
      return record.keys.size + record.leasesByRun.size;
    }
  }
  return 0;
}

function readWorkflowVm(): unknown {
  const holder = readEveGlobalSlot(WORKFLOW_VM_KEY);
  return typeof holder === "object" && holder !== null && "vm" in holder
    ? (holder as { readonly vm: unknown }).vm
    : undefined;
}

function restoreWorkflowVm(value: unknown): void {
  const holder = readEveGlobalSlot(WORKFLOW_VM_KEY);
  if (typeof holder === "object" && holder !== null && "vm" in holder) {
    (holder as { vm: unknown }).vm = value;
  }
}

function resourceCounts(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const type of GUARDED_RESOURCES) counts.set(type, 0);
  for (const resource of process.getActiveResourcesInfo()) {
    const current = counts.get(resource);
    if (current !== undefined) counts.set(resource, current + 1);
  }
  return counts;
}

async function leakedResources(baseline: ReadonlyMap<string, number>): Promise<string[]> {
  const deadline = Date.now() + SETTLE_DEADLINE_MS;
  let leaked = resourceGrowth(baseline);
  while (leaked.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
    leaked = resourceGrowth(baseline);
  }
  return leaked;
}

function resourceGrowth(baseline: ReadonlyMap<string, number>): string[] {
  const growth: string[] = [];
  for (const [type, count] of resourceCounts()) {
    const expected = baseline.get(type) ?? 0;
    if (count > expected) growth.push(`${count - expected} extra ${type} handle(s)`);
  }
  return growth;
}

function restoreEnvironment(environment: ReadonlyMap<string, string | undefined>): void {
  for (const key of Object.keys(process.env)) {
    if (!environment.has(key)) delete process.env[key];
  }
  for (const [key, value] of environment) {
    if (value === undefined) delete process.env[key];
    else if (process.env[key] !== value) process.env[key] = value;
  }
}

function restoreFetch(fetchImplementation: typeof globalThis.fetch): void {
  if (globalThis.fetch !== fetchImplementation) globalThis.fetch = fetchImplementation;
}

function deleteAddedGlobals(before: Snapshot, after: Snapshot): void {
  for (const name of after.globalNames) {
    if (before.globalNames.has(name) || IGNORED_GLOBAL_NAMES.has(name)) continue;
    Reflect.deleteProperty(globalThis, name);
  }
}

function readSingleton(name: string): unknown {
  const [target, property] = name.split(".") as [string, string];
  const owner = (globalThis as Record<string, unknown>)[target];
  if ((typeof owner !== "object" && typeof owner !== "function") || owner === null) {
    return undefined;
  }
  return (owner as Record<string, unknown>)[property];
}

function restoreSingletons(singletons: ReadonlyMap<string, unknown>): void {
  for (const [name, original] of singletons) {
    if (readSingleton(name) === original) continue;
    const [target, property] = name.split(".") as [string, string];
    const owner = (globalThis as Record<string, unknown>)[target];
    if ((typeof owner !== "object" && typeof owner !== "function") || owner === null) continue;
    try {
      (owner as Record<string, unknown>)[property] = original;
    } catch {}
  }
}

function otelApi(): Record<string, unknown> {
  return (globalThis as { [OTEL_API]?: Record<string, unknown> })[OTEL_API] ?? {};
}
