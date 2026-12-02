import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import type { AgentSkillDescription } from "#channel/agent-description.js";
import {
  comparePaths,
  isSkillEntryFileName,
  MAX_SKILL_FILE_BYTES,
  SKILL_ENTRY_FILE_NAME,
  type SkillFileEntry,
  type SkillFileSource,
  SkillReadError,
} from "#channel/skill-files.js";
import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
} from "#compiled/@modelcontextprotocol/server/index.js";
import { z } from "#compiled/zod/index.js";
import { parseFrontmatter } from "#internal/helpers/frontmatter.js";
import { createLogger } from "#internal/logging.js";
import {
  MCP_LIST_CACHE_HINT,
  type McpServerFeature,
} from "#internal/mcp/streamable-http-server.js";
import type { JsonObject } from "#shared/json.js";
import { mapWithConcurrency } from "#shared/map-with-concurrency.js";

export const MCP_SKILLS_EXTENSION = "io.modelcontextprotocol/skills";

export const MCP_SKILL_MAX_RESOURCES = 512;
export const MCP_SKILL_MAX_TOTAL_BYTES = 16 * 1024 * 1024;

const SKILL_URI_PREFIX = "skill://";
const DIRECTORY_MIME_TYPE = "inode/directory";
const READ_CONCURRENCY = 8;

const log = createLogger("mcp.skills");
const warned = new Set<string>();

function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  log.warn(message);
}

function unservedMessage(skillName: string, reason: string): string {
  return `mcpChannel does not serve the skill "${skillName}": ${reason}.`;
}

export interface McpSkillSource {
  readonly skills: readonly AgentSkillDescription[];
  readonly files: SkillFileSource;
}

interface McpSkillEntry {
  readonly uri: string;
  readonly frontmatter: JsonObject;
  readonly resources: readonly {
    readonly uri: string;
    readonly digest: string;
    readonly size: number;
  }[];
}

export function createMcpSkillsFeature(source: McpSkillSource): McpServerFeature {
  return {
    capabilities: {
      resources: { listChanged: false },
      extensions: { [MCP_SKILLS_EXTENSION]: { directoryRead: true } },
    },
    register(server) {
      registerSkillHandlers(server, source.files, createSkillCatalog(source));
    },
  };
}

interface SnapshotFile {
  readonly mimeType: string;
  readonly size: number;
}

interface SkillSnapshot {
  readonly name: string;
  readonly sourceName: string;
  readonly description: string;
  readonly entry: McpSkillEntry;
  readonly document: ServedFile;
  readonly files: ReadonlyMap<string, SnapshotFile>;
  readonly directories: ReadonlySet<string>;
}

interface SkillCatalog {
  served(): Promise<SkillSnapshot[]>;
  skill(name: string): Promise<SkillSnapshot | undefined>;
}

interface ResolvedSkillCatalog {
  readonly byServedName: ReadonlyMap<string, AgentSkillDescription>;
  readonly warnings: readonly string[];
  readonly warningsByLookup: ReadonlyMap<string, readonly string[]>;
}

interface CachedCatalog {
  readonly resolved: ResolvedSkillCatalog;
  readonly snapshots: Map<string, Promise<SkillSnapshot | undefined>>;
}

const catalogCache = new WeakMap<readonly AgentSkillDescription[], CachedCatalog>();

