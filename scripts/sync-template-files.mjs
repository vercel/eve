#!/usr/bin/env node
// Templates copy some files unchanged, from a registry item or from another
// template, so one fix reaches every copy. `--check` fails on drift (CI);
// without it, the sources are copied over. Each copy must be
// `linguist-generated` in .gitattributes so GitHub collapses it in reviews.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { load as parseYaml } from "js-yaml";
import { API } from "typescript/sync";

const repoRoot = resolve(import.meta.dirname, "..");
const docsRoot = join(repoRoot, "apps", "docs");
const templatesRoot = join(repoRoot, "apps", "templates");

const supportAgentCoreFiles = [
  "agent/agent.ts",
  "agent/channels/home.ts",
  "agent/channels/orders.ts",
  "agent/hooks/human-takeover.ts",
  "agent/instructions.md",
  "agent/lib/dashboard-auth.ts",
  "agent/lib/dashboard.ts",
  "agent/lib/demo-store.ts",
  "agent/lib/helpdesk.ts",
  "agent/lib/order-updates.ts",
  "agent/lib/orders.ts",
  "agent/lib/policy.ts",
  "agent/lib/session.ts",
  "agent/skills/refund-policy.md",
  "agent/skills/shipping-policy.md",
  "agent/tools/cancel_order.ts",
  "agent/tools/escalate_to_human.ts",
  "agent/tools/list_orders.ts",
  "agent/tools/lookup_order.ts",
  "agent/tools/request_return.ts",
  "evals/cancel-policy-gating.eval.ts",
  "evals/escalation-handoff.eval.ts",
  "evals/evals.config.ts",
  "evals/order-verification.eval.ts",
  "evals/return-policy-gating.eval.ts",
  "pnpm-workspace.yaml",
];

const copies = [
  {
    template: "eve-support-agent-imessage-template",
    from: "eve-support-agent-template",
    files: [".gitignore", "tsconfig.json", ...supportAgentCoreFiles],
  },
  {
    template: "eve-support-agent-telegram-template",
    from: "eve-support-agent-template",
    files: [".gitignore", "tsconfig.json", ...supportAgentCoreFiles],
  },
  {
    template: "eve-support-agent-web-template",
    from: "eve-support-agent-template",
    files: supportAgentCoreFiles,
  },
  {
    template: "eve-support-agent-web-template",
    registry: "channel/web",
    files: [
      "app/_components/agent-chat.tsx",
      "app/_components/agent-message.tsx",
      "app/apple-icon.tsx",
      "app/globals.css",
      "app/icon.svg",
      "app/page.tsx",
      "app/s/[sessionId]/page.tsx",
      "app/s/page.tsx",
      "components.json",
      "components/ai-elements/code-block.tsx",
      "components/ai-elements/conversation.tsx",
      "components/ai-elements/message.tsx",
      "components/ai-elements/prompt-input.tsx",
      "components/ai-elements/tool.tsx",
      "components/ui/button-group.tsx",
      "components/ui/button.tsx",
      "components/ui/collapsible.tsx",
      "components/ui/dropdown-menu.tsx",
      "components/ui/input-group.tsx",
      "components/ui/input.tsx",
      "components/ui/questionnaire.tsx",
      "components/ui/select.tsx",
      "components/ui/separator.tsx",
      "components/ui/textarea.tsx",
      "components/ui/tooltip.tsx",
      "components/ui/trace.tsx",
      "css.d.ts",
      "lib/utils.ts",
      "next-env.d.ts",
      "postcss.config.mjs",
      "tsconfig.json",
    ],
  },
  {
    template: "eve-voice-template",
    registry: "channel/web",
    files: [
      "app/_components/agent-message.tsx",
      "app/globals.css",
      "components/ai-elements/code-block.tsx",
      "components/ai-elements/conversation.tsx",
      "components/ai-elements/message.tsx",
      "components/ai-elements/tool.tsx",
      "components/ui/button-group.tsx",
      "components/ui/button.tsx",
      "components/ui/collapsible.tsx",
      "components/ui/questionnaire.tsx",
      "components/ui/select.tsx",
      "components/ui/separator.tsx",
      "components/ui/tooltip.tsx",
      "components/ui/trace.tsx",
      "css.d.ts",
      "lib/utils.ts",
      "postcss.config.mjs",
    ],
  },
  {
    template: "eve-voice-template",
    from: "eve-chat-template",
    files: [
      ".gitignore",
      ".vercelignore",
      "AGENTS.md",
      "CLAUDE.md",
      "agent/channels/eve.ts",
      "agent/tools/get_weather.ts",
      "apps/web/app/icon.svg",
      "apps/web/drizzle.config.ts",
      "apps/web/lib/auth-client.ts",
      "apps/web/lib/auth-url.ts",
      "apps/web/lib/rate-limit.ts",
      "apps/web/tsconfig.json",
      "vercel.ts",
    ],
  },
];

