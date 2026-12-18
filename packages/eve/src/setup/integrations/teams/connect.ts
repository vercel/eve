import type { ChannelSetupLog } from "#setup/cli/index.js";
import {
  createConnectConnector,
  type ConnectConnectorDeps,
  type ConnectConnectorRef,
} from "#setup/connect-provisioning.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";

const TEAMS_TRIGGER_PATH = "/eve/v1/teams";

export function provisionTeamsConnector(input: {
  name: string;
  log: ChannelSetupLog;
  project: VercelProjectReference;
  projectRoot: string;
  signal?: AbortSignal;
  deps?: ConnectConnectorDeps;
}): Promise<ConnectConnectorRef> {
  return createConnectConnector({
    service: "microsoft-teams",
    label: "Microsoft Teams",
    name: input.name,
    createWithTriggers: false,
    requireAppSubject: false,
    triggerPath: TEAMS_TRIGGER_PATH,
    attachPhase: "Connecting Microsoft Teams activities…",
    log: input.log,
    project: input.project,
    projectRoot: input.projectRoot,
    signal: input.signal,
    deps: input.deps,
  });
}
