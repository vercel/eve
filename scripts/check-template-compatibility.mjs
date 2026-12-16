#!/usr/bin/env node
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { basename, delimiter, join, relative, resolve } from "node:path";
import { execFileSync, spawn } from "node:child_process";

import { resolveSandboxImage } from "./resolve-sandbox-image.mjs";

const repoRoot = resolve(import.meta.dirname, "..");

const resolveWorkspaceCatalogVersion = (packageName) => {
  const contents = readFileSync(join(repoRoot, "pnpm-workspace.yaml"), "utf8");
  let inCatalog = false;
  for (const line of contents.split(/\r?\n/)) {
    if (/^catalog:\s*$/.test(line)) {
      inCatalog = true;
      continue;
    }
    if (inCatalog) {
      if (/^\S/.test(line)) break;
      const match = line.match(/^\s+(?:"([^"]+)"|([\w@/.-]+)):\s*"([^"]+)"/);
      if (!match) continue;
      if ((match[1] ?? match[2]) === packageName) return match[3];
    }
  }
  return undefined;
};

const WORKSPACE_AI_SDK_VERSION = resolveWorkspaceCatalogVersion("ai");
const templatesDirectory = join(repoRoot, "apps", "templates");

// Each template runs in its own copy under `temporaryDirectory` with its own
// lockfile-resolved `node_modules`, so the checks share no mutable state: the
// eve tarball is packed once up front and only read afterwards, and the one
// template that boots a server (`personal-agent-template`'s smoke test) is the
// only one that binds a port. That makes it safe to run several templates at
// once, bounded at one template per two CPUs (at least three) so an
// install/build-heavy template cannot starve the others.
const CPU_COUNT = availableParallelism();
const MAX_CONCURRENT_TEMPLATES = Math.max(3, Math.floor(CPU_COUNT / 2));
// A lockfile check only installs the committed lockfile and typechecks, which
// drops to 1-3s per template once the pnpm store is warm, so it can fill every
// CPU instead of waiting out the waves a two-CPU-per-template bound creates.
const MAX_CONCURRENT_LOCKFILE_TEMPLATES = Math.min(Math.max(4, CPU_COUNT), 12);

const VALID_MODES = new Set(["all", "lockfile", "tarball"]);
const VALID_PHASES = new Set(["all", "agent", "web"]);

// Heavyweight templates that each receive their own dedicated CI shard whenever
// enough shards are configured so they never contend with other templates.
const SOLO_SHARD_TEMPLATES = ["openinstinct", "personal-agent-template"];

const USAGE = `Usage: node scripts/check-template-compatibility.mjs [options]

Checks every template in apps/templates against its committed lockfile and/or
the local eve package tarball.

  --mode=<all|lockfile|tarball>  which phase to run (default: all)
  --phase=<all|agent|web>        tarball sub-phase to run (default: all)
  --template=<name>              run only the named template
  --exclude=<a,b,...>            exclude comma-separated templates from selection
  --shard=<i>/<n>                run only shard i of n (1 <= i <= n)
  --dry-run                      print the selected templates and exit
  --help, -h                     show this message
`;

// These values satisfy build-time validation without granting service access.
// Runtime requests still require the deployment's real configuration.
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
  "personal-agent-template": {
    NITRO_PRESET: "node-server",
  },
};

// Templates ordered by their measured wall time in CI, longest first, so the
// expensive `next build`/`nuxt build` templates start on the first worker slots
// instead of queueing behind cheap ones. Durations come from the per-command
// timestamps in a serial CI run; a template missing from this list runs
// alphabetically afterwards.
const TEMPLATES_BY_EXPECTED_DURATION = [
  "openinstinct", // ~85-102s, turbo + `next build`
  "personal-agent-template", // ~73s, `nuxt build` + smoke
  "eve-commerce-platform-template", // `next build` + smoke
  "eve-agent-python-template", // `next build` + python uv/pytest
  "eve-chat-template", // ~49s, `next build`
  "eve-computer-use-template", // `next build`
  "bell-stack", // `next build`
  "eve-voice-template", // ~31s, `next build`
  "eve-tanstack-start-template", // tanstack build + smoke
  "eve-data-agent-template", // `eve build` + python uv/pytest
  "slack-company-brain-template", // ~11s, `eve build` only
  "eve-discord-agent-template", // ~6s
  "eve-slack-agent-template", // ~5s
  "eve-coding-agent-template", // ~4s
];

