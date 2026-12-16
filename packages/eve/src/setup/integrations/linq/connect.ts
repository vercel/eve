import { createPromptCommandOutput, type ChannelSetupLog } from "#setup/cli/index.js";
import {
  createConnectConnector,
  type ConnectConnectorDeps,
  type ConnectConnectorRef,
} from "#setup/connect-provisioning.js";
import type { ProcessOutputHandler } from "#setup/primitives/process-output.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";
import { z } from "#compiled/zod/index.js";

const LINQ_TRIGGER_PATH = "/eve/v1/linq";
const LINQ_TRIGGER_EVENTS = ["message.received", "reaction.added", "reaction.removed"];

interface LinqConnectorRef extends ConnectConnectorRef {
  phoneNumber?: string;
}

export interface LinqExistingAccountCredentials {
  apiToken: string;
  phoneNumbers: string[];
}

const ConnectorSchema = z.object({
  id: z.string().min(1),
  uid: z.string().min(1),
  supportedSubjectTypes: z.array(z.string()).refine((types) => types.includes("app")),
  data: z.object({ phoneNumbers: z.array(z.string().min(1)).optional() }).optional(),
});

export function parseCreatedLinqConnector(stdout: string): LinqConnectorRef | undefined {
  try {
    const result = ConnectorSchema.safeParse(JSON.parse(stdout));
    if (!result.success) return undefined;
    const phoneNumber = result.data.data?.phoneNumbers?.[0];
    const connector: LinqConnectorRef = { id: result.data.id, uid: result.data.uid };
    if (phoneNumber !== undefined) connector.phoneNumber = phoneNumber;
    return connector;
  } catch {
    return undefined;
  }
}

export function provisionLinqConnector(input: {
  existingAccount?: LinqExistingAccountCredentials;
  log: ChannelSetupLog;
  project: VercelProjectReference;
  projectRoot: string;
  slug: string;
  signal?: AbortSignal;
  deps?: ConnectConnectorDeps;
}): Promise<LinqConnectorRef> {
  const commandOutput = createPromptCommandOutput(input.log);
  const onOutput: ProcessOutputHandler = (line) => {
    if (URL.parse(line.text) !== null) return;
    commandOutput(line);
  };
  const stdin =
    input.existingAccount === undefined
      ? undefined
      : JSON.stringify({
          apiToken: input.existingAccount.apiToken,
          phoneNumbers: input.existingAccount.phoneNumbers,
        });
  const options: Parameters<typeof createConnectConnector<LinqConnectorRef, LinqConnectorRef>>[0] =
    {
      service: "linq",
      label: "Linq",
      name: input.slug,
      triggerEvents: LINQ_TRIGGER_EVENTS,
      triggerPath: LINQ_TRIGGER_PATH,
      attachPhase: "Connecting Linq credentials...",
      log: input.log,
      onOutput,
      parse: parseCreatedLinqConnector,
      project: input.project,
      projectRoot: input.projectRoot,
      signal: input.signal,
      deps: input.deps,
      async afterCreate(created, { deps }) {
        const result = await deps.runVercelCaptureStdout(
          [
            "api",
            `/v1/connect/connectors/${encodeURIComponent(created.id)}`,
            "--scope",
            input.project.orgId,
          ],
          { cwd: input.projectRoot, nonInteractive: true, signal: input.signal },
        );
        if (!result.ok) return created;
        const details = parseCreatedLinqConnector(result.stdout);
        if (details?.phoneNumber === undefined) return created;
        return { ...created, phoneNumber: details.phoneNumber };
      },
    };
  if (stdin !== undefined) {
    options.connectorType = "linq";
    options.stdin = stdin;
  }
  return createConnectConnector<LinqConnectorRef, LinqConnectorRef>(options);
}
