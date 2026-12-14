import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type {
  CompactionOptions,
  Harness,
  HarnessBundle,
  HarnessPrepareContext,
  HarnessRunContext,
  HarnessSettings,
  ReasoningLevel,
} from "../../core/harness.ts";
import { buildBundle, hashFile, hashInputs, listFiles } from "../bundle.ts";
import { ensureNodeRuntime } from "../node-runtime.ts";
import { agentTimeoutVariable, runnerFiles } from "./runner-files.ts";
import { RUNNER_PROTOCOL } from "./runner-protocol.ts";
import { copySource, hashTree } from "./snapshot.ts";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
export { runnerFiles };
const NODE_VERSION = "24.19.0";
const EVE_BUNDLE_RECIPE_VERSION = "13";

export type EveSource =
  | { readonly kind: "installed" }
  | { readonly kind: "prebuilt" }
  | { readonly kind: "release"; readonly version: string }
  | { readonly kind: "tarball"; readonly path: string }
  | { readonly kind: "checkout"; readonly dir: string };

export interface EveHarnessOptions {
  readonly agentDir: string;
  readonly eve: EveSource;
  readonly reasoning?: ReasoningLevel;
  readonly compaction?: CompactionOptions;
}

/**
 * Builds any eve app — using its workspace-installed eve, a checkout, tarball, published
 * release, or prebuilt `.output` — and packages the Nitro server and runner with
 * architecture-specific Linux Node binaries. Cached by content hash.
 */
export function createEveHarness(options: EveHarnessOptions): Harness {
  if (!isAbsolute(options.agentDir)) {
    throw new Error(`eve agent directory must be an absolute path: ${options.agentDir}`);
  }
  return {
    name: "eve",
    contender: basename(options.agentDir),
    prepare: (ctx) => prepare(options, ctx),
    stage: ({ taskDir }) => {
      const turns = join(taskDir, "turns.json");
      return existsSync(turns) ? [turns] : [];
    },
    command: (ctx) => `exec '${ctx.installDir}/arch/node' '${ctx.installDir}/app/runner.mjs'`,
    env: (ctx: HarnessRunContext) => {
      const env: Record<string, string> = {
        EVE_PROJECT_DIR: `${ctx.installDir}/app`,
        EVE_INSTRUCTION_PATH: ctx.instructionPath,
        EVE_AGENT_LOGS_DIR: ctx.logsDir,
        EVE_BENCH_MODEL: ctx.model,
        EVE_BENCH_TASK_WORKDIR: ctx.taskWorkdir,
        EVE_BENCH_MCP_SERVERS: JSON.stringify(ctx.mcpServers),
        EVE_BENCH_O11Y_PATH: join(ctx.logsDir, "observability.ndjson"),
        ...agentTimeoutVariable(ctx),
      };
      if (options.reasoning) env.EVE_BENCH_REASONING = options.reasoning;
      Object.assign(env, compactionEnv(options.compaction));
      return env;
    },
  };
}

/** Declared settings of an eve bundle; baselines compare only when these agree. */
export function eveSettings(
  eve: string,
  reasoning?: ReasoningLevel,
  compaction?: CompactionOptions,
): HarnessSettings {
  const settings: Record<string, string | number | boolean | null> = {
    eve,
    nodeVersion: NODE_VERSION,
    runnerProtocol: RUNNER_PROTOCOL,
  };
  if (reasoning) settings.reasoning = reasoning;
  if (compaction) {
    settings.compaction = compaction.strategy;
    if (compaction.contextWindowTokens !== undefined)
      settings.contextWindowTokens = compaction.contextWindowTokens;
    if (compaction.threshold !== undefined) settings.compactionThreshold = compaction.threshold;
  }
  return settings;
}

function compactionKey(compaction: CompactionOptions | undefined): string {
  if (!compaction) return "";
  return JSON.stringify([
    compaction.strategy,
    compaction.contextWindowTokens ?? null,
    compaction.threshold ?? null,
  ]);
}

