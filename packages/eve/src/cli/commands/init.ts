import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

import pc from "#compiled/picocolors/index.js";

import { isCodingAgentLaunch } from "#cli/agent-detection.js";
import { EVE_INIT_INPUT_ENV, EVE_INIT_QUEUED_INPUT_ENV } from "#cli/dev/command-options.js";
import type {
  EveCliSetupFailureCode,
  EveCliSetupStep,
  EveCliSetupTerminalResult,
} from "#cli/telemetry/index.js";
import { eveCliBanner, EVE_WORDMARK } from "#cli/banner.js";
import { formatElapsed } from "#cli/format-elapsed.js";
import { startCliLiveRow } from "#cli/ui/live-row.js";
import { createLogger, isLogLevelEnabled } from "#context/logging.js";
import { resolveInitAgentSettings } from "#shared/default-agent-model.js";
import type { NodeEngineOverride } from "#setup/node-engine.js";
import {
  detectDefaultPackageManager,
  detectInvokingPackageManager,
  detectPackageManager,
  type PackageManagerKind,
} from "#setup/package-manager.js";
import { pathExists } from "#setup/path-exists.js";
import {
  eveDevArguments,
  packageManagerInstallFailureMessage,
  packageManagerInstallSucceeded,
  resultSucceeded,
  runPackageManagerInstall,
  spawnPackageManager,
  type RunInstallOptions,
} from "#setup/primitives/index.js";
import { addAgentToProject } from "#setup/scaffold/create/add-to-project.js";
import { ensureChannel, scaffoldBaseProject } from "#setup/scaffold/index.js";
import { WizardCancelledError } from "#setup/step.js";
import { validateModelSlug } from "#setup/flows/model-source-change.js";
import {
  isPackageManagerWorkspaceMember,
  type WorkspaceRootMutation,
} from "#setup/scaffold/workspace-root.js";
import type { EvePackageContract } from "#setup/scaffold/create/project.js";

import { initAgentDevHandoff } from "./agent-instructions.js";
import { createInstallDiagnostics, packageManagerInstallFailureCode } from "./init-install.js";
import {
  addAgentsToWorkspace,
  convertScaffoldToAgentWorkspace,
  type InitCliLogger,
  type InitCommandOptions,
} from "./init-agent-workspace.js";
import {
  CURRENT_DIRECTORY_PROJECT_NAME,
  EVE_INIT_PACKAGE_SPEC_ENV,
  formatWorkspaceRootMutationWarning,
  moveDirectoryContents,
  resolveInitEvePackageOverride,
  resolveScaffoldPackageManager,
  uniqueWorkspaceRootMutations,
} from "./init-shared.js";
import { initAgentReadySummary } from "./agent-instructions.js";
import { startGitInitialization, type GitInitialization } from "./init-git.js";
import {
  startInitOnboarding,
  type InitCarriedInput,
  type InitOnboarding,
  type InitOnboardingTelemetry,
} from "./init-onboarding.js";
import { InitTargetError } from "./init-telemetry.js";
import {
  reportExistingProjectChanges,
  type InitResult,
  type PreparedInitProject,
} from "./init-project.js";
import { cleanupFreshInitTarget, workspaceFailureNote } from "./init-recovery.js";
import { scaffoldTemplateProject, parseTemplateSource } from "./init-template.js";
import { hasInteractiveTerminal } from "./preconditions.js";
import { resolveInitTarget } from "./init-target.js";

export type { InitCliLogger, InitCommandOptions } from "./init-agent-workspace.js";

export interface InitCommandDependencies {
  addAgentToProject: typeof addAgentToProject;
  detectDefaultPackageManager?: typeof detectDefaultPackageManager;
  detectInvokingPackageManager: typeof detectInvokingPackageManager;
  detectPackageManager: typeof detectPackageManager;
  ensureChannel: typeof ensureChannel;
  isCodingAgentLaunch: typeof isCodingAgentLaunch;
  now: () => number;
  runPackageManagerInstall: typeof runPackageManagerInstall;
  scaffoldBaseProject: typeof scaffoldBaseProject;
  scaffoldTemplateProject?: typeof scaffoldTemplateProject;
  hasInteractiveTerminal: typeof hasInteractiveTerminal;
  spawnPackageManager: typeof spawnPackageManager;
  startGitInitialization: typeof startGitInitialization;
  startInitOnboarding: typeof startInitOnboarding;
  validateModelSlug: typeof validateModelSlug;
}

