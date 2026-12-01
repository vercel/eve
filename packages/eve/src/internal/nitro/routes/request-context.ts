import type { H3Event } from "nitro";

import { withVercelOidcProjectResolver } from "#channel/auth/vercel-oidc-project.js";
import { DEVELOPMENT_WORKFLOW_SECRET_ENV } from "#internal/application/dev-transport.js";
import { readTrustedDevelopmentClientAddress } from "#internal/nitro/dev-client-address.js";
import type { NitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";
import { readVercelProjectLink } from "#internal/vercel/project-link.js";
import { getWorld } from "#internal/workflow/runtime.js";
import { withLocalDevRequestScope } from "#runtime/local-dev-capability.js";

export function readVercelRequestId(headers: Headers): string | undefined {
  const requestId = headers.get("x-vercel-id")?.trim();
  return requestId === "" ? undefined : requestId;
}

export async function resolveAcceptedDeploymentId(
  config: NitroArtifactsConfig,
): Promise<string | undefined> {
  const hosted = process.env.VERCEL_DEPLOYMENT_ID?.trim();
  if (hosted !== undefined && hosted.length > 0) return validateDeploymentId(hosted);

  if (config.kind === "development" && process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV] === undefined) {
    return undefined;
  }
  return validateDeploymentId(await (await getWorld()).getDeploymentId());
}

function validateDeploymentId(deploymentId: string): string {
  if (deploymentId.length === 0 || deploymentId === "latest") {
    throw new Error("Channel ingress could not resolve an exact deployment id.");
  }
  return deploymentId;
}

export async function withDevelopmentVercelOidcContext<T>(
  config: NitroArtifactsConfig,
  request: Request,
  callback: () => Promise<T>,
): Promise<T> {
  if (config.kind !== "development") {
    return await callback();
  }

  return await withLocalDevRequestScope(
    request,
    async () =>
      await withVercelOidcProjectResolver(
        {
          request,
          resolveCurrentProject: async () => {
            const link = await readVercelProjectLink(config.appRoot);
            return link === undefined
              ? undefined
              : { environment: "development", projectId: link.projectId };
          },
        },
        callback,
      ),
  );
}

export function resolveRequestIp(event: H3Event, config: NitroArtifactsConfig): string | null {
  if (config.kind === "development") {
    const trusted = readTrustedDevelopmentClientAddress(
      event.req.headers,
      process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV],
    );
    if (trusted !== undefined) {
      return trusted;
    }
  }
  const ip = event.req.ip;
  return typeof ip === "string" && ip.length > 0 ? ip : null;
}
