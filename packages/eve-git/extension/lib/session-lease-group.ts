import type { SandboxSession } from "eve/sandbox";

import type { GitHubConfig, GitHubLeaseRule } from "./github-shell.ts";
import {
  acquireSandboxLeaseLock,
  LEASE_WAIT_MS,
  releaseSandboxLeaseLock,
  SandboxLeaseTimeoutError,
} from "./sandbox-lease-lock.ts";

export type LeaseRules = Readonly<Record<string, readonly GitHubLeaseRule[]>>;

interface LeaseEntry {
  readonly abortSignal: AbortSignal | undefined;
  deadlineMs: number;
  readonly ready: Promise<void>;
  readonly rejectReady: (error: unknown) => void;
  readonly resolveReady: () => void;
  readonly rules: LeaseRules;
  readonly sandbox: SandboxSession;
}

interface SessionLeaseGroup {
  attemptAbort: AbortController;
  readonly broker: GitHubConfig["broker"];
  readonly cleanupPaths: string[];
  readonly done: Promise<void>;
  driver: LeaseEntry;
  readonly entries: Set<LeaseEntry>;
  readonly initialSandbox: SandboxSession;
  lastLiveSandbox: SandboxSession;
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
  return existing.initialSandbox === sandbox;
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
    deadlineMs: 0,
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
    group.lastLiveSandbox = live.sandbox;
    return live.sandbox;
  }
  return group.lastLiveSandbox;
}

