import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import {
  resolvePackageCompiledFilePath,
  resolvePackageExportPath,
  resolvePackageRoot,
} from "#internal/application/package.js";
import { canonicalizePath } from "#internal/bundler/extension-mount-plugin.js";
import { exactRegex } from "#internal/bundler/filters.js";
import {
  type CheckedBundle,
  checkExternalDependencyOutput,
} from "#internal/nitro/host/external-dependency-output-check.js";
import type { ExternalsPolicy } from "#internal/nitro/host/externals-policy.js";
import { EVE_PACKAGE_NAME } from "#shared/package-name.js";
import { isPathInsideOrEqual } from "#shared/path-inside.js";

const QUERY_SUFFIX = String.raw`(?:[?#].*)?$`;

const NITRO_DATA_RUNTIME_RE = /^nitro\/(?:database|kv|storage)$/;

const PRUNED_ROLLDOWN_ID = "\0eve-pruned-rolldown";
const ROLLDOWN_RE = /^rolldown(?:\/.*)?$/;
const PRUNED_ROLLDOWN_SOURCE =
  'throw new Error("Rolldown is not part of hosted eve servers: it bundles only during eve build and eve dev.");\n';

const PRUNED_DEVELOPMENT_LAZY_PREWARM_ID = "\0eve-pruned-development-lazy-prewarm";
const DEVELOPMENT_LAZY_PREWARM_SOURCE_RE = new RegExp(
  String.raw`(?:^|[/\\#])runtime[/\\]sandbox[/\\]development-lazy-prewarm\.(?:js|ts)` +
    QUERY_SUFFIX,
);
const PRUNED_OPTIONAL_ENGINE_INSTALL_ID = "\0eve-pruned-optional-engine-install";
const OPTIONAL_ENGINE_INSTALL_SOURCE_RE = new RegExp(
  String.raw`(?:^|[/\\#])internal[/\\]application[/\\]optional-package-install\.(?:js|ts)` +
    QUERY_SUFFIX,
);

