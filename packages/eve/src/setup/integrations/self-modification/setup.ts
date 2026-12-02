import { access, readFile, rmdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import { confirm, select, text } from "#setup/ask.js";
import {
  classifySelfModificationConfig,
  connectorName,
  DEPLOYED_SELF_MODIFICATION_CONFIG_PATH,
  defaultSelfModificationSetupOperations,
  directoryError,
  gitRefError,
  LEGACY_SELF_MODIFICATION_CONFIG_PATHS,
  renderSelfModificationConfig,
  repositoryPartError,
  SELF_MODIFICATION_CONFIG_PATH,
  type SelfModificationSetupOperations,
  type SelfModificationSetupValues,
} from "#self-modification/setup.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";
import { ensurePackageDependencies } from "#setup/scaffold/index.js";
import {
  DEFAULT_CONNECT_PACKAGE_VERSION,
  resolveVersionToken,
} from "#setup/scaffold/version-tokens.js";

import { describeIntegrationSetupEnvironment } from "../shared/environment.js";
import { installScaffoldDependencies } from "../shared/scaffold.js";
import {
  defineSetupIntegration,
  type SetupApplyContext,
  type SetupPrepareContext,
} from "../types.js";

export interface SelfModificationApplyDependencies {
  ensurePackageDependencies: typeof ensurePackageDependencies;
  installScaffoldDependencies: typeof installScaffoldDependencies;
}

const defaultApplyDependencies: SelfModificationApplyDependencies = {
  ensurePackageDependencies,
  installScaffoldDependencies,
};

type SelfModificationSetupPlan =
  | { readonly kind: "authored"; readonly removeDuplicateStockMount?: boolean }
  | { readonly kind: "local"; readonly removeDuplicateStockMount?: boolean }
  | {
      readonly kind: "deployed";
      readonly connectorName: string;
      readonly project: VercelProjectReference;
      readonly values: SelfModificationSetupValues;
    };

async function assertCurrentLayout(appRoot: string): Promise<void> {
  try {
    await access(join(appRoot, "agent/subagents/self-modification"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new Error(
    "The legacy agent/subagents/self-modification layout is no longer supported. Preserve any authored changes, remove that directory, and mount eve/extensions/self-modification/local at agent/extensions/self/extension.ts instead.",
  );
}

function validationResult(error: string | undefined): string | null {
  return error ?? null;
}

export async function prepareSelfModificationSetup(
  context: SetupPrepareContext,
  operations: SelfModificationSetupOperations = defaultSelfModificationSetupOperations(
    context.appRoot,
    undefined,
    context.projectRoot,
  ),
): Promise<SelfModificationSetupPlan> {
  await assertCurrentLayout(context.appRoot);
  const existing = await operations.readConfig();
  if (classifySelfModificationConfig(existing) === "authored") {
    context.presenter.note(
      `The existing ${DEPLOYED_SELF_MODIFICATION_CONFIG_PATH} contains authored configuration and was not overwritten.`,
      "Manual update required",
      { tone: "warning" },
    );
    return { kind: "authored" };
  }

  const mode = await context.asker.ask(
    select({
      key: "self-modification-mode",
      message: "How should self-modification be enabled?",
      options: [
        {
          id: "deployed",
          value: "deployed" as const,
          label: "Enable for deployed",
          hint: "Let deployed agents propose source changes through draft pull requests",
        },
        {
          id: "local",
          value: "local" as const,
          label: "Keep local",
          hint: "Only enable source editing during local development",
        },
      ],
      recommended: "local" as const,
      required: true,
    }),
  );
  if (mode === "local") return { kind: "local" };

  const [project, detected, channelNames] = await Promise.all([
    context.resolveVercelProject("self-modification"),
    operations.detectGitRepository(),
    operations.detectChannelNames(),
  ]);
  const owner = await context.asker.ask(
    text({
      key: "self-modification-repository-owner",
      message: "GitHub repository owner",
      detected: detected.owner,
      required: true,
      validate: (value) => validationResult(repositoryPartError(value)),
    }),
  );
  const repo = await context.asker.ask(
    text({
      key: "self-modification-repository-name",
      message: "GitHub repository name",
      detected: detected.repo,
      required: true,
      validate: (value) => validationResult(repositoryPartError(value)),
    }),
  );
  const directory = await context.asker.ask(
    text({
      key: "self-modification-repository-directory",
      message: "Application directory relative to the repository root",
      detected: detected.directory ?? ".",
      required: true,
      validate: (value) => validationResult(directoryError(value)),
    }),
  );
  const branch = await context.asker.ask(
    text({
      key: "self-modification-target-branch",
      message: "Target branch",
      detected: detected.branch ?? "main",
      required: true,
      validate: (value) => validationResult(gitRefError(value)),
    }),
  );
  const name = connectorName(owner, repo);
  const values = {
    branch,
    channelNames,
    connector: `github/${name}`,
    directory,
    repository: `github.com/${owner}/${repo}`,
  };
  context.presenter.note(
    renderSelfModificationConfig(values),
    `Generated ${DEPLOYED_SELF_MODIFICATION_CONFIG_PATH}`,
  );
  context.presenter.note(
    "Vercel Connect will issue short-lived GitHub App credentials restricted to this repository. Install the managed GitHub App and select only this repository. Review, merge, and deployment remain separate operator boundaries.",
    "Security summary",
  );
  const confirmed = await context.asker.ask(
    confirm({
      key: "self-modification-confirm",
      message: "Create or attach this GitHub connector and write this configuration?",
      recommended: false,
      required: true,
    }),
  );
  return confirmed ? { kind: "deployed", connectorName: name, project, values } : { kind: "local" };
}

export async function applySelfModificationSetup(
  plan: SelfModificationSetupPlan,
  context: SetupApplyContext,
  operations: SelfModificationSetupOperations = defaultSelfModificationSetupOperations(
    context.appRoot,
    undefined,
    context.projectRoot,
  ),
  deps: SelfModificationApplyDependencies = defaultApplyDependencies,
) {
  if (plan.kind === "authored") {
    if (plan.removeDuplicateStockMount === true) {
      await removeDuplicateStockSelfMount(context.appRoot);
    }
    return {
      facts: [{ label: "Self-modification", value: "manual configuration update required" }],
    };
  }
  if (plan.kind === "local") {
    if (plan.removeDuplicateStockMount === true) {
      await removeDuplicateStockSelfMount(context.appRoot);
    }
    return { facts: [] };
  }

  const connector = await operations.findOrCreateConnector(plan.connectorName, plan.project);
  await operations.attachConnector(connector, plan.project);
  const packageJsonUpdated = await deps.ensurePackageDependencies({
    dependencies: {
      "@vercel/connect": resolveVersionToken(
        "connectPackageVersion",
        DEFAULT_CONNECT_PACKAGE_VERSION,
      ),
    },
    projectRoot: context.appRoot,
  });
  await deps.installScaffoldDependencies({
    changed: packageJsonUpdated.length > 0,
    log: context.presenter.log,
    projectPath: context.appRoot,
    signal: context.signal,
  });
  await operations.writeConfig(renderSelfModificationConfig({ ...plan.values, connector }));
  context.presenter.log.success(`Updated ${DEPLOYED_SELF_MODIFICATION_CONFIG_PATH}.`);
  context.presenter.nextSteps([
    "Install the managed GitHub App for the configured repository, then deploy or redeploy.",
    `After deployment, try self-modification by running \`eve dev <deployment-url>\` from this linked project. The generated policy admits its Vercel OIDC identity over HTTP; configured channels remain denied until you update \`${DEPLOYED_SELF_MODIFICATION_CONFIG_PATH}\`.`,
  ]);
  return {
    deploymentRequired: true as const,
    facts: [
      { label: "Repository", value: plan.values.repository },
      { label: "Application directory", value: plan.values.directory },
      { label: "Target branch", value: plan.values.branch },
      { label: "Credential", value: connector },
    ],
  };
}

export async function prepareLocalSelfModificationSetup(
  context: SetupPrepareContext,
  operations: SelfModificationSetupOperations = defaultSelfModificationSetupOperations(
    context.appRoot,
    undefined,
    context.projectRoot,
  ),
): Promise<SelfModificationSetupPlan> {
  await assertCurrentLayout(context.appRoot);
  const existing = await operations.readLocalConfig();
  const removeDuplicateStockMount = await hasDuplicateStockSelfMount(context.appRoot);
  if (classifySelfModificationConfig(existing) === "authored") {
    context.presenter.note(
      "The existing local self-modification mount contains authored configuration and was not overwritten.",
      "Manual update required",
      { tone: "warning" },
    );
    return removeDuplicateStockMount
      ? { kind: "authored", removeDuplicateStockMount: true }
      : { kind: "authored" };
  }
  return removeDuplicateStockMount
    ? { kind: "local", removeDuplicateStockMount: true }
    : { kind: "local" };
}

async function hasDuplicateStockSelfMount(appRoot: string): Promise<boolean> {
  const stockPath = join(appRoot, SELF_MODIFICATION_CONFIG_PATH);
  let stockContent: string;
  try {
    stockContent = await readFile(stockPath, "utf8");
  } catch {
    return false;
  }
  if (classifySelfModificationConfig(stockContent) !== "local") return false;
  for (const legacy of LEGACY_SELF_MODIFICATION_CONFIG_PATHS) {
    try {
      await access(join(appRoot, legacy));
      return true;
    } catch {}
  }
  return false;
}

async function removeDuplicateStockSelfMount(appRoot: string): Promise<void> {
  const stockPath = join(appRoot, SELF_MODIFICATION_CONFIG_PATH);
  try {
    await unlink(stockPath);
    await rmdir(dirname(stockPath));
  } catch {}
}

function describeEnvironment(environment: SetupPrepareContext["environment"]): string {
  if (environment.vercel.kind === "available") {
    return describeIntegrationSetupEnvironment(environment);
  }
  switch (environment.vercel.reason) {
    case "logged-out":
      return "No authenticated Vercel account found. Local editing remains available; deployed proposals require Vercel Connect.";
    case "cli-missing":
      return "Vercel CLI not found. Local editing remains available; deployed proposals require Vercel Connect.";
    case "unavailable":
      return "Could not verify the Vercel account. Local editing remains available; deployed proposals require Vercel Connect.";
  }
}

export const SELF_MODIFICATION_SETUP = defineSetupIntegration({
  kind: "self-modification",
  label: "Self-modification",
  hint: "Local source editing is enabled",
  describeEnvironment,
  prepare: prepareLocalSelfModificationSetup,
  apply: applySelfModificationSetup,
});

export const SELF_MODIFICATION_PRODUCTION_SETUP = defineSetupIntegration({
  kind: "self-modification-production",
  label: "Self-modification production",
  hint: "Configure deployed draft pull requests",
  describeEnvironment,
  prepare: prepareSelfModificationSetup,
  apply: applySelfModificationSetup,
});
