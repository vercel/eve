import type { Build } from "#platform/entities.js";
import { vercelBuild } from "#platform/vercel/build.js";

export { default as vercelPlatform } from "#platform/vercel/declaration.js";

export function builtInPlatformBuild(): Build {
  return vercelBuild;
}
