import type { ChannelSetupLog } from "#setup/cli/index.js";
import {
  attachConnectTrigger,
  findConnectConnector,
  formatConnectAttachCommand,
  parseCreatedConnector,
  provisionConnectConnector,
  type ConnectConnectorRef,
  type ConnectProvisioningDeps,
} from "#setup/connect-provisioning.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";

export type LinearConnectorRef = ConnectConnectorRef;

const LINEAR_TRIGGER_PATH = "/eve/v1/linear";

export function parseCreatedLinearConnector(stdout: string): LinearConnectorRef | undefined {
  return parseCreatedConnector(stdout, { requireAppSubject: true });
}

export function findLinearConnector(input: {
  project: VercelProjectReference;
  projectRoot: string;
  slug: string;
  signal?: AbortSignal;
  deps?: ConnectProvisioningDeps;
}): Promise<LinearConnectorRef | undefined> {
  return findConnectConnector({ ...input, service: "linear" });
}

export function attachLinearConnector(input: {
  connector: LinearConnectorRef;
  log: ChannelSetupLog;
  project: VercelProjectReference;
  projectRoot: string;
  signal?: AbortSignal;
  deps?: ConnectProvisioningDeps;
}): Promise<void> {
  const attachCommand = formatConnectAttachCommand({
    connectorUid: input.connector.uid,
    projectId: input.project.projectId,
    orgId: input.project.orgId,
    triggerPath: LINEAR_TRIGGER_PATH,
  });
  return attachConnectTrigger({
    ...input,
    label: "Linear",
    connectorUid: input.connector.uid,
    triggerPath: LINEAR_TRIGGER_PATH,
    phase: "Connecting Linear Agent Sessions...",
    attachFailureDetail: `Linear connector was found, but its trigger could not be attached. Run \`${attachCommand}\`.`,
    detachFailureDetail: `Linear connector was found, but its trigger could not be attached. Run \`${attachCommand}\`.`,
  });
}

export async function provisionLinearConnector(input: {
  log: ChannelSetupLog;
  project: VercelProjectReference;
  projectRoot: string;
  slug: string;
  signal?: AbortSignal;
  deps?: ConnectProvisioningDeps;
}): Promise<LinearConnectorRef> {
  const { connector } = await provisionConnectConnector({
    ...input,
    label: "Linear",
    service: "linear",
    name: input.slug,
    triggerPath: LINEAR_TRIGGER_PATH,
    triggerEvents: ["AgentSessionEvent"],
    requireAppSubject: true,
    createPhase: "Creating Linear connector...",
    attachPhase: "Connecting Linear Agent Sessions...",
  });
  return connector;
}
