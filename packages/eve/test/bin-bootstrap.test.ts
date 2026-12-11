import { describe, expect, it, vi } from "vitest";

import { ensureBuiltCli, runEveCli } from "../bin/eve.js";

const bootstrapOptions = {
  cliEntrypointPath: "/workspace/packages/eve/dist/src/cli/run.js",
  packageRoot: "/workspace/packages/eve",
  postBuildScriptPaths: [
    "/workspace/packages/eve/scripts/copy-compiled-assets.mjs",
    "/workspace/packages/eve/scripts/copy-docs.mjs",
    "/workspace/packages/eve/scripts/stamp-version-tokens.mjs",
  ],
  tscCliPath: "/workspace/node_modules/typescript/bin/tsc",
};
const workspaceBuildInputPaths = new Set([
  ...bootstrapOptions.postBuildScriptPaths,
  `${bootstrapOptions.packageRoot}/bin`,
  `${bootstrapOptions.packageRoot}/src`,
  `${bootstrapOptions.packageRoot}/scripts/vendor-compiled.mjs`,
  `${bootstrapOptions.packageRoot}/tsconfig.json`,
]);
const workspaceBuildCommands = [
  [
    process.execPath,
    [`${bootstrapOptions.packageRoot}/scripts/vendor-compiled.mjs`],
    { cwd: bootstrapOptions.packageRoot },
  ],
  [
    process.execPath,
    [bootstrapOptions.tscCliPath, "-p", "tsconfig.json"],
    { cwd: bootstrapOptions.packageRoot },
  ],
  ...bootstrapOptions.postBuildScriptPaths.map((scriptPath) => [
    process.execPath,
    [scriptPath],
    { cwd: bootstrapOptions.packageRoot },
  ]),
];

