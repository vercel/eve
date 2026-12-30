import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { MCPClient } from "@ai-sdk/mcp";
import { z } from "zod";
import { McpSkillCache, maxSkillAgeMs } from "./mcp-skill-cache.js";
import { createLogger } from "#context/logging.js";
import type { ConnectionSkillMetadata } from "#shared/connection-types.js";
import { parseFrontmatterJson } from "#channel/mcp-skill-frontmatter.js";
import { decodeSkillPath, isSafeSkillSegment } from "#shared/mcp-skill-uri.js";

const extension = "io.modelcontextprotocol/skills";
const maxTextBytes = 512 * 1024;
const maxTotalBytes = 16 * 1024 * 1024;
const log = createLogger("mcp.skills");
const skillName = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
const resource = z.object({
  uri: z.string().max(2048),
  size: z.number().int().nonnegative().max(maxTotalBytes),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
});
const manifest = z.object({
  uri: z.string().max(2048),
  frontmatter: z.looseObject({
    name: skillName,
    description: z
      .string()
      .max(1024)
      .refine((value) => value.trim().length > 0),
  }),
  resources: z.array(resource).min(1).max(512),
});
export type SkillManifest = z.infer<typeof manifest>;
const lookup = z.object({ skill: manifest, ttlMs: z.number().int().nonnegative().optional() });
class StaleManifest extends Error {}

const page = z.object({
  resultType: z.literal("complete").optional(),
  skills: z.array(z.unknown()).max(512),
  nextCursor: z.string().min(1).max(2048).optional(),
  ttlMs: z.number().int().nonnegative().optional(),
  cacheScope: z.enum(["public", "private"]).optional(),
});

function supportsSkills(client: MCPClient): boolean {
  return client.initializeResult?.capabilities.extensions?.[extension] != null;
}

function skillIdentity(uri: string) {
  if (uri.length > 2048 || !uri.startsWith("skill://") || !uri.endsWith("/SKILL.md")) return;
  const name = uri.slice("skill://".length, -"/SKILL.md".length);
  const leaf = decodeSkillPath(name)?.at(-1);
  if (!leaf || !skillName.safeParse(leaf).success || /[:@]/u.test(name.split("/")[0]!)) return;
  return { name, leaf };
}

function safePath(path: string): boolean {
  return path.length <= 2048 && path.split("/").every(isSafeSkillSegment);
}

function validateManifest(skill: z.infer<typeof manifest>) {
  const identity = skillIdentity(skill.uri);
  if (!identity || identity.leaf !== skill.frontmatter.name) {
    throw new Error("MCP skill name does not match its URI.");
  }
  const root = skill.uri.slice(0, -"SKILL.md".length);
  const files = new Map<string, z.infer<typeof resource>>();
  let total = 0;
  for (const file of skill.resources) {
    const path = file.uri.startsWith(root)
      ? decodeSkillPath(file.uri.slice(root.length))?.join("/")
      : undefined;
    total += file.size;
    if (!path || files.has(path) || total > maxTotalBytes) {
      throw new Error("Invalid MCP skill resource manifest.");
    }
    files.set(path, file);
  }
  if (files.get("SKILL.md")?.uri !== skill.uri)
    throw new Error("Resource not listed by this skill.");
  return { name: identity.name, files };
}

export async function listMcpSkills(client: MCPClient, signal: AbortSignal) {
  const staged = new McpSkillCache<SkillManifest>();
  const entries: ConnectionSkillMetadata[] = [];
  let expiresAt = Date.now() + maxSkillAgeMs;
  if (!supportsSkills(client)) return { entries, expiresAt, staged };
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let i = 0; i < 100; i++) {
    const params: Record<string, string> = {};
    if (cursor !== undefined) params.cursor = cursor;
    const result = page.parse(await client.requestSkills("skills/list", params, { signal }));
    expiresAt = Math.min(expiresAt, Date.now() + (result.ttlMs ?? 0));
    for (const [index, item] of result.skills.entries()) {
      const parsed = manifest.safeParse(item);
      if (!parsed.success) {
        log.warn(
          "Skipping unsupported or malformed MCP skill (static resources and frontmatter required).",
          { page: i, entry: index },
        );
        continue;
      }
      let name: string;
      try {
        name = validateManifest(parsed.data).name;
      } catch {
        log.warn(
          "Skipping invalid or unsupported MCP skill URI/resource manifest (safe skill:// paths required).",
          { page: i, entry: index },
        );
        continue;
      }
      if (seen.has(parsed.data.uri)) continue;
      if (entries.length >= 512) throw new Error("MCP skill catalog exceeds 512 supported skills.");
      seen.add(parsed.data.uri);
      staged.store(parsed.data, expiresAt);
      entries.push({ name, description: parsed.data.frontmatter.description });
    }
    cursor = result.nextCursor;
    if (cursor === undefined) return { entries, expiresAt, staged };
    if (cursors.has(cursor)) throw new Error("Repeated skills/list cursor.");
    cursors.add(cursor);
  }
  throw new Error("MCP skills/list exceeded 100 pages.");
}

