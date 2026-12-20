import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import packageJson from "../../package.json" with { type: "json" };
import {
  resolveEveDistImport,
  resolveInstalledOpentelemetryApiEntry,
  selectOpentelemetryApiEntryCandidates,
} from "./package-imports.js";

const distRoot = "file:///app/node_modules/eve/dist/";
const root = `${distRoot}src/`;
const parent = `${root}cli/run.js`;
const vendorParent = `${distRoot}vendor/workflow-core.js`;

describe("resolveEveDistImport", () => {
  it("mirrors the default targets of eve's package imports", () => {
    expect(packageJson.imports).toEqual({
      "#hosts/runtime/load-agent-modules.js": {
        "eve-source": "./src/hosts/runtime/load-agent-modules.ts",
        default: "./dist/src/hosts/runtime/load-agent-modules.dist.js",
      },
      "#hosts/runtime/inline-agent-layers-loader.js": {
        "eve-source": "./src/hosts/runtime/inline-agent-layers-loader.ts",
        default: "./dist/src/hosts/runtime/inline-agent-layers-loader.js",
      },
      "#hosts/workflow/default-world-modules.js": {
        "eve-source": "./src/hosts/workflow/default-world-modules.ts",
        default: "./dist/src/hosts/workflow/default-world-modules.dist.js",
      },
      "#framework/adapters/next/with-eve-loader.js": {
        "eve-source": "./src/framework/adapters/next/with-eve-loader.ts",
        default: "./dist/src/framework/adapters/next/with-eve-loader.dist.js",
      },
      "#*.js": { "eve-source": "./src/*.ts", default: "./dist/src/*.js" },
    });
  });

  it.each([
    [
      "#hosts/runtime/load-agent-modules.js",
      parent,
      `${root}hosts/runtime/load-agent-modules.dist.js`,
    ],
    [
      "#hosts/runtime/inline-agent-layers-loader.js",
      parent,
      `${root}hosts/runtime/inline-agent-layers-loader.js`,
    ],
    [
      "#hosts/workflow/default-world-modules.js",
      parent,
      `${root}hosts/workflow/default-world-modules.dist.js`,
    ],
    [
      "#framework/adapters/next/with-eve-loader.js",
      parent,
      `${root}framework/adapters/next/with-eve-loader.dist.js`,
    ],
    ["#context/logging.js", parent, `${root}context/logging.js`],
    ["#cli/dev/tui/tui.js", parent, `${root}cli/dev/tui/tui.js`],
    ["#internal/node_modulesx.js", parent, `${root}internal/node_modulesx.js`],
    ["./output.js", parent, `${root}cli/output.js`],
    ["../internal/logging.js", parent, `${root}internal/logging.js`],
    ["../../vendor/commander.js", parent, `${distRoot}vendor/commander.js`],
    ["./_chunks/shared.js", vendorParent, `${distRoot}vendor/_chunks/shared.js`],
  ])("maps %s", (specifier, fromUrl, expected) => {
    expect(resolveEveDistImport(specifier, fromUrl, ["node", "import"], root)).toBe(expected);
  });

  it.each([
    ["a module outside eve's dist", "#context/logging.js", "file:///app/agent/agent.ts", []],
    ["the eve-source condition", "#context/logging.js", parent, ["eve-source", "import"]],
    ["a specifier no pattern matches", "#internal/logging", parent, []],
    ["a parent-directory segment", "#internal/../x.js", parent, []],
    ["a node_modules segment", "#internal/node_modules/x.js", parent, []],
    ["an encoded character", "#internal/%2e%2e/x.js", parent, []],
    ["a bare specifier", "zod", parent, []],
    ["a # import from dist/vendor", "#context/logging.js", vendorParent, []],
    [
      "a dependency inlined under dist",
      "#context/logging.js",
      `${root}node_modules/dep/index.js`,
      [],
    ],
    ["a relative import leaving dist", "../../../package.json.js", parent, []],
    ["a relative import without .js", "./data.json", parent, []],
  ])("leaves %s to Node", (_case, specifier, parentUrl, conditions) => {
    expect(resolveEveDistImport(specifier, parentUrl, conditions, root)).toBeUndefined();
  });
});

describe("resolveInstalledOpentelemetryApiEntry", () => {
  it("never selects bundler-only manifest.module for Node import on manifests without exports", () => {
    const manifest = {
      name: "@opentelemetry/api",
      version: "1.8.0",
      main: "build/src/index.js",
      module: "build/esm/index.js",
    };

    expect(selectOpentelemetryApiEntryCandidates(manifest, "import")).toEqual([
      "build/src/index.js",
      "index.js",
    ]);
    expect(selectOpentelemetryApiEntryCandidates(manifest, "module")).toEqual([
      "build/esm/index.js",
      "build/src/index.js",
      "index.js",
    ]);
  });

  it("selects Node-loadable main for import and ESM module for bundler resolution on installed @opentelemetry/api", () => {
    const startDirectory = dirname(fileURLToPath(import.meta.url));
    const importEntry = resolveInstalledOpentelemetryApiEntry(startDirectory, "import");
    const moduleEntry = resolveInstalledOpentelemetryApiEntry(startDirectory, "module");

    expect(importEntry).toBeDefined();
    expect(importEntry!.replaceAll("\\", "/")).toMatch(/\/build\/src\/index\.js$/u);
    expect(moduleEntry).toBeDefined();
    expect(moduleEntry!.replaceAll("\\", "/")).toMatch(/\/build\/esm\/index\.js$/u);
  });
});
