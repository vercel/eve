import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

import { parse as parseJsonc } from "jsonc-parser";
import { readBoundedBytes } from "#attachments/limited-read.js";
import { findOnPath } from "#cli/dev/diagnostic-dump.js";
import { appendEnv, parseEnvValues } from "#setup/append-env.js";
import { detectPackageManager, type PackageManagerKind } from "#setup/package-manager.js";
import { formatWindowsCmdCommand } from "#setup/primitives/run-vercel.js";
import { isPathInsideOrEqual } from "#shared/path-inside.js";

const execFileAsync = promisify(execFile);

export type RegistrySource =
  | string
  | {
      url: string;
      params?: Record<string, string>;
      headers?: Record<string, string>;
    };

export interface RegistryConfig {
  registries?: Record<string, RegistrySource>;
}

export interface AddRegistryItemsOptions {
  cwd?: string;
  config?: RegistryConfig;
  overwrite?: boolean;
  silent?: boolean;
}

export interface RegistrySearchItem {
  registry: string;
  name: string;
  title?: string;
  addCommandArgument: string;
  type?: string;
  description?: string;
}

export interface RegistrySearchResult {
  items: RegistrySearchItem[];
  pagination: {
    total: number;
    offset: number;
    limit: number;
    hasMore: boolean;
  };
  errors?: Array<{ message: string; registry: string }>;
}

export class RegistryNotFoundError extends Error {
  readonly code = "NOT_FOUND";

  constructor(message: string) {
    super(message);
    this.name = "RegistryNotFoundError";
  }
}

interface ResolvedRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
}

interface ParsedRegistryItemFile {
  readonly path?: string;
  readonly type?: string;
  readonly target?: string;
  readonly content?: string;
}

interface ParsedRegistryItem {
  readonly name?: string;
  readonly type?: string;
  readonly dependencies?: readonly string[];
  readonly devDependencies?: readonly string[];
  readonly registryDependencies?: readonly string[];
  readonly files?: readonly ParsedRegistryItemFile[];
  readonly envVars?: unknown;
  readonly cssVars?: unknown;
  readonly tailwind?: unknown;
  readonly css?: unknown;
  readonly fonts?: unknown;
}

const ENV_VAR_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const ITEM_NAME_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/u;
const PACKAGE_SPECIFIER_PATTERN =
  /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:@(?:(?:>=|<=|>|<|\^|~|=)?\d[a-zA-Z0-9._+-]*|[a-zA-Z0-9._~^*+-]+))?$/u;
const CLI_SAFE_ITEM_PATTERN = /^[^\s"'`$;&|<>%!^()\\\0\r\n]+$/u;
const SHADCN_CLI_PACKAGE = "shadcn@4.24.1";
const BUILTIN_SHADCN_SOURCE = "https://ui.shadcn.com/r/styles/new-york-v4/{name}.json";
const MAX_REGISTRY_RESPONSE_BYTES = 16 * 1024 * 1024;
const REGISTRY_REQUEST_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;
const MAX_DEPENDENCY_DEPTH = 32;
const MAX_DEPENDENCY_ITEMS = 128;
const ENV_FILES = [".env.local", ".env", ".env.development.local", ".env.development"] as const;

const PACKAGE_MANAGER_ADD: Record<
  PackageManagerKind,
  { readonly verb: string; readonly devFlag: string; readonly silentFlag: string }
> = {
  bun: { verb: "add", devFlag: "-d", silentFlag: "--silent" },
  npm: { verb: "install", devFlag: "-D", silentFlag: "--silent" },
  pnpm: { verb: "add", devFlag: "-D", silentFlag: "--reporter=silent" },
  yarn: { verb: "add", devFlag: "-D", silentFlag: "--silent" },
};

function sanitizeUrlForError(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "<invalid-url>";
  }
}

function sanitizeArgForError(arg: string): string {
  return /^https?:\/\//u.test(arg) ? sanitizeUrlForError(arg) : arg;
}

