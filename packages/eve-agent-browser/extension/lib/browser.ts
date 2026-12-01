import { AGENT_BROWSER_SANDBOX_VERSION } from "./version.js";
import {
  buildAgentBrowserCommand,
  installAgentBrowser,
  quoteShellArg,
  type EveSandboxCommandResult,
  type EveSandboxSession,
} from "./sandbox";

import extension from "../extension";

/** Structural subset of eve's tool context — every eve `ctx` satisfies it. */
export interface BrowserToolContext {
  readonly abortSignal?: AbortSignal;
  getSandbox(): PromiseLike<EveSandboxSession | null | undefined>;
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

const SANDBOX_DEADLINE_MS = 180_000;

async function withDeadline<T>(work: PromiseLike<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            `${label} did not respond within ${SANDBOX_DEADLINE_MS / 1000}s. The browser sandbox may be starting up or unavailable — try again shortly.`,
          ),
        ),
      SANDBOX_DEADLINE_MS,
    );
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export async function runMcpTool(
  ctx: BrowserToolContext,
  tool: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const sandbox = await requireSandbox(ctx);
  if (extension.config.autoInstall) await installIfMissingOrStale(sandbox, ctx.abortSignal);

  const config = extension.config;
  const command = buildAgentBrowserCommand(["mcp", "call", tool, JSON.stringify(args)], {
    binary: config.binary,
    env: {
      AGENT_BROWSER_PROXY: config.proxy,
      AGENT_BROWSER_CONTENT_BOUNDARIES: config.contentBoundaries ? "1" : undefined,
      AGENT_BROWSER_MAX_OUTPUT: config.maxOutputChars?.toString(),
    },
    json: false,
  });
  const result = parseMcpCall(
    await withDeadline(sandbox.run({ signal: ctx.abortSignal, command }), "The browser command"),
  );
  const installed = result._meta?.agentBrowserVersion;
  if (installed !== undefined && !matchesPackageMinor(installed)) {
    throw versionMismatchError(installed);
  }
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

function parseMcpCall(raw: EveSandboxCommandResult): McpCallResult {
  try {
    return JSON.parse((raw.stdout ?? "").trim().split("\n").at(-1) ?? "") as McpCallResult;
  } catch {
    throw new Error(
      `agent-browser in the sandbox does not support \`mcp call\`. Install agent-browser@${AGENT_BROWSER_SANDBOX_VERSION} or set installSpec to it.\n${
        (raw.stderr ?? "").trim() || (raw.stdout ?? "").trim()
      }`,
    );
  }
}

function versionMismatchError(installed: string): Error {
  return new Error(
    `agent-browser ${installed} in the sandbox does not match @eve/agent-browser ${AGENT_BROWSER_SANDBOX_VERSION}. Install agent-browser@${AGENT_BROWSER_SANDBOX_VERSION} or set installSpec to it.`,
  );
}

function matchesPackageMinor(version: string): boolean {
  const minor = (value: string) => value.split(".").slice(0, 2).join(".");
  return minor(version) === minor(AGENT_BROWSER_SANDBOX_VERSION);
}

async function requireSandbox(ctx: BrowserToolContext): Promise<EveSandboxSession> {
  const sandbox = await withDeadline(ctx.getSandbox(), "The sandbox session");
  if (sandbox === null || sandbox === undefined) {
    throw new Error(
      "The browser tools require an eve sandbox. Configure agent/sandbox.ts in the consuming agent.",
    );
  }
  return sandbox;
}

async function installIfMissingOrStale(
  sandbox: EveSandboxSession,
  abortSignal?: AbortSignal,
): Promise<void> {
  const config = extension.config;
  const installed = await probeVersion(sandbox, abortSignal);
  if (installed !== undefined && matchesPackageMinor(installed)) return;
  const userOwned = config.installSpec !== undefined || config.binary !== "agent-browser";
  if (installed !== undefined && userOwned) throw versionMismatchError(installed);
  await withDeadline(
    installAgentBrowser(sandbox, {
      abortSignal,
      installBrowser: config.installBrowser,
      installSpec: config.installSpec,
      installSystemDependencies: config.installSystemDependencies,
    }),
    "Installing agent-browser",
  );
  const reinstalled = await probeVersion(sandbox, abortSignal);
  if (reinstalled === undefined || !matchesPackageMinor(reinstalled)) {
    throw versionMismatchError(reinstalled ?? "missing");
  }
}

async function probeVersion(
  sandbox: EveSandboxSession,
  abortSignal?: AbortSignal,
): Promise<string | undefined> {
  const probe = await withDeadline(
    sandbox.run({
      signal: abortSignal,
      command: `${quoteShellArg(extension.config.binary)} --version 2>/dev/null`,
    }),
    "The browser install probe",
  );
  if ((probe.exitCode ?? 0) !== 0) return undefined;
  return (probe.stdout ?? "").trim().split(/\s+/).at(-1) ?? "";
}
