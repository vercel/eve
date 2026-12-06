import { readFile, rm, writeFile } from "node:fs/promises";

const path = new URL("../package.json", import.meta.url);
const pkg = JSON.parse(await readFile(path, "utf8"));
if (pkg.exports !== undefined) delete pkg.exports["./tools"];
await writeFile(path, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
await rm(new URL("../dist/tools", import.meta.url), { recursive: true, force: true });
