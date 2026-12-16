import type { VercelSandboxSession } from "#public/sandbox/vercel.js";
import { createVercelSandbox } from "#sandbox/runtime/bindings/vercel.js";
import type { VercelCreateOptions } from "#sandbox/runtime/bindings/vercel-sdk-types.js";
import {
  defineSandboxProvider,
  type SandboxProvider,
  type WithPrepareOption,
} from "#public/sandbox/provider.js";
import type {
  VercelSandboxCreateOptions,
  VercelSandboxRuntimeOptions,
} from "#sandbox/contracts/vercel-sandbox.js";

/** Vercel create options plus `prepare`, which receives a {@link VercelSandboxSession}. */
export type VercelSandboxEnvironmentOptions = WithPrepareOption<
  VercelSandboxCreateOptions,
  VercelSandboxSession
>;
export type { VercelSandboxRuntimeOptions } from "#sandbox/contracts/vercel-sandbox.js";

/** Sandbox provider that runs each session's sandbox as a persistent Vercel Sandbox. */
export const VercelSandbox: SandboxProvider<
  VercelSandboxEnvironmentOptions | undefined,
  VercelSandboxRuntimeOptions,
  VercelSandboxSession
> = defineSandboxProvider({
  name: "vercel",
  environment: (options: VercelSandboxCreateOptions) =>
    createVercelSandbox({ createOptions: options as VercelCreateOptions }),
});
