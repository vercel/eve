import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { exactRegex } from "#internal/bundler/filters.js";
import { workflowTransformFilename } from "#internal/workflow-build/workflow-file-identity.js";
import { applyWorkflowTransform } from "#internal/workflow-build/workflow-builders.js";

const WORKFLOW_TEST_OUTPUT_DIR = ".workflow-vitest";
const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url))
  .replaceAll("\\", "/")
  .replace(/\/$/u, "");
const WORKFLOW_VITEST_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ["eve/workflow", "../hosts/workflow/runtime/index.ts"],
  ["eve/experimental/workflow", "../public/experimental/workflow/index.ts"],
  ["workflow", "../hosts/workflow/runtime/index.ts"],
  ["eve/workflow/api", "../public/workflow/api.ts"],
  ["workflow/api", "../hosts/workflow/runtime/runtime.ts"],
  ["workflow/runtime", "../hosts/workflow/runtime/runtime.ts"],
  ["workflow/internal/builtins", "../hosts/workflow/runtime/builtins.ts"],
  ["workflow/errors", "../../.generated/compiled/@workflow/errors/index.js"],
  ["workflow/internal/private", "../../.generated/compiled/@workflow/core/private.js"],
];

interface Plugin {
  readonly name: string;
  readonly config?: () => unknown;
  readonly resolveId?: (source: string) => string | null;
  readonly transform?: (code: string, id: string) => unknown;
}

export function workflow(): Plugin[] {
  return [
    createWorkflowTransformPlugin(),
    {
      config() {
        return {
          resolve: {
            alias: WORKFLOW_VITEST_ALIASES.map(([specifier, target]) => ({
              find: exactRegex(specifier),
              replacement: fileURLToPath(new URL(target, import.meta.url)).replaceAll("\\", "/"),
            })),
          },
          test: {
            globalSetup: ["./test/setup/workflow-global-setup.ts"],
            setupFiles: ["./test/setup/workflow-setup.ts"],
          },
        };
      },
      name: "eve:workflow-vitest",
    },
  ];
}

function createWorkflowTransformPlugin(): Plugin {
  return {
    name: "eve:workflow-transform",
    resolveId(source: string) {
      if (!source.startsWith("file://")) return null;
      const url = new URL(source);
      return `${fileURLToPath(url).replaceAll("\\", "/")}${url.search}${url.hash}`;
    },
    async transform(code: string, id: string) {
      const normalizedId = id.replaceAll("\\", "/");

      if (
        normalizedId.includes(`/${WORKFLOW_TEST_OUTPUT_DIR}/`) ||
        normalizedId.includes("/node_modules/") ||
        !isJavaScriptLikePath(id) ||
        (!code.includes("use step") && !code.includes("use workflow"))
      ) {
        return null;
      }

      const transformed = await applyWorkflowTransform(
        workflowTransformFilename(PACKAGE_ROOT, id, PACKAGE_ROOT),
        code,
        "step",
        id,
        PACKAGE_ROOT,
      );

      return transformed.code === code ? null : { code: transformed.code, map: null };
    },
  };
}

function isJavaScriptLikePath(path: string): boolean {
  return /\.(?:[cm]?[jt]sx?)$/.test(path);
}

export function resolveWorkflowTestOutputDirectory(workingDir: string): string {
  return join(workingDir, WORKFLOW_TEST_OUTPUT_DIR);
}
