import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type TokenSource =
  | { kind: "eve-version" }
  | { kind: "eve-node-engine" }
  | { kind: "catalog"; packageName: string };

const TOKEN_SOURCES: Readonly<Record<string, TokenSource>> = {
  EVE_PACKAGE_VERSION: { kind: "eve-version" },
  EVE_PACKAGE_DEPENDENCY_VERSION: { kind: "eve-version" },
  NODE_ENGINE: { kind: "eve-node-engine" },
  AI_SDK_VERSION: { kind: "catalog", packageName: "ai" },
  CONNECT_VERSION: { kind: "catalog", packageName: "@vercel/connect" },
  NEXT_VERSION: { kind: "catalog", packageName: "next" },
  REACT_VERSION: { kind: "catalog", packageName: "react" },
  REACT_DOM_VERSION: { kind: "catalog", packageName: "react-dom" },
  STREAMDOWN_VERSION: { kind: "catalog", packageName: "streamdown" },
  ZOD_VERSION: { kind: "catalog", packageName: "zod" },
  TYPESCRIPT_VERSION: { kind: "catalog", packageName: "typescript" },
  TYPES_REACT_VERSION: { kind: "catalog", packageName: "@types/react" },
  TYPES_REACT_DOM_VERSION: { kind: "catalog", packageName: "@types/react-dom" },
};

function tokenSource(token: string): TokenSource | undefined {
  if (token.length <= 4 || !token.startsWith("__") || !token.endsWith("__")) return undefined;
  const name = token.slice(2, -2);
  return Object.hasOwn(TOKEN_SOURCES, name) ? TOKEN_SOURCES[name] : undefined;
}

const EVE_PACKAGE_NAME = "eve";

const DEV_TREE_MARKER = "scripts/stamp-version-tokens.mjs";

const resolvedTokens = new Map<string, string>();

function findEvePackageRoot(): string | undefined {
  let directory = dirname(realpathSync(fileURLToPath(import.meta.url)));
  while (true) {
    const packageJsonPath = join(directory, "package.json");
    if (existsSync(packageJsonPath)) {
      const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as { name?: unknown };
      if (packageJson.name === EVE_PACKAGE_NAME) return directory;
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

function findWorkspaceManifest(packageRoot: string): string | undefined {
  let directory = packageRoot;
  while (true) {
    const manifestPath = join(directory, "pnpm-workspace.yaml");
    if (existsSync(manifestPath)) return manifestPath;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

function readCatalogVersion(manifestPath: string, packageName: string): string | undefined {
  const lines = readFileSync(manifestPath, "utf8").split(/\r?\n/);
  let inCatalog = false;
  for (const line of lines) {
    if (/^catalog:\s*$/.test(line)) {
      inCatalog = true;
      continue;
    }
    if (!inCatalog) continue;
    if (/^\S/.test(line)) break;
    const match = line.match(/^\s+(?:"([^"]+)"|([\w@/.-]+)):\s*"([^"]+)"/);
    if (!match) continue;
    if ((match[1] ?? match[2]) === packageName) return match[3];
  }
  return undefined;
}

function resolveTokenFromDevTree(token: string): string | undefined {
  const source = tokenSource(token);
  if (source === undefined) return undefined;
  try {
    const packageRoot = findEvePackageRoot();
    if (packageRoot === undefined || !existsSync(join(packageRoot, DEV_TREE_MARKER))) {
      return undefined;
    }
    if (source.kind === "eve-version") {
      const packageJson = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
        version?: unknown;
      };
      return typeof packageJson.version === "string" ? packageJson.version : undefined;
    }
    if (source.kind === "eve-node-engine") {
      const packageJson = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
        engines?: { node?: unknown };
      };
      const node = packageJson.engines?.node;
      return typeof node === "string" ? node : undefined;
    }
    const manifestPath = findWorkspaceManifest(packageRoot);
    if (manifestPath === undefined) return undefined;
    return readCatalogVersion(manifestPath, source.packageName);
  } catch {
    return undefined;
  }
}

export function resolveVersionToken(field: string, value: string): string {
  if (!value.startsWith("__")) return value;
  const cached = resolvedTokens.get(value);
  if (cached !== undefined) return cached;
  const resolved = resolveTokenFromDevTree(value);
  if (resolved === undefined) {
    throw new Error(
      `Scaffold received unstamped version token (${field}=${value}). ` +
        "Build eve before using its dist entrypoint.",
    );
  }
  resolvedTokens.set(value, resolved);
  return resolved;
}

export function resolveConnectPackageVersion(version?: string): string {
  return resolveVersionToken("connectPackageVersion", version ?? "__CONNECT_VERSION__");
}
