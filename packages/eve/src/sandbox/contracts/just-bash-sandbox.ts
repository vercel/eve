/**
 * The filesystem a just-bash interpreter runs on. just-bash's own filesystems,
 * such as `ReadWriteFs`, `OverlayFs`, and `MountableFs`, satisfy it.
 */
export interface JustBashFilesystem {
  readFile(
    path: string,
    options?: { encoding?: JustBashEncoding | null } | JustBashEncoding,
  ): Promise<string>;
  readFileBuffer(path: string): Promise<Uint8Array>;
  writeFile(
    path: string,
    content: string | Uint8Array,
    options?: { encoding?: JustBashEncoding } | JustBashEncoding,
  ): Promise<void>;
  appendFile(
    path: string,
    content: string | Uint8Array,
    options?: { encoding?: JustBashEncoding } | JustBashEncoding,
  ): Promise<void>;
  exists(path: string): Promise<boolean>;
  stat(path: string): Promise<JustBashFileStat>;
  lstat(path: string): Promise<JustBashFileStat>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  readdir(path: string): Promise<string[]>;
  readdirWithFileTypes?(path: string): Promise<JustBashDirectoryEntry[]>;
  rm(path: string, options?: { force?: boolean; recursive?: boolean }): Promise<void>;
  cp(source: string, destination: string, options?: { recursive?: boolean }): Promise<void>;
  mv(source: string, destination: string): Promise<void>;
  resolvePath(base: string, path: string): string;
  getAllPaths(): string[];
  chmod(path: string, mode: number): Promise<void>;
  symlink(target: string, linkPath: string): Promise<void>;
  link(existingPath: string, newPath: string): Promise<void>;
  readlink(path: string): Promise<string>;
  realpath(path: string): Promise<string>;
  utimes(path: string, accessTime: Date, modificationTime: Date): Promise<void>;
}

type JustBashEncoding = "ascii" | "base64" | "binary" | "hex" | "latin1" | "utf-8" | "utf8";

/** File metadata returned by {@link JustBashFilesystem} `stat` and `lstat`. */
export interface JustBashFileStat {
  isDirectory: boolean;
  isFile: boolean;
  isSymbolicLink: boolean;
  mode: number;
  mtime: Date;
  size: number;
}

/** Directory entry returned by {@link JustBashFilesystem} `readdirWithFileTypes`. */
export interface JustBashDirectoryEntry {
  isDirectory: boolean;
  isFile: boolean;
  isSymbolicLink: boolean;
  name: string;
}

/**
 * A command registered in each live just-bash interpreter. just-bash's
 * `defineCommand()` returns one; use it when a command needs the rest of
 * just-bash's command context, such as standard input or `exec`.
 */
export interface JustBashCommand {
  readonly name: string;
  /** Runs the command with direct access to Node.js globals, as `defineCommand()` does. */
  readonly trusted?: boolean;
  execute(args: string[], context: JustBashCommandContext): Promise<JustBashCommandResult>;
}

/** A command that just-bash loads on its first run. */
export interface JustBashLazyCommand {
  readonly name: string;
  load(): Promise<JustBashCommand>;
}

/**
 * Custom command for the just-bash sandbox's `experimental.customCommands`: either a
 * {@link JustBashCommand} or a {@link JustBashLazyCommand} loaded on first run.
 */
export type JustBashCustomCommand = JustBashCommand | JustBashLazyCommand;

/**
 * Context passed to a {@link JustBashCommand} when it runs: the shell's working directory,
 * environment, filesystem, and an optional abort signal.
 */
export interface JustBashCommandContext {
  readonly cwd: string;
  readonly env: ReadonlyMap<string, string>;
  readonly fs: JustBashFilesystem;
  readonly signal?: AbortSignal;
}

/**
 * Output of a {@link JustBashCommand}: its exit code and captured standard output and error.
 */
export interface JustBashCommandResult {
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;
}

/**
 * Context passed to a custom just-bash filesystem factory for each live handle.
 */
export interface JustBashFilesystemContext {
  /** Resolves an application-relative path without exposing project layout. */
  resolveProjectPath(path: string): string;
  /** Stable provider-private storage directory for this sandbox. */
  readonly storagePath: string;
  /** eve's durable, session-owned filesystem, including `/workspace`. */
  readonly defaultFilesystem: JustBashFilesystem;
  /** The just-bash engine resolved by eve after its optional installation check. */
  readonly justBash: typeof import("just-bash");
}

/** HTTP methods allowed by {@link JustBashNetworkOptions.allowedMethods}. */
export type JustBashHttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "DELETE" | "PATCH" | "OPTIONS";

