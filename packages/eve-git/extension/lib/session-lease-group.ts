import type { SandboxSession } from "eve/sandbox";

import type { GitHubConfig, GitHubLeaseRule } from "./github-shell.ts";
import {
  acquireSandboxLeaseLock,
  LEASE_WAIT_MS,
  releaseSandboxLeaseLock,
  SandboxLeaseTimeoutError,
  type LeaseAcquisition,
} from "./sandbox-lease-lock.ts";

export type LeaseRules = Readonly<Record<string, readonly GitHubLeaseRule[]>>;

interface LeaseEntry {
  readonly abortSignal: AbortSignal | undefined;
  readonly deadlineMs: number;
  readonly ready: Promise<void>;
  readonly rejectReady: (error: unknown) => void;
  readonly resolveReady: () => void;
  readonly rules: LeaseRules;
  readonly sandbox: SandboxSession;
}

interface SessionLeaseGroup {
  acquired?: LeaseAcquisition;
  attemptAbort?: AbortController;
  readonly broker: GitHubConfig["broker"];
  readonly cleanupPaths: string[];
  readonly done: Promise<void>;
  driver: LeaseEntry;
  readonly entries: Set<LeaseEntry>;
  lastLiveEntry: LeaseEntry;
  readonly owner: string;
  phase: "acquiring" | "installing" | "active" | "releasing";
  readonly resolveDone: () => void;
  readonly sandboxName: string | undefined;
  readonly scopeKey: string | undefined;
  readonly sessionId: string;
}

const activeGroups = new Map<string, SessionLeaseGroup>();