const parseArgs = (argv) => {
  let dryRun = false;
  let help = false;
  let mode = "all";
  let phase = "all";
  let shard = null;
  let skipUnchangedWebBuild = false;
  let template = null;
  const exclude = new Set();
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--skip-unchanged-web-build") {
      skipUnchangedWebBuild = true;
      continue;
    }
    if (arg.startsWith("--mode=")) {
      const value = arg.slice("--mode=".length);
      if (!VALID_MODES.has(value)) {
        throw new Error(
          `Invalid --mode argument: ${arg}. Expected one of: ${[...VALID_MODES].join(", ")}.`,
        );
      }
      mode = value;
      continue;
    }
    if (arg.startsWith("--phase=")) {
      const value = arg.slice("--phase=".length);
      if (!VALID_PHASES.has(value)) {
        throw new Error(
          `Invalid --phase argument: ${arg}. Expected one of: ${[...VALID_PHASES].join(", ")}.`,
        );
      }
      phase = value;
      continue;
    }
    if (arg.startsWith("--template=")) {
      const value = arg.slice("--template=".length).trim();
      if (!value) throw new Error(`Invalid --template argument: ${arg}.`);
      template = value;
      continue;
    }
    if (arg.startsWith("--exclude=")) {
      for (const entry of arg.slice("--exclude=".length).split(",")) {
        const trimmed = entry.trim();
        if (trimmed) exclude.add(trimmed);
      }
      continue;
    }
    if (arg.startsWith("--shard=")) {
      const match = /^--shard=(\d+)\/(\d+)$/.exec(arg);
      if (!match) throw new Error(`Invalid --shard argument: ${arg}. Expected --shard=i/n.`);
      const index = Number(match[1]);
      const total = Number(match[2]);
      if (index < 1 || total < 1 || index > total) {
        throw new Error(`Invalid --shard range: ${arg}. Expected 1 <= i <= n.`);
      }
      shard = { index, total };
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  if (mode === "lockfile" && phase !== "all") {
    throw new Error("--phase cannot be combined with --mode=lockfile.");
  }
  if (template !== null && shard !== null) {
    throw new Error("--template cannot be combined with --shard.");
  }
  return { dryRun, exclude, help, mode, phase, shard, skipUnchangedWebBuild, template };
};

