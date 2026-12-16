import { randomUUID } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type {
  EveEvalContext,
  EveEvalLiveTurn,
  EveEvalSession,
  EveEvalTargetHandle,
  EveEvalTurn,
} from "eve/evals";

const SELF_MODIFICATION_AGENT = "self__modify";
const CLEANUP_TIMEOUT_MS = 30_000;
const REBUILD_TIMEOUT_MS = 30_000;
const REBUILD_POLL_INTERVAL_MS = 100;
const LOCK_DIRECTORY = ".eve-self-modification-eval.lock";
const OWNER_FILE = "owner.json";
const RECLAIM_LOCK_FILE = "reclaim.lock";
const BACKUP_DIRECTORY_PREFIX = "eve-selfmod-eval-";
const PROJECT_FILES_BACKUP_DIR = "project-files";
const BACKUP_COMPLETE_MARKER = "complete";
// Each eval entry bundles its relative imports separately. Share the lock across those copies.
const shared = globalThis as typeof globalThis & {
  __eveSelfModificationEvalIsolation?: { previousCleanup: Promise<void>; failure?: unknown };
};
const isolation = (shared.__eveSelfModificationEvalIsolation ??= {
  previousCleanup: Promise.resolve(),
});

/** Waits for any in-flight self-modification cleanup to finish before process teardown. */
export async function waitForSelfModificationCleanup(): Promise<void> {
  await isolation.previousCleanup;
}

/** Recovers a stale dead-PID checkout lock directly on disk before the dev server boots. */
export async function recoverStaleCheckoutLock(root: string = process.cwd()): Promise<void> {
  const lockDirectory = join(root, LOCK_DIRECTORY);
  const owner = createCheckoutLockOwner();
  const claimed = await claimStaleCheckoutLock(lockDirectory, owner);
  if (claimed === undefined) return;
  let retainLock = claimed.backup.kind === "complete";
  try {
    await finishClaimedBackupRecovery(root, lockDirectory, owner, claimed.backup, undefined, () => {
      retainLock = false;
    });
  } finally {
    if (!retainLock) await rm(lockDirectory, { recursive: true, force: true });
  }
}

/** Restores any backup retained by this process after the dev server has closed. */
export async function cleanupRetainedCheckoutLock(root: string = process.cwd()): Promise<void> {
  const lockDirectory = join(root, LOCK_DIRECTORY);
  const owner = await readCheckoutLockOwner(lockDirectory);
  if (owner?.pid !== process.pid) return;
  const backup = await inspectBackupRoot(owner.backupRoot);
  if (backup.kind === "invalid") return;
  if (backup.kind === "complete") {
    await restoreAndRebuild(join(root, "agent"), backup.path);
  } else if (backup.kind === "incomplete") {
    await rm(backup.path, { recursive: true, force: true });
  }
  await rm(lockDirectory, { recursive: true, force: true });
}

export interface SelfModificationRun {
  readonly child: EveEvalTurn;
  readonly parent: EveEvalTurn;
  readonly session: EveEvalSession;
}

/** Serializes source mutation, including cleanup that outlives an eval timeout. */
export async function withSelfModification(
  t: EveEvalContext,
  test: (harness: SelfModificationHarness) => Promise<void>,
): Promise<void> {
  if (t.target.kind !== "local") {
    t.skip("Self-modification evals require a local development target.");
  }

  const preceding = isolation.previousCleanup;
  let release!: () => void;
  isolation.previousCleanup = new Promise<void>((resolve) => {
    release = resolve;
  });
  await preceding;
  let checkoutLock: Awaited<ReturnType<typeof acquireCheckoutLock>> | undefined;
  let retainCheckoutLock = false;
  try {
    t.abortSignal.throwIfAborted();
    if (isolation.failure !== undefined) {
      throw new Error("A previous self-modification eval could not clean up safely.", {
        cause: isolation.failure,
      });
    }
    checkoutLock = await acquireCheckoutLock(process.cwd(), t.target);
    const harness = await SelfModificationHarness.create(t, {
      onBackupCreated: checkoutLock.recordBackup,
    });
    let failure: { error: unknown } | undefined;
    try {
      await test(harness);
    } catch (error) {
      failure = { error };
    }
    try {
      await harness.close();
    } catch (error) {
      isolation.failure = error;
      retainCheckoutLock = !harness.sourceRestored;
      if (failure !== undefined) {
        throw new AggregateError(
          [failure.error, error],
          "Self-modification eval and cleanup failed.",
        );
      }
      throw error;
    }
    if (failure !== undefined) throw failure.error;
  } finally {
    try {
      if (!retainCheckoutLock) await checkoutLock?.release();
    } finally {
      release();
    }
  }
}

