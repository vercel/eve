import { createHash } from "node:crypto";
import { readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { BUILD_DEPLOYMENT_ID_PATTERN } from "#execution/install-workflow-deployment-id.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { isErrnoCode, isObject } from "#shared/guards.js";

export const BUILD_DEPLOYMENT_ID_PLACEHOLDER = "eve_BUILD_DEPLOYMENT_ID_PLACEHOLDER_";
const READ_AHEAD = 16;

export interface BuildDeploymentFile {
  readonly relativePath: string;
  readonly bytes: Uint8Array;
}

export async function computeBuildDeploymentId(
  relativePaths: readonly string[],
  readBytes: (relativePath: string) => Promise<Uint8Array>,
  extraInputs: readonly string[] = [],
): Promise<string> {
  const hash = createHash("sha256");
  const append = (bytes: Uint8Array) => {
    hash.update(`${bytes.byteLength}:`);
    hash.update(bytes);
  };
  hash.update("eve-build-v1\0");
  const paths = relativePaths
    .filter((path) => path !== "nitro.json")
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const reads: Promise<Uint8Array>[] = [];
  const startRead = (index: number) => {
    if (index >= paths.length) return;
    const read = readBytes(paths[index]!);
    read.catch(() => undefined);
    reads[index] = read;
  };
  for (let index = 0; index < READ_AHEAD; index++) startRead(index);
  for (let index = 0; index < paths.length; index++) {
    const bytes = await reads[index]!;
    delete reads[index];
    startRead(index + READ_AHEAD);
    hash.update("file\0");
    append(Buffer.from(paths[index]!));
    append(bytes);
  }
  for (const input of [...extraInputs].sort()) {
    hash.update("input\0");
    append(Buffer.from(input));
  }
  return `eve_${hash.digest("hex").slice(0, 32)}`;
}

export function replaceBuildDeploymentId(
  files: readonly BuildDeploymentFile[],
  deploymentId: string,
): BuildDeploymentFile {
  const placeholder = Buffer.from(BUILD_DEPLOYMENT_ID_PLACEHOLDER);
  const replacement = Buffer.from(deploymentId);
  if (
    !BUILD_DEPLOYMENT_ID_PATTERN.test(deploymentId) ||
    replacement.length !== placeholder.length
  ) {
    throw new Error(
      "Invalid build deployment id: expected eve_ followed by 32 lowercase hex characters.",
    );
  }
  let match: { file: BuildDeploymentFile; offset: number } | undefined;
  let count = 0;
  for (const file of files) {
    const bytes = Buffer.from(file.bytes);
    for (
      let offset = bytes.indexOf(placeholder);
      offset !== -1;
      offset = bytes.indexOf(placeholder, offset + placeholder.length)
    ) {
      count++;
      match = { file, offset };
    }
  }
  if (count !== 1 || match === undefined) {
    throw new Error(
      `Cannot install build deployment id: expected exactly one workflow-world placeholder in server/**/*.mjs outside node_modules, found ${count}. This is an eve bug; please report it.`,
    );
  }
  const bytes = Buffer.from(match.file.bytes);
  replacement.copy(bytes, match.offset);
  return { relativePath: match.file.relativePath, bytes };
}

export async function stageBuildDeploymentId(outputDirectory: string): Promise<string> {
  const relativePaths = await collectOutputFiles(outputDirectory);
  const placeholder = Buffer.from(BUILD_DEPLOYMENT_ID_PLACEHOLDER);
  const candidates: BuildDeploymentFile[] = [];
  const deploymentId = await computeBuildDeploymentId(
    relativePaths,
    async (relativePath) => {
      const bytes = await readFile(join(outputDirectory, relativePath));
      if (mayContainPlaceholder(relativePath) && bytes.includes(placeholder)) {
        candidates.push({ relativePath, bytes });
      }
      return bytes;
    },
    [
      `eve@${resolveInstalledPackageInfo().version}`,
      `node@${process.version}`,
      await optionalPeerIdentity(outputDirectory),
    ],
  );
  const replacement = replaceBuildDeploymentId(candidates, deploymentId);
  await writeFile(join(outputDirectory, replacement.relativePath), replacement.bytes);
  return deploymentId;
}

async function collectOutputFiles(outputDirectory: string): Promise<string[]> {
  const relativePaths: string[] = [];
  const walk = async (relativeDirectory: string, ancestors: ReadonlySet<string>) => {
    const directory = join(outputDirectory, relativeDirectory);
    const canonicalDirectory = await realpath(directory);
    if (ancestors.has(canonicalDirectory)) {
      throw new Error(`Cannot hash build output: cyclic directory link at ${relativeDirectory}.`);
    }
    const nextAncestors = new Set([...ancestors, canonicalDirectory]);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      const info = entry.isSymbolicLink() ? await stat(join(outputDirectory, relativePath)) : entry;
      if (info.isDirectory()) await walk(relativePath, nextAncestors);
      else if (info.isFile()) relativePaths.push(relativePath);
      else throw new Error(`Cannot hash build output: unsupported file type at ${relativePath}.`);
    }
  };
  await walk("", new Set());
  return relativePaths;
}

function mayContainPlaceholder(relativePath: string): boolean {
  return (
    relativePath.startsWith("server/") &&
    relativePath.endsWith(".mjs") &&
    !relativePath.split("/").includes("node_modules")
  );
}

async function optionalPeerIdentity(outputDirectory: string): Promise<string> {
  const require = createRequire(join(outputDirectory, "server", "index.mjs"));
  let entryPath: string;
  try {
    entryPath = require.resolve("@opentelemetry/api");
  } catch (error) {
    if (isErrnoCode(error, "MODULE_NOT_FOUND")) {
      return "@opentelemetry/api@absent";
    }
    throw error;
  }
  for (let directory = dirname(entryPath); ; directory = dirname(directory)) {
    try {
      const manifest: unknown = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
      if (isObject(manifest) && manifest.name === "@opentelemetry/api") {
        if (typeof manifest.version === "string") {
          return `@opentelemetry/api@${manifest.version}`;
        }
      }
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
    }
    if (dirname(directory) === directory) {
      throw new Error(
        "Cannot compute build deployment id: @opentelemetry/api has no package version.",
      );
    }
  }
}