const defaultDependencies: InitCommandDependencies = {
  addAgentToProject,
  detectDefaultPackageManager,
  detectInvokingPackageManager,
  detectPackageManager,
  ensureChannel,
  isCodingAgentLaunch,
  now: () => performance.now(),
  runPackageManagerInstall,
  scaffoldBaseProject,
  scaffoldTemplateProject,
  hasInteractiveTerminal,
  spawnPackageManager,
  startGitInitialization,
  startInitOnboarding,
  validateModelSlug,
};

const SHOW_CURSOR = "\x1b[?25h";
export { EVE_INIT_PACKAGE_SPEC_ENV };

const initLog = createLogger("init");

async function addToExistingProject(
  targetPath: string,
  options: InitCommandOptions,
  dependencies: InitCommandDependencies,
  evePackage: EvePackageContract | undefined,
): Promise<{
  configurationFilesChanged: string[];
  dependenciesAdded: string[];
  filesWritten: string[];
  packageManager: PackageManagerKind;
  nodeEngineOverride?: NodeEngineOverride;
}> {
  if (options.channelWebNextjs === true) {
    throw new Error(
      "`--channel-web-nextjs` is not supported when adding an agent to an existing project. " +
        "Run `eve add channel/web` from the project afterwards instead.",
    );
  }

  if (options.model !== undefined) {
    const rejection = await dependencies.validateModelSlug(targetPath, options.model);
    if (rejection !== null) throw new Error(rejection);
  }

  const packageManager = await resolveScaffoldPackageManager(targetPath, dependencies);
  const result = await dependencies.addAgentToProject({
    projectRoot: targetPath,
    ...resolveInitAgentSettings(options),
    packageManager,
    evePackage,
  });
  return {
    configurationFilesChanged: result.configurationFilesChanged,
    dependenciesAdded: result.dependenciesAdded,
    filesWritten: result.filesWritten,
    packageManager,
    nodeEngineOverride: result.nodeEngineOverride,
  };
}

async function scaffoldProject(
  projectPath: string,
  projectName: string,
  createInPlace: boolean,
  packageManager: PackageManagerKind,
  options: InitCommandOptions,
  dependencies: InitCommandDependencies,
  evePackage: EvePackageContract | undefined,
  overwriteExisting: boolean,
): Promise<{ projectPath: string; workspaceRootMutations: WorkspaceRootMutation[] }> {
  const parentPath = resolve(projectPath, "..");
  const populateExistingEmptyDirectory =
    !createInPlace && (await pathExists(projectPath)) && (await readdir(projectPath)).length === 0;
  if (!createInPlace && (await pathExists(projectPath)) && !populateExistingEmptyDirectory) {
    throw new Error(`Cannot create project because "${projectPath}" already exists.`);
  }

  await mkdir(parentPath, { recursive: true });
  const stagingDirectory =
    createInPlace && overwriteExisting ? undefined : await mkdtemp(join(parentPath, ".eve-init-"));
  const workspaceRootMutations: WorkspaceRootMutation[] = [];
  try {
    const scaffoldDirectory = stagingDirectory ?? projectPath;
    if (options.model !== undefined) {
      const rejection = await dependencies.validateModelSlug(scaffoldDirectory, options.model);
      if (rejection !== null) throw new Error(rejection);
    }
    const stagedProjectName =
      stagingDirectory === undefined
        ? CURRENT_DIRECTORY_PROJECT_NAME
        : createInPlace
          ? basename(projectPath)
          : projectName;
    const scaffoldOptions = {
      projectName: stagedProjectName,
      ...resolveInitAgentSettings(options),
      evePackage,
      targetDirectory: scaffoldDirectory,
      overwriteExisting,
      workspaceProbeDirectory: projectPath,
      packageManager,
      onWorkspaceRootMutation: (mutation: WorkspaceRootMutation) => {
        workspaceRootMutations.push(mutation);
      },
    };
    const stagedProjectPath = await dependencies.scaffoldBaseProject(scaffoldOptions);
    if (options.agents !== undefined) {
      await convertScaffoldToAgentWorkspace(stagedProjectPath, options.agents, options);
    }

    if (options.channelWebNextjs === true) {
      await dependencies.ensureChannel({
        projectRoot: stagedProjectPath,
        kind: "web",
        packageManager,
        force: overwriteExisting,
        workspaceProbeDirectory: projectPath,
        configureVercelServices: false,
        onWorkspaceRootMutation: (mutation: WorkspaceRootMutation) => {
          workspaceRootMutations.push(mutation);
        },
      });
    }

    if (stagingDirectory !== undefined) {
      if (createInPlace || populateExistingEmptyDirectory) {
        await moveDirectoryContents(stagedProjectPath, projectPath);
      } else {
        await rename(stagedProjectPath, projectPath);
      }
    }
    return {
      projectPath,
      workspaceRootMutations: uniqueWorkspaceRootMutations(workspaceRootMutations),
    };
  } finally {
    if (stagingDirectory !== undefined) {
      await rm(stagingDirectory, { recursive: true, force: true });
    }
  }
}

