import { createPromptCommandOutput, withPhase, type ChannelSetupLog } from "#setup/cli/index.js";
import { detectPackageManager } from "#setup/package-manager.js";
import {
  packageManagerInstallSucceeded,
  runPackageManagerInstall,
} from "#setup/primitives/pm/run.js";

export async function installScaffoldDependencies(input: {
  changed: boolean;
  log: ChannelSetupLog;
  projectPath: string;
  signal?: AbortSignal;
}): Promise<void> {
  if (!input.changed) return;
  const packageManager = await detectPackageManager(input.projectPath);
  const installResult = await withPhase(
    input.log,
    `Installing integration dependencies (${packageManager.kind} install)...`,
    () =>
      runPackageManagerInstall(packageManager.kind, input.projectPath, {
        onOutput: createPromptCommandOutput(input.log),
        signal: input.signal,
      }),
  );
  if (packageManagerInstallSucceeded(installResult)) return;
  input.log.warning(
    `Dependency installation failed. The integration stays unloadable until \`${packageManager.kind} install\` or a deploy succeeds.`,
  );
}

export function reportOverwrittenFiles(
  log: ChannelSetupLog,
  files: readonly string[] | undefined,
): void {
  for (const filePath of files ?? []) log.warning(`Overwrote ${filePath}`);
}
