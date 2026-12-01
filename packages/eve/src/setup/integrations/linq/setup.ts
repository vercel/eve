import { select, text } from "#setup/ask.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";

import {
  applyChannelScaffold,
  askConnectorSlug,
  askCredentialMode,
  renderConnectChannel,
  requireVercelConnect,
} from "../shared/recipe.js";
import {
  defineSetupIntegration,
  type SetupApplyContext,
  type SetupPrepareContext,
} from "../types.js";
import { provisionLinqConnector, type LinqExistingAccountCredentials } from "./connect.js";
import { listLinqPhoneNumbers } from "./management.js";

export interface LinqSetupDeps {
  listPhoneNumbers: typeof listLinqPhoneNumbers;
}

const defaultDeps: LinqSetupDeps = { listPhoneNumbers: listLinqPhoneNumbers };

interface LinqSetupPlan {
  credentials: "connect" | "portable";
  connectorSlug?: string;
  existingAccount?: LinqExistingAccountCredentials;
  project?: VercelProjectReference;
  apiKey?: string;
  signingSecret?: string;
}

const portableTemplate = `import { linqChannel } from "eve/channels/linq";

export default linqChannel({
  credentials: {
    apiKey: process.env.LINQ_API_KEY!,
    signingSecret: process.env.LINQ_WEBHOOK_SECRET!,
  },
});
`;

export async function prepareLinqSetup(
  context: SetupPrepareContext,
  deps: LinqSetupDeps = defaultDeps,
): Promise<LinqSetupPlan> {
  const credentials = await askCredentialMode(context, {
    key: "linq-credentials",
    integration: "Linq",
    connectHint: "Provision a managed Linq line",
    portableHint: "Register the webhook in Linq",
  });
  if (credentials === "connect") {
    requireVercelConnect(context, "Linq");
    const project = await context.resolveVercelProject("Linq");
    const connectorSlug = await askConnectorSlug(context, {
      key: "linq-connector-name",
      message: "Name your Linq agent",
      required: true,
    });
    const account = await context.asker.ask(
      select({
        key: "linq-account",
        message: "Which Linq account would you like to use?",
        options: [
          {
            id: "new",
            value: "new" as const,
            label: "Create a new Linq account",
            hint: "Provision a new managed Linq line",
          },
          {
            id: "existing",
            value: "existing" as const,
            label: "Use an existing Linq account",
            hint: "Connect a Linq partner API token and select agent phone numbers",
          },
        ],
        recommended: "new" as const,
        required: true,
      }),
    );
    if (account === "new") return { credentials, connectorSlug, project };
    const apiToken = (
      await context.asker.ask(
        text({
          key: "linq-existing-api-token",
          message: "Linq partner API token",
          required: true,
          sensitive: true,
          environment: "LINQ_API_KEY",
        }),
      )
    ).trim();
    const agentPhoneNumbers = await deps.listPhoneNumbers(apiToken, context.signal);
    const phoneNumbers = await context.asker.askMany({
      key: "linq-existing-phone-numbers",
      message: "Choose your agent's phone numbers",
      options: agentPhoneNumbers.map((p) => ({ id: p, value: p, label: p })),
      detected: agentPhoneNumbers,
      requireSelection: true,
      required: true,
    });
    return { credentials, connectorSlug, existingAccount: { apiToken, phoneNumbers }, project };
  }
  const apiKey = (
    await context.asker.ask(
      text({
        key: "linq-api-key",
        message: "Linq API key",
        required: true,
        sensitive: true,
        environment: "LINQ_API_KEY",
      }),
    )
  ).trim();
  const signingSecret = (
    await context.asker.ask(
      text({
        key: "linq-signing-secret",
        message: "Linq webhook signing secret",
        required: true,
        sensitive: true,
        environment: "LINQ_WEBHOOK_SECRET",
      }),
    )
  ).trim();
  return { credentials, apiKey, signingSecret };
}

async function applyLinqSetup(plan: LinqSetupPlan, context: SetupApplyContext) {
  let phoneNumber: string | undefined;
  if (plan.credentials === "connect") {
    const connectorInput: Parameters<typeof provisionLinqConnector>[0] = {
      log: context.presenter.log,
      project: plan.project!,
      projectRoot: context.projectRoot,
      slug: plan.connectorSlug!,
      signal: context.signal,
    };
    if (plan.existingAccount !== undefined) connectorInput.existingAccount = plan.existingAccount;
    const connector = await provisionLinqConnector(connectorInput);
    phoneNumber = connector.phoneNumber;
    await applyChannelScaffold(context, {
      channelFile: "agent/channels/linq.ts",
      content: renderConnectChannel({
        channelName: "linqChannel",
        channelModule: "linq",
        credentialsFn: "connectLinqCredentials",
        uid: connector.uid,
      }),
    });
    if (phoneNumber !== undefined) {
      context.presenter.note(phoneNumber, "Text your agent", { tone: "success" });
    }
  } else {
    await applyChannelScaffold(context, {
      channelFile: "agent/channels/linq.ts",
      content: portableTemplate,
      env: { LINQ_API_KEY: plan.apiKey!, LINQ_WEBHOOK_SECRET: plan.signingSecret! },
      nextSteps: [
        "Deploy the agent, then create a Linq webhook subscription for https://<your-host>/eve/v1/linq with message.received, reaction.added, and reaction.removed events.",
      ],
    });
  }
  context.presenter.log.success("Scaffolded channel: linq");
  return {
    facts:
      phoneNumber === undefined
        ? []
        : [{ label: "Agent phone number", value: phoneNumber, kind: "phone" as const }],
    deploymentRequired: true as const,
  };
}

export const LINQ_SETUP = defineSetupIntegration({
  kind: "linq",
  label: "Linq",
  hint: "iMessage and SMS through Linq",
  prepare: prepareLinqSetup,
  apply: applyLinqSetup,
});
