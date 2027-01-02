import { access, readFile } from "node:fs/promises";
import { join } from "node:path";

import { connectionEntries } from "@eve/catalog";

interface RegistryFile {
  path: string;
  target?: string;
}

interface RegistryItem {
  name: string;
  dependencies?: string[];
  envVars?: Record<string, string>;
  files?: RegistryFile[];
  meta?: {
    eve?: {
      setup?:
        | {
            command?: string;
            package?: string;
            bin?: string;
            args?: string[];
          }
        | Array<{
            command?: string;
            package?: string;
            bin?: string;
            args?: string[];
          }>;
    };
  };
}

interface Registry {
  items: RegistryItem[];
}

const docsRoot = join(import.meta.dirname, "..");
const registry = JSON.parse(await readFile(join(docsRoot, "registry.json"), "utf8")) as Registry;
const items = registry.items.filter((item) => item.name.startsWith("connection/"));
const expectedSlugs = connectionEntries()
  .filter((entry) => entry.surfaces.registry)
  .map((entry) => entry.slug);
const actualSlugs = items.map((item) => item.name.slice("connection/".length));
const API_KEY_CONNECTIONS: Readonly<Record<string, readonly string[]>> = {
  "browser-use": ["BROWSER_USE_API_KEY"],
  context7: ["CONTEXT7_API_KEY"],
  dataforseo: ["DATAFORSEO_USERNAME", "DATAFORSEO_PASSWORD"],
  firecrawl: ["FIRECRAWL_API_KEY"],
  parallel: ["PARALLEL_API_KEY"],
  stacktree: ["STACKTREE_API_KEY"],
  waydock: ["WAYDOCK_MCP_KEY"],
};
const CONNECT_SERVICES: Readonly<Record<string, string>> = {
  agentcard: "mcp.agentcard.sh/mcp",
  vercel: "vercel",
  jira: "mcp.atlassian.com/v2/mcp",
  cloudflare: "mcp.cloudflare.com/mcp",
  linear: "mcp.linear.app",
  gitlab: "gitlab.com/api/v4/mcp",
  sent: "mcp.sent.dm",
  notion: "mcp.notion.com",
  "incident-io": "mcp.incident.io/mcp",
  datadog: "mcp.datadoghq.com",
  honeycomb: "mcp.honeycomb.io",
  context: "mcp.context.dev",
  flora: "agents.flora.ai/mcp",
  fly: "mcp.fly.io",
  natural: "mcp.natural.com",
  klaviyo: "mcp.klaviyo.com",
  upstash: "upstash-redis",
};
const CONNECT_CREATION_TYPES: Readonly<Record<string, string>> = {
  agentcard: "agentcard",
};
const CONNECT_METHODS: Readonly<Record<string, "mcp" | "oauth">> = {
  agentcard: "mcp",
  attio: "mcp",
  brightdata: "mcp",
  exa: "mcp",
  fireflies: "mcp",
  inkbox: "mcp",
  keenable: "mcp",
  resend: "mcp",
  sanity: "mcp",
  search1api: "mcp",
  shop: "mcp",
  tavily: "mcp",
  vercel: "mcp",
};
const CONNECT_CREDENTIALS: Readonly<Record<string, "oauth">> = {
  shop: "oauth",
};
const CONNECT_PRINCIPAL_TYPES: Readonly<Record<string, "app" | "user">> = {
  neon: "app",
  tinybird: "app",
};

if (JSON.stringify(actualSlugs) !== JSON.stringify(expectedSlugs)) {
  throw new Error(
    `Connection registry entries do not match the catalog.\nExpected: ${expectedSlugs.join(", ")}\nActual: ${actualSlugs.join(", ")}`,
  );
}

for (const item of items) {
  const slug = item.name.slice("connection/".length);
  const declaredSetup = item.meta?.eve?.setup;
  const setups =
    declaredSetup === undefined
      ? undefined
      : Array.isArray(declaredSetup)
        ? declaredSetup
        : [declaredSetup];
  if (
    setups?.some(
      (setup) =>
        setup.command === undefined ||
        setup.package === undefined ||
        setup.bin === undefined ||
        setup.args === undefined,
    )
  ) {
    throw new Error(
      `Registry item "${item.name}" setup entries must declare command, package, bin, and args.`,
    );
  }

  const creationType = CONNECT_CREATION_TYPES[slug];
  const connectionMethod = CONNECT_METHODS[slug];
  const credentials = CONNECT_CREDENTIALS[slug];
  const principalType = CONNECT_PRINCIPAL_TYPES[slug];
  const expectedSetup =
    slug === "shopify"
      ? {
          command: "eve",
          package: "eve",
          bin: "eve",
          args: ["integration", "setup", "shopify"],
        }
      : {
          command: "eve",
          package: "eve",
          bin: "eve",
          args: [
            "integration",
            "connect",
            slug,
            CONNECT_SERVICES[slug] ?? slug,
            slug,
            ...(creationType === undefined ? [] : ["--creation-type", creationType]),
            ...(connectionMethod === undefined ? [] : ["--connection-method", connectionMethod]),
            ...(credentials === undefined ? [] : ["--credentials", credentials]),
            ...(principalType === undefined ? [] : ["--principal-type", principalType]),
          ],
        };
  const expectedSetups = slug in API_KEY_CONNECTIONS ? undefined : [expectedSetup];
  if (JSON.stringify(setups) !== JSON.stringify(expectedSetups)) {
    throw new Error(
      slug in API_KEY_CONNECTIONS
        ? `Registry item "${item.name}" must not configure Vercel Connect for API-key authentication.`
        : slug === "shopify"
          ? 'Registry item "connection/shopify" must run eve integration setup shopify.'
          : `Registry item "${item.name}" must configure its Vercel Connect connector through eve.`,
    );
  }

  const expectedPath = `registry/connections/${slug}.ts`;
  const expectedTarget = `agent/connections/${slug}.ts`;
  const file = item.files?.[0];
  if (item.files?.length !== 1 || file?.path !== expectedPath || file.target !== expectedTarget) {
    throw new Error(
      `Registry item "${item.name}" must write ${expectedPath} to ${expectedTarget}.`,
    );
  }
  await access(join(docsRoot, expectedPath));

  switch (slug) {
    case "shopify": {
      if (item.dependencies !== undefined) {
        throw new Error('Registry item "connection/shopify" must not declare dependencies.');
      }
      if (item.envVars !== undefined) {
        throw new Error(
          'Registry item "connection/shopify" must leave environment configuration to its guided setup.',
        );
      }
      break;
    }
    default: {
      const requiredEnvVars = API_KEY_CONNECTIONS[slug];
      if (requiredEnvVars !== undefined) {
        if (
          item.dependencies !== undefined ||
          !requiredEnvVars.every((envVar) => envVar in (item.envVars ?? {}))
        ) {
          throw new Error(
            `Registry item "${item.name}" must declare its API key credentials without Vercel Connect.`,
          );
        }
        break;
      }
      if (!item.dependencies?.includes("@vercel/connect")) {
        throw new Error(`Registry item "${item.name}" must depend on @vercel/connect.`);
      }
    }
  }
}
