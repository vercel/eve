import type { ZodError } from "#compiled/zod/index.js";

function formatIssuePath(segments: readonly PropertyKey[]): string {
  let out = "";
  for (const segment of segments) {
    if (typeof segment === "number") {
      out += `[${segment}]`;
    } else {
      const key = String(segment);
      out += out.length === 0 ? key : `.${key}`;
    }
  }
  return out;
}

export function formatValidationError(error: ZodError): string {
  const parts = error.issues.map((issue) => {
    const path = issue.path.length > 0 ? ` at "${formatIssuePath(issue.path)}"` : "";
    return `${issue.message}${path}`;
  });
  return parts.length === 0 ? error.message : parts.join("; ");
}