export class SelfModificationHarness {
  readonly #t: EveEvalContext;
  readonly #sourceRoot: string;
  readonly #backupRoot: string;
  readonly #turns = new Set<EveEvalLiveTurn>();
  #sourceRestored = false;

  get sourceRestored(): boolean {
    return this.#sourceRestored;
  }

  private constructor(t: EveEvalContext, sourceRoot: string, backupRoot: string) {
    this.#t = t;
    this.#sourceRoot = sourceRoot;
    this.#backupRoot = backupRoot;
  }

  static async create(
    t: EveEvalContext,
    sourceRootOrOptions:
      | string
      | {
          sourceRoot?: string;
          onBackupCreated?: (backupRoot: string) => Promise<void>;
        } = {},
  ): Promise<SelfModificationHarness> {
    const options =
      typeof sourceRootOrOptions === "string"
        ? { sourceRoot: sourceRootOrOptions }
        : sourceRootOrOptions;
    const sourceRoot = options.sourceRoot ?? join(process.cwd(), "agent");
    const backupRoot = await mkdtemp(join(tmpdir(), BACKUP_DIRECTORY_PREFIX));
    try {
      await cp(sourceRoot, join(backupRoot, "agent"), { recursive: true, verbatimSymlinks: true });
      await backupProjectFiles(backupRoot, dirname(sourceRoot));
      await writeFile(join(backupRoot, BACKUP_COMPLETE_MARKER), "ok\n");
      await options.onBackupCreated?.(backupRoot);
      return new SelfModificationHarness(t, sourceRoot, backupRoot);
    } catch (error) {
      await rm(backupRoot, { recursive: true, force: true });
      throw error;
    }
  }

