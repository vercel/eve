import { AsyncLocalStorage } from "node:async_hooks";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, sep } from "node:path";

import { pathExists } from "#execution/sandbox/bindings/local-provider-utils.js";
import { adaptMultiplexedCommandToSandboxProcess } from "#execution/sandbox/multiplexed-command.js";
import { shellQuote } from "#execution/sandbox/shell-quote.js";
import { importOptionalEnginePackage } from "#internal/application/optional-package-import.js";
import { loadOptionalEnginePackage } from "#internal/application/optional-package-install.js";
import type {
  JustBashFilesystem,
  JustBashSandboxCreateOptions,
} from "#public/sandbox/just-bash-sandbox.js";
import { SANDBOX_AGENT_ENV, type SandboxConnection } from "#public/sandbox/provider.js";
import { WORKSPACE_ROOT } from "#runtime/workspace/types.js";
import { isObject } from "#shared/guards.js";

const LOCAL_SANDBOX_METADATA_VERSION = 1;
const LOCAL_SANDBOX_FILESYSTEM_DIRECTORY_NAME = "fs";
const LOCAL_SANDBOX_METADATA_FILE_NAME = "metadata.json";

type JustBashModule = typeof import("just-bash");

interface LocalSandboxMetadata {
  readonly env: Readonly<Record<string, string>>;
  readonly version: typeof LOCAL_SANDBOX_METADATA_VERSION;
}

export interface BashSandbox extends SandboxConnection {
  captureState(): Promise<void>;
}

const JUST_BASH_PACKAGE = {
  importModule: async () => await import("just-bash"),
  missingMessage:
    "The just-bash sandbox provider requires the `just-bash` package, which is not bundled " +
    "with eve. Install it in your application (for example `pnpm add -D just-bash`), or use " +
    "DockerSandbox or DefaultSandbox instead.",
  packageName: "just-bash",
};

export async function installJustBashModule(input: {
  readonly appRoot: string;
  readonly autoInstall: boolean;
}): Promise<JustBashModule> {
  return await loadOptionalEnginePackage<JustBashModule>({
    ...JUST_BASH_PACKAGE,
    appRoot: input.appRoot,
    autoInstall: input.autoInstall,
    ignoredOptionalDependencies: ["@mongodb-js/zstd", "node-liblzma"],
  });
}

export async function importJustBashModule(appRoot: string): Promise<JustBashModule> {
  return await importOptionalEnginePackage<JustBashModule>({ ...JUST_BASH_PACKAGE, appRoot });
}

export async function createBashSandbox(input: {
  readonly experimental?: JustBashSandboxCreateOptions["experimental"];
  readonly justBash: JustBashModule;
  resolveProjectPath(path: string): string;
  readonly rootPath: string;
  readonly storagePath: string;
}): Promise<BashSandbox> {
  const { justBash } = input;
  const filesystemRootPath = resolveLocalSandboxFilesystemRootPath(input.rootPath);
  const metadataPath = resolveLocalSandboxMetadataPath(input.rootPath);
  const metadata = await readLocalMetadata(metadataPath);

  await mkdir(filesystemRootPath, { recursive: true });

  const defaultFilesystem = new justBash.ReadWriteFs({
    allowSymlinks: true,
    maxFileReadSize: Number.MAX_SAFE_INTEGER,
    root: filesystemRootPath,
  });
  let filesystem: JustBashFilesystem = defaultFilesystem;
  const customFilesystem = input.experimental?.filesystem;
  if (customFilesystem !== undefined) {
    try {
      filesystem = await customFilesystem({
        defaultFilesystem,
        resolveProjectPath: (path) => input.resolveProjectPath(path),
        storagePath: input.storagePath,
        justBash,
      });
    } catch (error) {
      throw new Error("Failed to create the custom just-bash filesystem.", { cause: error });
    }
  }

  const mutationRoot = filesystem === defaultFilesystem ? await realpath(filesystemRootPath) : null;
  filesystem = serializeFilesystemMutations(filesystem, mutationRoot);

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
          return { stdout: real + "\0", stderr: "", exitCode: 0 };
        } catch (error) {
          return { stdout: "", stderr: `realpath: ${String(error)}`, exitCode: 1 };
        }
      }),
      ...(input.experimental?.customCommands ?? []),
    ],
    env: metadata === null ? undefined : { ...metadata.env },
    fs: filesystem,
    network: {
      dangerouslyAllowFullInternetAccess: true,
    },
  });

  return {
    async captureState() {
      await writeLocalMetadata(metadataPath, {
        env: { ...sandbox.bashEnvInstance.getEnv() },
        version: LOCAL_SANDBOX_METADATA_VERSION,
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
    async removePath(options) {
      await filesystem.rm(options.path, {
        force: options.force,
        recursive: options.recursive,
      });
    },
    async spawn(options) {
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
        getOutput: (log) => log.type,
      });
    },
    async stop() {
      await sandbox.stop();
    },
    async writeFiles({ files }) {
      for (const file of files) {
        await filesystem.mkdir(dirname(file.path), { recursive: true });
        await filesystem.writeFile(file.path, file.content);
      }
    },
  };
}

