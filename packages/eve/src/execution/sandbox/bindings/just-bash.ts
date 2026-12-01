import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import {
  copyDirectoryAtomically,
  createSandboxProviderIdentity,
  LOCAL_SANDBOX_TEMPLATE_RECENT_WINDOW_MS,
  LOCAL_SANDBOX_TEMPLATE_RETAIN_COUNT,
  pathExists,
  publishDirectoryAtomically,
  resolveLocalProviderPath,
  scanTemplateDirectory,
  selectStaleTemplateEntries,
  touchDirectory,
} from "#execution/sandbox/transport-node.js";
import {
  adaptMultiplexedCommandToSandboxProcess,
  createTransportConnection,
} from "#execution/sandbox/transport.js";
import { importOptionalEnginePackage } from "#internal/application/optional-package-import.js";
import { loadOptionalEnginePackage } from "#internal/application/optional-package-install.js";
import { resolveSandboxCacheDirectory } from "#internal/application/paths.js";
import type {
  JustBashFilesystem,
  JustBashSandboxCreateOptions,
} from "#public/sandbox/just-bash-sandbox.js";
import {
  SANDBOX_AGENT_ENV,
  SandboxSessionGoneError,
  SandboxTemplateNotProvisionedError,
  type SandboxConnection,
  type SandboxProviderImplementation,
  type SandboxSessionContext,
} from "#public/sandbox/provider.js";
import { WORKSPACE_ROOT } from "#runtime/workspace/types.js";
import { isObject } from "#shared/guards.js";
import {
  invalidPreparedSandboxArtifactError,
  invalidSandboxSessionStateError,
} from "#shared/sandbox-recorded-data-error.js";
import { shellQuote } from "#shared/shell-quote.js";

export const JUST_BASH_PROVIDER_NAME = "just-bash";

const JUST_BASH_PACKAGE = {
  importModule: async () => await import("just-bash"),
  missingMessage:
    "The just-bash sandbox provider requires the `just-bash` package, which is not bundled " +
    "with eve. Install it in your application (for example `pnpm add -D just-bash`), or use " +
    "DockerSandbox or DefaultSandbox instead.",
  packageName: "just-bash",
};

type JustBashModule = typeof import("just-bash");
type JustBashPreparedArtifact = { readonly templateKey: string };
type JustBashSessionState = { readonly rootPath: string; readonly version: 2 };

