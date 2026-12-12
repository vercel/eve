import { readdirSync } from "node:fs";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";

import { afterAll, afterEach, beforeEach, type TestContext } from "vitest";

const PREFIX = "[eve-stall]";
const BLOCK_WARN_MS = 5_000;
const SLOW_TEST_WARN_MS = 20_000;
const WATCHDOG_INTERVAL_MS = 250;
const HISTOGRAM_RESOLUTION_MS = 20;
const TIMEOUT_PATTERN = /^(?:Hook|Test) timed out in (\d+)ms/;
const VERBOSE = process.env.EVE_STALL_VERBOSE === "1";

interface RunningTest {
  readonly baselineHeapUsed: number;
  readonly file: string;
  readonly name: string;
  readonly startedAt: number;
  readonly timeoutMs: number;
}

const histogram = monitorEventLoopDelay({ resolution: HISTOGRAM_RESOLUTION_MS });
histogram.enable();

const reported = new Set<string>();
let running: RunningTest | undefined;
let lastTick = performance.now();

beforeEach((context) => {
  histogram.reset();
  lastTick = performance.now();
  reported.delete(context.task.id);
  running = {
    baselineHeapUsed: process.memoryUsage().heapUsed,
    file: context.task.file.filepath,
    name: context.task.fullTestName,
    startedAt: performance.now(),
    timeoutMs: context.task.timeout,
  };
  context.signal.addEventListener("abort", () => report(context, "aborted past its timeout"), {
    once: true,
  });
  context.onTestFailed(() => {
    const errors = context.task.result?.errors ?? [];
    if (errors.some((error) => TIMEOUT_PATTERN.test(error.message ?? ""))) {
      report(context, "timed out");
    }
  });
});

afterEach((context) => {
  const elapsed = running === undefined ? 0 : performance.now() - running.startedAt;
  if (elapsed >= SLOW_TEST_WARN_MS) report(context, `slow test (${Math.round(elapsed)}ms)`);
  running = undefined;
});

const watchdog = setInterval(() => {
  const now = performance.now();
  const gap = now - lastTick;
  lastTick = now;
  if (gap < BLOCK_WARN_MS || running === undefined) return;
  emit(`event loop blocked for ${Math.round(gap)}ms`);
  histogram.reset();
}, WATCHDOG_INTERVAL_MS);
watchdog.unref();

afterAll(() => {
  clearInterval(watchdog);
  histogram.disable();
}, 5_000);

function report(context: TestContext, reason: string): void {
  if (reported.has(context.task.id)) return;
  reported.add(context.task.id);
  emit(reason, context);
}

function emit(reason: string, context?: TestContext): void {
  const current = running;
  const elapsed = current === undefined ? 0 : performance.now() - current.startedAt;
  const memory = process.memoryUsage();
  const lag =
    `p50=${lagMs(50)}ms p99=${lagMs(99)}ms max=${maxLagMs()}ms ` + `samples=${histogram.count}`;
  const usage =
    `rss=${megabytes(memory.rss)}MB heapUsed=${megabytes(memory.heapUsed)}MB ` +
    `delta=+${megabytes(memory.heapUsed - (current?.baselineHeapUsed ?? memory.heapUsed))}MB ` +
    `external=${megabytes(memory.external)}MB`;
  const lines = [
    `${PREFIX} ${reason}`,
    `${PREFIX} test: ${current?.name ?? context?.task.fullTestName ?? "<unknown>"}`,
    `${PREFIX} file: ${current?.file ?? context?.task.file.filepath ?? "<unknown>"}`,
    `${PREFIX} elapsed: ${Math.round(elapsed)}ms of ${current?.timeoutMs ?? 0}ms`,
    `${PREFIX} event-loop lag: ${lag}`,
    `${PREFIX} active resources: ${resourceSummary(process.getActiveResourcesInfo())}`,
    `${PREFIX} memory: ${usage}`,
  ];

  const fileDescriptors = openFileDescriptors();
  if (fileDescriptors !== undefined) lines.push(`${PREFIX} open fds (linux): ${fileDescriptors}`);
  if (VERBOSE) lines.push(`${PREFIX} active libuv handles: ${libuvSummary()}`);

  const errors = context?.task.result?.errors;
  if (errors !== undefined && errors.length > 0) {
    const first = errors[0];
    if (first !== undefined) {
      const timedOut = TIMEOUT_PATTERN.test(first.message);
      const message = first.message.split("\n", 1)[0] ?? "";
      lines.push(`${PREFIX} error: ${timedOut ? "timed out" : message}`);
    }
  }

  try {
    console.error(lines.join("\n"));
  } catch {}
}

function lagMs(percentile: number): number {
  const value = histogram.percentile(percentile);
  return Number.isFinite(value) ? Math.round(value / 1_000_000) : -1;
}

function maxLagMs(): number {
  return Number.isFinite(histogram.max) ? Math.round(histogram.max / 1_000_000) : -1;
}

function resourceSummary(resources: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const resource of resources) {
    counts.set(resource, (counts.get(resource) ?? 0) + 1);
  }
  if (counts.size === 0) return "none";
  return [...counts].map(([type, count]) => `${type}:${count}`).join(" ");
}

function megabytes(bytes: number): number {
  return Math.round(bytes / 1_048_576);
}

function openFileDescriptors(): number | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    return readdirSync("/proc/self/fd").length;
  } catch {
    return undefined;
  }
}

function libuvSummary(): string {
  try {
    const raw: unknown = Reflect.get(process.report.getReport(), "libuv");
    const handles = Array.isArray(raw) ? raw : [];
    const counts = new Map<string, number>();
    for (const handle of handles) {
      if (typeof handle !== "object" || handle === null) continue;
      if (Reflect.get(handle, "is_active") !== true) continue;
      const type = Reflect.get(handle, "type");
      const key = typeof type === "string" ? type : "unknown";
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    if (counts.size === 0) return "none";
    return [...counts].map(([type, count]) => `${type}:${count}`).join(" ");
  } catch {
    return "unavailable";
  }
}
