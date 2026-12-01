import { AGENT_BROWSER_SANDBOX_VERSION } from "./version.js";
import { defaultSessionName } from "./session.js";

type AgentBrowserArgs = readonly string[];

/** Options that choose what gets installed when agent-browser is set up in a sandbox. */
export interface AgentBrowserInstallOptions {
  /** Download the browser with `agent-browser install`. Defaults to true. */
  readonly installBrowser?: boolean;
  /** npm spec to install, such as a tarball or mirror. Defaults to {@link DEFAULT_AGENT_BROWSER_INSTALL_SPEC}. */
  readonly installSpec?: string;
  /** Install Chromium system libraries before installing agent-browser. Defaults to true. */
  readonly installSystemDependencies?: boolean;
}

/** Result of one agent-browser CLI command run in a sandbox. */
export interface AgentBrowserCommandResult<TJson = unknown> {
  /** The shell command that ran. */
  readonly command: string;
  readonly exitCode: number;
  /** stdout parsed as JSON, or `null` when it is not valid JSON. */
  readonly json: TJson | null;
  readonly stderr: string;
  readonly stdout: string;
}

/** Output of one command run in an eve sandbox. Missing fields are treated as exit code `0` and empty output. */
export interface EveSandboxCommandResult {
  readonly exitCode?: number;
  readonly stderr?: string;
  readonly stdout?: string;
}

/** The part of an eve sandbox session the agent-browser helpers need: running a shell command. */
export interface EveSandboxSession {
  run(options: {
    readonly signal?: AbortSignal;
    readonly command: string;
  }): PromiseLike<EveSandboxCommandResult>;
}

/** The part of an eve tool context {@link runAgentBrowser} needs to reach the session's sandbox. */
export interface EveToolContext {
  getSandbox(): PromiseLike<EveSandboxSession | null>;
}

/** Options for {@link installAgentBrowser}. */
export interface EveInstallAgentBrowserOptions extends AgentBrowserInstallOptions {
  /** Cancels the install commands when aborted. */
  readonly abortSignal?: AbortSignal;
  /** npm binary used to install agent-browser globally. Defaults to `npm`. */
  readonly npmBinary?: string;
}

/** Options for {@link runAgentBrowser} and {@link buildAgentBrowserCommand}. */
export interface EveRunAgentBrowserOptions {
  /** Cancels the command when aborted. */
  readonly abortSignal?: AbortSignal;
  readonly binary?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly json?: boolean;
  /** agent-browser session name. Defaults to a name built from `sessionPrefix`. */
  readonly session?: string;
  /** Prefix for the default session name. Defaults to `eve`. */
  readonly sessionPrefix?: string;
}

/** npm spec installed by default: the agent-browser version this package is built against. */
export const DEFAULT_AGENT_BROWSER_INSTALL_SPEC = `agent-browser@${AGENT_BROWSER_SANDBOX_VERSION}`;

/** Thrown when an agent-browser command exits non-zero. Carries the command, exit code, and captured output. */
export class AgentBrowserCommandError extends Error {
  readonly command: string;
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;