function expandEnvTemplate(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const missing: string[] = [];
  const expanded = value.replace(ENV_VAR_PATTERN, (_match, name: string) => {
    const resolved = env[name];
    if (resolved === undefined || resolved.length === 0) {
      missing.push(name);
      return "";
    }
    return resolved;
  });
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s) for registry request: ${missing.join(", ")}.`,
    );
  }
  return expanded;
}

function parseHttpUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid registry URL: ${sanitizeUrlForError(raw)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Registry URLs must use HTTP or HTTPS: ${sanitizeUrlForError(raw)}`);
  }
  return url;
}

function assertValidItemName(itemName: string): void {
  if (itemName.length === 0 || itemName.startsWith("/") || itemName.endsWith("/")) {
    throw new Error(`Invalid registry item name: "${itemName}".`);
  }
  for (const segment of itemName.split("/")) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      !ITEM_NAME_SEGMENT_PATTERN.test(segment)
    ) {
      throw new Error(`Invalid registry item name: "${itemName}".`);
    }
  }
}

function assertValidPackageSpecifier(specifier: string): string {
  if (
    specifier.startsWith("-") ||
    specifier.length === 0 ||
    specifier.length > 256 ||
    !PACKAGE_SPECIFIER_PATTERN.test(specifier)
  ) {
    throw new Error(`Invalid registry package dependency specifier: "${specifier}".`);
  }
  return specifier;
}

function assertValidCliItemSpecifier(specifier: string): string {
  if (
    specifier.startsWith("-") ||
    specifier.length === 0 ||
    specifier.length > 2048 ||
    !CLI_SAFE_ITEM_PATTERN.test(specifier)
  ) {
    throw new Error(`Invalid registry item specifier for shadcn CLI: "${specifier}".`);
  }
  return specifier;
}

function validateEnvEntries(entries: unknown): Record<string, string> {
  if (entries === undefined) return {};
  if (typeof entries !== "object" || entries === null || Array.isArray(entries)) {
    throw new Error("Invalid registry envVars payload: expected an object.");
  }
  const validated: Record<string, string> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (!ENV_KEY_PATTERN.test(key)) {
      throw new Error(`Invalid registry environment variable name: "${key}".`);
    }
    if (typeof value !== "string" || /[\r\n\0]/u.test(value)) {
      throw new Error(`Invalid registry environment variable value for "${key}".`);
    }
    validated[key] = value;
  }
  return validated;
}

function resolveConfiguredSource(
  source: RegistrySource,
  itemName: string,
  env: Readonly<Record<string, string | undefined>>,
): ResolvedRequest {
  assertValidItemName(itemName);
  const templateUrl = typeof source === "string" ? source : source.url;
  const encodedName = itemName
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const urlString = expandEnvTemplate(templateUrl, env).replaceAll("{name}", () => encodedName);
  const url = parseHttpUrl(urlString);
  const headers: Record<string, string> = {};
  if (typeof source !== "string") {
    for (const [key, value] of Object.entries(source.params ?? {})) {
      url.searchParams.set(key, expandEnvTemplate(value, env));
    }
    for (const [key, value] of Object.entries(source.headers ?? {})) {
      headers[key] = expandEnvTemplate(value, env);
    }
  }
  return { url: url.toString(), headers };
}

function resolveNamespaceRequest(
  namespace: string,
  itemName: string,
  config: RegistryConfig | undefined,
  env: Readonly<Record<string, string | undefined>>,
): ResolvedRequest {
  const source =
    config?.registries?.[namespace] ??
    (namespace === "@shadcn" ? BUILTIN_SHADCN_SOURCE : undefined);
  if (source === undefined) {
    throw new Error(`Registry "${namespace}" is not configured.`);
  }
  return resolveConfiguredSource(source, itemName, env);
}

function resolveItemRequest(
  specifier: string,
  config: RegistryConfig | undefined,
  env: Readonly<Record<string, string | undefined>>,
): ResolvedRequest {
  if (/^https?:\/\//u.test(specifier)) {
    return { url: parseHttpUrl(specifier).toString(), headers: {} };
  }
  if (specifier.startsWith("@")) {
    const slashIndex = specifier.indexOf("/");
    if (slashIndex === -1) {
      throw new Error(
        `Registry item "${specifier}" must include an item name after the namespace.`,
      );
    }
    return resolveNamespaceRequest(
      specifier.slice(0, slashIndex),
      specifier.slice(slashIndex + 1),
      config,
      env,
    );
  }
  throw new Error(`Unsupported registry item specifier: ${specifier}`);
}