const check = process.argv.includes("--check");
const strictOverrides = process.argv.includes("--strict-overrides");
const registry = JSON.parse(readFileSync(join(docsRoot, "registry.json"), "utf8"));
const problems = [];
const advisories = [];

/** Resolves each listed file to its source and the template path it is copied to. */
function resolveFiles(copy) {
  if (copy.from !== undefined) {
    return copy.files.map((file) => ({
      source: join(templatesRoot, copy.from, file),
      target: file,
    }));
  }
  const item = registry.items.find((candidate) => candidate.name === copy.registry);
  if (!item)
    throw new Error(`Registry item "${copy.registry}" not found in apps/docs/registry.json`);
  return copy.files.flatMap((file) => {
    const entry = item.files.find(
      (candidate) => candidate.path === `registry/${copy.registry}/${file}`,
    );
    if (entry) return [{ source: join(docsRoot, entry.path), target: entry.target }];
    problems.push(
      `${copy.template}: "${file}" is no longer part of registry item "${copy.registry}"`,
    );
    return [];
  });
}

for (const copy of copies) {
  const templateRoot = join(templatesRoot, copy.template);
  const manifest = JSON.parse(readFileSync(join(templateRoot, "package.json"), "utf8"));

  for (const { source, target } of resolveFiles(copy)) {
    const destination = join(templateRoot, target);
    const label = `${copy.template}/${target}`;
    const contents = readFileSync(source, "utf8");

    for (const [, specifier] of contents.matchAll(/from "([^"./@][^"]*|@[^"/]+\/[^"]+)"/g)) {
      if (specifier.startsWith("node:") || specifier.startsWith("#")) continue;
      const name = specifier.startsWith("@")
        ? specifier.split("/").slice(0, 2).join("/")
        : specifier.split("/")[0];
      if (!manifest.dependencies?.[name] && !manifest.devDependencies?.[name]) {
        problems.push(`${label} imports "${name}", which is not a dependency`);
      }
    }

    const attribute = execFileSync("git", ["check-attr", "linguist-generated", "--", destination], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    if (!attribute.trimEnd().endsWith(": set")) {
      problems.push(`${label} is not linguist-generated in .gitattributes`);
    }

    if (existsSync(destination) && readFileSync(destination, "utf8") === contents) continue;
    if (check) {
      problems.push(`${label} differs from ${relative(repoRoot, source)}`);
    } else {
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(source, destination);
      console.log(`updated ${label}`);
    }
  }
}

function listTemplateDirectories() {
  return readdirSync(templatesRoot, { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && existsSync(join(templatesRoot, entry.name, "package.json")),
    )
    .map((entry) => entry.name)
    .sort();
}

function collectNestedPackageJsonPaths(templateDir, dir = templateDir, depth = 0) {
  if (depth > 3) return [];
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectNestedPackageJsonPaths(templateDir, fullPath, depth + 1));
    } else if (entry.name === "package.json" && dir !== templateDir) {
      results.push(fullPath);
    }
  }
  return results;
}