  constructor(
    result: Pick<AgentBrowserCommandResult, "command" | "exitCode" | "stderr" | "stdout">,
  ) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`;
    super(`agent-browser command failed: ${result.command}\n${detail}`);
    this.name = "AgentBrowserCommandError";
    this.command = result.command;
    this.exitCode = result.exitCode;
    this.stderr = result.stderr;
    this.stdout = result.stdout;
  }
}

/** Returns the npm spec to install: the trimmed `installSpec` option, or {@link DEFAULT_AGENT_BROWSER_INSTALL_SPEC} when it is unset or blank. */
export function resolveAgentBrowserInstallSpec(options: AgentBrowserInstallOptions = {}): string {
  const spec = options.installSpec?.trim();
  return spec && spec.length > 0 ? spec : DEFAULT_AGENT_BROWSER_INSTALL_SPEC;
}

/** Quotes a value for safe use as one POSIX shell argument, leaving values made only of safe characters unquoted. */
export function quoteShellArg(value: string): string {
  if (value.length > 0 && /^[A-Za-z0-9_/:=.,@%+-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Builds the agent-browser CLI argument list, prepending `--session` when a session is given and appending `--json` unless `json` is `false`. */
export function buildAgentBrowserArgv(
  args: AgentBrowserArgs,
  options: { readonly json?: boolean; readonly session?: string } = {},
): string[] {
  const argv: string[] = [];
  if (options.session !== undefined && options.session.length > 0) {
    argv.push("--session", options.session);
  }
  argv.push(...args);
  if (options.json !== false && !argv.includes("--json")) argv.push("--json");
  return argv;
}

/** Builds the shell command string {@link runAgentBrowser} would run for the given CLI arguments and options. */
export function buildAgentBrowserCommand(
  args: AgentBrowserArgs,
  options: EveRunAgentBrowserOptions = {},
): string {
  const command = [options.binary ?? "agent-browser", ...buildAgentBrowserArgv(args, options)]
    .map(quoteShellArg)
    .join(" ");
  const env = Object.entries(options.env ?? {})
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new Error(`Invalid environment variable name: ${key}`);
      }
      return `${key}=${quoteShellArg(value)}`;
    })
    .join(" ");
  return env.length > 0 ? `${env} ${command}` : command;
}

/**
 * Cache key for a sandbox template prepared with {@link installAgentBrowser}.
 * It changes when the install spec or install options change, so custom template caches know to rebuild.
 */
export function agentBrowserRevalidationKey(options: AgentBrowserInstallOptions = {}): string {
  return [
    "agent-browser",
    "bootstrap-4",
    resolveAgentBrowserInstallSpec(options),
    options.installBrowser === false ? "no-browser" : "browser",
    options.installSystemDependencies === false ? "no-system-deps" : "system-deps",
  ].join(":");
}

/**
 * Installs agent-browser into a sandbox: Chromium system libraries, the npm package, and the browser, each unless disabled.
 * Call it from a sandbox environment's `prepare` callback so new sessions start from a prepared template. Throws {@link AgentBrowserCommandError} when a step fails.
 */
export async function installAgentBrowser(
  sandbox: EveSandboxSession,
  options: EveInstallAgentBrowserOptions = {},
): Promise<AgentBrowserCommandResult[]> {
  const installSpec = resolveAgentBrowserInstallSpec(options);
  const commands = [];
  if (options.installSystemDependencies !== false) commands.push(systemDependenciesCommand());
  commands.push(
    `${quoteShellArg(options.npmBinary ?? "npm")} install -g ${quoteShellArg(installSpec)}`,
  );
  if (options.installBrowser !== false)
    commands.push(buildAgentBrowserCommand(["install"], { json: false }));

  const results: AgentBrowserCommandResult[] = [];
  for (const command of commands) {
    results.push(await runInSandbox(sandbox, command, options.abortSignal));
  }
  return results;
}

/**
 * Runs an agent-browser CLI command in the tool's sandbox and returns its output, with `--json` output parsed.
 * Use it from an authored eve tool. Throws when the agent has no sandbox, and {@link AgentBrowserCommandError} when the command exits non-zero.
 */
export async function runAgentBrowser<TJson = unknown>(
  ctx: EveToolContext,
  args: AgentBrowserArgs,
  options: EveRunAgentBrowserOptions = {},
): Promise<AgentBrowserCommandResult<TJson>> {
  const sandbox = await ctx.getSandbox();
  if (sandbox === null) {
    throw new Error("agent-browser requires an eve sandbox. Configure agent/sandbox.ts first.");
  }
  const command = buildAgentBrowserCommand(args, {
    ...options,
    session: options.session ?? defaultSessionName(options.sessionPrefix ?? "eve", "default"),
  });
  return runInSandbox<TJson>(sandbox, command, options.abortSignal);
}

async function runInSandbox<TJson>(
  sandbox: EveSandboxSession,
  command: string,
  abortSignal: AbortSignal | undefined,
): Promise<AgentBrowserCommandResult<TJson>> {
  const result = await sandbox.run({ signal: abortSignal, command });
  const stdout = result.stdout ?? "";
  const exitCode = result.exitCode ?? 0;
  let json: TJson | null = null;
  try {
    json = JSON.parse(stdout) as TJson;
  } catch {
    json = null;
  }
  const commandResult = { command, exitCode, json, stderr: result.stderr ?? "", stdout };
  if (exitCode !== 0) throw new AgentBrowserCommandError(commandResult);
  return commandResult;
}

const APT_CHROMIUM_DEPENDENCIES: readonly (readonly [base: string, t64Variant?: string])[] = [
  ["libxcb-shm0"],
  ["libx11-xcb1"],
  ["libx11-6"],
  ["libxcb1"],
  ["libxext6"],
  ["libxrandr2"],
  ["libxcomposite1"],
  ["libxcursor1"],
  ["libxdamage1"],
  ["libxfixes3"],
  ["libxi6"],
  ["libgtk-3-0", "libgtk-3-0t64"],
  ["libglib2.0-0", "libglib2.0-0t64"],
  ["libpangocairo-1.0-0", "libpangocairo-1.0-0t64"],
  ["libpango-1.0-0", "libpango-1.0-0t64"],
  ["libatk1.0-0", "libatk1.0-0t64"],
  ["libcairo-gobject2", "libcairo-gobject2t64"],
  ["libcairo2", "libcairo2t64"],
  ["libgdk-pixbuf-2.0-0", "libgdk-pixbuf-2.0-0t64"],
  ["libxrender1"],
  ["libasound2", "libasound2t64"],
  ["libfreetype6"],
  ["libfontconfig1"],
  ["libdbus-1-3", "libdbus-1-3t64"],
  ["libnss3"],
  ["libnss3-tools"],
  ["libnspr4"],
  ["libatk-bridge2.0-0", "libatk-bridge2.0-0t64"],
  ["libdrm2"],
  ["libxkbcommon0"],
  ["libatspi2.0-0", "libatspi2.0-0t64"],
  ["libcups2", "libcups2t64"],
  ["libxshmfence1"],
  ["libgbm1"],
  ["fonts-noto-color-emoji"],
  ["fonts-noto-cjk"],
  ["fonts-freefont-ttf"],
];

const DNF_CHROMIUM_DEPENDENCIES = [
  "glib2",
  "nss",
  "nss-tools",
  "nspr",
  "libxkbcommon",
  "atk",
  "at-spi2-atk",
  "at-spi2-core",
  "libXcomposite",
  "libXdamage",
  "libXrandr",
  "libXfixes",
  "libXcursor",
  "libXi",
  "libXtst",
  "libXScrnSaver",
  "libXext",
  "mesa-libgbm",
  "libdrm",
  "mesa-libGL",
  "mesa-libEGL",
  "cups-libs",
  "alsa-lib",
  "pango",
  "cairo",
  "gtk3",
  "dbus-libs",
] as const;

function systemDependenciesCommand(): string {
  const aptPackages = APT_CHROMIUM_DEPENDENCIES.map(formatAptDependency).join(" ");
  const dnfPackages = DNF_CHROMIUM_DEPENDENCIES.map(quoteShellArg).join(" ");
  return [
    "if command -v apt-get >/dev/null 2>&1; then",
    `sudo apt-get update && sudo apt-get install -y --no-install-recommends ${aptPackages} && sudo ldconfig;`,
    "elif command -v dnf >/dev/null 2>&1; then",
    `sudo dnf clean all && sudo dnf install -y --skip-broken -- ${dnfPackages} && sudo ldconfig;`,
    "else echo 'No supported package manager found for browser system dependencies.' >&2; exit 1; fi",
  ].join(" ");
}

function formatAptDependency([base, t64Variant]: readonly [string, string?]): string {
  if (t64Variant === undefined) return quoteShellArg(base);
  return `$(if apt-cache show ${quoteShellArg(t64Variant)} >/dev/null 2>&1; then printf %s ${quoteShellArg(
    t64Variant,
  )}; else printf %s ${quoteShellArg(base)}; fi)`;
}
