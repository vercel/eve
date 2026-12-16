import type { ChannelSetupLog } from "#setup/cli/index.js";
import {
  createConnectConnector,
  type ConnectConnectorDeps,
  type ConnectConnectorRef,
} from "#setup/connect-provisioning.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";

const TELEGRAM_TRIGGER_PATH = "/eve/v1/telegram";

export function provisionTelegramConnector(input: {
  botToken: string;
  log: ChannelSetupLog;
  project: VercelProjectReference;
  projectRoot: string;
  slug: string;
  signal?: AbortSignal;
  deps?: ConnectConnectorDeps;
}): Promise<ConnectConnectorRef> {
  return createConnectConnector({
    service: "telegram",
    label: "Telegram",
    name: input.slug,
    connectionMethod: "api-key",
    stdin: JSON.stringify({ values: [{ value: input.botToken }] }),
    requireAppSubject: false,
    triggerPath: TELEGRAM_TRIGGER_PATH,
    attachPhase: "Routing Telegram updates to eve...",
    log: input.log,
    project: input.project,
    projectRoot: input.projectRoot,
    signal: input.signal,
    deps: input.deps,
  });
}