/** Header transform applied at the fetch boundary in {@link JustBashNetworkOptions}. */
export interface JustBashRequestTransform {
  readonly headers: Readonly<Record<string, string>>;
}

/** Allowed URL prefix entry in {@link JustBashNetworkOptions.allowedUrlPrefixes}. */
export type JustBashAllowedUrlEntry =
  | string
  | {
      readonly transform?: readonly JustBashRequestTransform[];
      readonly url: string;
    };

/**
 * Network policy options for {@link JustBashSandboxCreateOptions.network}.
 * Pass `false` on `network` to disable network commands (`curl`, `wget`) altogether.
 */
export interface JustBashNetworkOptions {
  /** Allowed HTTP methods when an allow-list is configured. Defaults to `["GET", "HEAD"]`. */
  readonly allowedMethods?: readonly JustBashHttpMethod[];
  /** Allowed URL origin or origin+path prefixes, optionally with header transforms. */
  readonly allowedUrlPrefixes?: readonly JustBashAllowedUrlEntry[];
  /**
   * Allows unrestricted outbound HTTP requests across all URLs and methods.
   * Set to `false` (or pass `network: false`) to disable general internet access.
   */
  readonly dangerouslyAllowFullInternetAccess?: boolean;
  /** Rejects private/loopback IP addresses, including via DNS resolution checks. */
  readonly denyPrivateRanges?: boolean;
  /** Maximum number of HTTP redirects to follow. */
  readonly maxRedirects?: number;
  /** Maximum HTTP response body size in bytes. */
  readonly maxResponseSize?: number;
  /** Per-request HTTP timeout in milliseconds. */
  readonly timeoutMs?: number;
}

/**
 * Options accepted by just-bash environment constructors.
 *
 * The just-bash provider runs the workspace under the pure-JS `just-bash`
 * interpreter with a virtual filesystem — no daemon or VM required, but
 * no real binaries either. The `just-bash` package is not bundled with
 * eve; it is loaded lazily from the application install.
 */
export interface JustBashSandboxCreateOptions {
  /**
   * When the `just-bash` package is missing from the application,
   * install it automatically with the project's package manager. Only
   * runs during `eve dev`; production processes always fail with an
   * actionable install error instead. Defaults to `true`.
   */
  readonly autoInstall?: boolean;
  /**
   * Hard per-command execution timeout in milliseconds. Commands run in an
   * isolated worker thread so synchronous work (such as large regex searches)
   * cannot block the server event loop and is interrupted at the deadline with
   * exit code `124`.
   */
  readonly commandTimeoutMs?: number;
  /**
   * Network configuration for commands like `curl` and `wget`. Pass `false` to
   * disable network access completely, or a {@link JustBashNetworkOptions}
   * object to restrict allowed URLs and methods. Defaults to full internet
   * access for backward compatibility.
   */
  readonly network?: JustBashNetworkOptions | false;
  /**
   * Enables just-bash's bundled `python3` and `python` commands, a
   * stdlib-only CPython compiled to WebAssembly. Available in template
   * preparation and in live sessions. Defaults to `false`.
   */
  readonly python?: boolean;
  /**
   * Enables just-bash's bundled `js-exec` command, which runs JavaScript in
   * a QuickJS sandbox. Available in template preparation and in live
   * sessions. Defaults to `false`.
   */
  readonly javascript?: boolean;
  /**
   * just-bash-specific escape hatches. They expose just-bash's command and
   * filesystem contracts, so their shape follows just-bash rather than eve's
   * compatibility promise. Import their types from
   * `eve/experimental/sandbox/just-bash`.
   */
  readonly experimental?: {
    /**
     * Registers trusted host application code as commands in each live
     * just-bash interpreter. Custom commands can participate in normal shell
     * composition, including pipelines and redirections.
     *
     * Custom commands run on the host process via RPC from the isolated
     * command worker and receive `cwd`, `env`, `fs`, `signal`, and `stdin`.
     * The `signal` is aborted on command timeout, `kill()`, external abort,
     * and sandbox disposal. Custom commands are not available during
     * environment preparation. They run outside the virtual filesystem
     * security boundary and are responsible for validating their own inputs
     * and cleaning up host resources.
     */
    readonly customCommands?: ReadonlyArray<JustBashCustomCommand>;
    /**
     * Composes the filesystem used by each live sandbox handle. The factory is
     * called when a handle opens with eve's durable default filesystem; return a
     * fresh filesystem that preserves eve-owned paths such as `/workspace`,
     * `/tmp`, and the home directory.
     *
     * This requires the application to install a compatible `just-bash`
     * version. It is not invoked during template preparation.
     */
    readonly filesystem?: (
      context: JustBashFilesystemContext,
    ) => JustBashFilesystem | Promise<JustBashFilesystem>;
  };
}