const PRUNED_LOCAL_SANDBOX_ID = "\0eve-pruned-local-sandbox-providers";
const PRUNED_LOCAL_SANDBOX_PROVIDER_ID = "\0eve-pruned-local-sandbox-provider-constructors";
const LOCAL_BINDING_SOURCE_RE = /[/\\]bindings[/\\](?:docker|host|just-bash|local)\.(?:js|ts)$/;
const LOCAL_PROVIDER_SOURCE_RE =
  /(?:^|[/\\#])sandbox[/\\]providers[/\\](?:docker|host|just-bash)\.(?:js|ts)$/;
const LOCAL_SANDBOX_SOURCE_FILTER = new RegExp(
  String.raw`(?:[/\\]bindings[/\\](?:docker|host|just-bash|local)|(?:^|[/\\#])sandbox[/\\]providers[/\\](?:docker|host|just-bash))\.(?:js|ts)` +
    QUERY_SUFFIX,
);

const PRUNED_DEVELOPMENT_LAZY_PREWARM_SOURCE =
  "export async function ensureDevelopmentSandboxesPrepared() {}\n";

const PRUNED_OPTIONAL_ENGINE_INSTALL_SOURCE = [
  "function pruned() {",
  '  throw new Error("Optional local sandbox engines cannot be installed in production server runtimes.");',
  "}",
  "export const detectProjectPackageManager = pruned;",
  "export const importInstalledEnginePackage = pruned;",
  "export const installPackageIntoProject = pruned;",
  "export const loadOptionalEnginePackage = pruned;",
  "",
].join("\n");

const PRUNED_LOCAL_SANDBOX_PROVIDER_SOURCE = [
  "function pruned() {",
  '  throw new Error("Local sandbox providers are pruned from hosted server bundles.");',
  "}",
  'export const DockerSandbox = { name: "docker", environment: pruned, dockerfile: pruned, image: pruned };',
  'export const HostSandbox = { name: "host", environment: pruned };',
  'export const JustBashSandbox = { name: "just-bash", environment: pruned };',
  "",
].join("\n");

const PRUNED_LOCAL_SANDBOX_SOURCE = [
  "function pruned() {",
  '  throw new Error("Local sandbox providers are pruned from hosted server bundles.");',
  "}",
  "export const createDockerSandboxProvider = pruned;",
  "export const createHostSandboxProvider = pruned;",
  "export const createJustBashSandboxProvider = pruned;",
  'export const DOCKER_PROVIDER_NAME = "docker";',
  'export const DOCKER_TEMPLATE_IMAGE_REPOSITORY = "eve-sandbox-template";',
  'export const HOST_PROVIDER_NAME = "host";',
  'export const JUST_BASH_PROVIDER_NAME = "just-bash";',
  "export const isLinuxDockerDaemonAvailableSync = () => false;",
  "export const pruneDockerSandboxTemplates = pruned;",
  "export const pruneJustBashSandboxTemplates = pruned;",
  "export const pruneLocalSandboxTemplates = pruned;",
  "export const pruneLocalSandboxTemplatesInBackground = pruned;",
  "export const stopDevelopmentSandboxResources = pruned;",
  "",
].join("\n");

const NITRO_TRACED_ID_RE = /^nitro:traced\/\d+\/(.+)$/u;
const EVE_PACKAGE_SPECIFIER_RE = new RegExp(`^${EVE_PACKAGE_NAME}(?:/[^?#]*)?$`, "u");
const SLIM_UNDICI_ID = "\0eve-slim-undici";
const UNDICI_SPECIFIER_RE = /^undici$/;
const VERCEL_OIDC_SPECIFIER_RE = /^@vercel\/oidc$/;
const AI_SDK_GATEWAY_IMPORTER_RE = /[/\\]@ai-sdk[/\\]gateway[/\\]/;
const PRUNED_VERCEL_CLI_OIDC_REFRESH_ID = "\0eve-pruned-vercel-cli-oidc-refresh";
const VERCEL_CLI_OIDC_REFRESH_RE = new RegExp(
  String.raw`^(?:#compiled[/\\]|.*[/\\]compiled[/\\])@vercel[/\\]oidc[/\\]cli-refresh\.js` +
    QUERY_SUFFIX,
);
const PRUNED_VERCEL_CLI_OIDC_REFRESH_SOURCE = [
  "function pruned() {",
  '  throw new Error("Vercel CLI OIDC token refresh is unavailable in hosted Vercel deployments.");',
  "}",
  "export const getVercelToken = pruned;",
  "export const refreshToken = pruned;",
  "",
].join("\n");
const OPENTELEMETRY_API_PACKAGE = "@opentelemetry/api";
const COMPILED_OPENTELEMETRY_API_RE = new RegExp(
  String.raw`^(?:#compiled[/\\]|.*[/\\]compiled[/\\])@opentelemetry[/\\]api[/\\]index\.js` +
    QUERY_SUFFIX,
);

interface PeerOpentelemetryApi {
  readonly entryPath: string;
  readonly resolveFrom: string;
}

function isSupportedOpentelemetryApiVersion(version: string): boolean {
  const match = /^1\.(\d+)\.\d+(?:[-+].*)?$/u.exec(version);
  return match !== null && Number(match[1]) >= 3;
}

function findInstalledOpentelemetryApiRoot(startDirectory: string): string | undefined {
  for (let directory = startDirectory; ; directory = dirname(directory)) {
    const candidate = join(directory, "node_modules", "@opentelemetry", "api");
    if (existsSync(join(candidate, "package.json"))) return candidate;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
  }
}

function readOpentelemetryApiPackageInfo(
  packageRoot: string,
): { readonly entryPath: string; readonly version: string } | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
      readonly exports?: {
        readonly "."?: { readonly default?: unknown; readonly module?: unknown };
      };
      readonly main?: unknown;
      readonly module?: unknown;
      readonly name?: unknown;
      readonly version?: unknown;
    };
    if (manifest.name !== OPENTELEMETRY_API_PACKAGE || typeof manifest.version !== "string") {
      return undefined;
    }
    const candidates = [
      manifest.exports?.["."]?.module,
      manifest.module,
      manifest.exports?.["."]?.default,
      manifest.main,
      "index.js",
    ];
    for (const candidate of candidates) {
      if (typeof candidate !== "string") continue;
      const resolved = join(packageRoot, candidate);
      if (existsSync(resolved)) return { entryPath: resolved, version: manifest.version };
    }
  } catch {}
  return undefined;
}

function resolvePeerOpentelemetryApi(
  authoredPackageRoot: string,
  appRoot: string,
): PeerOpentelemetryApi | undefined {
  const roots =
    authoredPackageRoot === appRoot ? [authoredPackageRoot] : [authoredPackageRoot, appRoot];
  for (const root of roots) {
    const packageRoot = findInstalledOpentelemetryApiRoot(root);
    if (packageRoot === undefined) continue;
    const packageInfo = readOpentelemetryApiPackageInfo(packageRoot);
    if (packageInfo === undefined || !isSupportedOpentelemetryApiVersion(packageInfo.version)) {
      continue;
    }
    return { entryPath: packageInfo.entryPath, resolveFrom: join(root, "package.json") };
  }
  return undefined;
}

