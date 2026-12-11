import type { ChannelSetupLog } from "#setup/cli/index.js";
import {
  createConnectConnector,
  type ConnectConnectorDeps,
  type ConnectConnectorRef,
} from "#setup/connect-provisioning.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";

const RESEND_TRIGGER_PATH = "/eve/v1/resend";

export function provisionResendConnector(input: {
  apiKey: string;
  log: ChannelSetupLog;
  project: VercelProjectReference;
  projectRoot: string;
  slug: string;
  signal?: AbortSignal;
  deps?: ConnectConnectorDeps;
}): Promise<ConnectConnectorRef> {
  return createConnectConnector({
    service: "resend",
    label: "Resend",
    name: input.slug,
    connectionMethod: "api-key",
    stdin: JSON.stringify({ values: [{ value: input.apiKey }] }),
    triggerInput: { verification: {}, registration: { events: ["email.received"] } },
    requireAppSubject: false,
    triggerPath: RESEND_TRIGGER_PATH,
    attachPhase: "Routing received email to eve...",
    log: input.log,
    project: input.project,
    projectRoot: input.projectRoot,
    signal: input.signal,
    deps: input.deps,
  });
}
