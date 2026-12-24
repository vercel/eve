import { createJustBashSandboxProvider } from "#sandbox/runtime/bindings/just-bash.js";
import type { JustBashSandboxCreateOptions } from "#sandbox/contracts/just-bash-sandbox.js";
import {
  defineSandboxProvider,
  type SandboxSession,
  type WithPrepareOption,
} from "#sandbox/contracts/provider.js";

/** just-bash create options plus `prepare`, which receives a {@link SandboxSession}. */
export type JustBashEnvironmentOptions = WithPrepareOption<
  JustBashSandboxCreateOptions,
  SandboxSession
>;

/**
 * Sandbox provider that gives each session a pure-JavaScript shell and virtual filesystem, with no
 * container, VM, native processes, or network isolation.
 */
export const JustBashSandbox = defineSandboxProvider({
  name: "just-bash",
  environment: (options: JustBashSandboxCreateOptions) => createJustBashSandboxProvider(options),
});