function stripQuery(id: string): string {
  return id.split(/[?#]/u, 1)[0] ?? id;
}

function resolveCanonicalAbsolutePath(id: string): string | undefined {
  if (id.startsWith("\0")) return undefined;
  const raw = stripQuery(id);
  const path = raw.startsWith("file://") ? fileURLToPath(raw) : raw;
  return isAbsolute(path) ? canonicalizePath(path) : undefined;
}

function isInsidePackageOwnFiles(canonicalPath: string, packageRoot: string): boolean {
  return (
    isPathInsideOrEqual(canonicalPath, packageRoot) &&
    !relative(packageRoot, canonicalPath).split(/[\\/]/u).includes("node_modules")
  );
}

function resolveSlimUndiciSource(evePackageRoot: string): string | undefined {
  let undiciRoot: string;
  try {
    const req = createRequire(join(evePackageRoot, "package.json"));
    undiciRoot = realpathSync(dirname(req.resolve("undici/package.json")));
  } catch {
    return undefined;
  }
  const files = {
    agent: join(undiciRoot, "lib", "dispatcher", "agent.js"),
    api: join(undiciRoot, "lib", "api", "index.js"),
    dispatcher: join(undiciRoot, "lib", "dispatcher", "dispatcher.js"),
    dispatcher1Wrapper: join(undiciRoot, "lib", "dispatcher", "dispatcher1-wrapper.js"),
    fetch: join(undiciRoot, "lib", "web", "fetch", "index.js"),
  };
  if (!Object.values(files).every((filePath) => existsSync(filePath))) {
    return undefined;
  }
  const spec = (filePath: string) => JSON.stringify(filePath.replaceAll("\\", "/"));
  return [
    `import Dispatcher from ${spec(files.dispatcher)};`,
    `import api from ${spec(files.api)};`,
    `import Agent from ${spec(files.agent)};`,
    `import Dispatcher1Wrapper from ${spec(files.dispatcher1Wrapper)};`,
    `import fetchModule from ${spec(files.fetch)};`,
    "Object.assign(Dispatcher.prototype, api);",
    "export { Agent, Dispatcher1Wrapper };",
    "export const fetch = fetchModule.fetch;",
    "",
  ].join("\n");
}

function resolveCompiledVercelOidcEntry(): string | undefined {
  try {
    const entryPath = resolvePackageCompiledFilePath("src/compiled/@vercel/oidc/index.js");
    return existsSync(entryPath) ? entryPath : undefined;
  } catch {
    return undefined;
  }
}

export function createHostedGraphPlugin(input: {
  readonly appRoot: string;
  readonly authoredPackageRoot?: string;
  readonly externals: ExternalsPolicy;
}): HostedGraphPlugin {
  const { externals } = input;
  const pruneSandbox = externals.pruneSandboxProviders;
  const pruneVercelCliOidcRefresh = externals.pruneVercelCliOidcRefresh === true;
  const untracedExternals = new Set(externals.untracedExternals);
  const evePackageRoot = canonicalizePath(resolvePackageRoot());
  const slimUndiciSource = resolveSlimUndiciSource(evePackageRoot);
  const compiledVercelOidcEntry = resolveCompiledVercelOidcEntry();
  const peerOpentelemetryApi = resolvePeerOpentelemetryApi(
    input.authoredPackageRoot ?? input.appRoot,
    input.appRoot,
  );
  const resolveFilter = [
    NITRO_DATA_RUNTIME_RE,
    ...(peerOpentelemetryApi !== undefined ? [COMPILED_OPENTELEMETRY_API_RE] : []),
    ...(slimUndiciSource !== undefined ? [UNDICI_SPECIFIER_RE] : []),
    ...(compiledVercelOidcEntry !== undefined ? [VERCEL_OIDC_SPECIFIER_RE] : []),
    ...(pruneVercelCliOidcRefresh ? [VERCEL_CLI_OIDC_REFRESH_RE] : []),
    DEVELOPMENT_LAZY_PREWARM_SOURCE_RE,
    OPTIONAL_ENGINE_INSTALL_SOURCE_RE,
    ROLLDOWN_RE,
    EVE_PACKAGE_SPECIFIER_RE,
    ...(pruneSandbox ? [LOCAL_SANDBOX_SOURCE_FILTER] : []),
    ...[...untracedExternals].map((packageName) => exactRegex(packageName)),
  ];
  const loadFilter = [
    exactRegex(PRUNED_DEVELOPMENT_LAZY_PREWARM_ID),
    exactRegex(PRUNED_OPTIONAL_ENGINE_INSTALL_ID),
    OPTIONAL_ENGINE_INSTALL_SOURCE_RE,
    exactRegex(PRUNED_ROLLDOWN_ID),
    ...(slimUndiciSource !== undefined ? [exactRegex(SLIM_UNDICI_ID)] : []),
    ...(pruneVercelCliOidcRefresh
      ? [exactRegex(PRUNED_VERCEL_CLI_OIDC_REFRESH_ID), VERCEL_CLI_OIDC_REFRESH_RE]
      : []),
    ...(pruneSandbox
      ? [
          exactRegex(PRUNED_LOCAL_SANDBOX_ID),
          exactRegex(PRUNED_LOCAL_SANDBOX_PROVIDER_ID),
          LOCAL_SANDBOX_SOURCE_FILTER,
        ]
      : []),
  ];
  const plugin: HostedGraphPlugin = {
    name: "eve:hosted-graph",
    resolveId: {
      order: "pre",
      filter: { id: resolveFilter },
      async handler(source, importer) {
        if (NITRO_DATA_RUNTIME_RE.test(source)) {
          throw new Error(
            `"${source}" is not available in eve agents: eve's server does not configure Nitro storage or databases. Keep data in agent state or memory (https://eve.dev/docs/concepts/state), or use your database's own client.`,
          );
        }
        if (untracedExternals.has(source)) return { external: true, id: source };
        if (peerOpentelemetryApi !== undefined && COMPILED_OPENTELEMETRY_API_RE.test(source)) {
          const resolved = await this.resolve?.(
            OPENTELEMETRY_API_PACKAGE,
            peerOpentelemetryApi.resolveFrom,
            { skipSelf: true },
          );
          if (resolved !== undefined && resolved !== null && typeof resolved.id === "string") {
            return resolved.external ? { external: true, id: resolved.id } : resolved.id;
          }
          return peerOpentelemetryApi.entryPath;
        }
        if (DEVELOPMENT_LAZY_PREWARM_SOURCE_RE.test(source)) {
          return PRUNED_DEVELOPMENT_LAZY_PREWARM_ID;
        }
        if (OPTIONAL_ENGINE_INSTALL_SOURCE_RE.test(source)) {
          return PRUNED_OPTIONAL_ENGINE_INSTALL_ID;
        }
        if (
          slimUndiciSource !== undefined &&
          UNDICI_SPECIFIER_RE.test(source) &&
          importer !== undefined &&
          importer !== SLIM_UNDICI_ID &&
          isPathInsideOrEqual(stripQuery(importer), evePackageRoot)
        ) {
          return SLIM_UNDICI_ID;
        }
        if (
          compiledVercelOidcEntry !== undefined &&
          VERCEL_OIDC_SPECIFIER_RE.test(source) &&
          importer !== undefined &&
          AI_SDK_GATEWAY_IMPORTER_RE.test(stripQuery(importer))
        ) {
          return compiledVercelOidcEntry;
        }
        if (pruneVercelCliOidcRefresh && VERCEL_CLI_OIDC_REFRESH_RE.test(source)) {
          return PRUNED_VERCEL_CLI_OIDC_REFRESH_ID;
        }
        if (
          ROLLDOWN_RE.test(source) &&
          importer !== undefined &&
          isPathInsideOrEqual(stripQuery(importer), evePackageRoot)
        ) {
          return PRUNED_ROLLDOWN_ID;
        }
        if (pruneSandbox && LOCAL_PROVIDER_SOURCE_RE.test(stripQuery(source))) {
          return PRUNED_LOCAL_SANDBOX_PROVIDER_ID;
        }
        if (pruneSandbox && LOCAL_BINDING_SOURCE_RE.test(stripQuery(source))) {
          return PRUNED_LOCAL_SANDBOX_ID;
        }
        if (EVE_PACKAGE_SPECIFIER_RE.test(source)) {
          const resolved = await this.resolve?.(source, importer, { skipSelf: true });
          if (resolved !== undefined && resolved !== null && !resolved.external) {
            return null;
          }
          return resolvePackageExportPath(source) ?? null;
        }
        return null;
      },
    },
    load: {
      filter: { id: loadFilter },
      handler(id) {
        if (id === PRUNED_DEVELOPMENT_LAZY_PREWARM_ID) {
          return PRUNED_DEVELOPMENT_LAZY_PREWARM_SOURCE;
        }
        if (id === PRUNED_ROLLDOWN_ID) {
          return PRUNED_ROLLDOWN_SOURCE;
        }
        if (slimUndiciSource !== undefined && id === SLIM_UNDICI_ID) {
          return slimUndiciSource;
        }
        if (
          pruneVercelCliOidcRefresh &&
          (id === PRUNED_VERCEL_CLI_OIDC_REFRESH_ID || VERCEL_CLI_OIDC_REFRESH_RE.test(id))
        ) {
          return PRUNED_VERCEL_CLI_OIDC_REFRESH_SOURCE;
        }
        if (
          id === PRUNED_OPTIONAL_ENGINE_INSTALL_ID ||
          OPTIONAL_ENGINE_INSTALL_SOURCE_RE.test(id)
        ) {
          return PRUNED_OPTIONAL_ENGINE_INSTALL_SOURCE;
        }
        if (
          pruneSandbox &&
          (id === PRUNED_LOCAL_SANDBOX_PROVIDER_ID || LOCAL_PROVIDER_SOURCE_RE.test(stripQuery(id)))
        ) {
          return PRUNED_LOCAL_SANDBOX_PROVIDER_SOURCE;
        }
        if (
          pruneSandbox &&
          (id === PRUNED_LOCAL_SANDBOX_ID || LOCAL_BINDING_SOURCE_RE.test(stripQuery(id)))
        ) {
          return PRUNED_LOCAL_SANDBOX_SOURCE;
        }
        return null;
      },
    },
    generateBundle(_outputOptions, bundle) {
      assertNoExternalEvePackageImports(bundle, evePackageRoot);
    },
  };
  if (externals.checkedExternals.length > 0) {
    plugin.writeBundle = async (outputOptions, bundle) => {
      await checkExternalDependencyOutput({
        appRoot: input.appRoot,
        bundle,
        externalDependencies: externals.checkedExternals,
        outputDir: outputOptions.dir,
      });
    };
  }
  return plugin;
}

function assertNoExternalEvePackageImports(bundle: CheckedBundle, evePackageRoot: string): void {
  const leaked: string[] = [];
  for (const output of Object.values(bundle)) {
    if (output.type !== "chunk") continue;
    for (const specifier of [...output.imports, ...output.dynamicImports]) {
      if (isExternalEvePackageImport(specifier, evePackageRoot)) {
        leaked.push(`${output.fileName} -> ${specifier}`);
      }
    }
  }
  if (leaked.length > 0) {
    const unique = [...new Set(leaked)].sort();
    throw new Error(
      `Production host left ${unique.length} external eve package import(s) that must be bundled:\n` +
        unique.map((entry) => `  - ${entry}`).join("\n"),
    );
  }
}

function isExternalEvePackageImport(specifier: string, evePackageRoot: string): boolean {
  const unwrapped = NITRO_TRACED_ID_RE.exec(specifier)?.[1] ?? specifier;
  if (unwrapped.startsWith(".")) return false;
  const raw = stripQuery(unwrapped);
  if (raw === EVE_PACKAGE_NAME || raw.startsWith(`${EVE_PACKAGE_NAME}/`)) return true;
  const canonical = resolveCanonicalAbsolutePath(raw);
  return canonical !== undefined && isInsidePackageOwnFiles(canonical, evePackageRoot);
}

interface HostedGraphResolveContext {
  readonly resolve?: (
    source: string,
    importer?: string,
    options?: { readonly skipSelf?: boolean },
  ) => Promise<{ readonly external?: boolean | string; readonly id?: string } | null>;
}

interface HostedGraphPlugin {
  readonly name: string;
  generateBundle?(outputOptions: unknown, bundle: CheckedBundle): void;
  resolveId: {
    readonly order: "pre";
    readonly filter: { readonly id: RegExp[] };
    handler(
      this: HostedGraphResolveContext,
      source: string,
      importer?: string,
    ): Promise<string | { external: true; id: string } | null>;
  };
  load?: {
    readonly filter: { readonly id: RegExp[] };
    handler(id: string): string | null;
  };
  writeBundle?(outputOptions: { readonly dir: string }, bundle: CheckedBundle): Promise<void>;
}
