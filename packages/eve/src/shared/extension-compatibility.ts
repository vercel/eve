import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import semver from "#compiled/semver/index.js";

export const EXTENSION_COMPATIBILITY_MANIFEST_KIND = "eve-extension";
export const EXTENSION_COMPATIBILITY_MANIFEST_FORMAT_VERSION = 3;
export const EXTENSION_COMPATIBILITY_MANIFEST_FILENAME = "_manifest.json";

export class UnsupportedExtensionManifestVersionError extends Error {}

export const EXTENSION_DISTRIBUTION_CONTRACT_MAJOR = 0;
export const SUPPORTED_EXTENSION_DISTRIBUTION_CONTRACT_MAJORS: readonly number[] = [0];

export interface ExtensionCompatibilityManifest {
  readonly kind: typeof EXTENSION_COMPATIBILITY_MANIFEST_KIND;
  readonly formatVersion: typeof EXTENSION_COMPATIBILITY_MANIFEST_FORMAT_VERSION;
  readonly builtWithEve: string;
  readonly contractMajor: number;
  readonly build?: { readonly externalDependencies: readonly string[] };
}

export type ExtensionVersionIncompatibility =
  | { readonly kind: "newer-eve"; readonly minimumVersion: string }
  | { readonly kind: "unsupported-contract"; readonly contractMajor: number };

export function checkExtensionVersionCompatibility(
  manifest: ExtensionCompatibilityManifest,
  consumerVersion: string,
  supportedMajors: readonly number[] = SUPPORTED_EXTENSION_DISTRIBUTION_CONTRACT_MAJORS,
): ExtensionVersionIncompatibility | undefined {
  if (!supportedMajors.includes(manifest.contractMajor)) {
    return { kind: "unsupported-contract", contractMajor: manifest.contractMajor };
  }
  if (
    semver.valid(consumerVersion) === null ||
    !semver.gte(consumerVersion, manifest.builtWithEve)
  ) {
    return { kind: "newer-eve", minimumVersion: manifest.builtWithEve };
  }
  return undefined;
}

const ALLOWED_MANIFEST_KEYS = new Set([
  "kind",
  "formatVersion",
  "builtWithEve",
  "contractMajor",
  "build",
]);

function validateExtensionCompatibilityManifest(
  value: unknown,
):
  | { readonly ok: true; readonly data: ExtensionCompatibilityManifest }
  | { readonly ok: false; readonly message: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, message: "Expected a JSON object." };
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_MANIFEST_KEYS.has(key)) {
      return { ok: false, message: `Unrecognized key "${key}".` };
    }
  }
  if (record.kind !== EXTENSION_COMPATIBILITY_MANIFEST_KIND) {
    return { ok: false, message: `Expected kind "${EXTENSION_COMPATIBILITY_MANIFEST_KIND}".` };
  }
  if (record.formatVersion !== EXTENSION_COMPATIBILITY_MANIFEST_FORMAT_VERSION) {
    return {
      ok: false,
      message: `Expected formatVersion ${EXTENSION_COMPATIBILITY_MANIFEST_FORMAT_VERSION}.`,
    };
  }
  if (typeof record.builtWithEve !== "string" || semver.valid(record.builtWithEve) === null) {
    return { ok: false, message: "Invalid eve version in builtWithEve." };
  }
  if (
    typeof record.contractMajor !== "number" ||
    !Number.isInteger(record.contractMajor) ||
    record.contractMajor < 0
  ) {
    return { ok: false, message: "Expected contractMajor to be a non-negative integer." };
  }
  let build: { readonly externalDependencies: readonly string[] } | undefined;
  if (record.build !== undefined) {
    if (typeof record.build !== "object" || record.build === null || Array.isArray(record.build)) {
      return { ok: false, message: "Expected build to be an object." };
    }
    const buildRecord = record.build as Record<string, unknown>;
    const buildKeys = Object.keys(buildRecord);
    if (buildKeys.length !== 1 || buildKeys[0] !== "externalDependencies") {
      return { ok: false, message: "Expected build to contain only externalDependencies." };
    }
    const deps = buildRecord.externalDependencies;
    if (!Array.isArray(deps) || !deps.every((dep) => typeof dep === "string" && dep.length > 0)) {
      return {
        ok: false,
        message: "Expected build.externalDependencies to be an array of non-empty strings.",
      };
    }
    build = { externalDependencies: deps };
  }
  return {
    ok: true,
    data: {
      kind: EXTENSION_COMPATIBILITY_MANIFEST_KIND,
      formatVersion: EXTENSION_COMPATIBILITY_MANIFEST_FORMAT_VERSION,
      builtWithEve: record.builtWithEve,
      contractMajor: record.contractMajor,
      ...(build !== undefined && { build }),
    },
  };
}

export function serializeExtensionCompatibilityManifest(
  manifest: ExtensionCompatibilityManifest,
): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export function parseExtensionCompatibilityManifest(
  raw: string,
  manifestPath: string,
): ExtensionCompatibilityManifest {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Extension compatibility manifest "${manifestPath}" is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (
    value !== null &&
    typeof value === "object" &&
    "kind" in value &&
    value.kind === EXTENSION_COMPATIBILITY_MANIFEST_KIND &&
    "formatVersion" in value &&
    (value.formatVersion === 1 || value.formatVersion === 2)
  ) {
    throw new UnsupportedExtensionManifestVersionError(
      `Extension compatibility manifest "${manifestPath}" uses the old epoch format.`,
    );
  }

  const parsed = validateExtensionCompatibilityManifest(value);
  if (!parsed.ok) {
    throw new Error(
      `Extension compatibility manifest "${manifestPath}" is invalid. ${parsed.message}`,
    );
  }
  return parsed.data;
}

export async function readExtensionCompatibilityManifest(
  manifestPath: string,
): Promise<ExtensionCompatibilityManifest> {
  return parseExtensionCompatibilityManifest(await readFile(manifestPath, "utf8"), manifestPath);
}

export async function writeExtensionCompatibilityManifest(
  distRoot: string,
  manifest: ExtensionCompatibilityManifest,
): Promise<void> {
  await writeFile(
    join(distRoot, EXTENSION_COMPATIBILITY_MANIFEST_FILENAME),
    serializeExtensionCompatibilityManifest(manifest),
    "utf8",
  );
}
