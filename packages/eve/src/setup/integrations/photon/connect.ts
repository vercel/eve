import type { ChannelSetupLog } from "#setup/cli/index.js";
import {
  createConnectConnector,
  type ConnectConnectorDeps,
  type ConnectConnectorRef,
} from "#setup/connect-provisioning.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";

const PHOTON_TRIGGER_PATH = "/eve/v1/photon";

interface PhotonProjectCredentials {
  projectId: string;
  projectSecret: string;
}

interface ProvisionPhotonConnectorOptions {
  credentials: PhotonProjectCredentials;
  log: ChannelSetupLog;
  project: VercelProjectReference;
  projectRoot: string;
  slug: string;
  signal?: AbortSignal;
  deps?: ConnectConnectorDeps;
}

export function provisionPhotonConnector(
  options: ProvisionPhotonConnectorOptions,
): Promise<ConnectConnectorRef> {
  return createConnectConnector({
    service: "photon",
    label: "Photon",
    name: options.slug,
    connectorType: "photon",
    stdin: JSON.stringify({
      projectId: options.credentials.projectId.trim(),
      projectSecret: options.credentials.projectSecret.trim(),
    }),
    triggerPath: PHOTON_TRIGGER_PATH,
    attachPhase: "Connecting Photon credentials...",
    log: options.log,
    project: options.project,
    projectRoot: options.projectRoot,
    signal: options.signal,
    deps: options.deps,
  });
}
