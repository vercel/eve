import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";
import { Readable, Writable } from "node:stream";

import {
  createSandboxProviderIdentity,
  publishDirectoryAtomically,
  resolveLocalProviderPath,
} from "#execution/sandbox/transport-node.js";
import {
  collectProcess,
  completedProcess,
  createTransportConnection,
} from "#execution/sandbox/transport.js";
import type {
  HostSandboxEnvironmentOptions,
  HostSandboxRuntimeOptions,
} from "#public/sandbox/host-sandbox.js";
import type { SandboxProcess } from "#public/sandbox/index.js";
import {
  SANDBOX_AGENT_ENV,
  SandboxSessionGoneError,
  type SandboxConnection,
  type SandboxJson,
  type SandboxProviderImplementation,
  type SandboxSessionContext,
} from "#public/sandbox/provider.js";
import { isErrnoCode, isObject } from "#shared/guards.js";
import { isPathInsideOrEqual } from "#shared/path-inside.js";
import {
  invalidPreparedSandboxArtifactError,
  invalidSandboxSessionStateError,
} from "#shared/sandbox-recorded-data-error.js";
import { HOST_SKILL_ROOT_ENV } from "#shared/skill-paths.js";

export const HOST_PROVIDER_NAME = "host";

const HOST_VERSION = 1;
const CAPTURE_WORKSPACE_ROOT = "/__eve_host_prepare_workspace__";
const CAPTURE_SKILLS_ROOT = "/__eve_host_prepare_skills__";
const PROCESS_KILL_GRACE_MS = 500;
const PROCESS_GROUP_POLL_MS = 20;
const LINGERING_REAPER_INTERVAL_MS = 1_000;
const MAX_PLAIN_OUTPUT_BYTES = 4 * 1024 * 1024;

const DEFAULT_STRIPPED_ENV_KEYS = new Set([
  "AI_GATEWAY_API_KEY",
  "ANTHROPIC_API_KEY",
  "EVE_DEV",
  "EVE_EVAL_AUTH_TOKEN",
  "EVE_EVAL_OIDC_TOKEN",
  "EVE_INBOX_HANDLE_SECRET",
  "EVE_SELF_MODIFICATION_GITHUB_TOKEN",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "HOST",
  "NITRO_HOST",
  "NITRO_PORT",
  "NODE_ENV",
  "OPENAI_API_KEY",
  "PORT",
  "VERCEL_AUTOMATION_BYPASS_SECRET",
  "VERCEL_OIDC_TOKEN",
  "VERCEL_TOKEN",
  "WORKFLOW_LOCAL_BASE_URL",
]);

type HostPreparedSkillFile = { readonly contentBase64: string; readonly path: string };
type HostPreparedArtifact = {
  readonly skills?: readonly HostPreparedSkillFile[];
  readonly version: typeof HOST_VERSION;
};
type SerializedEnvOverrides = Readonly<Record<string, string | null>>;
type HostSessionState = {
  readonly cwd: string;
  readonly env?: SerializedEnvOverrides;
  readonly version: typeof HOST_VERSION;
};
interface ActiveProcessGroup {
  readonly pgid: number | undefined;
  kill(): Promise<void>;
  untrack(): void;
}

const activeProcessesBySession = new Map<string, Set<ActiveProcessGroup>>();
const activeJobsDirs = new Set<string>();
const lingeringProcessGroups = new Set<ActiveProcessGroup>();
let lingeringReaperTimer: ReturnType<typeof setInterval> | undefined;
let exitHookInstalled = false;

function ensureExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const set of activeProcessesBySession.values()) {
      for (const e of set) {
        if (e.pgid !== undefined) {
          try {
            process.kill(-e.pgid, "SIGKILL");
          } catch {}
        }
      }
    }
    for (const dir of activeJobsDirs) {
      for (const { pgid } of readActiveJobEntriesSync(dir)) {
        try {
          process.kill(-pgid, "SIGKILL");
        } catch {}
      }
    }
    activeProcessesBySession.clear();
    activeJobsDirs.clear();
    lingeringProcessGroups.clear();
  });
}

function assertPosixHost(): void {
  if (process.platform === "win32") {
    throw new Error(
      "HostSandbox requires a POSIX host (Linux or macOS). On Windows, run inside WSL2 or use DockerSandbox or JustBashSandbox.",
    );
  }
}

