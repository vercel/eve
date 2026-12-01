import { createHash } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  Harness,
  HarnessBundle,
  HarnessPrepareContext,
  HarnessSettings,
  ReasoningLevel,
} from "../../core/harness.ts";
import {
  buildBundle,
  ensureNodeRuntime,
  execFileAsync,
  exists,
  fileSha256,
  hashFile,
  hashInputs,
  listFiles,
  NODE_VERSION,
} from "../bundle.ts";
import { compact } from "../../core/object.ts";
import { record } from "../runtime.ts";
import { copySource, hashTree } from "./snapshot.ts";

const here = dirname(fileURLToPath(import.meta.url));
const EVE_BUNDLE_RECIPE_VERSION = "13";
/** Every module runner.mjs loads, relative to this directory. Bundles copy and hash exactly these. */
export const runnerFiles = ["runner.mjs", "v27-wire.mjs"] as const;
/**
 * Version of the turn-boundary and scoring rules in runner.mjs, recorded as the `runnerProtocol`
 * harness setting of every eve result. Baselines only compare when their settings agree, so bump
 * this whenever those rules change what counts as an answered turn or how a trial is scored.
 *
 * 6: v27-only live streams, committed-line cursors, native model/usage/reply/turn evidence.
 * 7: stock HostSandbox, production HTTP Basic auth, session.end() teardown, and
 *    delegated-late usage accounting.
 */
export const RUNNER_PROTOCOL = 7;
const BUILD_INPUTS = [
  "agent",
  "agent.ts",
  "instructions.md",
  "instructions.ts",
  "instructions",
  "package-lock.json",
  ".npmrc",
  "eve.tgz",
  "tsconfig.json",
  ".eve",
  "node_modules",
];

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
    prepare: (ctx) => {
      if (options.eve.kind === "prebuilt") return preparePrebuilt(options, ctx);
      if (options.eve.kind === "installed") return prepareInstalled(options, ctx);
      return prepareBuilt(options, options.eve, ctx);
    },
    command: (ctx) => `exec '${ctx.installDir}/arch/node' '${ctx.installDir}/app/runner.mjs'`,
    env: (ctx) => {
      const env: Record<string, string> = {
        EVE_PROJECT_DIR: `${ctx.installDir}/app`,
        EVE_INSTRUCTION_PATH: ctx.instructionPath,
        EVE_AGENT_LOGS_DIR: ctx.logsDir,
        EVE_BENCH_MODEL: ctx.model,
        EVE_BENCH_TASK_WORKDIR: ctx.taskWorkdir,
        EVE_BENCH_MCP_SERVERS: JSON.stringify(ctx.mcpServers),
        EVE_BENCH_O11Y_PATH: join(ctx.logsDir, "observability.ndjson"),
      };
      if (ctx.agentTimeoutMs) env.EVE_AGENT_TIMEOUT_MS = String(ctx.agentTimeoutMs);
      if (options.reasoning) env.EVE_BENCH_REASONING = options.reasoning;
      return env;
    },
  };
}

/** Declared settings of an eve bundle; baselines compare only when these agree. */
export function eveSettings(eve: string, reasoning?: ReasoningLevel): HarnessSettings {
  const settings: Record<string, string | number> = {
    eve,
    nodeVersion: NODE_VERSION,
    runnerProtocol: RUNNER_PROTOCOL,
  };
  if (reasoning) settings.reasoning = reasoning;
  return settings;
}

