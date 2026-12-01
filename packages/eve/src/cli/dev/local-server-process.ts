import { createConsoleOutputForwarder } from "./console-records.js";
import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

import { loadDevelopmentEnvironmentFiles } from "#cli/dev/environment.js";
import { EVE_DEV_ENV_FLAG } from "#internal/application/optional-package-install.js";
import type {
  DevelopmentServer,
  DevelopmentServerHandle,
  DevelopmentServerOptions,
} from "#internal/nitro/host/types.js";

type ChildMessage =
  | {
      type: "progress";
      event: Parameters<NonNullable<DevelopmentServerOptions["onBootProgress"]>>[0];
    }
  | { type: "started"; handle: DevelopmentServerHandle }
  | { type: "failed"; message: string; stack?: string };

const childPath = fileURLToPath(new URL("./local-server-child.js", import.meta.url));

const IPC_SHUTDOWN_GRACE_MS = 550;
const SIGTERM_GRACE_MS = 150;
const SIGKILL_REAP_MS = 100;

export const DEV_SERVER_CLOSE_BUDGET_MS =
  IPC_SHUTDOWN_GRACE_MS + SIGTERM_GRACE_MS + SIGKILL_REAP_MS;

export interface DevelopmentServerProcess extends DevelopmentServer {
  wait(): Promise<void>;
}

type LocalServerState =
  | { readonly status: "idle" }
  | { readonly status: "preparing" }
  | {
      readonly status: "starting";
      readonly child: ChildProcess;
      readonly resolveStart: (handle: DevelopmentServerHandle) => void;
      readonly rejectStart: (error: Error) => void;
    }
  | { readonly status: "running"; readonly child: ChildProcess }
  | { readonly status: "failed"; readonly child: ChildProcess }
  | { readonly status: "handed-off" }
  | {
      readonly status: "closing";
      readonly child: ChildProcess;
      readonly handoff: Promise<void>;
      readonly childExited: boolean;
      readonly closeCompleted: boolean;
      readonly startupReject?: (error: Error) => void;
    }
  | { readonly status: "stopped" };

type LocalServerEvent =
  | { readonly type: "begin-start" }
  | {
      readonly type: "spawned";
      readonly child: ChildProcess;
      readonly resolveStart: (handle: DevelopmentServerHandle) => void;
      readonly rejectStart: (error: Error) => void;
    }
  | { readonly type: "started"; readonly handle: DevelopmentServerHandle }
  | { readonly type: "startup-failed" }
  | { readonly type: "begin-close"; readonly handoff: Promise<void> }
  | { readonly type: "child-exited" }
  | { readonly type: "close-completed" };

function transitionLocalServer(state: LocalServerState, event: LocalServerEvent): LocalServerState {
  switch (event.type) {
    case "begin-start":
      if (state.status !== "idle") {
        throw new Error("DevelopmentServer.start() was already called.");
      }
      return { status: "preparing" };
    case "spawned":
      if (state.status !== "preparing") {
        throw new Error(`Cannot spawn development server in "${state.status}" state.`);
      }
      return {
        status: "starting",
        child: event.child,
        resolveStart: event.resolveStart,
        rejectStart: event.rejectStart,
      };
    case "started":
      if (state.status !== "starting") {
        throw new Error(`Cannot mark development server started in "${state.status}" state.`);
      }
      return event.handle.kind === "existing"
        ? { status: "handed-off" }
        : { status: "running", child: state.child };
    case "startup-failed":
      switch (state.status) {
        case "preparing":
          return { status: "stopped" };
        case "starting":
          return { status: "failed", child: state.child };
        default:
          throw new Error(`Cannot fail development server startup in "${state.status}" state.`);
      }
    case "begin-close":
      switch (state.status) {
        case "starting":
          return {
            status: "closing",
            child: state.child,
            handoff: event.handoff,
            childExited: false,
            closeCompleted: false,
            startupReject: state.rejectStart,
          };
        case "running":
          return {
            status: "closing",
            child: state.child,
            handoff: event.handoff,
            childExited: false,
            closeCompleted: false,
          };
        case "failed":
          return {
            status: "closing",
            child: state.child,
            handoff: event.handoff,
            childExited: false,
            closeCompleted: false,
          };
        case "idle":
        case "preparing":
          return { status: "stopped" };
        case "handed-off":
        case "closing":
        case "stopped":
          return state;
      }
    case "child-exited":
      switch (state.status) {
        case "starting":
        case "running":
        case "failed":
        case "handed-off":
        case "stopped":
          return { status: "stopped" };
        case "closing":
          return state.closeCompleted
            ? { status: "stopped" }
            : { ...state, childExited: true, startupReject: undefined };
        case "idle":
        case "preparing":
          throw new Error(`Unexpected child exit in "${state.status}" state.`);
      }
    case "close-completed":
      if (state.status !== "closing") {
        throw new Error(`Cannot complete close in "${state.status}" state.`);
      }
      return state.childExited ? { status: "stopped" } : { ...state, closeCompleted: true };
  }
}

