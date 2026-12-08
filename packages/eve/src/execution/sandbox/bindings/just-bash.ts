import { randomUUID } from "node:crypto";
import { type Dirent } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import {
  copyDirectoryAtomically,
  pathExists,
  resolveLocalProviderSessionRootPath,
  resolveLocalProviderTemplateRootPath,
  resolveLocalProviderTemplatesDirectory,
  touchDirectory,
} from "#execution/sandbox/bindings/local-provider-utils.js";
import {
  createBashSandbox,
  importJustBashModule,
  installJustBashModule,
} from "#execution/sandbox/bindings/just-bash-runtime.js";
import {
  LOCAL_SANDBOX_TEMPLATE_RECENT_WINDOW_MS,
  LOCAL_SANDBOX_TEMPLATE_RETAIN_COUNT,
  selectStaleTemplateEntries,
} from "#execution/sandbox/bindings/local-template-prune.js";
import { createSandboxProviderIdentity } from "#execution/sandbox/provider-identity.js";
import type { JustBashSandboxCreateOptions } from "#public/sandbox/just-bash-sandbox.js";
import {
  SandboxSessionGoneError,
  SandboxTemplateNotProvisionedError,
  type SandboxJson,
  type SandboxProviderImplementation,
  type SandboxSessionContext,
} from "#public/sandbox/provider.js";
import { resolveSandboxCacheDirectory } from "#internal/application/paths.js";
import { isErrnoCode, isObject } from "#shared/guards.js";
import {
  invalidPreparedSandboxArtifactError,
  invalidSandboxSessionStateError,
} from "#shared/sandbox-recorded-data-error.js";

const FALLBACK_STORAGE_PREFIX = "eve-sandbox-cache-";
const JUST_BASH_CACHE_DIRECTORY_NAME = "just-bash";
export const JUST_BASH_PROVIDER_NAME = "just-bash";

const fallbackStoragePaths = new Map<string, string>();
const pendingFallbackStoragePaths = new Map<string, Promise<string>>();

type JustBashPreparedArtifact = { readonly templateKey: string };
type JustBashSessionState = { readonly rootPath: string; readonly version: 2 };

