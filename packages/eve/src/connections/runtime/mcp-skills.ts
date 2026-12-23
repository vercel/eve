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
const page = z.object({
  skills: z.array(manifest).max(512),
  nextCursor: z.string().max(2048).optional(),
  ttlMs: z.number().nonnegative().optional(),
});

function supportsSkills(client: MCPClient): boolean {
  return client.initializeResult?.capabilities.extensions?.[extension] != null;
}

function nameFromUri(uri: string): string {
  const match = /^skill:\/\/([^/]+)\/SKILL\.md$/u.exec(uri);
  return skillName.parse(match?.[1]);
}

export async function listMcpSkills(client: MCPClient, signal: AbortSignal) {
  const entries: ConnectionSkillMetadata[] = [];
  let expiresAt = Date.now() + 300_000;
  if (!supportsSkills(client)) return { entries, expiresAt };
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
      entries.push({ name, description: item.frontmatter.description });
    }
    cursor = result.nextCursor;
    if (cursor === undefined) return { entries, expiresAt };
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
): Promise<string> {
  if (!supportsSkills(client) || !skillName.safeParse(name).success || !safePath(path)) {
    throw new Error("Invalid MCP skill name or path.");
  }
  const root = `skill://${name}/`;
  const uri = `${root}SKILL.md`;
  const { skill } = z
    .object({ skill: manifest })
    .parse(await client.requestSkills("skills/get", { uri }, { signal }));
  if (skill.uri !== uri) throw new Error("MCP skill manifest does not match request.");
  const files = new Map<string, z.infer<typeof resource>>();
  let total = 0;
  for (const file of skill.resources) {
    const parsed = file.uri.startsWith(root) ? parseSkillUri(file.uri) : undefined;
    total += file.size;
    if (
      parsed?.skill !== name ||
      parsed.path === undefined ||
      !safePath(parsed.path) ||
      files.has(parsed.path) ||
      total > 16 * 1024 * 1024
    ) {
      throw new Error("Invalid MCP skill resource manifest.");
    }
    files.set(parsed.path, file);
  }
  const file = files.get(path);
  if (!file || !files.has("SKILL.md")) throw new Error("Resource not listed by this skill.");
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
    throw new Error("MCP skill resource changed; reload its manifest.");
  }
  files.delete("SKILL.md");
  if (path !== "SKILL.md" || files.size === 0) return item.text;
  return `${item.text}\n\nRelated files (load with eve__skill using the same name and a path): ${JSON.stringify([...files.keys()])}`;
}
