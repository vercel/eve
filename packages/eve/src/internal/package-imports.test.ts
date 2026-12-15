import { describe, expect, it } from "vitest";

import packageJson from "../../package.json" with { type: "json" };
import { resolveEveDistImport } from "./package-imports.js";

const root = "file:///app/node_modules/eve/dist/src/";
const parent = `${root}cli/run.js`;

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
      "#sandbox/runtime/bindings/just-bash-loader.js": {
        "eve-source": "./src/sandbox/runtime/bindings/just-bash-loader.ts",
        default: "./dist/src/sandbox/runtime/bindings/just-bash-loader.dist.js",
      },
      "#compiled/*": { "eve-source": "./.generated/compiled/*", default: "./dist/src/compiled/*" },
      "#*.js": { "eve-source": "./src/*.ts", default: "./dist/src/*.js" },
    });
  });

  it.each([
    ["#compiled/zod/index.js", `${root}compiled/zod/index.js`],
    ["#compiled/@vercel/oidc/index.js", `${root}compiled/@vercel/oidc/index.js`],
    ["#hosts/runtime/load-agent-modules.js", `${root}hosts/runtime/load-agent-modules.dist.js`],
    [
      "#hosts/runtime/inline-agent-layers-loader.js",
      `${root}hosts/runtime/inline-agent-layers-loader.js`,
    ],
    [
      "#hosts/workflow/default-world-modules.js",
      `${root}hosts/workflow/default-world-modules.dist.js`,
    ],
    [
      "#framework/adapters/next/with-eve-loader.js",
      `${root}framework/adapters/next/with-eve-loader.dist.js`,
    ],
    [
      "#sandbox/runtime/bindings/just-bash-loader.js",
      `${root}sandbox/runtime/bindings/just-bash-loader.dist.js`,
    ],
    ["#context/logging.js", `${root}context/logging.js`],
    ["#cli/dev/tui/tui.js", `${root}cli/dev/tui/tui.js`],
    ["#internal/node_modulesx.js", `${root}internal/node_modulesx.js`],
    ["./output.js", `${root}cli/output.js`],
    ["../internal/logging.js", `${root}internal/logging.js`],
  ])("maps %s", (specifier, expected) => {
    expect(resolveEveDistImport(specifier, parent, ["node", "import"], root)).toBe(expected);
  });

  it.each([
    ["a module outside eve's dist", "#context/logging.js", "file:///app/agent/agent.ts", []],
    ["the eve-source condition", "#context/logging.js", parent, ["eve-source", "import"]],
    ["a specifier no pattern matches", "#internal/logging", parent, []],
    ["a parent-directory segment", "#internal/../x.js", parent, []],
    ["a node_modules segment", "#compiled/node_modules/x.js", parent, []],
    ["an encoded character", "#internal/%2e%2e/x.js", parent, []],
    ["a bare specifier", "zod", parent, []],
    [
      "a dependency inlined under dist",
      "#context/logging.js",
      `${root}node_modules/dep/index.js`,
      [],
    ],
    ["a relative import leaving dist", "../../package.json.js", parent, []],
    ["a relative import without .js", "./data.json", parent, []],
  ])("leaves %s to Node", (_case, specifier, parentUrl, conditions) => {
    expect(resolveEveDistImport(specifier, parentUrl, conditions, root)).toBeUndefined();
  });
});
