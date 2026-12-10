import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { pathExists } from "#sandbox/runtime/bindings/local-provider-utils.js";
import { adaptMultiplexedCommandToSandboxProcess } from "#sandbox/runtime/multiplexed-command.js";
import { shellQuote } from "#sandbox/runtime/shell-quote.js";
import { importOptionalEnginePackage } from "#internal/application/optional-package-import.js";
import { loadOptionalEnginePackage } from "#internal/application/optional-package-install.js";
import type {
  JustBashFileStat,
  JustBashFilesystem,
  JustBashSandboxCreateOptions,
} from "#sandbox/contracts/just-bash-sandbox.js";
import { INLINE_PDF_MAX_BYTES } from "#shared/attachments/sandbox-refs.js";
import { SANDBOX_AGENT_ENV, type SandboxConnection } from "#public/sandbox/provider.js";
import { WORKSPACE_ROOT } from "#sandbox/workspace-types.js";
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
  readonly javascript?: boolean;
  readonly justBash: JustBashModule;
  readonly python?: boolean;
  resolveProjectPath(path: string): string;
  readonly rootPath: string;
  readonly storagePath: string;
}): Promise<BashSandbox> {
  const { justBash } = input;
  const filesystemRootPath = resolveLocalSandboxFilesystemRootPath(input.rootPath);
  const metadataPath = resolveLocalSandboxMetadataPath(input.rootPath);
  const metadata = await readLocalMetadata(metadataPath);

  await mkdir(filesystemRootPath, { recursive: true });

  const defaultFilesystem = runFilesystemMutationsTrusted(
    new justBash.ReadWriteFs({
      allowSymlinks: true,
      maxFileReadSize: Number.MAX_SAFE_INTEGER,
      root: filesystemRootPath,
    }),
    justBash.DefenseInDepthBox,
  );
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
    if (filesystem !== defaultFilesystem) {
      filesystem = runFilesystemMutationsTrusted(filesystem, justBash.DefenseInDepthBox);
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
          return { stdout: real + "\0", stderr: "", exitCode: 0 };
        } catch (error) {
          return { stdout: "", stderr: `realpath: ${String(error)}`, exitCode: 1 };
        }
      }),
      ...(input.experimental?.customCommands ?? []),
    ],
    env: metadata === null ? undefined : { ...metadata.env },
    fs: filesystem,
    javascript: input.javascript,
    network: {
      dangerouslyAllowFullInternetAccess: true,
    },
    python: input.python,
  });

  return {
    async captureState() {
      await writeLocalMetadata(metadataPath, {
        env: { ...sandbox.bashEnvInstance.getEnv() },
        version: LOCAL_SANDBOX_METADATA_VERSION,
      });
    },
    async readFile({ path }) {
      let stat: JustBashFileStat;
      try {
        stat = await filesystem.stat(path);
      } catch (error) {
        if (!(await filesystem.exists(path))) return null;
        throw error;
      }
      if (!stat.isFile && !stat.isDirectory) {
        throw new Error(`Cannot read "${path}": the just-bash sandbox reads only regular files.`);
      }
      if (stat.isFile && stat.size > INLINE_PDF_MAX_BYTES) {
        throw new Error(
          `File "${path}" is ${stat.size} bytes; the just-bash sandbox reads files up to ` +
            `${INLINE_PDF_MAX_BYTES / (1024 * 1024)} MiB. ` +
            "Read part of it in the sandbox instead, for example with `head`, `tail`, or `sed -n`.",
        );
      }
      return await filesystem.readFileBuffer(path);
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

const FILESYSTEM_MUTATION_METHODS = new Set<PropertyKey>([
  "appendFile",
  "chmod",
  "cp",
  "createExclusive",
  "link",
  "mkdir",
  "mv",
  "rm",
  "symlink",
  "utimes",
  "writeFile",
]);

function wrapFilesystemMethod(
  target: JustBashFilesystem,
  property: PropertyKey,
  value: (...args: readonly unknown[]) => unknown,
  defenseInDepthBox: JustBashModule["DefenseInDepthBox"],
): (...args: readonly unknown[]) => unknown {
  if (!FILESYSTEM_MUTATION_METHODS.has(property)) return value.bind(target);
  return (...args: readonly unknown[]) =>
    defenseInDepthBox.runTrustedAsync(() => Reflect.apply(value, target, args) as Promise<unknown>);
}

function runFilesystemMutationsTrusted(
  filesystem: JustBashFilesystem,
  defenseInDepthBox: JustBashModule["DefenseInDepthBox"],
): JustBashFilesystem {
  const prototype: object | null = Object.getPrototypeOf(filesystem) as object | null;
  if (prototype === Object.prototype || prototype === null) {
    const wrapped = Object.create(prototype) as JustBashFilesystem;
    for (const property of Reflect.ownKeys(filesystem)) {
      const descriptor = Reflect.getOwnPropertyDescriptor(filesystem, property);
      if (descriptor === undefined) continue;
      if ("value" in descriptor) {
        Object.defineProperty(wrapped, property, {
          ...descriptor,
          value:
            typeof descriptor.value === "function"
              ? wrapFilesystemMethod(
                  filesystem,
                  property,
                  descriptor.value as (...args: readonly unknown[]) => unknown,
                  defenseInDepthBox,
                )
              : descriptor.value,
        });
      } else {
        Object.defineProperty(wrapped, property, {
          ...descriptor,
          get:
            descriptor.get === undefined
              ? undefined
              : () => {
                  const value: unknown = Reflect.apply(descriptor.get!, filesystem, []);
                  return typeof value === "function"
                    ? wrapFilesystemMethod(
                        filesystem,
                        property,
                        value as (...args: readonly unknown[]) => unknown,
                        defenseInDepthBox,
                      )
                    : value;
                },
          set:
            descriptor.set === undefined
              ? undefined
              : (next: unknown) => {
                  Reflect.apply(descriptor.set!, filesystem, [next]);
                },
        });
      }
    }
    return wrapped;
  }

  return new Proxy(filesystem, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function" || property === "constructor") return value;
      const descriptor = Reflect.getOwnPropertyDescriptor(target, property);
      if (
        descriptor !== undefined &&
        !descriptor.configurable &&
        "value" in descriptor &&
        !descriptor.writable
      ) {
        return value;
      }
      return wrapFilesystemMethod(
        target,
        property,
        value as (...args: readonly unknown[]) => unknown,
        defenseInDepthBox,
      );
    },
  });
}
