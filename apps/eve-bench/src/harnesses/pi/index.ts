import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { Harness, HarnessBundle, HarnessPrepareContext } from "../../core/harness.ts";
import {
  ARCHES,
  buildBundle,
  ensureNodeRuntime,
  execFileAsync,
  exists,
  NODE_VERSION,
  nodeArchiveSha256,
  type NodeDownloadLimits,
} from "../bundle.ts";
import { agentBudgetEnv } from "../runtime.ts";
import {
  cliProtocol,
  GATEWAY_BASE_URL,
  packageName,
  shellQuote,
  validateModel,
  validateOptions,
  type CliOptions,
} from "./plan.ts";

const here = dirname(fileURLToPath(import.meta.url));
const NODE_DOWNLOAD_LIMITS: NodeDownloadLimits = {
  shasums: { timeoutMs: 120_000, maxBytes: 1024 * 1024 },
  archive: { timeoutMs: 120_000, maxBytes: 128 * 1024 * 1024 },
};
/** The modules runner.ts loads, laid out as in src/harnesses so its relative imports resolve unchanged in the bundle. */
export const RUNTIME_SOURCES = ["pi/runner.ts", "pi/plan.ts", "pi/output.ts", "runtime.ts"];

/**
 * Runs a pinned pi CLI through `pi/runner.ts`. The pinned version lives in provenance.version
 * like every other harness, and results key by the harness name.
 */
export function createCliHarness(
  name: "pi",
  options: { version: string; baseUrl?: string; reasoning: string },
): Harness {
  validateOptions(options);
  const pinned = { ...options };
  return {
    name,
    prepare: async (ctx) => {
      validateModel(ctx.model);
      const bundle = await preparePiBundle(pinned, ctx);
      const settings = {
        version: pinned.version,
        reasoning: pinned.reasoning,
        baseUrl: pinned.baseUrl ?? GATEWAY_BASE_URL,
        protocol: cliProtocol(ctx.model),
        nodeVersion: String(bundle.provenance?.nodeVersion ?? ""),
        usageSemantics: 2,
      };
      return {
        ...bundle,
        provenance: { ...bundle.provenance, model: ctx.model, ...settings },
        settings,
      };
    },
    command: (ctx) =>
      `exec ${shellQuote(`${ctx.installDir}/arch/node`)} ${shellQuote(`${ctx.installDir}/pi/runner.ts`)}`,
    env: (ctx) => {
      validateModel(ctx.model);
      return {
        EVE_BENCH_CLI_NAME: name,
        EVE_BENCH_CLI_OPTIONS: JSON.stringify(pinned),
        EVE_BENCH_CLI_CONTEXT: JSON.stringify(ctx),
        ...agentBudgetEnv(ctx),
      };
    },
  };
}

/**
 * Installs pi on the host, serially and without credentials or lifecycle scripts, for both
 * Linux/glibc architectures, because the Harness contract selects the architecture only after
 * upload. The platform trees stay out of the common upload, which would otherwise double every
 * transfer.
 */
