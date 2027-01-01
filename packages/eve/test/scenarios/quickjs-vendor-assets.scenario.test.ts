import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { runPnpmCommand } from "#testing/process-cli/run-pnpm-command.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

const execute = promisify(execFile);
const createTemporaryDirectory = useTemporaryDirectories();

describe("vendored QuickJS WASI assets", () => {
  it("loads SHA-256-verified QuickJS assets and builds a prebuilt baseline from packed eve alone", async () => {
    const eveTarball = process.env.EVE_SCENARIO_EVE_TARBALL_PATH;
    if (!eveTarball) throw new Error("Scenario setup did not pack eve.");

    const appDir = await createTemporaryDirectory("eve-quickjs-consumer-");
    await writeFile(
      join(appDir, "package.json"),
      JSON.stringify({
        name: "quickjs-vendor-consumer",
        private: true,
        type: "module",
        dependencies: { eve: `file:${eveTarball}` },
      }),
    );
    await writeFile(
      join(appDir, "pnpm-workspace.yaml"),
      "autoInstallPeers: false\nvirtualStoreType: project\n",
    );
    await runPnpmCommand({
      args: ["install", "--ignore-scripts", "--config.minimum-release-age=0"],
      cwd: appDir,
    });

    expect(existsSync(join(appDir, "node_modules", "quickjs-wasi"))).toBe(false);
    expect(existsSync(join(appDir, "node_modules", "@workflow", "core"))).toBe(false);

    const isolatedEnv = { ...process.env };
    delete isolatedEnv.NODE_PATH;

    const { stdout } = await execute(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        [
          'import { pathToFileURL } from "node:url";',
          'import { join } from "node:path";',
          `const appDir = ${JSON.stringify(appDir)};`,
          'const mod = await import(pathToFileURL(join(appDir, "node_modules", "eve", "dist", "src", "hosts", "workflow", "runtime", "quickjs-assets.js")).href);',
          "const assets = await mod.readQuickJSFlowAssets();",
          'const baseline = await mod.createQuickJSFlowBaseline("globalThis.__eveQuickjsTest = function() { return 42; };\\n");',
          "process.stdout.write(JSON.stringify({",
          "  assetNames: Object.keys(assets).sort(),",
          "  assetBytes: Object.values(assets).map((b) => b.byteLength),",
          "  hasBaseline: baseline !== undefined,",
          "  baselineAssetName: baseline?.assetName,",
          "  baselineBytes: baseline?.built?.asset?.byteLength ?? 0,",
          "  baselineError: baseline?.built?.error ?? null,",
          "}));",
        ].join("\n"),
      ],
      { cwd: appDir, env: isolatedEnv },
    );

    const result = JSON.parse(stdout) as {
      readonly assetBytes: readonly number[];
      readonly assetNames: readonly string[];
      readonly baselineAssetName?: string;
      readonly baselineBytes: number;
      readonly baselineError: unknown;
      readonly hasBaseline: boolean;
    };
    expect(result.assetNames).toEqual([
      "encoding.so",
      "headers.so",
      "quickjs.wasm",
      "structured-clone.so",
      "url.so",
    ]);
    expect(result.assetBytes.every((n) => n > 0)).toBe(true);
    expect(result.hasBaseline).toBe(true);
    expect(result.baselineAssetName).toBe("quickjs-baseline.bin");
    expect(result.baselineBytes).toBeGreaterThan(0);
    expect(result.baselineError).toBeNull();
  }, 180_000);
});
