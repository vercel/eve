import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { z } from "zod";

import type { AgentSkillDescription } from "#channel/agent-description.js";
import { parseFrontmatterJson } from "#channel/mcp-skill-frontmatter.js";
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
import {
  MCP_LIST_CACHE_HINT,
  type McpServerFeature,
} from "#channels/mcp/streamable-http-server.js";
import type { JsonObject } from "#shared/json.js";
import { mapConcurrent } from "#shared/map-concurrent.js";
import { isSafeSkillSegment, parseSkillUri, skillFileUri } from "#shared/mcp-skill-uri.js";

const MCP_SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
const MCP_SKILL_MAX_RESOURCES = 512;
const MCP_SKILL_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const DIRECTORY_MIME_TYPE = "inode/directory";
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

interface McpSkillEntry {
  readonly uri: string;
  readonly frontmatter: JsonObject & { readonly name: string; readonly description: string };
  readonly resources: readonly {
    readonly uri: string;
    readonly digest: string;
    readonly size: number;
  }[];
}

export function createMcpSkillsFeature(source: McpSkillSource): McpServerFeature {
  const catalog = createSkillCatalog(source);
  return {
    capabilities: {
      resources: { listChanged: false },
      extensions: { [MCP_SKILLS_EXTENSION]: { directoryRead: true } },
    },
    register(server) {
      registerSkillHandlers(server, source.files, catalog);
    },
  };
}

interface SkillSnapshot {
  readonly sourceName: string;
  readonly entry: McpSkillEntry;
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

function registerSkillHandlers(
  server: McpServer,
  files: SkillFileSource,
  catalog: SkillCatalog,
): void {
  server.registerResource(
    MCP_SKILLS_EXTENSION,
    new ResourceTemplate("skill://{+path}", {
      list: async () => ({
        resources: (await catalog.served()).map((snapshot) => ({
          uri: snapshot.entry.uri,
          name: snapshot.entry.frontmatter.name,
          description: snapshot.entry.frontmatter.description,
          mimeType: "text/markdown",
          size: snapshot.document.bytes.byteLength,
        })),
      }),
    }),
    { cacheHint: MCP_LIST_CACHE_HINT },
    async (uri) => {
      const parsed = parseSkillUri(uri.href);
      const snapshot = parsed?.path === undefined ? undefined : await catalog.skill(parsed.skill);
      const mimeType = parsed?.path === undefined ? undefined : snapshot?.files.get(parsed.path);
      if (snapshot === undefined || parsed?.path === undefined || mimeType === undefined) {
        throw new ResourceNotFoundError(uri.href);
      }
      let served: ServedFile;
      if (parsed.path === SKILL_ENTRY_FILE_NAME) {
        served = snapshot.document;
      } else {
        try {
          served = toServedFile(await files.readFile(snapshot.sourceName, parsed.path));
        } catch (error) {
          if (error instanceof SkillReadError && error.code === "unknown-file") {
            throw new ResourceNotFoundError(uri.href);
          }
          throw error;
        }
      }
      return {
        contents: [
          served.text === undefined
            ? { uri: uri.href, mimeType, blob: Buffer.from(served.bytes).toString("base64") }
            : { uri: uri.href, mimeType, text: served.text },
        ],
      };
    },
  );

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
  if (!isSafeSkillSegment(skill)) return "its name is not a valid skill:// segment";
  const unsafe = directories.find((path) => !path.split("/").every(isSafeSkillSegment));
  if (unsafe !== undefined) return `its directory "${unsafe}" is not a valid skill:// path`;
  if (files.length > MCP_SKILL_MAX_RESOURCES) {
    return `it has more than ${MCP_SKILL_MAX_RESOURCES} files`;
  }
  const paths = new Map<string, string>();
  let total = 0;
  for (const { path, size } of files) {
    if (!path.split("/").every(isSafeSkillSegment)) {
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
  const document = entryDocument(servedName, skill, files[entryIndex]!);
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

  const served = new Map<string, string>();
  const resources: McpSkillEntry["resources"][number][] = [];
  for (const [index, [path]] of entries.entries()) {
    const file = files[index]!;
    served.set(path, servedMimeType(path, file));
    resources.push({
      uri: skillFileUri(servedName, path),
      digest: `sha256:${createHash("sha256").update(file.bytes).digest("hex")}`,
      size: file.bytes.byteLength,
    });
  }
  return {
    sourceName: skill.name,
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
  readonly frontmatter: McpSkillEntry["frontmatter"];
}

function entryDocument(
  servedName: string,
  skill: AgentSkillDescription,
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
    return conforming(raw.bytes, raw.text, parsed.data);
  }
  const description =
    typeof parsed.data.description === "string" ? parsed.data.description : skill.description;
  const { name: _name, description: _description, ...rest } = parsed.data;
  const text = `---\n${renderFrontmatter({ name: servedName, description, ...rest })}---\n${parsed.content}`;
  const reparsed = parseFrontmatterJson(text);
  if (reparsed === undefined || reparsed.data.name !== servedName) return undefined;
  return conforming(new TextEncoder().encode(text), text, reparsed.data);
}

function conforming(
  bytes: Uint8Array,
  text: string,
  frontmatter: JsonObject,
): EntryDocument | undefined {
  const { name, description } = frontmatter;
  if (typeof name !== "string" || typeof description !== "string") return undefined;
  if (Array.from(name).length > 64 || !SKILL_NAME_PATTERN.test(name)) return undefined;
  if (description.trim().length === 0 || Array.from(description).length > 1024) return undefined;
  return { bytes, text, frontmatter: frontmatter as McpSkillEntry["frontmatter"] };
}

function renderFrontmatter(frontmatter: JsonObject): string {
  return Object.entries(frontmatter)
    .map(([key, value]) => {
      const renderedKey = /^[A-Za-z_][A-Za-z0-9_-]*$/u.test(key) ? key : JSON.stringify(key);
      return `${renderedKey}: ${JSON.stringify(value)}\n`;
    })
    .join("");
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