describe("eve CLI bootstrap", () => {
  it("fails before bootstrapping when Node.js is older than 24", async () => {
    const exists = vi.fn(async () => true);
    const importModule = vi.fn(async () => ({
      runCli: vi.fn(async () => {}),
    }));
    const runCommand = vi.fn(async () => {});

    await expect(
      runEveCli(["info"], bootstrapOptions, {
        exists,
        importModule,
        nodeVersion: "v23.11.0",
        runCommand,
      }),
    ).rejects.toThrow(
      "eve requires Node.js >=24. You are running v23.11.0. " +
        "Please install a compatible Node.js version and try again.",
    );

    expect(exists).not.toHaveBeenCalled();
    expect(importModule).not.toHaveBeenCalled();
    expect(runCommand).not.toHaveBeenCalled();
  });

  it.each(["v24.0.0-rc.1", "v24garbage"])(
    "rejects %s when it does not satisfy eve's package engine",
    async (nodeVersion) => {
      const exists = vi.fn(async () => true);
      const importModule = vi.fn(async () => ({
        runCli: vi.fn(async () => {}),
      }));
      const runCommand = vi.fn(async () => {});

      await expect(
        runEveCli(["info"], bootstrapOptions, {
          exists,
          importModule,
          nodeVersion,
          runCommand,
        }),
      ).rejects.toThrow(`You are running ${nodeVersion}.`);

      expect(exists).not.toHaveBeenCalled();
      expect(importModule).not.toHaveBeenCalled();
      expect(runCommand).not.toHaveBeenCalled();
    },
  );

  it("enforces upper bounds and gaps in the package engine range", async () => {
    const exists = vi.fn(async () => true);
    const importModule = vi.fn(async () => ({
      runCli: vi.fn(async () => {}),
    }));

    await expect(
      runEveCli(["info"], bootstrapOptions, {
        exists,
        importModule,
        nodeEngineRequirement: ">=24 <26",
        nodeVersion: "v26.0.0",
      }),
    ).rejects.toThrow("eve requires Node.js >=24 <26. You are running v26.0.0.");

    expect(exists).not.toHaveBeenCalled();
    expect(importModule).not.toHaveBeenCalled();
  });

  it("fails before bootstrapping when Bun runs the CLI", async () => {
    const exists = vi.fn(async () => true);
    const importModule = vi.fn(async () => ({
      runCli: vi.fn(async () => {}),
    }));

    await expect(
      runEveCli(["dev"], bootstrapOptions, {
        bunVersion: "1.4.5",
        exists,
        importModule,
        nodeVersion: "v24.3.0",
      }),
    ).rejects.toThrow(
      "eve requires Node.js >=24. You are running Bun 1.4.5. " +
        "Run the app without `--bun`, or make sure `node` on PATH is Node.js.",
    );

    expect(exists).not.toHaveBeenCalled();
    expect(importModule).not.toHaveBeenCalled();
  });

  it("validates simple >=N engine ranges without loading vendored semver", async () => {
    const runCli = vi.fn(async () => {});
    const exists = vi.fn(async (path: string) => path === bootstrapOptions.cliEntrypointPath);
    const importBootstrapModule = vi.fn(async () => {
      throw new Error("vendored semver should not be loaded for a simple >=N range");
    });
    const importModule = vi.fn(async () => ({ runCli }));

    await runEveCli(["info"], bootstrapOptions, {
      exists,
      importBootstrapModule,
      importModule,
      nodeEngineRequirement: ">=24",
      nodeVersion: "v24.0.0",
    });

    expect(importBootstrapModule).not.toHaveBeenCalled();
    expect(runCli).toHaveBeenCalledWith(["info"]);
  });

  it("rejects invalid engine ranges through vendored semver", async () => {
    await expect(
      runEveCli(["info"], bootstrapOptions, {
        nodeEngineRequirement: "not-a-range",
        nodeVersion: "v24.0.0",
      }),
    ).rejects.toThrow('eve declares an invalid Node.js engine range: "not-a-range".');
  });

  it("imports the compiled CLI when build output already exists", async () => {
    const runCli = vi.fn(async () => {});
    const exists = vi.fn(async () => true);
    const getLatestBuildInputMtimeMs = vi.fn(async () => 100);
    const getPathMtimeMs = vi.fn(async () => 200);
    const importModule = vi.fn(async () => ({
      runCli,
    }));
    const runCommand = vi.fn(async () => {});

    await runEveCli(["info"], bootstrapOptions, {
      exists,
      getLatestBuildInputMtimeMs,
      getPathMtimeMs,
      importModule,
      runCommand,
    });

    expect(runCommand).not.toHaveBeenCalled();
    expect(importModule).toHaveBeenCalledWith("file:///workspace/packages/eve/dist/src/cli/run.js");
    expect(runCli).toHaveBeenCalledWith(["info"]);
  });

  it("builds the CLI before importing when output is missing", async () => {
    const runCli = vi.fn(async () => {});
    let cliEntrypointExists = false;
    const exists = vi.fn(async (path: string) => {
      if (path === bootstrapOptions.cliEntrypointPath) {
        return cliEntrypointExists;
      }

      return workspaceBuildInputPaths.has(path);
    });
    const importModule = vi.fn(async () => ({
      runCli,
    }));
    const runCommand = vi.fn(async () => {
      cliEntrypointExists = true;
    });

    await runEveCli(["build"], bootstrapOptions, {
      exists,
      importModule,
      runCommand,
    });

    expect(runCommand.mock.calls).toEqual(workspaceBuildCommands);
    expect(importModule).toHaveBeenCalledWith("file:///workspace/packages/eve/dist/src/cli/run.js");
    expect(runCli).toHaveBeenCalledWith(["build"]);
  });

  it("rebuilds the CLI when the compiled output is stale", async () => {
    const runCli = vi.fn(async () => {});
    const exists = vi.fn().mockResolvedValue(true);
    const getLatestBuildInputMtimeMs = vi.fn(async () => 200);
    const getPathMtimeMs = vi.fn(async () => 100);
    const importModule = vi.fn(async () => ({
      runCli,
    }));
    const runCommand = vi.fn(async () => {});

    await runEveCli(["dev"], bootstrapOptions, {
      exists,
      getLatestBuildInputMtimeMs,
      getPathMtimeMs,
      importModule,
      runCommand,
    });

    expect(runCommand.mock.calls).toEqual(workspaceBuildCommands);
    expect(importModule).toHaveBeenCalledWith("file:///workspace/packages/eve/dist/src/cli/run.js");
    expect(runCli).toHaveBeenCalledWith(["dev"]);
  });

  it("trusts packaged build output when workspace sources are not installed", async () => {
    const runCli = vi.fn(async () => {});
    const exists = vi.fn(async (path: string) => path === bootstrapOptions.cliEntrypointPath);
    const getLatestBuildInputMtimeMs = vi.fn(async () => 200);
    const getPathMtimeMs = vi.fn(async () => 100);
    const importModule = vi.fn(async () => ({
      runCli,
    }));
    const runCommand = vi.fn(async () => {});

    await runEveCli(["info"], bootstrapOptions, {
      exists,
      getLatestBuildInputMtimeMs,
      getPathMtimeMs,
      importModule,
      runCommand,
    });

    expect(getLatestBuildInputMtimeMs).not.toHaveBeenCalled();
    expect(getPathMtimeMs).not.toHaveBeenCalled();
    expect(runCommand).not.toHaveBeenCalled();
    expect(importModule).toHaveBeenCalledWith("file:///workspace/packages/eve/dist/src/cli/run.js");
    expect(runCli).toHaveBeenCalledWith(["info"]);
  });

  it("does not attempt a workspace build without the vendor script", async () => {
    const availablePaths = new Set(workspaceBuildInputPaths);
    availablePaths.delete(`${bootstrapOptions.packageRoot}/scripts/vendor-compiled.mjs`);
    const exists = vi.fn(async (path: string) => availablePaths.has(path));
    const runCommand = vi.fn(async () => {});

    await expect(
      ensureBuiltCli(bootstrapOptions, {
        exists,
        runCommand,
      }),
    ).rejects.toThrow(
      `eve package at ${bootstrapOptions.packageRoot} does not include the sources required to rebuild the CLI.`,
    );

    expect(runCommand).not.toHaveBeenCalled();
  });

  it("fails when the CLI is missing from a packaged install", async () => {
    const exists = vi.fn(async () => false);
    const runCommand = vi.fn(async () => {});

    await expect(
      ensureBuiltCli(bootstrapOptions, {
        exists,
        runCommand,
      }),
    ).rejects.toThrow(
      `eve package at ${bootstrapOptions.packageRoot} does not include the sources required to rebuild the CLI.`,
    );

    expect(runCommand).not.toHaveBeenCalled();
  });

  it("fails when a bootstrap build does not create the CLI entrypoint", async () => {
    const exists = vi.fn(async (path: string) => workspaceBuildInputPaths.has(path));
    const runCommand = vi.fn(async () => {});

    await expect(
      ensureBuiltCli(bootstrapOptions, {
        exists,
        runCommand,
      }),
    ).rejects.toThrow(`Building eve did not produce ${bootstrapOptions.cliEntrypointPath}.`);
  });
});
