import type { ChannelSetupLog } from "#setup/cli/index.js";
import {
  attachConnectTrigger,
  createConnectConnector,
  type ConnectConnectorDeps,
  type ConnectConnectorRef,
} from "#setup/connect-provisioning.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";
import { runVercelCaptureStdout } from "#setup/primitives/run-vercel.js";

const LINEAR_TRIGGER_PATH = "/eve/v1/linear";
const LINEAR_AGENT_SESSION_TRIGGER_EVENT = "AgentSessionEvent";

export type LinearConnectorRef = ConnectConnectorRef;

export async function findLinearConnector(input: {
  project: VercelProjectReference;
  projectRoot: string;
  slug: string;
  signal?: AbortSignal;
  deps?: Pick<ConnectConnectorDeps, "runVercelCaptureStdout">;
}): Promise<LinearConnectorRef | undefined> {
  const capture = input.deps?.runVercelCaptureStdout ?? runVercelCaptureStdout;
  const result = await capture(
    [
      "connect",
      "list",
      "--all-projects",
      "--service",
      "linear",
      "-F",
      "json",
      "--scope",
      input.project.orgId,
    ],
    { cwd: input.projectRoot, nonInteractive: true, signal: input.signal },
  );
  if (!result.ok) return undefined;
  try {
    const parsed = JSON.parse(result.stdout) as { connectors?: unknown };
    if (!Array.isArray(parsed.connectors)) return undefined;
    const expectedUid = `linear/${input.slug}`;
    const connector = parsed.connectors.find(
      (value): value is Record<string, unknown> =>
        typeof value === "object" &&
        value !== null &&
        (value as { uid?: unknown }).uid === expectedUid,
    );
    return typeof connector?.id === "string" ? { id: connector.id, uid: expectedUid } : undefined;
  } catch {
    return undefined;
  }
}

export function attachLinearConnector(input: {
  connector: LinearConnectorRef;
  log: ChannelSetupLog;
  project: VercelProjectReference;
  projectRoot: string;
  signal?: AbortSignal;
  deps?: ConnectConnectorDeps;
}): Promise<void> {
  return attachConnectTrigger({
    connectorUid: input.connector.uid,
    label: "Linear",
    phase: "Connecting Linear Agent Sessions...",
    project: input.project,
    projectRoot: input.projectRoot,
    triggerPath: LINEAR_TRIGGER_PATH,
    log: input.log,
    subject: "found",
    signal: input.signal,
    deps: input.deps,
  });
}

export function provisionLinearConnector(input: {
  log: ChannelSetupLog;
  project: VercelProjectReference;
  projectRoot: string;
  slug: string;
  signal?: AbortSignal;
  deps?: ConnectConnectorDeps;
}): Promise<LinearConnectorRef> {
  return createConnectConnector({
    service: "linear",
    label: "Linear",
    name: input.slug,
    triggerEvents: [LINEAR_AGENT_SESSION_TRIGGER_EVENT],
    triggerPath: LINEAR_TRIGGER_PATH,
    attachPhase: "Connecting Linear Agent Sessions...",
    log: input.log,
    project: input.project,
    projectRoot: input.projectRoot,
    signal: input.signal,
    deps: input.deps,
  });
}
