import { loadDeclaration } from "./_shared.mjs";

export default {
  packageName: "devalue",
  compiledPath: "devalue",
  bundling: "standalone",
  declaration: await loadDeclaration("devalue.d.ts"),
};
