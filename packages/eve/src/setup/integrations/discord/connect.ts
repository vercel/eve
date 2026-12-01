import type { ChannelSetupLog } from "#setup/cli/index.js";
import {
  parseCreatedConnector,
  provisionConnectConnector,
  type ConnectConnectorRef,
  type ConnectProvisioningDeps,
} from "#setup/connect-provisioning.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";

export function parseCreatedDiscordConnector(stdout: string): ConnectConnectorRef | undefined {
  return parseCreatedConnector(stdout, { requireAppSubject: true });
}

export async function provisionDiscordConnector(input: {
  botToken: string;
  log: ChannelSetupLog;
  project: VercelProjectReference;
  projectRoot: string;
  slug: string;
  signal?: AbortSignal;
  deps?: ConnectProvisioningDeps;
}): Promise<ConnectConnectorRef> {
  const { connector } = await provisionConnectConnector({
    ...input,
    label: "Discord",
    service: "discord",
    connectorType: "discord",
    name: input.slug,
    stdin: JSON.stringify({ botToken: input.botToken.trim() }),
    triggerPath: "/eve/v1/discord",
    requireAppSubject: true,
    createPhase: "Creating Discord connector...",
    attachPhase: "Connecting Discord interactions...",
  });
  return connector;
}
