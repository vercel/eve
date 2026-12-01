import { cp, mkdir } from "node:fs/promises";
import { dirname, join, posix, resolve, sep } from "node:path";

import { isObject } from "#shared/guards.js";
import { pathExists } from "#shared/path-exists.js";
import { readOptionalFile } from "#shared/read-optional-file.js";

const NEXT_MIDDLEWARE_PATH = "/_middleware";

function resolveMiddlewareFunctionDirectory(
  outputDirectory: string,
  middlewarePath: string,
): string {
  const normalizedPath = posix.normalize(middlewarePath.replace(/^\/+/, ""));

  if (
    normalizedPath.length === 0 ||
    normalizedPath === "." ||
    normalizedPath === ".." ||
    normalizedPath.startsWith("../") ||
    normalizedPath.includes("\\") ||
    normalizedPath.includes("\0")
  ) {
    throw new Error(`Invalid Vercel middlewarePath: ${JSON.stringify(middlewarePath)}.`);
  }

  const functionsDirectory = resolve(outputDirectory, "functions");
  const functionDirectory = resolve(functionsDirectory, `${normalizedPath}.func`);

  if (!functionDirectory.startsWith(`${functionsDirectory}${sep}`)) {
    throw new Error(`Vercel middlewarePath escapes the functions directory: ${middlewarePath}.`);
  }

  return functionDirectory;
}

export async function copyHostMiddlewareFunctions(input: {
  readonly hostOutputDirectory: string;
  readonly serviceOutputDirectory: string;
}): Promise<void> {
  const configContents = await readOptionalFile(join(input.hostOutputDirectory, "config.json"));
  if (configContents === undefined) {
    return;
  }

  const config: unknown = JSON.parse(configContents);
  if (!isObject(config)) {
    return;
  }

  const middlewarePaths = new Set<string>();
  if (Array.isArray(config.routes)) {
    for (const route of config.routes) {
      if (isObject(route) && typeof route.middlewarePath === "string") {
        middlewarePaths.add(route.middlewarePath);
      }
    }
  }

  const nextMiddlewareDirectory = resolveMiddlewareFunctionDirectory(
    input.hostOutputDirectory,
    NEXT_MIDDLEWARE_PATH,
  );
  if (await pathExists(nextMiddlewareDirectory)) {
    middlewarePaths.add(NEXT_MIDDLEWARE_PATH);
  }

  for (const middlewarePath of middlewarePaths) {
    const sourceDirectory = resolveMiddlewareFunctionDirectory(
      input.hostOutputDirectory,
      middlewarePath,
    );
    const destinationDirectory = resolveMiddlewareFunctionDirectory(
      input.serviceOutputDirectory,
      middlewarePath,
    );

    await mkdir(dirname(destinationDirectory), { recursive: true });
    await cp(sourceDirectory, destinationDirectory, {
      force: true,
      recursive: true,
    });
  }
}