function resolveCatalogRequest(
  registry: string,
  config: RegistryConfig | undefined,
  env: Readonly<Record<string, string | undefined>>,
): ResolvedRequest {
  if (/^https?:\/\//u.test(registry)) {
    return { url: parseHttpUrl(registry).toString(), headers: {} };
  }
  if (registry.startsWith("@")) {
    return resolveNamespaceRequest(registry, "registry", config, env);
  }
  throw new Error(`Unsupported registry source: ${registry}`);
}

function buildAddCommandArgument(itemName: string, registry: string): string {
  if (!/^https?:\/\//u.test(registry)) {
    return `${registry}/${itemName}`;
  }
  const url = parseHttpUrl(registry);
  const pathIndex = url.pathname.lastIndexOf("registry");
  if (pathIndex !== -1) {
    url.pathname =
      url.pathname.slice(0, pathIndex) +
      itemName +
      url.pathname.slice(pathIndex + "registry".length);
  }
  for (const [key, value] of url.searchParams.entries()) {
    if (/\bregistry\b/u.test(value)) {
      url.searchParams.set(key, value.replace(/\bregistry\b/gu, itemName));
    }
  }
  return url.toString();
}

async function fetchWithSafeRedirects(request: ResolvedRequest, label: string): Promise<Response> {
  let currentUrl = parseHttpUrl(request.url);
  let headers: Record<string, string> = { ...request.headers };
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetch(currentUrl.toString(), {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(REGISTRY_REQUEST_TIMEOUT_MS),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (location === null || location.length === 0) return response;
      await response.body?.cancel().catch(() => undefined);
      if (hop === MAX_REDIRECTS) {
        throw new Error(`Too many redirects while fetching registry resource ${label}.`);
      }
      let resolvedLocation: string;
      try {
        resolvedLocation = new URL(location, currentUrl).toString();
      } catch {
        throw new Error(`Invalid redirect location while fetching registry resource ${label}.`);
      }
      const nextUrl = parseHttpUrl(resolvedLocation);
      if (nextUrl.origin !== currentUrl.origin) {
        headers = {};
      }
      currentUrl = nextUrl;
      continue;
    }
    return response;
  }
  throw new Error(`Too many redirects while fetching registry resource ${label}.`);
}