type InitTerminalTracker = (
  step: EveCliSetupStep,
  result: EveCliSetupTerminalResult,
  failureCode?: EveCliSetupFailureCode,
) => void;

function assertValidTemplateOptions(options: InitCommandOptions): void {
  if (options.template === undefined) return;
  parseTemplateSource(options.template);
  const incompatible: string[] = [];
  if (options.agents !== undefined) incompatible.push("--agents");
  if (options.model !== undefined) incompatible.push("--model");
  if (options.reasoning !== undefined) incompatible.push("--reasoning");
  if (options.channelWebNextjs === true) incompatible.push("--channel-web-nextjs");
  if (incompatible.length > 0) {
    throw new Error(
      `Cannot combine --template with ${incompatible.join(", ")}. Templates define their own agent configuration.`,
    );
  }
}

async function runInitSteps(input: {
  dependencies: InitCommandDependencies;
  logger: InitCliLogger;
  options: InitCommandOptions;
  parentDirectory: string;
  target: string | undefined;
  agentLaunched: boolean;
  interactive: boolean;
  trackStep?: (step: EveCliSetupStep) => void;
  trackTerminal?: InitTerminalTracker;
  startOnboarding?: (projectPath: string) => Promise<InitOnboarding | undefined>;
}): Promise<InitResult> {
  const {
    agentLaunched,
    dependencies,
    interactive,
    logger,
    options,
    parentDirectory,
    target,
    trackStep,
    trackTerminal,
    startOnboarding,
  } = input;
  const debug = isLogLevelEnabled("debug");
  assertValidTemplateOptions(options);
  const initTarget = await resolveInitTarget({ parentDirectory, target });
  if (options.template !== undefined && initTarget.kind === "existing") {
    throw new Error(
      `Cannot use --template in existing project "${initTarget.projectPath}". Pass a new directory name, such as \`eve init my-agent --template ${options.template}\`.`,
    );
  }
  const evePackage = resolveInitEvePackageOverride();

  const startedAt = dependencies.now();
  const progressOptions = {
    animate: interactive && !agentLaunched && !process.env.CI && process.env.TERM !== "dumb",
    elapsed: true,
    logPhases: true,
  };
  let progress: ReturnType<typeof startCliLiveRow> = startCliLiveRow(logger, progressOptions);
  let onboarding: InitOnboarding | undefined;
  let activeInitStep: EveCliSetupStep = "scaffold";
  let installFailureCode: EveCliSetupFailureCode | undefined;
  try {
    const scaffoldPhase =
      options.template !== undefined
        ? "fetching template"
        : initTarget.kind === "fresh"
          ? "creating agent"
          : "adding agent";
    trackStep?.(activeInitStep);
    progress.update(
      options.template !== undefined
        ? "Fetching template"
        : initTarget.kind === "fresh"
          ? "Creating agent"
          : "Adding agent",
    );
    initLog.debug(scaffoldPhase);
    const agentStartedAt = dependencies.now();
    let project: PreparedInitProject;
    if (initTarget.kind === "fresh") {
      if (options.template !== undefined) {
        const templateScaffolder = dependencies.scaffoldTemplateProject ?? scaffoldTemplateProject;
        let projectPath: string;
        try {
          const result = await templateScaffolder({
            createInPlace: initTarget.createInPlace,
            overwriteExisting: initTarget.overwriteExisting,
            projectName: initTarget.projectName,
            projectPath: initTarget.projectPath,
            template: options.template,
          });
          projectPath = result.projectPath;
        } catch (error) {
          if (initTarget.failurePolicy === "clear") {
            const cleaned = await cleanupFreshInitTarget(
              initTarget.projectPath,
              initTarget.failurePolicy,
              initTarget.preservedEntries,
            );
            const detail = error instanceof Error ? error.message : String(error);
            const cleanup = cleaned
              ? `eve restored "${initTarget.projectPath}" to its original state.`
              : `eve could not completely clean "${initTarget.projectPath}".`;
            throw new Error(`${detail}\n\n${cleanup}`);
          }
          throw error;
        }
        const detected = await dependencies.detectPackageManager(projectPath);
        const packageManager =
          detected.source === "default"
            ? await resolveScaffoldPackageManager(projectPath, dependencies)
            : detected.kind;
        const workspaceMember = isPackageManagerWorkspaceMember(packageManager, projectPath);
        project = {
          failurePolicy: initTarget.failurePolicy,
          kind: "created",
          packageManager,
          preservedTargetEntries: initTarget.preservedEntries,
          projectPath,
          retryCommand: `eve init ${initTarget.projectPath} --template ${options.template}`,
          workspaceMember,
          workspaceRootMutations: [],
        };
      } else {
        const packageManager = await resolveScaffoldPackageManager(
          initTarget.projectPath,
          dependencies,
        );
        const workspaceMember = isPackageManagerWorkspaceMember(
          packageManager,
          initTarget.projectPath,
        );
        let scaffold: Awaited<ReturnType<typeof scaffoldProject>>;
        try {
          scaffold = await scaffoldProject(
            initTarget.projectPath,
            initTarget.projectName,
            initTarget.createInPlace,
            packageManager,
            options,
            dependencies,
            evePackage,
            initTarget.overwriteExisting,
          );
        } catch (error) {
          if (initTarget.failurePolicy === "clear") {
            const cleaned = await cleanupFreshInitTarget(
              initTarget.projectPath,
              initTarget.failurePolicy,
              initTarget.preservedEntries,
            );
            const detail = error instanceof Error ? error.message : String(error);
            const cleanup = cleaned
              ? `eve restored "${initTarget.projectPath}" to its original state.`
              : `eve could not completely clean "${initTarget.projectPath}".`;
            throw new Error(`${detail}\n\n${cleanup}${workspaceFailureNote(workspaceMember)}`);
          }
          if (initTarget.failurePolicy === "remove" && workspaceMember) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(`${detail}${workspaceFailureNote(true)}`);
          }
          throw error;
        }
        project = {
          failurePolicy: initTarget.failurePolicy,
          kind: "created",
          packageManager,
          preservedTargetEntries: initTarget.preservedEntries,
          projectPath: scaffold.projectPath,
          retryCommand: `eve init ${initTarget.projectPath}`,
          workspaceMember,
          workspaceRootMutations: scaffold.workspaceRootMutations,
        };
      }
    } else {
      const addition = await addToExistingProject(
        initTarget.projectPath,
        options,
        dependencies,
        evePackage,
      );
      project =
        addition.nodeEngineOverride === undefined
          ? {
              configurationFilesChanged: addition.configurationFilesChanged,
              dependenciesAdded: addition.dependenciesAdded,
              failurePolicy: "preserve",
              filesWritten: addition.filesWritten,
              kind: "added",
              packageManager: addition.packageManager,
              projectPath: initTarget.projectPath,
            }
          : {
              configurationFilesChanged: addition.configurationFilesChanged,
              dependenciesAdded: addition.dependenciesAdded,
              failurePolicy: "preserve",
              filesWritten: addition.filesWritten,
              kind: "added",
              nodeEngineOverride: addition.nodeEngineOverride,
              packageManager: addition.packageManager,
              projectPath: initTarget.projectPath,
            };
    }
    const agentElapsedMs = dependencies.now() - agentStartedAt;
    initLog.debug(`${scaffoldPhase} done`, { ms: agentElapsedMs });
    if (project.kind === "added") {
      progress.stop();
      reportExistingProjectChanges(logger, project);
      progress = startCliLiveRow(logger, progressOptions);
    }

    let git: GitInitialization | undefined;
    if (project.kind === "created") {
      initLog.debug("starting git repository setup");
      git = dependencies.startGitInitialization(project.projectPath);
    }
    if (project.kind === "created" && startOnboarding !== undefined) {
      progress.stop({ keepOnScreen: true });
      onboarding = await startOnboarding(project.projectPath);
      progress =
        onboarding === undefined
          ? startCliLiveRow(logger, progressOptions)
          : { update: () => undefined, stop: () => undefined };
    }
    activeInitStep = "install_dependencies";
    trackStep?.(activeInitStep);
    progress.update("Installing dependencies", project.packageManager);
    initLog.debug(`installing dependencies with ${project.packageManager}`);
    const installStartedAt = dependencies.now();
    const diagnostics = createInstallDiagnostics();
    const installOptions: RunInstallOptions = {
      autoApprove: true,
      bypassMinimumReleaseAge: true,
      progressDetails: false,
      skipPeerDependencyResolution:
        options.template === undefined &&
        project.kind === "created" &&
        !project.workspaceMember &&
        project.workspaceRootMutations.length === 0,
      onOutput: (line) => {
        diagnostics.append(line.text);
        if (debug) initLog.debug(line.text);
      },
    };
    if (onboarding !== undefined) {
      installOptions.signal = onboarding.interrupted;
      installOptions.nonInteractive = true;
    }
    const installResult = await dependencies
      .runPackageManagerInstall(project.packageManager, project.projectPath, installOptions)
      .finally(() => git?.settled());
    const installElapsedMs = dependencies.now() - installStartedAt;
    if (
      onboarding?.interrupted.aborted === true &&
      !packageManagerInstallSucceeded(installResult)
    ) {
      progress.stop();
      await onboarding.close();
      if (project.failurePolicy === "preserve") {
        logger.log(`Cancelled. The incomplete project is still at "${project.projectPath}".`);
      } else if (
        await cleanupFreshInitTarget(
          project.projectPath,
          project.failurePolicy,
          project.preservedTargetEntries,
        )
      ) {
        logger.log(
          project.failurePolicy === "remove"
            ? `Cancelled. eve removed the incomplete project at "${project.projectPath}".`
            : `Cancelled. eve restored "${project.projectPath}" to its original state.`,
        );
      } else {
        logger.error(
          `eve could not completely clean "${project.projectPath}". Clean it manually before rerunning eve init.`,
        );
      }
      throw new WizardCancelledError();
    }
    if (!packageManagerInstallSucceeded(installResult)) {
      installFailureCode = packageManagerInstallFailureCode(installResult);
      initLog.debug("dependency installation failed", { ms: installElapsedMs });
      progress.stop();
      await onboarding?.close();
      const { lines: failureOutput, truncated } = diagnostics.result();
      if (truncated) logger.error("Earlier install output omitted; showing the final diagnostics.");
      for (const line of failureOutput) logger.error(line);
      if (failureOutput.length === 0) {
        const message = packageManagerInstallFailureMessage(installResult);
        if (message !== undefined) logger.error(message);
      }

      if (project.failurePolicy !== "preserve") {
        const cleaned = await cleanupFreshInitTarget(
          project.projectPath,
          project.failurePolicy,
          project.preservedTargetEntries,
        );
        if (cleaned) {
          const cleanup =
            project.failurePolicy === "remove"
              ? `eve removed the incomplete project at "${project.projectPath}".`
              : `eve restored "${project.projectPath}" to its original state.`;
          const workspaceChanged =
            project.workspaceMember || project.workspaceRootMutations.length > 0;
          throw new Error(
            `Failed to install dependencies.\n\n${cleanup}\n\nResolve the package-manager error above, then retry:\n  ${project.retryCommand}${workspaceFailureNote(workspaceChanged)}`,
          );
        }

        const workspaceChanged =
          project.workspaceMember || project.workspaceRootMutations.length > 0;
        throw new Error(
          `Failed to install dependencies, and eve could not completely clean "${project.projectPath}".\n\nResolve the package-manager error above, then install dependencies with ${project.packageManager} in that directory. Or clean the target manually before rerunning eve init.${workspaceFailureNote(workspaceChanged)}`,
        );
      }

      throw new Error(
        `The eve agent was added, but dependency installation failed.\n\nResolve the package-manager error above, then install dependencies with ${project.packageManager} in "${project.projectPath}".\n\nDo not rerun eve init; the agent is already configured.`,
      );
    }
    initLog.debug("dependencies installed", { ms: installElapsedMs });

    if (project.kind === "created") {
      if (git === undefined) throw new Error("Git setup was not started for the new project.");
      onboarding?.setInstalling(false);
      await onboarding?.finished;
      activeInitStep = "initialize_git";
      trackStep?.(activeInitStep);
      progress.update("Initializing Git");
      initLog.debug("committing git repository");
      const gitResult = await git.commit();
      return {
        ...project,
        elapsedMs: dependencies.now() - startedAt,
        agentLaunched,
        gitResult,
      };
    }

    return {
      ...project,
      elapsedMs: dependencies.now() - startedAt,
      agentLaunched,
    };
  } catch (error) {
    if (onboarding?.interrupted.aborted === true) {
      trackTerminal?.(activeInitStep, "cancelled");
      throw error;
    }
    trackTerminal?.(
      activeInitStep,
      "error",
      activeInitStep === "install_dependencies" ? installFailureCode : undefined,
    );
    throw error;
  } finally {
    progress.stop();
  }
}

