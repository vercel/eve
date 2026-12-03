import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { exactRegex } from "#internal/bundler/filters.js";
import { applyWorkflowTransform } from "#internal/workflow-bundle/workflow-builders.js";

const WORKFLOW_TEST_OUTPUT_DIR = ".workflow-vitest";
const PACKAGE_ROOT = fileURLToPath(new URL("../../..", import.meta.url))
  .replaceAll("\\", "/")
  .replace(/\/$/u, "");
const WORKFLOW_VITEST_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ["eve/workflow", "../workflow/index.ts"],
  ["eve/experimental/workflow", "../../public/experimental/workflow/index.ts"],
  ["workflow", "../workflow/index.ts"],
  ["eve/workflow/api", "../../public/workflow/api.ts"],
  ["workflow/api", "../workflow/runtime.ts"],
  ["workflow/runtime", "../workflow/runtime.ts"],
  ["workflow/internal/builtins", "../workflow/builtins.ts"],
  ["workflow/errors", "../../../.generated/compiled/@workflow/errors/index.js"],
  ["workflow/internal/private", "../../../.generated/compiled/@workflow/core/private.js"],
];

interface Plugin {
  readonly name: string;
  readonly config?: () => unknown;
  readonly resolveId?: (source: string) => string | null;
  readonly transform?: (code: string, id: string) => unknown;
}

export function createWorkflowVitestAliases(): ReadonlyArray<{
  readonly find: RegExp;
  readonly replacement: string;
}> {
  return WORKFLOW_VITEST_ALIASES.map(([specifier, target]) => ({
    find: exactRegex(specifier),
    replacement: fileURLToPath(new URL(target, import.meta.url)).replaceAll("\\", "/"),
  }));
}

export function workflow(): Plugin[] {
  return [
    createWorkflowTransformPlugin(),
    {
      config() {
        return {
          resolve: {
            alias: [...createWorkflowVitestAliases()],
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
        createRelativeTransformFilename(PACKAGE_ROOT, id),
        code,
        "step",
        id,
        PACKAGE_ROOT,
      );

      return transformed.code === code ? null : { code: transformed.code, map: null };
    },
  };
}

function createRelativeTransformFilename(workingDir: string, filePath: string): string {
  const normalizedWorkingDir = workingDir.replaceAll("\\", "/").replace(/\/$/, "");
  const normalizedFilepath = filePath.replaceAll("\\", "/");
  const lowerWorkingDir = normalizedWorkingDir.toLowerCase();
  const lowerFilepath = normalizedFilepath.toLowerCase();

  if (lowerFilepath.startsWith(`${lowerWorkingDir}/`)) {
    return normalizedFilepath.substring(normalizedWorkingDir.length + 1);
  }

  const relativePath = relative(workingDir, filePath).replaceAll("\\", "/");

  if (!relativePath.startsWith("../")) {
    return relativePath;
  }

  return relativePath
    .split("/")
    .filter((part) => part !== "..")
    .join("/");
}

function isJavaScriptLikePath(path: string): boolean {
  return /\.(?:[cm]?[jt]sx?)$/.test(path);
}

export function resolveWorkflowTestOutputDirectory(workingDir: string): string {
  return join(workingDir, WORKFLOW_TEST_OUTPUT_DIR);
}