function resolveSkillCatalog(skills: readonly AgentSkillDescription[]): ResolvedSkillCatalog {
  const byServedName = new Map<string, AgentSkillDescription>();
  const warnings: string[] = [];
  const warningsByLookup = new Map<string, string[]>();
  const groups = new Map<string, AgentSkillDescription[]>();
  const recordLookupWarning = (key: string, message: string) => {
    const list = warningsByLookup.get(key) ?? [];
    list.push(message);
    warningsByLookup.set(key, list);
  };
  const reject = (sourceName: string, servedName: string | undefined, message: string) => {
    warnings.push(message);
    recordLookupWarning(sourceName, message);
    if (servedName !== undefined && servedName !== sourceName) {
      recordLookupWarning(servedName, message);
    }
  };

  for (const skill of skills) {
    const servedName = toServedSkillName(skill.name);
    if (servedName === undefined) {
      const reason = isSafeSegment(skill.name)
        ? "its name does not meet the Agent Skills format (1 to 64 lowercase letters, digits, and single hyphens)"
        : "its name is not a valid skill:// segment";
      reject(skill.name, undefined, unservedMessage(skill.name, reason));
      continue;
    }
    const group = groups.get(servedName) ?? [];
    group.push(skill);
    groups.set(servedName, group);
  }

  for (const [servedName, group] of groups) {
    if (group.length === 1) {
      byServedName.set(servedName, group[0]!);
      continue;
    }
    const exact = group.filter((skill) => skill.name === servedName);
    if (exact.length === 1) {
      const winner = exact[0]!;
      byServedName.set(servedName, winner);
      for (const skill of group) {
        if (skill === winner) continue;
        reject(
          skill.name,
          undefined,
          unservedMessage(
            skill.name,
            `its MCP name "${servedName}" conflicts with "${winner.name}"`,
          ),
        );
      }
      continue;
    }
    const sorted = [...group].sort((left, right) => comparePaths(left.name, right.name));
    for (const skill of sorted) {
      const others = sorted
        .filter((entry) => entry !== skill)
        .map((entry) => JSON.stringify(entry.name))
        .join(", ");
      reject(
        skill.name,
        servedName,
        unservedMessage(skill.name, `its MCP name "${servedName}" conflicts with ${others}`),
      );
    }
  }

  warnings.sort(comparePaths);
  return { byServedName, warnings, warningsByLookup };
}

function createSkillCatalog({ files, skills }: McpSkillSource): SkillCatalog {
  let cached = catalogCache.get(skills);
  if (cached === undefined) {
    cached = {
      resolved: resolveSkillCatalog(skills),
      snapshots: new Map(),
    };
    catalogCache.set(skills, cached);
  }
  const { resolved, snapshots } = cached;
  const snapshot = async (servedName: string) => {
    const skill = resolved.byServedName.get(servedName);
    if (skill === undefined) {
      for (const warning of resolved.warningsByLookup.get(servedName) ?? []) warnOnce(warning);
      return undefined;
    }
    let pending = snapshots.get(servedName);
    if (pending === undefined) {
      pending = snapshotSkill(files, skill, servedName);
      snapshots.set(servedName, pending);
      pending.catch(() => snapshots.delete(servedName));
    }
    return await pending;
  };
  return {
    async served() {
      for (const warning of resolved.warnings) warnOnce(warning);
      const names = [...resolved.byServedName.keys()].sort(comparePaths);
      const result: SkillSnapshot[] = [];
      for (const name of names) {
        const built = await snapshot(name);
        if (built !== undefined) result.push(built);
      }
      return result;
    },
    skill: snapshot,
  };
}

