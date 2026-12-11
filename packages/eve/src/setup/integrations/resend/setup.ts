import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { confirm, select, text } from "#setup/ask.js";
import { appendEnv } from "#setup/append-env.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";
import { connectChannelTemplate, deriveSlackConnectorSlug } from "#setup/scaffold/index.js";
import { pathExists, WriteFileExistsError, writeTextFile } from "#setup/scaffold/files.js";

import { provisionResendConnector } from "./connect.js";
import { listResendDomains } from "./management.js";
import {
  defineSetupIntegration,
  type SetupApplyContext,
  type SetupPrepareContext,
} from "../types.js";

export interface ResendSetupDeps {
  listDomains: typeof listResendDomains;
  pathExists: typeof pathExists;
  readEnvFile: (path: string) => Promise<string | undefined>;
}

async function readEnvFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

const defaultDeps: ResendSetupDeps = {
  listDomains: listResendDomains,
  pathExists,
  readEnvFile,
};

const CHANNEL_FILE = "agent/channels/resend.ts";
const EMAIL_PATTERN = /^[^\s@<>]+@([^\s@<>]+\.[^\s@<>]+)$/;

interface ResendAddresses {
  fromAddress: string;
  allowFrom: string;
}

type ResendSetupPlan = ResendAddresses &
  (
    | {
        credentials: "connect";
        apiKey: string;
        connectorSlug: string;
        project: VercelProjectReference;
      }
    | {
        credentials: "portable";
        apiKey: string;
        replaceApiKey: boolean;
      }
  );

function envValue(contents: string | undefined, key: string): string | undefined {
  for (const line of contents?.split("\n") ?? []) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(`${key}=`)) continue;
    const raw = trimmed.slice(key.length + 1);
    return raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  }
  return undefined;
}

function addressProperties(addresses: ResendAddresses): string[] {
  return [
    `  allowFrom: ${JSON.stringify(addresses.allowFrom)},`,
    `  fromAddress: ${JSON.stringify(addresses.fromAddress)},`,
  ];
}

function portableTemplate(addresses: ResendAddresses): string {
  return `import { resendChannel } from "eve/channels/resend";

export default resendChannel({
${addressProperties(addresses).join("\n")}
});
`;
}

function connectTemplate(uid: string, addresses: ResendAddresses): string {
  return connectChannelTemplate({
    channel: "resend",
    channelExport: "resendChannel",
    credentialsExport: "connectResendCredentials",
    connectorUid: uid,
    leadingProperties: addressProperties(addresses),
  });
}

export async function prepareResendSetup(
  context: SetupPrepareContext,
  deps: ResendSetupDeps = defaultDeps,
): Promise<ResendSetupPlan> {
  const channelPath = join(context.appRoot, CHANNEL_FILE);
  if (!context.force && (await deps.pathExists(channelPath))) {
    throw new WriteFileExistsError(channelPath);
  }
  const credentials = await context.asker.ask(
    select({
      key: "resend-credentials",
      message: "How would you like to configure Resend?",
      options: [
        {
          id: "connect",
          value: "connect" as const,
          label: "Set up Vercel Connect",
          hint: "Connect stores the key, registers the webhook, and verifies deliveries",
        },
        {
          id: "portable",
          value: "portable" as const,
          label: "Use portable credentials",
          hint: "Create the Resend webhook yourself",
        },
      ],
      recommended:
        context.environment.vercel.kind === "available"
          ? ("connect" as const)
          : ("portable" as const),
      required: true,
    }),
  );
  if (credentials === "connect") {
    if (context.environment.vercel.kind === "unavailable") {
      throw new Error(
        "Vercel Connect requires an authenticated Vercel CLI. Run `vercel login`, then retry Resend setup.",
      );
    }
    const project = await context.resolveVercelProject("Resend");
    const connectorSlug = await context.asker.ask(
      text({
        key: "resend-connector-name",
        message: "Name your Resend connector",
        recommended: await deriveSlackConnectorSlug(context.appRoot),
        required: true,
      }),
    );
    const apiKey = await askApiKey(context);
    const addresses = await askAddresses(context, apiKey, deps);
    return { credentials, apiKey, connectorSlug: connectorSlug.trim(), project, ...addresses };
  }

  const apiKey = await askApiKey(context);
  const addresses = await askAddresses(context, apiKey, deps);
  const existingKey = envValue(
    await deps.readEnvFile(join(context.projectRoot, ".env.local")),
    "RESEND_API_KEY",
  );
  const replaceApiKey = existingKey !== undefined && existingKey !== apiKey;
  if (replaceApiKey && !context.force) {
    const replace = await context.asker.ask(
      confirm({
        key: "resend-replace-api-key",
        message: ".env.local already has a different RESEND_API_KEY. Replace it?",
        recommended: false,
        required: true,
      }),
    );
    if (!replace) {
      throw new Error(
        "Resend setup stopped: .env.local keeps its existing RESEND_API_KEY. Remove it or rerun setup with that key.",
      );
    }
  }
  return { credentials, apiKey, replaceApiKey, ...addresses };
}

