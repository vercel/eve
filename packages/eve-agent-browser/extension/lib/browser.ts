import { AGENT_BROWSER_SANDBOX_VERSION, quoteShellArg } from "./shared.js";
import { installAgentBrowser, type EveSandboxSession } from "./sandbox";

import extension from "../extension";

/** Structural subset of eve's tool context — every eve `ctx` satisfies it. */
export interface BrowserToolContext {
  readonly abortSignal?: AbortSignal;
  getSandbox(): PromiseLike<EveSandboxSession | null | undefined>;
}

export const SELECTOR_HINT =
  'Element selector: a ref from the snapshot tool like "@e12" (most reliable), a CSS selector like "#login .submit", "text=Sign in", or "xpath=//button[1]".';

const SANDBOX_DEADLINE_MS = 180_000;

async function withDeadline<T>(
  work: (signal: AbortSignal) => PromiseLike<T>,
  label: string,
  abortSignal?: AbortSignal,
): Promise<T> {
  const deadline = AbortSignal.timeout(SANDBOX_DEADLINE_MS);
  const signal = abortSignal ? AbortSignal.any([abortSignal, deadline]) : deadline;
  const timeoutError = (): Error =>
    new Error(
      `${label} did not respond within ${SANDBOX_DEADLINE_MS / 1000}s. The browser sandbox may be starting up or unavailable — try again shortly.`,
    );
  let settled: Promise<T>;
  try {
    settled = Promise.resolve(work(signal));
  } catch (error) {
    if (deadline.aborted) throw timeoutError();
    throw error;
  }
  void settled.catch(() => undefined);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(deadline.aborted ? timeoutError() : signal.reason);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
  void aborted.catch(() => undefined);
  try {
    return await Promise.race([settled, aborted]);
  } catch (error) {
    if (deadline.aborted) throw timeoutError();
    throw error;
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

export interface ContentBoundary {
  readonly nonce: string;
  readonly origin: string;
}

interface McpCallResult {
  readonly _meta?: { readonly agentBrowserVersion?: string };
  readonly content?: readonly { readonly text?: string; readonly type: string }[];
  readonly error?: { readonly message: string };
  readonly isError?: boolean;
  readonly structuredContent?: {
    readonly response?: {
      readonly data?: unknown;
      readonly _boundary?: ContentBoundary;
    } | null;
  };
}

export async function runMcpTool(
  ctx: BrowserToolContext,
  tool: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const sandbox = await requireSandbox(ctx);
  await ensureInstalled(sandbox, ctx.abortSignal);

  const config = extension.config;
  const command = [
    ...configEnv(),
    quoteShellArg(config.binary),
    "mcp",
    "call",
    quoteShellArg(tool),
    quoteShellArg(JSON.stringify(args)),
  ].join(" ");
  const raw = await withDeadline(
    (signal) => sandbox.run({ signal, command }),
    "The browser command",
    ctx.abortSignal,
  );

  let result: McpCallResult;
  try {
    result = JSON.parse((raw.stdout ?? "").trim().split("\n").at(-1) ?? "") as McpCallResult;
  } catch {
    throw new Error(
      `agent-browser in the sandbox does not support \`mcp call\`. Install agent-browser@${AGENT_BROWSER_SANDBOX_VERSION} or set installSpec to it.\n${
        (raw.stderr ?? "").trim() || (raw.stdout ?? "").trim()
      }`,
    );
  }
  assertMatchingVersion(result._meta?.agentBrowserVersion);
  if (result.error !== undefined) {
    throw new Error(`agent-browser ${tool} failed: ${result.error.message}`);
  }
  if (result.isError === true) {
    const text = result.content?.find((part) => part.type === "text")?.text ?? "unknown error";
    throw new Error(`agent-browser ${tool} failed: ${text}`);
  }
  const response = result.structuredContent?.response;
  const data = response?.data ?? null;
  if (!config.contentBoundaries) return data;

  const boundary = response?._boundary;
  if (
    typeof boundary?.nonce !== "string" ||
    !/^[a-f0-9]{32}$/.test(boundary.nonce) ||
    typeof boundary.origin !== "string"
  ) {
    throw new Error(
      "agent-browser did not return valid content boundary metadata. Check the sandbox CLI version before retrying.",
    );
  }
  const output =
    data !== null && typeof data === "object" && !Array.isArray(data) ? data : { data };
  return { ...output, _boundary: boundary };
}

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[] | undefined;
}

const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function parseSemver(version: string): ParsedSemver | undefined {
  const match = SEMVER_RE.exec(version.trim());
  if (match === null) return undefined;
  const [, major, minor, patch, prerelease] = match;
  if (major === undefined || minor === undefined || patch === undefined) return undefined;
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease: prerelease === undefined ? undefined : prerelease.split("."),
  };
}

