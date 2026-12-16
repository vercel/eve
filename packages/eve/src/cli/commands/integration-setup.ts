import { headlessAsker, interactiveAsker, withAnswers, withPolicy } from "#setup/ask.js";
import { WEB_CHAT_TEAM_REQUIREMENT } from "#setup/integrations/web/auth-options.js";
import { ensureVercelProject } from "#setup/flows/ensure-vercel-project.js";
import { resolveEveProjectContext } from "#internal/project-context.js";
import { createHeadlessPrompter } from "#setup/headless.js";
import { createPrompter, type Prompter } from "#setup/prompter.js";
import { createRegistrySetupClient, type SetupProcess } from "#setup/registry-setup-client.js";
import {
  runIntegrationSetup,
  type IntegrationSetupRunnerDeps,
} from "#setup/integrations/runner.js";

import type { RegistryCommandLogger } from "./registry.js";
import { serializeHeadlessSetupEvent, setupFailureEvent } from "./setup-headless.js";

export interface IntegrationSetupOptions {
  yes?: boolean;
  force?: boolean;
  nonInteractive?: boolean;
  answers?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface IntegrationSetupDependencies {
  createPrompter?: () => Prompter;
  runnerDeps?: IntegrationSetupRunnerDeps;
  setupProcess?: SetupProcess;
}

const defaultIntegrationSetupDependencies: IntegrationSetupDependencies = {};

export async function runIntegrationSetupCommand(
  logger: RegistryCommandLogger,
  appRoot: string,
  kind: string,
  options: IntegrationSetupOptions = {},
  dependencies: IntegrationSetupDependencies = defaultIntegrationSetupDependencies,
): Promise<void> {
  const client = createRegistrySetupClient({
    process: dependencies.setupProcess,
    signal: options.signal,
  });
  try {
    const nonInteractive = options.nonInteractive === true;
    const projectRoot = (await resolveEveProjectContext(appRoot)).environmentRoot;
    const prompter =
      client?.prompter ??
      dependencies.createPrompter?.() ??
      (nonInteractive ? createHeadlessPrompter(() => {}) : createPrompter());
    const base = nonInteractive ? headlessAsker() : interactiveAsker(prompter);
    const policy = options.yes ? withPolicy("assume")(base) : base;
    const asker = withAnswers(options.answers ?? {})(policy);
    const result = await runIntegrationSetup(
      kind,
      {
        appRoot,
        projectRoot,
        prompter,
        asker,
        force: options.force,
        resolveVercelProject: nonInteractive
          ? undefined
          : () =>
              ensureVercelProject({
                appRoot: projectRoot,
                teamRequirement: kind === "web" ? WEB_CHAT_TEAM_REQUIREMENT : undefined,
                prompter,
                signal: client?.signal ?? options.signal,
              }),
        signal: client?.signal ?? options.signal,
        beginExternalAction: nonInteractive
          ? (action) => {
              const id = `external-action-${crypto.randomUUID()}`;
              logger.log(
                serializeHeadlessSetupEvent({
                  version: 1,
                  type: "external_action",
                  id,
                  blocking: true,
                  ...action,
                }),
              );
              return {
                complete() {
                  logger.log(
                    serializeHeadlessSetupEvent({
                      version: 1,
                      type: "external_action_resolved",
                      id,
                    }),
                  );
                },
              };
            }
          : undefined,
      },
      dependencies.runnerDeps,
    );
    if (result.kind === "cancelled") {
      client?.cancel();
      if (process.env.EVE_SETUP === "1") process.exitCode = 130;
      else if (nonInteractive)
        logger.error(serializeHeadlessSetupEvent({ version: 1, type: "cancelled", item: kind }));
      return;
    }
    prompter.outro("Integration set up.");
    client?.complete(result.completion);
    if (nonInteractive && client === undefined) {
      logger.log(serializeHeadlessSetupEvent({ version: 1, type: "completed", item: kind }));
    }
  } catch (error) {
    client?.fail(error);
    if (client !== undefined) return;
    if (options.nonInteractive) {
      const failure = setupFailureEvent(error, {
        kind: "integration",
        item: kind,
        command: `eve integration setup ${kind}`,
      });
      logger.error(serializeHeadlessSetupEvent(failure.event));
      process.exitCode = failure.exitCode;
      return;
    }
    logger.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
