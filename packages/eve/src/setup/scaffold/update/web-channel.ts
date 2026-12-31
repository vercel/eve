import { basename, join, resolve } from "node:path";

import type { PackageManagerKind } from "../../package-manager.js";
import { pinnedNodeEngineMajor } from "../../node-engine.js";
import { pathExists, writeTextFile } from "../files.js";
import { resolveVersionToken } from "../version-tokens.js";
import {
  applyPackageManagerWorkspaceConfiguration,
  isPackageManagerWorkspaceMember,
  patchWorkspaceRootPackageJson,
  type WorkspaceRootMutation,
} from "../workspace-root.js";
import { formatEveDependencySpecifier, resolveEvePackageContract } from "../create/project-meta.js";
import {
  WEB_APP_SIGN_IN_WITH_VERCEL_TEMPLATE_FILES,
  WEB_APP_TEMPLATE_FILES,
  WEB_APP_TEMPLATE_PACKAGE_JSON,
  WEB_CHANNEL_TEMPLATES,
} from "../create/web-template.js";
import type {
  EnsureChannelOptions,
  PackageJsonMutation,
  WebChannelMutationResult,
  WebChannelWrittenResult,
} from "./channels.js";
import { patchPackageJson, type PackageJsonPatch } from "./package-json.js";
import {
  resolveWebPackageVersions,
  type WebAuthentication,
  type WebPackageVersions,
} from "./web-options.js";

const DEFAULT_TYPESCRIPT_PACKAGE_VERSION = "__TYPESCRIPT_VERSION__";
const WEB_CHANNEL_PATH = "agent/channels/eve.ts";
const WEB_VERCEL_JSON_PATH = "vercel.json";
const WEB_VERCEL_JSON_SCHEMA = "https://openapi.vercel.sh/vercel.json";

async function patchWebPackageJson(
  projectRoot: string,
  packageManager: PackageManagerKind,
  workspaceProbeRoot: string,
  options: Required<WebPackageVersions>,
  onWorkspaceRootMutation?: (mutation: WorkspaceRootMutation) => void | Promise<void>,
  includeDependencies = true,
  authentication?: WebAuthentication,
): Promise<PackageJsonMutation[]> {
  const packageJsonPath = join(projectRoot, "package.json");
  if (!(await pathExists(packageJsonPath))) return [];

  const evePackage = resolveEvePackageContract(options.evePackage);
  const nodeEngine = pinnedNodeEngineMajor(evePackage.nodeEngine);
  const dependencies: Record<string, string> = {
    ...WEB_APP_TEMPLATE_PACKAGE_JSON.dependencies,
    ai: resolveVersionToken("aiPackageVersion", options.aiPackageVersion),
    eve: formatEveDependencySpecifier(evePackage.version),
    next: resolveVersionToken("nextPackageVersion", options.nextPackageVersion),
    react: resolveVersionToken("reactPackageVersion", options.reactPackageVersion),
    "react-dom": resolveVersionToken("reactDomPackageVersion", options.reactDomPackageVersion),
    streamdown: resolveVersionToken("streamdownPackageVersion", options.streamdownPackageVersion),
    zod: resolveVersionToken("zodPackageVersion", options.zodPackageVersion),
  };
  if (authentication === "sign-in-with-vercel") {
    dependencies["@opentelemetry/api"] = "1.9.0";
    dependencies["better-auth"] = resolveVersionToken(
      "betterAuthPackageVersion",
      options.betterAuthPackageVersion,
    );
  }
  const devDependencies = {
    ...WEB_APP_TEMPLATE_PACKAGE_JSON.devDependencies,
    "@types/node": nodeEngine,
    "@types/react": resolveVersionToken(
      "typesReactPackageVersion",
      options.typesReactPackageVersion,
    ),
    "@types/react-dom": resolveVersionToken(
      "typesReactDomPackageVersion",
      options.typesReactDomPackageVersion,
    ),
    typescript: resolveVersionToken("typescriptPackageVersion", DEFAULT_TYPESCRIPT_PACKAGE_VERSION),
  } satisfies Record<string, string>;
  const scripts = WEB_APP_TEMPLATE_PACKAGE_JSON.scripts;

  const workspaceMember = isPackageManagerWorkspaceMember(packageManager, workspaceProbeRoot);
  const packageJsonPatch: PackageJsonPatch = { scripts };
  if (includeDependencies) {
    packageJsonPatch.dependencies = dependencies;
    packageJsonPatch.devDependencies = devDependencies;
  }
  if (!workspaceMember) {
    packageJsonPatch.nodeEngineRequirement = evePackage.nodeEngine;
  }
  await patchPackageJson(packageJsonPath, packageJsonPatch);
  await patchWorkspaceRootPackageJson(packageManager, workspaceProbeRoot, {
    nodeEngineRequirement: evePackage.nodeEngine,
    onWorkspaceRootMutation,
  });

  return [
    {
      path: packageJsonPath,
      dependencies: includeDependencies ? Object.keys(dependencies) : [],
      devDependencies: includeDependencies ? Object.keys(devDependencies) : [],
      scripts: Object.keys(scripts),
    },
  ];
}