export function resolveHostEnvironment(input: {
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly callEnv?: Readonly<Record<string, string>>;
  readonly environmentEnv?: Readonly<Record<string, string | undefined>>;
  readonly inheritEnv: boolean;
  readonly runtimeEnv?: Readonly<Record<string, string | null | undefined>>;
  readonly skillsDir: string;
}): Record<string, string> {
  const merged: Record<string, string> = {};
  if (input.inheritEnv) {
    for (const [key, value] of Object.entries(input.baseEnv)) {
      if (
        value !== undefined &&
        !DEFAULT_STRIPPED_ENV_KEYS.has(key) &&
        !key.startsWith("EVE_DEV_") &&
        !key.startsWith("EVE_DEVELOPMENT_")
      ) {
        merged[key] = value;
      }
    }
  }
  Object.assign(merged, SANDBOX_AGENT_ENV);
  merged[HOST_SKILL_ROOT_ENV] = input.skillsDir;
  for (const overrides of [input.environmentEnv, input.runtimeEnv]) {
    if (overrides === undefined) continue;
    for (const [key, value] of Object.entries(overrides)) {
      if (value == null) delete merged[key];
      else merged[key] = value;
    }
  }
  if (input.callEnv !== undefined) Object.assign(merged, input.callEnv);
  return merged;
}

export function createHostSandboxProvider(
  options: HostSandboxEnvironmentOptions = {},
): SandboxProviderImplementation<
  HostSandboxRuntimeOptions,
  HostPreparedArtifact,
  HostSessionState,
  {}