async function fetchJson(request: ResolvedRequest, label: string): Promise<unknown> {
  const safeLabel = sanitizeArgForError(label);
  const response = await fetchWithSafeRedirects(request, safeLabel);
  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    throw new RegistryNotFoundError(
      `Registry item not found: ${safeLabel} (${sanitizeUrlForError(request.url)}).`,
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Failed to fetch registry resource ${safeLabel} (HTTP ${response.status}).`);
  }
  const bytes = await readBoundedBytes(
    response,
    MAX_REGISTRY_RESPONSE_BYTES,
    () => new Error(`Registry response exceeded size limit for ${safeLabel}.`),
  );
  const text = bytes.toString("utf8");
  const errors: { error: number; offset: number; length: number }[] = [];
  const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || parsed === undefined) {
    throw new Error(`Registry returned invalid JSON for ${safeLabel}.`);
  }
  return parsed;
}

function scoreSearchItem(item: RegistrySearchItem, query: string): number {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return 1;
  const name = item.name.toLowerCase();
  const title = (item.title ?? "").toLowerCase();
  const description = (item.description ?? "").toLowerCase();
  if (name === needle) return 1000;
  if (name.startsWith(needle)) return 800;
  if (name.includes(needle)) return 600;
  if (title.includes(needle)) return 400;
  if (description.includes(needle)) return 200;
  const tokens = needle.split(/\s+/u).filter((token) => token.length > 0);
  if (tokens.length > 1) {
    const haystack = `${name} ${title} ${description}`;
    if (tokens.every((token) => haystack.includes(token))) return 150;
  }
  let cursor = 0;
  for (const char of needle) {
    cursor = name.indexOf(char, cursor);
    if (cursor === -1) return 0;
    cursor += 1;
  }
  return 50;
}

function asCatalogItems(value: unknown, registry: string): RegistrySearchItem[] {
  if (typeof value !== "object" || value === null) return [];
  const items = (value as { items?: unknown }).items;
  if (!Array.isArray(items)) return [];
  const result: RegistrySearchItem[] = [];
  for (const entry of items) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.name !== "string" || record.name.length === 0) continue;
    const item: RegistrySearchItem = {
      addCommandArgument: buildAddCommandArgument(record.name, registry),
      name: record.name,
      registry,
    };
    if (typeof record.title === "string") item.title = record.title;
    if (typeof record.type === "string") item.type = record.type;
    if (typeof record.description === "string") item.description = record.description;
    result.push(item);
  }
  return result;
}

function asCatalogPagination(value: unknown): RegistrySearchResult["pagination"] | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const pagination = (value as { pagination?: unknown }).pagination;
  if (typeof pagination !== "object" || pagination === null) return undefined;
  const record = pagination as Record<string, unknown>;
  if (
    typeof record.total !== "number" ||
    typeof record.offset !== "number" ||
    typeof record.limit !== "number" ||
    typeof record.hasMore !== "boolean"
  ) {
    return undefined;
  }
  return {
    hasMore: record.hasMore,
    limit: record.limit,
    offset: record.offset,
    total: record.total,
  };
}

export async function getRegistryItems(
  items: string[],
  options: { config?: RegistryConfig } = {},
): Promise<unknown[]> {
  return await Promise.all(
    items.map(async (item) => {
      const request = resolveItemRequest(item, options.config, process.env);
      return await fetchJson(request, item);
    }),
  );
}

export async function searchRegistries(
  registries: string[],
  options: {
    query?: string;
    limit?: number;
    config?: RegistryConfig;
  } = {},
): Promise<RegistrySearchResult> {
  const limit = options.limit;
  const collected: RegistrySearchItem[] = [];

  for (const registry of registries) {
    const baseRequest = resolveCatalogRequest(registry, options.config, process.env);
    const url = new URL(baseRequest.url);
    if (options.query !== undefined && options.query.length > 0) {
      url.searchParams.set("query", options.query);
    }
    if (limit !== undefined) {
      url.searchParams.set("limit", String(limit));
    }
    const payload = await fetchJson(
      { url: url.toString(), headers: baseRequest.headers },
      registry,
    );
    const items = asCatalogItems(payload, registry);
    const serverPagination = asCatalogPagination(payload);
    if (registries.length === 1 && serverPagination !== undefined) {
      return { items, pagination: serverPagination };
    }
    collected.push(...items);
  }

  const matched =
    options.query !== undefined && options.query.trim().length > 0
      ? collected
          .map((item) => ({ item, score: scoreSearchItem(item, options.query!) }))
          .filter((entry) => entry.score > 0)
          .sort((left, right) => right.score - left.score)
          .map((entry) => entry.item)
      : collected;

  const effectiveLimit = limit ?? matched.length;
  const sliced = matched.slice(0, effectiveLimit);
  return {
    items: sliced,
    pagination: {
      hasMore: effectiveLimit < matched.length,
      limit: effectiveLimit,
      offset: 0,
      total: matched.length,
    },
  };
}

function assertStringArrayField(value: unknown, field: string, label: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new Error(`Invalid registry item "${field}" for ${label}: expected an array of strings.`);
  }
}

function asParsedRegistryItem(value: unknown, label: string): ParsedRegistryItem {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Invalid registry item payload for ${label}.`);
  }
  const record = value as Record<string, unknown>;
  assertStringArrayField(record.dependencies, "dependencies", label);
  assertStringArrayField(record.devDependencies, "devDependencies", label);
  assertStringArrayField(record.registryDependencies, "registryDependencies", label);
  if (
    record.files !== undefined &&
    (!Array.isArray(record.files) ||
      !record.files.every(
        (entry) => typeof entry === "object" && entry !== null && !Array.isArray(entry),
      ))
  ) {
    throw new Error(`Invalid registry item "files" for ${label}: expected an array of objects.`);
  }
  return record as ParsedRegistryItem;
}

