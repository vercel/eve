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
});
await rename(`${output}.tmp`, output);

async function packageRoot(name) {
  let directory = dirname(require.resolve(name));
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
const root = await packageRoot("@vercel/blob");
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const notice = `${manifest.name}@${manifest.version} — ${manifest.license}\nlicense.md\n\n${await readFile(join(root, "license.md"), "utf8")}`;
await writeFile(
  "dist/THIRD_PARTY_LICENSES.txt",
  `Bundled Blob SDK third-party notices\n\n${notice}\n`,
);
