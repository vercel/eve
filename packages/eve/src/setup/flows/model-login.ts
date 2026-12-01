import { getVercelOidcToken } from "#compiled/@vercel/oidc/index.js";
import { resolveModelEndpointStatus } from "#internal/resolve-model-endpoint-status.js";
import { classifyModelRouting } from "#internal/classify-model-routing.js";
import type { ConnectedModel } from "#shared/model-connection.js";
import { DEFAULT_AGENT_MODEL_ID } from "#shared/default-agent-model.js";
import { parseChatGptFastModelId } from "#shared/chatgpt-model.js";
import {
  availableDirectModels,
  availableHelperModels,
} from "#internal/model-auth/available-models.js";
import {
  isModelConnection,
  modelKeySecretName,
  readDefaultConnection,
  readVercelSession,
  writeDefaultConnection,
  writeModelSecret,
  type ModelConnectionSelection,
} from "#internal/model-auth/store.js";
import { MODEL_CONNECTION_ENV, resolveModelApiKey } from "#internal/model-auth/transport.js";
import {
  readVercelCliConnection,
  refreshVercelCliConnection,
} from "#internal/model-auth/vercel-cli.js";
import {
  resolveVercelSession,
  validateVercelAccess,
  VERCEL_MODEL_CLIENT_ID,
} from "#internal/model-auth/vercel.js";
import { getDefaultCodexTokenBroker } from "#public/models/openai/chatgpt/token-broker.js";
import { parseModelHelper, MODEL_HELPERS } from "#shared/model-helper.js";
import {
  readProviderSelection,
  readProviderTeamSync,
  readProviderKeySourceSync,
  resolveAvailableProviders,
  writeProviderSelection,
  providerSettingsMatch,
} from "#setup/provider-settings.js";
import type { ProviderSettings } from "#shared/provider-settings.js";
import type { Prompter } from "#setup/prompter.js";
import { WizardCancelledError } from "#setup/step.js";
import { validateGatewayApiKey } from "#setup/validate-gateway-key.js";
import { fetchGatewayCatalog } from "../boxes/select-model.js";
import { inspectApplication } from "#services/inspect-application.js";
import { measureLoginStage, withLoginProgress } from "./model-login-progress.js";
import { changeValidatedAgentModel, readAuthoredModelSelection } from "./model-source-change.js";
import { CONNECTION_OPTIONS } from "./model-login-options.js";
import { ensureChatGptAuth } from "./chatgpt-auth.js";
import { loginVercelModel } from "./vercel-model-login.js";

const ENVIRONMENT_CONNECTIONS = [
  ["AI_GATEWAY_API_KEY", "ai-gateway-key"],
  ["VERCEL_OIDC_TOKEN", "ai-gateway-project"],
  ["OPENAI_API_KEY", "openai"],
  ["ANTHROPIC_API_KEY", "anthropic"],
] as const satisfies readonly (readonly [string, ModelConnectionSelection])[];

export function environmentConnection(
  env: Record<string, string | undefined>,
): ModelConnectionSelection | undefined {
  return ENVIRONMENT_CONNECTIONS.find(([key]) => env[key]?.trim())?.[1];
}

interface LoginModel {
  selection?: string;
  external: boolean;
}

async function readLoginModel(agentRoot: string): Promise<LoginModel> {
  const selection = await readAuthoredModelSelection(agentRoot);
  if (selection !== undefined)
    return { selection, external: parseModelHelper(selection) !== undefined };
  const model = (await inspectApplication(agentRoot)).compiledState?.manifest.config.model;
  return {
    selection:
      model?.routing.kind === "gateway" && model.source === undefined ? model.id : undefined,
    external: model?.routing.kind === "external",
  };
}

function modelSelection(selected: ModelConnectionSelection, model: LoginModel) {
  const helper =
    selected === "chatgpt" || selected === "openai" || selected === "anthropic"
      ? selected
      : undefined;
  const authored = model.selection === undefined ? undefined : parseModelHelper(model.selection);
  const compatible = helper
    ? authored?.helper === helper
    : model.selection !== undefined && !model.external;
  const defaultId = helper ? MODEL_HELPERS[helper].defaultModel : DEFAULT_AGENT_MODEL_ID;
  const currentId = authored?.id ?? model.selection;
  return { helper, compatible, defaultId, needsModels: !compatible || currentId === defaultId };
}

type LoginInput = {
  appRoot: string;
  agentRoot?: string;
  prompter: Prompter;
  automatic?: boolean;
  selected?: ModelConnectionSelection;
  connectionMessage?: string;
  signal?: AbortSignal;
  withConnectionUpdate?(task: () => Promise<void>): Promise<void>;
};

type ModelLoginResult =
  | { kind: "ready"; reload: boolean; model?: ConnectedModel }
  | { kind: "cancelled" };

