#!/usr/bin/env node
/**
 * Checks every template in apps/templates against its committed lockfile and
 * against the packed eve from this checkout: install, typecheck, `eve build`,
 * the Vercel services in its `vercel.ts`, its own build, and its smoke test.
 *
 *   node scripts/check-template-compatibility.mjs [--shard=<i>/<n>]
 *
 * Each template runs in its own temporary copy with its own `node_modules`,
 * and only one (personal-agent-template's smoke test) binds a port, so several
 * run at once: one per two CPUs, at least three. Every template runs even when
 * one fails, so a single run reports every broken template.
 */
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

import { readJsonSync as readJson, writeJsonSync as writeJson } from "./lib/files.mjs";
import { repoRoot } from "./lib/maintenance.mjs";
import { resolveSandboxImage } from "./resolve-sandbox-image.mjs";

const templatesDirectory = join(repoRoot, "apps", "templates");
const temporaryDirectory = mkdtempSync(join(tmpdir(), "eve-template-compatibility-"));
const MAX_CONCURRENT_TEMPLATES = Math.max(3, Math.floor(availableParallelism() / 2));

// Placeholder values that satisfy build-time validation without granting service access.
const BUILD_ENV_BY_TEMPLATE = {
  "eve-commerce-platform-template": {
    DATABASE_URL: "postgresql://compatibility:compatibility@127.0.0.1:1/compatibility",
    BETTER_AUTH_URL: "http://127.0.0.1:3000",
  },
  "eve-software-factory-template": {
    FACTORY_REPO: "acme/widgets",
    LINEAR_CONNECTOR: "linear/template-ci",
  },
  "kody-eve-template": {
    LINEAR_CONNECTOR: "linear/template-ci",
    REDIS_URL: "redis://127.0.0.1:6379",
    RESEND_FROM_ADDRESS: "kody@example.com",
    DIGEST_REPO: "acme/widgets",
    DIGEST_EMAIL: "team@example.com",
  },
  openinstinct: {
    DATABASE_URL: "postgresql://compatibility:compatibility@127.0.0.1:1/compatibility",
    KERNEL_API_KEY: "compatibility-build-only",
    BETTER_AUTH_URL: "http://localhost:3000",
  },
};

// Longest measured CI wall time first, so `next build`/`nuxt build` templates take the first
// worker slots. Unlisted templates run alphabetically afterwards.
const TEMPLATES_BY_EXPECTED_DURATION = [
  "openinstinct",
  "personal-agent-template",
  "eve-commerce-platform-template",
  "eve-agent-python-template",
  "eve-chat-template",
  "eve-computer-use-template",
  "bell-stack",
  "eve-voice-template",
  "eve-tanstack-start-template",
  "eve-data-agent-template",
  "slack-company-brain-template",
  "eve-discord-agent-template",
  "eve-slack-agent-template",
  "eve-coding-agent-template",
];

// Vercel Framework Preset slugs; Vercel rejects unknown slugs at deploy time.
const VERCEL_WEB_FRAMEWORKS = new Set(["nextjs", "nuxtjs", "sveltekit", "tanstack-start"]);

const COPY_EXCLUDED = new Set([
  "node_modules",
  ".venv",
  ".pytest_cache",
  ".ruff_cache",
  "__pycache__",
  ".next",
  ".nuxt",
  ".output",
  ".eve",
  ".vercel",
]);

const ASGI_ENTRYPOINT_CHECK =
  "import importlib, sys; module, name = sys.argv[1].split(':'); app = getattr(importlib.import_module(module), name); assert callable(app), 'ASGI entrypoint must be callable'";

const parseShard = (argv) => {
  let shard = null;
  for (const arg of argv) {
    if (!arg.startsWith("--shard=")) throw new Error(`Unknown argument: ${arg}`);
    const match = /^--shard=(\d+)\/(\d+)$/.exec(arg);
    if (!match) throw new Error(`Invalid --shard argument: ${arg}. Expected --shard=i/n.`);
    const index = Number(match[1]);
    const total = Number(match[2]);
    if (index < 1 || total < 1 || index > total) {
      throw new Error(`Invalid --shard range: ${arg}. Expected 1 <= i <= n.`);
    }
    shard = { index, total };
  }
  return shard;
};

// A snake draft (0..n-1, n-1..0, ...) balances heavy and light templates and assigns every
// template to exactly one shard.
const selectShard = (allTemplates, shard) => {
  if (!shard) return allTemplates;
  return allTemplates.filter((_, i) => {
    const cycle = Math.floor(i / shard.total);
    const slot = cycle % 2 === 0 ? i % shard.total : shard.total - 1 - (i % shard.total);
    return slot === shard.index - 1;
  });
};

const durationRank = (template) => {
  const index = TEMPLATES_BY_EXPECTED_DURATION.indexOf(template);
  return index === -1 ? TEMPLATES_BY_EXPECTED_DURATION.length : index;
};

