import { readFile, writeFile } from "node:fs/promises";

export async function replaceConnectorUid(
  filePath: string,
  patterns: readonly RegExp[],
  connectorUid: string,
): Promise<{ patched: boolean }> {
  let source: string;
  try {
    source = await readFile(filePath, "utf8");
  } catch {
    return { patched: false };
  }

  const pattern = patterns.find((candidate) => candidate.test(source));
  if (pattern === undefined) return { patched: false };

  const next = source.replace(
    pattern,
    (_match, prefix: string, quote: string) => `${prefix}${quote}${connectorUid}${quote}`,
  );
  await writeFile(filePath, next, "utf8");
  return { patched: true };
}