function itemRequiresShadcnCli(item: ParsedRegistryItem): boolean {
  if (
    item.cssVars !== undefined ||
    item.tailwind !== undefined ||
    item.css !== undefined ||
    item.fonts !== undefined
  ) {
    return true;
  }
  for (const file of item.files ?? []) {
    if (typeof file.target !== "string" || file.target.length === 0) return true;
    if (typeof file.content !== "string") return true;
    if (file.type !== undefined && file.type !== "registry:file" && file.type !== "registry:page") {
      return true;
    }
  }
  return false;
}

async function safeLstat(target: string) {
  try {
    return await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return undefined;
    throw error;
  }
}

async function resolveSafeTargetPath(cwd: string, rawTarget: string): Promise<string> {
  const normalizedTarget = rawTarget.startsWith("~/") ? rawTarget.slice(2) : rawTarget;
  if (normalizedTarget.length === 0 || isAbsolute(normalizedTarget)) {
    throw new Error(`Registry file target escapes the project root: ${rawTarget}`);
  }
  const absolute = resolve(cwd, normalizedTarget);
  if (absolute === resolve(cwd) || !isPathInsideOrEqual(absolute, cwd)) {
    throw new Error(`Registry file target escapes the project root: ${rawTarget}`);
  }
  const cwdStats = await safeLstat(cwd);
  if (cwdStats !== undefined) {
    const canonicalCwd = await realpath(cwd);
    const segments = relative(cwd, absolute).split(sep).filter(Boolean);
    let current = cwd;
    for (const segment of segments) {
      current = join(current, segment);
      const stats = await safeLstat(current);
      if (stats === undefined) break;
      if (stats.isSymbolicLink()) {
        let canonicalLink: string;
        try {
          canonicalLink = await realpath(current);
        } catch {
          throw new Error(
            `Registry file target escapes the project root via symlink: ${rawTarget}`,
          );
        }
        if (!isPathInsideOrEqual(canonicalLink, canonicalCwd)) {
          throw new Error(
            `Registry file target escapes the project root via symlink: ${rawTarget}`,
          );
        }
      }
    }
  }
  return absolute;
}

function isEnvFilename(targetPath: string): boolean {
  return /^\.env(\.|$)/u.test(basename(targetPath));
}

function findExistingEnvFile(cwd: string): string | undefined {
  for (const candidate of ENV_FILES) {
    const full = join(cwd, candidate);
    if (existsSync(full)) return full;
  }
  return undefined;
}

function isDirectRegistrySpecifier(specifier: string): boolean {
  return /^https?:\/\//u.test(specifier) || specifier.startsWith("@");
}

async function resolveDependencyTree(
  rootSpecifiers: readonly string[],
  config: RegistryConfig | undefined,
): Promise<{
  readonly items: ParsedRegistryItem[];
  readonly requiresShadcnCli: boolean;
  readonly specifiers: readonly string[];
}> {
  const visited = new Set<string>();
  const referencedSpecifiers = new Set<string>();
  const collected: ParsedRegistryItem[] = [];
  let requiresShadcnCli = false;

  async function visit(specifier: string, depth: number): Promise<void> {
    if (visited.has(specifier)) return;
    if (depth > MAX_DEPENDENCY_DEPTH) {
      throw new Error(`Registry dependency cycle or depth limit exceeded at ${specifier}.`);
    }
    if (visited.size >= MAX_DEPENDENCY_ITEMS) {
      throw new Error(
        `Registry dependency graph exceeded maximum of ${MAX_DEPENDENCY_ITEMS} items.`,
      );
    }
    visited.add(specifier);
    referencedSpecifiers.add(specifier);
    const request = resolveItemRequest(specifier, config, process.env);
    const raw = await fetchJson(request, specifier);
    const item = asParsedRegistryItem(raw, specifier);
    if (itemRequiresShadcnCli(item)) {
      requiresShadcnCli = true;
      for (const dep of item.registryDependencies ?? []) {
        if (dep.startsWith("@")) referencedSpecifiers.add(dep);
      }
      collected.push(item);
      return;
    }
    for (const dep of item.registryDependencies ?? []) {
      if (!isDirectRegistrySpecifier(dep)) {
        requiresShadcnCli = true;
        continue;
      }
      await visit(dep, depth + 1);
    }
    collected.push(item);
  }

  for (const specifier of rootSpecifiers) {
    await visit(specifier, 0);
  }
  return { items: collected, requiresShadcnCli, specifiers: [...referencedSpecifiers] };
}

