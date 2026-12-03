import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/** @typedef {{ rule: number; file: string; line?: number; message: string }} Violation */

const ALLOWED_EVE_RUNTIME_DEPS = new Set(["nitro", "rolldown", "undici"]);
const PRIVATE_BUNDLED_EXTENSIONS = [
  "packages/eve-code",
  "packages/eve-computer-use",
  "packages/eve-custom-skills",
  "packages/eve-git",
];
const EXTENSION_PACKAGES = [
  "packages/eve-agent-desktop",
  "packages/eve-board",
  "packages/eve-code",
  "packages/eve-computer-use",
  "packages/eve-custom-skills",
  "packages/eve-git",
  "packages/eve-self-improvement",
  "packages/eve-video",
];
const ALLOWED_INTERNAL_EVE_IMPORTS = new Map([
  ["packages/eve-board", new Set(["eve/internal/channels"])],
  ["packages/eve-code", new Set(["eve/internal/git"])],
]);
const AGENT_DESKTOP_SANDBOX_FILES = new Set([
  "packages/eve-agent-desktop/extension/lib/sandbox.ts",
  "packages/eve-agent-desktop/extension/lib/process.ts",
]);
const AGENT_DESKTOP_ALLOWED_RELATIVE = new Set(["./sandbox.js", "./process.js", "./output.js"]);

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".turbo",
  ".eve",
  ".next",
  ".nitro",
  ".output",
  "dist",
  "build",
  "coverage",
  ".vercel",
  ".venv",
]);

const STATIC_IMPORT_RE =
  /(?:^|\n)[ \t]*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT_RE = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
const DOCS_APP_FORBIDDEN_EXPORT_RE =
  /(?:^|\n)[ \t]*export\s+(?:const|let|var|function|async\s+function)\s+(dynamic|dynamicParams|revalidate|fetchCache)\b/g;

function toPosix(relPath) {
  return sep === "/" ? relPath : relPath.split(sep).join("/");
}

async function readJson(absPath) {
  try {
    return JSON.parse(await readFile(absPath, "utf8"));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function* walkFiles(root, repoRoot) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const absPath = join(root, entry.name);
    if (entry.isDirectory()) {
      yield* walkFiles(absPath, repoRoot);
    } else if (entry.isFile()) {
      yield { absPath, relPath: toPosix(relative(repoRoot, absPath)) };
    }
  }
}

function lineNumberAt(content, index) {
  return content.slice(0, index).split("\n").length;
}

function extractImports(content) {
  /** @type {{ specifier: string; line: number }[]} */
  const imports = [];
  for (const re of [STATIC_IMPORT_RE, DYNAMIC_IMPORT_RE]) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(content)) !== null) {
      imports.push({ specifier: match[1], line: lineNumberAt(content, match.index) });
    }
  }
  return imports;
}

/**
 * Rule 29 helper: rejects private workspace packages in `.changeset/*.md`.
 * Bundled private extensions (`@eve/code`, `@eve/computer-use`,
 * `@eve/custom-skills`, `@eve/git`) compile into `packages/eve`, so their
 * changesets must target `"eve"`.
 *
 * @param {string} packageName
 * @param {Set<string>} privateWorkspacePackages
 * @returns {string | null}
 */
export function validateChangesetPackagePrivacy(packageName, privateWorkspacePackages) {
  if (!privateWorkspacePackages.has(packageName)) return null;
  const bundledPrivateNames = new Set([
    "@eve/code",
    "@eve/computer-use",
    "@eve/custom-skills",
    "@eve/git",
  ]);
  const hint = bundledPrivateNames.has(packageName)
    ? ` ${packageName} is a private extension source compiled into packages/eve; target "eve" instead.`
    : ` Private workspace packages are not published to npm.`;
  return `changeset references private workspace package "${packageName}".${hint}`;
}

/**
 * Rule 32 helper: rejects `status: implemented` research plans so shipped
 * proposals are deleted rather than rotting in `research/`.
 *
 * @param {string} status
 * @returns {string | null}
 */