// Prefixes each line with its template so concurrent templates stay readable in the CI log.
const pipeLines = (template, input, output) => {
  let pending = "";
  input.setEncoding("utf8");
  input.on("data", (chunk) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop();
    for (const line of lines) output.write(`[${template}] ${line}\n`);
  });
  input.on("end", () => {
    if (pending.length > 0) output.write(`[${template}] ${pending}\n`);
  });
};

const run = (template, command, args, options = {}) =>
  new Promise((resolvePromise, rejectPromise) => {
    process.stdout.write(`[${template}] $ ${command} ${args.join(" ")}\n`);
    const child = spawn(command, args, {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
      ...options,
    });
    pipeLines(template, child.stdout, process.stdout);
    pipeLines(template, child.stderr, process.stderr);
    child.once("error", rejectPromise);
    child.once("close", (code, signal) => {
      if (code === 0) return resolvePromise();
      const outcome = signal === null ? `exited with code ${code}` : `was killed by ${signal}`;
      rejectPromise(new Error(`[${template}] ${command} ${args.join(" ")} ${outcome}`));
    });
  });

const runPnpmInstall = async (template, args, options) => {
  try {
    await run(template, "pnpm", args, options);
  } catch (error) {
    process.stdout.write(`[${template}] pnpm ${args.join(" ")} failed; retrying once in 2s...\n`);
    await sleep(2_000);
    await run(template, "pnpm", args, options).catch(() => {
      throw error;
    });
  }
};

const checkPythonService = async (template, label, serviceRoot, entrypoint) => {
  if (
    !existsSync(join(serviceRoot, "pyproject.toml")) ||
    !existsSync(join(serviceRoot, "uv.lock"))
  ) {
    throw new Error(
      `${label} must declare pyproject.toml and uv.lock for Python service validation.`,
    );
  }
  if (!/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*:[a-zA-Z_]\w*$/.test(entrypoint)) {
    throw new Error(`${label} must use a Python module:attribute ASGI entrypoint.`);
  }
  for (const args of [
    ["sync", "--frozen", "--all-groups"],
    ["run", "--no-sync", "ruff", "check", "."],
    ["run", "--no-sync", "ruff", "format", "--check", "."],
    ["run", "--no-sync", "pytest"],
    ["run", "--no-sync", "python", "-c", ASGI_ENTRYPOINT_CHECK, entrypoint],
  ]) {
    await run(template, "uv", args, { cwd: serviceRoot });
  }
};

/**
 * Builds each authored `vercel.ts` service the way Vercel does: from the service root, where a
 * root-only pnpm install puts no framework binary on PATH. Returns how many services it built.
 */
const checkVercelServices = async (template, destination) => {
  if (!existsSync(join(destination, "vercel.ts"))) return 0;
  const services = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'const { default: config } = await import("./vercel.ts"); console.log(JSON.stringify(config.services ?? {}));',
      ],
      { cwd: destination, encoding: "utf8" },
    ),
  );
  const path = process.env.PATH?.split(delimiter)
    .filter((entry) => !entry.includes("node_modules"))
    .join(delimiter);

  let built = 0;
  for (const [name, service] of Object.entries(services)) {
    if (service.framework === "eve") continue;
    const label = `Template "${template}" vercel.ts service "${name}"`;
    const serviceRoot = join(destination, service.root ?? ".");
    if (service.framework === undefined && typeof service.entrypoint === "string") {
      await checkPythonService(template, label, serviceRoot, service.entrypoint);
      built++;
      continue;
    }
    if (!VERCEL_WEB_FRAMEWORKS.has(service.framework)) {
      throw new Error(
        `${label} uses framework ${JSON.stringify(service.framework)}, which is not a Vercel Framework Preset slug. Use one of: ${[...VERCEL_WEB_FRAMEWORKS].join(", ")}.`,
      );
    }
    if (existsSync(join(serviceRoot, "package.json")) && !service.buildCommand) continue;
    if (!service.buildCommand) {
      throw new Error(
        `${label} has no package.json in ${service.root}, so Vercel cannot find the framework binary. Set buildCommand to run it from the root node_modules.`,
      );
    }
    process.stdout.write(`[${template}] $ (cd ${service.root} && ${service.buildCommand})\n`);
    await run(template, "sh", ["-c", service.buildCommand], {
      cwd: serviceRoot,
      env: { ...process.env, PATH: path },
    });
    built++;
  }
  return built;
};

