import { createHash } from "node:crypto";
import type { MCPClient } from "@ai-sdk/mcp";
import { z } from "zod";
import type { ConnectionSkillMetadata } from "#shared/connection-types.js";
import { isSafeSkillSegment, parseSkillUri } from "#shared/mcp-skill-uri.js";

const extension = "io.modelcontextprotocol/skills";
const skillName = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
const resource = z.object({
  uri: z.string().max(2048),
  size: z
    .number()
    .int()
    .min(0)
    .max(512 * 1024),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
});
const manifest = z.object({
  uri: z.string().max(128),
  frontmatter: z.object({
    description: z
      .string()
      .min(1)
      .max(1024)
      .refine((value) => value.trim().length > 0),
  }),
  resources: z.array(resource).min(1).max(512),
});
const cacheHints = z.object({ ttlMs: z.number().nonnegative().optional() });
const page = cacheHints.extend({
  skills: z.array(manifest).max(512),
  nextCursor: z.string().max(2048).optional(),
});
const single = cacheHints.extend({ skill: manifest });
type Manifest = z.infer<typeof manifest>;
const maxManifestBytes = 256 * 1024;
const maxAgeMs = 300_000;

export class McpSkillCache {
  #catalog: Awaited<ReturnType<typeof listMcpSkills>> | undefined;
  #last: { skill: Manifest; expiresAt: number } | undefined;
  #pending: Promise<ConnectionSkillMetadata[]> | undefined;

  async list(
    client: MCPClient,
    signal: AbortSignal,
    isCurrentScope: () => boolean,
  ): Promise<ConnectionSkillMetadata[]> {
    if (this.#catalog && this.#catalog.expiresAt > Date.now()) return this.#catalog.entries;
    if (this.#pending) {
      const entries = await this.#pending;
      if (isCurrentScope()) return entries;
      return (await listMcpSkills(client, signal)).entries;
    }
    this.#pending = listMcpSkills(client, signal).then((result) => {
      this.#last = undefined;
      this.#catalog = result;
      return result.entries;
    });
    try {
      return await this.#pending;
    } finally {
      this.#pending = undefined;
    }
  }

  get(uri: string): Manifest | undefined {
    const now = Date.now();
    if (this.#last?.skill.uri === uri && this.#last.expiresAt > now) return this.#last.skill;
    if (this.#catalog && this.#catalog.expiresAt > now) return this.#catalog.manifests.get(uri);
    return undefined;
  }

  async refresh(client: MCPClient, uri: string, signal: AbortSignal): Promise<Manifest> {
    const before = this.#catalog;
    const { skill, ttlMs } = single.parse(
      await client.requestSkills("skills/get", { uri }, { signal }),
    );
    if (skill.uri !== uri) throw new Error("MCP skill manifest does not match request.");
    if (before === this.#catalog) {
      this.#catalog?.manifests.delete(uri);
      this.#last = undefined;
      if (ttlMs && Buffer.byteLength(JSON.stringify(skill)) <= maxManifestBytes) {
        this.#last = { skill, expiresAt: Date.now() + Math.min(ttlMs, maxAgeMs) };
      }
    }
    return skill;
  }
}

function supportsSkills(client: MCPClient): boolean {
  return client.initializeResult?.capabilities.extensions?.[extension] != null;
}

function nameFromUri(uri: string): string {
  const match = /^skill:\/\/([^/]+)\/SKILL\.md$/u.exec(uri);
  return skillName.parse(match?.[1]);
}

async function listMcpSkills(client: MCPClient, signal: AbortSignal) {
  const entries: ConnectionSkillMetadata[] = [];
  const manifests = new Map<string, Manifest>();
  let remainingBytes = maxManifestBytes;
  let expiresAt = Date.now() + maxAgeMs;
  if (!supportsSkills(client)) return { entries, expiresAt, manifests };
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let i = 0; i < 100; i++) {
    const params: Record<string, string> = {};
    if (cursor !== undefined) params.cursor = cursor;
    const result = page.parse(await client.requestSkills("skills/list", params, { signal }));
    expiresAt = Math.min(expiresAt, Date.now() + (result.ttlMs ?? 0));
    for (const item of result.skills) {
      const name = nameFromUri(item.uri);
      if (seen.has(name) || entries.length >= 512) throw new Error("Invalid MCP skill catalog.");
      seen.add(name);
      if (remainingBytes > 0) {
        const bytes = Buffer.byteLength(JSON.stringify(item));
        if (bytes <= remainingBytes) {
          remainingBytes -= bytes;
          manifests.set(item.uri, item);
        }
      }
      entries.push({ name, description: item.frontmatter.description });
    }
    cursor = result.nextCursor;
    if (cursor === undefined) return { entries, expiresAt, manifests };
    if (cursors.has(cursor)) throw new Error("Repeated skills/list cursor.");
    cursors.add(cursor);
  }
  throw new Error("MCP skills/list exceeded 100 pages.");
}

function safePath(path: string): boolean {
  return path.length <= 2048 && !/\p{Cc}/u.test(path) && path.split("/").every(isSafeSkillSegment);
}

export async function readMcpSkill(
  client: MCPClient,
  name: string,
  path = "SKILL.md",
  signal: AbortSignal,
  cache: McpSkillCache,
  isCurrentScope: () => boolean,
): Promise<string | undefined> {
  if (!supportsSkills(client) || !skillName.safeParse(name).success || !safePath(path)) {
    throw new Error("Invalid MCP skill name or path.");
  }
  const root = `skill://${name}/`;
  const uri = `${root}SKILL.md`;
  const cached = cache.get(uri);
  if (cached) {
    try {
      const text = await readSkillText(client, cached, root, path, signal);
      return isCurrentScope() ? text : undefined;
    } catch (error) {
      if (!(error instanceof StaleManifest)) throw error;
    }
  }
  const skill = await cache.refresh(client, uri, signal);
  return await readSkillText(client, skill, root, path, signal);
}

class StaleManifest extends Error {}

async function readSkillText(
  client: MCPClient,
  skill: Manifest,
  root: string,
  path: string,
  signal: AbortSignal,
): Promise<string> {
  const files = new Map<string, z.infer<typeof resource>>();
  let total = 0;
  for (const file of skill.resources) {
    const parsed = file.uri.startsWith(root) ? parseSkillUri(file.uri) : undefined;
    total += file.size;
    if (
      parsed?.path === undefined ||
      !safePath(parsed.path) ||
      files.has(parsed.path) ||
      total > 16 * 1024 * 1024
    ) {
      throw new Error("Invalid MCP skill resource manifest.");
    }
    files.set(parsed.path, file);
  }
  const file = files.get(path);
  if (!file || !files.has("SKILL.md"))
    throw new StaleManifest("Resource not listed by this skill.");
  const { contents } = await client.readResource({ uri: file.uri, options: { signal } });
  const item = contents[0];
  if (
    contents.length !== 1 ||
    item?.uri !== file.uri ||
    !("text" in item) ||
    typeof item.text !== "string"
  ) {
    throw new Error("Expected one matching MCP text resource.");
  }
  if (
    Buffer.byteLength(item.text) !== file.size ||
    `sha256:${createHash("sha256").update(item.text).digest("hex")}` !== file.digest
  ) {
    throw new StaleManifest("MCP skill resource changed; reload its manifest.");
  }
  files.delete("SKILL.md");
  if (path !== "SKILL.md" || files.size === 0) return item.text;
  return `${item.text}\n\nRelated files (load with eve__skill using the same name and a path): ${JSON.stringify([...files.keys()])}`;
}
