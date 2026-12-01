import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  endpointForProtocol,
  type ConnectionAuthSpec,
  type ConnectionCatalogEntry,
  type ConnectionProtocol,
  type CustomConnectionInput,
  type McpEndpoint,
  type OpenApiEndpoint,
} from "../connections/catalog.js";
import { pathExists, writeTextFile } from "../files.js";
import { DEFAULT_CONNECT_PACKAGE_VERSION, resolvePackageVersion } from "../version-tokens.js";
import { listAuthoredModuleNames } from "./module-files.js";
import { ensurePackageJsonDependencies, type PackageJsonMutation } from "./package-json.js";

const CONNECT_PACKAGE_NAME = "@vercel/connect";
const USER_AUTHORED_CONNECTION_DIR = "agent/connections";
const ENV_LOCAL_FILE = ".env.local";

export type ConnectionMutationAction = "created" | "overwritten" | "skipped";

export interface ConnectionMutationResult {
  slug: string;
  protocol: ConnectionProtocol;
  action: ConnectionMutationAction;
  filePath: string;
  filesWritten: string[];
  filesOverwritten?: string[];
  filesSkipped: string[];
  packageJsonUpdated: PackageJsonMutation[];
  envKeysAdded: string[];
  envKeysRequired: string[];
}

export type ConnectionInput = ConnectionCatalogEntry | CustomConnectionInput;

export interface EnsureConnectionOptions {
  projectRoot: string;
  slug?: string;
  protocol: ConnectionProtocol;
  entry: ConnectionInput;
  force?: boolean;
  connectPackageVersion?: string;
}

export interface EnsureConnectionDependenciesOptions {
  projectRoot: string;
  connectPackageVersion?: string;
}

function resolveAuth(entry: ConnectionInput): ConnectionAuthSpec {
  return entry.auth ?? { kind: "none" };
}

function envKeysForAuth(auth: ConnectionAuthSpec): string[] {
  switch (auth.kind) {
    case "bearer-env":
      return [auth.envVar];
    case "header":
      return auth.headers.map((entry) => entry.envVar);
    case "connect":
    case "none":
      return [];
  }
}

function authBlock(auth: ConnectionAuthSpec): string {
  switch (auth.kind) {
    case "connect":
      return `  auth: connect("${auth.connector}"),\n`;
    case "bearer-env":
      return `  auth: { getToken: async () => ({ token: process.env.${auth.envVar}! }) },\n`;
    case "header": {
      const lines = auth.headers
        .map((header) => `    "${header.header}": process.env.${header.envVar}!,`)
        .join("\n");
      return `  headers: () => ({\n${lines}\n  }),\n`;
    }
    case "none":
      return "";
  }
}

function connectionImports(connectionFactory: string, auth: ConnectionAuthSpec): string {
  const connectImport =
    auth.kind === "connect" ? `import { connect } from "@vercel/connect/eve";\n` : "";
  return `${connectImport}import { ${connectionFactory} } from "eve/connections";\n`;
}

function renderMcpTemplate(endpoint: McpEndpoint, description: string, auth: ConnectionAuthSpec) {
  return `${connectionImports("defineMcpClientConnection", auth)}
export default defineMcpClientConnection({
  url: "${endpoint.url}",
  description: "${description}",
${authBlock(auth)}});
`;
}

function renderOpenApiTemplate(
  endpoint: OpenApiEndpoint,
  description: string,
  auth: ConnectionAuthSpec,
) {
  const baseUrlLine = endpoint.baseUrl ? `  baseUrl: "${endpoint.baseUrl}",\n` : "";
  return `${connectionImports("defineOpenAPIConnection", auth)}
export default defineOpenAPIConnection({
  spec: "${endpoint.spec}",
${baseUrlLine}  description: "${description}",
${authBlock(auth)}});
`;
}

function renderTemplate(
  protocol: ConnectionProtocol,
  endpoint: McpEndpoint | OpenApiEndpoint,
  description: string,
  auth: ConnectionAuthSpec,
): string {
  return protocol === "mcp"
    ? renderMcpTemplate(endpoint as McpEndpoint, description, auth)
    : renderOpenApiTemplate(endpoint as OpenApiEndpoint, description, auth);
}

export async function ensureConnectionDependencies(
  options: EnsureConnectionDependenciesOptions,
): Promise<PackageJsonMutation[]> {
  return ensurePackageJsonDependencies(join(options.projectRoot, "package.json"), {
    [CONNECT_PACKAGE_NAME]: resolvePackageVersion(
      "connectPackageVersion",
      options.connectPackageVersion,
      DEFAULT_CONNECT_PACKAGE_VERSION,
    ),
  });
}

function envKeyPresent(source: string, key: string): boolean {
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`, "m");
  return pattern.test(source);
}

async function seedEnvPlaceholders(envPath: string, keys: readonly string[]): Promise<string[]> {
  if (keys.length === 0) return [];

  let current = "";
  if (await pathExists(envPath)) {
    current = await readFile(envPath, "utf8");
  }

  const missing = keys.filter((key) => !envKeyPresent(current, key));
  if (missing.length === 0) return [];

  const needsNewline = current.length > 0 && !current.endsWith("\n");
  const appended = `${needsNewline ? "\n" : ""}${missing.map((key) => `${key}=`).join("\n")}\n`;
  await writeFile(envPath, current + appended, "utf8");
  return missing;
}

export async function ensureConnection(
  options: EnsureConnectionOptions,
): Promise<ConnectionMutationResult> {
  const slug = options.slug ?? options.entry.slug;
  const auth = resolveAuth(options.entry);
  const endpoint = endpointForProtocol(options.entry, options.protocol);
  if (endpoint === null) {
    throw new Error(
      `Connection "${slug}" is missing a ${options.protocol === "mcp" ? "mcp.url" : "openapi.spec"} endpoint for protocol "${options.protocol}".`,
    );
  }

  const filePath = join(options.projectRoot, USER_AUTHORED_CONNECTION_DIR, `${slug}.ts`);
  const envKeysRequired = envKeysForAuth(auth);
  const fileAlreadyExists = await pathExists(filePath);

  if (!options.force && fileAlreadyExists) {
    return {
      slug,
      protocol: options.protocol,
      action: "skipped",
      filePath,
      filesWritten: [],
      filesSkipped: [filePath],
      packageJsonUpdated: [],
      envKeysAdded: [],
      envKeysRequired,
    };
  }

  const packageJsonUpdated: PackageJsonMutation[] = [];
  if (auth.kind === "connect") {
    packageJsonUpdated.push(
      ...(await ensureConnectionDependencies({
        projectRoot: options.projectRoot,
        connectPackageVersion: options.connectPackageVersion,
      })),
    );
  }

  await writeTextFile(
    filePath,
    renderTemplate(options.protocol, endpoint, options.entry.description, auth),
    {
      force: true,
    },
  );

  const envKeysAdded = await seedEnvPlaceholders(
    join(options.projectRoot, ENV_LOCAL_FILE),
    envKeysRequired,
  );

  const result: ConnectionMutationResult = {
    slug,
    protocol: options.protocol,
    action: fileAlreadyExists ? "overwritten" : "created",
    filePath,
    filesWritten: [filePath],
    filesSkipped: [],
    packageJsonUpdated,
    envKeysAdded,
    envKeysRequired,
  };
  if (fileAlreadyExists) {
    result.filesOverwritten = [filePath];
  }
  return result;
}

export function listAuthoredConnections(projectRoot: string): Promise<string[]> {
  return listAuthoredModuleNames(projectRoot, USER_AUTHORED_CONNECTION_DIR, "connection");
}
