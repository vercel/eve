import { text } from "#setup/ask.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";
import { runVercel, runVercelCaptureStdout } from "#setup/primitives/run-vercel.js";
import { writeTextFile } from "#setup/scaffold/files.js";

import { applyChannelScaffold, renderConnectChannel } from "../shared/recipe.js";
import {
  defineSetupIntegration,
  type SetupApplyContext,
  type SetupPrepareContext,
} from "../types.js";
import { provisionTeamsConnector } from "./connect.js";

export interface TeamsSetupDeps {
  provisionConnector: typeof provisionTeamsConnector;
  runVercel: typeof runVercel;
  runVercelCaptureStdout: typeof runVercelCaptureStdout;
  writeTextFile: typeof writeTextFile;
}

const defaultDeps: TeamsSetupDeps = {
  provisionConnector: provisionTeamsConnector,
  runVercel,
  runVercelCaptureStdout,
  writeTextFile,
};

interface TeamsSetupPlan {
  name: string;
  project: VercelProjectReference;
}

export async function prepareTeamsSetup(context: SetupPrepareContext): Promise<TeamsSetupPlan> {
  const name = await context.asker.ask(
    text({
      key: "teams.bot-name",
      message: "Microsoft Teams bot name",
      detected: "eve agent",
      required: true,
      validate: (value) => (value.trim().length === 0 ? "A bot name is required." : null),
    }),
  );
  return { name: name.trim(), project: await context.resolveVercelProject("Microsoft Teams") };
}

export async function applyTeamsSetup(
  plan: TeamsSetupPlan,
  context: SetupApplyContext,
  deps: TeamsSetupDeps = defaultDeps,
) {
  const connector = await deps.provisionConnector({
    ...plan,
    slug: plan.name,
    log: context.presenter.log,
    projectRoot: context.projectRoot,
    signal: context.signal,
    deps,
  });
  return applyChannelScaffold(context, {
    channelFile: "agent/channels/teams.ts",
    content: renderConnectChannel({
      channelName: "teamsChannel",
      channelModule: "teams",
      credentialsFn: "connectTeamsCredentials",
      uid: connector.uid,
    }),
    successMessage: "Scaffolded channel: teams",
    nextSteps: [
      "Deploy the agent.",
      "Mention the bot in a channel, or send it a message in a personal chat.",
    ],
    writeFile: deps.writeTextFile,
  });
}

export const TEAMS_SETUP = defineSetupIntegration({
  kind: "teams",
  label: "Microsoft Teams",
  hint: "Managed Teams bot with Vercel Connect",
  prepare: prepareTeamsSetup,
  apply: applyTeamsSetup,
});
