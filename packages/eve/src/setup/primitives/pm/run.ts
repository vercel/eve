import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

import type { PackageManagerKind } from "../../package-manager.js";
import { armProcessAbort } from "../process-abort.js";
import {
  createProcessOutputBuffer,
  type ProcessOutputHandler,
  type ProcessOutputLine,
} from "../process-output.js";
import { getPackageManagerStrategy, type PackageManagerInstallOptions } from "./index.js";
import {
  hasAncestorPnpmWorkspace,
  PNPM_WORKSPACE_MEMBERSHIP_ARGUMENTS,
  pnpmWorkspaceClaimsProject,
} from "./pnpm.js";

const MAX_CAPTURED_STDOUT_BYTES = 64 * 1024;
const PNPM_AUTO_APPROVE_REJECTION = /Unknown option:\s*['"]yes['"]/iu;
const PNPM_INSTALL_HELP = /^\s*For help, run:\s*pnpm help install\s*$/iu;

export type PackageManagerProcessTermination =
  | { kind: "exit"; code: number }
  | { kind: "signal"; signal: string }
  | { kind: "aborted"; reason?: string }
  | { kind: "spawn-error"; code?: string; message: string };

export interface PackageManagerProcessResult {
  command: { executable: string; args: readonly string[]; cwd: string };
  termination: PackageManagerProcessTermination;
  stdout: string;
}

export function resultSucceeded(result: PackageManagerProcessResult): boolean {
  return result.termination.kind === "exit" && result.termination.code === 0;
}

export function createPackageProcessStdoutCollector(input: {
  command: PackageManagerProcessResult["command"];
  maxCapturedBytes?: number;
}) {
  const maxBytes = input.maxCapturedBytes ?? MAX_CAPTURED_STDOUT_BYTES;
  const decoder = new StringDecoder("utf8");
  let stdout = "";
  let capturedBytes = 0;
  const capture = (text: string) => {
    for (const ch of text) {
      const bytes = Buffer.byteLength(ch);
      if (capturedBytes + bytes > maxBytes) return;
      stdout += ch;
      capturedBytes += bytes;
    }
  };
  return {
    write: (chunk: Buffer) => capture(decoder.write(chunk)),
    end: () => capture(decoder.end()),
    result: (termination: PackageManagerProcessTermination): PackageManagerProcessResult => ({
      command: input.command,
      termination,
      stdout,
    }),
  };
}

export interface RunPackageManagerOptions {
  onOutput?: ProcessOutputHandler;
  signal?: AbortSignal;
  captureStdout?: boolean;
  nonInteractive?: boolean;
}

export interface RunInstallOptions extends RunPackageManagerOptions, PackageManagerInstallOptions {}

export type PackageManagerInstallResult =
  | { kind: "installed"; result: PackageManagerProcessResult }
  | { kind: "workspace-probe-failed"; result: PackageManagerProcessResult }
  | { kind: "workspace-probe-unrecognized"; result: PackageManagerProcessResult };

function abortedTermination(signal: AbortSignal | undefined): PackageManagerProcessTermination {
  const reason = signal?.reason;
  return reason === undefined
    ? { kind: "aborted" }
    : { kind: "aborted", reason: reason instanceof Error ? reason.message : String(reason) };
}

export function spawnPackageManager(
  kind: PackageManagerKind,
  projectRoot: string,
  args: readonly string[],
  options: RunPackageManagerOptions = {},
): Promise<PackageManagerProcessResult> {
  const strategy = getPackageManagerStrategy(kind);
  const invocation = strategy.resolveInvocation(strategy.prepareArguments(projectRoot, args));
  const command = { executable: invocation.command, args: [...invocation.args], cwd: projectRoot };
  if (options.signal?.aborted === true) {
    return Promise.resolve({
      command,
      termination: abortedTermination(options.signal),
      stdout: "",
    });
  }

  return new Promise((resolvePromise) => {
    const captureOutput = options.onOutput !== undefined || options.nonInteractive === true;
    const lineBuffer = options.onOutput && createProcessOutputBuffer(options.onOutput);
    const stdoutCollector =
      options.captureStdout === true ? createPackageProcessStdoutCollector({ command }) : undefined;

    let child;
    try {
      child = spawn(invocation.command, [...invocation.args], {
        cwd: projectRoot,
        stdio: captureOutput
          ? [options.nonInteractive ? "ignore" : "inherit", "pipe", "pipe"]
          : "inherit",
        shell: invocation.shell,
        signal: options.signal,
      });
    } catch (error) {
      lineBuffer?.flush();
      const failure = error as NodeJS.ErrnoException;
      resolvePromise({
        command,
        termination: { kind: "spawn-error", code: failure.code, message: failure.message },
        stdout: "",
      });
      return;
    }

    const disarmAbort = armProcessAbort(child, options.signal);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutCollector?.write(chunk);
      lineBuffer?.write("stdout", chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => lineBuffer?.write("stderr", chunk));

    let settled = false;
    const settle = (termination: PackageManagerProcessTermination) => {
      if (settled) return;
      settled = true;
      disarmAbort();
      stdoutCollector?.end();
      lineBuffer?.flush();
      resolvePromise(stdoutCollector?.result(termination) ?? { command, termination, stdout: "" });
    };

    child.on("error", (error: NodeJS.ErrnoException) => {
      if (options.signal?.aborted === true || error.name === "AbortError") {
        if (child.pid === undefined) settle(abortedTermination(options.signal));
      } else {
        settle({ kind: "spawn-error", code: error.code, message: error.message });
      }
    });
    child.on("close", (code, signal) => {
      if (options.signal?.aborted === true) settle(abortedTermination(options.signal));
      else if (typeof signal === "string") settle({ kind: "signal", signal });
      else settle({ kind: "exit", code: code ?? 1 });
    });
  });
}

export function packageManagerInstallSucceeded(result: PackageManagerInstallResult): boolean {
  return result.kind === "installed" && resultSucceeded(result.result);
}

export function packageManagerInstallFailureMessage(
  result: PackageManagerInstallResult,
): string | undefined {
  if (result.result.termination.kind === "spawn-error") {
    return result.result.termination.code === "ENOENT"
      ? `${result.result.command.executable} was not found. Install it before running this step.`
      : `Could not start ${result.result.command.executable}: ${result.result.termination.message}`;
  }
  if (result.kind === "workspace-probe-unrecognized") {
    return "Could not determine whether the ancestor pnpm workspace includes this project.";
  }
  return undefined;
}

export async function runPackageManagerInstall(
  kind: PackageManagerKind,
  projectRoot: string,
  options: RunInstallOptions = {},
): Promise<PackageManagerInstallResult> {
  const strategy = getPackageManagerStrategy(kind);
  let installOptions = options;
  if (
    kind === "pnpm" &&
    options.ignoreWorkspace !== true &&
    hasAncestorPnpmWorkspace(projectRoot)
  ) {
    const probe = await spawnPackageManager(
      kind,
      projectRoot,
      PNPM_WORKSPACE_MEMBERSHIP_ARGUMENTS,
      { ...options, captureStdout: true, nonInteractive: true },
    );
    if (!resultSucceeded(probe)) return { kind: "workspace-probe-failed", result: probe };
    const claimed = pnpmWorkspaceClaimsProject(probe.stdout, projectRoot);
    if (claimed === undefined) return { kind: "workspace-probe-unrecognized", result: probe };
    if (!claimed) installOptions = { ...options, ignoreWorkspace: true };
  }
  let autoApproveRejected = false;
  const firstAttemptOptions =
    kind === "pnpm" && installOptions.autoApprove === true
      ? {
          ...options,
          onOutput: (line: ProcessOutputLine) => {
            if (PNPM_AUTO_APPROVE_REJECTION.test(line.text)) {
              autoApproveRejected = true;
              return;
            }
            if (autoApproveRejected && PNPM_INSTALL_HELP.test(line.text)) return;
            if (options.onOutput !== undefined) options.onOutput(line);
            else
              (line.stream === "stdout" ? process.stdout : process.stderr).write(`${line.text}\n`);
          },
        }
      : options;
  let result = await spawnPackageManager(
    kind,
    projectRoot,
    strategy.installArguments(installOptions),
    firstAttemptOptions,
  );
  if (!resultSucceeded(result) && autoApproveRejected) {
    result = await spawnPackageManager(
      kind,
      projectRoot,
      strategy.installArguments({ ...installOptions, autoApprove: false }),
      options,
    );
  }
  return { kind: "installed", result };
}

export function eveDevArguments(kind: PackageManagerKind): readonly string[] {
  return getPackageManagerStrategy(kind).devArguments();
}

export function spawnPnpm(
  projectRoot: string,
  args: readonly string[],
  options: RunPackageManagerOptions = {},
): Promise<PackageManagerProcessResult> {
  return spawnPackageManager("pnpm", projectRoot, args, options);
}

export function runPnpmInstall(
  projectRoot: string,
  options: RunInstallOptions = {},
): Promise<PackageManagerInstallResult> {
  return runPackageManagerInstall("pnpm", projectRoot, options);
}
