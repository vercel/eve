import { parseFrontmatter } from "#discover/frontmatter.js";
import type { JsonObject } from "#shared/json.js";

export function parseFrontmatterJson(
  text: string,
): { readonly present: boolean; readonly data: JsonObject; readonly content: string } | undefined {
  let data: unknown;
  let file;
  try {
    file = parseFrontmatter(text, 0);
    data = JSON.parse(JSON.stringify(file?.data ?? {}));
  } catch {
    return undefined;
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
  return { content: file?.content ?? text, data: data as JsonObject, present: file !== undefined };
}
