import { withPhase, type ChannelSetupLog } from "#setup/cli/index.js";
import {
  createConnectConnector,
  type ConnectConnectorDeps,
  type ConnectConnectorRef,
} from "#setup/connect-provisioning.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";
import { z } from "#compiled/zod/index.js";

const GITHUB_TRIGGER_PATH = "/eve/v1/github";

interface GitHubConnectorRef extends ConnectConnectorRef {
  appSlug: string;
}

const GitHubConnectorDetailsSchema = z.object({
  data: z.object({
    appSlug: z.string().min(1),
  }),
  id: z.string().min(1),
  type: z.literal("github"),
  uid: z.string().min(1),
});

function parseGitHubConnectorDetails(
  stdout: string,
  connector: ConnectConnectorRef,
): GitHubConnectorRef | undefined {
  try {
    const parsed = GitHubConnectorDetailsSchema.safeParse(JSON.parse(stdout));
    if (!parsed.success || parsed.data.id !== connector.id || parsed.data.uid !== connector.uid) {
      return undefined;
    }
    return { ...connector, appSlug: parsed.data.data.appSlug };
  } catch {
    return undefined;
  }
}

export function provisionGitHubConnector(input: {
  events: readonly string[];
  log: ChannelSetupLog;
  project: VercelProjectReference;
  projectRoot: string;
  slug: string;
  signal?: AbortSignal;
  deps?: ConnectConnectorDeps;
}): Promise<GitHubConnectorRef> {
  return createConnectConnector<ConnectConnectorRef, GitHubConnectorRef>({
    service: "github",
    label: "GitHub",
    name: input.slug,
    triggerEvents: input.events,
    triggerPath: GITHUB_TRIGGER_PATH,
    attachPhase: "Connecting GitHub webhooks...",
    log: input.log,
    project: input.project,
    projectRoot: input.projectRoot,
    signal: input.signal,
    deps: input.deps,
    async afterCreate(created, { deps, onOutput }) {
      const details = await withPhase(input.log, "Reading GitHub App details...", () =>
        deps.runVercelCaptureStdout(
          [
            "api",
            `/v1/connect/connectors/${encodeURIComponent(created.id)}`,
            "--scope",
            input.project.orgId,
            "--raw",
          ],
          {
            cwd: input.projectRoot,
            nonInteractive: true,
            onOutput,
            signal: input.signal,
          },
        ),
      );
      input.signal?.throwIfAborted();
      if (!details.ok) throw new Error("Could not read the created GitHub connector.");
      const connector = parseGitHubConnectorDetails(details.stdout, created);
      if (connector === undefined) {
        throw new Error("Vercel returned invalid details for the GitHub connector.");
      }
      return connector;
    },
  });
}
