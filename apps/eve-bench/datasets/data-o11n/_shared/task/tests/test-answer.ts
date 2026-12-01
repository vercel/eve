import { readFileSync } from "node:fs";

class JsonParser {
  private index = 0;
  private readonly source: string;

  constructor(source: string) {
    this.source = source;
  }

  parse(): unknown {
    const value = this.parseValue();
    this.skipWhitespace();
    if (this.index !== this.source.length) {
      throw new SyntaxError(`unexpected token at byte ${this.index}`);
    }
    return value;
  }

  private parseValue(): unknown {
    this.skipWhitespace();
    const character = this.source[this.index];
    if (character === "{") return this.parseObject();
    if (character === "[") return this.parseArray();
    if (character === '"') return this.parseString();
    if (character === "t") return this.parseLiteral("true", true);
    if (character === "f") return this.parseLiteral("false", false);
    if (character === "n") return this.parseLiteral("null", null);
    return this.parseNumber();
  }

  private parseObject(): Record<string, unknown> {
    this.expect("{");
    const result = Object.create(null) as Record<string, unknown>;
    const keys = new Set<string>();
    this.skipWhitespace();
    if (this.take("}")) return result;
    while (true) {
      this.skipWhitespace();
      if (this.source[this.index] !== '"') {
        throw new SyntaxError(`expected object key at byte ${this.index}`);
      }
      const key = this.parseString();
      if (keys.has(key)) throw new SyntaxError(`duplicate object key: ${key}`);
      keys.add(key);
      this.skipWhitespace();
      this.expect(":");
      result[key] = this.parseValue();
      this.skipWhitespace();
      if (this.take("}")) return result;
      this.expect(",");
    }
  }

  private parseArray(): unknown[] {
    this.expect("[");
    const result: unknown[] = [];
    this.skipWhitespace();
    if (this.take("]")) return result;
    while (true) {
      result.push(this.parseValue());
      this.skipWhitespace();
      if (this.take("]")) return result;
      this.expect(",");
    }
  }

  private parseString(): string {
    const start = this.index;
    this.expect('"');
    while (this.index < this.source.length) {
      const character = this.source[this.index++];
      if (character === '"') {
        return JSON.parse(this.source.slice(start, this.index)) as string;
      }
      if (character === "\\") this.index += 1;
    }
    throw new SyntaxError(`unterminated string at byte ${start}`);
  }

  private parseNumber(): number {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(
      this.source.slice(this.index),
    );
    if (!match) throw new SyntaxError(`expected value at byte ${this.index}`);
    this.index += match[0].length;
    const value = Number(match[0]);
    if (!Number.isFinite(value)) throw new SyntaxError("number is not finite");
    return value;
  }

  private parseLiteral<T>(token: string, value: T): T {
    if (!this.source.startsWith(token, this.index)) {
      throw new SyntaxError(`expected ${token} at byte ${this.index}`);
    }
    this.index += token.length;
    return value;
  }

  private skipWhitespace(): void {
    while (this.index < this.source.length && " \t\r\n".includes(this.source[this.index])) {
      this.index += 1;
    }
  }

  private take(character: string): boolean {
    if (this.source[this.index] !== character) return false;
    this.index += 1;
    return true;
  }

  private expect(character: string): void {
    if (!this.take(character)) {
      throw new SyntaxError(`expected ${character} at byte ${this.index}`);
    }
  }
}

function sameJson(expected: unknown, actual: unknown): boolean {
  if (typeof expected !== typeof actual) return false;
  if (expected === null || actual === null) return expected === actual;
  if (Array.isArray(expected) || Array.isArray(actual)) {
    return (
      Array.isArray(expected) &&
      Array.isArray(actual) &&
      expected.length === actual.length &&
      expected.every((value, index) => sameJson(value, actual[index]))
    );
  }
  if (typeof expected === "object" && typeof actual === "object") {
    const expectedObject = expected as Record<string, unknown>;
    const actualObject = actual as Record<string, unknown>;
    const expectedKeys = Object.keys(expectedObject);
    const actualKeys = Object.keys(actualObject);
    return (
      expectedKeys.length === actualKeys.length &&
      expectedKeys.every(
        (key) =>
          Object.hasOwn(actualObject, key) && sameJson(expectedObject[key], actualObject[key]),
      )
    );
  }
  return expected === actual;
}

const oraclePath = process.argv[2] ?? "/tests/oracle.json";
const answerPath = process.argv[3] ?? "/app/answer.json";

try {
  const expected = new JsonParser(readFileSync(oraclePath, "utf8")).parse();
  const actual = new JsonParser(readFileSync(answerPath, "utf8")).parse();
  if (!sameJson(expected, actual)) {
    throw new Error("answer does not exactly match the frozen oracle");
  }
  console.log("answer exactly matches the frozen oracle");
} catch (error) {
  console.error(`invalid answer artifact: ${String(error)}`);
  process.exit(1);
}