function expandPnpmScripts(scripts, command, seen = new Set()) {
  const parts = [command];
  for (const [, name] of command.matchAll(/\bpnpm\s+(?:run\s+)?([a-zA-Z0-9:_-]+)/g)) {
    if (typeof scripts?.[name] === "string" && !seen.has(name)) {
      seen.add(name);
      parts.push(expandPnpmScripts(scripts, scripts[name], seen));
    }
  }
  return parts.join(" && ");
}

function invokedTsconfigPaths(templateDir, scripts, typecheckCommand) {
  const expanded = expandPnpmScripts(scripts, typecheckCommand);
  const configs = new Set();
  for (const segment of expanded.split(/&&|;/)) {
    const trimmed = segment.trim();
    if (!/\b(?:tsc|tsgo)\b/.test(trimmed)) continue;
    const match = trimmed.match(/(?:-p|--project)\s+([^\s]+)/);
    if (match) {
      let target = resolve(templateDir, match[1]);
      if (existsSync(target) && statSync(target).isDirectory()) {
        target = join(target, "tsconfig.json");
      }
      configs.add(target);
    } else {
      configs.add(join(templateDir, "tsconfig.json"));
    }
  }
  return [...configs];
}

function tsconfigCoversAgent(api, templateDir, tsconfigPath, visited = new Set()) {
  const normalized = resolve(tsconfigPath);
  if (visited.has(normalized) || !existsSync(normalized)) return false;
  visited.add(normalized);

  const parsed = api.readConfigFile(normalized);
  if (parsed.error) return false;

  const configDir = dirname(normalized);
  const parsedCommand = api.parseJsonConfigFileContent(parsed.config, {
    configDirectory: configDir,
  });
  const agentPrefix = `${resolve(templateDir, "agent")}${sep}`;
  if (parsedCommand.fileNames.some((fileName) => resolve(fileName).startsWith(agentPrefix))) {
    return true;
  }

  for (const ref of parsedCommand.projectReferences ?? []) {
    const refPath =
      existsSync(ref.path) && statSync(ref.path).isDirectory()
        ? join(ref.path, "tsconfig.json")
        : ref.path;
    if (tsconfigCoversAgent(api, templateDir, refPath, visited)) return true;
  }
  return false;
}

