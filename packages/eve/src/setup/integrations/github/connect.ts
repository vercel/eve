import { z } from "#compiled/zod/index.js";
import { withPhase, type ChannelSetupLog } from "#setup/cli/index.js";
import {
  parseCreatedConnector,
  provisionConnectConnector,
  type ConnectConnectorRef,
  type ConnectProvisioningDeps,
} from "#setup/connect-provisioning.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";

interface GitHubConnectorRef extends ConnectConnectorRef {
  appSlug: string;
}

const GitHubDetailsSchema = z.object({
  data: z.object({ appSlug: z.string().min(1) }),
  id: z.string().min(1),
  type: z.literal("github"),
  uid: z.string().min(1),
});

export function parseCreatedGitHubConnector(stdout: string): ConnectConnectorRef | undefined {
  return parseCreatedConnector(stdout, { requireAppSubject: true });
}

export async function provisionGitHubConnector(input: {
  events: readonly string[];
  log: ChannelSetupLog;
  project: VercelProjectReference;
  projectRoot: string;
  slug: string;
  signal?: AbortSignal;
  deps?: ConnectProvisioningDeps;
}): Promise<GitHubConnectorRef> {
  let appSlug = "";
  const { connector } = await provisionConnectConnector({
    ...input,
    label: "GitHub",
    service: "github",
    name: input.slug,
    triggerPath: "/eve/v1/github",
    triggerEvents: input.events,
    requireAppSubject: true,
    createPhase: "Creating GitHub connector...",
    attachPhase: "Connecting GitHub webhooks...",
    afterCreate: async ({ connector: created, onOutput, deps }) => {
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
  });
  return { ...connector, appSlug };
}