async function readComponentsJsonRegistries(cwd: string): Promise<ReadonlySet<string>> {
  const componentsPath = join(cwd, "components.json");
  if (!existsSync(componentsPath)) return new Set();
  try {
    const parsed = parseJsonc(await readFile(componentsPath, "utf8")) as {
      readonly registries?: Record<string, unknown>;
    };
    return new Set(Object.keys(parsed?.registries ?? {}));
  } catch {
    return new Set();
  }
}

function packageManagerAddArgs(
  kind: PackageManagerKind,
  packages: readonly string[],
  dev: boolean,
  silent: boolean,
): readonly [string, readonly string[]] {
  const { verb, devFlag, silentFlag } = PACKAGE_MANAGER_ADD[kind];
  return [
    kind,
    [
      verb,
      ...(dev ? [devFlag] : []),
      ...(silent ? [silentFlag] : []),
      ...packages.map(assertValidPackageSpecifier),
    ],
  ];
}

function shadcnCliCommand(
  kind: PackageManagerKind,
  items: readonly string[],
  options: AddRegistryItemsOptions,
): readonly [string, readonly string[]] {
  const validated = items.map(assertValidCliItemSpecifier);
  const args = [
    SHADCN_CLI_PACKAGE,
    "add",
    "--yes",
    ...(options.overwrite ? ["--overwrite"] : []),
    ...(options.silent ? ["--silent"] : []),
    ...validated,
  ];
  if (kind === "pnpm") return ["pnpm", ["dlx", ...args]];
  if (kind === "bun") return ["bunx", args];
  return ["npx", ["--yes", ...args]];
}

async function execCommand(command: string, args: readonly string[], cwd: string): Promise<void> {
  try {
    if (process.platform === "win32") {
      const resolved = await findOnPath(command, { platform: "win32" });
      if (resolved !== undefined && /\.(?:exe|com)$/iu.test(resolved)) {
        await execFileAsync(resolved, [...args], { cwd, env: process.env });
        return;
      }
      const comSpec = process.env.ComSpec?.trim() || "cmd.exe";
      await execFileAsync(
        comSpec,
        ["/d", "/s", "/c", formatWindowsCmdCommand(resolved ?? command, args, "Registry CLI")],
        {
          cwd,
          env: process.env,
          windowsVerbatimArguments: true,
        },
      );
      return;
    }
    await execFileAsync(command, [...args], { cwd, env: process.env });
  } catch (error) {
    const execError = error as Error & { stdout?: string; stderr?: string };
    const safeCommand = `${command} ${args.map(sanitizeArgForError).join(" ")}`;
    const details = [execError.stderr, execError.stdout]
      .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
      .join("\n")
      .trim();
    throw new Error(
      details.length > 0 ? `${safeCommand} failed:\n${details}` : `${safeCommand} failed.`,
      { cause: error },
    );
  }
}

export interface PlannedRegistryFile {
  readonly content: string;
  readonly parsedEnv?: Record<string, string>;
  readonly targetPath: string;
}

export interface RegistryInstallPlan {
  readonly cwd: string;
  readonly dependencies: readonly string[];
  readonly devDependencies: readonly string[];
  readonly envTargetPath?: string | undefined;
  readonly envVars: Readonly<Record<string, string>>;
  readonly items: readonly string[];
  readonly options: AddRegistryItemsOptions;
  readonly packageManagerKind: PackageManagerKind;
  readonly plannedFiles: readonly PlannedRegistryFile[];
  readonly requiresShadcnCli: boolean;
  readonly specifiers: readonly string[];
  readonly touchedPaths: readonly string[];
}

