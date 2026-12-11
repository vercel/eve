export interface ContextTagNeutralizer {
  readonly block: (value: string) => string;
  readonly field: (value: string) => string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function createContextTagNeutralizer(tags: readonly string[]): ContextTagNeutralizer {
  const sorted = [...tags].sort((a, b) => b.length - a.length).map(escapeRegExp);
  const pattern = new RegExp(`<(?=\\s*/?\\s*(?:${sorted.join("|")})\\b)`, "giu");
  const block = (value: string): string => value.replace(pattern, "&lt;");
  const field = (value: string): string => block(value.replace(/[\r\n]+/gu, " "));
  return { block, field };
}