export function createJustBashSandboxProvider(
  options: JustBashSandboxCreateOptions = {},
): SandboxProviderImplementation<undefined, JustBashPreparedArtifact, JustBashSessionState, {}> {
  const autoInstall = options.autoInstall ?? true;
  const interpreters = {
    ...(options.javascript === true && { javascript: true }),
    ...(options.python === true && { python: true }),
  };

  async function connect(context: SandboxSessionContext, rootPath: string, storagePath: string) {
    return await createBashSandbox({
      ...interpreters,
      experimental: options.experimental,
      justBash: await importJustBashModule(context.resolveProjectPath(".")),
      resolveProjectPath: (path) => context.resolveProjectPath(path),
      rootPath,
      storagePath,
    });
  }

  return {
    async onSessionEnd(context, state) {
      if (state != null) {
        const primaryRootPath = resolvePrimarySessionRoot(context.storagePath, state.rootPath);
        if (primaryRootPath !== undefined) {
          await rm(primaryRootPath, { force: true, recursive: true });
          return;
        }
        const fallback = resolveFallbackSessionRoot(state.rootPath);
        if (
          fallback !== undefined &&
          (await isSafeFallbackSessionRoot(fallback.storagePath, fallback.rootPath, {
            allowMissingLeaf: true,
          }))
        ) {
          await rm(fallback.rootPath, { force: true, recursive: true });
        }
        return;
      }
      const key = sessionKey(context);
      try {
        await rm(resolveSessionRootPath(context.storagePath, key), {
          force: true,
          recursive: true,
        });
      } catch (error) {
        if (!isReadOnlyStorageError(error)) throw error;
      }
      const fallbackStoragePath = fallbackStoragePaths.get(context.storagePath);
      if (
        fallbackStoragePath !== undefined &&
        (await isSafeFallbackStorageRoot(fallbackStoragePath))
      ) {
        const fallbackRootPath = resolveSessionRootPath(fallbackStoragePath, key);
        if (await isOwnedDirectory(fallbackRootPath, { allowMissing: true })) {
          await rm(fallbackRootPath, { force: true, recursive: true });
        }
      }
    },
    async prepare(context) {
      const templateKey = context.templateKey({ ...interpreters, version: 2 }).slice(0, 24);
      const templateRootPath = resolveTemplateRootPath(context.storagePath, templateKey);
      if (await pathExists(templateRootPath)) {
        await touchDirectory(templateRootPath);
        context.log("reusing cached template filesystem");
        return { templateKey };
      }

      const temporaryTemplateRootPath = `${templateRootPath}.${randomUUID()}.tmp`;
      let published = false;
      const templateSandbox = await createBashSandbox({
        ...interpreters,
        justBash: await installJustBashModule({
          appRoot: context.resolveProjectPath("."),
          autoInstall,
        }),
        resolveProjectPath: (path) => context.resolveProjectPath(path),
        rootPath: temporaryTemplateRootPath,
        storagePath: context.storagePath,
      });

      try {
        await context.populate(templateSandbox);
        await templateSandbox.captureState();
        await mkdir(dirname(templateRootPath), { recursive: true });
        try {
          await rename(temporaryTemplateRootPath, templateRootPath);
          published = true;
        } catch (error) {
          if (await pathExists(templateRootPath)) return { templateKey };
          throw error;
        }
      } finally {
        await templateSandbox.stop();
        if (!published) await rm(temporaryTemplateRootPath, { force: true, recursive: true });
      }
      return { templateKey };
    },
    async resume(context, _artifact, stateValue) {
      const { rootPath } = requireJustBashSessionState(stateValue);
      const primaryRootPath = resolvePrimarySessionRoot(context.storagePath, rootPath);
      if (primaryRootPath !== undefined) {
        if (!(await pathExists(primaryRootPath))) {
          throw new SandboxSessionGoneError(
            `just-bash session root "${primaryRootPath}" no longer exists.`,
          );
        }
        return await connect(context, primaryRootPath, context.storagePath);
      }
      const fallback = resolveFallbackSessionRoot(rootPath);
      if (
        fallback === undefined ||
        !(await isSafeFallbackSessionRoot(fallback.storagePath, fallback.rootPath))
      ) {
        throw new SandboxSessionGoneError(`just-bash session root "${rootPath}" no longer exists.`);
      }
      return await connect(context, fallback.rootPath, fallback.storagePath);
    },
    async start(context, _openOptions, artifactValue) {
      const artifact = requirePreparedJustBashArtifact(artifactValue);
      const { rootPath, storagePath } = await prepareSessionRoot(
        context,
        resolveTemplateRootPath(context.storagePath, artifact.templateKey),
      );
      return {
        connection: await connect(context, rootPath, storagePath),
        state: { rootPath, version: 2 },
      };
    },
    toolSessions: true,
  };
}

function sessionKey(context: SandboxSessionContext): string {
  return createSandboxProviderIdentity({ sessionId: context.session.id, version: 2 }).slice(0, 24);
}

function isReadOnlyStorageError(error: unknown): boolean {
  return isErrnoCode(error, "EROFS") || isErrnoCode(error, "EACCES") || isErrnoCode(error, "EPERM");
}

async function isOwnedDirectory(
  path: string,
  options: { readonly allowMissing?: boolean; readonly requirePrivate?: boolean } = {},
): Promise<boolean> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    return options.allowMissing === true && isErrnoCode(error, "ENOENT");
  }
  if (!info.isDirectory()) return false;
  if (typeof process.getuid === "function") {
    if (info.uid !== process.getuid()) return false;
    if (options.requirePrivate === true && (info.mode & 0o077) !== 0) return false;
  }
  return true;
}

