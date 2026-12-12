import { access, readFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";

import { parse as parseToml } from "smol-toml";

type TomlTable = Record<string, unknown>;

export interface McpServer {
  readonly name: string;
  readonly transport: string;
  readonly url: string;
  readonly args: readonly string[];
}

/** The compose services that host a task's MCP servers: one service can serve several servers. */
export function mcpServiceHosts(servers: readonly McpServer[]): string[] {
  return [...new Set(servers.map((server) => new URL(server.url).hostname))];
}

export interface TaskArtifact {
  readonly source: string;
  readonly destination: string;
  readonly service?: string;
}

/** A `[[verifier.collect]]` command, run in the agent's container after the agent phase. */
export interface CollectHook {
  readonly command: string;
  readonly timeoutMs: number;
}

/** The container a separate verifier grades in. */
export interface VerifierEnvironment {
  /** Pulled when set; otherwise `tests/Dockerfile` is built, and that image owns `/tests`. */
  readonly dockerImage?: string;
  readonly dockerfileDir: string;
  readonly cpus?: number;
  readonly memoryMb?: number;
  readonly network: boolean;
}

export interface Task {
  readonly name: string;
  readonly dir: string;
  readonly instruction: string;
  readonly schemaVersion?: string;
  readonly agentTimeoutMs: number;
  readonly verifierTimeoutMs: number;
  readonly buildTimeoutMs: number;
  readonly environment: {
    readonly dockerImage?: string;
    readonly dockerfileDir: string;
    readonly composeFile?: string;
    readonly setupScript?: string;
    readonly subjectEve?: boolean;
    readonly cpus?: number;
    readonly memoryMb?: number;
    readonly allowInternet: boolean;
    readonly networkMode?: string;
    /** Literal `[environment.env]` values set on the task container for every step. */
    readonly env: Readonly<Record<string, string>>;
  };
  readonly mcpServers: readonly McpServer[];
  readonly verifierEnv: Readonly<Record<string, string>>;
  readonly verifier: {
    /**
     * Harbor's `[verifier].environment_mode`: `shared` grades in the agent's container,
     * `separate` in a fresh container that receives only the collected artifacts.
     */
    readonly mode: "shared" | "separate";
    /** Set in separate mode: `[verifier.environment]`, else a fresh copy of `[environment]`. */
    readonly environment?: VerifierEnvironment;
    readonly collect: readonly CollectHook[];
    readonly sharedGraders?: boolean;
  };
  readonly artifacts: readonly TaskArtifact[];
}

/** Harbor's artifact convention directory: always carried into a separate verifier. */
export const ARTIFACTS_DIR = "/logs/artifacts";

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

export async function loadTask(dir: string): Promise<Task> {
  const toml = parseToml(await readFile(join(dir, "task.toml"), "utf8"));
  const instruction = await readFile(join(dir, "instruction.md"), "utf8");
  await access(join(dir, "tests", "test.sh"));
  const task = table(toml, "task");
  const agent = table(toml, "agent");
  const verifier = table(toml, "verifier");
  const environment = table(toml, "environment");
  const dockerImage = str(environment, "docker_image");
  const dockerfileDir = join(dir, "environment");
  const composeCandidate = join(dockerfileDir, "docker-compose.yaml");
  const composeFile = (await exists(composeCandidate)) ? composeCandidate : undefined;
  const setupScriptRel = str(environment, "setup_script");
  let setupScript: string | undefined;
  if (setupScriptRel !== undefined) {
    if (isAbsolute(setupScriptRel) || setupScriptRel.split(/[\\/]/u).includes("..")) {
      throw new Error(
        `task.toml: environment.setup_script "${setupScriptRel}" must be a relative path inside environment/`,
      );
    }
    setupScript = join(dockerfileDir, setupScriptRel);
    await access(setupScript);
  }
  const subjectEve = environment.subject_eve === true;
  if (environment.subject_eve !== undefined && typeof environment.subject_eve !== "boolean") {
    throw new Error("task.toml: environment.subject_eve must be a boolean");
  }
  if (dockerImage === undefined) await access(join(dockerfileDir, "Dockerfile"));
  const taskEnvironment: { -readonly [K in keyof Task["environment"]]: Task["environment"][K] } = {
    dockerImage,
    dockerfileDir,
    cpus: num(environment, "cpus"),
    memoryMb: num(environment, "memory_mb") ?? memoryMb(str(environment, "memory")),
    allowInternet: environment.allow_internet !== false,
    networkMode: str(environment, "network_mode"),
    // Never expanded from the host: these values reach the agent's own environment.
    env: Object.fromEntries(
      Object.entries(table(environment, "env")).map(([key, value]) => [
        key,
        requiredValueString(value, `environment.env.${key}`),
      ]),
    ),
  };
  if (composeFile) taskEnvironment.composeFile = composeFile;
  if (setupScript) taskEnvironment.setupScript = setupScript;
  if (subjectEve) taskEnvironment.subjectEve = true;
  return {
    name: shortName(str(task, "name") ?? basename(dir)),
    dir,
    instruction,
    schemaVersion: str(toml, "schema_version"),
    agentTimeoutMs: seconds(agent, "timeout_sec"),
    verifierTimeoutMs: seconds(verifier, "timeout_sec"),
    buildTimeoutMs: seconds(environment, "build_timeout_sec"),
    environment: taskEnvironment,
    mcpServers: tableArray(environment.mcp_servers).map((server) => ({
      name: requiredString(server, "name", "environment.mcp_servers"),
      transport: requiredString(server, "transport", "environment.mcp_servers"),
      url: requiredString(server, "url", "environment.mcp_servers"),
      args: stringArray(server.args, "environment.mcp_servers.args"),
    })),
    // Expansion happens once on the host so verifier-only credentials never enter the harness env.
    verifierEnv: Object.fromEntries(
      Object.entries(table(verifier, "env")).map(([key, value]) => [
        key,
        expandHostEnv(requiredValueString(value, `verifier.env.${key}`)),
      ]),
    ),
    verifier: await loadVerifier(dir, verifier, environment),
    artifacts: artifacts(toml.artifacts),
  };
}

async function loadVerifier(
  dir: string,
  verifier: TomlTable,
  environment: TomlTable,
): Promise<Task["verifier"]> {
  const own = verifier.environment === undefined ? undefined : table(verifier, "environment");
  const declared = str(verifier, "environment_mode");
  if (declared !== undefined && declared !== "shared" && declared !== "separate") {
    throw new Error(
      `task.toml: verifier.environment_mode must be "shared" or "separate", got "${declared}"`,
    );
  }
  if (declared === "shared" && own) {
    throw new Error(
      'task.toml: [verifier.environment] requires verifier.environment_mode = "separate"',
    );
  }
  const collect = tableArray(verifier.collect).map((hook) => {
    const service = str(hook, "service") ?? "main";
    if (service !== "main")
      throw new Error(
        `task.toml: verifier.collect service "${service}" is not supported; only main`,
      );
    if (hook.user !== undefined)
      throw new Error("task.toml: verifier.collect.user is not supported");
    return {
      command: requiredString(hook, "command", "verifier.collect"),
      timeoutMs: seconds(hook, "timeout_sec", 60_000),
    };
  });
  const sharedGraders = verifier.shared_graders === true;
  if (verifier.shared_graders !== undefined && typeof verifier.shared_graders !== "boolean") {
    throw new Error("task.toml: verifier.shared_graders must be a boolean");
  }
  if ((declared ?? (own ? "separate" : "shared")) === "shared") {
    return sharedGraders
      ? { mode: "shared", collect, sharedGraders: true }
      : { mode: "shared", collect };
  }

  const base = own ?? environment;
  const dockerImage = str(base, "docker_image");
  const dockerfileDir = join(dir, "tests");
  if (dockerImage === undefined) await access(join(dockerfileDir, "Dockerfile"));
  const verifierEnvironment: {
    -readonly [K in keyof VerifierEnvironment]: VerifierEnvironment[K];
  } = {
    dockerfileDir,
    cpus: num(base, "cpus"),
    memoryMb: num(base, "memory_mb") ?? memoryMb(str(base, "memory")),
    // The [verifier] phase policy, when set, overrides its environment's baseline.
    network: networkAllowed(
      str(verifier, "network_mode") ?? str(base, "network_mode"),
      base.allow_internet !== false,
    ),
  };
  if (dockerImage) verifierEnvironment.dockerImage = dockerImage;
  const separateVerifier: {
    -readonly [K in keyof Task["verifier"]]: Task["verifier"][K];
  } = {
    mode: "separate",
    environment: verifierEnvironment,
    collect,
  };
  if (sharedGraders) separateVerifier.sharedGraders = true;
  return separateVerifier;
}

function networkAllowed(mode: string | undefined, allowInternet: boolean): boolean {
  if (mode === "allowlist")
    throw new Error('task.toml: network_mode = "allowlist" is not supported for the verifier');
  return allowInternet && mode !== "no-network" && mode !== "none";
}

/** Table artifacts name their host destination; Harbor's string form mirrors the source path. */
function artifacts(value: unknown): TaskArtifact[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("task.toml: artifacts must be an array");
  return value.map((artifact) => {
    if (typeof artifact === "string") {
      if (!artifact.startsWith("/") || artifact.split("/").includes("..")) {
        throw new Error(`task.toml: artifact "${artifact}" must be an absolute path without ".."`);
      }
      return { source: artifact, destination: artifact.slice(1) };
    }
    if (typeof artifact !== "object" || artifact === null || Array.isArray(artifact)) {
      throw new Error("task.toml: artifacts entries must be paths or tables");
    }
    const entry = artifact as TomlTable;
    const result: { source: string; destination: string; service?: string } = {
      source: requiredString(entry, "source", "artifacts"),
      destination: requiredString(entry, "destination", "artifacts"),
    };
    const service = str(entry, "service");
    if (service) result.service = service;
    return result;
  });
}

function shortName(name: string): string {
  return name.includes("/") ? name.slice(name.lastIndexOf("/") + 1) : name;
}

function table(root: TomlTable, key: string): TomlTable {
  const value = root[key];
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as TomlTable)
    : {};
}

