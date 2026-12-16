import { describe, expect, it, vi } from "vitest";

import { DockerUnavailableError } from "#sandbox/runtime/bindings/docker-cli.js";
import { createDockerSandboxHarness } from "#testing/sandbox/docker-sandbox-runtime.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

const createScratchDirectory = useTemporaryDirectories();

describe("docker CLI resolution", () => {
  it("fails with an actionable error when the docker executable is missing", async () => {
    vi.stubEnv("EVE_DOCKER_PATH", "/nonexistent/docker-binary");
    try {
      const appRoot = await createScratchDirectory("eve-docker-missing-");
      const engine = createDockerSandboxHarness();

      await expect(engine.prepare({ appRoot })).rejects.toThrow(DockerUnavailableError);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