  async request(
    prompt: string,
    session?: Pick<EveEvalSession, "start">,
  ): Promise<SelfModificationRun> {
    const liveParent = await (session ?? (await this.#t.session())).start(prompt);
    this.#turns.add(liveParent);
    const parent = await liveParent.result();
    parent.expectOk();
    const call = parent.requireToolCall(SELF_MODIFICATION_AGENT);
    const taskId = typeof call.input.taskId === "string" ? call.input.taskId : undefined;
    const message = taskId === undefined ? undefined : call.input.message;
    if (taskId !== undefined && (typeof message !== "string" || message.length === 0))
      throw new Error("Self-modification continuation omitted its message.");

    const sessionEvents = [...this.#turns]
      .filter((turn) => turn.sessionId === parent.sessionId)
      .flatMap((turn) => turn.events);
    const task = sessionEvents.find(
      (event) =>
        event.type === "task.started" &&
        event.data.name === SELF_MODIFICATION_AGENT &&
        (taskId === undefined ? liveParent.events.includes(event) : event.data.taskId === taskId),
    );
    const started = sessionEvents.find(
      (event) =>
        event.type === "child.opened" &&
        task?.type === "task.started" &&
        event.scope?.taskId === task.data.taskId,
    );
    if (started?.type !== "child.opened") {
      throw new Error("Self-modification parent turn did not start its child agent.");
    }
    const child = await this.#readChild(
      started.data.sessionId,
      typeof message === "string" ? message : undefined,
    );
    this.#t.calledAgent(SELF_MODIFICATION_AGENT);
    return { child, parent, session: liveParent.session };
  }

  followUp(session: EveEvalSession, prompt: string): Promise<EveEvalTurn> {
    return this.#runTurn(session, prompt);
  }

  /** Uses a fresh conversation so the model cannot answer from the authoring exchange alone. */
  async verify(prompt: string): Promise<EveEvalTurn> {
    return this.#runTurn(await this.#t.session(), prompt);
  }

  async apply(): Promise<void> {
    const response = await postRuntimeArtifacts(
      this.#t.target,
      "rebuild?force=1",
      this.#t.abortSignal,
    );
    const body = (await response.json()) as { revision?: unknown };
    if (typeof body.revision !== "string" || body.revision.length === 0) {
      throw new Error("Self-modification rebuild did not return a runtime revision.");
    }
    this.#t.log(`Self-modification runtime revision: ${body.revision}`);
  }

  async runtimeRevision(): Promise<string> {
    const revision = await this.#readRuntimeRevision();
    if (revision === undefined)
      throw new Error("Could not read the current authored runtime revision.");
    return revision;
  }

  async waitForRebuild(previousRevision: string): Promise<string> {
    const deadline = Date.now() + REBUILD_TIMEOUT_MS;
    while (Date.now() < deadline) {
      this.#t.abortSignal.throwIfAborted();
      const revision = await this.#readRuntimeRevision();
      if (revision !== undefined && revision !== previousRevision) {
        this.#t.log(`Self-modification runtime revision: ${revision}`);
        return revision;
      }
      await delay(REBUILD_POLL_INTERVAL_MS, undefined, { signal: this.#t.abortSignal });
    }
    throw new Error(`Authored runtime did not rebuild within ${REBUILD_TIMEOUT_MS}ms.`);
  }

  async #readRuntimeRevision(): Promise<string | undefined> {
    try {
      const response = await this.#t.target.fetch("/eve/v1/dev/runtime-artifacts", {
        signal: this.#t.abortSignal,
      });
      if (!response.ok) return undefined;
      const body = (await response.json()) as { revision?: unknown };
      return typeof body.revision === "string" && body.revision.length > 0
        ? body.revision
        : undefined;
    } catch {
      this.#t.abortSignal.throwIfAborted();
      return undefined;
    }
  }

  async assertOnlyChanged(sourcePaths: readonly string[]): Promise<void> {
    const original = await sourceFiles(join(this.#backupRoot, "agent"));
    const current = await sourceFiles(this.#sourceRoot);
    for (const path of new Set([...original.keys(), ...current.keys()])) {
      if (sourcePaths.includes(path)) continue;
      const before = original.get(path);
      const after = current.get(path);
      if (before === undefined || after === undefined || !before.equals(after)) {
        throw new Error(`Self-modification changed an unrelated source file: ${path}`);
      }
    }
  }

  readSource(sourcePath: string): Promise<string> {
    return readFile(this.#resolve(sourcePath), "utf8");
  }

  async writeSource(sourcePath: string, content: string): Promise<void> {
    const path = this.#resolve(sourcePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
  }

  async close(): Promise<void> {
    // End retires sessions and waits for their command hooks to close; cancel only requests it.
    // Discover even children emitted just before a failed/aborted parent stream was observed.
    const sessionIds = new Set<string>();
    for (const turn of this.#turns) {
      sessionIds.add(turn.sessionId);
      for (const event of turn.events) {
        if (event.type === "child.opened") sessionIds.add(event.data.sessionId);
      }
    }
    const signal = AbortSignal.timeout(CLEANUP_TIMEOUT_MS);
    const results = await Promise.allSettled(
      [...sessionIds].map(async (sessionId) => {
        const response = await this.#t.target.fetch(
          `/eve/v1/session/${encodeURIComponent(sessionId)}/end`,
          {
            method: "POST",
            signal,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ reason: "Self-modification eval cleanup" }),
          },
        );
        if (!response.ok && response.status !== 404 && response.status !== 409)
          throw new Error(`Failed to retire self-modification session: ${response.status}`);
      }),
    );
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        `Sessions could not be retired; source backup retained at ${this.#backupRoot}`,
      );
    }

    await restoreAndRebuild(this.#sourceRoot, this.#backupRoot, {
      onRestored: () => {
        this.#sourceRestored = true;
      },
      signal,
      target: this.#t.target,
    });
  }

  async #readChild(sessionId: string, message?: string): Promise<EveEvalTurn> {
    let startIndex =
      [...this.#turns].reverse().find((turn) => turn.sessionId === sessionId)?.session.state
        .streamIndex ?? 0;
    for (let turns = 0; turns < 16; turns++) {
      this.#t.abortSignal.throwIfAborted();
      const live = this.#t.target.attach(sessionId, { startIndex }).watch();
      this.#turns.add(live);
      const turn = await live.result();
      turn.expectOk();
      // A reused child may have unseen diagnostic turns. Wait for the turn
      // that actually received this delegation, including mid-turn steering.
      if (
        message === undefined ||
        turn.events.some(
          (event) =>
            event.type === "delivery.consumed" &&
            event.data.parts.some((part) => part.kind === "text" && part.text.includes(message)),
        )
      )
        return turn;
      if (turn.sessionEnded) break;
      startIndex = live.session.state.streamIndex;
    }
    throw new Error("Self-modification child did not receive the delegated message.");
  }

  async #runTurn(session: EveEvalSession, prompt: string): Promise<EveEvalTurn> {
    const live = await session.start(prompt);
    this.#turns.add(live);
    const turn = await live.result();
    turn.expectOk();
    return turn;
  }

  #resolve(sourcePath: string): string {
    if (!sourcePath || sourcePath.startsWith("/") || sourcePath.split(/[\\/]/u).includes("..")) {
      throw new Error(`Self-modification eval source paths must be relative: ${sourcePath}`);
    }
    return join(this.#sourceRoot, sourcePath);
  }
}