function tableArray(value: unknown): TomlTable[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is TomlTable =>
      typeof entry === "object" && entry !== null && !Array.isArray(entry),
  );
}

function str(table: TomlTable, key: string): string | undefined {
  const value = table[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function requiredString(table: TomlTable, key: string, location: string): string {
  const value = str(table, key);
  if (value === undefined)
    throw new Error(`task.toml: ${location}.${key} must be a non-empty string`);
  return value;
}

function requiredValueString(value: unknown, location: string): string {
  if (typeof value !== "string") throw new Error(`task.toml: ${location} must be a string`);
  return value;
}

function stringArray(value: unknown, location: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new Error(`task.toml: ${location} must be an array of strings`);
  }
  return value as string[];
}

function num(table: TomlTable, key: string): number | undefined {
  const value = table[key];
  return typeof value === "number" ? value : undefined;
}

/** Older tasks declare `memory = "2G"` instead of `memory_mb`. */
function memoryMb(value: string | undefined): number | undefined {
  const match = value?.match(/^(\d+(?:\.\d+)?)\s*([GgMm])/u);
  if (!match) return undefined;
  const amount = Number(match[1]);
  return Math.round(match[2]!.toLowerCase() === "g" ? amount * 1024 : amount);
}

function seconds(table: TomlTable, key: string, fallbackMs = DEFAULT_TIMEOUT_MS): number {
  const value = num(table, key);
  return value === undefined ? fallbackMs : Math.round(value * 1000);
}

function expandHostEnv(value: string): string {
  return value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/gu,
    (_, key: string, fallback?: string) => {
      const resolved = process.env[key];
      return resolved === undefined || resolved === "" ? (fallback ?? "") : resolved;
    },
  );
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