function readSandboxName(sandbox: SandboxSession): string | undefined {
  const candidate = (sandbox as { readonly name?: unknown }).name;
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

function isSameSandbox(
  existing: SessionLeaseGroup,
  sandbox: SandboxSession,
  sandboxName: string | undefined,
): boolean {
  if (existing.sandboxName !== undefined && sandboxName !== undefined) {
    return existing.sandboxName === sandboxName;
  }
  return existing.lastLiveEntry.sandbox === sandbox;
}

function createEntry(
  sandbox: SandboxSession,
  rules: LeaseRules,
  abortSignal: AbortSignal | undefined,
): LeaseEntry {
  let resolveReady!: () => void;
  let rejectReady!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  void ready.catch(() => {});
  return {
    abortSignal,
    deadlineMs: Date.now() + LEASE_WAIT_MS,
    ready,
    rejectReady,
    resolveReady,
    rules,
    sandbox,
  };
}

function pickLiveEntry(group: SessionLeaseGroup): LeaseEntry | undefined {
  for (const entry of group.entries) {
    if (!entry.abortSignal?.aborted) return entry;
  }
  return undefined;
}

function pickLiveSandbox(group: SessionLeaseGroup): SandboxSession {
  const live = pickLiveEntry(group);
  if (live !== undefined) {
    group.lastLiveEntry = live;
    return live.sandbox;
  }
  return group.lastLiveEntry.sandbox;
}

function mergeLeaseRules(entries: Iterable<LeaseEntry>): LeaseRules {
  const merged: Record<string, GitHubLeaseRule[]> = {};
  for (const entry of entries) {
    for (const [host, hostRules] of Object.entries(entry.rules)) {
      (merged[host] ??= []).push(...hostRules);
    }
  }
  return merged;
}

function awaitWithAbort<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function closeGroup(group: SessionLeaseGroup): void {
  if (activeGroups.get(group.sessionId) === group) {
    activeGroups.delete(group.sessionId);
  }
  group.resolveDone();
}

function createGroup(
  sessionId: string,
  sandboxName: string | undefined,
  scopeKey: string | undefined,
  owner: string,
  broker: GitHubConfig["broker"],
  initialEntry: LeaseEntry,
): SessionLeaseGroup {
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const group: SessionLeaseGroup = {
    broker,
    cleanupPaths: [],
    done,
    driver: initialEntry,
    entries: new Set([initialEntry]),
    lastLiveEntry: initialEntry,
    owner,
    phase: "acquiring",
    resolveDone,
    sandboxName,
    scopeKey,
    sessionId,
  };
  activeGroups.set(sessionId, group);

  void (async () => {
    let lockAcquired = false;
    let maybeOrphanedLock = false;
    try {
      for (;;) {
        const driver = group.driver;
        const attemptAbort = new AbortController();
        group.attemptAbort = attemptAbort;
        const remainingMs = Math.max(0, driver.deadlineMs - Date.now());
        try {
          group.acquired = await acquireSandboxLeaseLock(
            driver.sandbox,
            group.owner,
            attemptAbort.signal,
            remainingMs,
          );
          lockAcquired = true;
          break;
        } catch (error) {
          const driverAborted = driver.abortSignal?.aborted || attemptAbort.signal.aborted;
          if (!driverAborted && !(error instanceof SandboxLeaseTimeoutError)) throw error;
          if (driverAborted) maybeOrphanedLock = true;
          if (!driverAborted) {
            const now = Date.now();
            for (const item of group.entries) {
              if (item !== driver && item.deadlineMs <= now) {
                if (!item.abortSignal?.aborted) group.lastLiveEntry = item;
                group.entries.delete(item);
                item.rejectReady(error);
              }
            }
          }
          group.entries.delete(driver);
          const nextDriver = pickLiveEntry(group);
          if (nextDriver !== undefined) {
            driver.rejectReady(driver.abortSignal?.aborted ? driver.abortSignal.reason : error);
            group.driver = nextDriver;
            group.lastLiveEntry = nextDriver;
            continue;
          }
          if (!driver.abortSignal?.aborted) {
            group.lastLiveEntry = driver;
          }
          group.entries.add(driver);
          throw driver.abortSignal?.aborted ? driver.abortSignal.reason : error;
        }
      }
      group.phase = "installing";
      let installed = false;
      for (;;) {
        for (const item of group.entries) {
          if (item.abortSignal?.aborted) group.entries.delete(item);
        }
        const snapshot = [...group.entries];
        const installEntry = snapshot[0];
        if (installEntry === undefined) {
          group.phase = "releasing";
          await finishGroupRelease(group, installed, pickLiveSandbox(group)).catch(() => {});
          return;
        }
        group.lastLiveEntry = installEntry;
        try {
          await broker(installEntry.sandbox, mergeLeaseRules(snapshot));
          installed = true;
        } catch (error) {
          if (installEntry.abortSignal?.aborted && pickLiveEntry(group) !== undefined) {
            installed = true;
            continue;
          }
          throw error;
        }
        if (group.entries.size === snapshot.length) break;
      }
      group.phase = "active";
      for (const item of group.entries) {
        item.resolveReady();
      }
    } catch (error) {
      const releaseSandbox = pickLiveSandbox(group);
      const remaining = [...group.entries];
      group.entries.clear();
      group.phase = "releasing";
      if (lockAcquired || maybeOrphanedLock) {
        await finishGroupRelease(group, lockAcquired, releaseSandbox).catch(() => {});
      } else {
        closeGroup(group);
      }
      for (const item of remaining) {
        item.rejectReady(error);
      }
    }
  })();

  return group;
}

async function finishGroupRelease(
  group: SessionLeaseGroup,
  clearPolicy: boolean,
  sandbox: SandboxSession,
  fallbackPolicySandbox?: SandboxSession,
): Promise<void> {
  const paths = [...new Set(group.cleanupPaths)];
  let removed = false;
  const clear = clearPolicy
    ? async () => {
        try {
          await group.broker(sandbox, null);
        } catch (error) {
          if (fallbackPolicySandbox === undefined || fallbackPolicySandbox === sandbox) {
            throw error;
          }
          await group.broker(fallbackPolicySandbox, null);
        }
      }
    : undefined;
  try {
    await releaseSandboxLeaseLock(
      sandbox,
      group.owner,
      clear,
      paths,
      () => {
        removed = true;
      },
      group.acquired,
    );
  } finally {
    if (!removed && paths.length > 0) {
      await Promise.allSettled(
        paths.map((path) => sandbox.removePath({ path, recursive: true, force: true })),
      );
    }
    closeGroup(group);
  }
}

async function leaveGroup(
  group: SessionLeaseGroup,
  entry: LeaseEntry,
  cleanupPaths: readonly string[],
): Promise<void> {
  if (!group.entries.delete(entry)) return;
  if (!entry.abortSignal?.aborted) {
    group.lastLiveEntry = entry;
  }
  for (const path of cleanupPaths) group.cleanupPaths.push(path);
  if (group.entries.size > 0) return;
  group.phase = "releasing";
  const releaseSandbox = !entry.abortSignal?.aborted
    ? entry.sandbox
    : !group.lastLiveEntry.abortSignal?.aborted
      ? group.lastLiveEntry.sandbox
      : entry.sandbox;
  await finishGroupRelease(group, true, releaseSandbox, entry.sandbox);
}

export async function withSessionGitHubLease<T>(input: {
  readonly abortSignal?: AbortSignal;
  readonly broker: GitHubConfig["broker"];
  readonly cleanupPaths: readonly string[];
  readonly owner: string;
  readonly rules: LeaseRules;
  readonly run: () => PromiseLike<T>;
  readonly sandbox: SandboxSession;
  readonly scopeKey?: string;
  readonly sessionId: string;
}): Promise<T> {
  const { abortSignal, broker, owner, rules, run, sandbox, scopeKey, sessionId } = input;
  const sandboxName = readSandboxName(sandbox);

  let entry: LeaseEntry;
  let group: SessionLeaseGroup;
  for (;;) {
    abortSignal?.throwIfAborted();
    const existing = activeGroups.get(sessionId);
    if (existing === undefined) {
      entry = createEntry(sandbox, rules, abortSignal);
      group = createGroup(sessionId, sandboxName, scopeKey, owner, broker, entry);
      break;
    }
    if (
      scopeKey !== undefined &&
      existing.scopeKey === scopeKey &&
      existing.phase === "acquiring" &&
      existing.entries.size > 0 &&
      existing.broker === broker &&
      isSameSandbox(existing, sandbox, sandboxName)
    ) {
      entry = createEntry(sandbox, rules, abortSignal);
      existing.entries.add(entry);
      group = existing;
      break;
    }
    await awaitWithAbort(existing.done, abortSignal);
  }

  const cancelPendingWaiter = () => {
    if (group.phase === "acquiring") {
      group.entries.delete(entry);
      if (group.driver === entry) {
        group.attemptAbort?.abort(abortSignal?.reason);
      }
    } else if (group.phase === "installing") {
      group.entries.delete(entry);
    }
    entry.rejectReady(abortSignal?.reason);
  };
  abortSignal?.addEventListener("abort", cancelPendingWaiter, { once: true });
  try {
    await entry.ready;
    abortSignal?.throwIfAborted();
  } catch (error) {
    if (group.phase === "active") {
      await leaveGroup(group, entry, []);
    } else if (group.entries.size === 0) {
      await group.done;
    }
    throw error;
  } finally {
    abortSignal?.removeEventListener("abort", cancelPendingWaiter);
  }

  try {
    return await run();
  } finally {
    await leaveGroup(group, entry, input.cleanupPaths);
  }
}