function checkTemplateHygiene() {
  using api = new API();
  const rootManifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  const rootPackageManager = rootManifest.packageManager;
  const rootWorkspace = parseYaml(readFileSync(join(repoRoot, "pnpm-workspace.yaml"), "utf8"));
  const rootSecurityOverrides = Object.entries(rootWorkspace?.overrides ?? {}).filter(
    ([, value]) => value !== "workspace:*" && value !== "catalog:" && value !== "-",
  );

  const eveVersions = new Map();
  let templatesWithOverrideGaps = 0;

  for (const template of listTemplateDirectories()) {
    const templateDir = join(templatesRoot, template);
    const manifest = JSON.parse(readFileSync(join(templateDir, "package.json"), "utf8"));

    if (manifest.packageManager !== rootPackageManager) {
      problems.push(
        `${template}/package.json: packageManager is ${JSON.stringify(manifest.packageManager)}, expected ${JSON.stringify(rootPackageManager)} to match root package.json`,
      );
    }

    const eveVersion = manifest.dependencies?.eve;
    if (typeof eveVersion !== "string" || eveVersion.startsWith("workspace:")) {
      problems.push(
        `${template}/package.json: dependencies.eve must pin a published eve version (found ${JSON.stringify(eveVersion)})`,
      );
    } else {
      const holders = eveVersions.get(eveVersion) ?? [];
      holders.push(`${template}/package.json`);
      eveVersions.set(eveVersion, holders);
    }

    for (const nestedPath of collectNestedPackageJsonPaths(templateDir)) {
      const nestedManifest = JSON.parse(readFileSync(nestedPath, "utf8"));
      const nestedLabel = relative(templatesRoot, nestedPath);
      if (
        nestedManifest.packageManager !== undefined &&
        nestedManifest.packageManager !== rootPackageManager
      ) {
        problems.push(
          `${nestedLabel}: packageManager is ${JSON.stringify(nestedManifest.packageManager)}, expected ${JSON.stringify(rootPackageManager)} to match root package.json`,
        );
      }
      const nestedEveVersion =
        nestedManifest.dependencies?.eve ?? nestedManifest.devDependencies?.eve;
      if (nestedEveVersion !== undefined) {
        if (typeof nestedEveVersion !== "string" || nestedEveVersion.startsWith("workspace:")) {
          problems.push(
            `${nestedLabel}: eve dependency must pin a published version (found ${JSON.stringify(nestedEveVersion)})`,
          );
        } else {
          const holders = eveVersions.get(nestedEveVersion) ?? [];
          holders.push(nestedLabel);
          eveVersions.set(nestedEveVersion, holders);
        }
      }
    }

    if (existsSync(join(templateDir, "agent"))) {
      const typecheckCommand = manifest.scripts?.typecheck;
      if (typeof typecheckCommand !== "string" || typecheckCommand.trim().length === 0) {
        problems.push(`${template}/package.json: missing scripts.typecheck for agent/`);
      } else {
        const tsconfigs = invokedTsconfigPaths(templateDir, manifest.scripts, typecheckCommand);
        const coversAgent = tsconfigs.some((configPath) =>
          tsconfigCoversAgent(api, templateDir, configPath),
        );
        if (!coversAgent) {
          problems.push(
            `${template}/package.json: scripts.typecheck (${JSON.stringify(typecheckCommand)}) does not typecheck agent/`,
          );
        }
      }
    }

    const templateWorkspacePath = join(templateDir, "pnpm-workspace.yaml");
    const templateWorkspace = existsSync(templateWorkspacePath)
      ? parseYaml(readFileSync(templateWorkspacePath, "utf8"))
      : undefined;
    for (const entry of templateWorkspace?.minimumReleaseAgeExclude ?? []) {
      if (typeof entry !== "string") continue;
      const versionSeparator = entry.indexOf("@", entry.startsWith("@") ? 1 : 0);
      if (versionSeparator !== -1 && entry.slice(0, versionSeparator).includes("*")) {
        problems.push(
          `${template}/pnpm-workspace.yaml: minimumReleaseAgeExclude entry ${JSON.stringify(entry)} cannot combine a wildcard with a version specifier`,
        );
      }
    }
    const templateOverrides = {
      ...manifest.pnpm?.overrides,
      ...templateWorkspace?.overrides,
    };
    const missingOverrides = rootSecurityOverrides
      .filter(([key]) => !(key in templateOverrides))
      .map(([key]) => key);
    if (missingOverrides.length > 0) {
      templatesWithOverrideGaps++;
      const message = `${template}: missing ${missingOverrides.length}/${rootSecurityOverrides.length} root CVE override floor(s): ${missingOverrides.join(", ")}`;
      if (strictOverrides) {
        problems.push(message);
      } else {
        advisories.push(message);
      }
    }
  }

  if (eveVersions.size > 1) {
    const summary = [...eveVersions.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([version, holders]) => `${version} (${holders.join(", ")})`)
      .join("; ");
    problems.push(
      `Templates pin divergent eve versions; align all templates to one version: ${summary}`,
    );
  }

  if (advisories.length > 0) {
    console.warn(
      `[template-cve-overrides] advisory: ${templatesWithOverrideGaps}/${listTemplateDirectories().length} templates are missing one or more of the ${rootSecurityOverrides.length} root pnpm-workspace.yaml CVE override floors (pass --strict-overrides to enforce).`,
    );
  }
}

if (check) {
  checkTemplateHygiene();
}

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  if (check) {
    console.error(
      "Run `pnpm sync:template-files` to update synced copies, or fix the template hygiene violations reported above.",
    );
  }
  process.exit(1);
}
