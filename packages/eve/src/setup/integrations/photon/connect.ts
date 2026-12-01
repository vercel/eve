import type { ChannelSetupLog } from "#setup/cli/index.js";
import {
  parseCreatedConnector,
  provisionConnectConnector,
  type ConnectConnectorRef,
  type ConnectProvisioningDeps,
} from "#setup/connect-provisioning.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";

interface PhotonConnectorRef extends ConnectConnectorRef {
  webhookUrl?: string;
}

export function parseCreatedPhotonConnector(stdout: string): PhotonConnectorRef | undefined {
  return parseCreatedConnector(stdout, { requireAppSubject: true });
}

export async function provisionPhotonConnector(options: {
  credentials: { projectId: string; projectSecret: string };
  log: ChannelSetupLog;
  project: VercelProjectReference;
  projectRoot: string;
  slug: string;
  signal?: AbortSignal;
  deps?: ConnectProvisioningDeps;
}): Promise<PhotonConnectorRef> {
  const { connector } = await provisionConnectConnector({
    ...options,
    label: "Photon",
    service: "photon",
    connectorType: "photon",
    name: options.slug,
    stdin: JSON.stringify({
      projectId: options.credentials.projectId.trim(),
      projectSecret: options.credentials.projectSecret.trim(),
    }),
    triggerPath: "/eve/v1/photon",
    requireAppSubject: true,
    createPhase: "Creating Photon connector...",
    attachPhase: "Connecting Photon credentials...",
    invalidConnectorMessage: "Vercel returned an invalid Photon connector after creation.",
    attachFailureDetail: undefined,
  }).catch((error) => {
    if (error instanceof Error && error.message.includes("its trigger could not be attached")) {
      throw new Error(error.message.replace("its trigger", "its credentials"));
    }
    throw error;
  });
  return connector;
}