function compactionEnv(compaction: CompactionOptions | undefined): Record<string, string> {
  if (!compaction) return {};
  const env: Record<string, string> = { EVE_BENCH_COMPACTION_STRATEGY: compaction.strategy };
  if (compaction.contextWindowTokens !== undefined)
    env.EVE_BENCH_CONTEXT_WINDOW_TOKENS = String(compaction.contextWindowTokens);
  if (compaction.threshold !== undefined)
    env.EVE_BENCH_COMPACTION_THRESHOLD = String(compaction.threshold);
  return env;
}

const EVE_CONNECTION_NAME = /^[a-z][a-z0-9-]{0,63}$/u;

function assertEveConnectionNames(mcpServers: HarnessPrepareContext["mcpServers"]): void {
  for (const { name } of mcpServers) {
    if (!EVE_CONNECTION_NAME.test(name)) {
      throw new Error(
        `eve connection names are lowercase letters, digits and dashes, starting with a letter (max 64): rename MCP server "${name}" in task.toml`,
      );
    }
  }
}

async function prepare(
  options: EveHarnessOptions,
  ctx: HarnessPrepareContext,
): Promise<HarnessBundle> {
  assertEveConnectionNames(ctx.mcpServers);
  if (options.eve.kind === "prebuilt") {
    return preparePrebuilt(options.agentDir, options.reasoning, options.compaction, ctx);
  }
  if (options.eve.kind === "installed") {
    return prepareInstalled(options.agentDir, options.reasoning, options.compaction, ctx);
  }
  await validateAgent(options.agentDir);
  const resolvedEve = await resolveEve(options.eve);
  const key = (
    await hashInputs(
      resolvedEve.identity,
      ctx.model,
      options.reasoning ?? "",
      compactionKey(options.compaction),
      NODE_VERSION,
      EVE_BUNDLE_RECIPE_VERSION,
      { dir: options.agentDir },
      ...runnerFiles.map((file) => ({ file: join(here, file) })),
    )
  ).slice(0, 16);
  const provenance = { key, model: ctx.model, eve: resolvedEve.provenance };
  const arch = await ensureNodeRuntime(ctx.cacheDir, NODE_VERSION);
  const bundleDir = await buildBundle(ctx.cacheDir, key, async (building) => {
    const app = join(building, "app");
    await cp(options.agentDir, app, { recursive: true });
    const packageJson = await readPackageJson(app);
    const dependencies = objectValues(packageJson.dependencies);
    packageJson.dependencies = { ...dependencies, eve: resolvedEve.dependency };
    await writeFile(join(app, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`);
    await writeFile(join(app, ".npmrc"), "registry=https://registry.npmjs.org/\n");
    if (resolvedEve.artifact) {
      await cp(await resolvedEve.artifact(ctx.cacheDir), join(app, "eve.tgz"));
    }
    const npm = (...args: string[]) =>
      execFileAsync("npm", [...args, "--ignore-scripts", "--userconfig", join(app, ".npmrc")], {
        cwd: app,
        maxBuffer: 64 * 1024 * 1024,
      });
    await npm("install", "--package-lock-only");
    await npm("ci");
    if (!(await exists(join(app, "tsconfig.json")))) {
      await writeFile(join(app, "tsconfig.json"), APP_TSCONFIG);
    }
    await execFileAsync(
      process.execPath,
      [join(app, "node_modules", "eve", "bin", "eve.js"), "build"],
      {
        cwd: app,
        env: isolatedBuildEnv(app, options.reasoning, options.compaction, ctx),
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    await rm(join(app, "agent"), { recursive: true, force: true });
    await rm(join(app, "agent.ts"), { force: true });
    await rm(join(app, "instructions.md"), { force: true });
    await rm(join(app, "instructions.ts"), { force: true });
    await rm(join(app, "instructions"), { recursive: true, force: true });
    await rm(join(app, "package-lock.json"), { force: true });
    await rm(join(app, ".npmrc"), { force: true });
    await rm(join(app, "eve.tgz"), { force: true });
    await rm(join(app, "tsconfig.json"), { force: true });
    await rm(join(app, ".eve"), { recursive: true, force: true });
    await rm(join(app, "node_modules"), { recursive: true, force: true });
    await Promise.all(runnerFiles.map((file) => cp(join(here, file), join(app, file))));
    await writeFile(join(building, "provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
  });
  return {
    dir: bundleDir,
    arch,
    provenance,
    settings: eveSettings(resolvedEve.identity, options.reasoning, options.compaction),
  };
}

/**
 * Validates that an installed eve app has a resolved, built `node_modules/eve` and CLI binary.
 */
export async function assertInstalledEve(agentDir: string): Promise<{
  readonly eveBin: string;
  readonly eveDir: string;
  readonly eveVersion: string;
}> {
  await validateAgent(agentDir);
  const entry = join(agentDir, "node_modules", "eve");
  let eveDir: string;
  let manifest: { version?: string; exports?: Record<string, unknown> };
  try {
    eveDir = await realpath(entry);
    manifest = JSON.parse(await readFile(join(eveDir, "package.json"), "utf8")) as typeof manifest;
  } catch {
    throw new Error(
      `eve app requires resolved node_modules/eve after workspace install: ${await describeUnresolved(entry)}`,
    );
  }
  await stat(join(eveDir, "dist")).catch(() => {
    throw new Error(
      `eve app requires built node_modules/eve/dist after workspace install: ${join(eveDir, "dist")}`,
    );
  });
  const eveBin = join(agentDir, "node_modules", ".bin", "eve");
  await stat(eveBin).catch(() => {
    throw new Error(`eve app requires installed node_modules/.bin/eve: ${eveBin}`);
  });
  return { eveBin, eveDir, eveVersion: manifest.version ?? "unknown" };
}

/**
 * Builds an eve app against its already-installed workspace `node_modules/eve` inside an adjacent
 * disposable directory so ESM resolution walks up to the workspace dependencies without mutating
 * the source checkout.
 */
async function prepareInstalled(
  agentDir: string,
  reasoning: ReasoningLevel | undefined,
  compaction: CompactionOptions | undefined,
  ctx: HarnessPrepareContext,
): Promise<HarnessBundle> {
  const agent = await realpath(agentDir);
  const { eveBin, eveDir, eveVersion } = await assertInstalledEve(agent);
  const sourceSha256 = await hashTree(agent);
  const eveDistSha256 = await hashTree(join(eveDir, "dist"));
  const adapter = createHash("sha256");
  for (const file of ["index.ts", "snapshot.ts", ...runnerFiles]) {
    adapter.update(await readFile(join(here, file)));
  }
  const identity = {
    recipe: EVE_BUNDLE_RECIPE_VERSION,
    eve: { kind: "installed", version: eveVersion, distSha256: eveDistSha256 },
    sourceSha256,
    model: ctx.model,
    reasoning: reasoning ?? "authored",
    compaction,
    nodeVersion: NODE_VERSION,
    adapterSha256: adapter.digest("hex"),
  };
  const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 32);
  const cache = resolve(ctx.cacheDir);
  const destination = join(cache, "eve", key);
  const arch = await ensureNodeRuntime(cache, NODE_VERSION);
  const provenance = { key, ...identity };
  const bundle: HarnessBundle = {
    dir: destination,
    arch,
    provenance,
    settings: eveSettings(`installed@${eveVersion}`, reasoning, compaction),
  };
  if (await exists(join(destination, "provenance.json"))) return bundle;

  const scratch = await mkdtemp(join(dirname(agent), ".eve-bench-"));
  try {
    await copySource(agent, scratch);
    await symlink(join(agent, "node_modules"), join(scratch, "node_modules"));
    if (!(await exists(join(scratch, "tsconfig.json")))) {
      await writeFile(join(scratch, "tsconfig.json"), APP_TSCONFIG);
    }
    const buildEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      CI: "true",
      EVE_BENCH_MODEL: ctx.model,
    };
    if (reasoning) buildEnv.EVE_BENCH_REASONING = reasoning;
    Object.assign(buildEnv, compactionEnv(compaction));
    await execFileAsync(eveBin, ["build"], {
      cwd: scratch,
      env: buildEnv,
      maxBuffer: 64 * 1024 * 1024,
    });
    await mkdir(join(cache, "eve"), { recursive: true });
    const publishing = await mkdtemp(join(cache, "eve", ".publish-"));
    try {
      await mkdir(join(publishing, "app"));
      await cp(join(scratch, ".output"), join(publishing, "app", ".output"), {
        recursive: true,
        dereference: true,
      });
      await Promise.all(
        runnerFiles.map((file) => cp(join(here, file), join(publishing, "app", file))),
      );
      await writeFile(
        join(publishing, "provenance.json"),
        `${JSON.stringify(provenance, null, 2)}\n`,
      );
      try {
        await rename(publishing, destination);
      } catch (error) {
        if (!(await exists(join(destination, "provenance.json")))) throw error;
      }
    } finally {
      await rm(publishing, { recursive: true, force: true });
    }
    return bundle;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

interface ResolvedEve {
  readonly dependency: string;
  readonly identity: string;
  readonly provenance: Record<string, unknown>;
  readonly artifact?: (cacheDir: string) => Promise<string>;
}

async function resolveEve(
  source: Exclude<EveSource, { kind: "prebuilt" } | { kind: "installed" }>,
): Promise<ResolvedEve> {
  if (source.kind === "release") {
    return {
      dependency: source.version,
      identity: `release:${source.version}`,
      provenance: { kind: "release", version: source.version },
    };
  }
  if (source.kind === "tarball") {
    const path = resolve(source.path);
    const sha256 = await fileSha256(path);
    return {
      dependency: "file:eve.tgz",
      identity: `tarball:${sha256}`,
      provenance: { kind: "tarball", path, sha256 },
      artifact: async () => path,
    };
  }

  const repoRoot = resolve(source.dir);
  const evePackage = join(repoRoot, "packages/eve");
  const dist = join(evePackage, "dist");
  if (!(await isDirectory(dist))) {
    throw new Error(
      `eve checkout dist is missing at ${dist}. Run \`pnpm build\` or \`pnpm --filter eve build\` in ${repoRoot} first.`,
    );
  }
  const hash = createHash("sha256");
  hash.update("package.json\0").update(await readFile(join(evePackage, "package.json")));
  for (const file of await listFiles(dist)) {
    hash.update("\0").update(file).update("\0");
    await hashFile(hash, join(dist, file));
  }
  const distSha256 = hash.digest("hex");
  const [gitSha, status] = await Promise.all([
    execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoRoot }),
    execFileAsync("git", ["status", "--porcelain", "packages/eve"], { cwd: repoRoot }),
  ]);
  return {
    dependency: "file:eve.tgz",
    identity: `checkout:${distSha256}`,
    provenance: {
      kind: "checkout",
      dir: repoRoot,
      gitSha: gitSha.stdout.trim(),
      dirty: status.stdout.trim().length > 0,
      distSha256,
    },
    artifact: (cacheDir) => packCheckout(repoRoot, cacheDir),
  };
}