export function createJustBashSandboxProvider(
  options: JustBashSandboxCreateOptions = {},
): SandboxProviderImplementation<undefined, JustBashPreparedArtifact, JustBashSessionState, {}> {
  const autoInstall = options.autoInstall ?? true;
  const sessionRoot = (context: SandboxSessionContext) =>
    resolveLocalProviderPath(
      context.storagePath,
      JUST_BASH_PROVIDER_NAME,
      "sessions",
      createSandboxProviderIdentity({ sessionId: context.session.id, version: 2 }).slice(0, 24),
    );

  const connect = async (context: SandboxSessionContext, rootPath: string) =>
    await createBashSandbox({
      experimental: options.experimental,
      justBash: await importOptionalEnginePackage<JustBashModule>({
        ...JUST_BASH_PACKAGE,
        appRoot: context.resolveProjectPath("."),
      }),
      resolveProjectPath: (path) => context.resolveProjectPath(path),
      rootPath,
      storagePath: context.storagePath,
    });

  return {
    async onSessionEnd(context, state) {
      await rm(state?.rootPath ?? sessionRoot(context), { force: true, recursive: true });
    },
    async prepare(context) {
      const templateKey = context.templateKey({ version: 2 }).slice(0, 24);
      const templateRootPath = resolveLocalProviderPath(
        context.storagePath,
        JUST_BASH_PROVIDER_NAME,
        "templates",
        templateKey,
      );
      if (await pathExists(templateRootPath)) {
        await touchDirectory(templateRootPath);
        context.log("reusing cached template filesystem");
        return { templateKey };
      }
      const justBash = await loadOptionalEnginePackage<JustBashModule>({
        ...JUST_BASH_PACKAGE,
        appRoot: context.resolveProjectPath("."),
        autoInstall,
        ignoredOptionalDependencies: ["@mongodb-js/zstd", "node-liblzma"],
      });
      await publishDirectoryAtomically(templateRootPath, async (tempDir) => {
        const templateSandbox = await createBashSandbox({
          justBash,
          resolveProjectPath: (path) => context.resolveProjectPath(path),
          rootPath: tempDir,
          storagePath: context.storagePath,
        });
        try {
          await context.populate(templateSandbox);
          await templateSandbox.captureState();
        } finally {
          await templateSandbox.stop();
        }
      });
      return { templateKey };
    },
    async resume(context, _artifact, stateValue) {
      if (
        !isObject(stateValue) ||
        stateValue.version !== 2 ||
        typeof stateValue.rootPath !== "string"
      ) {
        throw invalidSandboxSessionStateError("just-bash sandbox");
      }
      if (!(await pathExists(stateValue.rootPath))) {
        throw new SandboxSessionGoneError(
          `just-bash session root "${stateValue.rootPath}" no longer exists.`,
        );
      }
      return await connect(context, stateValue.rootPath);
    },
    async start(context, _openOptions, artifactValue) {
      if (!isObject(artifactValue) || typeof artifactValue.templateKey !== "string") {
        throw invalidPreparedSandboxArtifactError("just-bash sandbox");
      }
      const rootPath = sessionRoot(context);
      const templateRootPath = resolveLocalProviderPath(
        context.storagePath,
        JUST_BASH_PROVIDER_NAME,
        "templates",
        artifactValue.templateKey,
      );
      if (!(await pathExists(rootPath))) {
        if (!(await pathExists(templateRootPath))) {
          throw new SandboxTemplateNotProvisionedError({
            providerName: JUST_BASH_PROVIDER_NAME,
            reason:
              "The template directory does not exist: it was deleted, or the build ran on another machine.",
            templateKey: templateRootPath,
          });
        }
        await copyDirectoryAtomically(templateRootPath, rootPath);
      }
      return { connection: await connect(context, rootPath), state: { rootPath, version: 2 } };
    },
    toolSessions: true,
  };
}

export async function pruneJustBashSandboxTemplates(input: {
  readonly appRoot: string;
  readonly now?: number;
  readonly recentWindowMs?: number;
  readonly retainCount?: number;
}): Promise<void> {
  const directories = await scanTemplateDirectory(
    resolveLocalProviderPath(
      resolveSandboxCacheDirectory(input.appRoot),
      JUST_BASH_PROVIDER_NAME,
      "templates",
    ),
    "directory",
  );
  const now = input.now ?? Date.now();
  const recentWindowMs = input.recentWindowMs ?? LOCAL_SANDBOX_TEMPLATE_RECENT_WINDOW_MS;
  const retainCount = input.retainCount ?? LOCAL_SANDBOX_TEMPLATE_RETAIN_COUNT;
  const stale = [
    ...selectStaleTemplateEntries(
      directories.filter((d) => !d.name.endsWith(".tmp")),
      { now, recentWindowMs, retainCount },
    ),
    ...selectStaleTemplateEntries(
      directories.filter((d) => d.name.endsWith(".tmp")),
      { now, recentWindowMs, retainCount: 0 },
    ),
  ];
  await Promise.all(stale.map((entry) => rm(entry.path, { force: true, recursive: true })));
}