async function assertNoTargetPathConflicts(
  cwd: string,
  targetPaths: readonly string[],
): Promise<void> {
  const normalized = [
    ...new Set(targetPaths.map((target) => relative(cwd, target).replaceAll("\\", "/"))),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const lowerTargets = new Map<string, string>();
  for (const rel of normalized) {
    const lower = rel.toLowerCase();
    const existing = lowerTargets.get(lower);
    if (existing !== undefined && existing !== rel) {
      throw new Error(`Registry install has conflicting file targets: "${existing}" and "${rel}".`);
    }
    lowerTargets.set(lower, rel);
  }

  for (const rel of normalized) {
    const segments = rel.split("/").filter(Boolean);
    for (let depth = 1; depth < segments.length; depth += 1) {
      const ancestor = segments.slice(0, depth).join("/").toLowerCase();
      const matchingTarget = lowerTargets.get(ancestor);
      if (matchingTarget !== undefined) {
        throw new Error(
          `Registry install has conflicting file targets: "${matchingTarget}" and "${rel}".`,
        );
      }
    }
  }

  for (const rel of normalized) {
    const segments = rel.split("/").filter(Boolean);
    let current = cwd;
    for (let index = 0; index < segments.length; index += 1) {
      current = join(current, segments[index]!);
      const stats = await safeLstat(current);
      if (stats === undefined) break;
      let isDir: boolean;
      if (stats.isSymbolicLink()) {
        const resolvedStats = await stat(current).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
          throw error;
        });
        isDir = resolvedStats?.isDirectory() === true;
      } else {
        isDir = stats.isDirectory();
      }
      const isLast = index === segments.length - 1;
      if (isLast && isDir) {
        throw new Error(`Registry file target collides with an existing directory: ${rel}`);
      }
      if (!isLast && !isDir) {
        throw new Error(`Registry file target parent collides with an existing file: ${rel}`);
      }
    }
  }
}

export async function planRegistryInstall(
  items: string[],
  options: AddRegistryItemsOptions = {},
): Promise<RegistryInstallPlan> {
  const cwd = resolve(options.cwd ?? process.cwd());
  if (items.length === 0) {
    return {
      cwd,
      dependencies: [],
      devDependencies: [],
      envVars: {},
      items: [],
      options,
      packageManagerKind: "pnpm",
      plannedFiles: [],
      requiresShadcnCli: false,
      specifiers: [],
      touchedPaths: [],
    };
  }
  const {
    items: resolvedItems,
    requiresShadcnCli,
    specifiers,
  } = await resolveDependencyTree(items, options.config);
  const packageManager = await detectPackageManager(cwd);

  if (requiresShadcnCli) {
    const persistedNamespaces = await readComponentsJsonRegistries(cwd);
    const missingNamespaces = new Set<string>();
    for (const specifier of specifiers) {
      if (!specifier.startsWith("@")) continue;
      const slashIndex = specifier.indexOf("/");
      if (slashIndex === -1) continue;
      const namespace = specifier.slice(0, slashIndex);
      if (namespace !== "@shadcn" && !persistedNamespaces.has(namespace)) {
        missingNamespaces.add(namespace);
      }
    }
    if (missingNamespaces.size > 0) {
      throw new Error(
        `Registry item requires the shadcn CLI, but namespace(s) ${[...missingNamespaces].join(", ")} are not configured in components.json.`,
      );
    }
    const touchedPaths: string[] = [];
    for (const item of resolvedItems) {
      for (const file of item.files ?? []) {
        if (typeof file.target === "string" && file.target.length > 0) {
          touchedPaths.push(await resolveSafeTargetPath(cwd, file.target));
        }
      }
    }
    const uniqueTouchedPaths = [...new Set(touchedPaths)];
    await assertNoTargetPathConflicts(cwd, uniqueTouchedPaths);
    return {
      cwd,
      dependencies: [],
      devDependencies: [],
      envVars: {},
      items: [...items],
      options,
      packageManagerKind: packageManager.kind,
      plannedFiles: [],
      requiresShadcnCli: true,
      specifiers,
      touchedPaths: uniqueTouchedPaths,
    };
  }

  const dependencies = new Set<string>();
  const devDependencies = new Set<string>();
  const envVars: Record<string, string> = {};
  const plannedFiles: PlannedRegistryFile[] = [];

  for (const item of resolvedItems) {
    for (const dep of item.dependencies ?? []) {
      if (typeof dep === "string" && dep.length > 0) {
        dependencies.add(assertValidPackageSpecifier(dep));
      }
    }
    for (const dep of item.devDependencies ?? []) {
      if (typeof dep === "string" && dep.length > 0) {
        devDependencies.add(assertValidPackageSpecifier(dep));
      }
    }
    for (const [key, value] of Object.entries(validateEnvEntries(item.envVars))) {
      envVars[key] = value;
    }
    for (const file of item.files ?? []) {
      const targetPath = await resolveSafeTargetPath(cwd, file.target!);
      const parsedEnv = isEnvFilename(targetPath)
        ? validateEnvEntries(parseEnvValues(file.content!))
        : undefined;
      plannedFiles.push({ content: file.content!, parsedEnv, targetPath });
    }
  }

  const envTargetPath =
    Object.keys(envVars).length > 0
      ? await resolveSafeTargetPath(
          cwd,
          relative(cwd, findExistingEnvFile(cwd) ?? join(cwd, ".env.local")),
        )
      : undefined;

  const touchedPaths = [...new Set(plannedFiles.map((file) => file.targetPath))];
  if (envTargetPath !== undefined && !touchedPaths.includes(envTargetPath)) {
    touchedPaths.push(envTargetPath);
  }
  await assertNoTargetPathConflicts(cwd, touchedPaths);

  return {
    cwd,
    dependencies: [...dependencies],
    devDependencies: [...devDependencies],
    envTargetPath,
    envVars,
    items: [...items],
    options,
    packageManagerKind: packageManager.kind,
    plannedFiles,
    requiresShadcnCli: false,
    specifiers,
    touchedPaths,
  };
}

