import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

async function importImages() {
  vi.resetModules();
  return import("#execution/sandbox/bindings/eve-image.js");
}

describe("eve sandbox image", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("pins both registries to the same Dockerfile content tag", async () => {
    vi.stubEnv("EVE_SANDBOX_IMAGE_TAG", "");
    const images = await importImages();
    const tag = images.DEFAULT_EVE_SANDBOX_IMAGE.replace("ghcr.io/vercel/eve:", "");

    expect(tag).toMatch(/^dockerfile-[0-9a-f]{12}$/);
    expect(images.VERCEL_EVE_SANDBOX_IMAGE).toBe(`vcr.vercel.com/vercel/eve/base:${tag}`);
  });

  it("installs pinned Corepack in the default sandbox image without conflicting shims", async () => {
    const dockerfile = await readFile(new URL("../../../../Dockerfile", import.meta.url), "utf8");

    expect(dockerfile).toMatch(/^\s*npm install --global corepack@\d+\.\d+\.\d+\b/m);
    expect(dockerfile).toContain(
      "rm -f /home/vercel-sandbox/.local/bin/pnpm /home/vercel-sandbox/.local/bin/pnpx /home/vercel-sandbox/.local/bin/yarn /home/vercel-sandbox/.local/bin/yarnpkg",
    );
  });

  it("uses EVE_SANDBOX_IMAGE_TAG for both registries", async () => {
    vi.stubEnv("EVE_SANDBOX_IMAGE_TAG", "latest");
    const images = await importImages();

    expect(images.DEFAULT_EVE_SANDBOX_IMAGE).toBe("ghcr.io/vercel/eve:latest");
    expect(images.VERCEL_EVE_SANDBOX_IMAGE).toBe("vcr.vercel.com/vercel/eve/base:latest");
  });

  it("pins the eve-git image to a content tag on both registries", async () => {
    vi.stubEnv("EVE_SANDBOX_IMAGE_TAG", "latest");
    const images = await importImages();
    const tag = images.DEFAULT_EVE_GIT_SANDBOX_IMAGE.replace("ghcr.io/vercel/eve-git:", "");

    expect(tag).toMatch(/^git-[0-9a-f]{12}$/);
    expect(images.VERCEL_EVE_GIT_SANDBOX_IMAGE).toBe(`vcr.vercel.com/vercel/eve/git:${tag}`);
  });
});