async function postRuntimeArtifacts(
  target: Pick<EveEvalTargetHandle, "fetch">,
  operation: string,
  signal: AbortSignal,
): Promise<Response> {
  const response = await target.fetch(`/eve/v1/dev/runtime-artifacts/${operation}`, {
    method: "POST",
    signal,
  });
  if (!response.ok) throw new Error(`Self-modification ${operation} failed: ${response.status}`);
  return response;
}

function projectFileBackups(
  projectRoot: string,
): readonly { readonly name: string; readonly path: string }[] {
  return [
    { name: ".env.local", path: join(projectRoot, ".env.local") },
    { name: ".env.example", path: join(projectRoot, ".env.example") },
    { name: "package.json", path: join(projectRoot, "package.json") },
    { name: "pnpm-lock.yaml", path: resolve(projectRoot, "../../../pnpm-lock.yaml") },
  ];
}

async function backupProjectFiles(backupRoot: string, projectRoot: string): Promise<void> {
  const directory = join(backupRoot, PROJECT_FILES_BACKUP_DIR);
  await mkdir(directory, { recursive: true });
  for (const { name, path } of projectFileBackups(projectRoot)) {
    const content = await readFile(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (content !== undefined) await writeFile(join(directory, name), content);
  }
}

async function restoreBackupFiles(sourceRoot: string, backupRoot: string): Promise<void> {
  await rm(sourceRoot, { recursive: true, force: true });
  await cp(join(backupRoot, "agent"), sourceRoot, {
    recursive: true,
    verbatimSymlinks: true,
  });
  const directory = join(backupRoot, PROJECT_FILES_BACKUP_DIR);
  for (const { name, path } of projectFileBackups(dirname(sourceRoot))) {
    const content = await readFile(join(directory, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (content === undefined) await rm(path, { force: true });
    else await writeFile(path, content);
  }
}

async function removeBackupRoot(backupRoot: string): Promise<void> {
  await rm(join(backupRoot, BACKUP_COMPLETE_MARKER), { force: true });
  await rm(backupRoot, { recursive: true, force: true });
}

async function restoreAndRebuild(
  sourceRoot: string,
  backupRoot: string,
  options: {
    readonly onRestored?: () => void;
    readonly signal?: AbortSignal;
    readonly target?: Pick<EveEvalTargetHandle, "fetch">;
  } = {},
): Promise<void> {
  const { onRestored, target } = options;
  if (target === undefined) {
    await restoreBackupFiles(sourceRoot, backupRoot);
    onRestored?.();
    await removeBackupRoot(backupRoot);
    return;
  }
  const signal = options.signal ?? AbortSignal.timeout(CLEANUP_TIMEOUT_MS);
  const lease = randomUUID();
  await postRuntimeArtifacts(target, `suspend?lease=${lease}`, signal);
  let resumeError: unknown;
  try {
    await restoreBackupFiles(sourceRoot, backupRoot);
    onRestored?.();
  } finally {
    try {
      await postRuntimeArtifacts(target, `resume?lease=${lease}`, signal);
    } catch (error) {
      resumeError = error;
    }
  }
  await removeBackupRoot(backupRoot);
  if (resumeError !== undefined) throw resumeError;
  await postRuntimeArtifacts(target, "rebuild?force=1", signal);
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isErrno(error, "ESRCH");
  }
}

function isSafeBackupRoot(backupRoot: string): boolean {
  const resolved = resolve(backupRoot);
  return (
    dirname(resolved) === resolve(tmpdir()) &&
    basename(resolved).startsWith(BACKUP_DIRECTORY_PREFIX)
  );
}

interface CheckoutLockOwnerRecord {
  readonly pid: number;
  readonly startedAt: string;
  readonly backupRoot?: string;
}

interface ParsedCheckoutLockOwner {
  readonly pid?: unknown;
  readonly startedAt?: unknown;
  readonly backupRoot?: unknown;
}

function createCheckoutLockOwner(): { readonly pid: number; readonly startedAt: string } {
  return { pid: process.pid, startedAt: new Date().toISOString() };
}

function isDeadLockOwner(
  owner: ParsedCheckoutLockOwner | undefined,
): owner is ParsedCheckoutLockOwner & { readonly pid: number } {
  return (
    owner !== undefined &&
    typeof owner.pid === "number" &&
    Number.isInteger(owner.pid) &&
    owner.pid > 0 &&
    !isProcessAlive(owner.pid)
  );
}

async function readCheckoutLockOwner(
  lockDirectory: string,
): Promise<ParsedCheckoutLockOwner | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(lockDirectory, OWNER_FILE), "utf8"));
    return typeof parsed === "object" && parsed !== null
      ? (parsed as ParsedCheckoutLockOwner)
      : undefined;
  } catch {
    return undefined;
  }
}

