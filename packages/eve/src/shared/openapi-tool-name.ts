export const MAX_TOOL_NAME_LENGTH = 64;

export function sanitizeToolName(name: string): string {
  return name
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^[_-]+|(?<![_-])[_-]+$/g, "")
    .slice(0, MAX_TOOL_NAME_LENGTH);
}