async function eveBundle(
  ctx: HarnessPrepareContext,
  provenance: { readonly key: string } & Record<string, unknown>,
  settings: HarnessSettings,
  fill: (app: string) => Promise<unknown>,
): Promise<HarnessBundle> {
  const arch = await ensureNodeRuntime(ctx.cacheDir);
  const dir = await buildBundle(ctx.cacheDir, provenance.key, async (building) => {
    const app = join(building, "app");
    await mkdir(app, { recursive: true });
    await fill(app);
    for (const file of runnerFiles) await cp(join(here, file), join(app, file));
    await writeFile(join(building, "provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
  });
  return { dir, arch, provenance, settings };
}

function buildEnv(
  ctx: HarnessPrepareContext,
  reasoning: ReasoningLevel | undefined,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return compact({
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR,
    CI: "true",
    EVE_BENCH_MODEL: ctx.model,
    ...env,
    EVE_BENCH_REASONING: reasoning,
  });
}

async function prepareBuilt(
  { agentDir, reasoning }: EveHarnessOptions,
  source: Exclude<EveSource, { kind: "prebuilt" } | { kind: "installed" }>,
  ctx: HarnessPrepareContext,
): Promise<HarnessBundle> {
  await validateAgent(agentDir);
  const eve = await resolveEve(source);
  const key = (
    await hashInputs(
      eve.identity,
      ctx.model,
      reasoning ?? "",
      NODE_VERSION,
      EVE_BUNDLE_RECIPE_VERSION,
      { dir: agentDir },
      ...runnerFiles.map((file) => ({ file: join(here, file) })),
    )
  ).slice(0, 16);
  const provenance = { key, model: ctx.model, eve: eve.provenance };
  return eveBundle(ctx, provenance, eveSettings(eve.identity, reasoning), async (app) => {
    await cp(agentDir, app, { recursive: true });
    const packageJson = await readPackageJson(app);
    const dependencies = record(packageJson.dependencies);
    packageJson.dependencies = { ...dependencies, eve: eve.dependency };
    await writeFile(join(app, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`);
    await writeFile(join(app, ".npmrc"), "registry=https://registry.npmjs.org/\n");
    if (eve.artifact) await cp(await eve.artifact(ctx.cacheDir), join(app, "eve.tgz"));
    const npm = (...args: string[]) =>
      execFileAsync("npm", [...args, "--ignore-scripts", "--userconfig", join(app, ".npmrc")], {
        cwd: app,
        maxBuffer: 64 * 1024 * 1024,
      });
    await npm("install", "--package-lock-only");
    await npm("ci");
    if (!(await exists(join(app, "tsconfig.json"))))
      await writeFile(join(app, "tsconfig.json"), APP_TSCONFIG);
    await execFileAsync(process.execPath, [join(app, "node_modules/eve/bin/eve.js"), "build"], {
      cwd: app,
      env: buildEnv(ctx, reasoning, {
        HOME: app,
        NPM_CONFIG_USERCONFIG: "/dev/null",
        npm_config_cache: join(ctx.cacheDir, "npm"),
      }),
      maxBuffer: 64 * 1024 * 1024,
    });
    for (const name of BUILD_INPUTS) await rm(join(app, name), { recursive: true, force: true });
  });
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
  let manifest: { version?: string };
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
  { agentDir, reasoning }: EveHarnessOptions,
  ctx: HarnessPrepareContext,
): Promise<HarnessBundle> {
  const agent = await realpath(agentDir);
  const { eveBin, eveDir, eveVersion } = await assertInstalledEve(agent);
  const adapter = createHash("sha256");
  for (const file of ["index.ts", "snapshot.ts", ...runnerFiles]) {
    adapter.update(await readFile(join(here, file)));
  }
  const identity = {
    recipe: EVE_BUNDLE_RECIPE_VERSION,
    eve: {
      kind: "installed",
      version: eveVersion,
      distSha256: await hashTree(join(eveDir, "dist")),
    },
    sourceSha256: await hashTree(agent),
    model: ctx.model,
    reasoning: reasoning ?? "authored",
    nodeVersion: NODE_VERSION,
    adapterSha256: adapter.digest("hex"),
  };
  const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 32);
  const settings = eveSettings(`installed@${eveVersion}`, reasoning);
  return eveBundle(ctx, { key, ...identity }, settings, async (app) => {
    const scratch = await mkdtemp(join(dirname(agent), ".eve-bench-"));
    try {
      await copySource(agent, scratch);
      await symlink(join(agent, "node_modules"), join(scratch, "node_modules"));
      if (!(await exists(join(scratch, "tsconfig.json"))))
        await writeFile(join(scratch, "tsconfig.json"), APP_TSCONFIG);
      await execFileAsync(eveBin, ["build"], {
        cwd: scratch,
        env: buildEnv(ctx, reasoning, { HOME: process.env.HOME }),
        maxBuffer: 64 * 1024 * 1024,
      });
      await cp(join(scratch, ".output"), join(app, ".output"), {
        recursive: true,
        dereference: true,
      });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
}

async function preparePrebuilt(
  { agentDir, reasoning }: EveHarnessOptions,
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
      NODE_VERSION,
      ...runnerFiles.map((file) => ({ file: join(here, file) })),
    )
  ).slice(0, 16);
  const provenance = { key, model: ctx.model, eve: { kind: "prebuilt", outputSha256 } };
  return eveBundle(ctx, provenance, eveSettings("prebuilt", reasoning), (app) =>
    cp(output, join(app, ".output"), { recursive: true, verbatimSymlinks: true }),
  );
}

async function hashPrebuiltOutput(output: string): Promise<string> {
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
  if (
    !(await stat(dist).then(
      (entry) => entry.isDirectory(),
      () => false,
    ))
  ) {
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
  const object = record(parsed);
  if (!object) throw new Error(`eve agent package.json must be an object: ${path}`);
  return object;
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