export async function runInitCommand(
  logger: InitCliLogger,
  parentDirectory: string,
  target: string | undefined,
  options: InitCommandOptions,
  dependencies: InitCommandDependencies = defaultDependencies,
  trackStep?: (step: EveCliSetupStep) => void,
  trackTerminal?: InitTerminalTracker,
  onboardingTelemetry?: InitOnboardingTelemetry,
): Promise<void> {
  const agentLaunched = await dependencies.isCodingAgentLaunch();
  const interactive = dependencies.hasInteractiveTerminal();
  const startDevelopment = interactive && !agentLaunched && !options.nonInteractive;
  if (interactive && !agentLaunched) logger.log("");

  trackStep?.("resolve_target");
  let result: InitResult;
  let onboarding: InitOnboarding | undefined;
  const startOnboarding = startDevelopment
    ? async (projectPath: string) => {
        onboarding = await dependencies
          .startInitOnboarding({
            projectPath,
            preamble: [initProgressLine(projectPath), ""],
            telemetry: onboardingTelemetry,
          })
          .catch((error: unknown) => {
            initLog.debug("onboarding could not open; eve dev will run it", { error });
            return undefined;
          });
        return onboarding;
      }
    : undefined;
  try {
    assertValidTemplateOptions(options);
    if (
      await addAgentsToWorkspace(
        logger,
        parentDirectory,
        target,
        options,
        dependencies.validateModelSlug,
      )
    ) {
      trackStep?.("handoff");
      trackTerminal?.("handoff", "completed");
      return;
    }

    if (!startDevelopment) logger.log(eveCliBanner());
    result = await runInitSteps({
      agentLaunched,
      interactive,
      dependencies,
      logger,
      options,
      parentDirectory,
      target,
      trackStep,
      trackTerminal,
      startOnboarding,
    });
  } catch (error) {
    await onboarding?.close();
    if (error instanceof WizardCancelledError) {
      if (onboarding?.interrupted.aborted === true) process.exitCode = 130;
      else trackTerminal?.("resolve_target", "cancelled");
      return;
    }
    if (error instanceof InitTargetError) {
      trackTerminal?.("resolve_target", "error", error.failureCode);
    }
    throw error;
  }

  trackStep?.("handoff");
  let carriedInput: InitCarriedInput = {};
  const summary: { readonly text: string; readonly error?: true }[] = [];
  if (result.kind === "created") {
    summary.push({
      text: `${pc.green("✓")} Created an ${EVE_WORDMARK} agent in ${pc.bold(result.projectPath)} ${pc.dim(`in ${formatElapsed(result.elapsedMs)}`)}`,
    });
    for (const mutation of result.workspaceRootMutations) {
      summary.push({ text: pc.yellow(`⚠ ${formatWorkspaceRootMutationWarning(mutation)}`) });
    }
  } else {
    summary.push({
      text: `${pc.green("✓")} Added an ${EVE_WORDMARK} agent to ${pc.bold(result.projectPath)} ${pc.dim(`in ${formatElapsed(result.elapsedMs)}`)}`,
    });
  }

  if (result.kind === "created" && result.gitResult.kind === "failed") {
    summary.push({
      error: true,
      text: pc.yellow(
        `Git initialization failed during ${result.gitResult.stage}: ${result.gitResult.reason}`,
      ),
    });
    if (result.gitResult.stage === "commit") {
      summary.push({
        error: true,
        text: pc.yellow(
          `The eve agent was created successfully. Git repository metadata and staged files were preserved at "${result.projectPath}"; the initial commit is optional.\n\nTo create it later, configure Git identity and run:\n  git -C ${JSON.stringify(result.projectPath)} commit -m "Initial commit from eve"`,
        ),
      });
    }
  }

  let handedOff = false;
  if (onboarding !== undefined) {
    await onboarding.finished;
    if (onboarding.interrupted.aborted) {
      carriedInput = await onboarding.close();
    } else {
      summary.push({ text: "" });
      const rows = summary.flatMap(({ text }) => text.split("\n"));
      carriedInput = await onboarding.close({ rows });
      handedOff = true;
    }
  }
  const interrupted = onboarding?.interrupted.aborted === true;
  if (!handedOff) {
    for (const { text, error } of summary) {
      if (error) logger.error(text);
      else logger.log(text);
    }
  }

  const baseDevArguments = eveDevArguments(result.packageManager);
  const agentDevCommand = [result.packageManager, ...baseDevArguments].join(" ");
  const agentHandoff = initAgentDevHandoff({
    projectPath: result.projectPath,
    devCommand: agentDevCommand,
  });

  if (result.agentLaunched) {
    logger.log(
      initAgentReadySummary(options.model, result.projectPath, {
        workspace: options.agents !== undefined,
      }),
    );
    logger.log(agentHandoff);
    return;
  }

  if (!startDevelopment) {
    logger.log(agentHandoff);
    return;
  }

  if (interrupted) {
    const location =
      result.projectPath === parentDirectory ? "" : `cd ${JSON.stringify(result.projectPath)} && `;
    logger.log(`Cancelled before starting eve dev. To start it: ${location}${agentDevCommand}`);
    trackTerminal?.("handoff", "cancelled");
    process.exitCode = 130;
    return;
  }

  const freshScaffold = result.kind === "created";
  const devArguments = [
    ...(result.packageManager === "pnpm" ? ["--reporter=silent"] : []),
    ...baseDevArguments,
    ...(onboarding !== undefined ? ["--onboarded"] : freshScaffold ? ["--onboard"] : []),
  ];
  if (carriedInput.draft !== undefined) process.env[EVE_INIT_INPUT_ENV] = carriedInput.draft;
  if (carriedInput.queued !== undefined) {
    process.env[EVE_INIT_QUEUED_INPUT_ENV] = JSON.stringify(carriedInput.queued);
  }
  if (!handedOff) logger.log("");
  let devResult: Awaited<ReturnType<typeof dependencies.spawnPackageManager>>;
  try {
    devResult = await dependencies.spawnPackageManager(
      result.packageManager,
      result.projectPath,
      devArguments,
    );
  } finally {
    if (handedOff) process.stdout.write(SHOW_CURSOR);
  }
  if (!resultSucceeded(devResult)) {
    throw new Error(`Development server exited unsuccessfully in "${result.projectPath}".`);
  }
}

function initProgressLine(projectPath: string): string {
  return pc.dim(`○ Creating an eve agent in ${projectPath}`);
}
