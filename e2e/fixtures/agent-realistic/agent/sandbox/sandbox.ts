import { DefaultSandbox, defineSandbox } from "eve/sandbox";
import { JustBashSandbox } from "eve/sandbox/just-bash";

// Vercel Sandbox on Vercel, as a deployed agent gets; just-bash elsewhere (no Docker on runners).
export const environment = process.env.VERCEL
  ? DefaultSandbox.environment()
  : JustBashSandbox.environment({});

export default defineSandbox(async () => await environment.open());
