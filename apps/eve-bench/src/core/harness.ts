import type { McpServer } from "./task.ts";

/**
 * A harness is anything that can be placed in a task container and told to
 * solve an instruction. The runner uploads `bundleDir` to `/installed-agent`,
 * runs the optional `setupCommand`, then runs `command` through `sh -c` in the
 * task working directory.
 */
export interface Harness {
  /** The fixed harness vocabulary (`eve`, `opencode`, `pi`, `fx`, ...); results, stores, and runners key by it. */
  readonly name: string;
  /** Optional contender identity when one harness runs different agents. */
  readonly contender?: string;
  /**
   * `false` when the harness cannot configure task MCP servers. Each trial of a task that declares
   * `mcpServers` is then recorded as a gap (agent skipped, no reward, an explanatory error) before
   * anything is started for it, instead of running without the servers and scoring the result as
   * the harness's loss. Other tasks run normally. Defaults to `true`.
   */
  readonly supportsMcpServers?: boolean;
  prepare(ctx: HarnessPrepareContext): Promise<HarnessBundle>;
  /** Optional per-task host paths uploaded into the install directory before `command` runs. */
  stage?(ctx: { readonly taskDir: string }): readonly string[];
  /**
   * Optional install step run through `sh -c` in the task working directory after uploads and
   * before `command`, without provider credentials. It sits outside the agent's timeout and
   * latency, bounded by the task's build timeout; a failure is a setup error, so the trial is a
   * gap rather than a harness loss.
   */
  setupCommand?(ctx: HarnessRunContext): string;
  command(ctx: HarnessRunContext): string;
  env(ctx: HarnessRunContext): Record<string, string>;
}

export interface HarnessPrepareContext {
  readonly model: string;
  readonly cacheDir: string;
  readonly mcpServers: readonly McpServer[];
  /** Directories of every task the bundle will run; one bundle serves the whole job. */
  readonly taskDirs: readonly string[];
}

export interface HarnessBundle {
  readonly dir: string;
  /** Architecture-specific host directories uploaded to `${installDir}/arch`. */
  readonly arch?: Readonly<Record<"x64" | "arm64", string>>;
  /** Recorded in results so a run can be traced back to the exact harness build. */
  readonly provenance?: Record<string, unknown>;
  /**
   * Declared, comparable harness settings (version, reasoning, endpoint, runtime). Baselines
   * are compatible when these agree; build keys, source hashes, and timings live in
   * `provenance` and never gate a comparison.
   */
  readonly settings?: HarnessSettings;
}

/** Reasoning levels every reasoning-aware harness (eve, opencode, pi, codex, fx) accepts under the same name. */
export const REASONING_LEVELS = ["low", "medium", "high"] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

/** Conversation compaction strategies an eve agent under test can run, named as eve/experimental/compaction exports them. */
export const COMPACTION_STRATEGIES = [
  "default",
  "text",
  "text-bottom",
  "reference",
  "native",
] as const;
export type CompactionStrategy = (typeof COMPACTION_STRATEGIES)[number];

/** Compaction override for an eve agent; absent means the agent's authored compaction. */
export interface CompactionOptions {
  readonly strategy: CompactionStrategy;
  readonly contextWindowTokens?: number;
  readonly threshold?: number;
}

export type HarnessSettings = Readonly<Record<string, string | number | boolean | null>>;

export interface HarnessRunContext {
  readonly model: string;
  readonly installDir: string;
  readonly instructionPath: string;
  readonly taskWorkdir: string;
  readonly logsDir: string;
  readonly mcpServers: readonly McpServer[];
  /** Wall-clock limit on the agent step, when the trial enforces one. */
  readonly agentTimeoutMs?: number;
}
