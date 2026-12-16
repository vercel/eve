import { runDeployFlow } from "#setup/flows/deploy.js";
import {
  runInstallVercelCliFlow,
  type InstallVercelCliResult,
} from "#setup/flows/install-vercel-cli.js";
import { runLoginFlow } from "#setup/flows/login.js";
import { runModelLogin } from "#setup/flows/model-login.js";
import {
  LOGIN_CONNECTION_COMMAND_HINT,
  LOGIN_CONNECTION_OPTIONS,
  loginConnectionForCommand,
} from "#setup/flows/model-login-options.js";
import type { ApplyModelOutcome } from "#setup/flows/model-source-change.js";
import {
  RegistryFlowFailedError,
  runRegistryFlow,
  type RegistryFlowDeps,
} from "#setup/flows/registry.js";
import type { RegistrySessionResult } from "#setup/flows/registry-session.js";
import { toErrorMessage } from "#shared/errors.js";
import { EXPLICIT_REASONING_LEVELS, type AgentReasoningDefinition } from "#shared/reasoning.js";

export {
  LOGIN_CONNECTION_COMMAND_HINT,
  LOGIN_CONNECTION_OPTIONS,
  loginConnectionForCommand,
  RegistryFlowFailedError,
  runDeployFlow,
  runInstallVercelCliFlow,
  runLoginFlow,
  runModelLogin,
  runRegistryFlow,
  type ApplyModelOutcome,
  type InstallVercelCliResult,
  type RegistryFlowDeps,
  type RegistrySessionResult,
};

const TUI_MODEL_REASONING_USAGE = `Use \`/model provider/model [provider-default|${EXPLICIT_REASONING_LEVELS.join("|")}]\`.`;

function normalizeTuiReasoningArgument(value: string): AgentReasoningDefinition | undefined {
  if (value === "provider-default" || value === "default") return "provider-default";
  if ((EXPLICIT_REASONING_LEVELS as readonly string[]).includes(value)) {
    return value as AgentReasoningDefinition;
  }
  return undefined;
}

export interface TuiModelCommandResult {
  readonly message: string;
  readonly summary?: string;
  readonly failed?: true;
}

function modelFailure(message: string): TuiModelCommandResult {
  return { message, summary: "Couldn't change the model", failed: true };
}

export async function applyTuiModelCommand(input: {
  readonly appRoot: string;
  readonly argument: string;
  readonly applyModel?: (input: { appRoot: string; slug: string }) => Promise<ApplyModelOutcome>;
  readonly modelChangeRefusal?: (appRoot: string) => Promise<string | null>;
}): Promise<TuiModelCommandResult> {
  const usage = modelFailure(TUI_MODEL_REASONING_USAGE);
  try {
    const { modelChangeRefusalForUneditableModel } = await import("#setup/flows/model.js");
    const { changeAgentModel, changeAgentModelSettings } =
      await import("#setup/flows/model-source-change.js");
    const [slug, rawReasoning, ...extra] = input.argument.split(/\s+/u);
    if (slug === undefined || extra.length > 0) return usage;
    const reasoning =
      rawReasoning === undefined ? undefined : normalizeTuiReasoningArgument(rawReasoning);
    if (rawReasoning !== undefined && reasoning === undefined) {
      return usage;
    }
    const checkRefusal = input.modelChangeRefusal ?? modelChangeRefusalForUneditableModel;
    const refusal = await checkRefusal(input.appRoot);
    if (refusal !== null) return modelFailure(refusal);
    const requested = reasoning === undefined ? slug : `${slug} ${reasoning}`;
    if (reasoning !== undefined) {
      const outcome = await changeAgentModelSettings({
        appRoot: input.appRoot,
        patch: {
          model: { kind: "set", value: slug },
          reasoning:
            reasoning === "provider-default"
              ? { kind: "remove" }
              : { kind: "set", value: reasoning },
          gatewayServiceTier: { kind: "keep" },
        },
      });
      if (outcome.kind === "rejected") return modelFailure(outcome.message);
      return outcome.kind === "unchanged"
        ? { message: "", summary: `Model already set to ${requested}` }
        : { message: "", summary: `Model set to ${requested}` };
    }
    const applyModel = input.applyModel ?? changeAgentModel;
    const outcome = await applyModel({ appRoot: input.appRoot, slug });
    if (outcome.kind === "rejected") return modelFailure(outcome.message);
    return outcome.kind === "unchanged"
      ? { message: "", summary: `Model already set to ${outcome.model}` }
      : { message: "", summary: `Model set to ${outcome.to}` };
  } catch (error) {
    return modelFailure(toErrorMessage(error));
  }
}