> {
  const inheritEnv = options.inheritEnv ?? true;
  const loginShell = options.loginShell ?? false;
  if (options.shell !== undefined && options.shell.trim().length === 0) {
    throw new Error("HostSandbox `shell` must be a non-empty executable path or command name.");
  }
  if (options.cwd !== undefined && options.cwd.trim().length === 0) {
    throw new Error("HostSandbox `cwd` must be a non-empty directory path.");
  }
  const sessionDirOf = (context: SandboxSessionContext) =>
    resolveLocalProviderPath(
      context.storagePath,
      HOST_PROVIDER_NAME,
      "sessions",
      createSandboxProviderIdentity({ sessionId: context.session.id, version: HOST_VERSION }).slice(
        0,
        24,
      ),
    );

  async function connect(
    context: SandboxSessionContext,
    artifactValue: SandboxJson,
    cwd: string,
    runtimeEnv: Readonly<Record<string, string | null | undefined>> | undefined,
    goneOnMissing: boolean,
  ): Promise<SandboxConnection> {
    assertPosixHost();
    const artifact = parseArtifact(artifactValue);
    let info;
    try {
      info = await stat(cwd);
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) {
        throw goneOnMissing
          ? new SandboxSessionGoneError(`HostSandbox directory "${cwd}" no longer exists.`)
          : new Error(
              `HostSandbox working directory "${cwd}" does not exist. Create it before opening the sandbox or pass an existing directory.`,
            );
      }
      throw error;
    }
    if (!info.isDirectory()) {
      throw goneOnMissing
        ? new SandboxSessionGoneError(`HostSandbox path "${cwd}" is no longer a directory.`)
        : new Error(`HostSandbox working directory "${cwd}" is not a directory.`);
    }
    const sessionDir = sessionDirOf(context);
    const jobsDir = join(sessionDir, "jobs");
    const skillsDir = join(sessionDir, "skills");
    if (artifact.skills && artifact.skills.length > 0 && !existsSync(skillsDir)) {
      await publishDirectoryAtomically(skillsDir, async (tempDir) => {
        await mkdir(tempDir, { recursive: true });
        for (const file of artifact.skills!) {
          assertSafeSkillPath(file.path);
          const target = resolve(tempDir, file.path);
          if (!isPathInsideOrEqual(target, tempDir)) {
            throw new Error(
              `HostSandbox prepared skill path escapes skills directory: "${file.path}".`,
            );
          }
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, Buffer.from(file.contentBase64, "base64"));
        }
      });
    }
    ensureExitHook();
    activeJobsDirs.add(jobsDir);

    const shell =
      options.shell ??
      (existsSync("/bin/bash")
        ? "/bin/bash"
        : existsSync("/usr/bin/bash")
          ? "/usr/bin/bash"
          : "/bin/sh");
    const sessionKey = `${context.storagePath}\0${context.session.id}`;
    const primaryArgs = loginShell ? ["-lc", "--"] : ["-c", "--"];
    const bashShell = basename(shell) === "bash";
    const fastArgs = bashShell ? ["--noprofile", "--norc", "-c", "--"] : ["-c", "--"];

    const spawnWithArgs = async (
      argsPrefix: readonly string[],
      exec: {
        readonly command: string;
        readonly env: Readonly<Record<string, string>>;
        readonly signal?: AbortSignal;
        readonly stdin?: boolean;
        readonly workingDirectory: string;
      },
    ): Promise<SandboxProcess> => {
      exec.signal?.throwIfAborted();
      const child = spawn(shell, [...argsPrefix, exec.command], {
        cwd: exec.workingDirectory,
        detached: true,
        env: resolveHostEnvironment({
          baseEnv: process.env,
          callEnv: exec.env,
          environmentEnv: options.env,
          inheritEnv,
          runtimeEnv,
          skillsDir,
        }) as NodeJS.ProcessEnv,
        stdio: [exec.stdin === true ? "pipe" : "ignore", "pipe", "pipe"],
      });
      if (exec.stdin === true && child.stdin !== null) child.stdin.on("error", () => {});
      const stdout = Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>;
      const stderr = Readable.toWeb(child.stderr!) as ReadableStream<Uint8Array>;
      const tracked = trackHostChildProcess(sessionKey, child, stdout, stderr, exec.signal);
      return {
        pid: child.pid,
        ...(exec.stdin === true && child.stdin !== null
          ? { stdin: Writable.toWeb(child.stdin) as WritableStream<Uint8Array> }
          : {}),
        stderr,
        stdout,
        kill: tracked.kill,
        wait: () => tracked.completed,
      };
    };

    return createTransportConnection({
      workspaceRoot: cwd,
      jobsRoot: jobsDir,
      skillsRoot: skillsDir,
      async exec(exec) {
        const usePlainArgs = exec.shell === "plain" && (bashShell || loginShell);
        const proc = await spawnWithArgs(usePlainArgs ? fastArgs : primaryArgs, {
          command: exec.command,
          env: exec.env ?? {},
          ...(exec.signal !== undefined && { signal: exec.signal }),
          ...(exec.stdin !== undefined && { stdin: exec.stdin }),
          workingDirectory: exec.workingDirectory,
        });
        return usePlainArgs
          ? completedProcess(await collectProcess(proc, MAX_PLAIN_OUTPUT_BYTES))
          : proc;
      },
      async readFile({ path, signal }) {
        signal?.throwIfAborted();
        try {
          return await readFile(path, { signal });
        } catch (error) {
          if (isErrnoCode(error, "ENOENT")) return null;
          throw error;
        }
      },
      async stat(path) {
        try {
          const info = await stat(path);
          if (info.isDirectory()) return { kind: "directory" };
          if (info.isFile()) return { kind: "file" };
          return null;
        } catch (error) {
          if (isErrnoCode(error, "ENOENT") || isErrnoCode(error, "ENOTDIR")) return null;
          throw error;
        }
      },
      async removePath({ force, path, recursive, signal }) {
        signal?.throwIfAborted();
        await rm(path, { force: force === true, recursive: recursive === true });
      },
      stop: () => stopSessionProcesses(sessionKey, jobsDir),
      async writeFiles({ files, signal }) {
        for (const file of files) {
          signal?.throwIfAborted();
          await mkdir(dirname(file.path), { recursive: true });
          await writeFile(file.path, file.content, { signal });
        }
      },
    });
  }

  return {
    async onSessionEnd(context, _state, { signal }) {
      signal?.throwIfAborted();
      const sessionDir = sessionDirOf(context);
      const jobsDir = join(sessionDir, "jobs");
      await stopSessionProcesses(`${context.storagePath}\0${context.session.id}`, jobsDir);
      activeJobsDirs.delete(jobsDir);
      await rm(sessionDir, { force: true, recursive: true });
    },
    async prepare(context) {
      assertPosixHost();
      if (context.isEmpty) return { version: HOST_VERSION };
      const skills: HostPreparedSkillFile[] = [];
      const unsupported = () => {
        throw new Error(
          "HostSandbox does not run build-time `prepare` scripts because it connects directly to the runtime host rather than building a template image. " +
            "Install tools on the host or run per-session setup after `environment.open()` in `defineSandbox()`.",
        );
      };
      await context.populate(
        createTransportConnection({
          workspaceRoot: CAPTURE_WORKSPACE_ROOT,
          skillsRoot: CAPTURE_SKILLS_ROOT,
          exec: async () => unsupported(),
          readFile: async () => unsupported(),
          stat: async () => unsupported(),
          removePath: async () => unsupported(),
          stop: async () => {},
          async writeFiles({ files }) {
            for (const file of files) {
              const normalized = posix.normalize(file.path);
              if (
                normalized === CAPTURE_SKILLS_ROOT ||
                normalized.startsWith(`${CAPTURE_SKILLS_ROOT}/`)
              ) {
                const rel = normalized.slice(CAPTURE_SKILLS_ROOT.length + 1);
                assertSafeSkillPath(rel);
                skills.push({
                  contentBase64: Buffer.from(file.content).toString("base64"),
                  path: rel,
                });
                continue;
              }
              if (
                normalized === CAPTURE_WORKSPACE_ROOT ||
                normalized.startsWith(`${CAPTURE_WORKSPACE_ROOT}/`)
              ) {
                throw new Error(
                  "HostSandbox connects directly to an existing host directory and does not seed `agent/sandbox/workspace/` files into it. " +
                    "Remove `agent/sandbox/workspace/` or use DockerSandbox, VercelSandbox, or JustBashSandbox.",
                );
              }
              throw new Error(`HostSandbox preparation cannot write to "${file.path}".`);
            }
          },
        }),
      );
      return skills.length > 0 ? { skills, version: HOST_VERSION } : { version: HOST_VERSION };
    },
    async resume(context, artifactValue, stateValue) {
      if (
        !isObject(stateValue) ||
        stateValue.version !== HOST_VERSION ||
        typeof stateValue.cwd !== "string" ||
        stateValue.cwd.length === 0 ||
        (stateValue.env !== undefined &&
          (!isObject(stateValue.env) ||
            !Object.values(stateValue.env).every((v) => typeof v === "string" || v === null)))
      ) {
        throw invalidSandboxSessionStateError("host sandbox");
      }
      return await connect(
        context,
        artifactValue,
        stateValue.cwd,
        stateValue.env as SerializedEnvOverrides | undefined,
        true,
      );
    },
    async start(context, openOptions, artifactValue) {
      const configured = openOptions?.cwd ?? options.cwd;
      if (configured !== undefined && configured.trim().length === 0) {
        throw new Error("HostSandbox `cwd` must be a non-empty directory path.");
      }
      const cwd =
        configured === undefined
          ? resolve(process.cwd())
          : isAbsolute(configured)
            ? resolve(configured)
            : context.resolveProjectPath(configured);
      const connection = await connect(context, artifactValue, cwd, openOptions?.env, false);
      const envEntries = openOptions?.env ? Object.entries(openOptions.env) : [];
      const env =
        envEntries.length > 0
          ? Object.fromEntries(envEntries.map(([k, v]) => [k, v ?? null]))
          : undefined;
      return {
        connection,
        state: { cwd, ...(env !== undefined && { env }), version: HOST_VERSION },
      };
    },
    toolSessions: true,
  };
}

