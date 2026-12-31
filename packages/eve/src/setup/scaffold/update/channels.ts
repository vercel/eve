import { readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

import { appendEnv } from "../../append-env.js";

import type { PackageManagerKind } from "../../package-manager.js";
import { pathExists, writeTextFile } from "../files.js";
import { resolveConnectPackageVersion } from "../version-tokens.js";
import type { WorkspaceRootMutation } from "../workspace-root.js";
import { getSupportedModuleBaseName, matchesSupportedModuleBaseName } from "./module-files.js";
import { patchPackageJson } from "./package-json.js";
import { CURRENT_DIRECTORY_PROJECT_NAME } from "../create/project-meta.js";
import type { WebAuthentication, WebPackageVersions } from "./web-options.js";

export type { WebAuthentication, WebPackageVersions } from "./web-options.js";

export const SLACK_CHANNEL_DEFAULT_ROUTE = "/eve/v1/slack";
export const DEFAULT_SLACK_CONNECTOR_SLUG = "my-agent";

const CONNECT_PACKAGE_NAME = "@vercel/connect";
const NEXT_PACKAGE_NAME = "next";
const PACKAGE_DEPENDENCY_FIELDS = ["dependencies", "devDependencies"] as const;

declare const slackConnectorSlugBrand: unique symbol;

export type ChannelKind = "slack" | "web";
export type SlackConnectorSlug = string & { readonly [slackConnectorSlugBrand]: true };

export interface PackageJsonMutation {
  path: string;
  dependencies: string[];
  devDependencies: string[];
  scripts: string[];
}

export type ChannelMutationResult = SlackChannelMutationResult | WebChannelMutationResult;

interface SlackChannelWrittenResult {
  kind: "slack";
  action: "created" | "overwritten";
  filesWritten: string[];
  filesOverwritten?: string[];
  filesSkipped: string[];
  packageJsonUpdated: PackageJsonMutation[];
  slackConnectorSlug: SlackConnectorSlug;
}

interface SlackChannelSkippedResult {
  kind: "slack";
  action: "skipped";
  filesWritten: [];
  filesOverwritten?: [];
  filesSkipped: [string];
  packageJsonUpdated: [];
}

type SlackChannelMutationResult = SlackChannelWrittenResult | SlackChannelSkippedResult;

export interface WebChannelWrittenResult {
  kind: "web";
  action: "created" | "overwritten";
  filesWritten: string[];
  filesOverwritten?: string[];
  filesSkipped: string[];
  packageJsonUpdated: PackageJsonMutation[];
}

interface WebChannelSkippedResult {
  kind: "web";
  action: "skipped";
  skipReason: "nextjs-project";
  filesWritten: [];
  filesOverwritten?: [];
  filesSkipped: [string];
  packageJsonUpdated: [];
}

export type WebChannelMutationResult = WebChannelWrittenResult | WebChannelSkippedResult;

function toSlackConnectorSlug(value: string): SlackConnectorSlug {
  return value as SlackConnectorSlug;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readPackageJsonObject(
  packageJsonPath: string,
): Promise<Record<string, unknown> | undefined> {
  if (!(await pathExists(packageJsonPath))) return undefined;

  const parsed: unknown = JSON.parse(await readFile(packageJsonPath, "utf8"));
  return isJsonObject(parsed) ? parsed : undefined;
}

async function readDependencyVersion(
  packageJsonPath: string,
  dependencyName: string,
): Promise<string | undefined> {
  const parsed = await readPackageJsonObject(packageJsonPath);
  if (parsed === undefined || !isJsonObject(parsed.dependencies)) return undefined;

  const version = parsed.dependencies[dependencyName];
  return typeof version === "string" ? version : undefined;
}

function packageJsonHasDependency(
  parsed: Record<string, unknown>,
  dependencyName: string,
): boolean {
  for (const field of PACKAGE_DEPENDENCY_FIELDS) {
    const dependencies = parsed[field];
    if (isJsonObject(dependencies) && typeof dependencies[dependencyName] === "string") {
      return true;
    }
  }
  return false;
}

async function hasPackageDependency(
  packageJsonPath: string,
  dependencyName: string,
): Promise<boolean> {
  const parsed = await readPackageJsonObject(packageJsonPath);
  return parsed !== undefined && packageJsonHasDependency(parsed, dependencyName);
}

const VERCEL_HOST_FRAMEWORK_PRESETS: Readonly<Record<string, string>> = {
  "@sveltejs/kit": "sveltekit",
  "@tanstack/react-start": "tanstack-start",
  "@tanstack/solid-start": "tanstack-start",
  [NEXT_PACKAGE_NAME]: "nextjs",
  nuxt: "nuxtjs",
  nuxt3: "nuxtjs",
  "nuxt-edge": "nuxtjs",
  "nuxt-nightly": "nuxtjs",
};

export async function resolveVercelHostFrameworkPreset(
  projectRoot: string,
): Promise<string | undefined> {
  if (await pathExists(join(projectRoot, "vercel.ts"))) return "services";

  const parsed = await readPackageJsonObject(join(projectRoot, "package.json"));
  if (parsed === undefined) return undefined;

  for (const [dependencyName, preset] of Object.entries(VERCEL_HOST_FRAMEWORK_PRESETS)) {
    if (packageJsonHasDependency(parsed, dependencyName)) return preset;
  }
  return undefined;
}

export async function isNextJsProject(projectRoot: string): Promise<boolean> {
  return hasPackageDependency(join(projectRoot, "package.json"), NEXT_PACKAGE_NAME);
}

async function ensurePackageDependency(
  packageJsonPath: string,
  dependencyName: string,
  dependencyVersion: string,
): Promise<PackageJsonMutation[]> {
  if (!(await pathExists(packageJsonPath))) return [];
  const currentVersion = await readDependencyVersion(packageJsonPath, dependencyName);
  if (currentVersion === dependencyVersion) return [];

  await patchPackageJson(packageJsonPath, {
    dependencies: { [dependencyName]: dependencyVersion },
  });
  return [
    {
      path: packageJsonPath,
      dependencies: [dependencyName],
      devDependencies: [],
      scripts: [],
    },
  ];
}

export function normalizeSlackConnectorSlug(input: string): SlackConnectorSlug {
  const withoutScope = input.trim().replace(/^@/, "").split("/").at(-1) ?? "";
  const normalized = withoutScope
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[^a-z0-9]+$/, "")
    .slice(0, 100)
    .replace(/[^a-z0-9]+$/, "");

  return toSlackConnectorSlug(normalized || DEFAULT_SLACK_CONNECTOR_SLUG);
}

export async function deriveSlackConnectorSlug(
  projectRoot: string,
  projectNameHint?: string,
): Promise<SlackConnectorSlug> {
  if (
    projectNameHint !== undefined &&
    projectNameHint.length > 0 &&
    projectNameHint !== CURRENT_DIRECTORY_PROJECT_NAME
  ) {
    return normalizeSlackConnectorSlug(projectNameHint);
  }
  try {
    const raw = await readFile(join(projectRoot, "package.json"), "utf8");
    const parsed = JSON.parse(raw) as { name?: unknown };
    if (typeof parsed.name === "string" && parsed.name.length > 0) {
      return normalizeSlackConnectorSlug(parsed.name);
    }
  } catch {}
  const dir = basename(resolve(projectRoot));
  return normalizeSlackConnectorSlug(dir || DEFAULT_SLACK_CONNECTOR_SLUG);
}

interface ConnectChannelTemplateOptions {
  channel: string;
  channelExport: string;
  credentialsExport: string;
  connectorUid: string;
  extraChannelImports?: readonly string[];
  leadingProperties?: readonly string[];
  trailingProperties?: readonly string[];
}

export function connectChannelTemplate(options: ConnectChannelTemplateOptions): string {
  const channelImports = [options.channelExport, ...(options.extraChannelImports ?? [])].join(", ");
  const properties = [
    ...(options.leadingProperties ?? []),
    `  credentials: ${options.credentialsExport}(${JSON.stringify(options.connectorUid)}),`,
    ...(options.trailingProperties ?? []),
  ].join("\n");
  return `import { ${options.credentialsExport} } from "@vercel/connect/eve";
import { ${channelImports} } from "eve/channels/${options.channel}";

export default ${options.channelExport}({
${properties}
});
`;
}

function buildSlackConnectTemplate(connectorUid: string): string {
  if (!connectorUid.startsWith("slack/") || connectorUid.length === "slack/".length) {
    throw new Error(`Invalid Slack connector UID "${connectorUid}".`);
  }
  return connectChannelTemplate({
    channel: "slack",
    channelExport: "slackChannel",
    credentialsExport: "connectSlackCredentials",
    connectorUid,
  });
}

const SLACK_ENV_TEMPLATE = `import { slackChannel } from "eve/channels/slack";

export default slackChannel();
`;

const SLACK_ENV_EXAMPLE_VALUES = {
  SLACK_BOT_TOKEN: "",
  SLACK_SIGNING_SECRET: "",
} as const;

export interface EnsureChannelOptions {
  projectRoot: string;
  environmentRoot?: string;
  kind: ChannelKind;
  packageManager?: PackageManagerKind;
  workspaceProbeDirectory?: string;
  force?: boolean;
  slackConnectorUid?: string;
  slackConnectorSlug?: SlackConnectorSlug;
  slackCredentials?: "vercel-connect" | "environment";
  connectPackageVersion?: string;
  webPackageVersions?: WebPackageVersions;
  webAuthentication?: WebAuthentication;
  configureVercelServices?: boolean;
  onWorkspaceRootMutation?: (mutation: WorkspaceRootMutation) => void | Promise<void>;
  skipDependencyMutation?: boolean;
}

export async function ensureChannel(options: EnsureChannelOptions): Promise<ChannelMutationResult> {
  switch (options.kind) {
    case "slack":
      return ensureSlackChannel({ ...options, kind: "slack" });
    case "web": {
      const { ensureWebChannel } = await import("./web-channel.js");
      return ensureWebChannel({ ...options, isNextJsProject, kind: "web" });
    }
  }
}

async function ensureSlackChannel(
  options: Omit<EnsureChannelOptions, "kind"> & { kind: "slack" },
): Promise<SlackChannelMutationResult> {
  const filePath = join(options.projectRoot, "agent/channels/slack.ts");
  const fileAlreadyExists = await pathExists(filePath);
  if (!options.force && fileAlreadyExists) {
    return {
      kind: "slack",
      action: "skipped",
      filesWritten: [],
      filesSkipped: [filePath],
      packageJsonUpdated: [],
    };
  }

  const credentials = options.slackCredentials ?? "vercel-connect";
  const slug = options.slackConnectorSlug ?? (await deriveSlackConnectorSlug(options.projectRoot));
  let template: string;
  let packageJsonUpdated: PackageJsonMutation[] = [];
  const filesWritten = [filePath];
  const filesSkipped: string[] = [];
  let envExampleRollback: { path: string; content?: string } | undefined;

  if (credentials === "vercel-connect") {
    if (!options.skipDependencyMutation) {
      packageJsonUpdated = await ensurePackageDependency(
        join(options.projectRoot, "package.json"),
        CONNECT_PACKAGE_NAME,
        resolveConnectPackageVersion(options.connectPackageVersion),
      );
    }
    const connectorUid = options.slackConnectorUid ?? `slack/${slug}`;
    template = buildSlackConnectTemplate(connectorUid);
  } else {
    template = SLACK_ENV_TEMPLATE;
    const envExamplePath = join(options.environmentRoot ?? options.projectRoot, ".env.example");
    const envExampleExisted = await pathExists(envExamplePath);
    envExampleRollback = { path: envExamplePath };
    if (envExampleExisted) {
      envExampleRollback.content = await readFile(envExamplePath, "utf8");
    }
    const envExample = await appendEnv(envExamplePath, SLACK_ENV_EXAMPLE_VALUES);
    if (envExample.written.length > 0) filesWritten.push(envExamplePath);
    else filesSkipped.push(envExamplePath);
  }

  try {
    await writeTextFile(filePath, template, { force: options.force });
  } catch (error) {
    if (envExampleRollback !== undefined) {
      if (envExampleRollback.content === undefined) await unlink(envExampleRollback.path);
      else await writeFile(envExampleRollback.path, envExampleRollback.content, "utf8");
    }
    throw error;
  }
  const result: SlackChannelWrittenResult = {
    kind: "slack",
    action: fileAlreadyExists ? "overwritten" : "created",
    filesWritten,
    filesSkipped,
    packageJsonUpdated,
    slackConnectorSlug: slug,
  };
  if (fileAlreadyExists) {
    result.filesOverwritten = [filePath];
  }
  return result;
}

export async function listAuthoredChannels(agentRoot: string): Promise<string[]> {
  const channelsDir = join(agentRoot, "channels");
  let entries;
  try {
    entries = await readdir(channelsDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const channels: string[] = [];
  for (const entry of entries) {
    if (entry.isFile()) {
      const baseName = getSupportedModuleBaseName(entry.name);
      if (baseName !== null) channels.push(baseName);
      continue;
    }
    if (entry.isDirectory()) {
      try {
        const inner = await readdir(join(channelsDir, entry.name));
        if (inner.some((fileName) => matchesSupportedModuleBaseName(fileName, "connection"))) {
          channels.push(entry.name);
        }
      } catch {}
    }
  }

  return channels.sort();
}