export function validateResearchStatus(status) {
  if (status.trim().toLowerCase() === "implemented") {
    return "research document has `status: implemented`; delete shipped research plans once implemented instead of keeping stale prose in `research/`.";
  }
  return null;
}

/**
 * Rule 70 — `packages/eve` keeps minimal runtime dependencies (`nitro`,
 * `rolldown`, `undici`) and never depends on private bundled extension source
 * packages, which must stay `"private": true`.
 *
 * @param {string} repoRoot
 * @returns {Promise<Violation[]>}
 */
export async function checkRule70EveRuntimeDependencies(repoRoot) {
  /** @type {Violation[]} */
  const violations = [];
  const evePkg = await readJson(join(repoRoot, "packages/eve/package.json"));
  if (evePkg) {
    for (const dep of Object.keys(evePkg.dependencies ?? {})) {
      if (!ALLOWED_EVE_RUNTIME_DEPS.has(dep)) {
        violations.push({
          rule: 70,
          file: "packages/eve/package.json",
          message: `unexpected runtime dependency "${dep}". packages/eve must keep runtime dependencies minimal (${[...ALLOWED_EVE_RUNTIME_DEPS].join(", ")}); vendor or compile third-party code from devDependencies instead.`,
        });
      }
    }
  }

  for (const dir of PRIVATE_BUNDLED_EXTENSIONS) {
    const rel = `${dir}/package.json`;
    const pkg = await readJson(join(repoRoot, rel));
    if (!pkg) continue;
    if (pkg.private !== true) {
      violations.push({
        rule: 70,
        file: rel,
        message: `${pkg.name ?? dir} is compiled into packages/eve and must stay \`"private": true\`.`,
      });
    }
    if (evePkg?.dependencies && pkg.name && pkg.name in evePkg.dependencies) {
      violations.push({
        rule: 70,
        file: "packages/eve/package.json",
        message: `must not depend on private extension source package "${pkg.name}" (it is compiled into eve's dist).`,
      });
    }
  }

  return violations;
}

/**
 * Rule 71 — Every template under `apps/templates/*` matches root
 * `packageManager`, and every `package.json` under `apps/templates/` that
 * declares `eve` pins the same published (non-workspace) version.
 *
 * @param {string} repoRoot
 * @returns {Promise<Violation[]>}
 */
export async function checkRule71TemplateVersionParity(repoRoot) {
  /** @type {Violation[]} */
  const violations = [];
  const rootPkg = await readJson(join(repoRoot, "package.json"));
  const expectedPm = rootPkg?.packageManager;
  const templatesRoot = join(repoRoot, "apps/templates");

  let topEntries;
  try {
    topEntries = await readdir(templatesRoot, { withFileTypes: true });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return violations;
    }
    throw error;
  }

  for (const entry of topEntries) {
    if (!entry.isDirectory()) continue;
    const pkgRel = `apps/templates/${entry.name}/package.json`;
    const pkg = await readJson(join(repoRoot, pkgRel));
    if (!pkg) continue;
    if (expectedPm && pkg.packageManager !== expectedPm) {
      violations.push({
        rule: 71,
        file: pkgRel,
        message: `template \`packageManager\` is ${JSON.stringify(pkg.packageManager ?? null)}, expected ${JSON.stringify(expectedPm)} to match root package.json.`,
      });
    }
  }

  /** @type {Map<string, string[]>} */
  const eveVersions = new Map();
  for await (const { absPath, relPath } of walkFiles(templatesRoot, repoRoot)) {
    if (!relPath.endsWith("/package.json")) continue;
    const pkg = await readJson(absPath);
    if (!pkg) continue;
    const eveDep = pkg.dependencies?.eve ?? pkg.devDependencies?.eve;
    if (typeof eveDep !== "string") continue;
    if (
      eveDep.startsWith("workspace:") ||
      eveDep.startsWith("file:") ||
      eveDep.startsWith("link:")
    ) {
      violations.push({
        rule: 71,
        file: relPath,
        message: `template must pin a published \`eve\` npm version, not "${eveDep}".`,
      });
      continue;
    }
    const list = eveVersions.get(eveDep) ?? [];
    list.push(relPath);
    eveVersions.set(eveDep, list);
  }

  if (eveVersions.size > 1) {
    const sorted = [...eveVersions.entries()].sort((a, b) => b[1].length - a[1].length);
    const [canonicalVersion] = sorted[0];
    for (const [version, files] of sorted.slice(1)) {
      for (const file of files) {
        violations.push({
          rule: 71,
          file,
          message: `template pins \`eve\` "${version}", which diverges from the other templates' "${canonicalVersion}". Bump every template in the same PR and regenerate each lockfile.`,
        });
      }
    }
  }

  return violations;
}