async function preparePiBundle(
  options: CliOptions,
  ctx: HarnessPrepareContext,
): Promise<HarnessBundle> {
  const cache = resolve(ctx.cacheDir, "cli");
  await mkdir(cache, { recursive: true });
  const scratch = await mkdtemp(join(cache, ".prepare-"));
  const cleanEnv = { PATH: process.env.PATH, HOME: join(scratch, "home"), CI: "true" };
  await mkdir(cleanEnv.HOME, { recursive: true });
  try {
    const pnpmVersion = await execFileAsync("pnpm", ["--version"], { env: cleanEnv, cwd: scratch })
      .then(({ stdout }) => stdout.trim())
      .catch(() => {
        throw new Error(
          "CLI bundles require pnpm 11+ on the host; pnpm could not run. No container installation was attempted.",
        );
      });
    if (!/^(?:1[1-9]|[2-9]\d)\./.test(pnpmVersion)) {
      throw new Error(
        "CLI bundles require pnpm 11+ for explicit Linux CPU/libc installs. No container installation was attempted.",
      );
    }
    const sources = ["index.ts", ...RUNTIME_SOURCES.map((source) => join("..", source))];
    const sourceSha256 = sha256(
      Buffer.concat(await Promise.all(sources.map((file) => readFile(join(here, file))))),
    );
    const pkg = packageName(options.version);
    const key = sha256(
      JSON.stringify({ pkg, version: options.version, pnpmVersion, NODE_VERSION, sourceSha256 }),
    );
    const dir = await buildBundle(ctx.cacheDir, `pi-${key}`, async (building) => {
      const started = Date.now();
      const common = join(building, "common");
      for (const source of RUNTIME_SOURCES)
        await cp(join(here, "..", source), join(common, source));
      const node = await ensureNodeRuntime(ctx.cacheDir, NODE_VERSION, NODE_DOWNLOAD_LIMITS);
      const lockSha256: Record<string, string> = {};
      for (const arch of ARCHES) {
        const app = join(building, arch, "app");
        await installPi(app, pkg, options.version, arch, join(cache, "store"), cleanEnv);
        lockSha256[arch] = sha256(await readFile(join(app, "pnpm-lock.yaml")));
        await cp(join(node[arch], "node"), join(building, arch, "node"));
      }
      const provenance = {
        key,
        name: "pi",
        version: options.version,
        package: pkg,
        sourceSha256,
        installLocation: "host",
        containerInstallMs: 0,
        hostPrepareMs: Date.now() - started,
        pnpmVersion,
        nodeVersion: NODE_VERSION,
        platforms: ["linux-x64-glibc", "linux-arm64-glibc"],
        lifecycleScripts: false,
        lockSha256,
        nodeSha256: await nodeArchiveSha256(
          ctx.cacheDir,
          NODE_VERSION,
          NODE_DOWNLOAD_LIMITS.shasums,
        ),
        adapterSources: {
          harbor:
            "https://github.com/harbor-framework/harbor/tree/2fe1615503fed39ad82b7ce09b22497996b30f1f/src/harbor/agents/installed",
          codexEnvAuth:
            "https://github.com/openai/codex/blob/1aaa453ce2868e14c10089c226ebec265657cb27/codex-rs/model-provider-info/src/lib.rs",
          opencodeProviders:
            "https://github.com/anomalyco/opencode/blob/ac1758c0e6b8e7368be133e87e8e27a5f60dec04/packages/opencode/src/provider/provider.ts",
        },
        limitations: [
          "Native CLI/platform compatibility is not inferred from mock tests.",
          "Host pnpm 11+ and Linux glibc containers are required; no musl/system-package bootstrap.",
          "CLI-owned startup work is included in invocation wall time, not independently measured.",
          "Custom model context/output limits use CLI defaults; reasoning settings are not normalized between agents.",
          "Codex requires a Responses-compatible endpoint/model; no chat-completions fallback.",
          "Native state stays ephemeral; only redacted stdout/stderr is exported. Usage is not normalized.",
        ],
      };
      const json = `${JSON.stringify(provenance, null, 2)}\n`;
      await writeFile(join(building, "provenance.json"), json);
      await writeFile(join(common, "provenance.json"), json);
    });
    return {
      dir: join(dir, "common"),
      arch: { x64: join(dir, "x64"), arm64: join(dir, "arm64") },
      provenance: JSON.parse(await readFile(join(dir, "provenance.json"), "utf8")) as Record<
        string,
        unknown
      >,
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function installPi(
  app: string,
  pkg: string,
  version: string,
  arch: string,
  store: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  await mkdir(app, { recursive: true });
  await writeFile(
    join(app, "package.json"),
    JSON.stringify({
      name: "eve-bench-cli-bundle",
      private: true,
      type: "module",
      dependencies: { [pkg]: version },
    }),
  );
  await writeFile(join(app, ".npmrc"), "registry=https://registry.npmjs.org/\n");
  await execFileAsync(
    "pnpm",
    [
      "install",
      "--ignore-workspace",
      "--ignore-scripts",
      "--ignore-pnpmfile",
      "--no-frozen-lockfile",
      "--prod",
      "--os=linux",
      `--cpu=${arch}`,
      "--libc=glibc",
      "--package-import-method=copy",
      "--network-concurrency=2",
      "--child-concurrency=1",
      "--store-dir",
      store,
      "--reporter=silent",
    ],
    { cwd: app, env, maxBuffer: 1024 * 1024 },
  ).catch(() => {
    throw new Error(
      `Host pnpm install failed for ${pkg}@${version} (linux/${arch}, scripts disabled). No CLI setup was moved into the task timeout.`,
    );
  });
  const packageRoot = join(app, "node_modules", pkg);
  const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as {
    version: string;
    bin?: string | Record<string, string>;
  };
  if (manifest.version !== version)
    throw new Error("Installed CLI version does not match the explicit pin");
  const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.pi;
  if (!bin || isAbsolute(bin))
    throw new Error("Pinned CLI package has no supported relative executable entry");
  const entry = resolve(packageRoot, bin);
  if (!(await exists(entry)))
    throw new Error("Pinned CLI package executable is missing for the requested Linux platform");
  if (relative(packageRoot, entry).startsWith(".."))
    throw new Error("Pinned CLI package executable escapes its package");
  const archDir = dirname(app);
  await writeFile(join(archDir, "entry.json"), JSON.stringify({ entry: relative(archDir, entry) }));
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
