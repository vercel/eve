import type { ChannelSetupLog } from "#setup/cli/index.js";
import {
  createConnectConnector,
  type ConnectConnectorDeps,
  type ConnectConnectorRef,
} from "#setup/connect-provisioning.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";

const DISCORD_TRIGGER_PATH = "/eve/v1/discord";

export function provisionDiscordConnector(input: {
  botToken: string;
  log: ChannelSetupLog;
  project: VercelProjectReference;
  projectRoot: string;
  slug: string;
  signal?: AbortSignal;
  deps?: ConnectConnectorDeps;
}): Promise<ConnectConnectorRef> {
  return createConnectConnector({
    service: "discord",
    label: "Discord",
    name: input.slug,
    connectorType: "discord",
    stdin: JSON.stringify({ botToken: input.botToken.trim() }),
    triggerPath: DISCORD_TRIGGER_PATH,
    attachPhase: "Connecting Discord interactions...",
    log: input.log,
    project: input.project,
    projectRoot: input.projectRoot,
    signal: input.signal,
    deps: input.deps,
  });
}
