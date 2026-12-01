import { join, relative, resolve } from "node:path";

import { createSandboxProviderFiles } from "#execution/sandbox/provider-files.js";
import { createConnectionSession } from "#execution/sandbox/session.js";
import {
  copyDirectoryAtomically,
  createSandboxProviderIdentity,
} from "#execution/sandbox/transport-node.js";
import { truncateTail } from "#execution/sandbox/truncate-output.js";
import { resolveSandboxCacheDirectory } from "#internal/application/paths.js";
import { createAuthoredSourceRuntimeCompiledArtifactsSource } from "#internal/application/runtime-compiled-artifacts-source.js";
import type { AuthoredModuleGraph } from "#internal/authored-module-graph.js";
import { loadCompiledModuleMapFromAuthoredSource } from "#internal/authored-module-map-loader.js";
import {
  getRuntimeCompiledArtifactsSandboxAppRoot,
  type RuntimeCompiledArtifactsSource,
  type RuntimeDiskCompiledArtifactsSource,
} from "#runtime/compiled-artifacts-source.js";
import {
  getResolvedRuntimeAgentNode,
  type ResolvedAgentGraphBundle,
  ROOT_RUNTIME_AGENT_NODE_ID,
} from "#runtime/graph.js";
import { resolveRuntimeCompilerArtifactPaths } from "#runtime/loaders/artifact-paths.js";
import { loadCompiledManifest } from "#runtime/loaders/manifest.js";
import { resolveRuntimeAgentGraph } from "#runtime/resolve-agent-graph.js";
import { writeSandboxPreparedArtifactsManifest } from "#runtime/sandbox/prepared-artifacts.js";
import { materializeWorkspaceDirectory } from "#runtime/workspace/seed-files.js";
import type {
  SandboxJson,
  SandboxPrepareContext,
  SandboxProviderRuntime,
} from "#sandbox/provider.js";
import { toErrorMessage } from "#shared/errors.js";
import { getSandboxEnvironmentRuntime } from "#shared/sandbox-environment.js";
import type { SandboxPreparedArtifactEntry } from "#shared/sandbox-prepared-artifacts.js";
import type {
  SandboxProviderFiles,
  SandboxProviderResourceFile,
} from "#shared/sandbox-provider.js";
import type { SandboxSession } from "#shared/sandbox-session.js";
import { shellQuote } from "#shared/shell-quote.js";
import { resolveSandboxSkillRoot } from "#shared/skill-paths.js";

const MAX_LOG_VALUE_LENGTH = 240;

export interface SandboxPreparedArtifactStore {
  write(input: {
    readonly compileDirectoryPath: string;
    readonly entries: readonly SandboxPreparedArtifactEntry[];
  }): Promise<void>;
}

export interface SandboxTemplateResources {
  readonly key?: string;
  readonly path?: string;
  readonly skills?: readonly SandboxProviderResourceFile[];
  readonly workspace?: readonly SandboxProviderResourceFile[];
}

