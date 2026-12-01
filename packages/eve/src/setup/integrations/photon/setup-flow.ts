import { basename, join } from "node:path";

import { text } from "../../ask.js";
import { appendEnv } from "../../append-env.js";
import type { VercelProjectReference } from "../../project-resolution.js";
import { openUrl } from "../../primitives/open-url.js";
import { deriveSlackConnectorSlug } from "../../scaffold/index.js";
import { writeTextFile } from "../../scaffold/files.js";
import {
  provisionChannelConnector,
  type ChannelConnectorInput,
  type ChannelConnectorSpec,
} from "../shared/connect.js";
import { askCredentialMode, askSecret, renderConnectChannel } from "../shared/recipe.js";
import {
  defineSetupIntegration,
  type SetupApplyContext,
  type SetupPrepareContext,
} from "../types.js";
import {
  findDedicatedPhotonLine,
  provisionPhotonProject,
  usePhotonProject,
  validatePhotonPhoneNumber,
  type PhotonManagedProject,
} from "./management.js";

interface PhotonCredentials {
  projectId: string;
  projectSecret: string;
}

export interface PhotonConnectorInput extends ChannelConnectorInput {
  credentials: PhotonCredentials;
}

const PHOTON_CONNECTOR: ChannelConnectorSpec<PhotonConnectorInput> = {
  label: "Photon",
  service: "photon",
  connectorType: "photon",
  stdin: (input) =>
    JSON.stringify({
      projectId: input.credentials.projectId.trim(),
      projectSecret: input.credentials.projectSecret.trim(),
    }),
  triggerPath: "/eve/v1/photon",
  requireAppSubject: true,
  createPhase: "Creating Photon connector...",
  attachPhase: "Connecting Photon credentials...",
  invalidConnectorMessage: "Vercel returned an invalid Photon connector after creation.",
  mapError: (error) =>
    error instanceof Error && error.message.includes("its trigger could not be attached")
      ? new Error(error.message.replace("its trigger", "its credentials"))
      : error,
};

export async function provisionPhotonConnector(input: PhotonConnectorInput) {
  return await provisionChannelConnector(PHOTON_CONNECTOR, input);
}

interface PhotonSetupPlan {
  agentName: string;
  credentials: "vercel-connect" | "environment";
  photonProject: "create" | { projectId: string; projectSecret: string };
  photonProjectName?: string;
  dedicatedLine?: string;
  phoneNumber?: string;
  vercelProject?: VercelProjectReference;
}

export interface PhotonSetupDeps {
  appendEnv: typeof appendEnv;
  deriveConnectorSlug: typeof deriveSlackConnectorSlug;
  findDedicatedLine: typeof findDedicatedPhotonLine;
  openUrl: typeof openUrl;
  provisionConnector: typeof provisionPhotonConnector;
  provisionProject: typeof provisionPhotonProject;
  useProject: typeof usePhotonProject;
  writeTextFile: typeof writeTextFile;
}

const defaultDeps: PhotonSetupDeps = {
  appendEnv,
  deriveConnectorSlug: deriveSlackConnectorSlug,
  findDedicatedLine: findDedicatedPhotonLine,
  openUrl,
  provisionConnector: provisionPhotonConnector,
  provisionProject: provisionPhotonProject,
  useProject: usePhotonProject,
  writeTextFile,
};

const PORTABLE_TEMPLATE = `import { photonIMessageChannel } from "eve/channels/photon";

async function photonCredentials() {
  const projectId = process.env.IMESSAGE_PROJECT_ID;
  const projectSecret = process.env.IMESSAGE_PROJECT_SECRET;
  if (!projectId || !projectSecret) throw new Error("Photon project credentials are required.");
  return { projectId, projectSecret };
}

export default photonIMessageChannel({
  credentials: photonCredentials,
  webhookSecret: process.env.IMESSAGE_WEBHOOK_SECRET,
});
`;

function connectTemplate(connectorUid: string): string {
  return renderConnectChannel({
    channelName: "photonIMessageChannel",
    channelModule: "photon",
    credentialsFn: "connectPhotonCredentials",
    uid: connectorUid,
  });
}

