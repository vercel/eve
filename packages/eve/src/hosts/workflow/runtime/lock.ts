import { experimental_lock } from "#compiled/@workflow/core/index.js";
import {
  LockConcurrencyTooHighError as SdkLockConcurrencyTooHighError,
  LockFailedError as SdkLockFailedError,
  LockLostError as SdkLockLostError,
  LockWaitlistFullError as SdkLockWaitlistFullError,
} from "#compiled/@workflow/errors/index.js";
import { activeInProcessWorkflowShim } from "#hosts/in-process-workflow-shim.js";

/** Options for {@link lock}. */
export interface LockOptions {
  /** Maximum number of runs that may hold a slot on the key at once (defaults to `1`, a mutex). */
  readonly concurrency?: number;
  /** Maximum duration the slot stays held before expiring: a duration string such as `"10m"` or `"1h"`, or milliseconds (1 minute to 1 day; defaults to `"1h"`). */
  readonly lease?: string | number;
}

/** Result returned by {@link LockSlot.release}. */
export interface LockReleaseResult {
  /** Whether this call released a held slot. */
  readonly released: boolean;
  /** Whether the slot's lease had already expired before release. */
  readonly leaseExpired: boolean;
}

/** A held slot under a shared lock returned by {@link lock}. */
export interface LockSlot {
  /** Lock key held by this slot. */
  readonly key: string;
  /** Maximum concurrency requested when acquiring the slot. */
  readonly concurrency: number;
  /** Monotonic fencing token identifying this holder for downstream resources. */
  readonly fencingToken: number;
  /** Time when the slot's lease expires if not released first. */
  readonly leaseExpiresAt: Date;
  /** Releases the slot so the next waiting call can acquire it. */
  release(): Promise<LockReleaseResult>;
  /** Releases the slot when leaving an `await using` block. */
  [Symbol.asyncDispose](): Promise<void>;
}

/** Thrown by {@link lock} when the key's waitlist is already full. */
export interface LockWaitlistFullError extends Error {
  /** Lock key whose waitlist was full. */
  readonly key: string;
}

/** Thrown in a workflow when a held {@link lock} slot's lease has expired. */
export interface LockLostError extends Error {
  /** Lock key whose slot lease expired. */
  readonly key: string;
  /** Fencing token of the slot whose lease expired. */
  readonly fencingToken: number;
  /** Time when the slot's lease expired. */
  readonly leaseExpiresAt: Date;
  /** Reason the slot was lost. */
  readonly reason: "lease_expired";
}

/** Thrown by {@link lock} when `concurrency` exceeds the maximum accepted by the World. */
export interface LockConcurrencyTooHighError extends Error {
  /** Lock key requested with excessive concurrency. */
  readonly key: string;
  /** Concurrency requested by the call. */
  readonly concurrency: number;
  /** Maximum concurrency accepted by the World, when reported. */
  readonly maxConcurrency?: number;
}

/** Thrown by {@link lock} when acquisition ended without holding a slot. */
export interface LockFailedError extends Error {
  /** Lock key that could not be acquired. */
  readonly key: string;
  /** World-reported reason the lock call failed. */
  readonly reason: string;
}

const WORKFLOW_LOCK_SYMBOL = Symbol.for("WORKFLOW_LOCK");

function sanitizeLockOptions(options?: LockOptions): LockOptions | undefined {
  if (options === undefined) return undefined;
  if (options === null || typeof options !== "object") {
    throw new TypeError("lock() expects an options object: { concurrency, lease }");
  }
  for (const name of Object.keys(options)) {
    if (name !== "concurrency" && name !== "lease") {
      throw new RangeError("lock(): unknown option. The options are concurrency and lease.");
    }
  }
  return {
    ...(options.concurrency !== undefined && { concurrency: options.concurrency }),
    ...(options.lease !== undefined && { lease: options.lease }),
  };
}

/**
 * Holds one of at most `concurrency` slots on a lock key shared across every run of the agent.
 *
 * Call inside a `"use workflow"` function on a spec 11 run. Release the returned
 * {@link LockSlot} with `release()` or `await using`. Rejects with
 * {@link LockWaitlistFullError}, {@link LockConcurrencyTooHighError}, or
 * {@link LockFailedError} when a slot cannot be acquired, and throws
 * {@link LockLostError} if a held lease expires before release.
 */
export async function lock(key: string, options?: LockOptions): Promise<LockSlot> {
  const shim = activeInProcessWorkflowShim();
  if (shim !== undefined) return (await shim.lock(key, sanitizeLockOptions(options))) as LockSlot;
  if (typeof (globalThis as Record<PropertyKey, unknown>)[WORKFLOW_LOCK_SYMBOL] !== "function") {
    return (await experimental_lock(key)) as LockSlot;
  }
  return (await experimental_lock(key, sanitizeLockOptions(options))) as LockSlot;
}

/** Error thrown by {@link lock} when the key's waitlist is full. */
export const LockWaitlistFullError: {
  new (key: string): LockWaitlistFullError;
  is(value: unknown): value is LockWaitlistFullError;
  readonly prototype: LockWaitlistFullError;
} = SdkLockWaitlistFullError;

/** Error thrown when a held {@link lock} slot's lease expires. */
export const LockLostError: {
  new (key: string, fencingToken: number, leaseExpiresAt: Date): LockLostError;
  is(value: unknown): value is LockLostError;
  readonly prototype: LockLostError;
} = SdkLockLostError;

/** Error thrown by {@link lock} when `concurrency` exceeds the World's maximum. */
export const LockConcurrencyTooHighError: {
  new (key: string, concurrency: number, maxConcurrency?: number): LockConcurrencyTooHighError;
  is(value: unknown): value is LockConcurrencyTooHighError;
  readonly prototype: LockConcurrencyTooHighError;
} = SdkLockConcurrencyTooHighError;

/** Error thrown by {@link lock} when a call ends before holding a slot. */
export const LockFailedError: {
  new (key: string, reason: string): LockFailedError;
  is(value: unknown): value is LockFailedError;
  readonly prototype: LockFailedError;
} = SdkLockFailedError;