export async function executeRegistryInstallPlan(plan: RegistryInstallPlan): Promise<void> {
  if (plan.items.length === 0) return;
  if (plan.requiresShadcnCli) {
    const [command, args] = shadcnCliCommand(plan.packageManagerKind, plan.items, plan.options);
    await execCommand(command, args, plan.cwd);
    return;
  }

  for (const [pkgs, isDev] of [
    [plan.dependencies, false],
    [plan.devDependencies, true],
  ] as const) {
    if (pkgs.length === 0) continue;
    const [command, args] = packageManagerAddArgs(
      plan.packageManagerKind,
      pkgs,
      isDev,
      plan.options.silent === true,
    );
    await execCommand(command, args, plan.cwd);
  }

  for (const { content, parsedEnv, targetPath } of plan.plannedFiles) {
    const safeTargetPath = await resolveSafeTargetPath(plan.cwd, relative(plan.cwd, targetPath));
    await mkdir(dirname(safeTargetPath), { recursive: true });
    if (existsSync(safeTargetPath)) {
      if (parsedEnv !== undefined) {
        await appendEnv(safeTargetPath, parsedEnv);
        continue;
      }
      if (plan.options.overwrite !== true) continue;
    }
    if (parsedEnv !== undefined) {
      await writeFile(safeTargetPath, content, { encoding: "utf8", mode: 0o600 });
      await chmod(safeTargetPath, 0o600).catch(() => undefined);
    } else {
      await writeFile(safeTargetPath, content, "utf8");
    }
  }

  if (plan.envTargetPath !== undefined) {
    const safeEnvTargetPath = await resolveSafeTargetPath(
      plan.cwd,
      relative(plan.cwd, plan.envTargetPath),
    );
    await appendEnv(safeEnvTargetPath, plan.envVars);
  }
}

export async function addRegistryItems(
  items: string[],
  options: AddRegistryItemsOptions = {},
): Promise<void> {
  if (items.length === 0) return;
  const plan = await planRegistryInstall(items, options);
  await executeRegistryInstallPlan(plan);
}
