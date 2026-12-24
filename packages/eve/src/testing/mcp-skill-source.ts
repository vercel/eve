import { createHash } from "node:crypto";

import { type SkillFileSource, SkillReadError } from "#channel/skill-files.js";
import { type McpSkillSource } from "#channels/mcp/skills.js";

export type Files = Readonly<Record<string, string | Uint8Array | null | (() => string)>>;

const encode = (content: string | Uint8Array) =>
  typeof content === "string" ? new TextEncoder().encode(content) : content;

/** A SKILL.md whose frontmatter declares `name` and `description`. */
export const skillDoc = (name: string, description: string, body = "Body\n") =>
  `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n${body}`;

/** The SEP-2640 manifest digest of a file's raw bytes. */
export const skillDigest = (content: string | Uint8Array) =>
  `sha256:${createHash("sha256").update(content).digest("hex")}`;

export function skillSource(skills: Readonly<Record<string, Files>>) {
  const calls = { list: new Map<string, number>(), read: new Map<string, number>() };
  const count = (calls: Map<string, number>, key: string) =>
    calls.set(key, (calls.get(key) ?? 0) + 1);
  const files: SkillFileSource = {
    async listFiles(skill) {
      count(calls.list, skill);
      return Object.entries(skills[skill] ?? {})
        .filter(([path]) => !path.endsWith("/"))
        .map(([path, content]) => ({
          path,
          size: content === null || typeof content === "function" ? 1 : encode(content).length,
        }))
        .sort((left, right) => (left.path < right.path ? -1 : 1));
    },
    async listDirectories(skill) {
      const directories = new Set<string>();
      for (const path of Object.keys(skills[skill] ?? {})) {
        const segments = path.split("/").filter(Boolean);
        const depth = path.endsWith("/") ? segments.length : segments.length - 1;
        for (let index = 1; index <= depth; index += 1) {
          directories.add(segments.slice(0, index).join("/"));
        }
      }
      return [...directories].sort();
    },
    async readFile(skill, path) {
      count(calls.read, `${skill}/${path}`);
      const content = skills[skill]?.[path];
      if (content === undefined || content === null) {
        throw new SkillReadError("unknown-file", `Skill "${skill}" has no file "${path}".`);
      }
      return encode(typeof content === "function" ? content() : content);
    },
  };
  const source: McpSkillSource = {
    files,
    skills: Object.keys(skills).map((name) => ({ name, description: "Catalog description." })),
  };
  return { calls, source };
}
