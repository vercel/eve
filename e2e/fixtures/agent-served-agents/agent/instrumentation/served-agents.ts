import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { access, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import * as eve from "eve";
import * as eveChannels from "eve/channels";
import * as eveChannelsAuth from "eve/channels/auth";
import * as eveChannelsEve from "eve/channels/eve";
import * as eveEvals from "eve/evals";
import * as eveExperimentalHarness from "eve/experimental/harness";
import { defineInstrumentation } from "eve/instrumentation";
import { installCompiledArtifactsOverride } from "eve/internal/compiled-artifacts-override";
import * as eveProgrammaticSourceLoader from "eve/internal/programmatic-source-loader";

import bundle from "../../served-bundle.generated.json" with { type: "json" };

const SERVED_AGENT_HEADER = "x-served-agent";
const SERVED_VERSION_HEADER = "x-served-version";
const SERVED_AGENT_NAME = "alpha";

const SERVED_ROOT = join(realpathSync(tmpdir()), "eve-served-agents");
const HOST_SCHEME = "eve-host:";

const hostModules: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  eve,
  "eve/channels": eveChannels,
  "eve/channels/auth": eveChannelsAuth,
  "eve/channels/eve": eveChannelsEve,
  "eve/evals": eveEvals,
  "eve/experimental/harness": eveExperimentalHarness,
  "eve/internal/programmatic-source-loader": eveProgrammaticSourceLoader,
};
const hostLoadedSpecifiers = new Set([
  "@ai-sdk/openai",
  "@ai-sdk/provider-utils/experimental-decision",
]);

interface ServedVersion {
  readonly files: Readonly<Record<string, string>>;
  readonly source: {
    readonly agentId: string;
    readonly appRoot: string;
    readonly kind: "disk";
    readonly materializationRef: string;
  };
}

const servedVersions = new Map<string, ServedVersion>(
  Object.entries(bundle.versions).map(([version, files]) => {
    const digest = createHash("sha256").update(JSON.stringify(files)).digest("hex").slice(0, 12);
    return [
      version,
      {
        files,
        source: {
          agentId: SERVED_AGENT_NAME,
          appRoot: join(SERVED_ROOT, `${digest}-${version}`),
          kind: "disk",
          materializationRef: `${SERVED_AGENT_NAME}@${digest}-${version}`,
        },
      },
    ];
  }),
);
const servedByRef = new Map(
  [...servedVersions.values()].map((served) => [served.source.materializationRef, served]),
);

async function exists(path: string): Promise<boolean> {
  return await access(path).then(
    () => true,
    () => false,
  );
}

async function writeBundle(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  const staging = `${root}.${process.pid}.${crypto.randomUUID()}`;
  await mkdir(staging, { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    const target = join(staging, ".eve", path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, Buffer.from(content, "base64"));
  }
  await writeFile(join(staging, "package.json"), '{"name":"served-agent","type":"module"}\n');
  await rename(staging, root).catch(async (error: unknown) => {
    await rm(staging, { force: true, recursive: true });
    if (!(await exists(join(root, ".eve")))) throw error;
  });
}

function hostModuleSource(specifier: string): string {
  const namespace = hostModules[specifier];
  if (namespace === undefined) return "";
  const names = Object.keys(namespace).filter((name) => /^[A-Za-z_$][\w$]*$/.test(name));
  const registry = `globalThis[Symbol.for("eve.e2e.servedHostModules")]`;
  return [
    `const ns = ${registry}[${JSON.stringify(specifier)}];`,
    ...names
      .filter((name) => name !== "default")
      .map((name) => `export const ${name} = ns.${name};`),
    ...(Object.hasOwn(namespace, "default") ? ["export default ns.default;"] : []),
  ].join("\n");
}

Reflect.set(globalThis, Symbol.for("eve.e2e.servedHostModules"), hostModules);
registerHooks({
  resolve(specifier, context, nextResolve) {
    const servedImporter = context.parentURL?.startsWith(pathToFileURL(SERVED_ROOT).href) === true;
    if (
      servedImporter &&
      (Object.hasOwn(hostModules, specifier) || hostLoadedSpecifiers.has(specifier))
    ) {
      return { shortCircuit: true, url: `${HOST_SCHEME}${specifier}` };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!url.startsWith(HOST_SCHEME)) return nextLoad(url, context);
    return {
      format: "module",
      shortCircuit: true,
      source: hostModuleSource(url.slice(HOST_SCHEME.length)),
    };
  },
});

installCompiledArtifactsOverride({
  materialize: async (source) => {
    const served = servedByRef.get(source.materializationRef);
    if (served === undefined) {
      throw new Error(`Unknown served bundle "${source.materializationRef}".`);
    }
    if (!(await exists(join(served.source.appRoot, ".eve", "compile", "compile-metadata.json")))) {
      await writeBundle(served.source.appRoot, served.files);
    }
    return served.source;
  },
  resolve: (request) => {
    if (request.headers.get(SERVED_AGENT_HEADER) !== SERVED_AGENT_NAME) return undefined;
    const version = request.headers.get(SERVED_VERSION_HEADER) ?? "1";
    const served = servedVersions.get(version);
    if (served === undefined) throw new Error(`Unknown served version "${version}".`);
    return served.source;
  },
});

export default defineInstrumentation({});
