import { build } from "esbuild";
import { readFile, rename, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const output = "dist/extension/lib/blob-store.mjs";
await build({
  entryPoints: ["extension/lib/blob-store.ts"],
  outfile: `${output}.tmp`,
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  external: ["./config.js", "@vercel/oidc"],
  legalComments: "inline",
  plugins: [
    {
      name: "extension-imports",
      setup(build) {
        build.onResolve({ filter: /^\.\/config\.js$/ }, () => ({
          path: "./config.mjs",
          external: true,
        }));
      },
    },
  ],
  banner: {
    js: 'import { createRequire as __blobCreateRequire } from "node:module"; const require = __blobCreateRequire(import.meta.url);',
  },
});
await rename(`${output}.tmp`, output);

async function packageRoot(name, resolver = require) {
  let directory = dirname(resolver.resolve(name));
  for (;;) {
    try {
      const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
      if (manifest.name === name) return directory;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const parent = dirname(directory);
    if (parent === directory) throw new Error(`Cannot locate license for ${name}`);
    directory = parent;
  }
}
const notices = await Promise.all(
  [["@vercel/blob", "license.md", require]].map(async ([name, file, resolver]) => {
    const root = await packageRoot(name, resolver);
    const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    const text = await readFile(join(root, file), "utf8");
    return `${name}@${manifest.version} — ${manifest.license}\n${file}\n\n${text}`;
  }),
);
await writeFile(
  "dist/THIRD_PARTY_LICENSES.txt",
  `Bundled Blob SDK third-party notices\n\n${notices.join("\n\n----------------------------------------\n\n")}\n`,
);