export async function preparePhotonSetup(
  context: SetupPrepareContext,
  deps: PhotonSetupDeps = defaultDeps,
): Promise<PhotonSetupPlan> {
  const agentName = basename(context.appRoot);
  const credentials = await askCredentialMode(context, {
    key: "photon-credentials",
    integration: "Photon",
    connectHint: "Use a linked Vercel project",
    portableHint: "Configure the Photon webhook manually after deployment",
    connectValue: "vercel-connect",
    portableValue: "environment",
    connectId: "vercel",
  });
  const defaultName = `eve · ${agentName || "agent"}`;
  const project = await context.asker.askEditable({
    key: "photon-project-source",
    message: "Photon project",
    options: [
      {
        id: "create",
        value: "create" as const,
        label: "Create a new Photon project",
        hint: `Name: ${defaultName}`,
      },
      {
        id: "existing",
        value: "existing" as const,
        label: "Use an existing Photon project",
        hint: "Enter its project credentials",
      },
    ],
    recommended: "create" as const,
    required: true,
    editable: {
      key: "photon-project-name",
      value: "create" as const,
      label: "Name",
      recommended: defaultName,
      validate: (value) => (value.trim().length === 0 ? "Project name cannot be empty." : null),
    },
  });
  let photonProject: PhotonSetupPlan["photonProject"] = "create";
  if (project.value === "existing") {
    const projectId = await context.asker.ask(
      text({ key: "photon-project-id", message: "Photon project ID", required: true }),
    );
    const projectSecret = await askSecret(context, {
      key: "photon-project-secret",
      message: "Photon project secret",
      environment: "IMESSAGE_PROJECT_SECRET",
    });
    photonProject = { projectId: projectId.trim(), projectSecret };
  }
  const dedicatedLine =
    photonProject === "create" ? undefined : await deps.findDedicatedLine(photonProject);
  const phoneNumber =
    dedicatedLine === undefined
      ? await context.asker.ask(
          text({
            key: "photon-phone-number",
            message: "Your iMessage phone number",
            placeholder: "+15551234567",
            required: true,
            validate: validatePhotonPhoneNumber,
          }),
        )
      : undefined;
  const vercelProject =
    credentials === "vercel-connect" ? await context.resolveVercelProject("Photon") : undefined;
  return {
    agentName,
    credentials,
    photonProject,
    dedicatedLine,
    phoneNumber,
    photonProjectName: project.value === "create" ? (project.text ?? defaultName) : undefined,
    vercelProject,
  };
}

async function resolvePhotonProject(
  plan: PhotonSetupPlan,
  context: SetupApplyContext,
  deps: PhotonSetupDeps,
): Promise<PhotonManagedProject> {
  if (plan.photonProject !== "create")
    return deps.useProject({
      ...plan.photonProject,
      dedicatedLine: plan.dedicatedLine,
      phoneNumber: plan.phoneNumber,
    });
  if (plan.phoneNumber === undefined) throw new Error("Photon phone number is required.");
  const spinner = context.presenter.log.spinner?.("Waiting for Photon approval…");
  let authorizationAction:
    | ReturnType<SetupApplyContext["presenter"]["beginExternalAction"]>
    | undefined;
  try {
    const project = await deps.provisionProject({
      projectName: plan.photonProjectName ?? `eve · ${plan.agentName || "agent"}`,
      phoneNumber: plan.phoneNumber,
      signal: context.signal,
      onAuthorization(authorization) {
        authorizationAction = context.presenter.beginExternalAction({
          message: "Authorize Photon",
          url: authorization.verificationUrl,
          userCode: authorization.userCode,
        });
        deps.openUrl(authorization.verificationUrl);
      },
    });
    authorizationAction?.complete();
    return project;
  } finally {
    spinner?.stop();
  }
}

export async function applyPhotonSetup(
  plan: PhotonSetupPlan,
  context: SetupApplyContext,
  deps: PhotonSetupDeps = defaultDeps,
) {
  const managedProject = await resolvePhotonProject(plan, context, deps);
  try {
    const channelPath = join(context.appRoot, "agent/channels/photon.ts");
    if (plan.credentials === "vercel-connect") {
      const slug = await deps.deriveConnectorSlug(context.appRoot, plan.agentName);
      const connector = await deps.provisionConnector({
        credentials: managedProject,
        log: context.presenter.log,
        project: plan.vercelProject!,
        projectRoot: context.projectRoot,
        slug,
        signal: context.signal,
      });
      await deps.writeTextFile(channelPath, connectTemplate(connector.uid), {
        force: context.force,
      });
    } else {
      await deps.appendEnv(join(context.projectRoot, ".env.local"), {
        IMESSAGE_PROJECT_ID: managedProject.projectId,
        IMESSAGE_PROJECT_SECRET: managedProject.projectSecret,
      });
      await deps.writeTextFile(channelPath, PORTABLE_TEMPLATE, { force: context.force });
      context.presenter.nextSteps([
        "Deploy the agent, then create a Photon webhook pointing to https://<your-host>/eve/v1/photon.",
        "Copy the webhook signing secret into IMESSAGE_WEBHOOK_SECRET, alongside IMESSAGE_PROJECT_ID and IMESSAGE_PROJECT_SECRET, in your host's encrypted environment variables.",
      ]);
    }
    context.presenter.log.success("Scaffolded channel: photon");
    if (managedProject.assignedPhoneNumber !== undefined)
      context.presenter.note(managedProject.assignedPhoneNumber, "Text your agent", {
        tone: "success",
      });
    const dashboardUrl = `https://app.photon.codes/dashboard/${managedProject.projectId}`;
    context.presenter.note(dashboardUrl, "Photon project", { tone: "success" });
    return {
      facts: [
        { label: "Photon project dashboard", value: dashboardUrl, kind: "url" as const },
        ...(managedProject.assignedPhoneNumber === undefined
          ? []
          : [
              {
                label: "Agent phone number",
                value: managedProject.assignedPhoneNumber,
                kind: "phone" as const,
              },
            ]),
      ],
      deploymentRequired: true as const,
    };
  } catch (error) {
    await managedProject.cleanup().catch(() => {});
    throw error;
  }
}

export const PHOTON_SETUP = defineSetupIntegration({
  kind: "photon",
  label: "Photon",
  hint: "Messages through Photon",
  prepare: preparePhotonSetup,
  apply: applyPhotonSetup,
});
