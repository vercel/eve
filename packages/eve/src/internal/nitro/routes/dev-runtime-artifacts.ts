import { readDevelopmentRuntimeArtifactsRevision } from "#internal/nitro/dev-runtime-artifacts.js";
import { noStoreJsonResponse } from "#internal/nitro/routes/route-response.js";

export function handleDevRuntimeArtifactsRequest(input: {
  appRoot: string;
  serverId: string;
}): Response {
  return noStoreJsonResponse({
    ...readDevelopmentRuntimeArtifactsRevision(input.appRoot),
    serverId: input.serverId,
  });
}
