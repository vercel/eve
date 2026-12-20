import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const assetsDir = join(packageRoot, "assets");
const require = createRequire(join(packageRoot, "package.json"));

const { quickjsAssetDigests } = await import("@workflow/core/runtime/quickjs-assets");

await rm(assetsDir, { force: true, recursive: true });
await mkdir(assetsDir, { recursive: true });

for (const [name, expectedDigest] of Object.entries(quickjsAssetDigests)) {
  const sourcePath = require.resolve(`quickjs-wasi/${name}`);
  const bytes = await readFile(sourcePath);
  const actualDigest = createHash("sha256").update(bytes).digest("hex");
  if (actualDigest !== expectedDigest) {
    throw new Error(
      `QuickJS asset "${name}" digest mismatch: expected ${expectedDigest} from @workflow/core, got ${actualDigest} from quickjs-wasi.`,
    );
  }
  await writeFile(join(assetsDir, name), bytes);
}