async function askApiKey(context: SetupPrepareContext): Promise<string> {
  context.presenter.log.info(
    'Create a Resend API key with "Full access" at https://resend.com/api-keys. "Sending access" cannot manage the webhook.',
  );
  return (
    await context.asker.ask(
      text({
        key: "resend-api-key",
        message: "Resend API key",
        required: true,
        sensitive: true,
        environment: "RESEND_API_KEY",
      }),
    )
  ).trim();
}

async function askAddresses(
  context: SetupPrepareContext,
  apiKey: string,
  deps: ResendSetupDeps,
): Promise<ResendAddresses> {
  const domains = await deps.listDomains(apiKey, context.signal);
  const fromAddress = (
    await context.asker.ask(
      text({
        key: "resend-from-address",
        message: "Address the agent sends from and receives at",
        placeholder: domains[0] === undefined ? "agent@example.com" : `agent@${domains[0]}`,
        required: true,
        validate: (value) => (EMAIL_PATTERN.test(value.trim()) ? null : "Enter an email address."),
      }),
    )
  )
    .trim()
    .toLowerCase();
  const domain = EMAIL_PATTERN.exec(fromAddress)?.[1];
  if (domain === undefined) throw new Error(`"${fromAddress}" is not an email address.`);
  if (!domains.includes(domain)) {
    throw new Error(
      `${domain} is not a domain in this Resend account. Add and verify it, with receiving enabled, at https://resend.com/domains, then retry Resend setup.`,
    );
  }
  const allowFrom = (
    await context.asker.ask(
      text({
        key: "resend-allow-from",
        message: 'Who can email the agent? An address, an @domain, or "*" for anyone',
        recommended: `@${domain}`,
        required: true,
      }),
    )
  ).trim();
  return { allowFrom, fromAddress };
}

async function applyResendSetup(plan: ResendSetupPlan, context: SetupApplyContext) {
  const path = join(context.appRoot, CHANNEL_FILE);
  if (plan.credentials === "connect") {
    const connector = await provisionResendConnector({
      apiKey: plan.apiKey,
      log: context.presenter.log,
      project: plan.project,
      projectRoot: context.projectRoot,
      slug: plan.connectorSlug,
      signal: context.signal,
    });
    await writeTextFile(path, connectTemplate(connector.uid, plan), { force: context.force });
  } else {
    await appendEnv(
      join(context.projectRoot, ".env.local"),
      { RESEND_API_KEY: plan.apiKey },
      { force: plan.replaceApiKey },
    );
    await writeTextFile(path, portableTemplate(plan), { force: context.force });
    context.presenter.nextSteps([
      "Deploy the agent, then add a Resend webhook for email.received at https://<your-host>/eve/v1/resend (https://resend.com/webhooks).",
      "Set RESEND_API_KEY and the webhook's signing secret as RESEND_WEBHOOK_SECRET on the deployment.",
    ]);
  }
  context.presenter.log.success("Scaffolded channel: resend");
  return {
    facts: [{ label: "Agent email", value: plan.fromAddress }],
    deploymentRequired: true as const,
  };
}

export const RESEND_SETUP = defineSetupIntegration({
  kind: "resend",
  label: "Resend",
  hint: "Email threads through Resend",
  prepare: prepareResendSetup,
  apply: applyResendSetup,
});
