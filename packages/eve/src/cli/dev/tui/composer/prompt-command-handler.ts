import {
  applyTuiModelCommand,
  LOGIN_CONNECTION_COMMAND_HINT,
  loginConnectionForCommand,
  type ApplyModelOutcome,
} from "../../tui-setup-actions.js";
import type {
  PromptCommandHandler,
  PromptCommandHandlerContext,
  PromptCommandOutcome,
} from "../contracts.js";
import { isPromptCommandAvailableFor, type PromptCommand } from "./prompt-commands.js";
import { runSetupFlowCommand } from "../setup/run-setup-flow-command.js";
import type { TuiSetupCommandInput, TuiSetupFlows } from "../setup/setup-commands.js";
import type { DevelopmentTuiTarget } from "../target.js";

type ExtensionCommand = Extract<PromptCommand, { type: "extension" }>;

interface PromptCommandHandlerOptions {
  readonly target: DevelopmentTuiTarget;
  readonly applyModel?: (input: { appRoot: string; slug: string }) => Promise<ApplyModelOutcome>;
  readonly modelChangeRefusal?: (appRoot: string) => Promise<string | null>;
  readonly flows?: Partial<TuiSetupFlows>;
}

export function createPromptCommandHandler(
  options: PromptCommandHandlerOptions,
): PromptCommandHandler {
  return {
    async handle(
      command: ExtensionCommand,
      context: PromptCommandHandlerContext,
    ): Promise<PromptCommandOutcome> {
      const { target } = options;
      if (target.kind === "remote" && !isPromptCommandAvailableFor(command.name, "remote")) {
        return {
          message: `/${command.name} needs eve dev running the local server (it is not available when connected to a remote agent).`,
        };
      }

      if (command.name === "model") {
        if (command.argument.length === 0) {
          return { message: "Choose a model from the inline /model suggestions." };
        }
        if (target.kind !== "local") {
          return {
            message:
              "/model needs eve dev running the local server (it is not available when connected to a remote agent).",
          };
        }
        return await applyTuiModelCommand({
          appRoot: target.agentRoot ?? target.workspaceRoot,
          argument: command.argument,
          applyModel: options.applyModel,
          modelChangeRefusal: options.modelChangeRefusal,
        });
      }

      if (command.name === "add" && command.argument.length === 0) {
        return { message: "Choose an integration from the inline /add suggestions." };
      }

      const loginConnection =
        command.name === "login" && command.argument.length > 0
          ? loginConnectionForCommand(command.argument)
          : undefined;
      if (
        command.name === "login" &&
        command.argument.length > 0 &&
        loginConnection === undefined
      ) {
        return {
          message: `Use \`/login ${LOGIN_CONNECTION_COMMAND_HINT}\`.`,
        };
      }

      const flow = context.renderer.setupFlow;
      if (flow === undefined) {
        return { message: `/${command.name} is not supported by this renderer.` };
      }

      const commandInput: Omit<TuiSetupCommandInput, "renderer"> = {
        command: command.name,
        appRoot: target.workspaceRoot,
        withExclusiveTerminal: context.withExclusiveTerminal,
      };
      if (target.agentRoot !== undefined) commandInput.agentRoot = target.agentRoot;
      if (context.initialModelStep !== undefined) {
        commandInput.initialModelStep = context.initialModelStep;
      }
      if (command.name === "add") commandInput.initialRegistryAddress = command.argument;
      if (loginConnection !== undefined) commandInput.initialLoginConnection = loginConnection;
      if (options.flows !== undefined) commandInput.flows = options.flows;
      return await runSetupFlowCommand(flow, commandInput, context.settleOutcome);
    },
  };
}