function resourceBytes(item: { text?: string; blob?: string }): Buffer {
  if (typeof item.text === "string" && item.blob === undefined) {
    if (item.text.length > maxTextBytes || Buffer.byteLength(item.text) > maxTextBytes) {
      throw new Error("MCP skill text resource exceeds 512 KiB.");
    }
    if (!item.text.isWellFormed()) throw new Error("MCP skill resource is not UTF-8 text.");
    return Buffer.from(item.text);
  }
  if (typeof item.blob === "string" && item.text === undefined) {
    if (item.blob.length > Math.ceil(maxTextBytes / 3) * 4)
      throw new Error("MCP skill text resource exceeds 512 KiB.");
    if (item.blob.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(item.blob)) {
      throw new Error("Invalid MCP skill resource base64.");
    }
    const bytes = Buffer.from(item.blob, "base64");
    if (bytes.length > maxTextBytes) throw new Error("MCP skill text resource exceeds 512 KiB.");
    return bytes;
  }
  throw new Error("Expected one matching MCP text resource.");
}

export async function readMcpSkill(
  client: MCPClient,
  name: string,
  path = "SKILL.md",
  signal: AbortSignal,
  cache: McpSkillCache<SkillManifest>,
): Promise<string> {
  if (!supportsSkills(client)) throw new Error("This MCP server does not advertise skills.");
  if (!client.initializeResult?.capabilities.resources)
    throw new Error("This MCP server does not support resource reads.");
  const uri = `skill://${name}/SKILL.md`;
  if (!skillIdentity(uri) || !safePath(path)) throw new Error("Invalid MCP skill name or path.");
  const cached = cache.get(uri);
  if (cached) {
    try {
      return await readSkillText(client, cached, path, signal);
    } catch (error) {
      if (!(error instanceof StaleManifest)) throw error;
    }
  }
  const skill = await cache.refresh(async () => {
    const result = lookup.parse(await client.requestSkills("skills/get", { uri }, { signal }));
    if (result.skill.uri !== uri) throw new Error("MCP skill manifest does not match request.");
    validateManifest(result.skill);
    return result;
  });
  return await readSkillText(client, skill, path, signal);
}

async function readSkillText(
  client: MCPClient,
  skill: SkillManifest,
  path: string,
  signal: AbortSignal,
): Promise<string> {
  const { files } = validateManifest(skill);
  const file = files.get(path);
  if (!file) throw new StaleManifest("Resource not listed by this skill.");
  if (file.size > maxTextBytes) throw new Error("MCP skill text resource exceeds 512 KiB.");
  const { contents } = await client.readResource({ uri: file.uri, options: { signal } });
  const item = contents[0];
  if (contents.length !== 1 || item?.uri !== file.uri)
    throw new Error("Expected one matching MCP text resource.");
  const bytes = resourceBytes(item);
  if (
    bytes.length !== file.size ||
    `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== file.digest
  ) {
    throw new StaleManifest("MCP skill resource changed; reload its manifest.");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("MCP skill resource is not UTF-8 text.");
  }
  if (text.includes("\0")) {
    throw new Error("MCP skill resource is not a supported text resource.");
  }
  if (path !== "SKILL.md") return text;
  const parsed = parseFrontmatterJson(text);
  if (!parsed?.present || !isDeepStrictEqual(parsed.data, skill.frontmatter)) {
    throw new StaleManifest("MCP skill frontmatter changed; reload its manifest.");
  }
  const related = [...files]
    .filter(([path, file]) => path !== "SKILL.md" && file.size <= maxTextBytes)
    .map(([path]) => path);
  if (related.length === 0) return text;
  return `${text}\n\nRelated files (text only; load with eve__skill using the same name and a path): ${JSON.stringify(related)}`;
}
