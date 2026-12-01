import { z } from "#compiled/zod/index.js";
import type { ChannelSetupLog } from "#setup/cli/index.js";
import {
  provisionConnectConnector,
  type ConnectConnectorRef,
  type ConnectProvisioningDeps,
} from "#setup/connect-provisioning.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";

interface LinqConnectorRef extends ConnectConnectorRef {
  phoneNumber?: string;
}

export interface LinqExistingAccountCredentials {
  apiToken: string;
  phoneNumbers: string[];
}

const LinqConnectorSchema = z.object({
  id: z.string().min(1),
  uid: z.string().min(1),
  supportedSubjectTypes: z.array(z.string()).refine((types) => types.includes("app")),
  data: z.object({ phoneNumbers: z.array(z.string().min(1)).optional() }).optional(),
});

export function parseCreatedLinqConnector(stdout: string): LinqConnectorRef | undefined {
  try {
    const result = LinqConnectorSchema.safeParse(JSON.parse(stdout));
    if (!result.success) return undefined;
    const phoneNumber = result.data.data?.phoneNumbers?.[0];
    return phoneNumber !== undefined
      ? { id: result.data.id, uid: result.data.uid, phoneNumber }
      : { id: result.data.id, uid: result.data.uid };
  } catch {
    return undefined;
  }
}

export async function provisionLinqConnector(input: {
  existingAccount?: LinqExistingAccountCredentials;
  log: ChannelSetupLog;
  project: VercelProjectReference;
  projectRoot: string;
  slug: string;
  signal?: AbortSignal;
  deps?: ConnectProvisioningDeps;
}): Promise<LinqConnectorRef> {
  let phoneNumber: string | undefined;
  const stdin =
    input.existingAccount === undefined
      ? undefined
      : JSON.stringify({
          apiToken: input.existingAccount.apiToken,
          phoneNumbers: input.existingAccount.phoneNumbers,
        });
  const { connector } = await provisionConnectConnector({
    ...input,
    label: "Linq",
    service: "linq",
    name: input.slug,
    connectorType: stdin !== undefined ? "linq" : undefined,
    stdin,
    triggerPath: "/eve/v1/linq",
    triggerEvents: ["message.received", "reaction.added", "reaction.removed"],
    requireAppSubject: true,
    suppressUrlOutput: true,
    createPhase: "Creating Linq connector...",
    attachPhase: "Connecting Linq credentials...",
    afterCreate: async ({ connector: created, stdout, deps }) => {
      phoneNumber = parseCreatedLinqConnector(stdout)?.phoneNumber;
      const details = await deps.runVercelCaptureStdout(
        [
          "api",
          `/v1/connect/connectors/${encodeURIComponent(created.id)}`,
          "--scope",
          input.project.orgId,
        ],
        { cwd: input.projectRoot, nonInteractive: true, signal: input.signal },
      );
      if (details.ok) {
        phoneNumber = parseCreatedLinqConnector(details.stdout)?.phoneNumber ?? phoneNumber;
      }
    },
  });
  return phoneNumber !== undefined ? { ...connector, phoneNumber } : connector;
}