function comparePrerelease(a: readonly string[], b: readonly string[]): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (left === undefined || right === undefined || left === right) continue;
    const leftNum = /^\d+$/.test(left);
    const rightNum = /^\d+$/.test(right);
    if (leftNum && rightNum) return Number(left) - Number(right);
    if (leftNum !== rightNum) return leftNum ? -1 : 1;
    return left < right ? -1 : 1;
  }
  return a.length - b.length;
}

const TARGET_VERSION = parseSemver(AGENT_BROWSER_SANDBOX_VERSION);

function assertMatchingVersion(installed: string | undefined): void {
  if (installed !== undefined && !isCompatibleVersion(installed)) {
    throw versionMismatchError(installed);
  }
}

function versionMismatchError(installed: string): Error {
  const label = installed.trim() || "unknown";
  const requirement =
    TARGET_VERSION === undefined
      ? AGENT_BROWSER_SANDBOX_VERSION
      : `${TARGET_VERSION.major}.${TARGET_VERSION.minor}.x >= ${AGENT_BROWSER_SANDBOX_VERSION}`;
  return new Error(
    `agent-browser ${label} in the sandbox does not match @eve/agent-browser (requires ${requirement}). Install agent-browser@${AGENT_BROWSER_SANDBOX_VERSION} or set installSpec to it.`,
  );
}

function isCompatibleVersion(version: string): boolean {
  const installed = parseSemver(version);
  if (installed === undefined || TARGET_VERSION === undefined) return false;
  if (installed.major !== TARGET_VERSION.major || installed.minor !== TARGET_VERSION.minor) {
    return false;
  }
  if (installed.patch !== TARGET_VERSION.patch) {
    return installed.patch > TARGET_VERSION.patch;
  }
  if (TARGET_VERSION.prerelease === undefined) {
    return installed.prerelease === undefined;
  }
  if (installed.prerelease === undefined) {
    return true;
  }
  return comparePrerelease(installed.prerelease, TARGET_VERSION.prerelease) >= 0;
}

function configEnv(): string[] {
  const config = extension.config;
  const env: string[] = [];
  if (config.proxy !== undefined) env.push(`AGENT_BROWSER_PROXY=${quoteShellArg(config.proxy)}`);
  if (config.contentBoundaries) env.push("AGENT_BROWSER_CONTENT_BOUNDARIES=1");
  if (config.maxOutputChars !== undefined) {
    env.push(`AGENT_BROWSER_MAX_OUTPUT=${config.maxOutputChars}`);
  }
  return env;
}

async function requireSandbox(ctx: BrowserToolContext): Promise<EveSandboxSession> {
  const sandbox = await withDeadline(() => ctx.getSandbox(), "The sandbox session");
  if (sandbox === null || sandbox === undefined) {
    throw new Error(
      "The browser tools require an eve sandbox. Configure agent/sandbox.ts in the consuming agent.",
    );
  }
  return sandbox;
}

async function ensureInstalled(
  sandbox: EveSandboxSession,
  abortSignal?: AbortSignal,
): Promise<void> {
  if (extension.config.autoInstall) {
    await installIfMissingOrStale(sandbox, abortSignal);
  }
}

async function installIfMissingOrStale(
  sandbox: EveSandboxSession,
  abortSignal?: AbortSignal,
): Promise<void> {
  const config = extension.config;
  const installed = await probeVersion(sandbox, abortSignal);
  if (installed !== undefined && isCompatibleVersion(installed)) {
    return;
  }
  const userOwned = config.installSpec !== undefined || config.binary !== "agent-browser";
  if (installed !== undefined && userOwned) {
    throw versionMismatchError(installed);
  }
  await withDeadline(
    (signal) =>
      installAgentBrowser(sandbox, {
        abortSignal: signal,
        installBrowser: config.installBrowser,
        installSpec: config.installSpec,
        installSystemDependencies: config.installSystemDependencies,
      }),
    "Installing agent-browser",
    abortSignal,
  );
  const reinstalled = await probeVersion(sandbox, abortSignal);
  if (reinstalled === undefined || !isCompatibleVersion(reinstalled)) {
    throw versionMismatchError(reinstalled ?? "missing");
  }
}

async function probeVersion(
  sandbox: EveSandboxSession,
  abortSignal?: AbortSignal,
): Promise<string | undefined> {
  const probe = await withDeadline(
    (signal) =>
      sandbox.run({
        signal,
        command: `${quoteShellArg(extension.config.binary)} --version 2>/dev/null`,
      }),
    "The browser install probe",
    abortSignal,
  );
  if ((probe.exitCode ?? 0) !== 0) {
    return undefined;
  }
  return (probe.stdout ?? "").trim().split(/\s+/).at(-1) ?? "";
}