function renderWebAppTemplate(content: string, appName: string): string {
  return content
    .replaceAll("__EVE_INIT_APP_NAME__", appName)
    .replaceAll("__EVE_INIT_WITH_EVE_OPTIONS__", "");
}

async function ensureWebVercelJson(filePath: string): Promise<"skipped" | "written"> {
  if (await pathExists(filePath)) {
    return "skipped";
  }

  await writeTextFile(
    filePath,
    `${JSON.stringify({ $schema: WEB_VERCEL_JSON_SCHEMA }, null, 2)}\n`,
    {
      force: true,
    },
  );
  return "written";
}

export async function ensureWebChannel(
  options: Omit<EnsureChannelOptions, "kind"> & {
    kind: "web";
    isNextJsProject?: (projectRoot: string) => Promise<boolean>;
  },
): Promise<WebChannelMutationResult> {
  const packageJsonPath = join(options.projectRoot, "package.json");
  const webEntryPath = join(options.projectRoot, "app/page.tsx");
  const webEntryAlreadyExists = await pathExists(webEntryPath);
  if (
    !options.force &&
    !options.skipDependencyMutation &&
    options.isNextJsProject !== undefined &&
    (await options.isNextJsProject(options.projectRoot))
  ) {
    return {
      kind: "web",
      action: "skipped",
      skipReason: "nextjs-project",
      filesWritten: [],
      filesSkipped: [packageJsonPath],
      packageJsonUpdated: [],
    };
  }

  const webPackageVersions = resolveWebPackageVersions(options.webPackageVersions);
  const packageManager = options.packageManager ?? "pnpm";
  const workspaceProbeRoot = resolve(options.workspaceProbeDirectory ?? options.projectRoot);
  const packageJsonMutations = await patchWebPackageJson(
    options.projectRoot,
    packageManager,
    workspaceProbeRoot,
    webPackageVersions,
    options.onWorkspaceRootMutation,
    !options.skipDependencyMutation,
    options.webAuthentication,
  );
  const filesWritten: string[] = [];
  const filesOverwritten: string[] = [];
  const filesSkipped: string[] = [];
  const appName = basename(resolve(options.projectRoot));
  const configureVercelServices = options.configureVercelServices ?? true;

  if (configureVercelServices) {
    const vercelJsonPath = join(options.projectRoot, WEB_VERCEL_JSON_PATH);
    const vercelJsonResult = await ensureWebVercelJson(vercelJsonPath);
    if (vercelJsonResult === "written") {
      filesWritten.push(vercelJsonPath);
    } else {
      filesSkipped.push(vercelJsonPath);
    }
  }

  const packageManagerConfiguration = await applyPackageManagerWorkspaceConfiguration({
    packageManager,
    projectRoot: options.projectRoot,
    workspaceProbeRoot,
    onWorkspaceRootMutation: options.onWorkspaceRootMutation,
  });
  filesWritten.push(...packageManagerConfiguration.filesWritten);
  filesSkipped.push(...packageManagerConfiguration.filesSkipped);

  if (!options.skipDependencyMutation) {
    const channelTemplate = WEB_CHANNEL_TEMPLATES[options.webAuthentication ?? "default"];
    const templateFiles = {
      ...WEB_APP_TEMPLATE_FILES,
      ...(options.webAuthentication === "sign-in-with-vercel"
        ? WEB_APP_SIGN_IN_WITH_VERCEL_TEMPLATE_FILES
        : {}),
      [WEB_CHANNEL_PATH]: channelTemplate,
    };
    for (const [relPath, content] of Object.entries(templateFiles)) {
      const filePath = join(options.projectRoot, relPath);
      if (relPath === WEB_CHANNEL_PATH && !options.force && (await pathExists(filePath))) {
        filesSkipped.push(filePath);
        continue;
      }

      const existed = await pathExists(filePath);
      await writeTextFile(filePath, renderWebAppTemplate(content, appName), {
        force: true,
      });
      filesWritten.push(filePath);
      if (existed) {
        filesOverwritten.push(filePath);
      }
    }
  }

  const uniqueFilesWritten = [...new Set(filesWritten)];
  const uniqueFilesSkipped = [...new Set(filesSkipped)].filter(
    (filePath) => !uniqueFilesWritten.includes(filePath),
  );

  const result: WebChannelWrittenResult = {
    kind: "web",
    action: webEntryAlreadyExists ? "overwritten" : "created",
    filesWritten: uniqueFilesWritten,
    filesSkipped: uniqueFilesSkipped,
    packageJsonUpdated: packageJsonMutations,
  };
  if (filesOverwritten.length > 0) {
    result.filesOverwritten = filesOverwritten;
  }
  return result;
}