async function createBashSandbox(input: {
  readonly experimental?: JustBashSandboxCreateOptions["experimental"];
  readonly justBash: JustBashModule;
  resolveProjectPath(path: string): string;
  readonly rootPath: string;
  readonly storagePath: string;
}): Promise<SandboxConnection & { captureState(): Promise<void> }> {
  const { justBash } = input;
  const fsRoot = `${input.rootPath}/fs`;
  const metadataPath = `${input.rootPath}/metadata.json`;
  let env: Record<string, string> | undefined;
  if (await pathExists(metadataPath)) {
    const parsed: unknown = JSON.parse(await readFile(metadataPath, "utf8"));
    if (
      isObject(parsed) &&
      parsed.version === 1 &&
      isObject(parsed.env) &&
      Object.values(parsed.env).every((v) => typeof v === "string")
    ) {
      env = { ...(parsed.env as Record<string, string>) };
    }
  }

  await mkdir(fsRoot, { recursive: true });
  const defaultFilesystem = new justBash.ReadWriteFs({
    allowSymlinks: true,
    maxFileReadSize: Number.MAX_SAFE_INTEGER,
    root: fsRoot,
  });
  let filesystem: JustBashFilesystem = defaultFilesystem;
  if (input.experimental?.filesystem !== undefined) {
    try {
      filesystem = await input.experimental.filesystem({
        defaultFilesystem,
        resolveProjectPath: (path) => input.resolveProjectPath(path),
        storagePath: input.storagePath,
        justBash,
      });
    } catch (error) {
      throw new Error("Failed to create the custom just-bash filesystem.", { cause: error });
    }
  }
  await filesystem.mkdir(WORKSPACE_ROOT, { recursive: true });

  const sandbox = await justBash.Sandbox.create({
    cwd: WORKSPACE_ROOT,
    customCommands: [
      justBash.defineCommand("realpath", async (args, context) => {
        const path = args.at(-1);
        if (
          args.length !== 4 ||
          args[0] !== "-e" ||
          args[1] !== "-z" ||
          args[2] !== "--" ||
          !path
        ) {
          return { stdout: "", stderr: "realpath: expected -e -z -- path", exitCode: 2 };
        }
        try {
          const real = await context.fs.realpath(path);
          await context.fs.stat(real);
          return { stdout: `${real}\0`, stderr: "", exitCode: 0 };
        } catch (error) {
          return { stdout: "", stderr: `realpath: ${String(error)}`, exitCode: 1 };
        }
      }),
      ...(input.experimental?.customCommands ?? []),
    ],
    env,
    fs: filesystem,
    network: { dangerouslyAllowFullInternetAccess: true },
  });

  return Object.assign(
    createTransportConnection({
      workspaceRoot: WORKSPACE_ROOT,
      async exec(options) {
        if (options.signal?.aborted) {
          throw new DOMException("The operation was aborted.", "AbortError");
        }
        if (options.stdin === true) {
          throw new Error("The just-bash sandbox does not support `stdin` on spawn yet.");
        }
        const wrapped = `( cd ${shellQuote(options.workingDirectory)} && {\n${options.command}\n} )`;
        const command = await sandbox.runCommand({
          args: [wrapped],
          cmd: "eval",
          detached: true,
          env: { ...SANDBOX_AGENT_ENV, ...options.env },
          signal: options.signal,
        });
        return adaptMultiplexedCommandToSandboxProcess({
          abortSignal: options.signal,
          command,
          getOutput: (entry) => entry.type,
        });
      },
      async readFile({ path }) {
        try {
          return await filesystem.readFileBuffer(path);
        } catch (error) {
          if (!(await filesystem.exists(path))) return null;
          throw error;
        }
      },
      async stat(path) {
        if (!(await filesystem.exists(path))) return null;
        try {
          const info = await filesystem.stat(path);
          if (info.isDirectory) return { kind: "directory" };
          if (info.isFile) return { kind: "file" };
          return null;
        } catch {
          return null;
        }
      },
      async removePath(options) {
        await filesystem.rm(options.path, { force: options.force, recursive: options.recursive });
      },
      stop: () => sandbox.stop(),
      async writeFiles({ files }) {
        for (const file of files) {
          await filesystem.mkdir(dirname(file.path), { recursive: true });
          await filesystem.writeFile(file.path, file.content);
        }
      },
    }),
    {
      async captureState() {
        await mkdir(dirname(metadataPath), { recursive: true });
        await writeFile(
          metadataPath,
          `${JSON.stringify({ env: { ...sandbox.bashEnvInstance.getEnv() }, version: 1 }, null, 2)}\n`,
        );
      },
    },
  );
}