export async function prewarmAppSandboxes(input: {
  readonly appRoot: string;
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
  readonly loadAgentGraph?: (
    input: Readonly<{
      compiledArtifactsSource: RuntimeDiskCompiledArtifactsSource;
      moduleGraph?: AuthoredModuleGraph;
    }>,
  ) => Promise<ResolvedAgentGraphBundle>;
  readonly log?: (message: string) => void;
  readonly moduleGraph?: AuthoredModuleGraph;
  readonly dispatch?: (input: {
    readonly context: SandboxPrepareContext;
    readonly provider: SandboxProviderRuntime;
  }) => Promise<SandboxJson>;
  readonly preparedArtifactStore?: SandboxPreparedArtifactStore;
}): Promise<void> {
  const compiledArtifactsSource =
    input.compiledArtifactsSource ??
    createAuthoredSourceRuntimeCompiledArtifactsSource(input.appRoot);
  if (compiledArtifactsSource.kind !== "disk") {
    throw new Error("prewarmAppSandboxes requires disk-backed compiled artifacts.");
  }
  const graph = await (
    input.loadAgentGraph ??
    (async (args) => {
      const [manifest, moduleMap] = await Promise.all([
        loadCompiledManifest({ compiledArtifactsSource: args.compiledArtifactsSource }),
        loadCompiledModuleMapFromAuthoredSource({
          compiledArtifactsSource: args.compiledArtifactsSource,
          moduleGraph: args.moduleGraph ?? "shared",
        }),
      ]);
      return await resolveRuntimeAgentGraph({ manifest, moduleMap });
    })
  )({ compiledArtifactsSource, moduleGraph: input.moduleGraph });

  const appRoot =
    getRuntimeCompiledArtifactsSandboxAppRoot(compiledArtifactsSource) ?? input.appRoot;
  const { compileDirectoryPath } = resolveRuntimeCompilerArtifactPaths(
    compiledArtifactsSource.appRoot,
  );
  const targets = (
    await Promise.all(
      [...graph.nodesByNodeId.entries()].flatMap(([nodeId, node]) => {
        const registered = node.sandboxRegistry.sandbox;
        if (registered.definition.kind === "parent") return [];
        const definition = registered.definition;
        return [
          (async () => {
            const agent = getResolvedRuntimeAgentNode(graph, nodeId).agent;
            const sandboxRoot = join(
              resolve(appRoot, relative(agent.metadata.appRoot, agent.metadata.agentRoot)),
              "sandbox",
            );
            const { contentHash, logicalPath } = registered.workspaceResourceRoot;
            const resourcePath = `${compileDirectoryPath}/${logicalPath}`;
            const resources: SandboxTemplateResources =
              contentHash === undefined
                ? {}
                : {
                    key: contentHash,
                    path: resourcePath,
                    ...(await materializeWorkspaceDirectory(resourcePath)),
                  };
            return {
              files: createSandboxProviderFiles(sandboxRoot),
              label: nodeId === ROOT_RUNTIME_AGENT_NODE_ID ? "root" : nodeId,
              nodeId,
              provider: getSandboxEnvironmentRuntime(definition.environment),
              resources,
              sourceRevision: definition.revisionHash,
            };
          })(),
        ];
      }),
    )
  ).sort((left, right) => left.label.localeCompare(right.label));

  if (targets.length === 0) return;

  const dispatch =
    input.dispatch ?? (({ context, provider }) => provider.implementation.prepare(context));
  const countLabel = `${targets.length} sandbox ${targets.length === 1 ? "template" : "templates"}`;
  input.log?.(`eve: initializing ${countLabel}...`);

  const results = await Promise.allSettled(
    targets.map(async ({ label, nodeId, provider, ...target }) => {
      try {
        const result = await dispatch({
          context: createSandboxPrepareContext({
            ...target,
            appRoot,
            log: (message) => {
              if (!message.startsWith("checking ") && !message.startsWith("reusing ")) {
                input.log?.(
                  `eve: sandbox template "${label}" (${provider.providerName}): ${message}`,
                );
              }
            },
            provider,
            storagePath: resolveSandboxCacheDirectory(appRoot),
          }),
          provider,
        });
        return { artifact: result, nodeId, providerName: provider.providerName };
      } catch (error) {
        const prewarmError =
          Boolean(process.env.VERCEL?.trim()) && provider.providerName === "docker"
            ? new Error(
                `The ${provider.providerName} sandbox provider is not available when deploying on Vercel. ` +
                  "Vercel build containers cannot run local Docker containers. " +
                  "Use DefaultSandbox.environment() so eve selects Vercel Sandbox on Vercel, or configure " +
                  "VercelSandbox.environment() explicitly. " +
                  `Original ${provider.providerName} error: ${toErrorMessage(error)}`,
                { cause: error },
              )
            : error;
        input.log?.(
          `eve: failed to initialize sandbox template "${label}" on provider "${provider.providerName}": ${toErrorMessage(prewarmError)}`,
        );
        throw prewarmError;
      }
    }),
  );
  const failure = results.find((result) => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
  const entries = results.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  await (input.preparedArtifactStore ?? { write: writeSandboxPreparedArtifactsManifest }).write({
    compileDirectoryPath,
    entries,
  });
  input.log?.(`eve: initialized ${countLabel}.`);
}

export function createSandboxPrepareContext(input: {
  readonly appRoot: string;
  readonly files: SandboxProviderFiles;
  readonly log: (message: string) => void;
  readonly provider: Pick<SandboxProviderRuntime, "prepare" | "providerName">;
  readonly resources: SandboxTemplateResources;
  readonly sourceRevision: string;
  readonly storagePath: string;
}): SandboxPrepareContext {
  const { log, resources, storagePath } = input;
  const { prepare } = input.provider;
  const workspace = resources.workspace ?? [];
  const skills = resources.skills ?? [];
  const resourcesPath = resources.key === undefined ? undefined : resources.path;
  return {
    files: input.files,
    isEmpty: workspace.length === 0 && skills.length === 0 && prepare === undefined,
    log,
    async populate(connection, options) {
      const session = createConnectionSession(connection);
      if (options?.mountedAt !== undefined && resourcesPath !== undefined) {
        log("copying workspace and skills from mounted resources");
        const quotedRoot = shellQuote(options.mountedAt);
        const result = await session.run({
          command: [
            "set -e",
            `if [ -d ${quotedRoot}/workspace ]; then cp -a ${quotedRoot}/workspace/. ${shellQuote(session.resolvePath("."))}/; fi`,
            `if [ -d ${quotedRoot}/skills ]; then`,
            '  mkdir -p "$HOME/.agents"',
            '  rm -rf "$HOME/.agents/skills"',
            '  mkdir -p "$HOME/.agents/skills"',
            `  cp -a ${quotedRoot}/skills/. "$HOME/.agents/skills/"`,
            "fi",
          ].join("\n"),
        });
        if (result.exitCode !== 0) {
          throw new Error(`Failed to hydrate sandbox resources: ${result.stderr || result.stdout}`);
        }
      } else if (workspace.length > 0 || skills.length > 0) {
        log("writing workspace and skills");
        const bytes = (file: SandboxProviderResourceFile) =>
          typeof file.content === "string" ? Buffer.from(file.content) : file.content;
        const skillRoot =
          skills.length > 0 ? await resolveSandboxSkillRoot({ sandbox: session }) : undefined;
        await session.writeFiles({
          files: [
            ...workspace.map((file) => ({
              content: bytes(file),
              path: session.resolvePath(file.relativePath),
            })),
            ...skills.map((file) => ({
              content: bytes(file),
              path:
                skillRoot === "/" ? `/${file.relativePath}` : `${skillRoot!}/${file.relativePath}`,
            })),
          ],
        });
      }
      if (prepare === undefined) return;
      log("running sandbox preparation");
      await prepare(createLoggingSandboxSession({ log, session }));
    },
    resolveProjectPath: (path) => resolve(input.appRoot, path),
    async resourcesDirectory() {
      if (resources.key === undefined || resourcesPath === undefined) return undefined;
      const directory = join(storagePath, input.provider.providerName, "resources", resources.key);
      await copyDirectoryAtomically(resourcesPath, directory);
      return directory;
    },
    storagePath,
    templateKey(identity) {
      assertSandboxIdentity(identity, "identity", new WeakSet());
      for (const reserved of ["resources", "sourceRevision"]) {
        if (Object.hasOwn(identity, reserved)) {
          throw new Error(
            `ctx.templateKey() reserves "${reserved}": eve adds the workspace and skill files and the sandbox source revision itself. Rename that identity field.`,
          );
        }
      }
      const key = resources.key;
      return createSandboxProviderIdentity({
        ...identity,
        resources: {
          skills: key === undefined ? undefined : `${key}:skills`,
          workspace: key === undefined ? undefined : `${key}:workspace`,
        },
        sourceRevision: input.sourceRevision,
      });
    },
  };
}

export function createLoggingSandboxSession(input: {
  readonly log?: (message: string) => void;
  readonly session: SandboxSession;
}): SandboxSession {
  const { log, session } = input;
  const formatCmd = (command: string) => {
    const single = command.replaceAll(/\s+/g, " ").trim();
    return single.length <= MAX_LOG_VALUE_LENGTH
      ? single
      : `${single.slice(0, MAX_LOG_VALUE_LENGTH - 1)}…`;
  };
  const formatOut = (stream: "stderr" | "stdout", output: string) => {
    const t = truncateTail(output);
    return t.truncated
      ? `[${stream} truncated: showing last ${t.outputLines} of ${t.totalLines} lines]\n${t.output}`
      : t.output;
  };
  return {
    ...session,
    async run(options) {
      log?.(`preparation run: ${formatCmd(options.command)}`);
      const result = await session.run(options);
      if (result.exitCode === 1) {
        throw new Error(
          [
            "Sandbox preparation failed because sandbox.run command exited with code 1:",
            options.command,
            "",
            "stdout:",
            formatOut("stdout", result.stdout),
            "",
            "stderr:",
            formatOut("stderr", result.stderr),
          ].join("\n"),
        );
      }
      return result;
    },
    spawn: (options) => {
      log?.(`preparation spawn: ${formatCmd(options.command)}`);
      return session.spawn(options);
    },
    writeFile: (options) => {
      log?.(`preparation write file: ${options.path}`);
      return session.writeFile(options);
    },
    writeBinaryFile: (options) => {
      log?.(`preparation write binary file: ${options.path} (${options.content.byteLength} bytes)`);
      return session.writeBinaryFile(options);
    },
    writeTextFile: (options) => {
      log?.(`preparation write text file: ${options.path} (${options.content.length} chars)`);
      return session.writeTextFile(options);
    },
    writeFiles: (options) => {
      log?.(`preparation write files: ${options.files.length} files`);
      return session.writeFiles(options);
    },
    removePath: (options) => {
      log?.(`preparation remove path: ${options.path}`);
      return session.removePath(options);
    },
  };
}

function assertSandboxIdentity(value: unknown, path: string, seen: WeakSet<object>): void {
  if (
    value === null ||
    value === undefined ||
    typeof value === "function" ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return;
  }
  const prototype = typeof value === "object" ? Object.getPrototypeOf(value) : undefined;
  const plain = Array.isArray(value) || prototype === Object.prototype || prototype === null;
  if (typeof value !== "object" || !plain) {
    const desc =
      typeof value === "object" && value !== null
        ? `a ${value.constructor?.name ?? "non-plain object"}`
        : typeof value === "number"
          ? String(value)
          : `a ${typeof value}`;
    throw new Error(
      `ctx.templateKey() accepts only JSON values, plain objects, arrays, and functions, but ${path} is ${desc}. Pass a JSON form, such as a string.`,
    );
  }
  if (seen.has(value)) {
    throw new Error(`ctx.templateKey() cannot hash a circular value at ${path}.`);
  }
  seen.add(value);
  for (const [key, entry] of Object.entries(value)) {
    assertSandboxIdentity(entry, Array.isArray(value) ? `${path}[${key}]` : `${path}.${key}`, seen);
  }
  seen.delete(value);
}