function trackHostChildProcess(
  sessionKey: string,
  child: ChildProcess,
  stdout: ReadableStream<Uint8Array>,
  stderr: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
) {
  const pgid = child.pid;
  let childExited = false;
  let killing: Promise<void> | undefined;
  const exited = Promise.withResolvers<void>();

  const untrack = () => {
    signal?.removeEventListener("abort", onAbort);
    lingeringProcessGroups.delete(entry);
    if (lingeringProcessGroups.size === 0 && lingeringReaperTimer !== undefined) {
      clearInterval(lingeringReaperTimer);
      lingeringReaperTimer = undefined;
    }
    const active = activeProcessesBySession.get(sessionKey);
    if (active !== undefined) {
      active.delete(entry);
      if (active.size === 0) activeProcessesBySession.delete(sessionKey);
    }
  };
  const destroyUnreadStdio = () => {
    if (!stdout.locked) child.stdout?.destroy();
    if (!stderr.locked) child.stderr?.destroy();
  };
  const kill = (): Promise<void> => {
    if (pgid === undefined || (childExited && !isGroupAlive(pgid))) {
      if (pgid !== undefined) destroyUnreadStdio();
      untrack();
      return Promise.resolve();
    }
    return (killing ??= (async () => {
      try {
        child.stdin?.destroy();
        await killProcessGroup(pgid, exited.promise);
        destroyUnreadStdio();
      } finally {
        untrack();
      }
    })());
  };

  const entry: ActiveProcessGroup = { kill, pgid, untrack };
  ensureExitHook();
  let set = activeProcessesBySession.get(sessionKey);
  if (set === undefined) activeProcessesBySession.set(sessionKey, (set = new Set()));
  set.add(entry);

  const onAbort = () => void kill().catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });

  const completed = new Promise<{ exitCode: number }>((resolveDone, rejectDone) => {
    child.once("error", rejectDone);
    child.once("exit", (code, sig) => {
      if (signal?.aborted) rejectDone(signal.reason);
      else {
        const num = sig !== null ? osConstants.signals[sig] : undefined;
        resolveDone({ exitCode: code ?? (typeof num === "number" ? 128 + num : 137) });
      }
    });
  }).finally(() => {
    childExited = true;
    exited.resolve();
    if (pgid === undefined || !isGroupAlive(pgid)) untrack();
    else {
      lingeringProcessGroups.add(entry);
      if (lingeringReaperTimer === undefined) {
        lingeringReaperTimer = setInterval(() => {
          for (const c of lingeringProcessGroups) {
            if (c.pgid === undefined || !isGroupAlive(c.pgid)) c.untrack();
          }
          if (lingeringProcessGroups.size === 0 && lingeringReaperTimer !== undefined) {
            clearInterval(lingeringReaperTimer);
            lingeringReaperTimer = undefined;
          }
        }, LINGERING_REAPER_INTERVAL_MS);
        lingeringReaperTimer.unref?.();
      }
    }
  });
  completed.catch(() => {});
  return { completed, kill };
}

