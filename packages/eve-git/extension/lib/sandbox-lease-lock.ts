import { SpanStatusCode, trace } from "@opentelemetry/api";
import type { SandboxSession } from "eve/sandbox";

import { shellQuote } from "./shell.ts";

export const LEASE_LOCK_PATH = "/tmp/eve-github-lease.lock";

const GUARD_PATH = `${LEASE_LOCK_PATH}.guard`;

const STALE_AFTER_SECONDS = 10 * 60;
const GUARD_STALE_AFTER_SECONDS = 60;
const FAST_RELEASE_MAX_AGE_MS = 5 * 60 * 1_000;
const ACQUIRED_MARKER = "acquired";
export const LEASE_WAIT_MS = 60_000;
const POLL_MS = 250;
const BUSY_EXIT_CODE = 75;

export class SandboxLeaseTimeoutError extends Error {
  constructor() {
    super(
      "Another GitHub command in this sandbox is still using its credentials. Try again shortly.",
    );
    this.name = "SandboxLeaseTimeoutError";
  }
}

function acquireCommand(owner: string): string {
  const lock = shellQuote(LEASE_LOCK_PATH);
  const guard = shellQuote(GUARD_PATH);
  const id = shellQuote(owner);
  return [
    `if mkdir ${lock} 2>/dev/null; then printf '%s' ${id} > ${lock}/owner; printf '%s' ${ACQUIRED_MARKER}; exit 0; fi`,
    `if [ "$(cat ${lock}/owner 2>/dev/null)" = ${id} ]; then exit 0; fi`,
    `age() { now=$(date +%s); echo $(( now - $(date -r "$1" +%s 2>/dev/null || echo "$now") )); }`,
    `[ "$(age ${lock})" -ge ${STALE_AFTER_SECONDS} ] || exit ${BUSY_EXIT_CODE}`,
    `if ! mkdir ${guard} 2>/dev/null; then`,
    `  [ "$(age ${guard})" -ge ${GUARD_STALE_AFTER_SECONDS} ] && rmdir ${guard} 2>/dev/null`,
    `  exit ${BUSY_EXIT_CODE}`,
    `fi`,
    `[ "$(age ${lock})" -ge ${STALE_AFTER_SECONDS} ] && rm -rf ${lock}`,
    `status=${BUSY_EXIT_CODE}`,
    `if mkdir ${lock} 2>/dev/null; then printf '%s' ${id} > ${lock}/owner; printf '%s' ${ACQUIRED_MARKER}; status=0; fi`,
    `rmdir ${guard}`,
    `exit "$status"`,
  ].join("\n");
}

const RELEASE_MARGIN_SECONDS = 60;
const FRESH_BELOW_SECONDS = STALE_AFTER_SECONDS - RELEASE_MARGIN_SECONDS;

function beginReleaseCommand(owner: string): string {
  const lock = shellQuote(LEASE_LOCK_PATH);
  const guard = shellQuote(GUARD_PATH);
  const id = shellQuote(owner);
  return [
    `age() { now=$(date +%s); echo $(( now - $(date -r "$1" +%s 2>/dev/null || echo "$now") )); }`,
    `guarded=0`,
    `for _ in $(seq 20); do`,
    `  if mkdir ${guard} 2>/dev/null; then guarded=1; break; fi`,
    `  [ "$(age ${guard})" -ge ${GUARD_STALE_AFTER_SECONDS} ] && rmdir ${guard} 2>/dev/null`,
    `  sleep 0.1`,
    `done`,
    `fresh=0`,
    `[ "$(age ${lock})" -lt ${FRESH_BELOW_SECONDS} ] && fresh=1`,
    `held=0`,
    `if [ "$(cat ${lock}/owner 2>/dev/null)" = ${id} ]; then held=1; fi`,
    `printf '%s %s %s' "$guarded" "$held" "$fresh"`,
  ].join("\n");
}

function finishReleaseCommand(
  owner: string,
  guarded: boolean,
  cleanupPaths: readonly string[] = [],
): string {
  const lock = shellQuote(LEASE_LOCK_PATH);
  const guard = shellQuote(GUARD_PATH);
  const id = shellQuote(owner);
  return [
    `if [ "$(cat ${lock}/owner 2>/dev/null)" = ${id} ]; then rm -rf ${lock}; fi`,
    ...(guarded ? [`rmdir ${guard}`] : []),
    ...(cleanupPaths.length > 0 ? [`rm -rf -- ${cleanupPaths.map(shellQuote).join(" ")}`] : []),
  ].join("\n");
}

function waitForRetry(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, POLL_MS);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export interface LeaseAcquisition {
  readonly monoMs: number;
  readonly wallMs: number;
}