function resolveLocalSandboxFilesystemRootPath(rootPath: string): string {
  return `${rootPath}/${LOCAL_SANDBOX_FILESYSTEM_DIRECTORY_NAME}`;
}

function resolveLocalSandboxMetadataPath(rootPath: string): string {
  return `${rootPath}/${LOCAL_SANDBOX_METADATA_FILE_NAME}`;
}

async function readLocalMetadata(metadataPath: string): Promise<LocalSandboxMetadata | null> {
  if (!(await pathExists(metadataPath))) {
    return null;
  }

  const metadata: unknown = JSON.parse(await readFile(metadataPath, "utf8"));

  if (
    !isObject(metadata) ||
    metadata.version !== LOCAL_SANDBOX_METADATA_VERSION ||
    !isStringRecord(metadata.env)
  ) {
    return null;
  }

  return {
    env: metadata.env,
    version: LOCAL_SANDBOX_METADATA_VERSION,
  };
}

async function writeLocalMetadata(
  metadataPath: string,
  metadata: LocalSandboxMetadata,
): Promise<void> {
  await mkdir(dirname(metadataPath), { recursive: true });
  await writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`);
}

function isStringRecord(value: unknown): value is Readonly<Record<string, string>> {
  return isObject(value) && Object.values(value).every((entry) => typeof entry === "string");
}

const nativePromiseThen = Promise.prototype.then;
const scheduleMicrotask = queueMicrotask;

interface PendingFilesystemMutation {
  readonly root: string | null;
  readonly start: () => void;
}

const activeMutationRoots = new Set<string | null>();
const pendingMutations: PendingFilesystemMutation[] = [];

function isSameOrChildPath(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function mutationRootsOverlap(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return true;
  if (a === b) return true;
  return isSameOrChildPath(a, b) || isSameOrChildPath(b, a);
}

function hasActiveOverlappingMutation(root: string | null): boolean {
  for (const activeRoot of activeMutationRoots) {
    if (mutationRootsOverlap(root, activeRoot)) return true;
  }
  return false;
}

function drainPendingMutations(): void {
  for (let index = 0; index < pendingMutations.length;) {
    const entry = pendingMutations[index];
    if (entry === undefined) break;
    if (hasActiveOverlappingMutation(entry.root)) {
      index += 1;
      continue;
    }
    pendingMutations.splice(index, 1);
    entry.start();
  }
}

function runSerializedMutation<T>(root: string | null, operation: () => Promise<T>): Promise<T> {
  const restoreContext = AsyncLocalStorage.snapshot();
  return new Promise<T>((resolve, reject) => {
    const release = () => {
      activeMutationRoots.delete(root);
      scheduleMicrotask(drainPendingMutations);
    };

    const start = () => {
      activeMutationRoots.add(root);
      restoreContext(() => {
        let result: Promise<T>;
        try {
          result = operation();
        } catch (error) {
          release();
          reject(error);
          return;
        }
        nativePromiseThen.call(
          Promise.resolve(result),
          (value) => {
            release();
            resolve(value);
          },
          (error) => {
            release();
            reject(error);
          },
        );
      });
    };

    pendingMutations.push({ root, start });
    drainPendingMutations();
  });
}

type OptionalJustBashFilesystemMethods = {
  readonly createExclusive?: (
    path: string,
    options: { readonly directory?: boolean; readonly mode: number },
  ) => Promise<void>;
  readonly readFileBytes?: (path: string) => Promise<unknown>;
};

function serializeFilesystemMutations(
  filesystem: JustBashFilesystem,
  mutationRoot: string | null,
): JustBashFilesystem {
  const optional = filesystem as JustBashFilesystem & OptionalJustBashFilesystemMethods;
  const readdirWithFileTypes = filesystem.readdirWithFileTypes?.bind(filesystem);
  const readFileBytes =
    typeof optional.readFileBytes === "function"
      ? optional.readFileBytes.bind(filesystem)
      : undefined;
  const createExclusive =
    typeof optional.createExclusive === "function"
      ? optional.createExclusive.bind(filesystem)
      : undefined;

  const serialized: JustBashFilesystem & {
    createExclusive?: OptionalJustBashFilesystemMethods["createExclusive"];
    readFileBytes?: OptionalJustBashFilesystemMethods["readFileBytes"];
  } = {
    appendFile: (path, content, options) =>
      runSerializedMutation(mutationRoot, () => filesystem.appendFile(path, content, options)),
    chmod: (path, mode) => runSerializedMutation(mutationRoot, () => filesystem.chmod(path, mode)),
    cp: (source, destination, options) =>
      runSerializedMutation(mutationRoot, () => filesystem.cp(source, destination, options)),
    exists: (path) => filesystem.exists(path),
    getAllPaths: () => filesystem.getAllPaths(),
    link: (existingPath, newPath) =>
      runSerializedMutation(mutationRoot, () => filesystem.link(existingPath, newPath)),
    lstat: (path) => filesystem.lstat(path),
    mkdir: (path, options) =>
      runSerializedMutation(mutationRoot, () => filesystem.mkdir(path, options)),
    mv: (source, destination) =>
      runSerializedMutation(mutationRoot, () => filesystem.mv(source, destination)),
    readFile: (path, options) => filesystem.readFile(path, options),
    readFileBuffer: (path) => filesystem.readFileBuffer(path),
    readdir: (path) => filesystem.readdir(path),
    readlink: (path) => filesystem.readlink(path),
    realpath: (path) => filesystem.realpath(path),
    resolvePath: (base, path) => filesystem.resolvePath(base, path),
    rm: (path, options) => runSerializedMutation(mutationRoot, () => filesystem.rm(path, options)),
    stat: (path) => filesystem.stat(path),
    symlink: (target, linkPath) =>
      runSerializedMutation(mutationRoot, () => filesystem.symlink(target, linkPath)),
    utimes: (path, accessTime, modificationTime) =>
      runSerializedMutation(mutationRoot, () =>
        filesystem.utimes(path, accessTime, modificationTime),
      ),
    writeFile: (path, content, options) =>
      runSerializedMutation(mutationRoot, () => filesystem.writeFile(path, content, options)),
    ...(readdirWithFileTypes !== undefined && { readdirWithFileTypes }),
    ...(readFileBytes !== undefined && { readFileBytes }),
    ...(createExclusive !== undefined && {
      createExclusive: (path, options) =>
        runSerializedMutation(mutationRoot, () => createExclusive(path, options)),
    }),
  };

  return serialized;
}
