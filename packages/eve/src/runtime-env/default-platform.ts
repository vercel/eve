import type { PlatformDeclaration } from "#platform/declaration.js";
import vercelRuntimePlatform from "#platform/vercel/runtime-declaration.js";

export function defaultProcessPlatform(): PlatformDeclaration<unknown> | undefined {
  return vercelRuntimePlatform;
}
