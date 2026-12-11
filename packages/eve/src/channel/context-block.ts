export interface ContextTagNeutralizer {
  readonly block: (value: string) => string;
  readonly field: (value: string) => string;
}

const UNICODE_WHITESPACE = /^\s$/u;

function isWhitespace(value: string, index: number): boolean {
  const code = value.charCodeAt(index);
  if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) return true;
  return code >= 0xa0 && UNICODE_WHITESPACE.test(value[index]!);
}

function isAsciiWordCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f
  );
}

function skipWhitespace(value: string, start: number): number {
  let index = start;
  while (index < value.length && isWhitespace(value, index)) {
    index += 1;
  }
  return index;
}

interface CompiledTag {
  readonly endsWithWord: boolean;
  readonly lower: string;
}

function matchesTagAt(value: string, start: number, tags: readonly CompiledTag[]): boolean {
  for (const tag of tags) {
    const end = start + tag.lower.length;
    if (end > value.length) continue;
    if (value.slice(start, end).toLowerCase() !== tag.lower) continue;
    const nextIsWord = end < value.length && isAsciiWordCode(value.charCodeAt(end));
    if (tag.endsWithWord ? !nextIsWord : nextIsWord) return true;
  }
  return false;
}

export function createContextTagNeutralizer(tags: readonly string[]): ContextTagNeutralizer {
  const compiled: CompiledTag[] = [...new Set(tags)]
    .filter((tag) => tag.length > 0)
    .sort((a, b) => b.length - a.length)
    .map((tag) => ({
      endsWithWord: isAsciiWordCode(tag.charCodeAt(tag.length - 1)),
      lower: tag.toLowerCase(),
    }));

  const block = (value: string): string => {
    if (compiled.length === 0 || !value.includes("<")) return value;
    let out = "";
    let copied = 0;
    let cursor = 0;
    while (cursor < value.length) {
      const lt = value.indexOf("<", cursor);
      if (lt === -1) break;
      let next = skipWhitespace(value, lt + 1);
      if (next < value.length && value.charCodeAt(next) === 0x2f) {
        next = skipWhitespace(value, next + 1);
      }
      if (matchesTagAt(value, next, compiled)) {
        out += `${value.slice(copied, lt)}&lt;`;
        copied = lt + 1;
      }
      cursor = next > lt ? next : lt + 1;
    }
    if (copied === 0) return value;
    return out + value.slice(copied);
  };

  const field = (value: string): string => block(value.replace(/[\r\n]+/gu, " "));
  return { block, field };
}
