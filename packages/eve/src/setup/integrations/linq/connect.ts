import { z } from "#compiled/zod/index.js";
import type { ConnectConnectorRef } from "#setup/connect-provisioning.js";

import {
  provisionChannelConnector,
  type ChannelConnectorInput,
  type ChannelConnectorSpec,
} from "../shared/connect.js";

interface LinqConnectorRef extends ConnectConnectorRef {
  phoneNumber?: string;
}

export interface LinqExistingAccountCredentials {
  apiToken: string;
  phoneNumbers: string[];
}

export interface LinqConnectorInput extends ChannelConnectorInput {
  existingAccount?: LinqExistingAccountCredentials;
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

export async function provisionLinqConnector(input: LinqConnectorInput): Promise<LinqConnectorRef> {
  let phoneNumber: string | undefined;
  const account = input.existingAccount;
  const stdin =
    account === undefined
      ? undefined
      : JSON.stringify({ apiToken: account.apiToken, phoneNumbers: account.phoneNumbers });
  const spec: ChannelConnectorSpec<LinqConnectorInput> = {
    label: "Linq",
    service: "linq",
    connectorType: account === undefined ? undefined : "linq",
    stdin: () => stdin,
    triggerPath: "/eve/v1/linq",
    triggerEvents: ["message.received", "reaction.added", "reaction.removed"],
    requireAppSubject: true,
    suppressUrlOutput: true,
    createPhase: "Creating Linq connector...",
    attachPhase: "Connecting Linq credentials...",
    afterCreate: async (_input, { connector: created, stdout, deps }) => {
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
  };
  const connector = await provisionChannelConnector(spec, input);
  return phoneNumber !== undefined ? { ...connector, phoneNumber } : connector;
}