export async function acquireSandboxLeaseLock(
  sandbox: SandboxSession,
  owner: string,
  signal?: AbortSignal,
  waitMs = LEASE_WAIT_MS,
): Promise<LeaseAcquisition | undefined> {
  const deadline = Date.now() + waitMs;
  const command = acquireCommand(owner);
  const span = trace.getTracer("eve.git").startSpan("agent.github.lease.wait");
  let attempts = 0;
  let outcome: "acquired" | "timed_out" | "cancelled" | "failed" = "failed";
  let acquired: LeaseAcquisition | undefined;
  try {
    for (;;) {
      signal?.throwIfAborted();
      attempts += 1;
      const wallMs = Date.now();
      const monoMs = performance.now();
      const attempt = signal
        ? await sandbox.run({ command, signal })
        : await sandbox.run({ command });
      if (attempt.exitCode === 0) {
        outcome = "acquired";
        if (attempt.stdout.trim() === ACQUIRED_MARKER) {
          acquired = { monoMs, wallMs };
        }
        break;
      }
      if (attempt.exitCode !== BUSY_EXIT_CODE) {
        throw new Error(
          `Could not lock this sandbox's GitHub credentials: ${attempt.stderr.trim() || `exit code ${attempt.exitCode}`}.`,
        );
      }
      if (Date.now() >= deadline) {
        outcome = "timed_out";
        throw new SandboxLeaseTimeoutError();
      }
      await waitForRetry(signal);
    }
  } catch (error) {
    if (signal?.aborted) outcome = "cancelled";
    throw error;
  } finally {
    span.setAttributes({
      "agent.github.lease.attempts": attempts,
      "agent.github.lease.outcome": outcome,
    });
    if (outcome === "timed_out" || outcome === "failed") {
      span.setStatus({ code: SpanStatusCode.ERROR });
    }
    span.end();
  }
  return acquired;
}

function canSkipBeginRelease(acquired: LeaseAcquisition | undefined): boolean {
  if (acquired === undefined) return false;
  const wallElapsed = Date.now() - acquired.wallMs;
  const monoElapsed = performance.now() - acquired.monoMs;
  return (
    wallElapsed >= 0 &&
    wallElapsed < FAST_RELEASE_MAX_AGE_MS &&
    monoElapsed >= 0 &&
    monoElapsed < FAST_RELEASE_MAX_AGE_MS
  );
}

export async function releaseSandboxLeaseLock(
  sandbox: SandboxSession,
  owner: string,
  cleanup: (() => PromiseLike<void>) | undefined,
  cleanupPaths?: readonly string[],
  onCleanupPathsRemoved?: () => void,
  acquired?: LeaseAcquisition,
): Promise<void> {
  if (canSkipBeginRelease(acquired)) {
    try {
      await cleanup?.();
    } finally {
      await runFinishRelease(sandbox, owner, false, cleanupPaths, onCleanupPathsRemoved);
    }
    return;
  }
  let guarded = false;
  let held: boolean | undefined;
  let fresh = false;
  try {
    const begun = await sandbox.run({ command: beginReleaseCommand(owner) });
    const [guard, holder, young] = begun.stdout.trim().split(" ");
    if (begun.exitCode === 0 && young !== undefined) {
      guarded = guard === "1";
      held = holder === "1";
      fresh = young === "1";
    }
  } catch {}
  if (held !== undefined && !guarded && !fresh) return;
  try {
    if (held === undefined || held) await cleanup?.();
  } finally {
    await runFinishRelease(sandbox, owner, guarded, cleanupPaths, onCleanupPathsRemoved);
  }
}

export interface SandboxLeaseLockOptions {
  readonly cleanup?: () => PromiseLike<void>;
  readonly cleanupPaths?: readonly string[];
  readonly onCleanupPathsRemoved?: () => void;
  readonly signal?: AbortSignal;
}

export async function withSandboxLeaseLock<T>(
  sandbox: SandboxSession,
  owner: string,
  run: () => PromiseLike<T>,
  { cleanup, cleanupPaths, onCleanupPathsRemoved, signal }: SandboxLeaseLockOptions = {},
): Promise<T> {
  const acquired = await acquireSandboxLeaseLock(sandbox, owner, signal);
  try {
    return await run();
  } finally {
    await releaseSandboxLeaseLock(
      sandbox,
      owner,
      cleanup,
      cleanupPaths,
      onCleanupPathsRemoved,
      acquired,
    );
  }
}

async function runFinishRelease(
  sandbox: SandboxSession,
  owner: string,
  guarded: boolean,
  cleanupPaths: readonly string[] | undefined,
  onCleanupPathsRemoved: (() => void) | undefined,
): Promise<void> {
  try {
    const finished = await sandbox.run({
      command: finishReleaseCommand(owner, guarded, cleanupPaths),
    });
    if (finished.exitCode === 0 && cleanupPaths && cleanupPaths.length > 0) {
      onCleanupPathsRemoved?.();
    }
  } catch {}
}
