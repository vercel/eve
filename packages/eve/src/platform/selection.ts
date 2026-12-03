import type { Build } from "#platform/entities.js";
import { vercelBuild } from "#platform/vercel/build.js";

export function builtInPlatformBuild(): Build {
  return vercelBuild;
}
