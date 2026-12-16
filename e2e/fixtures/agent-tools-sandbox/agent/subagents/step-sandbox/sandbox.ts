import { defineSandbox } from "eve/sandbox";
import { JustBashSandbox } from "eve/sandbox/just-bash";
import { VercelSandbox } from "eve/sandbox/vercel";

// Vercel Sandbox when deployed, and just-bash elsewhere so the eval needs no
// container runtime.
const isVercelDeployment = Boolean(
  process.env.VERCEL &&
  (process.env.VERCEL_DEPLOYMENT_ID || process.env.VERCEL_ENV || process.env.NOW_BUILDER),
);
export const environment = isVercelDeployment
  ? VercelSandbox.environment()
  : JustBashSandbox.environment();

export default defineSandbox(() => environment.open());
