export function truncate(value: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

export function chunk<T>(values: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    result.push(values.slice(index, index + size));
  }
  return result;
}

export function splitMessageText(
  content: string,
  maxLength: number,
  options?: { readonly preferBlankLine?: boolean },
): readonly string[] {
  if (content.length <= maxLength) return [content];

  const chunks: string[] = [];
  let rest = content;
  while (rest.length > maxLength) {
    let cut = options?.preferBlankLine ? rest.lastIndexOf("\n\n", maxLength) : -1;
    if (cut <= 0) cut = rest.lastIndexOf("\n", maxLength);
    if (cut <= 0) cut = rest.lastIndexOf(" ", maxLength);
    if (cut <= 0) cut = maxLength;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  chunks.push(rest);
  return chunks;
}
