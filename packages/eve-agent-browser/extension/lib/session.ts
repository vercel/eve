const MAX_DEFAULT_SESSION_NAME_LENGTH = 48;

export function defaultSessionName(prefix: string, id: string): string {
  const name = `${sanitizeSessionPart(prefix) || "agent-browser"}-${sanitizeSessionPart(id) || "default"}`;
  if (name.length <= MAX_DEFAULT_SESSION_NAME_LENGTH) return name;
  const suffix = `-${hashSessionName(name)}`;
  const head = name
    .slice(0, MAX_DEFAULT_SESSION_NAME_LENGTH - suffix.length)
    .replaceAll(/[-_]+$/g, "");
  return `${head || "agent-browser"}${suffix}`;
}

function sanitizeSessionPart(value: string): string {
  return value
    .trim()
    .replaceAll(/[^A-Za-z0-9_-]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
}

function hashSessionName(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
