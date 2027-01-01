const SKILL_URI_PREFIX = "skill://";

export function parseSkillUri(
  uri: string,
): { readonly skill: string; readonly path?: string } | undefined {
  if (!uri.startsWith(SKILL_URI_PREFIX)) return undefined;
  const segments = decodeSkillPath(uri.slice(SKILL_URI_PREFIX.length));
  if (!segments) return undefined;
  const [skill, ...path] = segments;
  if (skill === undefined) return undefined;
  return path.length === 0 ? { skill } : { skill, path: path.join("/") };
}

export function decodeSkillPath(rest: string): string[] | undefined {
  if (/[?#\\\s]/u.test(rest)) return undefined;
  const segments: string[] = [];
  for (const raw of rest.split("/")) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
    if (!isSafeSkillSegment(segment)) return undefined;
    segments.push(segment);
  }
  return segments;
}

export function isSafeSkillSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !/\p{Cc}/u.test(segment)
  );
}

export function skillFileUri(skill: string, path: string): string {
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  return `${SKILL_URI_PREFIX}${encodeURIComponent(skill)}/${encodedPath}`;
}