/**
 * Rule 72 — Extension package architectural boundaries:
 *   - Extension source imports only public `eve/*` entries (explicit tiny allowlist).
 *   - `@eve/board` imports `@vercel/board` only in `extension/lib/client.ts`.
 *   - `@eve/video` imports `@vercel/blob` only in `extension/lib/storage/vercel-blob.ts`.
 *   - `@eve/agent-desktop` `extension/lib/{sandbox,process}.ts` stay free of other extension imports.
 *   - `@eve/custom-skills` `extension/lib/lifecycle.ts` stays storage-independent.
 *   - `@eve/code` never imports or re-exports computer-use.
 *   - Bundled private extensions keep tests outside `extension/`.
 *
 * @param {string} repoRoot
 * @returns {Promise<Violation[]>}
 */
export async function checkRule72ExtensionBoundaries(repoRoot) {
  /** @type {Violation[]} */
  const violations = [];
  const privateBundledSet = new Set(PRIVATE_BUNDLED_EXTENSIONS);

  for (const pkgDir of EXTENSION_PACKAGES) {
    const extRoot = join(repoRoot, pkgDir, "extension");
    const allowedInternals = ALLOWED_INTERNAL_EVE_IMPORTS.get(pkgDir) ?? new Set();

    for await (const { absPath, relPath } of walkFiles(extRoot, repoRoot)) {
      if (privateBundledSet.has(pkgDir) && /\.test\.(?:ts|tsx|mts|js|mjs)$/.test(relPath)) {
        violations.push({
          rule: 72,
          file: relPath,
          message: `tests in ${pkgDir} must live under test/, outside the discovered extension/ tree.`,
        });
      }

      if (!/\.(?:ts|tsx|mts|cts)$/.test(relPath) || relPath.endsWith(".d.ts")) continue;
      const content = await readFile(absPath, "utf8");
      const imports = extractImports(content);

      for (const { specifier, line } of imports) {
        if (specifier.startsWith("eve/internal/") && !allowedInternals.has(specifier)) {
          violations.push({
            rule: 72,
            file: relPath,
            line,
            message: `imports private eve entry "${specifier}". Extension source must import only public \`eve/*\` entry points.`,
          });
        }

        if (
          pkgDir === "packages/eve-board" &&
          (specifier === "@vercel/board" || specifier.startsWith("@vercel/board/")) &&
          relPath !== "packages/eve-board/extension/lib/client.ts"
        ) {
          violations.push({
            rule: 72,
            file: relPath,
            line,
            message: `imports "${specifier}" directly. Talk to the board only through extension/lib/client.ts.`,
          });
        }

        if (
          pkgDir === "packages/eve-video" &&
          (specifier === "@vercel/blob" || specifier.startsWith("@vercel/blob/")) &&
          relPath !== "packages/eve-video/extension/lib/storage/vercel-blob.ts"
        ) {
          violations.push({
            rule: 72,
            file: relPath,
            line,
            message: `imports "${specifier}" directly. Keep storage provider-agnostic; talk to @vercel/blob only through extension/lib/storage/vercel-blob.ts.`,
          });
        }

        if (AGENT_DESKTOP_SANDBOX_FILES.has(relPath)) {
          const ok = specifier.startsWith("node:") || AGENT_DESKTOP_ALLOWED_RELATIVE.has(specifier);
          if (!ok) {
            violations.push({
              rule: 72,
              file: relPath,
              line,
              message: `imports "${specifier}". Keep extension/lib/sandbox.ts and process.ts free of other extension imports because they are published as @eve/agent-desktop/sandbox.`,
            });
          }
        }

        if (
          relPath === "packages/eve-custom-skills/extension/lib/lifecycle.ts" &&
          (specifier.includes("document-repository") || specifier.startsWith("eve/memory"))
        ) {
          violations.push({
            rule: 72,
            file: relPath,
            line,
            message: `imports "${specifier}". extension/lib/lifecycle.ts must stay storage-independent and talk only to SkillRepository.`,
          });
        }

        if (
          pkgDir === "packages/eve-code" &&
          (specifier === "@eve/computer-use" ||
            specifier.startsWith("@eve/computer-use/") ||
            specifier === "eve/extensions/computer-use" ||
            specifier.startsWith("eve/extensions/computer-use/"))
        ) {
          violations.push({
            rule: 72,
            file: relPath,
            line,
            message: `imports "${specifier}". Computer use lives in @eve/computer-use; do not add computer-use code or re-exports in @eve/code.`,
          });
        }
      }
    }
  }

  return violations;
}