async function killProcessGroup(pgid: number, exited: Promise<void>): Promise<void> {
  const sleep = (ms: number) =>
    new Promise<void>((r) => {
      const t = setTimeout(r, ms);
      t.unref?.();
    });
  const send = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pgid, sig);
    } catch (error) {
      if (!isErrnoCode(error, "ESRCH")) {
        try {
          process.kill(pgid, sig);
        } catch (fallback) {
          if (!isErrnoCode(fallback, "ESRCH")) throw fallback;
        }
      }
    }
  };
  const waitDeath = async () => {
    const deadline = Date.now() + PROCESS_KILL_GRACE_MS;
    await Promise.race([exited, sleep(PROCESS_KILL_GRACE_MS)]);
    while (isGroupAlive(pgid) && Date.now() < deadline) {
      await sleep(Math.min(PROCESS_GROUP_POLL_MS, Math.max(1, deadline - Date.now())));
    }
  };
  send("SIGTERM");
  await waitDeath();
  if (isGroupAlive(pgid)) {
    send("SIGKILL");
    await waitDeath();
  }
}

function isGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return !isErrnoCode(error, "ESRCH");
  }
}

function readActiveJobEntriesSync(jobsDir: string): { pgid: number; pidPath: string }[] {
  let entries;
  try {
    entries = readdirSync(jobsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: { pgid: number; pidPath: string }[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const jobDir = join(jobsDir, e.name);
    if (existsSync(join(jobDir, "exit"))) continue;
    const pidPath = join(jobDir, "pid");
    try {
      const raw = readFileSync(pidPath, "utf8").trim();
      if (/^[1-9]\d*$/u.test(raw)) out.push({ pgid: Number(raw), pidPath });
    } catch {}
  }
  return out;
}

async function stopSessionProcesses(sessionKey: string, jobsDir: string): Promise<void> {
  const entries = [...(activeProcessesBySession.get(sessionKey) ?? [])];
  const jobs = readActiveJobEntriesSync(jobsDir);
  await Promise.allSettled([
    ...entries.map((entry) => entry.kill()),
    ...jobs.map(async ({ pgid, pidPath }) => {
      await rm(pidPath, { force: true }).catch(() => {});
      if (isGroupAlive(pgid)) await killProcessGroup(pgid, Promise.resolve());
    }),
  ]);
}

function assertSafeSkillPath(rel: string): void {
  if (
    !rel ||
    rel.startsWith("/") ||
    rel.includes("\\") ||
    rel.includes("\0") ||
    rel.split("/").some((s) => !s || s === "." || s === "..")
  ) {
    throw new Error(`Invalid HostSandbox skill file path: "${rel}".`);
  }
}

function parseArtifact(artifact: SandboxJson): HostPreparedArtifact {
  if (!isObject(artifact) || artifact.version !== HOST_VERSION) {
    throw invalidPreparedSandboxArtifactError("host sandbox");
  }
  if (artifact.skills === undefined) return { version: HOST_VERSION };
  if (
    !Array.isArray(artifact.skills) ||
    !artifact.skills.every(
      (e) => isObject(e) && typeof e.path === "string" && typeof e.contentBase64 === "string",
    )
  ) {
    throw invalidPreparedSandboxArtifactError("host sandbox");
  }
  return { skills: artifact.skills as readonly HostPreparedSkillFile[], version: HOST_VERSION };
}
