import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

interface ResolveSandboxImageModule {
  resolveSandboxImage(): void;
}

export const GATEWAY_MODEL_IDS_ENV = "EVE_TEST_GATEWAY_MODEL_IDS";

const DOCKER_PROBE_TIMEOUT_MS = 5_000;
const SCANNED_FILE_EXTENSIONS = new Set([".cts", ".js", ".json", ".mjs", ".mts", ".ts"]);
const IGNORED_DIRECTORY_NAMES = new Set([
  ".eve",
  ".git",
  ".output",
  ".swc",
  ".turbo",
  "coverage",
  "dist",
  "node_modules",
]);
const explicitModelIdPattern = /(?:model|runtimeModelId)\s*:\s*["']([^"'\\]+\/[^"'\\]+)["']/g;
const assignedModelIdPattern = /runtimeModelId\s*=\s*["']([^"'\\]+\/[^"'\\]+)["']/g;
const providerFirstPattern =
  /provider\s*:\s*["']([^"'\\]+)["'][\s\S]{0,400}?modelId\s*:\s*["']([^"'\\]+)["']/g;
const modelIdFirstPattern =
  /modelId\s*:\s*["']([^"'\\]+)["'][\s\S]{0,400}?provider\s*:\s*["']([^"'\\]+)["']/g;

const SCANNED_ROOTS = [
  resolvePathFromSetup(".."),
  resolvePathFromSetup("../../src/testing/scenario-apps"),
];

export function scanGatewayModelIds(): readonly string[] {
  const ids = new Set<string>();
  for (const rootPath of SCANNED_ROOTS) scanDirectory(rootPath, ids);
  return [...ids].sort();
}

export function readPublishedGatewayModelIds(): readonly string[] | undefined {
  const published = process.env[GATEWAY_MODEL_IDS_ENV];
  if (published === undefined || published.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(published);
    if (!Array.isArray(parsed)) return undefined;
    const ids = parsed.filter(
      (id: unknown): id is string => typeof id === "string" && id.length > 0,
    );
    return ids.length === parsed.length ? ids : undefined;
  } catch {
    return undefined;
  }
}

export function publishGatewayModelIds(): void {
  process.env[GATEWAY_MODEL_IDS_ENV] ??= JSON.stringify(scanGatewayModelIds());
}

function scanDirectory(directoryPath: string, ids: Set<string>): void {
  for (const entry of readdirSync(directoryPath, { withFileTypes: true, recursive: false })) {
    if (IGNORED_DIRECTORY_NAMES.has(entry.name)) continue;

    const entryPath = join(directoryPath, entry.name);

    if (entry.isDirectory()) {
      scanDirectory(entryPath, ids);
      continue;
    }

    if (!entry.isFile() || !SCANNED_FILE_EXTENSIONS.has(extname(entry.name))) continue;

    scanSource(readFileSync(entryPath, "utf8"), ids);
  }
}

function scanSource(source: string, ids: Set<string>): void {
  for (const match of source.matchAll(explicitModelIdPattern)) {
    if (match[1] !== undefined) ids.add(match[1]);
  }

  for (const match of source.matchAll(assignedModelIdPattern)) {
    if (match[1] !== undefined) ids.add(match[1]);
  }

  for (const match of source.matchAll(providerFirstPattern)) {
    const provider = match[1];
    const modelId = match[2];
    if (provider !== undefined && modelId !== undefined) ids.add(`${provider}/${modelId}`);
  }

  for (const match of source.matchAll(modelIdFirstPattern)) {
    const provider = match[1];
    const modelId = match[2];
    if (provider !== undefined && modelId !== undefined) ids.add(`${provider}/${modelId}`);
  }
}

function resolvePathFromSetup(relativePath: string): string {
  return fileURLToPath(new URL(relativePath, import.meta.url));
}

export default async function resolveTestSandboxImage(): Promise<void> {
  publishGatewayModelIds();
  if (process.env.EVE_SANDBOX_IMAGE_TAG?.trim()) return;
  const probe = spawnSync("docker", ["buildx", "version"], {
    stdio: "ignore",
    timeout: DOCKER_PROBE_TIMEOUT_MS,
  });
  if (probe.status !== 0) return;
  const moduleUrl = new URL("../../../../scripts/resolve-sandbox-image.mjs", import.meta.url);
  const { resolveSandboxImage } = (await import(moduleUrl.href)) as ResolveSandboxImageModule;
  resolveSandboxImage();
}
