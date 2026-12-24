import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import {
  DIRECTORY_MIME_TYPE,
  SKILL_LIMITS,
  SkillsExtension,
  skillEntry,
  type Skill,
  type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";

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
import { createLogger } from "#context/logging.js";
import { parseFrontmatter } from "#internal/helpers/frontmatter.js";
import {
  MCP_LIST_CACHE_HINT,
  type McpServerFeature,
} from "#channels/mcp/streamable-http-server.js";
import type { JsonObject } from "#shared/json.js";
import { mapConcurrent } from "#shared/map-concurrent.js";

const SKILL_URI_PREFIX = "skill://";
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const READ_CONCURRENCY = 8;

const log = createLogger("mcp.skills");
const warned = new Set<string>();

function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  log.warn(message);
}

export interface McpSkillSource {
  readonly skills: readonly AgentSkillDescription[];
  readonly files: SkillFileSource;
}

export function createMcpSkillsFeature(source: McpSkillSource): McpServerFeature {
  const catalog = createSkillCatalog(source);
  const extension = new SkillsExtension({
    cacheHint: MCP_LIST_CACHE_HINT,
    onWarning(warning) {
      warnOnce(`mcpChannel skills warning (${warning.path}): ${warning.message}`);
    },
    source: createSkillSource(source.files, catalog),
  });
  return {
    capabilities: { resources: { listChanged: false } },
    extensions: [extension],
  };
}

interface SkillSnapshot {
  readonly sourceName: string;
  readonly entry: Skill;
  readonly document: ServedFile;
  readonly files: ReadonlyMap<string, string>;
  readonly directories: ReadonlySet<string>;
}

interface SkillCatalog {
  served(): Promise<SkillSnapshot[]>;
  skill(name: string): Promise<SkillSnapshot | undefined>;
}

const snapshotCache = new WeakMap<
  readonly AgentSkillDescription[],
  Map<string, Promise<SkillSnapshot | undefined>>
>();

function servedSkillName(sourceName: string): string {
  return SKILL_NAME_PATTERN.test(sourceName) ? sourceName : sourceName.replaceAll("__", "-");
}

function indexServedSkills(
  skills: readonly AgentSkillDescription[],
): ReadonlyMap<string, AgentSkillDescription> {
  const exact = new Set(skills.map((skill) => skill.name));
  const byServed = new Map<string, AgentSkillDescription>();
  for (const skill of skills) {
    const served = servedSkillName(skill.name);
    if (served !== skill.name && exact.has(served)) {
      warnOnce(
        `mcpChannel does not serve the skill "${skill.name}": its served name "${served}" conflicts with another skill.`,
      );
      continue;
    }
    const existing = byServed.get(served);
    if (existing !== undefined) {
      warnOnce(
        `mcpChannel does not serve the skill "${skill.name}": its served name "${served}" conflicts with "${existing.name}".`,
      );
      continue;
    }
    byServed.set(served, skill);
  }
  return byServed;
}

