import { access, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { normalizeEsmImportSpecifier } from "#internal/application/import-specifier.js";
import { resolveWorkflowModulePath } from "#internal/application/package.js";

import {
  bundleFinalWorkflowOutput,
  WORKFLOW_FLOW_ASSETS_DIR,
  WORKFLOW_FLOW_ASSETS_DIR_PLACEHOLDER,
  workflowQuickJSBaselineHeaderPath,
} from "./builder-support.js";

describe("bundleFinalWorkflowOutput", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("writes the driver code as a text asset beside a wrapper with resolved runtime imports", async () => {
    vi.stubEnv("WORKFLOW_VM", "");
    vi.stubEnv("WORKFLOW_QUICKJS_PREBUILT_BASELINE", "");
    const dir = await mkdtemp(join(tmpdir(), "eve-workflow-runtime-facade-"));
    const target = join(dir, "workflows.mjs");
    const workflowCode = [
      "globalThis.__private_workflows = new Map();",
      "//# sourceMappingURL=data:application/json;base64,ZmFrZQ==",
    ].join("\n");

    try {
      const result = await bundleFinalWorkflowOutput({
        code: workflowCode,
        outfile: target,
        queueNamespace: "evetest",
        stepRegistrationsPath: join(dir, "steps.mjs"),
      });

      const source = await readFile(target, "utf8");
      const runtimeSpecifier = normalizeEsmImportSpecifier(
        resolveWorkflowModulePath("workflow/runtime"),
      );
      const codePath = join(dir, "workflows.code.txt");
      expect(result.quickjsAssetsDir).toBeUndefined();
      expect(source).toContain(`from ${JSON.stringify(runtimeSpecifier)}`);
      expect(source).toContain(
        `import workflowCode from ${JSON.stringify(`text:${codePath.replaceAll("\\", "/")}`)};`,
      );
      expect(source).not.toContain("globalThis.__private_workflows");
      expect(source).toContain('workflowEntrypoint(workflowCode, { namespace: "evetest" })');
      expect(source).toContain(
        'import { __steps_registered as __eveWorkflowStepsRegistered } from "./steps.mjs";',
      );
      expect(source).toContain("void __eveWorkflowStepsRegistered;");
      expect(source).not.toContain('from "workflow/runtime"');
      expect(await readFile(codePath, "utf8")).toBe(`${workflowCode}\n`);
      await expect(access(join(dir, WORKFLOW_FLOW_ASSETS_DIR))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("emits QuickJS assets, prebuilt baseline, and asset loader when workflowVm is quickjs", async () => {
    vi.stubEnv("WORKFLOW_VM", "");
    vi.stubEnv("WORKFLOW_QUICKJS_PREBUILT_BASELINE", "");
    const dir = await mkdtemp(join(tmpdir(), "eve-workflow-quickjs-assets-"));
    const target = join(dir, "workflows.mjs");
    const workflowCode = "globalThis.__private_workflows = new Map();";

    try {
      const result = await bundleFinalWorkflowOutput({
        code: workflowCode,
        outfile: target,
        queueNamespace: "evetest",
        workflowVm: "quickjs",
      });

      expect(result.quickjsAssetsDir).toBe(join(dir, WORKFLOW_FLOW_ASSETS_DIR));
      const assetFiles = (await readdir(result.quickjsAssetsDir!)).sort();
      expect(assetFiles).toEqual([
        "encoding.so",
        "headers.so",
        "quickjs-baseline.bin",
        "quickjs.wasm",
        "structured-clone.so",
        "url.so",
      ]);

      const headerPath = workflowQuickJSBaselineHeaderPath(target);
      const header = JSON.parse(await readFile(headerPath, "utf8")) as {
        readonly v: number;
        readonly engineId: string;
        readonly digest?: string;
      };
      expect(header.v).toBe(2);
      expect(header.engineId).toBeTruthy();
      expect(header.digest).toBeTruthy();

      const source = await readFile(target, "utf8");
      expect(source).toContain(
        `import __eveQuickjsBaselineJson from ${JSON.stringify(`text:${headerPath.replaceAll("\\", "/")}`)};`,
      );
      expect(source).toContain(WORKFLOW_FLOW_ASSETS_DIR_PLACEHOLDER);
      expect(source).toContain("loadAsset: __eveWorkflowLoadAsset");
      expect(source).toContain("quickjsBaseline: JSON.parse(__eveQuickjsBaselineJson)");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("ships QuickJS engine files without prebuilding the baseline when WORKFLOW_QUICKJS_PREBUILT_BASELINE=0", async () => {
    vi.stubEnv("WORKFLOW_VM", "quickjs");
    vi.stubEnv("WORKFLOW_QUICKJS_PREBUILT_BASELINE", "0");
    const dir = await mkdtemp(join(tmpdir(), "eve-workflow-quickjs-no-baseline-"));
    const target = join(dir, "workflows.mjs");

    try {
      const result = await bundleFinalWorkflowOutput({
        code: "globalThis.__private_workflows = new Map();",
        outfile: target,
        queueNamespace: "evetest",
      });

      expect(result.quickjsAssetsDir).toBe(join(dir, WORKFLOW_FLOW_ASSETS_DIR));
      const assetFiles = (await readdir(result.quickjsAssetsDir!)).sort();
      expect(assetFiles).toEqual([
        "encoding.so",
        "headers.so",
        "quickjs.wasm",
        "structured-clone.so",
        "url.so",
      ]);
      const source = await readFile(target, "utf8");
      expect(source).toContain("loadAsset: __eveWorkflowLoadAsset");
      expect(source).not.toContain("quickjsBaseline");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("lets WORKFLOW_VM=node override workflowVm: quickjs without emitting QuickJS assets", async () => {
    vi.stubEnv("WORKFLOW_VM", "node");
    const dir = await mkdtemp(join(tmpdir(), "eve-workflow-vm-override-node-"));
    const target = join(dir, "workflows.mjs");

    try {
      const result = await bundleFinalWorkflowOutput({
        code: "globalThis.__private_workflows = new Map();",
        outfile: target,
        queueNamespace: "evetest",
        workflowVm: "quickjs",
      });

      expect(result.quickjsAssetsDir).toBeUndefined();
      const source = await readFile(target, "utf8");
      expect(source).not.toContain("loadAsset");
      expect(source).not.toContain("quickjsBaseline");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid WORKFLOW_VM values and fails the build when a QuickJS bundle throws at evaluation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eve-workflow-quickjs-errors-"));
    const target = join(dir, "workflows.mjs");

    try {
      vi.stubEnv("WORKFLOW_VM", "QuickJS");
      await expect(
        bundleFinalWorkflowOutput({
          code: "globalThis.__private_workflows = new Map();",
          outfile: target,
          queueNamespace: "evetest",
        }),
      ).rejects.toThrow("Invalid WORKFLOW_VM value");

      vi.stubEnv("WORKFLOW_VM", "");
      await expect(
        bundleFinalWorkflowOutput({
          code: 'throw new Error("boom during quickjs init");',
          outfile: target,
          queueNamespace: "evetest",
          workflowVm: "quickjs",
        }),
      ).rejects.toThrow("The workflow bundle threw while evaluating in the QuickJS engine");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