/**
 * Rule 73 — `apps/docs` Geistdocs / Next.js invariants:
 *   - `apps/docs/next.config.ts` wraps with `createGeistdocs` (not `createMDX`)
 *     and enables `cacheComponents: true` and `partialPrefetching: true`.
 *   - `apps/docs/app/**` never exports `dynamic`, `dynamicParams`, `revalidate`,
 *     or `fetchCache`.
 *
 * @param {string} repoRoot
 * @returns {Promise<Violation[]>}
 */
export async function checkRule73DocsAppInvariants(repoRoot) {
  /** @type {Violation[]} */
  const violations = [];
  const nextConfigRel = "apps/docs/next.config.ts";
  let nextConfig = null;
  try {
    nextConfig = await readFile(join(repoRoot, nextConfigRel), "utf8");
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }

  if (nextConfig !== null) {
    if (!/\bcreateGeistdocs\b/.test(nextConfig) || /\bcreateMDX\b/.test(nextConfig)) {
      violations.push({
        rule: 73,
        file: nextConfigRel,
        message: `must wrap config with \`createGeistdocs\` from \`@vercel/geistdocs/next\` and must not replace it with \`createMDX\`.`,
      });
    }
    if (!/\bcacheComponents\s*:\s*true\b/.test(nextConfig)) {
      violations.push({
        rule: 73,
        file: nextConfigRel,
        message: `must keep \`cacheComponents: true\` in next.config.ts.`,
      });
    }
    if (!/\bpartialPrefetching\s*:\s*true\b/.test(nextConfig)) {
      violations.push({
        rule: 73,
        file: nextConfigRel,
        message: `must keep \`partialPrefetching: true\` in next.config.ts.`,
      });
    }
  }

  for await (const { absPath, relPath } of walkFiles(join(repoRoot, "apps/docs/app"), repoRoot)) {
    if (!/\.(?:ts|tsx|js|jsx|mts|mjs)$/.test(relPath)) continue;
    const content = await readFile(absPath, "utf8");
    DOCS_APP_FORBIDDEN_EXPORT_RE.lastIndex = 0;
    let match;
    while ((match = DOCS_APP_FORBIDDEN_EXPORT_RE.exec(content)) !== null) {
      violations.push({
        rule: 73,
        file: relPath,
        line: lineNumberAt(content, match.index),
        message: `exports \`${match[1]}\`, which is forbidden in apps/docs App Router pages and route handlers under cacheComponents.`,
      });
    }
  }

  return violations;
}