const resolveChangedFilesFromMain = () => {
  const ref = process.env.VERCEL_GIT_COMMIT_REF ?? process.env.GITHUB_REF ?? "";
  if (ref === "main" || ref === "refs/heads/main") return null;
  const git = (args) =>
    execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  const hasRef = (name) => {
    try {
      git(["rev-parse", "--verify", "--quiet", `${name}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  };
  try {
    let target = ["origin/main", "main"].find(hasRef);
    if (!target) {
      git(["fetch", "--no-tags", "--depth=64", "origin", "main"]);
      if (hasRef("FETCH_HEAD")) target = "FETCH_HEAD";
    }
    if (!target) return null;
    const head = git(["rev-parse", "HEAD"]);
    const base = git(["merge-base", "HEAD", target]);
    if (!base || base === head) return null;
    const committed = git(["diff", "--name-only", base, "HEAD"]).split("\n").filter(Boolean);
    const working = git(["diff", "--name-only", "HEAD"]).split("\n").filter(Boolean);
    return [...new Set([...committed, ...working])];
  } catch {
    return null;
  }
};

const WEB_BUNDLE_SENSITIVE_PREFIXES = [
  "packages/eve/src/client/",
  "packages/eve/src/vue/",
  "packages/eve/src/react/",
  "packages/eve/src/svelte/",
  "packages/eve/src/solid/",
  "packages/eve/src/framework/",
  "packages/eve/src/public/",
  "packages/eve/src/protocol/",
  "packages/eve/src/shared/",
  "packages/eve/src/backcompat/",
  "packages/eve/src/tool-stubs/",
];

// Templates whose `test:smoke` chains the production-bundle smoke test with
// scripts that only need `node_modules`. `bundle` is the segment that reads
// `apps/web/.output`, so it stays in the `web` phase directly after the
// production build; `nonBundleScripts` run in the `agent` phase instead, whose
// shard finishes far earlier than the repository's longest task (the web
// production bundle) and would otherwise idle until it ends.
const SMOKE_SPLIT_BY_TEMPLATE = {
  "personal-agent-template": {
    bundle: "node scripts/smoke.mjs",
    nonBundleScripts: ["test:markdown", "test:regression"],
  },
};

const isTestFile = (file) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);

const shouldSkipUnchangedWebBuild = (template) => {
  const changed = resolveChangedFilesFromMain();
  if (changed === null) return false;
  const templatePrefix = `apps/templates/${template}/`;
  return !changed.some(
    (file) =>
      file.startsWith(templatePrefix) ||
      (!isTestFile(file) &&
        WEB_BUNDLE_SENSITIVE_PREFIXES.some((prefix) => file.startsWith(prefix))) ||
      file === "packages/eve/package.json" ||
      file === "scripts/check-template-compatibility.mjs",
  );
};

// Assigns each solo-shard heavyweight template to its own dedicated shard when
// enough shards exist, and snake-drafts (0..k-1, k-1..0, ...) the remaining
// templates across the remaining shards so every template in apps/templates is
// assigned to exactly one shard.
const selectShard = (allTemplates, shard) => {
  if (!shard) return allTemplates;
  const soloTemplates = SOLO_SHARD_TEMPLATES.filter((template) => allTemplates.includes(template));
  if (shard.total > soloTemplates.length && soloTemplates.length > 0) {
    if (shard.index <= soloTemplates.length) {
      return [soloTemplates[shard.index - 1]];
    }
    const soloSet = new Set(soloTemplates);
    const remainingTemplates = allTemplates.filter((template) => !soloSet.has(template));
    const remainingTotal = shard.total - soloTemplates.length;
    const remainingIndex = shard.index - soloTemplates.length;
    return remainingTemplates.filter((_, i) => {
      const cycle = Math.floor(i / remainingTotal);
      const slot = cycle % 2 === 0 ? i % remainingTotal : remainingTotal - 1 - (i % remainingTotal);
      return slot === remainingIndex - 1;
    });
  }
  return allTemplates.filter((_, i) => {
    const cycle = Math.floor(i / shard.total);
    const slot = cycle % 2 === 0 ? i % shard.total : shard.total - 1 - (i % shard.total);
    return slot === shard.index - 1;
  });
};

const compareByExpectedDuration = (left, right) => {
  const leftIndex = TEMPLATES_BY_EXPECTED_DURATION.indexOf(left);
  const rightIndex = TEMPLATES_BY_EXPECTED_DURATION.indexOf(right);
  if (leftIndex === -1 && rightIndex === -1) return left.localeCompare(right);
  if (leftIndex === -1) return 1;
  if (rightIndex === -1) return -1;
  return leftIndex - rightIndex;
};

// Vercel Framework Preset slugs a template web service may deploy under. Vercel rejects unknown
// slugs at deploy time, and eve's own host names differ from them (Nuxt is "nuxtjs", not "nuxt").
const VERCEL_WEB_FRAMEWORKS = new Set(["nextjs", "nuxtjs", "sveltekit", "tanstack-start"]);

/**
 * Writes a child's output one line at a time, prefixed with the template it
 * belongs to, so concurrent templates stay readable in the CI log.
 */
const prefixLines = (template, stream) => {
  let pending = "";
  const emit = (line) => stream.write(`[${template}] ${line}\n`);
  return {
    write(chunk) {
      pending += chunk;
      let newline = pending.indexOf("\n");
      while (newline !== -1) {
        emit(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
    },
    flush() {
      if (pending.length === 0) return;
      emit(pending);
      pending = "";
    },
  };
};

// Strip outer Turborepo remote-cache env vars so templates that invoke their own
// nested `turbo` binary (such as openinstinct) do not stall trying to contact
// the monorepo CI cache.
const cleanTemplateEnv = (baseEnv = process.env) => {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (key.startsWith("TURBO_")) delete env[key];
  }
  return env;
};

const run = (template, command, args, options = {}) =>
  new Promise((resolvePromise, rejectPromise) => {
    process.stdout.write(`[${template}] $ ${command} ${args.join(" ")}\n`);
    // `spawn` (not `execFile`) so the child streams its output through the line
    // prefixer instead of buffering it into `execFile`'s 1 MB `maxBuffer`.
    const child = spawn(command, args, {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
      ...options,
      env: cleanTemplateEnv(options.env ?? process.env),
    });
    const stdout = prefixLines(template, process.stdout);
    const stderr = prefixLines(template, process.stderr);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => stdout.write(chunk));
    child.stderr.on("data", (chunk) => stderr.write(chunk));
    child.once("error", rejectPromise);
    child.once("close", (code, signal) => {
      stdout.flush();
      stderr.flush();
      if (code === 0) {
        resolvePromise();
        return;
      }
      rejectPromise(
        new Error(
          `[${template}] ${command} ${args.join(" ")} ${signal === null ? `exited with code ${code}` : `was killed by ${signal}`}`,
        ),
      );
    });
  });

const runPnpmInstall = async (template, args, options) => {
  const effectiveArgs = args.includes("--prefer-offline") ? args : [...args, "--prefer-offline"];
  try {
    await run(template, "pnpm", effectiveArgs, options);
  } catch (error) {
    process.stdout.write(
      `[${template}] pnpm ${effectiveArgs.join(" ")} failed; retrying once in 2s...\n`,
    );
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 2_000));
    try {
      await run(template, "pnpm", args, options);
    } catch {
      throw error;
    }
  }
};

const newestMtimeMs = (targetPath) => {
  if (!existsSync(targetPath)) return 0;
  const stats = statSync(targetPath);
  if (!stats.isDirectory()) return stats.mtimeMs;
  let newest = stats.mtimeMs;
  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    const entryMtime = newestMtimeMs(join(targetPath, entry.name));
    if (entryMtime > newest) newest = entryMtime;
  }
  return newest;
};

const computeTarballStamp = (packageDirectory) => {
  const hash = createHash("sha256");
  const addFile = (relativePath) => {
    hash.update(relativePath);
    hash.update("\0");
    hash.update(readFileSync(join(packageDirectory, relativePath)));
    hash.update("\0");
  };
  addFile("package.json");
  addFile(".package/package.json");
  for (const dir of ["bin", "dist"]) {
    const entries = readdirSync(join(packageDirectory, dir), {
      recursive: true,
      withFileTypes: true,
    })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        relative(packageDirectory, join(entry.parentPath, entry.name)).replaceAll("\\", "/"),
      )
      .sort();
    for (const file of entries) addFile(file);
  }
  return hash.digest("hex");
};

const isPrepackedTarballFresh = (tarballPath, packageDirectory) => {
  if (!existsSync(tarballPath) || statSync(tarballPath).size === 0) return false;
  const distDirectory = join(packageDirectory, "dist");
  if (!existsSync(distDirectory)) return false;
  const stampPath = join(packageDirectory, ".package", ".eve-tarball-stamp");
  if (existsSync(stampPath)) {
    try {
      return readFileSync(stampPath, "utf8").trim() === computeTarballStamp(packageDirectory);
    } catch {
      return false;
    }
  }
  const tarballMtime = statSync(tarballPath).mtimeMs;
  const latestPackageMtime = Math.max(
    newestMtimeMs(join(packageDirectory, "package.json")),
    newestMtimeMs(join(packageDirectory, "bin")),
    newestMtimeMs(distDirectory),
  );
  return latestPackageMtime > 0 && tarballMtime >= latestPackageMtime;
};

const resolveEveTarball = async (packageDirectory, packedDirectory) => {
  const prepacked = join(packageDirectory, ".package", "eve.tgz");
  if (isPrepackedTarballFresh(prepacked, packageDirectory)) {
    process.stdout.write(`[eve] Reusing pre-packed tarball ${prepacked}\n`);
    return { tarball: prepacked, tarballName: basename(prepacked) };
  }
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

const scriptRunsEveBuild = (scripts, scriptName, seen = new Set()) => {
  if (!scripts || seen.has(scriptName)) return false;
  seen.add(scriptName);
  const command = scripts[scriptName];
  if (typeof command !== "string") return false;
  if (/\beve\s+build\b/.test(command)) return true;
  for (const match of command.matchAll(/\bpnpm\s+(?:run\s+)?([a-zA-Z0-9:_-]+)/g)) {
    if (scriptRunsEveBuild(scripts, match[1], seen)) return true;
  }
  return false;
};

/**
 * Deploy with Vercel clones a template from main and installs its committed lockfile, so the
 * template must typecheck with the published eve release that lockfile pins, not only with the
 * packed eve checked afterwards.
 */
const checkCommittedLockfile = async (template, destination) => {
  await runPnpmInstall(template, ["install", "--frozen-lockfile"], { cwd: destination });
  await run(template, "pnpm", ["typecheck"], { cwd: destination });
};

/**
 * Inspects authored `vercel.ts` services and returns independent runners for
 * Python services and web services so the caller can overlap them with `eve build`
 * and `typecheck` without racing on `.next` or `.nuxt`.
 */
const loadVercelServiceRunners = (template, destination) => {
  if (!existsSync(join(destination, "vercel.ts"))) {
    return { python: [], web: [] };
  }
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

  const python = [];
  const web = [];
  for (const [name, service] of Object.entries(services)) {
    // withEve generates and owns the agent services.
    if (service.framework === "eve") continue;
    const label = `Template "${template}" vercel.ts service "${name}"`;
    const serviceRoot = join(destination, service.root ?? ".");
    if (service.framework === undefined && typeof service.entrypoint === "string") {
      if (
        !existsSync(join(serviceRoot, "pyproject.toml")) ||
        !existsSync(join(serviceRoot, "uv.lock"))
      ) {
        throw new Error(
          `${label} must declare pyproject.toml and uv.lock for Python service validation.`,
        );
      }
      if (!/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*:[a-zA-Z_]\w*$/.test(service.entrypoint)) {
        throw new Error(`${label} must use a Python module:attribute ASGI entrypoint.`);
      }
      python.push(async () => {
        await run(template, "uv", ["sync", "--frozen", "--all-groups"], { cwd: serviceRoot });
        await run(template, "uv", ["run", "--no-sync", "ruff", "check", "."], { cwd: serviceRoot });
        await run(template, "uv", ["run", "--no-sync", "ruff", "format", "--check", "."], {
          cwd: serviceRoot,
        });
        await run(template, "uv", ["run", "--no-sync", "pytest"], { cwd: serviceRoot });
        await run(
          template,
          "uv",
          [
            "run",
            "--no-sync",
            "python",
            "-c",
            "import importlib, sys; module, name = sys.argv[1].split(':'); app = getattr(importlib.import_module(module), name); assert callable(app), 'ASGI entrypoint must be callable'",
            service.entrypoint,
          ],
          { cwd: serviceRoot },
        );
      });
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
    web.push(async () => {
      process.stdout.write(`[${template}] $ (cd ${service.root} && ${service.buildCommand})\n`);
      await run(template, "sh", ["-c", service.buildCommand], {
        cwd: serviceRoot,
        env: { ...process.env, ...BUILD_ENV_BY_TEMPLATE[template], PATH: path },
      });
    });
  }
  return { python, web };
};

const copyTemplateSource = (source, destination) => {
  cpSync(source, destination, {
    filter: (path) =>
      ![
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
      ].includes(basename(path)),
    recursive: true,
  });
};

// The part of `test:smoke` that has to run after a production build: the whole
// script for most templates, only its bundle-dependent segment for templates in
// SMOKE_SPLIT_BY_TEMPLATE. A table that no longer matches the template's script
// falls back to the whole script so a renamed smoke entry point cannot silently
// drop the server check.
const runBundleSmoke = async (template, manifest, options) => {
  const testSmoke = manifest.scripts?.["test:smoke"];
  if (testSmoke === undefined) return;
  const split = SMOKE_SPLIT_BY_TEMPLATE[template];
  if (split === undefined) {
    await run(template, "pnpm", ["test:smoke"], options);
    return;
  }
  if (!testSmoke.includes(split.bundle)) {
    process.stdout.write(
      `[${template}] test:smoke no longer contains ${JSON.stringify(split.bundle)}, so the whole script runs after the production build. Update SMOKE_SPLIT_BY_TEMPLATE in scripts/check-template-compatibility.mjs to split it again.\n`,
    );
    await run(template, "pnpm", ["test:smoke"], options);
    return;
  }
  await run(template, "sh", ["-c", split.bundle], options);
};

// The non-bundle half of a split `test:smoke`: scripts that import template
// sources and need only `node_modules`, so they run on the agent shard (which has
// CPU slack) instead of behind the production bundle.
const runNonBundleScripts = async (template, manifest, options) => {
  const split = SMOKE_SPLIT_BY_TEMPLATE[template];
  if (split === undefined) return;
  for (const scriptName of split.nonBundleScripts) {
    if (manifest.scripts?.[scriptName]) {
      await run(template, "pnpm", ["run", scriptName], options);
    }
  }
};

// `checkTemplate` creates `<template>` and, on the `buildCoversEve` path, a
// `<template>-typecheck` sibling copy. `force` turns a missing path into a no-op.
const removeTemplateCopies = (destination) =>
  Promise.all(
    [destination, `${destination}-typecheck`].map((path) =>
      rm(path, { force: true, maxRetries: 3, recursive: true }),
    ),
  );

const checkTemplate = async (
  template,
  destination,
  { mode, phase, skipUnchangedWebBuild, tarball, tarballName },
) => {
  const source = join(templatesDirectory, template);
  copyTemplateSource(source, destination);

  const manifestPath = join(destination, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!manifest.dependencies?.eve) {
    throw new Error(`Template "${template}" does not declare eve in dependencies`);
  }

  if (mode === "all" || mode === "lockfile") {
    process.stdout.write(`\n[${template}] Checking ${template} with its committed lockfile\n`);
    await checkCommittedLockfile(template, destination);
    if (mode === "lockfile") return;
  }

  manifest.dependencies.eve = `file:${tarball}`;
  if (WORKSPACE_AI_SDK_VERSION !== undefined) {
    if (manifest.dependencies?.ai !== undefined) {
      manifest.dependencies.ai = WORKSPACE_AI_SDK_VERSION;
    }
    if (manifest.devDependencies?.ai !== undefined) {
      manifest.devDependencies.ai = WORKSPACE_AI_SDK_VERSION;
    }
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  process.stdout.write(
    `\n[${template}] Checking ${template} against ${tarballName}${phase === "all" ? "" : ` (phase=${phase})`}\n`,
  );
  // Preparing a Vercel Sandbox snapshot needs Vercel credentials, which this
  // check does not have. Such templates skip the prewarm.
  const agentDirectory = join(destination, "agent");
  const vercelSandbox = readdirSync(agentDirectory, { recursive: true }).some(
    (path) =>
      basename(path) === "sandbox.ts" &&
      readFileSync(join(agentDirectory, path), "utf8").includes("eve/sandbox/vercel"),
  );
  const buildOptions = {
    cwd: destination,
    env: { ...process.env, ...BUILD_ENV_BY_TEMPLATE[template] },
  };
  const build = manifest.scripts?.build;
  const hasVercelTs = existsSync(join(destination, "vercel.ts"));
  const buildCoversEve =
    !vercelSandbox &&
    !hasVercelTs &&
    build &&
    build !== "eve build" &&
    scriptRunsEveBuild(manifest.scripts, "build");
  const eveBuildArgs = [
    "exec",
    "eve",
    "build",
    ...(vercelSandbox ? ["--skip-sandbox-prewarm"] : []),
  ];

  if (phase === "agent") {
    await runPnpmInstall(template, ["install", "--no-frozen-lockfile"], { cwd: destination });
    await Promise.all([
      run(template, "pnpm", ["typecheck"], { cwd: destination }),
      run(template, "pnpm", eveBuildArgs, buildOptions),
    ]);
    // `test:regression` starts with `nuxt prepare`, which writes `apps/web/.nuxt`,
    // so it runs after `typecheck` (which prepares the same directory) instead of
    // beside it.
    await runNonBundleScripts(template, manifest, { cwd: destination });
    return;
  }

  if (phase === "web") {
    await runPnpmInstall(template, ["install", "--no-frozen-lockfile"], { cwd: destination });
    const skipWebBundle = skipUnchangedWebBuild && shouldSkipUnchangedWebBuild(template);
    if (skipWebBundle) {
      process.stdout.write(
        `[${template}] Skipping web production bundle (template, client/framework SDK, protocol/shared, and public exports unchanged; agent build, typecheck, and non-bundle tests still run in the agent phase)\n`,
      );
      if (hasVercelTs) {
        const services = loadVercelServiceRunners(template, destination);
        await Promise.all(services.python.map((fn) => fn()));
      }
      // Templates in SMOKE_SPLIT_BY_TEMPLATE run their non-bundle tests in the
      // agent phase (which the same CI run always executes). Any other template
      // with a `test:smoke` script still runs it here so skipping the web bundle
      // never silently drops coverage.
      if (SMOKE_SPLIT_BY_TEMPLATE[template] === undefined && manifest.scripts?.["test:smoke"]) {
        await run(template, "pnpm", ["test:smoke"], { cwd: destination });
      }
      return;
    }
    if (hasVercelTs) {
      const services = loadVercelServiceRunners(template, destination);
      await Promise.all([
        ...services.python.map((fn) => fn()),
        (async () => {
          for (const fn of services.web) await fn();
        })(),
      ]);
    } else if (!vercelSandbox && build && build !== "eve build") {
      await run(template, "pnpm", ["build"], buildOptions);
    }
    await runBundleSmoke(template, manifest, { cwd: destination });
    return;
  }

  if (buildCoversEve) {
    // Run `typecheck` in a sibling directory concurrently with `pnpm build` +
    // `test:smoke` so `next typegen`/`tsc` never races with `next build` on `.next`.
    const typecheckDestination = `${destination}-typecheck`;
    copyTemplateSource(source, typecheckDestination);
    writeFileSync(
      join(typecheckDestination, "package.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    await Promise.all([
      (async () => {
        await runPnpmInstall(template, ["install", "--no-frozen-lockfile"], {
          cwd: typecheckDestination,
        });
        await run(template, "pnpm", ["typecheck"], { cwd: typecheckDestination });
      })(),
      (async () => {
        await runPnpmInstall(template, ["install", "--no-frozen-lockfile"], { cwd: destination });
        await run(template, "pnpm", ["build"], buildOptions);
        if (manifest.scripts?.["test:smoke"]) {
          await run(template, "pnpm", ["test:smoke"], { cwd: destination });
        }
      })(),
    ]);
    return;
  }

  await runPnpmInstall(template, ["install", "--no-frozen-lockfile"], { cwd: destination });

  if (hasVercelTs) {
    const services = loadVercelServiceRunners(template, destination);
    const builtServices = services.python.length + services.web.length;
    // `eve build` (root `.eve`/`.output`) and Python services (`apps/api`) are
    // disjoint from `typecheck` -> web service builds (`apps/web`).
    await Promise.all([
      run(template, "pnpm", eveBuildArgs, buildOptions),
      ...services.python.map((fn) => fn()),
      (async () => {
        await run(template, "pnpm", ["typecheck"], { cwd: destination });
        for (const fn of services.web) await fn();
      })(),
    ]);
    if (!vercelSandbox && build && build !== "eve build" && builtServices === 0) {
      await run(template, "pnpm", ["build"], buildOptions);
    }
  } else {
    await Promise.all([
      run(template, "pnpm", ["typecheck"], { cwd: destination }),
      run(template, "pnpm", eveBuildArgs, buildOptions),
    ]);
    if (!vercelSandbox && build && build !== "eve build") {
      await run(template, "pnpm", ["build"], buildOptions);
    }
  }

  if (manifest.scripts?.["test:smoke"]) {
    await run(template, "pnpm", ["test:smoke"], { cwd: destination });
  }
};

let temporaryDirectory = null;
try {
  const {
    dryRun,
    exclude,
    help,
    mode,
    phase,
    shard,
    skipUnchangedWebBuild,
    template: onlyTemplate,
  } = parseArgs(process.argv.slice(2));
  if (help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  const allTemplates = readdirSync(templatesDirectory, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && existsSync(join(templatesDirectory, entry.name, "package.json")),
    )
    .map((entry) => entry.name)
    .sort(compareByExpectedDuration);
  if (allTemplates.length === 0) throw new Error(`No templates found in ${templatesDirectory}`);
  if (onlyTemplate !== null && !allTemplates.includes(onlyTemplate)) {
    throw new Error(`Unknown template "${onlyTemplate}". Available: ${allTemplates.join(", ")}`);
  }
  const candidateTemplates =
    onlyTemplate !== null ? [onlyTemplate] : allTemplates.filter((name) => !exclude.has(name));
  const templates = selectShard(candidateTemplates, shard);
  const phaseLabel = phase === "all" ? "" : ` phase=${phase}`;
  if (shard) {
    process.stdout.write(
      `[templates] mode=${mode}${phaseLabel} shard ${shard.index}/${shard.total} (${templates.length} of ${candidateTemplates.length}): ${templates.join(", ")}\n`,
    );
  } else if (onlyTemplate !== null || dryRun) {
    process.stdout.write(
      `[templates] mode=${mode}${phaseLabel} (${templates.length} templates): ${templates.join(", ")}\n`,
    );
  }
  if (dryRun) {
    process.exit(0);
  }
  if (templates.length === 0) {
    process.stdout.write(
      `[templates] shard ${shard.index}/${shard.total} has no templates; done.\n`,
    );
  } else {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "eve-template-compatibility-"));
    let tarball = null;
    let tarballName = null;
    if (mode !== "lockfile") {
      // Templates without Vercel Sandbox build their sandbox template from eve's
      // pinned image, so resolve it first unless this run only builds web services.
      if (phase !== "web") {
        resolveSandboxImage();
      }
      const packageDirectory = join(repoRoot, "packages", "eve");
      const packedDirectory = join(temporaryDirectory, "packed");
      ({ tarball, tarballName } = await resolveEveTarball(packageDirectory, packedDirectory));
    }

    // Every template runs even when one fails, so a single run reports every
    // broken template instead of stopping at the first.
    const failures = [];
    let nextIndex = 0;
    const work = async () => {
      while (nextIndex < templates.length) {
        const template = templates[nextIndex++];
        const destination = join(temporaryDirectory, template);
        const startedAt = Date.now();
        try {
          await checkTemplate(template, destination, {
            mode,
            phase,
            skipUnchangedWebBuild,
            tarball,
            tarballName,
          });
          process.stdout.write(
            `\n[${template}] PASSED in ${((Date.now() - startedAt) / 1000).toFixed(1)}s\n`,
          );
        } catch (error) {
          process.stdout.write(`\n[${template}] FAILED\n`);
          failures.push({ template, error });
        } finally {
          // Deleting each copy as soon as its template finishes overlaps almost
          // all of the deletion with templates still running, instead of paying
          // one blocking removal of every copy after the last template passes.
          await removeTemplateCopies(destination);
        }
      }
    };
    const maxConcurrency =
      mode === "lockfile" ? MAX_CONCURRENT_LOCKFILE_TEMPLATES : MAX_CONCURRENT_TEMPLATES;
    await Promise.all(Array.from({ length: Math.min(maxConcurrency, templates.length) }, work));

    if (failures.length > 0) {
      const lines = failures.map(
        ({ template, error }) => `[${template}] ${error instanceof Error ? error.message : error}`,
      );
      throw new Error(
        `Template compatibility checks failed for ${failures.length} of ${templates.length} templates:\n${lines.join("\n")}`,
      );
    }
  }
} finally {
  // Template copies are gone by the time their worker finishes, so this only
  // clears the packed tarball and anything left by a crash, and no longer
  // dominates the end of the run.
  if (temporaryDirectory !== null) {
    rmSync(temporaryDirectory, { force: true, recursive: true });
  }
}