const checkTemplate = async (template, tarball, tarballName) => {
  const destination = join(temporaryDirectory, template);
  cpSync(join(templatesDirectory, template), destination, {
    filter: (path) => !COPY_EXCLUDED.has(basename(path)),
    recursive: true,
  });

  const manifestPath = join(destination, "package.json");
  const manifest = readJson(manifestPath);
  if (!manifest.dependencies?.eve) {
    throw new Error(`Template "${template}" does not declare eve in dependencies`);
  }

  const pnpm = (args, options) => run(template, "pnpm", args, { cwd: destination, ...options });
  const installAndTypecheck = async (description, lockfileFlag) => {
    process.stdout.write(`\n[${template}] Checking ${template} ${description}\n`);
    await runPnpmInstall(template, ["install", lockfileFlag], { cwd: destination });
    await pnpm(["typecheck"]);
  };
  // Deploy with Vercel installs the committed lockfile, so the template must also typecheck with
  // the published eve that lockfile pins.
  await installAndTypecheck("with its committed lockfile", "--frozen-lockfile");
  manifest.dependencies.eve = `file:${tarball}`;
  writeJson(manifestPath, manifest);
  await installAndTypecheck(`against ${tarballName}`, "--no-frozen-lockfile");
  // A Vercel Sandbox snapshot needs Vercel credentials this check lacks, so those templates
  // skip the prewarm.
  const agentDirectory = join(destination, "agent");
  const vercelSandbox = readdirSync(agentDirectory, { recursive: true }).some(
    (path) =>
      basename(path) === "sandbox.ts" &&
      readFileSync(join(agentDirectory, path), "utf8").includes("eve/sandbox/vercel"),
  );
  const buildEnv = { env: { ...process.env, ...BUILD_ENV_BY_TEMPLATE[template] } };
  const prewarm = vercelSandbox ? ["--skip-sandbox-prewarm"] : [];
  await pnpm(["exec", "eve", "build", ...prewarm], buildEnv);
  // `pnpm build` is `eve build` plus, at most, the web app the service builds just produced, so
  // run it only when neither covers it.
  const builtServices = await checkVercelServices(template, destination);
  const build = manifest.scripts?.build;
  if (!vercelSandbox && build && build !== "eve build" && builtServices === 0) {
    await pnpm(["build"], buildEnv);
  }
  if (manifest.scripts?.["test:smoke"]) await pnpm(["test:smoke"]);
};

const packEve = async () => {
  const packedDirectory = join(temporaryDirectory, "packed");
  const packageDirectory = join(repoRoot, "packages", "eve");
  await run("eve", "pnpm", [
    "--dir",
    packageDirectory,
    "pack",
    "--pack-destination",
    packedDirectory,
  ]);
  const tarballs = readdirSync(packedDirectory).filter((file) => file.endsWith(".tgz"));
  if (tarballs.length !== 1) {
    throw new Error(
      `Expected one eve tarball in ${packedDirectory}, found ${tarballs.join(", ") || "none"}`,
    );
  }
  return { tarball: join(packedDirectory, tarballs[0]), tarballName: tarballs[0] };
};

const checkTemplates = async (templates) => {
  // Templates without Vercel Sandbox build their sandbox template from eve's pinned image.
  resolveSandboxImage();
  const { tarball, tarballName } = await packEve();
  const failures = [];
  let nextIndex = 0;
  const work = async () => {
    while (nextIndex < templates.length) {
      const template = templates[nextIndex++];
      const startedAt = Date.now();
      try {
        await checkTemplate(template, tarball, tarballName);
        const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
        process.stdout.write(`\n[${template}] PASSED in ${seconds}s\n`);
      } catch (error) {
        process.stdout.write(`\n[${template}] FAILED\n`);
        failures.push({ template, error });
      }
    }
  };
  const workers = Math.min(MAX_CONCURRENT_TEMPLATES, templates.length);
  await Promise.all(Array.from({ length: workers }, work));
  if (failures.length > 0) {
    const lines = failures.map(
      ({ template, error }) => `[${template}] ${error instanceof Error ? error.message : error}`,
    );
    throw new Error(
      `Template compatibility checks failed for ${failures.length} of ${templates.length} templates:\n${lines.join("\n")}`,
    );
  }
};

try {
  const shard = parseShard(process.argv.slice(2));
  const allTemplates = readdirSync(templatesDirectory, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && existsSync(join(templatesDirectory, entry.name, "package.json")),
    )
    .map((entry) => entry.name)
    .sort((left, right) => durationRank(left) - durationRank(right) || left.localeCompare(right));
  if (allTemplates.length === 0) throw new Error(`No templates found in ${templatesDirectory}`);
  const templates = selectShard(allTemplates, shard);
  if (shard) {
    process.stdout.write(
      `[templates] shard ${shard.index}/${shard.total} (${templates.length} of ${allTemplates.length}): ${templates.join(", ")}\n`,
    );
  }
  if (templates.length === 0) {
    process.stdout.write(
      `[templates] shard ${shard.index}/${shard.total} has no templates; done.\n`,
    );
  } else {
    await checkTemplates(templates);
  }
} finally {
  rmSync(temporaryDirectory, { force: true, recursive: true });
}