async function writeCheckoutLockOwner(
  lockDirectory: string,
  owner: CheckoutLockOwnerRecord,
): Promise<void> {
  const tempPath = join(lockDirectory, `${OWNER_FILE}.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(tempPath, `${JSON.stringify(owner, null, 2)}\n`);
  try {
    await rename(tempPath, join(lockDirectory, OWNER_FILE));
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function isRealDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

type BackupInspection =
  | { readonly kind: "none" }
  | { readonly kind: "invalid" }
  | { readonly kind: "missing" }
  | { readonly kind: "incomplete"; readonly path: string }
  | { readonly kind: "complete"; readonly path: string };

async function inspectBackupRoot(backupRoot: unknown): Promise<BackupInspection> {
  if (backupRoot === undefined) return { kind: "none" };
  if (typeof backupRoot !== "string" || !isSafeBackupRoot(backupRoot)) {
    return { kind: "invalid" };
  }
  const resolved = resolve(backupRoot);
  let stats: Awaited<ReturnType<typeof lstat>>;
  try {
    stats = await lstat(resolved);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { kind: "missing" };
    throw error;
  }
  if (!stats.isDirectory()) return { kind: "invalid" };
  const complete =
    (await isRegularFile(join(resolved, BACKUP_COMPLETE_MARKER))) &&
    (await isRealDirectory(join(resolved, "agent"))) &&
    (await isRealDirectory(join(resolved, PROJECT_FILES_BACKUP_DIR)));
  return complete ? { kind: "complete", path: resolved } : { kind: "incomplete", path: resolved };
}

async function acquireReclaimLock(
  reclaimLockPath: string,
  pid: number,
): Promise<{ readonly release: (replacedOwner: boolean) => Promise<void> } | undefined> {
  try {
    await writeFile(reclaimLockPath, `${pid}\n`, { flag: "wx" });
    return {
      release: async () => {
        await rm(reclaimLockPath, { force: true }).catch(() => {});
      },
    };
  } catch (error) {
    if (isErrno(error, "ENOENT")) return undefined;
    if (!isErrno(error, "EEXIST")) throw error;
  }

  const trimmed = (await readFile(reclaimLockPath, "utf8").catch(() => "")).trim();
  const holderPid = /^\d+$/u.test(trimmed) ? Number.parseInt(trimmed, 10) : Number.NaN;
  if (!Number.isInteger(holderPid) || holderPid <= 0 || isProcessAlive(holderPid)) {
    return undefined;
  }

  const takeoverPath = `${reclaimLockPath}.takeover-${holderPid}`;
  try {
    await writeFile(takeoverPath, `${pid}\n`, { flag: "wx" });
  } catch (error) {
    if (isErrno(error, "EEXIST") || isErrno(error, "ENOENT")) return undefined;
    throw error;
  }

  const currentTrimmed = (await readFile(reclaimLockPath, "utf8").catch(() => "")).trim();
  if (currentTrimmed !== trimmed) {
    await rm(takeoverPath, { force: true }).catch(() => {});
    return undefined;
  }

  return {
    release: async (replacedOwner: boolean) => {
      if (replacedOwner) await rm(reclaimLockPath, { force: true }).catch(() => {});
      await rm(takeoverPath, { force: true }).catch(() => {});
    },
  };
}

async function claimStaleCheckoutLock(
  lockDirectory: string,
  newOwner: { readonly pid: number; readonly startedAt: string },
): Promise<{ readonly backup: BackupInspection } | undefined> {
  const owner = await readCheckoutLockOwner(lockDirectory);
  if (!isDeadLockOwner(owner)) return undefined;

  const reclaimLockPath = join(lockDirectory, RECLAIM_LOCK_FILE);
  const reclaimLock = await acquireReclaimLock(reclaimLockPath, newOwner.pid);
  if (reclaimLock === undefined) return undefined;

  let replacedOwner = false;
  try {
    const current = await readCheckoutLockOwner(lockDirectory);
    if (
      !isDeadLockOwner(current) ||
      current.pid !== owner.pid ||
      current.startedAt !== owner.startedAt
    ) {
      return undefined;
    }
    const backup = await inspectBackupRoot(current.backupRoot);
    if (backup.kind === "invalid") return undefined;
    const retainedBackupRoot =
      backup.kind === "complete" || backup.kind === "incomplete" ? backup.path : undefined;
    await writeCheckoutLockOwner(lockDirectory, {
      ...newOwner,
      backupRoot: retainedBackupRoot,
    });
    replacedOwner = true;
    return { backup };
  } finally {
    await reclaimLock.release(replacedOwner);
  }
}

async function finishClaimedBackupRecovery(
  root: string,
  lockDirectory: string,
  owner: { readonly pid: number; readonly startedAt: string },
  backup: BackupInspection,
  target: Pick<EveEvalTargetHandle, "fetch"> | undefined,
  onRestored?: () => void,
): Promise<void> {
  if (backup.kind === "complete") {
    let restored = false;
    try {
      await restoreAndRebuild(join(root, "agent"), backup.path, {
        onRestored: () => {
          restored = true;
          onRestored?.();
        },
        target,
      });
    } finally {
      if (restored) await writeCheckoutLockOwner(lockDirectory, owner).catch(() => {});
    }
    return;
  }
  if (backup.kind === "incomplete") {
    await rm(backup.path, { recursive: true, force: true });
    await writeCheckoutLockOwner(lockDirectory, owner);
  }
}

async function acquireCheckoutLock(
  root: string,
  target: Pick<EveEvalTargetHandle, "fetch">,
): Promise<{
  recordBackup: (backupRoot: string) => Promise<void>;
  release: () => Promise<void>;
}> {
  const lockDirectory = join(root, LOCK_DIRECTORY);
  const owner = createCheckoutLockOwner();
  const writeOwner = (backupRoot?: string) =>
    writeCheckoutLockOwner(lockDirectory, { ...owner, backupRoot });

  try {
    await mkdir(lockDirectory);
    try {
      await writeOwner();
    } catch (error) {
      await rm(lockDirectory, { recursive: true, force: true });
      throw error;
    }
  } catch (error) {
    if (!isErrno(error, "EEXIST")) throw error;
    const claimed = await claimStaleCheckoutLock(lockDirectory, owner);
    if (claimed === undefined) {
      throw new Error(
        `Another self-modification eval owns this checkout. Remove ${lockDirectory} only after confirming no eval or development server is mutating it.`,
      );
    }
    let restored = claimed.backup.kind !== "complete";
    try {
      await finishClaimedBackupRecovery(root, lockDirectory, owner, claimed.backup, target, () => {
        restored = true;
      });
    } catch (recoveryError) {
      isolation.failure = recoveryError;
      if (restored) await rm(lockDirectory, { recursive: true, force: true }).catch(() => {});
      throw recoveryError;
    }
  }
  return {
    recordBackup: writeOwner,
    release: () => rm(lockDirectory, { recursive: true, force: true }),
  };
}

async function sourceFiles(root: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  let entries = 0;
  let bytes = 0;
  async function visit(directory: string, depth: number): Promise<void> {
    if (depth > 16) throw new Error("Self-modification source exceeds 16 nested directories.");
    for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
      if (++entries > 256) throw new Error("Self-modification source exceeds 256 entries.");
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      const absolute = join(root, path);
      if (entry.isDirectory()) {
        await visit(path, depth + 1);
      } else {
        const stat = await lstat(absolute);
        bytes += stat.size;
        if (bytes > 4 * 1024 * 1024) throw new Error("Self-modification source exceeds 4 MiB.");
        if (!stat.isFile() && !stat.isSymbolicLink())
          throw new Error(`Unexpected source entry: ${path}`);
        const content = entry.isSymbolicLink()
          ? Buffer.from(`symlink:${await readlink(absolute)}`)
          : await readFile(absolute);
        files.set(path, Buffer.concat([Buffer.from(`${stat.mode}:`), content]));
      }
    }
  }
  await visit("", 0);
  return files;
}
