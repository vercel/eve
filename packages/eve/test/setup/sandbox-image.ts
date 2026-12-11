import { spawnSync } from "node:child_process";

interface ResolveSandboxImageModule {
  resolveSandboxImage(): void;
}

export default async function resolveTestSandboxImage(): Promise<void> {
  if (process.env.EVE_SANDBOX_IMAGE_TAG?.trim()) return;
  if (spawnSync("docker", ["buildx", "version"], { stdio: "ignore" }).status !== 0) return;
  const moduleUrl = new URL("../../../../scripts/resolve-sandbox-image.mjs", import.meta.url);
  const { resolveSandboxImage } = (await import(moduleUrl.href)) as ResolveSandboxImageModule;
  resolveSandboxImage();
}
