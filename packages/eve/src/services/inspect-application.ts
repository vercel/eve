import {
  BuildManifestError,
  type BuildManifestResult,
  buildStaticManifest,
} from "#compiler/build-manifest.js";
import { DiscoveryProjectResolutionError } from "#discover/project.js";
import { type ApplicationInfo, getApplicationInfo } from "#internal/application/paths.js";
import {
  EVE_SESSION_ROUTE_PATH,
  EVE_SESSION_ROUTE_PATTERN,
  EVE_SESSION_STREAM_ROUTE_PATTERN,
} from "#protocol/routes.js";

export { classifyModelRouting } from "#internal/classify-model-routing.js";
export interface ApplicationInspectionMessaging {
  readonly createSessionRoutePath: string;
  readonly sessionMessagesRoutePattern: string;
  readonly streamRoutePattern: string;
}

export interface ApplicationInspection {
  readonly application: ApplicationInfo;
  readonly compiledState: BuildManifestResult | null;
  readonly messaging: ApplicationInspectionMessaging;
}

export async function inspectApplication(appRoot: string): Promise<ApplicationInspection> {
  const compiledState = await loadCompiledApplicationState(appRoot);
  const application = getApplicationInfo(compiledState?.project.appRoot ?? appRoot);

  return {
    application,
    compiledState,
    messaging: {
      createSessionRoutePath: EVE_SESSION_ROUTE_PATH,
      sessionMessagesRoutePattern: EVE_SESSION_ROUTE_PATTERN,
      streamRoutePattern: EVE_SESSION_STREAM_ROUTE_PATTERN,
    },
  };
}

async function loadCompiledApplicationState(appRoot: string): Promise<BuildManifestResult | null> {
  try {
    return await buildStaticManifest({
      startPath: appRoot,
    });
  } catch (error) {
    if (error instanceof BuildManifestError) {
      return error.result;
    }

    if (error instanceof DiscoveryProjectResolutionError) {
      return null;
    }

    throw error;
  }
}
