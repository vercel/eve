import { setTimeout as delay } from "node:timers/promises";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import type { SandboxSession } from "eve/sandbox";

import { shellQuote } from "./shell.ts";

export const LEASE_LOCK_PATH = "/tmp/eve-github-lease.lock";

const GUARD_PATH = `${LEASE_LOCK_PATH}.guard`;

const STALE_AFTER_SECONDS = 10 * 60;
const GUARD_STALE_AFTER_SECONDS = 60;
export const LEASE_WAIT_MS = 60_000;
const POLL_MS = 250;
const BUSY_EXIT_CODE = 75;
const RELEASE_MARGIN_SECONDS = 60;
const FRESH_BELOW_SECONDS = STALE_AFTER_SECONDS - RELEASE_MARGIN_SECONDS;

const LOCK = shellQuote(LEASE_LOCK_PATH);
const GUARD = shellQuote(GUARD_PATH);
const LOCK_AGE = `age() { now=$(date +%s); echo $(( now - $(date -r "$1" +%s 2>/dev/null || echo "$now") )); }`;

function acquireCommand(owner: string): string {
  const id = shellQuote(owner);
  return [
    `if mkdir ${LOCK} 2>/dev/null; then printf '%s' ${id} > ${LOCK}/owner; exit 0; fi`,
    LOCK_AGE,
    `[ "$(age ${LOCK})" -ge ${STALE_AFTER_SECONDS} ] || exit ${BUSY_EXIT_CODE}`,
    `if ! mkdir ${GUARD} 2>/dev/null; then`,
    `  [ "$(age ${GUARD})" -ge ${GUARD_STALE_AFTER_SECONDS} ] && rmdir ${GUARD} 2>/dev/null`,
    `  exit ${BUSY_EXIT_CODE}`,
    `fi`,
    `[ "$(age ${LOCK})" -ge ${STALE_AFTER_SECONDS} ] && rm -rf ${LOCK}`,
    `status=${BUSY_EXIT_CODE}`,
    `if mkdir ${LOCK} 2>/dev/null; then printf '%s' ${id} > ${LOCK}/owner; status=0; fi`,
    `rmdir ${GUARD}`,
    `exit "$status"`,
  ].join("\n");
}

function beginReleaseCommand(owner: string): string {
  const id = shellQuote(owner);
  return [
    LOCK_AGE,
    `guarded=0`,
    `for _ in $(seq 20); do`,
    `  if mkdir ${GUARD} 2>/dev/null; then guarded=1; break; fi`,
    `  [ "$(age ${GUARD})" -ge ${GUARD_STALE_AFTER_SECONDS} ] && rmdir ${GUARD} 2>/dev/null`,
    `  sleep 0.1`,
    `done`,
    `fresh=0`,
    `[ "$(age ${LOCK})" -lt ${FRESH_BELOW_SECONDS} ] && fresh=1`,
    `held=0`,
    `if [ "$(cat ${LOCK}/owner 2>/dev/null)" = ${id} ]; then held=1; fi`,
    `printf '%s %s %s' "$guarded" "$held" "$fresh"`,
  ].join("\n");
}

function finishReleaseCommand(owner: string, guarded: boolean): string {
  const id = shellQuote(owner);
  return [
    `if [ "$(cat ${LOCK}/owner 2>/dev/null)" = ${id} ]; then rm -rf ${LOCK}; fi`,
    ...(guarded ? [`rmdir ${GUARD}`] : []),
  ].join("\n");
}

export interface SandboxLeaseLockOptions {
  readonly cleanup?: () => PromiseLike<void>;
  readonly signal?: AbortSignal;
}

export async function withSandboxLeaseLock<T>(
  sandbox: SandboxSession,
  owner: string,
  run: () => PromiseLike<T>,
  { cleanup, signal }: SandboxLeaseLockOptions = {},
): Promise<T> {
  const deadline = Date.now() + LEASE_WAIT_MS;
  const command = acquireCommand(owner);
  const span = trace.getTracer("eve.git").startSpan("agent.github.lease.wait");
  let attempts = 0;
  let outcome: "acquired" | "timed_out" | "cancelled" | "failed" = "failed";
  try {
    for (;;) {
      signal?.throwIfAborted();
      attempts += 1;
      const attempt = await sandbox.run({ command, ...(signal && { signal }) });
      if (attempt.exitCode === 0) {
        outcome = "acquired";
        break;
      }
      if (attempt.exitCode !== BUSY_EXIT_CODE) {
        throw new Error(
          `Could not lock this sandbox's GitHub credentials: ${attempt.stderr.trim() || `exit code ${attempt.exitCode}`}.`,
        );
      }
      if (Date.now() >= deadline) {
        outcome = "timed_out";
        throw new Error(
          "Another GitHub command in this sandbox is still using its credentials. Try again shortly.",
        );
      }
      try {
        await delay(POLL_MS, undefined, { signal });
      } catch {
        throw signal?.reason;
      }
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
  try {
    return await run();
  } finally {
    await release(sandbox, owner, cleanup);
  }
}

async function release(
  sandbox: SandboxSession,
  owner: string,
  cleanup: (() => PromiseLike<void>) | undefined,
): Promise<void> {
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
    await Promise.resolve(sandbox.run({ command: finishReleaseCommand(owner, guarded) })).catch(
      () => undefined,
    );
  }
}
