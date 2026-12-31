import type { BuildManifestResult } from "#compiler/build-manifest.js";
import type { ResolvedScheduleDefinition } from "#compiler/types.js";
import type { GeneratedCompiledArtifactsFiles } from "#internal/build/host/compiled-artifacts.js";
import type { ScheduleRegistration } from "#schedules/runtime/register.js";
import type { EveHostMode } from "#shared/host-mode.js";

export interface ApplicationBuildOptions {
  readonly host?: EveHostMode;
  readonly profileOutputPath?: string;
  readonly publicRoutePrefix?: string;
  readonly skipSandboxPrewarm: boolean;
  readonly workspaceMember?: boolean;
  readonly vercelServiceOutput?: {
    readonly hostOutputDirectory: string;
    readonly serviceOutputDirectory: string;
  };
}

export interface ProductionServerHandle {
  close(): Promise<void>;
  forceClose?(): void;
  url: string;
  wait(): Promise<void>;
}

export interface PreparedApplicationHost {
  appRoot: string;
  compileResult: BuildManifestResult;
  compiledArtifacts: GeneratedCompiledArtifactsFiles;
  scheduleRegistrations: readonly ScheduleRegistration[];
  schedules: readonly ResolvedScheduleDefinition[];
  workflowBuildDir: string;
}