async function packCheckout(repoRoot: string, cacheDir: string): Promise<string> {
  const artifacts = join(cacheDir, "artifacts");
  await mkdir(artifacts, { recursive: true });
  const { stdout } = await execFileAsync(
    "pnpm",
    ["--filter", "eve", "pack", "--pack-destination", artifacts, "--json"],
    { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 },
  );
  const jsonStart = stdout.indexOf("{");
  if (jsonStart < 0) throw new Error(`pnpm pack did not report an artifact: ${stdout.trim()}`);
  const packed = JSON.parse(stdout.slice(jsonStart)) as { filename: string };
  return resolve(artifacts, packed.filename);
}

function isolatedBuildEnv(
  home: string,
  reasoning: ReasoningLevel | undefined,
  compaction: CompactionOptions | undefined,
  ctx: HarnessPrepareContext,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR,
    CI: "true",
    EVE_BENCH_MODEL: ctx.model,
    NPM_CONFIG_USERCONFIG: "/dev/null",
    npm_config_cache: join(ctx.cacheDir, "npm"),
  };
  if (reasoning) env.EVE_BENCH_REASONING = reasoning;
  Object.assign(env, compactionEnv(compaction));
  return env;
}

async function validateAgent(path: string): Promise<void> {
  await readPackageJson(path);
  const nestedAgent = await exists(join(path, "agent"));
  const flatAgent =
    (await exists(join(path, "agent.ts"))) &&
    ((await exists(join(path, "instructions.md"))) ||
      (await exists(join(path, "instructions.ts"))) ||
      (await exists(join(path, "instructions"))));
  if (!nestedAgent && !flatAgent) {
    throw new Error(`eve agent must contain agent/ or flat agent.ts plus instructions: ${path}`);
  }
}

