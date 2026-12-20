import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import { parse as parseJsonc } from "#compiled/jsonc-parser/index.js";
import { detectPackageManager, type PackageManagerKind } from "#setup/package-manager.js";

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
  readonly envVars?: Readonly<Record<string, string>>;
  readonly cssVars?: unknown;
  readonly tailwind?: unknown;
  readonly css?: unknown;
  readonly fonts?: unknown;
}

const ENV_VAR_PATTERN = /\$\{([A-Z0-9_]+)\}/gu;
const MAX_REGISTRY_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_DEPENDENCY_DEPTH = 32;
const ENV_FILES = [".env.local", ".env", ".env.development.local", ".env.development"] as const;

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
    throw new Error(`Invalid registry URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Registry URLs must use HTTP or HTTPS: ${raw}`);
  }
  return url;
}

function resolveConfiguredSource(
  source: RegistrySource,
  itemName: string,
  env: Readonly<Record<string, string | undefined>>,
): ResolvedRequest {
  const templateUrl = typeof source === "string" ? source : source.url;
  const urlString = expandEnvTemplate(templateUrl, env).replaceAll("{name}", itemName);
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
    const namespace = specifier.slice(0, slashIndex);
    const name = specifier.slice(slashIndex + 1);
    const source = config?.registries?.[namespace];
    if (source === undefined) {
      throw new Error(`Registry "${namespace}" is not configured.`);
    }
    return resolveConfiguredSource(source, name, env);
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
    const source = config?.registries?.[registry];
    if (source === undefined) {
      throw new Error(`Registry "${registry}" is not configured.`);
    }
    return resolveConfiguredSource(source, "registry", env);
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

async function fetchJson(request: ResolvedRequest, label: string): Promise<unknown> {
  const response = await fetch(request.url, { headers: request.headers });
  if (response.status === 404) {
    throw new RegistryNotFoundError(`Registry item not found: ${label} (${request.url}).`);
  }
  if (!response.ok) {
    throw new Error(`Failed to fetch registry resource ${label} (HTTP ${response.status}).`);
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > MAX_REGISTRY_RESPONSE_BYTES) {
    throw new Error(`Registry response exceeded size limit for ${label}.`);
  }
  const errors: { error: number; offset: number; length: number }[] = [];
  const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || parsed === undefined) {
    throw new Error(`Registry returned invalid JSON for ${label}.`);
  }
  return parsed;
}

function stripRegistryTypePrefix(value: string | undefined): string {
  if (value === undefined) return "";
  return value.startsWith("registry:") ? value.slice("registry:".length) : value;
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
  options: { config?: RegistryConfig; useCache?: boolean } = {},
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
    types?: string[];
    limit?: number;
    offset?: number;
    config?: RegistryConfig;
    useCache?: boolean;
    continueOnError?: boolean;
  } = {},
): Promise<RegistrySearchResult> {
  const errors: Array<{ message: string; registry: string }> = [];
  const paginated: Array<{
    readonly items: RegistrySearchItem[];
    readonly pagination: RegistrySearchResult["pagination"];
  }> = [];
  let unpaginated: RegistrySearchItem[] = [];
  const single = registries.length === 1;
  const limit = options.limit;
  const offset = options.offset ?? 0;

  for (const registry of registries) {
    try {
      const baseRequest = resolveCatalogRequest(registry, options.config, process.env);
      const url = new URL(baseRequest.url);
      if (options.query !== undefined && options.query.length > 0) {
        url.searchParams.set("query", options.query);
      }
      if (options.types !== undefined && options.types.length > 0) {
        for (const type of options.types) {
          url.searchParams.append(
            "types",
            type.startsWith("registry:") ? type : `registry:${type}`,
          );
        }
      }
      if (limit !== undefined) {
        url.searchParams.set("limit", String(single ? limit : offset + limit));
      }
      if (single && options.offset !== undefined) {
        url.searchParams.set("offset", String(options.offset));
      }
      const payload = await fetchJson(
        { url: url.toString(), headers: baseRequest.headers },
        registry,
      );
      const items = asCatalogItems(payload, registry);
      const serverPagination = asCatalogPagination(payload);
      if (serverPagination !== undefined) {
        paginated.push({ items, pagination: serverPagination });
      } else {
        unpaginated = unpaginated.concat(items);
      }
    } catch (error) {
      if (!options.continueOnError) throw error;
      errors.push({
        message: error instanceof Error ? error.message : String(error),
        registry,
      });
    }
  }

  if (single && paginated.length === 1 && errors.length === 0) {
    return { items: paginated[0]!.items, pagination: paginated[0]!.pagination };
  }

  if (options.types !== undefined && options.types.length > 0) {
    const allowed = new Set(
      options.types.map((type) => stripRegistryTypePrefix(type).toLowerCase()),
    );
    unpaginated = unpaginated.filter(
      (item) =>
        item.type !== undefined && allowed.has(stripRegistryTypePrefix(item.type).toLowerCase()),
    );
  }

  if (options.query !== undefined && options.query.trim().length > 0) {
    const query = options.query;
    unpaginated = unpaginated
      .map((item) => ({ item, score: scoreSearchItem(item, query) }))
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score)
      .map((entry) => entry.item);
  }

  const combined = [...paginated.flatMap((entry) => entry.items), ...unpaginated];
  const paginatedTotal = paginated.reduce((sum, entry) => sum + entry.pagination.total, 0);
  const total = paginatedTotal + unpaginated.length;
  const effectiveLimit = limit ?? combined.length;
  const sliced = combined.slice(offset, offset + effectiveLimit);
  const serverHasMore = paginated.some(
    (entry) => entry.pagination.hasMore && limit !== undefined && entry.items.length >= limit,
  );
  const result: RegistrySearchResult = {
    items: sliced,
    pagination: {
      hasMore: offset + effectiveLimit < combined.length || serverHasMore,
      limit: effectiveLimit,
      offset,
      total,
    },
  };
  if (errors.length > 0) result.errors = errors;
  return result;
}