function registerSkillHandlers(
  server: McpServer,
  files: SkillFileSource,
  catalog: SkillCatalog,
): void {
  const low = server.server;

  low.setRequestHandler(
    "skills/list",
    { params: z.looseObject({ cursor: z.string().optional() }) },
    async (params) => {
      rejectCursor(params.cursor);
      const skills = (await catalog.served()).map((snapshot) => snapshot.entry);
      return { skills, ...MCP_LIST_CACHE_HINT };
    },
  );

  low.setRequestHandler(
    "skills/get",
    { params: z.looseObject({ uri: z.string() }) },
    async (params) => {
      const parsed = parseSkillUri(params.uri);
      const snapshot =
        parsed?.path === SKILL_ENTRY_FILE_NAME ? await catalog.skill(parsed.skill) : undefined;
      if (snapshot === undefined) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown skill: ${params.uri}`, {
          uri: params.uri,
        });
      }
      return { skill: snapshot.entry, ...MCP_LIST_CACHE_HINT };
    },
  );

  low.setRequestHandler(
    "resources/directory/read",
    { params: z.looseObject({ uri: z.string(), cursor: z.string().optional() }) },
    async (params) => {
      rejectCursor(params.cursor);
      const parsed = parseSkillUri(params.uri);
      const snapshot = parsed === undefined ? undefined : await catalog.skill(parsed.skill);
      const resources = snapshot === undefined ? undefined : listDirectory(snapshot, parsed?.path);
      if (resources === undefined) throw new ResourceNotFoundError(params.uri);
      return { resources, ...MCP_LIST_CACHE_HINT };
    },
  );

  low.setRequestHandler("resources/list", async (request) => {
    rejectCursor(request.params?.cursor);
    const resources = (await catalog.served()).map((snapshot) => ({
      uri: snapshot.entry.uri,
      name: snapshot.name,
      description: snapshot.description,
      mimeType: mimeTypeFor(SKILL_ENTRY_FILE_NAME),
      size: snapshot.document.bytes.byteLength,
    }));
    return { resources };
  });

  low.setRequestHandler("resources/templates/list", async (request) => {
    rejectCursor(request.params?.cursor);
    return { resourceTemplates: [] };
  });

  low.setRequestHandler("resources/read", async (request) => {
    const uri = request.params?.uri;
    if (typeof uri !== "string") {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "params.uri must be a string.");
    }
    const parsed = parseSkillUri(uri);
    const snapshot = parsed?.path === undefined ? undefined : await catalog.skill(parsed.skill);
    const file = parsed?.path === undefined ? undefined : snapshot?.files.get(parsed.path);
    if (snapshot === undefined || parsed?.path === undefined || file === undefined) {
      throw new ResourceNotFoundError(uri);
    }
    const served =
      parsed.path === SKILL_ENTRY_FILE_NAME
        ? snapshot.document
        : toServedFile(await readListedFile(files, snapshot.sourceName, parsed.path, uri));
    const contents =
      served.text === undefined
        ? { uri, mimeType: file.mimeType, blob: Buffer.from(served.bytes).toString("base64") }
        : { uri, mimeType: file.mimeType, text: served.text };
    return { contents: [contents] };
  });
}

async function readListedFile(
  files: SkillFileSource,
  skill: string,
  path: string,
  uri: string,
): Promise<Uint8Array> {
  try {
    return await files.readFile(skill, path);
  } catch (error) {
    if (error instanceof SkillReadError && error.code === "unknown-file") {
      throw new ResourceNotFoundError(uri);
    }
    throw error;
  }
}

interface ServedFile {
  readonly bytes: Uint8Array;
  readonly text?: string;
}

function toServedFile(bytes: Uint8Array): ServedFile {
  const text = decodeText(bytes);
  return text === undefined ? { bytes } : { bytes, text };
}

function decodeText(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function servedPaths(
  files: readonly SkillFileEntry[],
  directories: readonly string[],
): Map<string, string> | string {
  const unsafe = directories.find((path) => !path.split("/").every(isSafeSegment));
  if (unsafe !== undefined) return `its directory "${unsafe}" is not a valid skill:// path`;
  if (files.length > MCP_SKILL_MAX_RESOURCES) {
    return `it has more than ${MCP_SKILL_MAX_RESOURCES} files`;
  }
  const paths = new Map<string, string>();
  let total = 0;
  for (const { path, size } of files) {
    if (!path.split("/").every(isSafeSegment)) {
      return `its file "${path}" is not a valid skill:// path`;
    }
    if (size > MAX_SKILL_FILE_BYTES) {
      return `its file "${path}" is over ${MAX_SKILL_FILE_BYTES} bytes`;
    }
    total += size;
    const served = !path.includes("/") && isSkillEntryFileName(path) ? SKILL_ENTRY_FILE_NAME : path;
    if (paths.has(served)) return `it has more than one ${SKILL_ENTRY_FILE_NAME}`;
    paths.set(served, path);
  }
  if (!paths.has(SKILL_ENTRY_FILE_NAME)) return `it has no ${SKILL_ENTRY_FILE_NAME}`;
  if (total > MCP_SKILL_MAX_TOTAL_BYTES) {
    return `its files total more than ${MCP_SKILL_MAX_TOTAL_BYTES} bytes`;
  }
  return paths;
}

async function snapshotSkill(
  source: SkillFileSource,
  skill: AgentSkillDescription,
  servedName: string,
): Promise<SkillSnapshot | undefined> {
  const unserved = (reason: string) => {
    warnOnce(unservedMessage(skill.name, reason));
    return undefined;
  };
  const [listed, directories] = await Promise.all([
    source.listFiles(skill.name),
    source.listDirectories(skill.name),
  ]);
  const paths = servedPaths(listed, directories);
  if (typeof paths === "string") return unserved(paths);

  const entries = [...paths.entries()].sort(([left], [right]) => comparePaths(left, right));
  const read = await mapWithConcurrency(entries, READ_CONCURRENCY, async ([, authored]) => {
    try {
      return toServedFile(await source.readFile(skill.name, authored));
    } catch (error) {
      if (error instanceof SkillReadError) return error.message;
      throw error;
    }
  });
  const failed = read.find((file): file is string => typeof file === "string");
  if (failed !== undefined) return unserved(`a file did not read (${failed})`);
  const files = read as ServedFile[];

  const entryIndex = entries.findIndex(([path]) => path === SKILL_ENTRY_FILE_NAME);
  const document = entryDocument(servedName, skill.description, files[entryIndex]!);
  if (document === undefined) {
    return unserved(
      `its ${SKILL_ENTRY_FILE_NAME} is not UTF-8 text with frontmatter that meets the Agent Skills format`,
    );
  }
  files[entryIndex] = document;
  const total = files.reduce((sum, file) => sum + file.bytes.byteLength, 0);
  if (
    total > MCP_SKILL_MAX_TOTAL_BYTES ||
    files.some((file) => file.bytes.byteLength > MAX_SKILL_FILE_BYTES)
  ) {
    return unserved("its files as read are over the size limits");
  }

  const served = new Map<string, SnapshotFile>();
  const resources: McpSkillEntry["resources"][number][] = [];
  for (const [index, [path]] of entries.entries()) {
    const file = files[index]!;
    served.set(path, { mimeType: servedMimeType(path, file), size: file.bytes.byteLength });
    resources.push({
      uri: skillFileUri(servedName, path),
      digest: `sha256:${createHash("sha256").update(file.bytes).digest("hex")}`,
      size: file.bytes.byteLength,
    });
  }
  return {
    name: servedName,
    sourceName: skill.name,
    description: document.description,
    document,
    entry: {
      uri: skillFileUri(servedName, SKILL_ENTRY_FILE_NAME),
      frontmatter: document.frontmatter,
      resources,
    },
    files: served,
    directories: new Set(directories),
  };
}

interface EntryDocument extends ServedFile {
  readonly text: string;
  readonly description: string;
  readonly frontmatter: JsonObject;
}

function entryDocument(
  servedName: string,
  fallbackDescription: string,
  raw: ServedFile,
): EntryDocument | undefined {
  if (raw.text === undefined) return undefined;
  const parsed = parseFrontmatterJson(raw.text);
  if (parsed === undefined) return undefined;
  if (
    parsed.present &&
    parsed.data.name === servedName &&
    typeof parsed.data.description === "string"
  ) {
    return conforming({
      bytes: raw.bytes,
      description: parsed.data.description,
      frontmatter: parsed.data,
      text: raw.text,
    });
  }
  const description =
    typeof parsed.data.description === "string" ? parsed.data.description : fallbackDescription;
  const { name: _name, description: _description, ...rest } = parsed.data;
  const text = `---\n${renderFrontmatter({ name: servedName, description, ...rest })}---\n${parsed.content}`;
  const reparsed = parseFrontmatterJson(text);
  if (reparsed === undefined || reparsed.data.name !== servedName) return undefined;
  return conforming({
    bytes: new TextEncoder().encode(text),
    description,
    frontmatter: reparsed.data,
    text,
  });
}

const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

function isAgentSkillName(name: string): boolean {
  return Array.from(name).length <= 64 && SKILL_NAME_PATTERN.test(name);
}

function toServedSkillName(name: string): string | undefined {
  if (isAgentSkillName(name)) return name;
  if (!name.includes("__")) return undefined;
  const parts = name.split("__");
  if (!parts.every((part) => SKILL_NAME_PATTERN.test(part))) return undefined;
  const served = parts.join("-");
  return isAgentSkillName(served) ? served : undefined;
}

function conforming(entry: EntryDocument): EntryDocument | undefined {
  const { name, description } = entry.frontmatter;
  if (typeof name !== "string" || typeof description !== "string") return undefined;
  if (!isAgentSkillName(name)) return undefined;
  if (description.trim().length === 0 || Array.from(description).length > 1024) return undefined;
  return entry;
}

function renderFrontmatter(frontmatter: JsonObject): string {
  return Object.entries(frontmatter)
    .map(([key, value]) => {
      const renderedKey = /^[A-Za-z_][A-Za-z0-9_-]*$/u.test(key) ? key : JSON.stringify(key);
      return `${renderedKey}: ${JSON.stringify(value)}\n`;
    })
    .join("");
}

function parseFrontmatterJson(
  text: string,
): { readonly present: boolean; readonly data: JsonObject; readonly content: string } | undefined {
  let data: unknown;
  let file;
  try {
    file = parseFrontmatter(text);
    data = JSON.parse(JSON.stringify(file?.data ?? {}));
  } catch {
    return undefined;
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
  return { content: file?.content ?? text, data: data as JsonObject, present: file !== undefined };
}

function listDirectory(
  snapshot: SkillSnapshot,
  directory: string | undefined,
): { uri: string; name: string; mimeType: string }[] | undefined {
  if (directory !== undefined && !snapshot.directories.has(directory)) return undefined;
  const prefix = directory === undefined ? "" : `${directory}/`;
  const children: { uri: string; name: string; mimeType: string }[] = [];
  const add = (path: string, mimeType: string) => {
    const name = path.slice(prefix.length);
    if (!path.startsWith(prefix) || name.includes("/")) return;
    children.push({ uri: skillFileUri(snapshot.name, path), name, mimeType });
  };
  for (const [path, file] of snapshot.files) add(path, file.mimeType);
  for (const path of snapshot.directories) add(path, DIRECTORY_MIME_TYPE);
  return children.sort((left, right) => comparePaths(left.name, right.name));
}

export function parseSkillUri(
  uri: string,
): { readonly skill: string; readonly path?: string } | undefined {
  if (!uri.startsWith(SKILL_URI_PREFIX)) return undefined;
  const rest = uri.slice(SKILL_URI_PREFIX.length);
  if (/[?#\\\s]/u.test(rest)) return undefined;
  const segments: string[] = [];
  for (const raw of rest.split("/")) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
    if (!isSafeSegment(segment)) return undefined;
    segments.push(segment);
  }
  const [skill, ...path] = segments;
  if (skill === undefined) return undefined;
  return path.length === 0 ? { skill } : { skill, path: path.join("/") };
}

function isSafeSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !segment.includes("\0")
  );
}

function skillFileUri(skill: string, path: string): string {
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  return `${SKILL_URI_PREFIX}${encodeURIComponent(skill)}/${encodedPath}`;
}

function rejectCursor(cursor: unknown): void {
  if (cursor !== undefined) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown cursor.");
  }
}

const MIME_TYPES: ReadonlyMap<string, string> = new Map([
  ["css", "text/css"],
  ["csv", "text/csv"],
  ["gif", "image/gif"],
  ["htm", "text/html"],
  ["html", "text/html"],
  ["jpeg", "image/jpeg"],
  ["jpg", "image/jpeg"],
  ["js", "text/javascript"],
  ["json", "application/json"],
  ["md", "text/markdown"],
  ["mjs", "text/javascript"],
  ["pdf", "application/pdf"],
  ["png", "image/png"],
  ["py", "text/x-python"],
  ["sh", "text/x-shellscript"],
  ["svg", "image/svg+xml"],
  ["ts", "text/typescript"],
  ["txt", "text/plain"],
  ["webp", "image/webp"],
  ["xml", "application/xml"],
  ["yaml", "application/yaml"],
  ["yml", "application/yaml"],
]);

function servedMimeType(path: string, file: ServedFile): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  const known = dot <= 0 ? undefined : MIME_TYPES.get(name.slice(dot + 1).toLowerCase());
  return known ?? (file.text === undefined ? "application/octet-stream" : "text/plain");
}

function mimeTypeFor(path: string): string {
  return servedMimeType(path, { bytes: new Uint8Array() });
}