async function readPackageJson(path: string): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(path, "package.json"), "utf8"));
  } catch (error) {
    throw new Error(`eve agent must contain a valid package.json: ${path}`, { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`eve agent package.json must be an object: ${path}`);
  }
  return parsed as Record<string, unknown>;
}

function objectValues(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function fileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  await hashFile(hash, path);
  return hash.digest("hex");
}

async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then(
    (entry) => entry.isDirectory(),
    () => false,
  );
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function describeUnresolved(entry: string): Promise<string> {
  const info = await lstat(entry).catch(() => undefined);
  if (!info) {
    return (await exists(dirname(entry)))
      ? `${entry} does not exist`
      : `${dirname(entry)} does not exist`;
  }
  if (!info.isSymbolicLink()) return `${entry} has no package.json`;
  const target = await readlink(entry).catch(() => "?");
  const resolved = resolve(dirname(entry), target);
  return (await exists(resolved))
    ? `${entry} links to ${resolved}, which has no package.json`
    : `${entry} links to missing ${resolved}`;
}

const APP_TSCONFIG = `${JSON.stringify(
  {
    compilerOptions: {
      target: "ES2024",
      lib: ["ES2024"],
      module: "NodeNext",
      moduleResolution: "NodeNext",
      moduleDetection: "force",
      verbatimModuleSyntax: true,
      noEmit: true,
      strict: true,
      isolatedModules: true,
      skipLibCheck: true,
      types: ["node"],
    },
    include: ["agent/**/*.ts", "agent.ts", "instructions.ts"],
  },
  null,
  2,
)}\n`;