async function applyConnection(
  input: LoginInput,
  connection: ValidatedModelConnection,
  model: LoginModel,
  models: string[] | undefined,
): Promise<ModelLoginResult> {
  const { appRoot, prompter, signal } = input;
  const { selected, team } = connection;
  const { helper, compatible, defaultId, needsModels } = modelSelection(selected, model);
  let slug: string | undefined;
  if (needsModels) {
    const available =
      connection.availableModels ??
      models ??
      (helper
        ? await withLoginProgress(prompter, "Loading available models…", () =>
            availableHelperModels(helper, signal),
          )
        : []);
    let id = defaultId;
    const catalogId = helper === "chatgpt" ? parseChatGptFastModelId(id).slug : id;
    if (!available.includes(catalogId)) {
      if (available.length === 0)
        throw new Error(
          "No models are available for this connection. Choose another connection with /login.",
        );
      id = await prompter.select({
        message: "Choose an available model",
        search: true,
        options: available.map((id) => ({ value: id, label: id })),
      });
    }
    const next = helper ? MODEL_HELPERS[helper].prefix + id : id;
    if (!compatible || next !== model.selection) slug = next;
  }
  const keyConnection =
    selected === "openai" || selected === "anthropic" || selected === "ai-gateway-key";
  const keySource = !keyConnection
    ? undefined
    : input.automatic
      ? (readProviderKeySourceSync(appRoot) ??
        (environmentConnection(process.env) === selected ? "environment" : "secret"))
      : "secret";
  const settings: ProviderSettings = { selected, ...team, keySource };
  const settingsChanged = !(await providerSettingsMatch(appRoot, settings));
  const save = async () => {
    signal?.throwIfAborted();
    if (slug !== undefined) {
      const outcome = await changeValidatedAgentModel({
        appRoot: input.agentRoot ?? appRoot,
        slug,
      });
      if (outcome.kind === "rejected") throw new Error(outcome.message);
    }
    if (settingsChanged) await writeProviderSelection(appRoot, selected, team, keySource);
    const environment: Record<string, string | undefined> = {
      [MODEL_CONNECTION_ENV]: selected,
      EVE_MODEL_KEY_SOURCE: keySource,
      EVE_MODEL_TEAM: team?.teamId,
      EVE_MODEL_TEAM_NAME: team?.teamName,
    };
    for (const [key, value] of Object.entries(environment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  if (slug !== undefined) {
    await withLoginProgress(prompter, "Loading selected model…", () =>
      measureLoginStage("activation", () =>
        input.withConnectionUpdate ? input.withConnectionUpdate(save) : save(),
      ),
    );
  } else await save();
  if (!input.automatic) await writeDefaultConnection(selected);
  const selection = slug ?? model.selection;
  const id = helper && selection ? parseModelHelper(selection)?.id : selection;
  let connectedModel: ConnectedModel | undefined;
  if (id) {
    const routing = helper
      ? { kind: "external" as const, provider: MODEL_HELPERS[helper].provider }
      : classifyModelRouting(id);
    connectedModel = {
      id,
      routing,
      endpoint: resolveModelEndpointStatus(
        routing,
        {
          apiKey: selected === "ai-gateway-key",
          oidc: selected === "ai-gateway-project",
          account: selected === "vercel" || selected === "vercel-cli",
          team: team?.teamName,
        },
        { state: "ready" },
      ),
    };
  }
  return {
    kind: "ready",
    reload: slug !== undefined && input.withConnectionUpdate === undefined,
    ...(connectedModel && { model: connectedModel }),
  };
}

export async function runModelLogin(input: LoginInput): Promise<ModelLoginResult> {
  const { appRoot, prompter, signal } = input;
  let modelPromise: Promise<LoginModel> | undefined;
  const getModel = () =>
    (modelPromise ??= measureLoginStage("source_inspection", () =>
      readLoginModel(input.agentRoot ?? appRoot),
    ));

  const warnAndReset = (error: unknown, fallback: string): void => {
    modelPromise = undefined;
    signal?.throwIfAborted();
    prompter.log.warning(error instanceof Error ? error.message : fallback);
  };

  const connect = async (
    selected: ModelConnectionSelection,
    automatic: boolean,
  ): Promise<ModelLoginResult | undefined> => {
    const controller = new AbortController();
    const attemptSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const preparation = getModel()
      .then(async (model) => {
        const selection = modelSelection(selected, model);
        const models =
          !selection.helper && selection.needsModels
            ? (await measureLoginStage("gateway_catalog", () => fetchGatewayCatalog(attemptSignal)))
                .filter((model) => model.type === "language")
                .map((model) => model.id)
            : undefined;
        return { model, models };
      })
      .then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
    try {
      const team = readProviderTeamSync(appRoot);
      const connection = await measureLoginStage("authentication", async () =>
        automatic
          ? await withLoginProgress(prompter, "Checking model access…", () =>
              reuseModelConnection(selected, team, attemptSignal),
            )
          : await authenticateModelConnection({ selected, team, prompter, signal: attemptSignal }),
      );
      if (!connection) return undefined;
      const prepared = await withLoginProgress(
        prompter,
        "Loading available models…",
        () => preparation,
      );
      if ("error" in prepared) throw prepared.error;
      return await applyConnection(
        { ...input, automatic, signal: attemptSignal },
        connection,
        prepared.value.model,
        prepared.value.models,
      );
    } finally {
      controller.abort();
    }
  };

  try {
    if (input.automatic) {
      const { model, selected } = await withLoginProgress(
        prompter,
        "Reading saved connection…",
        async () => {
          const [model, existing, available, machineDefault] = await Promise.all([
            getModel(),
            readProviderSelection(appRoot),
            resolveAvailableProviders(appRoot),
            readDefaultConnection(),
          ]);
          const authoredHelper =
            model.selection === undefined ? undefined : parseModelHelper(model.selection)?.helper;
          return {
            model,
            selected:
              existing ??
              authoredHelper ??
              environmentConnection(process.env) ??
              (available.includes("ai-gateway-project") ? "ai-gateway-project" : undefined) ??
              machineDefault ??
              ("vercel-cli" as const),
          };
        },
      );
      if (model.external && model.selection === undefined) return { kind: "ready", reload: false };
      try {
        const result = await connect(selected, true);
        if (result) return result;
      } catch (error) {
        warnAndReset(error, "Could not connect automatically. Retry /login.");
      }
    }
    let selectedFromCommand = input.selected;
    while (true) {
      const selected =
        selectedFromCommand ??
        (await prompter.select({
          message: input.connectionMessage ?? "Choose a connection",
          search: true,
          options: [...CONNECTION_OPTIONS],
        }));
      selectedFromCommand = undefined;
      if (!isModelConnection(selected)) throw new Error("Choose a model connection.");
      try {
        const result = await connect(selected, false);
        if (result) return result;
      } catch (error) {
        if (error instanceof WizardCancelledError) return { kind: "cancelled" };
        warnAndReset(error, "Connection failed. Retry /login.");
      }
    }
  } catch (error) {
    if (error instanceof WizardCancelledError) return { kind: "cancelled" };
    throw error;
  }
}

type Team = { teamId: string; teamName: string };

interface ValidatedModelConnection {
  selected: ModelConnectionSelection;
  team?: Team;
  availableModels?: string[];
}

async function reuseModelConnection(
  selected: ModelConnectionSelection,
  team: Team | undefined,
  signal?: AbortSignal,
): Promise<ValidatedModelConnection | undefined> {
  switch (selected) {
    case "chatgpt":
      return (await getDefaultCodexTokenBroker().refreshState()).kind === "ready"
        ? { selected }
        : undefined;
    case "vercel": {
      if (!(await readVercelSession(VERCEL_MODEL_CLIENT_ID))) return undefined;
      const session = await resolveVercelSession();
      team ??= { teamId: session.teamId, teamName: session.teamName };
      await validateVercelAccess(session.accessToken, team.teamId, signal);
      return { selected, team };
    }
    case "vercel-cli": {
      let cli = await readVercelCliConnection();
      if (!cli) return undefined;
      team ??= { teamId: cli.teamId, teamName: cli.teamId };
      try {
        await validateVercelAccess(cli.token, team.teamId, signal);
      } catch {
        signal?.throwIfAborted();
        await refreshVercelCliConnection();
        cli = await readVercelCliConnection();
        if (!cli) return undefined;
        await validateVercelAccess(cli.token, team.teamId, signal);
      }
      return { selected, team };
    }
    case "ai-gateway-project":
      return (await getVercelOidcToken().catch(() => undefined)) ? { selected } : undefined;
    case "ai-gateway-key": {
      const key = await resolveModelApiKey(selected);
      return (await validateGatewayApiKey(key, signal)).kind === "valid" ? { selected } : undefined;
    }
    case "openai":
    case "anthropic":
      return {
        selected,
        availableModels: await availableDirectModels(
          selected,
          await resolveModelApiKey(selected),
          signal,
        ),
      };
  }
}

async function authenticateModelConnection(input: {
  selected: ModelConnectionSelection;
  team?: Team;
  prompter: Prompter;
  signal?: AbortSignal;
}): Promise<ValidatedModelConnection> {
  const { selected, prompter, signal } = input;
  if (selected === "vercel") {
    return { selected, team: await loginVercelModel(prompter, signal, input.team?.teamId) };
  }
  if (selected === "chatgpt") {
    await ensureChatGptAuth({ signal, log: (message) => prompter.log.info(message) });
    return { selected };
  }
  if (selected === "vercel-cli" || selected === "ai-gateway-project") {
    throw new Error("Choose a connection with /login.");
  }
  const label = CONNECTION_OPTIONS.find((option) => option.value === selected)!.label;
  const key = (
    await prompter.password({
      message: label,
      validate: (value) => (value.trim() ? undefined : "Enter an API key."),
    })
  ).trim();
  const availableModels = await withLoginProgress(prompter, `Checking ${label}…`, async () => {
    if (selected !== "ai-gateway-key") return availableDirectModels(selected, key, signal);
    if ((await validateGatewayApiKey(key, signal)).kind !== "valid") {
      throw new Error(
        "Could not validate the Gateway key. Check the key and your connection, then retry.",
      );
    }
    return undefined;
  });
  signal?.throwIfAborted();
  await writeModelSecret(modelKeySecretName(selected), key);
  return { selected, availableModels };
}
