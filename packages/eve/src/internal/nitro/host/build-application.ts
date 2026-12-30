import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { build as buildNitro, copyPublicAssets, prepare, prerender } from "nitro/builder";
import type { Nitro } from "nitro/types";

import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { isVercelEnvironment } from "#shared/vercel-environment.js";
import {
  createApplicationBuildWorkspace,
  removeApplicationBuildWorkspace,
  type ApplicationBuildWorkspace,
} from "#internal/nitro/host/build-workspace.js";
import {
  ApplicationBuildProfiler,
  createApplicationBuildProfile,
  measureApplicationBuildOutput,
  writeApplicationBuildProfile,
} from "#internal/nitro/host/build-profile.js";
import {
  publishApplicationBuildArtifacts,
  RecoverablePublicationError,
} from "#internal/application/output-publication.js";
import { stageProductionCompilerArtifacts } from "#internal/nitro/host/production-compiler-artifacts.js";
import { stageBuildDeploymentId } from "#internal/nitro/host/stage-build-deployment-id.js";
import { createHostNitro } from "#internal/nitro/host/create-host-nitro.js";
import { createHostSpec } from "#internal/nitro/host/host-spec.js";
import {
  isForwardedVercelServiceRoute,
  normalizeVercelServiceOutput,
  stageVercelSandboxTemplates,
} from "#internal/nitro/host/vercel-output.js";
import { emitVercelAgentSummary } from "#internal/nitro/host/build-vercel-agent-summary.js";
import { emitConnectManifest } from "#internal/external-resources.js";
import { tryReadExtensionBuildConfig } from "#internal/nitro/host/build-extension.js";
import { copyHostMiddlewareFunctions } from "#internal/nitro/host/copy-host-middleware.js";
import {
  prepareProductionApplicationHost,
  refreshProductionCompiledArtifacts,
} from "#internal/nitro/host/prepare-application-host.js";
import { createProductionNitroArtifactsConfig } from "#internal/nitro/host/artifacts-config.js";
import { runVercelBuildPrewarm } from "#internal/nitro/host/vercel-build-prewarm.js";
import { prewarmAppSandboxes } from "#sandbox/prewarm.js";
import type {
  ApplicationBuildOptions,
  PreparedApplicationHost,
} from "#internal/nitro/host/types.js";
import { findClosestVercelOutputDirectory } from "#shared/vercel-output-directory.js";
import { toErrorMessage } from "#shared/errors.js";
import { resolveDiscoveryProject } from "#discover/project.js";
import { resolveEveServicePrefixByRoot } from "#framework/adapters/vercel/vercel-service-config-operations.js";
import { parseVercelServicesConfig } from "#framework/adapters/vercel/vercel-services-config.js";
import { createDiskRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { isObject } from "#shared/guards.js";
import { EVE_ROUTE_PREFIX } from "#protocol/routes.js";
import { normalizePublicRoutePrefix } from "#shared/public-route-prefix.js";
import { isPathInsideOrEqual } from "#shared/path-inside.js";

function trimTrailingSlash(path: string): string {
  return path.replace(/[\\/]+$/, "");
}

async function measureBuildPhase<T>(
  profiler: ApplicationBuildProfiler | undefined,
  name: string,
  operation: () => T | Promise<T>,
): Promise<T> {
  return profiler === undefined ? operation() : profiler.measure(name, operation);
}

function assertProfileOutputOutsideBuildOutput(
  profileOutputPath: string | undefined,
  outputDirectory: string,
): void {
  if (profileOutputPath !== undefined && isPathInsideOrEqual(profileOutputPath, outputDirectory)) {
    throw new Error(
      `Build profile path ${profileOutputPath} must be outside the published output directory ${outputDirectory}.`,
    );
  }
}

async function writeOptionalApplicationBuildProfile(input: {
  readonly deploymentId: string | undefined;
  readonly outputDirectory: string;
  readonly profileOutputPath: string;
  readonly profiler: ApplicationBuildProfiler;
}): Promise<void> {
  try {
    assertProfileOutputOutsideBuildOutput(input.profileOutputPath, input.outputDirectory);
    const timing = input.profiler.finish();
    const output = await measureApplicationBuildOutput(input.outputDirectory);
    await writeApplicationBuildProfile(
      input.profileOutputPath,
      createApplicationBuildProfile({
        deploymentId: input.deploymentId,
        output,
        target: isVercelEnvironment() ? "vercel" : "local",
        timing,
      }),
    );
  } catch (error) {
    console.warn(
      `eve: failed to write optional build profile to ${input.profileOutputPath}; continuing with the published build output: ${toErrorMessage(error)}`,
    );
  }
}

async function resolveEveServicePrefixForVercelFunctionOutput(
  appRoot: string,
  agentRoot: string,
): Promise<string | undefined> {
  const appRoots = Array.from(new Set([resolve(appRoot), resolve(agentRoot)]));
  const outputDirectory = await findClosestVercelOutputDirectory(appRoot);

  if (outputDirectory !== undefined) {
    try {
      const configPath = join(outputDirectory, "config.json");
      const config = parseVercelServicesConfig(
        JSON.parse(await readFile(configPath, "utf8")) as unknown,
        configPath,
      );
      const servicePrefix = resolveEveServicePrefixByRoot({
        appRoots,
        configRoot: await resolveVercelOutputConfigRoot(outputDirectory),
        config,
      });

      if (servicePrefix !== undefined) {
        return servicePrefix;
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
  }

  let currentDir = appRoot;

  while (true) {
    for (const configPath of [
      join(currentDir, "vercel.json"),
      join(currentDir, ".vercel", "output", "config.json"),
    ]) {
      try {
        const config = parseVercelServicesConfig(
          JSON.parse(await readFile(configPath, "utf8")) as unknown,
          configPath,
        );
        const configRoot = configPath.endsWith("vercel.json")
          ? currentDir
          : await resolveVercelOutputConfigRoot(dirname(configPath));

        const servicePrefix = resolveEveServicePrefixByRoot({
          appRoots,
          configRoot,
          config,
        });

        if (servicePrefix !== undefined) {
          return servicePrefix;
        }
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
      }
    }

    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) {
      return undefined;
    }

    currentDir = parentDir;
  }
}

async function resolveVercelOutputConfigRoot(outputDirectory: string): Promise<string> {
  const projectRoot = dirname(dirname(outputDirectory));

  try {
    const projectConfig = JSON.parse(
      await readFile(join(projectRoot, ".vercel", "project.json"), "utf8"),
    ) as unknown;

    if (isObject(projectConfig) && isObject(projectConfig.settings)) {
      const rootDirectory = projectConfig.settings.rootDirectory;
      if (typeof rootDirectory === "string" && rootDirectory.trim().length > 0) {
        return resolve(projectRoot, rootDirectory);
      }
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }

  return projectRoot;
}

async function buildNitroOutput(
  nitro: Nitro,
  profiler: ApplicationBuildProfiler | undefined,
  phasePrefix: string,
): Promise<string> {
  const outputDirectory = trimTrailingSlash(nitro.options.output.dir);

  await measureBuildPhase(profiler, `${phasePrefix}.prepare`, () => prepare(nitro));
  await measureBuildPhase(profiler, `${phasePrefix}.public-assets`, () => copyPublicAssets(nitro));
  await measureBuildPhase(profiler, `${phasePrefix}.prerender`, () => prerender(nitro));
  await measureBuildPhase(profiler, `${phasePrefix}.bundle`, () => buildNitro(nitro));

  return outputDirectory;
}

export async function buildApplication(
  rootDir: string,
  options: ApplicationBuildOptions,
): Promise<string> {
  const profileOutputPath =
    options.profileOutputPath === undefined ? undefined : resolve(options.profileOutputPath);
  const profiler = profileOutputPath === undefined ? undefined : new ApplicationBuildProfiler();

  const extensionBuild = await measureBuildPhase(profiler, "extension.check", () =>
    tryReadExtensionBuildConfig(rootDir),
  );
  if (extensionBuild !== null) {
    throw new Error(
      `Package "${extensionBuild.packageName}" is an eve extension. Run \`eve extension build\` instead of \`eve build\`.`,
    );
  }

  const project = await measureBuildPhase(profiler, "project.resolve", () =>
    resolveDiscoveryProject(rootDir),
  );
  const workspace = await measureBuildPhase(profiler, "workspace.create", () =>
    createApplicationBuildWorkspace(
      project.appRoot,
      options.vercelServiceOutput?.serviceOutputDirectory,
    ),
  );

  let preserveWorkspaceForRecovery = false;
  let built: BuiltApplicationOutput;
  try {
    built = await buildApplicationInWorkspace(workspace, project, options, profiler);
  } catch (error) {
    preserveWorkspaceForRecovery = error instanceof RecoverablePublicationError;
    throw error;
  } finally {
    if (!preserveWorkspaceForRecovery) {
      await measureBuildPhase(profiler, "workspace.remove", () =>
        removeApplicationBuildWorkspace(workspace),
      );
    }
  }

  if (profiler !== undefined && profileOutputPath !== undefined) {
    await writeOptionalApplicationBuildProfile({
      deploymentId: built.deploymentId,
      outputDirectory: built.outputDirectory,
      profileOutputPath,
      profiler,
    });
  }

  return built.outputDirectory;
}

interface BuiltApplicationOutput {
  readonly deploymentId: string | undefined;
  readonly outputDirectory: string;
}

async function buildApplicationInWorkspace(
  workspace: ApplicationBuildWorkspace,
  project: { readonly agentRoot: string; readonly appRoot: string },
  options: ApplicationBuildOptions,
  profiler: ApplicationBuildProfiler | undefined,
): Promise<BuiltApplicationOutput> {
  const isVercelBuild = isVercelEnvironment();

  const servicePrefix = isVercelBuild
    ? await measureBuildPhase(profiler, "vercel.service-prefix.resolve", () =>
        resolveEveServicePrefixForVercelFunctionOutput(project.appRoot, project.agentRoot),
      )
    : undefined;
  const normalizedServicePrefix = normalizePublicRoutePrefix(servicePrefix);
  const inferredPublicRoutePrefix =
    normalizedServicePrefix === EVE_ROUTE_PREFIX ? undefined : normalizedServicePrefix;
  if (
    options.publicRoutePrefix !== undefined &&
    inferredPublicRoutePrefix !== undefined &&
    options.publicRoutePrefix !== inferredPublicRoutePrefix
  ) {
    throw new Error(
      `EVE_PUBLIC_ROUTE_PREFIX ${JSON.stringify(options.publicRoutePrefix)} conflicts with the configured Vercel service prefix ${JSON.stringify(servicePrefix)}.`,
    );
  }
  const publicRoutePrefix = options.publicRoutePrefix ?? inferredPublicRoutePrefix;
  const preparedHost = await measureBuildPhase(profiler, "host.prepare", () =>
    prepareProductionApplicationHost(workspace, {
      ...(publicRoutePrefix !== undefined && { publicRoutePrefix }),
      ...(options.workspaceMember !== undefined && { workspaceMember: options.workspaceMember }),
    }),
  );
  const vercelService = servicePrefix !== undefined || options.vercelServiceOutput !== undefined;
  if (vercelService) {
    warnUnreachableVercelServiceChannelRoutes(preparedHost.compileResult.hostMetadata);
  }
  const sandboxScope = createProductionNitroArtifactsConfig(workspace.appRoot).sandboxScope;
  const spec = createHostSpec(
    preparedHost,
    {
      preset: isVercelBuild ? "vercel" : undefined,
      publicRoutePrefix,
      vercelService,
      workspaceMember: options.workspaceMember,
    },
    { buildDir: workspace.nitro.buildDir, outputDir: workspace.publication.output.stagedDir },
  );
  const nitro = await measureBuildPhase(profiler, "nitro.create", () => createHostNitro(spec));

  try {
    const compiledArtifactsSource = options.skipSandboxPrewarm
      ? undefined
      : createDiskRuntimeCompiledArtifactsSource(workspace.compiler.rootDir, {
          sandboxAppRoot: preparedHost.appRoot,
          sandboxScope,
        });
    if (compiledArtifactsSource !== undefined) {
      const prewarmInput = {
        agentConfig: preparedHost.compileResult.agentConfig,
        appRoot: preparedHost.appRoot,
        compiledArtifactsSource,
        hostMetadata: preparedHost.compileResult.hostMetadata,
        log(message: string) {
          console.log(message);
        },
        moduleGraph: preparedHost.moduleGraph,
      };
      await measureBuildPhase(profiler, "sandbox.prewarm", async () => {
        if (isVercelBuild) {
          await runVercelBuildPrewarm(prewarmInput);
        } else {
          await prewarmAppSandboxes(prewarmInput);
        }
      });
      await refreshProductionCompiledArtifacts(
        preparedHost,
        workspace.host.artifactsDir,
        spec.agentId,
      );
    }
    await buildNitroOutput(nitro, profiler, "nitro");
    if (servicePrefix !== undefined) {
      await measureBuildPhase(profiler, "vercel.functions.normalize", () =>
        normalizeVercelServiceOutput(workspace.publication.output.stagedDir, spec.routes),
      );
    }
    if (isVercelBuild && compiledArtifactsSource !== undefined) {
      await measureBuildPhase(profiler, "vercel.sandbox-templates.stage", () =>
        stageVercelSandboxTemplates({
          appRoot: preparedHost.appRoot,
          compiledArtifactsSource,
          outputDir: workspace.publication.output.stagedDir,
        }),
      );
    }
    const vercelServiceOutput = options.vercelServiceOutput;
    if (vercelServiceOutput !== undefined) {
      await measureBuildPhase(profiler, "vercel.host-middleware.copy", () =>
        copyHostMiddlewareFunctions({
          hostOutputDirectory: vercelServiceOutput.hostOutputDirectory,
          serviceOutputDirectory: workspace.publication.output.stagedDir,
        }),
      );
    }
    await measureBuildPhase(profiler, "agent-summary.emit", () =>
      emitVercelAgentSummary({
        agentConfig: preparedHost.compileResult.agentConfig,
        hostMetadata: preparedHost.compileResult.hostMetadata,
        outputPath: workspace.publication.summary.stagedPath,
        publicRoutePrefix,
      }),
    );
    await measureBuildPhase(profiler, "connect-manifest.emit", () =>
      emitConnectManifest({
        agentConfig: preparedHost.compileResult.agentConfig,
        appRoot: preparedHost.appRoot,
        generatorVersion: resolveInstalledPackageInfo().version,
        outputDirectory: workspace.publication.output.stagedDir,
        publicRoutePrefix,
      }),
    );
    if (!isVercelBuild) {
      await measureBuildPhase(profiler, "compiler-artifacts.stage", () =>
        stageProductionCompilerArtifacts({
          compilerArtifactsRoot: workspace.compiler.artifactsDir,
          outputDir: workspace.publication.output.stagedDir,
        }),
      );
    }
  } finally {
    await measureBuildPhase(profiler, "nitro.close", () => nitro.close());
  }

  const deploymentId =
    nitro.options.preset === "node-server"
      ? await measureBuildPhase(profiler, "id.compute", () =>
          stageBuildDeploymentId(workspace.publication.output.stagedDir),
        )
      : undefined;

  await measureBuildPhase(profiler, "output.publish", () =>
    publishCompletedApplicationBuild(workspace),
  );
  return { deploymentId, outputDirectory: workspace.publication.output.finalDir };
}

async function publishCompletedApplicationBuild(
  workspace: ApplicationBuildWorkspace,
): Promise<void> {
  await publishApplicationBuildArtifacts({
    appRoot: workspace.appRoot,
    finalOutputDir: workspace.publication.output.finalDir,
    finalSummaryPath: workspace.publication.summary.finalPath,
    scratchDir: workspace.rootDir,
    stagedOutputDir: workspace.publication.output.stagedDir,
    stagedSummaryPath: workspace.publication.summary.stagedPath,
  });
}

function warnUnreachableVercelServiceChannelRoutes(
  hostMetadata: PreparedApplicationHost["compileResult"]["hostMetadata"],
): void {
  const rootNode = hostMetadata.nodes["__root__"]!;
  const effective = rootNode.channelRoutes.effective;
  const effectiveBySourceAndMethod = new Set(
    effective.map((route) => `${route.sourceId}\0${route.method}\0${route.urlPath}`),
  );
  const unreachable = effective.filter((route) => {
    const binding = rootNode.bindings[route.sourceId];
    if (binding?.owner.kind === "framework") return false;
    if (isForwardedVercelServiceRoute(route.urlPath)) return false;
    const prefixed = `${EVE_ROUTE_PREFIX}${route.urlPath.startsWith("/") ? route.urlPath : `/${route.urlPath}`}`;
    if (effectiveBySourceAndMethod.has(`${route.sourceId}\0${route.method}\0${prefixed}`)) {
      return false;
    }
    return true;
  });
  for (const route of unreachable) {
    console.warn(
      `[eve:build] Channel route ${route.method} ${route.urlPath} (from "${route.logicalPath}") is outside ${EVE_ROUTE_PREFIX}/* and won't be reached through a Vercel service or eve/next. Move it under ${EVE_ROUTE_PREFIX}/<namespace>/* so eve forwards it automatically.`,
    );
  }
}
