import { describe, expect, it } from "vitest";

import { relativizeAppRootPaths, resolveAppRootPaths } from "#shared/portable-app-root.js";

describe("relativizeAppRootPaths", () => {
  it("rewrites paths under the app root and round-trips them to another root", () => {
    const data = {
      sourcePath: "/work/app/agent/tools/a.ts",
      other: "/api/route",
      root: "/work/app",
    };
    const portable = relativizeAppRootPaths(data, "/work/app");
    expect(portable).toEqual({
      sourcePath: "eve-app-root:agent/tools/a.ts",
      other: "/api/route",
      root: "eve-app-root:.",
    });
    expect(resolveAppRootPaths(portable, "/srv/bundle")).toEqual({
      sourcePath: "/srv/bundle/agent/tools/a.ts",
      other: "/api/route",
      root: "/srv/bundle",
    });
  });

  it("names an installed package path outside the app root by its package, dropping the install location", () => {
    const portable = relativizeAppRootPaths(
      {
        sourceRoot: "/repo/node_modules/.pnpm/@acme+crm@1.0.0/node_modules/@acme/crm/extension",
        nested: [{ entryPath: "C:\\repo\\node_modules\\eve\\dist\\extensions\\git\\index.js" }],
      },
      "/repo/agents/bot",
    );
    expect(portable).toEqual({
      sourceRoot: "eve-package:@acme/crm/extension",
      nested: [{ entryPath: "eve-package:eve/dist/extensions/git/index.js" }],
    });
  });

  it("writes any other path key outside the app root relative to it and leaves unrelated strings alone", () => {
    expect(
      relativizeAppRootPaths(
        { sourcePath: "/repo/packages/ext/src/a.ts", description: "/repo/packages/ext/src/a.ts" },
        "/repo/agents/bot",
      ),
    ).toEqual({
      sourcePath: "eve-app-root:../../packages/ext/src/a.ts",
      description: "/repo/packages/ext/src/a.ts",
    });
  });
});
