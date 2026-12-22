import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { pruneNonFlowQuickJSAssets } from "#internal/nitro/host/vercel-output.js";
import { WORKFLOW_FLOW_ASSETS_DIR } from "#internal/workflow-build/builder-support.js";

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describe("pruneNonFlowQuickJSAssets", () => {
  it("keeps __workflow_assets only in the dedicated workflow flow function directory", async () => {
    const outputDir = await mkdtemp(join(tmpdir(), "eve-vercel-quickjs-prune-"));
    try {
      const functionsDir = join(outputDir, "functions");
      const funcPaths = [
        "__server.func",
        "eve/__server.func",
        "_vercel/tasks.func",
        ".well-known/workflow/v1/flow.func",
        ".well-known/workflow/v1/step.func",
      ];
      for (const rel of funcPaths) {
        const assetsDir = join(functionsDir, rel, WORKFLOW_FLOW_ASSETS_DIR);
        await mkdir(assetsDir, { recursive: true });
        await writeFile(join(assetsDir, "quickjs.wasm"), "wasm");
      }
      await symlink("__server.func", join(functionsDir, "index.func"), "dir");

      await pruneNonFlowQuickJSAssets(outputDir, {
        routes: [
          {
            kind: "workflow",
            method: "ALL",
            path: "/.well-known/workflow/v1/flow",
            vercelFunction: "workflow-queue",
          },
        ],
      });

      expect(
        await exists(
          join(
            functionsDir,
            ".well-known/workflow/v1/flow.func",
            WORKFLOW_FLOW_ASSETS_DIR,
            "quickjs.wasm",
          ),
        ),
      ).toBe(true);
      for (const rel of [
        "__server.func",
        "eve/__server.func",
        "_vercel/tasks.func",
        ".well-known/workflow/v1/step.func",
      ]) {
        expect(await exists(join(functionsDir, rel, WORKFLOW_FLOW_ASSETS_DIR))).toBe(false);
      }
    } finally {
      await rm(outputDir, { force: true, recursive: true });
    }
  });
});
