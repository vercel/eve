import { z } from "#compiled/zod/index.js";
import { withPhase } from "#setup/cli/index.js";
import type { ConnectConnectorRef } from "#setup/connect-provisioning.js";

import {
  provisionChannelConnector,
  type ChannelConnectorInput,
  type ChannelConnectorSpec,
} from "../shared/connect.js";

interface GitHubConnectorRef extends ConnectConnectorRef {
  appSlug: string;
}

export interface GitHubConnectorInput extends ChannelConnectorInput {
  events: readonly string[];
}

const GitHubDetailsSchema = z.object({
  data: z.object({ appSlug: z.string().min(1) }),
  id: z.string().min(1),
  type: z.literal("github"),
  uid: z.string().min(1),
});

export async function provisionGitHubConnector(
  input: GitHubConnectorInput,
): Promise<GitHubConnectorRef> {
  let appSlug = "";
  const spec: ChannelConnectorSpec<GitHubConnectorInput> = {
    label: "GitHub",
    service: "github",
    triggerPath: "/eve/v1/github",
    triggerEvents: input.events,
    requireAppSubject: true,
    createPhase: "Creating GitHub connector...",
    attachPhase: "Connecting GitHub webhooks...",
    afterCreate: async (_input, { connector: created, onOutput, deps }) => {
      const details = await withPhase(input.log, "Reading GitHub App details...", () =>
        deps.runVercelCaptureStdout(
          [
            "api",
            `/v1/connect/connectors/${encodeURIComponent(created.id)}`,
            "--scope",
            input.project.orgId,
            "--raw",
          ],
          { cwd: input.projectRoot, nonInteractive: true, onOutput, signal: input.signal },
        ),
      );
      input.signal?.throwIfAborted();
      if (!details.ok) throw new Error("Could not read the created GitHub connector.");
      const parsed = (() => {
        try {
          return GitHubDetailsSchema.safeParse(JSON.parse(details.stdout));
        } catch {
          return undefined;
        }
      })();
      if (!parsed?.success || parsed.data.id !== created.id || parsed.data.uid !== created.uid) {
        throw new Error("Vercel returned invalid details for the GitHub connector.");
      }
      appSlug = parsed.data.data.appSlug;
    },
  };
  const connector = await provisionChannelConnector(spec, input);
  return { ...connector, appSlug };
}
