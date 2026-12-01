import type { ChannelSetupLog } from "#setup/cli/index.js";
import {
  parseCreatedConnector,
  provisionConnectConnector,
  type ConnectConnectorRef,
  type ConnectProvisioningDeps,
} from "#setup/connect-provisioning.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";

export function parseCreatedTeamsConnector(stdout: string): ConnectConnectorRef | undefined {
  return parseCreatedConnector(stdout);
}

export async function provisionTeamsConnector(input: {
  name: string;
  log: ChannelSetupLog;
  project: VercelProjectReference;
  projectRoot: string;
  signal?: AbortSignal;
  deps?: ConnectProvisioningDeps;
}): Promise<ConnectConnectorRef> {
  const { connector } = await provisionConnectConnector({
    ...input,
    label: "Microsoft Teams",
    service: "microsoft-teams",
    triggerPath: "/eve/v1/teams",
    triggers: false,
    attachMode: "attach-only",
    createPhase: "Creating Microsoft Teams connector…",
    attachPhase: "Connecting Microsoft Teams activities…",
  });
  return connector;
}
