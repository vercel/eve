import type { ChannelSetupLog } from "#setup/cli/index.js";
import {
  parseCreatedConnector,
  provisionConnectConnector,
  type ConnectConnectorRef,
  type ConnectProvisioningDeps,
} from "#setup/connect-provisioning.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";

export function parseCreatedTelegramConnector(stdout: string): ConnectConnectorRef | undefined {
  return parseCreatedConnector(stdout);
}

export async function provisionTelegramConnector(input: {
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
    label: "Telegram",
    service: "telegram",
    name: input.slug,
    connectionMethod: "api-key",
    stdin: JSON.stringify({ values: [{ value: input.botToken }] }),
    triggerPath: "/eve/v1/telegram",
    createPhase: "Creating Telegram connector...",
    attachPhase: "Routing Telegram updates to eve...",
  });
  return connector;
}
