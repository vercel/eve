import {
  compileAgentForInspection,
  type CompileAgentResult,
  type FailedCompileAgentResult,
} from "#compiler/compile-agent.js";
import { type ApplicationInfo, getApplicationInfo } from "#internal/application/paths.js";
import {
  EVE_SESSION_ROUTE_PATH,
  EVE_SESSION_ROUTE_PATTERN,
  EVE_SESSION_STREAM_ROUTE_PATTERN,
} from "#protocol/routes.js";

export interface ApplicationInspectionMessaging {
  readonly createSessionRoutePath: string;
  readonly sessionMessagesRoutePattern: string;
  readonly streamRoutePattern: string;
}

export interface ApplicationInspection {
  readonly application: ApplicationInfo;
  readonly compiledState: CompileAgentResult | null;
  readonly compileFailure?: FailedCompileAgentResult;
  readonly messaging: ApplicationInspectionMessaging;
}

export async function inspectApplication(appRoot: string): Promise<ApplicationInspection> {
  const inspected = await compileAgentForInspection({ startPath: appRoot });
  const compiledState = inspected.kind === "compiled" ? inspected.result : null;
  const compileFailure = inspected.kind === "compile-failed" ? inspected.failure : undefined;
  const resolvedAppRoot =
    compiledState?.project.appRoot ?? compileFailure?.project.appRoot ?? appRoot;

  return {
    application: getApplicationInfo(resolvedAppRoot),
    compiledState,
    ...(compileFailure !== undefined && { compileFailure }),
    messaging: {
      createSessionRoutePath: EVE_SESSION_ROUTE_PATH,
      sessionMessagesRoutePattern: EVE_SESSION_ROUTE_PATTERN,
      streamRoutePattern: EVE_SESSION_STREAM_ROUTE_PATTERN,
    },
  };
}