function asParsedRegistryItem(value: unknown, label: string): ParsedRegistryItem {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Invalid registry item payload for ${label}.`);
  }
  return value as ParsedRegistryItem;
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

function resolveTargetPath(cwd: string, rawTarget: string): string {
  const normalizedTarget = rawTarget.startsWith("~/") ? rawTarget.slice(2) : rawTarget;
  const absolute = resolve(cwd, normalizedTarget);
  const rel = relative(cwd, absolute);
  if (
    isAbsolute(rel) ||
    rel === ".." ||
    rel.startsWith(`..${join("a", "b").slice(1, 2)}`) ||
    rel.startsWith("../") ||
    rel.startsWith("..\\")
  ) {
    throw new Error(`Registry file target escapes the project root: ${rawTarget}`);
  }
  return absolute;
}

function parseEnvContent(content: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const rawValue = trimmed.slice(eq + 1).trim();
    if (key.length > 0) {
      parsed[key] = rawValue.replace(/^["']|["']$/gu, "");
    }
  }
  return parsed;
}

function mergeEnvContent(existing: string, incoming: Readonly<Record<string, string>>): string {
  const current = parseEnvContent(existing);
  const additions: string[] = [];
  for (const [key, value] of Object.entries(incoming)) {
    if (!(key in current)) {
      additions.push(`${key}=${value}`);
    }
  }
  if (additions.length === 0) return existing;
  const prefix = existing.trimEnd();
  if (prefix.length === 0) return `${additions.join("\n")}\n`;
  return `${prefix}\n\n${additions.join("\n")}\n`;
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

async function resolveDependencyTree(
  rootSpecifiers: readonly string[],
  config: RegistryConfig | undefined,
): Promise<ParsedRegistryItem[]> {
  const visited = new Set<string>();
  const collected: ParsedRegistryItem[] = [];

  async function visit(specifier: string, depth: number): Promise<void> {
    if (visited.has(specifier)) return;
    if (depth > MAX_DEPENDENCY_DEPTH) {
      throw new Error(`Registry dependency cycle or depth limit exceeded at ${specifier}.`);
    }
    visited.add(specifier);
    const request = resolveItemRequest(specifier, config, process.env);
    const raw = await fetchJson(request, specifier);
    const item = asParsedRegistryItem(raw, specifier);
    for (const dep of item.registryDependencies ?? []) {
      await visit(dep, depth + 1);
    }
    collected.push(item);
  }

  for (const specifier of rootSpecifiers) {
    await visit(specifier, 0);
  }
  return collected;
}

function packageManagerAddArgs(
  kind: PackageManagerKind,
  packages: readonly string[],
  dev: boolean,
  silent: boolean,
): readonly [string, readonly string[]] {
  const command = kind === "npm" ? "npm" : kind;
  if (kind === "npm") {
    return [
      command,
      ["install", ...(dev ? ["-D"] : []), ...(silent ? ["--silent"] : []), ...packages],
    ];
  }
  if (kind === "pnpm") {
    return [
      command,
      ["add", ...(dev ? ["-D"] : []), ...(silent ? ["--reporter=silent"] : []), ...packages],
    ];
  }
  if (kind === "bun") {
    return [command, ["add", ...(dev ? ["-d"] : []), ...(silent ? ["--silent"] : []), ...packages]];
  }
  return [command, ["add", ...(dev ? ["-D"] : []), ...(silent ? ["--silent"] : []), ...packages]];
}

function shadcnCliCommand(
  kind: PackageManagerKind,
  items: readonly string[],
  options: AddRegistryItemsOptions,
): readonly [string, readonly string[]] {
  const args = [
    "shadcn@latest",
    "add",
    "--yes",
    ...(options.overwrite ? ["--overwrite"] : []),
    ...(options.silent ? ["--silent"] : []),
    ...items,
  ];
  if (kind === "pnpm") return ["pnpm", ["dlx", ...args]];
  if (kind === "bun") return ["bunx", args];
  return ["npx", ["--yes", ...args]];
}

async function execCommand(command: string, args: readonly string[], cwd: string): Promise<void> {
  try {
    await execFileAsync(command, [...args], { cwd, env: process.env });
  } catch (error) {
    const execError = error as Error & { stdout?: string; stderr?: string };
    const details = [execError.stderr, execError.stdout]
      .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
      .join("\n")
      .trim();
    throw new Error(
      details.length > 0 ? `${command} ${args.join(" ")} failed:\n${details}` : execError.message,
      { cause: error },
    );
  }
}

export async function addRegistryItems(
  items: string[],
  options: AddRegistryItemsOptions = {},
): Promise<void> {
  if (items.length === 0) return;
  const cwd = resolve(options.cwd ?? process.cwd());
  const resolvedItems = await resolveDependencyTree(items, options.config);
  const packageManager = await detectPackageManager(cwd);

  if (resolvedItems.some(itemRequiresShadcnCli)) {
    const [command, args] = shadcnCliCommand(packageManager.kind, items, options);
    await execCommand(command, args, cwd);
    return;
  }

  const dependencies = new Set<string>();
  const devDependencies = new Set<string>();
  const envVars: Record<string, string> = {};

  for (const item of resolvedItems) {
    for (const dep of item.dependencies ?? []) {
      if (typeof dep === "string" && dep.length > 0) dependencies.add(dep);
    }
    for (const dep of item.devDependencies ?? []) {
      if (typeof dep === "string" && dep.length > 0) devDependencies.add(dep);
    }
    for (const [key, value] of Object.entries(item.envVars ?? {})) {
      if (typeof value === "string") envVars[key] = value;
    }
  }

  if (dependencies.size > 0) {
    const [command, args] = packageManagerAddArgs(
      packageManager.kind,
      [...dependencies],
      false,
      options.silent === true,
    );
    await execCommand(command, args, cwd);
  }
  if (devDependencies.size > 0) {
    const [command, args] = packageManagerAddArgs(
      packageManager.kind,
      [...devDependencies],
      true,
      options.silent === true,
    );
    await execCommand(command, args, cwd);
  }

  for (const item of resolvedItems) {
    for (const file of item.files ?? []) {
      const targetPath = resolveTargetPath(cwd, file.target!);
      await mkdir(dirname(targetPath), { recursive: true });
      if (existsSync(targetPath)) {
        if (isEnvFilename(targetPath)) {
          const existing = await readFile(targetPath, "utf8");
          const merged = mergeEnvContent(existing, parseEnvContent(file.content!));
          await writeFile(targetPath, merged, "utf8");
          continue;
        }
        if (options.overwrite !== true) continue;
      }
      await writeFile(targetPath, file.content!, "utf8");
    }
  }

  if (Object.keys(envVars).length > 0) {
    const envTarget = findExistingEnvFile(cwd) ?? join(cwd, ".env.local");
    const existing = existsSync(envTarget) ? await readFile(envTarget, "utf8") : "";
    await writeFile(envTarget, mergeEnvContent(existing, envVars), "utf8");
  }
}
