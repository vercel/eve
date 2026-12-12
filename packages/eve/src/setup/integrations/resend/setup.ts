import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { confirm, select, text } from "#setup/ask.js";
import { appendEnv } from "#setup/append-env.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";
import { connectChannelTemplate, deriveSlackConnectorSlug } from "#setup/scaffold/index.js";
import { pathExists, WriteFileExistsError, writeTextFile } from "#setup/scaffold/files.js";

import { provisionResendConnector } from "./connect.js";
import { listResendDomains, type ResendDomain } from "./management.js";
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
const ALLOW_FROM_DOMAIN_PATTERN = /^@[^\s@<>]+\.[^\s@<>]+$/;

function validateAllowFrom(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "*" || EMAIL_PATTERN.test(trimmed) || ALLOW_FROM_DOMAIN_PATTERN.test(trimmed)) {
    return null;
  }
  return 'Enter an email address, a @domain (such as @acme.com), or "*".';
}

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

function isVerifiedDomain(domain: ResendDomain): boolean {
  return domain.status === "verified" || domain.status === "partially_verified";
}

function describeUnreadyDomain(domain: ResendDomain): string {
  const reasons: string[] = [];
  if (!isVerifiedDomain(domain)) reasons.push(`status: ${domain.status ?? "unknown"}`);
  if (!domain.sending) reasons.push("sending disabled");
  if (!domain.receiving) reasons.push("receiving disabled");
  return `${domain.name} (${reasons.join(", ")})`;
}

async function askAddresses(
  context: SetupPrepareContext,
  apiKey: string,
  deps: ResendSetupDeps,
): Promise<ResendAddresses> {
  const domains = await deps.listDomains(apiKey, context.signal);
  const customDomains = domains.filter((domain) => !domain.name.endsWith(".resend.app"));
  if (customDomains.length === 0) {
    throw new Error(
      "This Resend account has no custom domains yet. Add and verify a domain with sending and receiving enabled at https://resend.com/domains (or buy one at https://vercel.com/domains), then retry Resend setup.",
    );
  }
  const readyDomains = customDomains
    .filter((domain) => isVerifiedDomain(domain) && domain.sending && domain.receiving)
    .sort((a, b) => Number(b.status === "verified") - Number(a.status === "verified"));
  if (readyDomains.length === 0) {
    const summary = customDomains.slice(0, 3).map(describeUnreadyDomain).join(", ");
    const suffix = customDomains.length > 3 ? `, and ${customDomains.length - 3} more` : "";
    throw new Error(
      `No Resend domain is verified with both sending and receiving enabled (found: ${summary}${suffix}). Verify a domain and enable receiving at https://resend.com/domains, then retry Resend setup.`,
    );
  }
  const selectedDomain =
    readyDomains.length === 1
      ? readyDomains[0]!.name
      : await context.asker.ask(
          select({
            key: "resend-domain",
            message: "Resend domain for the agent",
            search: true,
            placeholder: "type to filter domains",
            options: readyDomains.map((domain) => ({
              id: domain.name,
              value: domain.name,
              label: domain.name,
              hint: domain.status === "partially_verified" ? "partially verified" : undefined,
            })),
            recommended: readyDomains[0]!.name,
            required: true,
          }),
        );
  const fromAddress = (
    await context.asker.ask(
      text({
        key: "resend-from-address",
        message: "Address the agent sends from and receives at",
        recommended: `agent@${selectedDomain}`,
        required: true,
        validate: (value) => (EMAIL_PATTERN.test(value.trim()) ? null : "Enter an email address."),
      }),
    )
  )
    .trim()
    .toLowerCase();
  const domainName = EMAIL_PATTERN.exec(fromAddress)?.[1];
  if (domainName === undefined) throw new Error(`"${fromAddress}" is not an email address.`);
  const matched = domains.find((candidate) => candidate.name === domainName);
  if (matched === undefined) {
    throw new Error(
      `${domainName} is not a domain in this Resend account. Add and verify it, with receiving enabled, at https://resend.com/domains, then retry Resend setup.`,
    );
  }
  if (!isVerifiedDomain(matched)) {
    throw new Error(
      `${domainName} is not verified in Resend (status: ${matched.status ?? "unknown"}). Verify its DNS records at https://resend.com/domains, then retry Resend setup.`,
    );
  }
  if (!matched.receiving || !matched.sending) {
    throw new Error(
      `${domainName} must have both sending and receiving enabled in Resend. Enable both at https://resend.com/domains, then retry Resend setup.`,
    );
  }
  const allowFrom = (
    await context.asker.ask(
      text({
        key: "resend-allow-from",
        message: 'Who can email the agent? An address, an @domain, or "*" for anyone',
        recommended: "*",
        required: true,
        validate: validateAllowFrom,
      }),
    )
  ).trim();
  const allowFromError = validateAllowFrom(allowFrom);
  if (allowFromError !== null) throw new Error(allowFromError);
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
