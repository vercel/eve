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
const BACKUP_DIRECTORY_PREFIX = "eve-selfmod-eval-";
const PROJECT_FILES_BACKUP_DIR = "project-files";
const PROJECT_FILES_MANIFEST = "manifest.json";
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
  readonly #projectFiles: ReadonlyMap<string, Buffer | undefined>;
  readonly #turns = new Set<EveEvalLiveTurn>();
  #sourceRestored = false;

  get sourceRestored(): boolean {
    return this.#sourceRestored;
  }

  private constructor(
    t: EveEvalContext,
    sourceRoot: string,
    backupRoot: string,
    projectFiles: ReadonlyMap<string, Buffer | undefined>,
  ) {
    this.#t = t;
    this.#sourceRoot = sourceRoot;
    this.#backupRoot = backupRoot;
    this.#projectFiles = projectFiles;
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
      await options.onBackupCreated?.(backupRoot);
      await cp(sourceRoot, join(backupRoot, "agent"), { recursive: true, verbatimSymlinks: true });
      const projectRoot = dirname(sourceRoot);
      const projectFiles = new Map<string, Buffer | undefined>();
      for (const path of projectFilePaths(projectRoot)) {
        projectFiles.set(
          path,
          await readFile(path).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return undefined;
            throw error;
          }),
        );
      }
      await writeProjectFilesBackup(backupRoot, projectFiles);
      return new SelfModificationHarness(t, sourceRoot, backupRoot, projectFiles);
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
    const response = await this.#post("rebuild?force=1", this.#t.abortSignal);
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

    const lease = randomUUID();
    await this.#post(`suspend?lease=${lease}`, signal);
    let resumeError: unknown;
    try {
      await restoreBackupFiles(this.#sourceRoot, this.#backupRoot, this.#projectFiles);
      this.#sourceRestored = true;
    } finally {
      try {
        await this.#post(`resume?lease=${lease}`, signal);
      } catch (error) {
        resumeError = error;
      }
    }
    await rm(this.#backupRoot, { recursive: true, force: true });
    if (resumeError !== undefined) throw resumeError;
    await this.#post("rebuild?force=1", signal);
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

  async #post(operation: string, signal: AbortSignal): Promise<Response> {
    return postRuntimeArtifacts(this.#t.target, operation, signal);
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

function projectFilePaths(projectRoot: string): readonly string[] {
  return [
    join(projectRoot, ".env.local"),
    join(projectRoot, ".env.example"),
    join(projectRoot, "package.json"),
    resolve(projectRoot, "../../../pnpm-lock.yaml"),
  ];
}

interface ProjectFileBackupEntry {
  readonly path: string;
  readonly backupName: string | null;
}

async function writeProjectFilesBackup(
  backupRoot: string,
  projectFiles: ReadonlyMap<string, Buffer | undefined>,
): Promise<void> {
  const directory = join(backupRoot, PROJECT_FILES_BACKUP_DIR);
  await mkdir(directory, { recursive: true });
  const manifest: ProjectFileBackupEntry[] = [];
  let index = 0;
  for (const [path, content] of projectFiles) {
    if (content === undefined) {
      manifest.push({ path, backupName: null });
    } else {
      const backupName = `file-${index++}`;
      await writeFile(join(directory, backupName), content);
      manifest.push({ path, backupName });
    }
  }
  await writeFile(
    join(directory, PROJECT_FILES_MANIFEST),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
}

async function readProjectFilesBackup(
  backupRoot: string,
  projectRoot: string,
): Promise<ReadonlyMap<string, Buffer | undefined>> {
  const allowedPaths = new Set(projectFilePaths(projectRoot).map((path) => resolve(path)));
  const directory = join(backupRoot, PROJECT_FILES_BACKUP_DIR);
  let raw: string;
  try {
    raw = await readFile(join(directory, PROJECT_FILES_MANIFEST), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return new Map();
    }
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return new Map();
  const projectFiles = new Map<string, Buffer | undefined>();
  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null) continue;
    const path =
      "path" in entry && typeof entry.path === "string" ? resolve(entry.path) : undefined;
    const backupName =
      "backupName" in entry && (typeof entry.backupName === "string" || entry.backupName === null)
        ? entry.backupName
        : undefined;
    if (path === undefined || backupName === undefined || !allowedPaths.has(path)) continue;
    if (backupName === null) {
      projectFiles.set(path, undefined);
      continue;
    }
    if (backupName.includes("/") || backupName.includes("\\") || backupName.includes("..")) {
      continue;
    }
    projectFiles.set(path, await readFile(join(directory, backupName)));
  }
  return projectFiles;
}

async function restoreBackupFiles(
  sourceRoot: string,
  backupRoot: string,
  projectFiles: ReadonlyMap<string, Buffer | undefined>,
): Promise<void> {
  await rm(sourceRoot, { recursive: true, force: true });
  await cp(join(backupRoot, "agent"), sourceRoot, {
    recursive: true,
    verbatimSymlinks: true,
  });
  for (const [path, content] of projectFiles) {
    if (content === undefined) await rm(path, { force: true });
    else await writeFile(path, content);
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

function isSafeBackupRoot(backupRoot: string): boolean {
  const resolved = resolve(backupRoot);
  return (
    dirname(resolved) === resolve(tmpdir()) &&
    basename(resolved).startsWith(BACKUP_DIRECTORY_PREFIX)
  );
}

interface CheckoutLockOwner {
  readonly pid?: unknown;
  readonly backupRoot?: unknown;
}

async function readCheckoutLockOwner(
  lockDirectory: string,
): Promise<CheckoutLockOwner | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(lockDirectory, "owner.json"), "utf8"));
    return typeof parsed === "object" && parsed !== null
      ? (parsed as CheckoutLockOwner)
      : undefined;
  } catch {
    return undefined;
  }
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function tryRecoverStaleCheckoutLock(
  root: string,
  lockDirectory: string,
  target: Pick<EveEvalTargetHandle, "fetch">,
): Promise<boolean> {
  const owner = await readCheckoutLockOwner(lockDirectory);
  if (
    owner === undefined ||
    typeof owner.pid !== "number" ||
    !Number.isInteger(owner.pid) ||
    owner.pid <= 0 ||
    isProcessAlive(owner.pid)
  ) {
    return false;
  }

  const reclaimingDirectory = join(
    root,
    `${LOCK_DIRECTORY}.reclaiming-${process.pid}-${randomUUID()}`,
  );
  try {
    await rename(lockDirectory, reclaimingDirectory);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return true;
    }
    throw error;
  }

  let recovered = false;
  try {
    const backupRoot =
      typeof owner.backupRoot === "string" && isSafeBackupRoot(owner.backupRoot)
        ? resolve(owner.backupRoot)
        : undefined;
    if (backupRoot !== undefined) {
      if (await directoryExists(join(backupRoot, "agent"))) {
        const sourceRoot = join(root, "agent");
        const projectFiles = await readProjectFilesBackup(backupRoot, root);
        const signal = AbortSignal.timeout(CLEANUP_TIMEOUT_MS);
        const lease = randomUUID();
        await postRuntimeArtifacts(target, `suspend?lease=${lease}`, signal);
        let resumeError: unknown;
        try {
          await restoreBackupFiles(sourceRoot, backupRoot, projectFiles);
        } finally {
          try {
            await postRuntimeArtifacts(target, `resume?lease=${lease}`, signal);
          } catch (error) {
            resumeError = error;
          }
        }
        await rm(backupRoot, { recursive: true, force: true });
        recovered = true;
        if (resumeError !== undefined) throw resumeError;
        await postRuntimeArtifacts(target, "rebuild?force=1", signal);
        return true;
      }
      await rm(backupRoot, { recursive: true, force: true });
    }
    recovered = true;
  } finally {
    if (recovered) {
      await rm(reclaimingDirectory, { recursive: true, force: true });
    } else {
      await rename(reclaimingDirectory, lockDirectory).catch(() => {});
    }
  }
  return true;
}

async function acquireCheckoutLock(
  root: string,
  target: Pick<EveEvalTargetHandle, "fetch">,
): Promise<{
  recordBackup: (backupRoot: string) => Promise<void>;
  release: () => Promise<void>;
}> {
  const lockDirectory = join(root, LOCK_DIRECTORY);
  const owner = { pid: process.pid, startedAt: new Date().toISOString() };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await mkdir(lockDirectory);
      break;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") {
        if (attempt === 0 && (await tryRecoverStaleCheckoutLock(root, lockDirectory, target))) {
          continue;
        }
        throw new Error(
          `Another self-modification eval owns this checkout. Remove ${lockDirectory} only after confirming no eval or development server is mutating it.`,
        );
      }
      throw error;
    }
  }
  const writeOwner = (backupRoot?: string) =>
    writeFile(
      join(lockDirectory, "owner.json"),
      `${JSON.stringify({ ...owner, backupRoot }, null, 2)}\n`,
    );
  try {
    await writeOwner();
  } catch (error) {
    await rm(lockDirectory, { recursive: true, force: true });
    throw error;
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
