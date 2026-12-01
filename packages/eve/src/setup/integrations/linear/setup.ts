import { select, text } from "#setup/ask.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";
import { writeTextFile } from "#setup/scaffold/files.js";
import { deriveSlackConnectorSlug, normalizeSlackConnectorSlug } from "#setup/scaffold/index.js";
import { WizardCancelledError } from "#setup/step.js";

import { applyChannelScaffold, askConnectorSlug, renderConnectChannel } from "../shared/recipe.js";
import {
  defineSetupIntegration,
  type SetupApplyContext,
  type SetupPrepareContext,
} from "../types.js";
import {
  attachLinearConnector,
  findLinearConnector,
  provisionLinearConnector,
  type LinearConnectorRef,
} from "./connect.js";

export interface LinearSetupDeps {
  attachConnector: typeof attachLinearConnector;
  deriveConnectorSlug: typeof deriveSlackConnectorSlug;
  findConnector: typeof findLinearConnector;
  provisionConnector: typeof provisionLinearConnector;
  writeTextFile: typeof writeTextFile;
}

const defaultDeps: LinearSetupDeps = {
  attachConnector: attachLinearConnector,
  deriveConnectorSlug: deriveSlackConnectorSlug,
  findConnector: findLinearConnector,
  provisionConnector: provisionLinearConnector,
  writeTextFile,
};

export function linearSafeConnectorSlug(slug: string): string {
  return normalizeSlackConnectorSlug(
    slug.replaceAll(/linear/gi, "").replace(/[-_]{2,}/g, "-") || "agent",
  );
}

interface LinearSetupPlan {
  connector: { kind: "reuse"; connector: LinearConnectorRef } | { kind: "create"; slug: string };
  project: VercelProjectReference;
}

export async function prepareLinearSetup(
  context: SetupPrepareContext,
  deps: LinearSetupDeps = defaultDeps,
): Promise<LinearSetupPlan> {
  const project = await context.resolveVercelProject("Linear");
  const slug = await askConnectorSlug(context, {
    key: "linear.connector-name",
    message: "Name your Linear agent",
    transform: linearSafeConnectorSlug,
    deriveSlug: deps.deriveConnectorSlug,
    validate: (v) => (v.trim().length === 0 ? "A Linear agent name is required." : null),
  });
  const existing = await deps.findConnector({
    project,
    projectRoot: context.projectRoot,
    slug,
    signal: context.signal,
  });
  if (existing === undefined) return { project, connector: { kind: "create", slug } };
  const choice = await context.asker.ask(
    select({
      key: "linear.existing-connector",
      message: `A Linear connector named "${slug}" already exists. What would you like to do?`,
      options: [
        { id: "reuse", label: "Reuse existing connector", value: "reuse" as const },
        { id: "new", label: "Create a new connector", value: "new" as const },
        { id: "exit", label: "Exit setup", value: "exit" as const },
      ],
      recommended: "reuse" as const,
    }),
  );
  if (choice === "exit") throw new WizardCancelledError();
  if (choice === "reuse") return { project, connector: { kind: "reuse", connector: existing } };
  const newSlug = linearSafeConnectorSlug(
    await context.asker.ask(
      text({
        key: "linear.new-connector-name",
        message: "Name the new Linear agent",
        recommended: `${slug}-2`,
        validate: (v) => (v.trim().length === 0 ? "A Linear agent name is required." : null),
      }),
    ),
  );
  return { project, connector: { kind: "create", slug: newSlug } };
}

export async function applyLinearSetup(
  plan: LinearSetupPlan,
  context: SetupApplyContext,
  deps: LinearSetupDeps = defaultDeps,
) {
  const base = {
    log: context.presenter.log,
    project: plan.project,
    projectRoot: context.projectRoot,
    signal: context.signal,
  };
  const connector =
    plan.connector.kind === "reuse"
      ? (await deps.attachConnector({ ...base, connector: plan.connector.connector }),
        plan.connector.connector)
      : await deps.provisionConnector({ ...base, slug: plan.connector.slug });
  return applyChannelScaffold(context, {
    channelFile: "agent/channels/linear.ts",
    content: renderConnectChannel({
      channelName: "linearChannel",
      channelModule: "linear",
      credentialsFn: "connectLinearCredentials",
      uid: connector.uid,
    }),
    nextSteps: [
      "Deploy the agent, then open the Linear app in Vercel Connect and install it in the workspace where you want to delegate issues and comments.",
      "Delegate an issue or mention the agent in an Agent Session to start a conversation.",
    ],
    writeFile: deps.writeTextFile,
  });
}

export const LINEAR_SETUP = defineSetupIntegration({
  kind: "linear",
  label: "Linear Agent",
  hint: "Delegate Linear issues and comments",
  prepare: prepareLinearSetup,
  apply: applyLinearSetup,
});