export function createDevelopmentServer(
  appRoot: string,
  options: DevelopmentServerOptions = {},
): DevelopmentServerProcess {
  let state: LocalServerState = { status: "idle" };
  const releasedChildren = new WeakSet<ChildProcess>();
  const exited = Promise.withResolvers<void>();
  const terminated = Promise.withResolvers<void>();
  void exited.promise.catch(() => undefined);

  const consoleOutput = createConsoleOutputForwarder((text) => process.stderr.write(text));
  const releaseChild = (active: ChildProcess) => {
    consoleOutput.flush();
    if (releasedChildren.has(active)) return;
    releasedChildren.add(active);
    active.stdout?.destroy();
    active.stderr?.destroy();
    if (active.connected) active.disconnect();
    active.unref();
  };

  const start = async (): Promise<DevelopmentServerHandle> => {
    state = transitionLocalServer(state, { type: "begin-start" });
    const shellEnvironment = { ...process.env };
    try {
      await loadDevelopmentEnvironmentFiles(appRoot);
    } catch (error) {
      if (state.status === "preparing") {
        state = transitionLocalServer(state, { type: "startup-failed" });
      }
      throw error;
    }
    if (state.status !== "preparing") {
      throw new Error("Development server closed before startup completed.");
    }
    process.env[EVE_DEV_ENV_FLAG] ??= "1";
    const spawned = fork(
      childPath,
      [
        JSON.stringify({
          developmentExtensions: options.developmentExtensions,
          existing: options.existing,
          host: options.host,
          port: options.port,
          resume: options.resume,
        }),
      ],
      {
        cwd: appRoot,
        detached: true,
        env: {
          ...shellEnvironment,
          [EVE_DEV_ENV_FLAG]: "1",
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        execArgv: [
          ...process.execArgv,
          "--import",
          new URL("../../internal/package-imports-hook.js", import.meta.url).href,
          "--import",
          new URL("./console-records-preload.js", import.meta.url).href,
        ],
      },
    );
    spawned.stdout?.on("data", (chunk: Buffer) =>
      (options.output === "stderr" ? process.stderr : process.stdout).write(chunk),
    );
    spawned.stderr?.on("data", (chunk: Buffer) => consoleOutput.write(chunk.toString()));

    return new Promise<DevelopmentServerHandle>((resolve, reject) => {
      state = transitionLocalServer(state, {
        type: "spawned",
        child: spawned,
        resolveStart: resolve,
        rejectStart: reject,
      });

      spawned.once("error", (error) => {
        if (state.status !== "starting") return;
        const rejectStart = state.rejectStart;
        state = transitionLocalServer(state, { type: "startup-failed" });
        rejectStart(error);
      });
      spawned.once("exit", (code, signal) => {
        const previous = state;
        state = transitionLocalServer(state, { type: "child-exited" });
        terminated.resolve();
        releaseChild(spawned);
        if (previous.status === "starting") {
          previous.rejectStart(
            new Error(
              `Development server exited during startup (${String(code)}, ${String(signal)}).`,
            ),
          );
        } else if (previous.status === "closing") {
          if (previous.startupReject !== undefined) {
            previous.startupReject(
              new Error(
                `Development server exited during startup (${String(code)}, ${String(signal)}).`,
              ),
            );
          } else {
            exited.resolve();
          }
        } else if (previous.status === "handed-off" || previous.status === "failed") {
          exited.resolve();
        } else if (previous.status === "running") {
          exited.reject(
            new Error(
              `Development server exited unexpectedly (${String(code)}, ${String(signal)}).`,
            ),
          );
        }
      });
      spawned.on("message", (message: ChildMessage) => {
        if (message.type === "progress") options.onBootProgress?.(message.event);
        if (message.type === "started" && state.status === "starting") {
          const resolveStart = state.resolveStart;
          state = transitionLocalServer(state, { type: "started", handle: message.handle });
          resolveStart(message.handle);
          if (state.status === "handed-off") {
            releaseChild(spawned);
          }
        }
        if (message.type === "failed" && state.status === "starting") {
          const rejectStart = state.rejectStart;
          state = transitionLocalServer(state, { type: "startup-failed" });
          const error = new Error(message.message);
          if (message.stack !== undefined) error.stack = message.stack;
          rejectStart(error);
        }
      });
    });
  };

  return {
    start,
    close() {
      if (state.status === "closing") return state.handoff;
      if (state.status !== "starting" && state.status !== "running" && state.status !== "failed") {
        state = transitionLocalServer(state, { type: "begin-close", handoff: Promise.resolve() });
        return Promise.resolve();
      }
      const active = state.child;
      const done = Promise.withResolvers<void>();
      state = transitionLocalServer(state, { type: "begin-close", handoff: done.promise });
      const hasChildExited = () => state.status !== "closing" || state.childExited;
      void (async () => {
        try {
          if (active.connected) active.send({ type: "shutdown" });
          if (
            await terminatesWithin(
              active,
              terminated.promise,
              hasChildExited,
              IPC_SHUTDOWN_GRACE_MS,
            )
          )
            return;
          signalProcessGroup(active, "SIGTERM");
          if (await terminatesWithin(active, terminated.promise, hasChildExited, SIGTERM_GRACE_MS))
            return;
          signalProcessGroup(active, "SIGKILL");
          await terminatesWithin(active, terminated.promise, hasChildExited, SIGKILL_REAP_MS);
          releaseChild(active);
        } finally {
          if (state.status === "closing") {
            state = transitionLocalServer(state, { type: "close-completed" });
          }
          done.resolve();
        }
      })();
      return done.promise;
    },
    wait: () => exited.promise,
  };
}

async function terminatesWithin(
  child: ChildProcess,
  exited: Promise<void>,
  childExited: () => boolean,
  ms: number,
): Promise<boolean> {
  const deadline = Date.now() + ms;
  await settlesOrTimesOut(exited, ms);
  while (!hasTerminated(child, childExited()) && Date.now() < deadline) {
    await sleep(Math.min(25, deadline - Date.now()));
  }
  return hasTerminated(child, childExited());
}

async function settlesOrTimesOut(operation: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      operation,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hasTerminated(child: ChildProcess, childExited: boolean): boolean {
  return childExited && !isProcessGroupAlive(child);
}

function isProcessGroupAlive(child: ChildProcess): boolean {
  if (process.platform === "win32" || child.pid === undefined) return false;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {}
  }
  child.kill(signal);
}