async function ensurePrivateSubdirectory(path: string): Promise<boolean> {
  try {
    await mkdir(path, { mode: 0o700 });
    return true;
  } catch (error) {
    if (isErrnoCode(error, "EEXIST")) {
      return await isOwnedDirectory(path, { requirePrivate: true });
    }
    if (isErrnoCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  }
}

async function ensureFallbackSessionsDirectory(fallbackRoot: string): Promise<boolean> {
  if (!(await isOwnedDirectory(fallbackRoot, { requirePrivate: true }))) return false;
  const providerDir = join(fallbackRoot, JUST_BASH_CACHE_DIRECTORY_NAME);
  if (!(await ensurePrivateSubdirectory(providerDir))) return false;
  return await ensurePrivateSubdirectory(join(providerDir, "sessions"));
}

async function isSafeFallbackStorageRoot(fallbackRoot: string): Promise<boolean> {
  if (!(await isOwnedDirectory(fallbackRoot, { requirePrivate: true }))) return false;
  const providerDir = join(fallbackRoot, JUST_BASH_CACHE_DIRECTORY_NAME);
  if (!(await isOwnedDirectory(providerDir, { allowMissing: true, requirePrivate: true }))) {
    return false;
  }
  return await isOwnedDirectory(join(providerDir, "sessions"), {
    allowMissing: true,
    requirePrivate: true,
  });
}

async function isSafeFallbackSessionRoot(
  fallbackRoot: string,
  sessionRootPath: string,
  options: { readonly allowMissingLeaf?: boolean } = {},
): Promise<boolean> {
  if (!(await isSafeFallbackStorageRoot(fallbackRoot))) return false;
  return await isOwnedDirectory(sessionRootPath, { allowMissing: options.allowMissingLeaf });
}

function resolvePrimarySessionRoot(storagePath: string, rootPath: string): string | undefined {
  const resolvedRoot = resolve(rootPath);
  if (resolvedRoot !== rootPath) return undefined;
  const sessionsDir = resolve(storagePath, JUST_BASH_CACHE_DIRECTORY_NAME, "sessions");
  return resolvedRoot !== sessionsDir && dirname(resolvedRoot) === sessionsDir
    ? resolvedRoot
    : undefined;
}

function resolveFallbackSessionRoot(
  rootPath: string,
): { readonly rootPath: string; readonly storagePath: string } | undefined {
  const resolvedRoot = resolve(rootPath);
  if (resolvedRoot !== rootPath) return undefined;
  const sessionsDir = dirname(resolvedRoot);
  const providerDir = dirname(sessionsDir);
  const fallbackRoot = dirname(providerDir);
  const fallbackName = basename(fallbackRoot);
  if (
    resolvedRoot === sessionsDir ||
    basename(sessionsDir) !== "sessions" ||
    basename(providerDir) !== JUST_BASH_CACHE_DIRECTORY_NAME ||
    !fallbackName.startsWith(FALLBACK_STORAGE_PREFIX) ||
    fallbackName.length <= FALLBACK_STORAGE_PREFIX.length ||
    dirname(fallbackRoot) !== resolve(tmpdir())
  ) {
    return undefined;
  }
  return { rootPath: resolvedRoot, storagePath: fallbackRoot };
}

async function resolveWritableFallbackStoragePath(storagePath: string): Promise<string> {
  const cached = fallbackStoragePaths.get(storagePath);
  if (cached !== undefined) {
    if (await ensureFallbackSessionsDirectory(cached)) {
      return cached;
    }
    if (fallbackStoragePaths.get(storagePath) === cached) {
      fallbackStoragePaths.delete(storagePath);
    }
  }
  const pending = pendingFallbackStoragePaths.get(storagePath);
  if (pending !== undefined) return await pending;
  const creation = (async () => {
    const directory = await mkdtemp(join(resolve(tmpdir()), FALLBACK_STORAGE_PREFIX));
    if (process.platform !== "win32") {
      await chmod(directory, 0o700);
    }
    await mkdir(join(directory, JUST_BASH_CACHE_DIRECTORY_NAME), { mode: 0o700 });
    await mkdir(join(directory, JUST_BASH_CACHE_DIRECTORY_NAME, "sessions"), { mode: 0o700 });
    fallbackStoragePaths.set(storagePath, directory);
    return directory;
  })().finally(() => {
    pendingFallbackStoragePaths.delete(storagePath);
  });
  pendingFallbackStoragePaths.set(storagePath, creation);
  return await creation;
}

async function prepareSessionRoot(
  context: SandboxSessionContext,
  templateRootPath: string,
): Promise<{ readonly rootPath: string; readonly storagePath: string }> {
  const key = sessionKey(context);
  const primaryRootPath = resolveSessionRootPath(context.storagePath, key);
  try {
    await ensureSessionRoot(templateRootPath, primaryRootPath);
    return { rootPath: primaryRootPath, storagePath: context.storagePath };
  } catch (error) {
    if (!isReadOnlyStorageError(error)) throw error;
    const fallbackStoragePath = await resolveWritableFallbackStoragePath(context.storagePath);
    const fallbackRootPath = resolveSessionRootPath(fallbackStoragePath, key);
    if (!(await isOwnedDirectory(fallbackRootPath, { allowMissing: true }))) {
      throw new Error(`Refusing to use untrusted fallback session root "${fallbackRootPath}".`);
    }
    await ensureSessionRoot(templateRootPath, fallbackRootPath);
    return { rootPath: fallbackRootPath, storagePath: fallbackStoragePath };
  }
}

async function ensureSessionRoot(templateRootPath: string, sessionRootPath: string): Promise<void> {
  if (await pathExists(sessionRootPath)) return;
  if (!(await pathExists(templateRootPath))) {
    throw new SandboxTemplateNotProvisionedError({
      providerName: JUST_BASH_PROVIDER_NAME,
      reason:
        "The template directory does not exist: it was deleted, or the build ran on another machine.",
      templateKey: templateRootPath,
    });
  }
  await copyDirectoryAtomically(templateRootPath, sessionRootPath);
}

export async function pruneJustBashSandboxTemplates(input: {
  readonly appRoot: string;
  readonly now?: number;
  readonly recentWindowMs?: number;
  readonly retainCount?: number;
}): Promise<void> {
  const templatesDirectory = resolveLocalProviderTemplatesDirectory(
    resolveSandboxCacheDirectory(input.appRoot),
    JUST_BASH_CACHE_DIRECTORY_NAME,
  );
  const now = input.now ?? Date.now();
  const recentWindowMs = input.recentWindowMs ?? LOCAL_SANDBOX_TEMPLATE_RECENT_WINDOW_MS;
  const retainCount = input.retainCount ?? LOCAL_SANDBOX_TEMPLATE_RETAIN_COUNT;
  let entries: Dirent<string>[];
  try {
    entries = await readdir(templatesDirectory, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  const directories = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        const path = join(templatesDirectory, entry.name);
        return {
          isTemporary: entry.name.endsWith(".tmp"),
          mtimeMs: (await stat(path)).mtimeMs,
          path,
        };
      }),
  );
  const staleTemplates = selectStaleTemplateEntries(
    directories.filter((directory) => !directory.isTemporary),
    { now, recentWindowMs, retainCount },
  );
  const staleTemporaries = selectStaleTemplateEntries(
    directories.filter((directory) => directory.isTemporary),
    { now, recentWindowMs, retainCount: 0 },
  );
  await Promise.all(
    [...staleTemplates, ...staleTemporaries].map(
      async (entry) => await rm(entry.path, { force: true, recursive: true }),
    ),
  );
}

function requirePreparedJustBashArtifact(artifact: SandboxJson): JustBashPreparedArtifact {
  if (!isObject(artifact) || typeof artifact.templateKey !== "string") {
    throw invalidPreparedSandboxArtifactError("just-bash sandbox");
  }
  return { templateKey: artifact.templateKey };
}

function requireJustBashSessionState(state: SandboxJson): JustBashSessionState {
  if (!isObject(state) || state.version !== 2 || typeof state.rootPath !== "string") {
    throw invalidSandboxSessionStateError("just-bash sandbox");
  }
  return { rootPath: state.rootPath, version: 2 };
}

function resolveTemplateRootPath(storagePath: string, key: string): string {
  return resolveLocalProviderTemplateRootPath(storagePath, JUST_BASH_CACHE_DIRECTORY_NAME, key);
}

function resolveSessionRootPath(storagePath: string, key: string): string {
  return resolveLocalProviderSessionRootPath(storagePath, JUST_BASH_CACHE_DIRECTORY_NAME, key);
}
