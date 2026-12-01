// Copies the root LICENSE and NOTICE into each Apache-2.0 package directory so
// they ship in its npm tarball (NOTICE must travel with it under Apache-2.0
// §4(d), and npm only packs it when present). `--clean` removes the copies,
// refusing to remove a file that differs from the root's.
//
//   node scripts/copy-package-license.mjs [--clean] <package-dir>...
import { copyFile, readFile, rm } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

const monorepoRoot = resolve(import.meta.dirname, "..");
const copiedLicense = "Apache-2.0";
const COPIED_FILES = ["LICENSE", "NOTICE"];

const args = process.argv.slice(2);
const clean = args[0] === "--clean";
const packageRoots = (clean ? args.slice(1) : args).map((arg) => resolve(process.cwd(), arg));
if (packageRoots.length === 0) throw new Error("Pass at least one package directory.");

const sourceTexts = new Map();
for (const fileName of COPIED_FILES) {
  sourceTexts.set(fileName, await readFile(join(monorepoRoot, fileName), "utf8"));
}

async function removeCopy(packageRoot, fileName, destinationPath) {
  let packageFileText;
  try {
    packageFileText = await readFile(destinationPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (packageFileText !== sourceTexts.get(fileName)) {
    throw new Error(
      `Refusing to remove ${relative(monorepoRoot, destinationPath)} because it does not match the root ${fileName}.`,
    );
  }
  await rm(destinationPath);
  console.log(`Removed ${fileName} from ${relative(monorepoRoot, packageRoot)}`);
}

for (const packageRoot of packageRoots) {
  const packageJson = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  if (packageJson.license !== copiedLicense) {
    throw new Error(
      `Cannot ${clean ? "remove" : "copy"} ${copiedLicense} LICENSE for ${packageJson.name}; package.json declares ${packageJson.license ?? "no license"}.`,
    );
  }
  for (const fileName of COPIED_FILES) {
    const destinationPath = join(packageRoot, fileName);
    if (clean) {
      await removeCopy(packageRoot, fileName, destinationPath);
    } else {
      await copyFile(join(monorepoRoot, fileName), destinationPath);
      console.log(`Copied ${fileName} to ${relative(monorepoRoot, destinationPath)}`);
    }
  }
}