async function preparePrebuilt(
  agentDir: string,
  reasoning: ReasoningLevel | undefined,
  compaction: CompactionOptions | undefined,
  ctx: HarnessPrepareContext,
): Promise<HarnessBundle> {
  const output = join(agentDir, ".output");
  await readFile(join(output, "server/index.mjs"));
  const outputSha256 = await hashPrebuiltOutput(output);
  const key = (
    await hashInputs(
      "eve-prebuilt",
      outputSha256,
      ctx.model,
      reasoning ?? "",
      compactionKey(compaction),
      NODE_VERSION,
      ...runnerFiles.map((file) => ({ file: join(here, file) })),
    )
  ).slice(0, 16);
  const provenance = { key, model: ctx.model, eve: { kind: "prebuilt", outputSha256 } };
  const arch = await ensureNodeRuntime(ctx.cacheDir, NODE_VERSION);
  const dir = await buildBundle(ctx.cacheDir, key, async (building) => {
    await mkdir(join(building, "app"), { recursive: true });
    await cp(output, join(building, "app/.output"), { recursive: true, verbatimSymlinks: true });
    for (const file of runnerFiles) await cp(join(here, file), join(building, "app", file));
    await writeFile(join(building, "provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
  });
  return { dir, arch, provenance, settings: eveSettings("prebuilt", reasoning, compaction) };
}

export async function hashPrebuiltOutput(output: string): Promise<string> {
  const root = await realpath(output);
  const hash = createHash("sha256");
  for (const file of await listFiles(root)) {
    const path = join(root, file);
    hash.update(file).update("\0");
    if ((await lstat(path)).isSymbolicLink()) {
      const target = await readlink(path);
      const destination = relative(root, await realpath(path));
      if (isAbsolute(target) || destination === ".." || destination.startsWith("../")) {
        throw new Error(`Prebuilt output link must be relative and stay inside .output: ${file}`);
      }
      hash.update("symlink\0").update(target);
    } else await hashFile(hash, path);
    hash.update("\0");
  }
  return hash.digest("hex");
}
