import {
  AGENT_DESKTOP_VERSION,
  desktopEnvPrefix,
  desktopReadyCommand,
  quoteShellArg,
  startDesktop,
  type DesktopSandbox,
} from "./sandbox";

import { runCommand, untilSettled } from "./process";
import extension from "../extension";
import type { ToolContext } from "eve/tools";
import type { SandboxSession } from "eve/sandbox";

export type DesktopToolContext = Pick<ToolContext, "abortSignal" | "session" | "getSandbox">;

interface Envelope {
  readonly ok: boolean;
  readonly data?: unknown;
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly suggestion?: string;
    readonly disposition?: { readonly delivery?: string; readonly retry?: string };
    readonly details?: { readonly kind?: string; readonly retryable?: boolean };
  };
}

/**
 * Everything one tool call may use. The signal carries the call's whole budget
 * and its cancellation, and `run` is the only way to reach the CLI, so the
 * version probe, desktop start and post-processing all sit inside the same
 * deadline.
 */
export interface DesktopCall {
  readonly sandbox: Pick<SandboxSession, "spawn" | "readFile" | "removePath">;
  readonly signal: AbortSignal;
  run<TData = unknown>(args: readonly string[]): Promise<TData>;
}

const pendingSetups = new Map<string, Promise<void>>();

const PREPARE_DOCS = "https://github.com/vercel/eve/tree/main/packages/eve-agent-desktop#prepare";

export async function withDesktopCall<T>(
  ctx: DesktopToolContext,
  work: (call: DesktopCall) => Promise<T>,
): Promise<T> {
  const deadlineMs = extension.config.callTimeoutMs;
  const deadline = AbortSignal.timeout(deadlineMs);
  const signal = ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, deadline]) : deadline;
  const sandbox = await untilSettled(ctx.getSandbox(), signal, deadlineMs);
  await prepareSandbox(sandbox, signal, deadlineMs, ctx.session.id);

  const call: DesktopCall = {
    sandbox,
    signal,
    run: (args) => runAgentDesktop(sandbox, args, signal, deadlineMs),
  };
  return await untilSettled(work(call), signal, deadlineMs);
}

async function runAgentDesktop<TData = unknown>(
  sandbox: DesktopSandbox,
  args: readonly string[],
  signal: AbortSignal,
  deadlineMs: number,
): Promise<TData> {
  const config = extension.config;
  const invocation = [config.binary, ...(config.headed ? ["--headed"] : []), ...args]
    .map(quoteShellArg)
    .join(" ");
  const command =
    config.display === null
      ? invocation
      : [desktopEnvPrefix(config.display, config.manageDesktop), invocation].join("; ");
  const raw = await runCommand(sandbox, command, signal, deadlineMs);
  return parseEnvelope<TData>(raw.stdout ?? "", raw.stderr ?? "", args[0] ?? "command");
}

function parseEnvelope<TData>(stdout: string, stderr: string, name: string): TData {
  let envelope: Envelope;
  try {
    envelope = JSON.parse(stdout.trim()) as Envelope;
  } catch {
    throw new Error(
      `agent-desktop ${name} printed no JSON envelope.\n${(stderr.trim() || stdout.trim()).slice(-2000)}`,
    );
  }
  if (envelope.ok) return (envelope.data ?? null) as TData;
  const error = envelope.error;
  if (error === undefined) throw new Error(`agent-desktop ${name} failed without an error.`);
  const retry = error.disposition?.retry ?? "unknown";
  const delivery = error.disposition?.delivery ?? "unknown";
  const kind = typeof error.details?.kind === "string" ? error.details.kind : undefined;
  throw new Error(
    [
      `agent-desktop ${name} failed: ${error.code}: ${error.message}`,
      kind ? `Kind: ${kind}.` : undefined,
      error.suggestion ? `Suggestion: ${error.suggestion}` : undefined,
      error.details?.retryable === false
        ? "Repeating the same call returns the same refusal; change the target or take a new snapshot first."
        : undefined,
      `Delivery: ${delivery}; retry: ${retry}.${retry === "safe" ? "" : " Do not repeat this action blindly: read the live state first."}`,
    ]
      .filter(Boolean)
      .join("\n"),
  );
}

async function prepareSandbox(
  sandbox: DesktopSandbox,
  signal: AbortSignal,
  deadlineMs: number,
  sessionId: string,
): Promise<void> {
  const previous = pendingSetups.get(sessionId) ?? Promise.resolve();
  const config = extension.config;
  const pending = previous
    .catch(() => undefined)
    .then(async () => {
      signal.throwIfAborted();
      await ensureInstalled(sandbox, signal, deadlineMs);
      if (config.manageDesktop) await ensureDesktop(sandbox, signal, deadlineMs);
    });
  pendingSetups.set(sessionId, pending);
  const clear = () => {
    if (pendingSetups.get(sessionId) === pending) pendingSetups.delete(sessionId);
  };
  void pending.then(clear, clear);
  await untilSettled(pending, signal, deadlineMs);
}

async function ensureInstalled(
  sandbox: DesktopSandbox,
  signal: AbortSignal,
  deadlineMs: number,
): Promise<void> {
  const installed = await probeVersion(sandbox, signal, deadlineMs);
  if (installed !== undefined && matchesPackageMinor(installed)) return;
  throw notInstalledError(installed);
}

async function ensureDesktop(
  sandbox: DesktopSandbox,
  signal: AbortSignal,
  deadlineMs: number,
): Promise<void> {
  const display = extension.config.display ?? undefined;
  const ready = await runCommand(sandbox, desktopReadyCommand(display), signal, deadlineMs);
  if ((ready.exitCode ?? 0) === 0) return;
  await startDesktop(sandbox, { signal, deadlineMs, display });
}

async function probeVersion(
  sandbox: DesktopSandbox,
  signal: AbortSignal,
  deadlineMs: number,
): Promise<string | undefined> {
  const probe = await runCommand(
    sandbox,
    `${quoteShellArg(extension.config.binary)} --version 2>/dev/null`,
    signal,
    deadlineMs,
  );
  if ((probe.exitCode ?? 0) !== 0) return undefined;
  return (probe.stdout ?? "").trim().split(/\s+/).at(-1) ?? "";
}

function matchesPackageMinor(version: string): boolean {
  const minor = (v: string) => v.split(".").slice(0, 2).join(".");
  return minor(version) === minor(AGENT_DESKTOP_VERSION);
}

function notInstalledError(installed: string | undefined): Error {
  const binary = extension.config.binary;
  const found =
    installed === undefined
      ? `agent-desktop (${binary}) was not found in the sandbox.`
      : `agent-desktop ${installed} in the sandbox does not match @eve/agent-desktop (agent-desktop ${AGENT_DESKTOP_VERSION}).`;
  return new Error(
    [
      found,
      extension.config.display === null && !extension.config.manageDesktop
        ? `The tools do not install it. On the host, run npm install -g agent-desktop@${AGENT_DESKTOP_VERSION}, or set \`binary\` to its path.`
        : "The tools do not install it. Call installAgentDesktop(sandbox) from @eve/agent-desktop/sandbox in the sandbox environment's prepare callback, and include AGENT_DESKTOP_REVALIDATION_KEY in the environment options so the template rebuilds when this package changes.",
      `See ${PREPARE_DOCS}`,
    ].join("\n"),
  );
}