function mergeLeaseRules(entries: Iterable<LeaseEntry>): LeaseRules {
  const merged: Record<string, GitHubLeaseRule[]> = {};
  for (const entry of entries) {
    for (const [host, hostRules] of Object.entries(entry.rules)) {
      let list = merged[host];
      if (!list) {
        list = [];
        merged[host] = list;
      }
      list.push(...hostRules);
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

async function acquireGroupLock(
  group: SessionLeaseGroup,
  onAttemptAborted: () => void,
): Promise<void> {
  for (;;) {
    const driver = group.driver;
    if (driver.abortSignal?.aborted) {
      group.entries.delete(driver);
      driver.rejectReady(driver.abortSignal.reason);
      const nextDriver = pickLiveEntry(group);
      if (nextDriver !== undefined) {
        group.driver = nextDriver;
        continue;
      }
      throw driver.abortSignal.reason;
    }
    const attemptAbort = new AbortController();
    group.attemptAbort = attemptAbort;
    const remainingMs = Math.max(0, driver.deadlineMs - Date.now());
    try {
      await acquireSandboxLeaseLock(driver.sandbox, group.owner, attemptAbort.signal, remainingMs);
      return;
    } catch (error) {
      const driverAborted = driver.abortSignal?.aborted || attemptAbort.signal.aborted;
      if (driverAborted) {
        onAttemptAborted();
        group.entries.delete(driver);
        driver.rejectReady(driver.abortSignal?.aborted ? driver.abortSignal.reason : error);
        const nextDriver = pickLiveEntry(group);
        if (nextDriver !== undefined) {
          group.driver = nextDriver;
          continue;
        }
        throw error;
      }
      if (error instanceof SandboxLeaseTimeoutError) {
        group.entries.delete(driver);
        driver.rejectReady(error);
        const nextDriver = pickLiveEntry(group);
        if (nextDriver !== undefined) {
          group.driver = nextDriver;
          continue;
        }
        throw error;
      }
      throw error;
    }
  }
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
    attemptAbort: new AbortController(),
    broker,
    cleanupPaths: [],
    done,
    driver: initialEntry,
    entries: new Set([initialEntry]),
    initialSandbox: initialEntry.sandbox,
    lastLiveSandbox: initialEntry.sandbox,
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
    let released = false;
    try {
      await acquireGroupLock(group, () => {
        maybeOrphanedLock = true;
      });
      lockAcquired = true;
      for (const item of group.entries) {
        if (item.abortSignal?.aborted) group.entries.delete(item);
      }
      if (group.entries.size === 0) {
        group.phase = "releasing";
        released = true;
        await finishGroupRelease(group, false, pickLiveSandbox(group));
        return;
      }
      group.phase = "installing";
      let installed = false;
      for (;;) {
        for (const item of group.entries) {
          if (item.abortSignal?.aborted) group.entries.delete(item);
        }
        const snapshot = [...group.entries];
        if (snapshot.length === 0) {
          group.phase = "releasing";
          released = true;
          await finishGroupRelease(group, installed, pickLiveSandbox(group));
          return;
        }
        await broker(pickLiveSandbox(group), mergeLeaseRules(snapshot));
        installed = true;
        const unchanged =
          snapshot.length === group.entries.size &&
          snapshot.every((item) => group.entries.has(item));
        if (unchanged) break;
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
      if (!released) {
        released = true;
        if (lockAcquired || maybeOrphanedLock) {
          await finishGroupRelease(group, lockAcquired, releaseSandbox).catch(() => {});
        } else {
          if (activeGroups.get(sessionId) === group) activeGroups.delete(sessionId);
          group.resolveDone();
        }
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
): Promise<void> {
  const paths = [...new Set(group.cleanupPaths)];
  let removed = false;
  try {
    await releaseSandboxLeaseLock(
      sandbox,
      group.owner,
      clearPolicy ? () => group.broker(sandbox, null) : undefined,
      paths,
      () => {
        removed = true;
      },
    );
  } finally {
    if (!removed && paths.length > 0) {
      await Promise.allSettled(
        paths.map((path) => sandbox.removePath({ path, recursive: true, force: true })),
      );
    }
    if (activeGroups.get(group.sessionId) === group) {
      activeGroups.delete(group.sessionId);
    }
    group.resolveDone();
  }
}

async function leaveGroup(
  group: SessionLeaseGroup,
  entry: LeaseEntry,
  cleanupPaths: readonly string[],
): Promise<void> {
  if (!group.entries.delete(entry)) return;
  if (!entry.abortSignal?.aborted) {
    group.lastLiveSandbox = entry.sandbox;
  }
  for (const path of cleanupPaths) group.cleanupPaths.push(path);
  if (group.phase === "releasing" || group.entries.size > 0) return;
  group.phase = "releasing";
  const releaseSandbox = entry.abortSignal?.aborted ? group.lastLiveSandbox : entry.sandbox;
  await finishGroupRelease(group, true, releaseSandbox);
}

export async function withSessionGitHubLease<T>(input: {
  readonly abortSignal?: AbortSignal;
  readonly broker: GitHubConfig["broker"];
  readonly cleanupPaths: readonly string[];
  readonly onCleanupDelegated: () => void;
  readonly owner: string;
  readonly rules: LeaseRules;
  readonly run: () => PromiseLike<T>;
  readonly sandbox: SandboxSession;
  readonly scopeKey?: string;
  readonly sessionId: string;
}): Promise<T> {
  const { abortSignal, broker, owner, rules, run, sandbox, scopeKey, sessionId } = input;
  const sandboxName = readSandboxName(sandbox);
  const entry = createEntry(sandbox, rules, abortSignal);

  let group: SessionLeaseGroup;
  for (;;) {
    abortSignal?.throwIfAborted();
    const existing = activeGroups.get(sessionId);
    if (existing === undefined) {
      entry.deadlineMs = Date.now() + LEASE_WAIT_MS;
      group = createGroup(sessionId, sandboxName, scopeKey, owner, broker, entry);
      break;
    }
    if (
      scopeKey !== undefined &&
      existing.scopeKey === scopeKey &&
      existing.phase === "acquiring" &&
      existing.broker === broker &&
      isSameSandbox(existing, sandbox, sandboxName)
    ) {
      entry.deadlineMs = Date.now() + LEASE_WAIT_MS;
      existing.entries.add(entry);
      group = existing;
      break;
    }
    await awaitWithAbort(existing.done, abortSignal);
  }

  const cancelPendingWaiter = () => {
    if (group.phase === "acquiring") {
      group.entries.delete(entry);
      if (group.driver === entry || group.entries.size === 0) {
        group.attemptAbort.abort(abortSignal?.reason);
      }
    } else if (group.phase === "installing") {
      group.entries.delete(entry);
    }
  };
  abortSignal?.addEventListener("abort", cancelPendingWaiter, { once: true });
  try {
    await awaitWithAbort(entry.ready, abortSignal);
    abortSignal?.throwIfAborted();
  } catch (error) {
    if (group.phase === "acquiring" || group.phase === "installing") {
      cancelPendingWaiter();
    } else if (group.entries.has(entry)) {
      await leaveGroup(group, entry, []);
    }
    throw error;
  } finally {
    abortSignal?.removeEventListener("abort", cancelPendingWaiter);
  }

  try {
    return await run();
  } finally {
    input.onCleanupDelegated();
    await leaveGroup(group, entry, input.cleanupPaths);
  }
}
