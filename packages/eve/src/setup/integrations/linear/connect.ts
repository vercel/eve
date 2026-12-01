import {
  attachConnectTrigger,
  findConnectConnector,
  formatConnectAttachCommand,
  type ConnectConnectorRef,
} from "#setup/connect-provisioning.js";

import {
  provisionChannelConnector,
  type ChannelConnectorInput,
  type ChannelConnectorSpec,
} from "../shared/connect.js";

export type LinearConnectorRef = ConnectConnectorRef;

const LINEAR_TRIGGER_PATH = "/eve/v1/linear";

export function findLinearConnector(input: Omit<ChannelConnectorInput, "log">) {
  return findConnectConnector({ ...input, service: "linear" });
}

export function attachLinearConnector(
  input: Omit<ChannelConnectorInput, "slug"> & { connector: LinearConnectorRef },
) {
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

const LINEAR_CONNECTOR: ChannelConnectorSpec<ChannelConnectorInput> = {
  label: "Linear",
  service: "linear",
  triggerPath: LINEAR_TRIGGER_PATH,
  triggerEvents: ["AgentSessionEvent"],
  requireAppSubject: true,
  createPhase: "Creating Linear connector...",
  attachPhase: "Connecting Linear Agent Sessions...",
};

export async function provisionLinearConnector(input: ChannelConnectorInput) {
  return await provisionChannelConnector(LINEAR_CONNECTOR, input);
}