function createSkillCatalog({ files, skills }: McpSkillSource): SkillCatalog {
  const snapshots =
    snapshotCache.get(skills) ?? new Map<string, Promise<SkillSnapshot | undefined>>();
  snapshotCache.set(skills, snapshots);
  const byServed = indexServedSkills(skills);
  const snapshot = async (servedName: string) => {
    const skill = byServed.get(servedName);
    if (skill === undefined) return undefined;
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
      const names = [...byServed.keys()].sort(comparePaths);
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

function createSkillSource(files: SkillFileSource, catalog: SkillCatalog): SkillSource {
  return {
    async list({ cursor }) {
      rejectCursor(cursor);
      return { skills: (await catalog.served()).map((snapshot) => snapshot.entry) };
    },
    async get(uri) {
      const parsed = parseSkillUri(uri);
      const snapshot =
        parsed?.path === SKILL_ENTRY_FILE_NAME ? await catalog.skill(parsed.skill) : undefined;
      return snapshot?.entry;
    },
    async listResources() {
      return (await catalog.served()).map((snapshot) => ({
        uri: snapshot.entry.uri,
        name: snapshot.entry.frontmatter.name,
        description: snapshot.entry.frontmatter.description,
        mimeType: "text/markdown",
        size: snapshot.document.bytes.byteLength,
      }));
    },
    async read(uri) {
      const parsed = parseSkillUri(uri);
      if (parsed?.path === undefined) return undefined;
      const snapshot = await catalog.skill(parsed.skill);
      const mimeType = snapshot?.files.get(parsed.path);
      if (snapshot === undefined || mimeType === undefined) return undefined;
      let served: ServedFile;
      if (parsed.path === SKILL_ENTRY_FILE_NAME) {
        served = snapshot.document;
      } else {
        try {
          served = toServedFile(await files.readFile(snapshot.sourceName, parsed.path));
        } catch (error) {
          if (error instanceof SkillReadError && error.code === "unknown-file") return undefined;
          throw error;
        }
      }
      return served.text === undefined
        ? { bytes: served.bytes, mimeType }
        : { mimeType, text: served.text };
    },
    async readDirectory(uri, { cursor }) {
      rejectCursor(cursor);
      const parsed = parseSkillUri(uri);
      const snapshot = parsed === undefined ? undefined : await catalog.skill(parsed.skill);
      const resources = snapshot === undefined ? undefined : listDirectory(snapshot, parsed?.path);
      return resources === undefined ? undefined : { resources };
    },
  };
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
  skill: string,
  files: readonly SkillFileEntry[],
  directories: readonly string[],
): Map<string, string> | string {
  if (!isSafeSegment(skill)) return "its name is not a valid skill:// segment";
  const unsafe = directories.find((path) => !path.split("/").every(isSafeSegment));
  if (unsafe !== undefined) return `its directory "${unsafe}" is not a valid skill:// path`;
  if (files.length > SKILL_LIMITS.files) {
    return `it has more than ${SKILL_LIMITS.files} files`;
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
  if (total > SKILL_LIMITS.bytes) {
    return `its files total more than ${SKILL_LIMITS.bytes} bytes`;
  }
  return paths;
}

async function snapshotSkill(
  source: SkillFileSource,
  skill: AgentSkillDescription,
  servedName: string,
): Promise<SkillSnapshot | undefined> {
  const unserved = (reason: string) => {
    warnOnce(`mcpChannel does not serve the skill "${skill.name}": ${reason}.`);
    return undefined;
  };
  const [listed, directories] = await Promise.all([
    source.listFiles(skill.name),
    source.listDirectories(skill.name),
  ]);
  const paths = servedPaths(servedName, listed, directories);
  if (typeof paths === "string") return unserved(paths);

  const entries = [...paths.entries()].sort(([left], [right]) => comparePaths(left, right));
  const read = await mapConcurrent(
    entries,
    async ([, authored]) => {
      try {
        return toServedFile(await source.readFile(skill.name, authored));
      } catch (error) {
        if (error instanceof SkillReadError) return error.message;
        throw error;
      }
    },
    READ_CONCURRENCY,
  );
  const failed = read.find((file): file is string => typeof file === "string");
  if (failed !== undefined) return unserved(`a file did not read (${failed})`);
  const files = read as ServedFile[];

  const entryIndex = entries.findIndex(([path]) => path === SKILL_ENTRY_FILE_NAME);
  const prepared = entryDocument(servedName, skill, files[entryIndex]!);
  if (prepared === undefined) {
    return unserved(
      `its ${SKILL_ENTRY_FILE_NAME} is not UTF-8 text with frontmatter that meets the Agent Skills format`,
    );
  }
  let document = prepared.file;
  files[entryIndex] = document;
  const withinSizeLimits = () =>
    files.reduce((sum, file) => sum + file.bytes.byteLength, 0) <= SKILL_LIMITS.bytes &&
    files.every((file) => file.bytes.byteLength <= MAX_SKILL_FILE_BYTES);
  if (!withinSizeLimits()) return unserved("its files as read are over the size limits");

  const served = new Map<string, string>();
  const fileContents: Record<string, Uint8Array> = Object.create(null);
  for (const [index, [path]] of entries.entries()) {
    const file = files[index]!;
    served.set(path, servedMimeType(path, file));
    fileContents[path] = file.bytes;
  }

  let entry: Skill;
  try {
    entry = await skillEntry(servedName, fileContents);
  } catch (rawError) {
    if (prepared.fallback === undefined) {
      return unserved(
        `its ${SKILL_ENTRY_FILE_NAME} does not meet the Agent Skills format (${errorDetail(rawError)})`,
      );
    }
    document = prepared.fallback();
    files[entryIndex] = document;
    if (!withinSizeLimits()) return unserved("its files as read are over the size limits");
    fileContents[SKILL_ENTRY_FILE_NAME] = document.bytes;
    try {
      entry = await skillEntry(servedName, fileContents);
    } catch (fallbackError) {
      return unserved(
        `its ${SKILL_ENTRY_FILE_NAME} does not meet the Agent Skills format (${errorDetail(fallbackError)})`,
      );
    }
  }
  return {
    sourceName: skill.name,
    document,
    entry,
    files: served,
    directories: new Set(directories),
  };
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function entryDocument(
  servedName: string,
  skill: AgentSkillDescription,
  raw: ServedFile,
): { readonly file: ServedFile; readonly fallback?: () => ServedFile } | undefined {
  if (raw.text === undefined) return undefined;
  const parsed = parseFrontmatterJson(raw.text);
  if (parsed === undefined) return undefined;
  const description =
    typeof parsed.data.description === "string" ? parsed.data.description : skill.description;
  if (description.trim().length === 0) return undefined;
  const render = (): ServedFile => {
    const { name: _name, description: _description, ...rest } = parsed.data;
    const text = `---\n${renderFrontmatter({ name: servedName, description, ...rest })}---\n${parsed.content}`;
    return { bytes: new TextEncoder().encode(text), text };
  };
  if (
    parsed.present &&
    parsed.data.name === servedName &&
    typeof parsed.data.description === "string"
  ) {
    return { file: raw, fallback: render };
  }
  return { file: render() };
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
  const skillName = snapshot.entry.frontmatter.name;
  const children: { uri: string; name: string; mimeType: string }[] = [];
  const add = (path: string, mimeType: string) => {
    const name = path.slice(prefix.length);
    if (!path.startsWith(prefix) || name.includes("/")) return;
    children.push({ uri: skillFileUri(skillName, path), name, mimeType });
  };
  for (const [path, mimeType] of snapshot.files) add(path, mimeType);
  for (const path of snapshot.directories) add(path, DIRECTORY_MIME_TYPE);
  return children.sort((left, right) => comparePaths(left.name, right.name));
}

function parseSkillUri(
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
