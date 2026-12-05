import { getLocalDevCapability } from "eve/local-dev";

import { defineSandbox } from "#public/definitions/sandbox.js";
import { HostSandbox } from "#sandbox/providers/host.js";
import { bindSandboxEnvironment, type SandboxSelector } from "#shared/sandbox-environment.js";

import { resolveSelfModificationConfig, type SelfModificationConfig } from "./config.js";
import { createDisabledSelfModificationSandbox } from "./disabled-sandbox.js";
import { isLocalDeveloper, isLocalSelfModificationEnabled } from "./mode.js";

export { isLocalDeveloper, isLocalSelfModificationEnabled };

export interface SelfModificationSandboxOptions {
  readonly config?: SelfModificationConfig;
}

export function defineSelfModificationSandbox(
  options: SelfModificationSandboxOptions = {},
): SandboxSelector {
  if (!isLocalSelfModificationEnabled(resolveSelfModificationConfig(options.config))) {
    return createDisabledSelfModificationSandbox();
  }
  const environment = HostSandbox.environment();
  return bindSandboxEnvironment(
    defineSandbox(() => {
      const capability = getLocalDevCapability();
      if (capability === undefined) {
        throw new Error(
          "Self-modification requires eve dev facilities for the authored source tree and watcher.",
        );
      }
      return environment.open({ cwd: capability.appRoot });
    }),
    environment,
  );
}
