import { defineSandbox } from "eve/sandbox";
import { VercelSandbox } from "eve/sandbox/vercel";

/**
 * The hosted sandbox every specialist runs in.
 *
 * @remarks
 * An agent with skill `references/` files needs a sandbox to materialize them: static `SKILL.md`
 * instructions load without one, but the files beside it do not. Subagents inherit nothing, so each
 * of the five specialists declares the same sandbox, and this factory keeps that one definition.
 *
 * The returned `environment` is exported by the calling `sandbox.ts` because `eve build` prepares
 * the environment, including that agent's skill files, before any session exists.
 *
 * @returns The sandbox configuration and the environment it opens.
 *
 * @see {@link https://vercel.com/docs/sandbox | Vercel Sandbox}
 */
export const createSpecialistSandbox = () => {
  const environment = VercelSandbox.environment();
  return { environment, sandbox: defineSandbox(() => environment.open()) };
};
