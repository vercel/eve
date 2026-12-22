import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { exactRegex } from "#internal/bundler/filters.js";
import { applyWorkflowTransform } from "#internal/workflow-build/workflow-builders.js";
import { workflowTransformFilename } from "#internal/workflow-build/workflow-file-identity.js";

const WORKFLOW_TEST_OUTPUT_DIR = ".workflow-vitest";
const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url))
  .replaceAll("\\", "/")
  .replace(/\/$/u, "");
const packageRequire = createRequire(join(PACKAGE_ROOT, "package.json"));
const useVendorDist = process.env.EVE_TEST_VENDOR_DIST === "1";
const WORKFLOW_VITEST_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ["eve/workflow", fileURLToPath(new URL("../hosts/workflow/runtime/index.ts", import.meta.url))],
  [
    "eve/experimental/workflow",
    fileURLToPath(new URL("../public/experimental/workflow/index.ts", import.meta.url)),
  ],
  ["workflow", fileURLToPath(new URL("../hosts/workflow/runtime/index.ts", import.meta.url))],
  ["eve/workflow/api", fileURLToPath(new URL("../public/workflow/api.ts", import.meta.url))],
  ["workflow/api", fileURLToPath(new URL("../hosts/workflow/runtime/runtime.ts", import.meta.url))],
  [
    "workflow/runtime",
    fileURLToPath(new URL("../hosts/workflow/runtime/runtime.ts", import.meta.url)),
  ],
  [
    "workflow/internal/builtins",
    fileURLToPath(new URL("../hosts/workflow/runtime/builtins.ts", import.meta.url)),
  ],
  [
    "workflow/errors",
    useVendorDist
      ? join(PACKAGE_ROOT, "dist", "vendor", "workflow-errors.js")
      : packageRequire.resolve("@workflow/errors"),
  ],
  [
    "workflow/internal/private",
    useVendorDist
      ? join(PACKAGE_ROOT, "dist", "vendor", "workflow-core-private.js")
      : join(dirname(packageRequire.resolve("@workflow/core")), "private.js"),
  ],
];

interface Plugin {
  name: string;
  enforce?: "pre" | "post";
  config?: () => Record<string, unknown>;
  resolveId?: (id: string) => string | undefined;
  transform?: (
    code: string,
    id: string,
  ) => Promise<{ code: string; map: null } | null> | { code: string; map: null } | null;
}

export function workflow(): Plugin[] {
  return [
    {
      name: "eve-workflow-vitest-config",
      config() {
        return {
          resolve: {
            alias: WORKFLOW_VITEST_ALIASES.map(([specifier, target]) => ({
              find: exactRegex(specifier),
              replacement: target.replaceAll("\\", "/"),
            })),
          },
          test: {
            globalSetup: [
              fileURLToPath(new URL("../../test/setup/workflow-global-setup.ts", import.meta.url)),
            ],
            setupFiles: [
              fileURLToPath(new URL("../../test/setup/workflow-setup.ts", import.meta.url)),
            ],
          },
        };
      },
    },
    createWorkflowTransformPlugin(),
  ];
}

function createWorkflowTransformPlugin(): Plugin {
  return {
    name: "eve-workflow-vitest-transform",
    enforce: "pre",
    resolveId(id: string) {
      if (!id.startsWith("file://")) {
        return undefined;
      }

      const url = new URL(id);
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
